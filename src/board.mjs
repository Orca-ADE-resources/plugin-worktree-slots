// The board: every live Claude Code session on this machine and the git worktrees it holds, the one it
// runs in and the ones it edited files in (the worktree-slots mod's claims), with branch and uncommitted
// changes. Read-only: it lists folders, reads JSON files and runs `git worktree list`, `git status`
// (without optional locks) and tasklist / ps.
import { readFile, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

import { countChanges, parseWorktrees } from './git.mjs';
import { folderOf, isInside, isTemporary, labelOf, normalizePath } from './paths.mjs';
import { run as defaultRun } from './run.mjs';
import { CLAIMS_FOLDER, SESSIONS_FOLDER, claimFile, configDirs, isAlive, isSessionFile, parseClaims, parseProcesses, parseSession } from './sessions.mjs';

// Who works where changes by the second and is cheap to read; the worktrees change rarely and cost a git
// call per repository; changes cost a git status per worktree, counted in the background.
const PROCESSES_TTL_MS = 10_000;
const REPOS_TTL_MS = 60_000;
const CHANGES_TTL_MS = 60_000;
const GIT_TIMEOUT_MS = 10_000;
const PROCESS_TIMEOUT_MS = 10_000;
// git status runs at most this many at once: a big Unity checkout takes seconds.
const STATUS_PARALLEL = 4;
const WORKTREE_ARGS = ['worktree', 'list', '--porcelain'];
// A status must not take the index lock that the session working in that worktree needs.
const STATUS_ARGS = ['--no-optional-locks', 'status', '--porcelain'];
const RUNS = 'runs';
const EDITS = 'edits';

export function createBoard({ dirs, run = defaultRun, listProcesses, now = Date.now } = {}) {
  const state = {
    processes: undefined,
    listedAt: 0,
    repos: [],
    reposAt: 0,
    outsideGit: new Set(),
    changes: new Map(),
    countedAt: new Map(),
    counting: null,
    realPaths: new Map(),
  };
  const io = { run, listProcesses: listProcesses ?? (() => defaultListProcesses(run)) };

  // `refresh` re-lists the processes and worktrees now and counts the changes again.
  async function read({ refresh = false } = {}) {
    const folders = dirs ?? configDirs();
    if (refresh || !state.processes || now() - state.listedAt > PROCESSES_TTL_MS) {
      state.processes = await io.listProcesses();
      state.listedAt = now();
    }

    const sessions = await liveSessions(folders, state, io);
    const places = sessions.flatMap((session) => [session.cwd, ...session.claims]);
    const isNewPlace = places.some((place) => !worktreeOf(state.repos, place) && !state.outsideGit.has(normalizePath(place)));
    if (refresh || isNewPlace || now() - state.reposAt > REPOS_TTL_MS) {
      await listRepos(state, io, places);
      state.reposAt = now();
    }

    const view = sessions.map((session) => ({ session, held: heldOf(session, state.repos) }));
    const heldPaths = [...new Set(view.flatMap(({ held }) => held.map(({ worktree }) => worktree.path)))];
    if (refresh) {
      state.countedAt.clear();
    }

    const stale = heldPaths.filter((path) => now() - (state.countedAt.get(normalizePath(path)) ?? 0) > CHANGES_TTL_MS);
    if (stale.length && !state.counting) {
      state.counting = countAll(state, io, stale, now).finally(() => {
        state.counting = null;
      });
    }

    return {
      readAt: now(),
      configDirs: folders,
      sessions: view
        .filter(({ held }) => held.length > 0)
        .sort((a, b) => b.session.updatedAt - a.session.updatedAt)
        .map(({ session, held }) => describeSession(session, held, view, state)),
      outsideGit: view.filter(({ held }) => held.length === 0).map(({ session }) => ({ sessionId: session.sessionId, name: session.name, cwd: session.cwd, status: session.status })),
    };
  }

  // The worktree path `path` names (any spelling), when it is one of the repositories the board knows;
  // null otherwise. The file browser only ever reads inside such a root.
  function rootOf(path) {
    if (typeof path !== 'string' || path === '') {
      return null;
    }

    const key = normalizePath(path);
    for (const repo of state.repos) {
      for (const worktree of repo.worktrees) {
        if (!worktree.isBare && !worktree.isPrunable && normalizePath(worktree.path) === key) {
          return worktree.path;
        }
      }
    }

    return null;
  }

  // The other worktrees inside `root` (subagent ones under .claude/worktrees), relative to it: a search
  // of `root` leaves them out, as each is a slot of its own.
  function nestedIn(root) {
    const key = normalizePath(root);
    return state.repos
      .flatMap((repo) => repo.worktrees)
      .filter((worktree) => !worktree.isBare && normalizePath(worktree.path) !== key && isInside(worktree.path, root))
      // Sliced from git's own spelling: normalizePath lowercases, and ripgrep's globs see case.
      .map((worktree) => worktree.path.replace(/\\/g, '/').replace(/\/+$/, '').slice(key.length + 1));
  }

  // Resolves once the changes being counted now are in (tests, and a refresh that wants them).
  function settled() {
    return state.counting ?? Promise.resolve();
  }

  return { read, rootOf, nestedIn, settled };
}

// The worktree a path is in: the one with the longest path that holds it, as a worktree may sit inside
// another's folder (`.claude/worktrees`).
export function worktreeOf(repos, path) {
  let found;
  for (const repo of repos) {
    for (const worktree of repo.worktrees) {
      const isLonger = !found || normalizePath(worktree.path).length > normalizePath(found.worktree.path).length;
      if (!worktree.isBare && !worktree.isPrunable && isLonger && isInside(path, worktree.path)) {
        found = { repo, worktree };
      }
    }
  }

  return found;
}

// Where the session runs first, then the worktrees it edited files in, each once.
export function heldOf(session, repos) {
  const held = [];
  const runs = worktreeOf(repos, session.cwd);
  if (runs) {
    held.push({ ...runs, how: RUNS });
  }

  for (const claim of session.claims) {
    const found = worktreeOf(repos, claim);
    if (found && !held.some(({ worktree }) => worktree === found.worktree)) {
      held.push({ ...found, how: EDITS });
    }
  }

  return held;
}

function describeSession(session, held, view, state) {
  return {
    pid: session.pid,
    sessionId: session.sessionId,
    name: session.name,
    status: session.status,
    ...(session.waitingFor && { waitingFor: session.waitingFor }),
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    cwd: session.cwd,
    held: held.map(({ repo, worktree, how }) => {
      const main = repo.worktrees.find((one) => one.isMain);
      const key = normalizePath(worktree.path);
      const others = view
        .filter((other) => other.session !== session)
        .flatMap((other) => other.held.filter((one) => one.worktree === worktree).map((one) => ({ sessionId: other.session.sessionId, name: other.session.name, how: one.how })));
      return {
        path: worktree.path,
        repo: repo.name,
        label: labelOf(worktree, main),
        branch: worktree.branch,
        isMain: worktree.isMain,
        temporary: isTemporary(worktree.path),
        how,
        ...(state.changes.has(key) && { changes: state.changes.get(key) }),
        others,
      };
    }),
  };
}

async function liveSessions(folders, state, io) {
  const byPid = new Map();
  for (const folder of folders) {
    const registry = join(folder, SESSIONS_FOLDER);
    let names = [];
    try {
      names = (await readdir(registry)).filter(isSessionFile);
    } catch {
      continue;
    }

    // A session that ends between the listing and the read takes its file with it.
    const parsed = await Promise.all(names.map((name) => readFile(join(registry, name), 'utf8').then(parseSession, () => undefined)));
    for (const session of parsed) {
      if (session && !byPid.has(session.pid) && isAlive(session, state.processes, state.listedAt)) {
        byPid.set(session.pid, { ...session, configDir: folder });
      }
    }
  }

  // A resumed chat leaves the old process's file while that process lives on: one session id is one chat,
  // the one started last.
  const bySession = new Map();
  for (const session of byPid.values()) {
    const kept = bySession.get(session.sessionId);
    if (!kept || session.startedAt > kept.startedAt) {
      bySession.set(session.sessionId, session);
    }
  }

  return Promise.all([...bySession.values()].map(async (session) => {
    const claims = await readClaims(session.configDir, session.sessionId);
    return {
      ...session,
      cwd: await realPathOf(state, session.cwd),
      claims: await Promise.all(claims.map((claim) => realPathOf(state, claim))),
    };
  }));
}

// Read by session id, so the files of sessions long gone are never listed.
async function readClaims(folder, sessionId) {
  const file = claimFile(sessionId);
  if (!file) {
    return [];
  }

  return readFile(join(folder, CLAIMS_FOLDER, file), 'utf8').then(parseClaims, () => []);
}

// Where a place really is, past junctions and links, as git names it.
async function realPathOf(state, path) {
  const known = state.realPaths.get(path);
  if (known) {
    return known;
  }

  const real = await realpath(path).catch(() => path);
  state.realPaths.set(path, real);
  return real;
}

// One `git worktree list` per repository: a place inside one already listed asks nothing more.
async function listRepos(state, io, places) {
  const repos = [];
  const outsideGit = new Set();
  for (const place of places) {
    if (worktreeOf(repos, place) || outsideGit.has(normalizePath(place))) {
      continue;
    }

    const ran = await io.run('git', WORKTREE_ARGS, { cwd: place, timeoutMs: GIT_TIMEOUT_MS });
    const worktrees = ran.code === 0 ? parseWorktrees(ran.stdout) : [];
    const main = worktrees.find((worktree) => worktree.isMain);
    if (main && !repos.some((repo) => normalizePath(repo.worktrees[0].path) === normalizePath(main.path))) {
      repos.push({ name: folderOf(main.path), worktrees });
    }
    if (!worktreeOf(repos, place)) {
      outsideGit.add(normalizePath(place));
    }
  }

  state.repos = repos;
  state.outsideGit = outsideGit;
}

async function countAll(state, io, paths, now) {
  const queue = [...paths];
  const worker = async () => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      const ran = await io.run('git', STATUS_ARGS, { cwd: path, timeoutMs: GIT_TIMEOUT_MS });
      const key = normalizePath(path);
      state.changes.set(key, ran.code === 0 ? countChanges(ran.stdout) : null);
      state.countedAt.set(key, now());
    }
  };
  await Promise.all(Array.from({ length: Math.min(STATUS_PARALLEL, queue.length) }, worker));
}

// tasklist on Windows, ps elsewhere; undefined when neither answers (every session then counts as live).
async function defaultListProcesses(run) {
  const listing = process.platform === 'win32'
    ? await run('tasklist', ['/FO', 'CSV', '/NH'], { timeoutMs: PROCESS_TIMEOUT_MS })
    : await run('ps', ['-A', '-o', 'pid=,comm='], { timeoutMs: PROCESS_TIMEOUT_MS });
  return listing.code === 0 ? parseProcesses(listing.stdout) : undefined;
}
