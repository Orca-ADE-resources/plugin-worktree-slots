// Reads the same files the worktree-slots mod reads and writes (its hooks/sessions.ts):
//   <config>/sessions/<pid>.json                Claude Code's own registry, one file per running session
//   <config>/worktree-slots/claims/<id>.json    { folders: [...] }: worktrees a session edited files in
// Neither is a public API, so every field is read defensively. Nothing here writes.
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const SESSIONS_FOLDER = 'sessions';
export const CLAIMS_FOLDER = join('worktree-slots', 'claims');
const SESSION_FILE = /^\d+\.json$/;
const SESSION_ID = /^[\w-]+$/;
// Windows hands a dead process's id to the next program soon, so an id alone does not keep a crashed
// session's file alive: the process must still be one Claude Code runs as.
const ENGINE_IMAGE = /claude|node|bun/i;
// `"claude.exe","876668","Console","1","172,992 K"` from tasklist; `  876668 claude` from ps.
const CSV_PROCESS = /^"([^"]*)","(\d+)"/;
const PS_PROCESS = /^\s*(\d+)\s+(.+?)\s*$/;
// Orca runs Claude Code with CLAUDE_CONFIG_DIR set to a profile home of its own; its `sessions` folder
// is a real folder there, while `worktree-slots` is a junction back to ~/.claude.
const ORCA_PROFILES = 'claude-profiles';
const ORCA_PROFILE_HOME = 'home';

export function isSessionFile(name) {
  return SESSION_FILE.test(name);
}

export function parseSession(text) {
  try {
    const raw = JSON.parse(text);
    const { pid, cwd } = raw ?? {};
    if (typeof pid !== 'number' || typeof cwd !== 'string' || cwd === '') {
      return undefined;
    }

    return {
      pid,
      sessionId: stringOf(raw.sessionId),
      name: stringOf(raw.name) || folderName(cwd),
      cwd,
      status: stringOf(raw.status),
      ...(typeof raw.waitingFor === 'string' && { waitingFor: raw.waitingFor }),
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
      claims: [],
    };
  } catch {
    return undefined;
  }
}

// The claim file of a session, or undefined for an id that is no file name.
export function claimFile(sessionId) {
  return SESSION_ID.test(sessionId) ? `${sessionId}.json` : undefined;
}

export function parseClaims(text) {
  try {
    const { folders } = JSON.parse(text) ?? {};
    return Array.isArray(folders) ? folders.filter((folder) => typeof folder === 'string' && folder !== '') : [];
  } catch {
    return [];
  }
}

// Each running process's id and program, from `tasklist /FO CSV /NH` on Windows or `ps -A -o pid=,comm=`.
export function parseProcesses(listing) {
  const processes = new Map();
  for (const line of String(listing).split(/\r?\n/)) {
    const csv = CSV_PROCESS.exec(line);
    const ps = csv ? undefined : PS_PROCESS.exec(line);
    if (csv) {
      processes.set(Number(csv[2]), csv[1]);
    } else if (ps) {
      processes.set(Number(ps[1]), ps[2]);
    }
  }

  return processes;
}

// A session's file outlives a process that crashed. It counts while its process runs, or when the
// session started after the processes were last listed; with no listing at all, it counts.
export function isAlive(session, processes, listedAt) {
  if (!processes) {
    return true;
  }

  const image = processes.get(session.pid);
  return image === undefined ? session.startedAt > listedAt : ENGINE_IMAGE.test(image);
}

// Every Claude Code configuration folder sessions on this machine write to: CLAUDE_CONFIG_DIR, the real
// ~/.claude, and each Orca profile home. Only folders that exist.
export function configDirs(env = process.env) {
  const dirs = [];
  if (env.CLAUDE_CONFIG_DIR) {
    dirs.push(env.CLAUDE_CONFIG_DIR);
  }

  const home = env.USERPROFILE || env.HOME || homedir();
  dirs.push(join(home, '.claude'));
  for (const orcaData of orcaDataDirs(env, home)) {
    const profiles = join(orcaData, ORCA_PROFILES);
    try {
      for (const entry of readdirSync(profiles, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          dirs.push(join(profiles, entry.name, ORCA_PROFILE_HOME));
        }
      }
    } catch {
      // No Orca on this machine, or no Claude profile in it.
    }
  }

  return dirs.filter((dir) => existsSync(join(dir, SESSIONS_FOLDER)));
}

function orcaDataDirs(env, home) {
  if (process.platform === 'win32') {
    return [join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'orca')];
  }
  if (process.platform === 'darwin') {
    return [join(home, 'Library', 'Application Support', 'orca')];
  }

  return [join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca')];
}

function stringOf(value) {
  return typeof value === 'string' ? value : '';
}

function folderName(path) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}
