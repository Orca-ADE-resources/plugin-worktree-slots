import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { createAgents } from '../src/agents.mjs';
import { createBoard } from '../src/board.mjs';
import { createFiles } from '../src/files.mjs';
import { normalizePath } from '../src/paths.mjs';
import { createWorkspaces } from '../src/workspaces.mjs';
import { setup } from '../worker.mjs';
import { makeFixture } from './fixture.mjs';
import { removeDir } from './helpers.mjs';

let fx;
const boards = [];
before(() => {
  fx = makeFixture();
});
// A git status still running in a folder keeps Windows from deleting it.
after(async () => {
  await Promise.all(boards.map((board) => board.settled()));
  removeDir(fx.base);
});

// Orca's worker `orca` object, with a host that answers workspace.list from `rows`, agents.list from
// `agents` (each naming its workspaceId), terminal.focus with `focused`, and records every call.
function fakeOrca({ rows = [], agents = [], refuse = {}, focused = true } = {}) {
  const handlers = new Map();
  const calls = [];
  const logs = [];
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      if (refuse[method]) {
        const code = refuse[method].shift();
        if (code) {
          throw Object.assign(new Error(`refused: ${code}`), { code });
        }
      }

      if (method === 'agents.list') {
        return { agents: agents.filter((a) => a.workspaceId === params.workspaceId).map(({ workspaceId, ...agent }) => agent) };
      }
      if (method === 'terminal.focus') {
        return { focused };
      }

      return method === 'workspace.list' ? { workspaces: rows, truncated: false } : { ok: true };
    },
  };
  return {
    orca: { host, log: (line) => logs.push(line), panels: { handle: (name, fn) => handlers.set(name, fn) } },
    request: (name, input) => handlers.get(name)(input, { panel: { id: 'slots' } }),
    calls,
    logs,
    handlers,
  };
}

function start(options) {
  const fake = fakeOrca(options);
  const board = createBoard({ dirs: [fx.config], listProcesses: async () => fx.processes });
  boards.push(board);
  setup(fake.orca, { board, files: createFiles({ ripgrep: null }), workspaces: createWorkspaces(fake.orca.host), agents: createAgents(fake.orca.host) });
  return fake;
}

test('registers exactly the handlers the panel calls', () => {
  const fake = start();
  assert.deepEqual([...fake.handlers.keys()].sort(), ['board', 'grep', 'names', 'orca.back', 'orca.focus', 'orca.open', 'read', 'tree']);
});

// Orca's sidebar for the fixture: workspace "Leaderboard" at drone-server runs server-work's chat, the
// ldb worktree's workspace runs ldb-review's; the subagent in a temporary worktree is no Orca chat.
function orcaSidebar() {
  return {
    rows: [
      { id: 'ws-server', kind: 'worktree', name: 'Leaderboard', project: 'drone-server', path: fx.server, branch: 'main', hostId: 'local' },
      { id: 'ws-ldb', kind: 'worktree', name: 'feature/leaderboard', project: 'drone-server', path: fx.ldb.replace(/\\/g, '/'), branch: 'feature/leaderboard', hostId: 'local' },
      { id: 'ws-remote', kind: 'worktree', name: 'remote', path: fx.server, branch: 'main', hostId: 'ssh:box' },
    ],
    agents: [
      { workspaceId: 'ws-server', terminalId: 'term-server', title: 'Leaderboard tiếp nối handoff', agent: 'claude', state: 'working', stateStartedAt: 1, sessionId: 'sess-server' },
      { workspaceId: 'ws-ldb', terminalId: 'term-ldb', title: 'Review LDB', agent: 'claude', state: 'blocked', stateStartedAt: 1, sessionId: 'sess-ldb' },
    ],
  };
}

test('board: each session is named as Orca names its chat, by Claude\'s session id', async () => {
  const fake = start(orcaSidebar());
  const shown = await fake.request('board', {});
  const byName = Object.fromEntries(shown.sessions.map((s) => [s.name, s.orca]));
  assert.deepEqual(byName['server-work'], { workspaceId: 'ws-server', name: 'Leaderboard', project: 'drone-server', title: 'Leaderboard tiếp nối handoff', terminalId: 'term-server', state: 'working' });
  assert.equal(byName['ldb-review'].name, 'feature/leaderboard');
  assert.equal(byName.subagent, null);
  assert.equal(shown.outsideGit[0].orca, null);
  assert.equal(shown.agentsError, null);
  // Asked only the local workspaces a live session works in.
  assert.deepEqual(fake.calls.filter((c) => c.method === 'agents.list').map((c) => c.params.workspaceId).sort(), ['ws-ldb', 'ws-server']);
});

test('board: Orca refusing agents.list names a session by the one workspace at its folder, and says why', async () => {
  const sidebar = orcaSidebar();
  const fake = start({ ...sidebar, refuse: { 'agents.list': ['capability_denied'] } });
  const shown = await fake.request('board', {});
  const byName = Object.fromEntries(shown.sessions.map((s) => [s.name, s.orca]));
  assert.deepEqual(byName['server-work'], { workspaceId: 'ws-server', name: 'Leaderboard', project: 'drone-server', title: null, terminalId: null, state: null });
  assert.equal(byName.subagent, null);
  assert.match(shown.agentsError, /capability_denied/);
  assert.equal(fake.calls.filter((c) => c.method === 'agents.list').length, 1);
});

test('orca.focus shows the terminal of the session\'s chat, and nothing for a session Orca does not run', async () => {
  const fake = start(orcaSidebar());
  await fake.request('board', {});
  const res = await fake.request('orca.focus', { sessionId: 'sess-server' });
  assert.equal(res.ok, true);
  assert.deepEqual(fake.calls.at(-1), { method: 'terminal.focus', params: { terminalId: 'term-server' } });

  const before = fake.calls.length;
  const refused = await fake.request('orca.focus', { sessionId: 'sess-sub' });
  assert.equal(refused.ok, false);
  assert.equal(fake.calls.length, before);
});

test('orca.focus says so when Orca did not move to the chat', async () => {
  const fake = start({ ...orcaSidebar(), focused: false });
  await fake.request('board', {});
  const res = await fake.request('orca.focus', { sessionId: 'sess-ldb' });
  assert.equal(res.ok, false);
  assert.match(res.message, /bấm lại/);
});

test('board: each held worktree says whether it is an Orca workspace', async () => {
  const fake = start({ rows: [{ id: 'ws-ldb', kind: 'worktree', name: 'feature/leaderboard', path: fx.ldb.replace(/\\/g, '/'), branch: 'feature/leaderboard', hostId: 'local' }] });
  const shown = await fake.request('board', {});
  const work = shown.sessions.find((s) => s.name === 'server-work');
  assert.deepEqual(work.held.map((h) => h.orca?.id ?? null), [null, 'ws-ldb', null]);
  assert.equal(shown.orcaError, null);
});

test('board: Orca refusing workspace.list leaves the board and says why', async () => {
  const fake = start({ refuse: { 'workspace.list': ['consent_required'] } });
  const shown = await fake.request('board', {});
  assert.ok(shown.sessions.length > 0);
  assert.match(shown.orcaError, /consent_required/);
});

test('file handlers read only inside a worktree a live session holds', async () => {
  const fake = start();
  const tree = await fake.request('tree', { root: fx.ldb, dir: 'src/projectx' });
  assert.deepEqual(tree.entries.map((e) => e.name), ['gm', 'leaderboard']);
  const names = await fake.request('names', { root: fx.ldb, query: 'season' });
  assert.equal(names.results[0].path, 'src/projectx/leaderboard/LdbSeason.java');
  const grep = await fake.request('grep', { root: fx.ldb, query: 'RetryOutcome', wholeWord: true });
  assert.ok(grep.matches > 0);
  const read = await fake.request('read', { root: fx.ldb, path: 'README.md' });
  assert.equal(read.text, '# Drone server (ldb)\n');

  await assert.rejects(fake.request('read', { root: fx.outside, path: 'x' }), { code: 'unknown_root' });
  await assert.rejects(fake.request('read', { root: join(fx.ldb, 'src'), path: 'x' }), { code: 'unknown_root' });
  await assert.rejects(fake.request('read', { root: fx.ldb, path: '../drone-client/README.md' }), { code: 'bad_path' });
});

test('orca.open: a file goes to Orca\'s editor of that workspace, then the workspace is shown', async () => {
  const fake = start({ rows: [{ id: 'ws-ldb', kind: 'worktree', name: 'feature/leaderboard', path: fx.ldb, hostId: 'local' }] });
  const res = await fake.request('orca.open', { root: fx.ldb, path: 'src/projectx/leaderboard/RetryOutcome.java' });
  assert.equal(res.ok, true);
  const acts = fake.calls.filter((c) => c.method !== 'workspace.list');
  assert.equal(acts[0].method, 'editor.open');
  assert.equal(acts[0].params.workspaceId, 'ws-ldb');
  assert.equal(normalizePath(acts[0].params.path), normalizePath(join(fx.ldb, 'src', 'projectx', 'leaderboard', 'RetryOutcome.java')));
  assert.deepEqual(acts[1], { method: 'workspace.open', params: { workspaceId: 'ws-ldb' } });
  assert.equal(acts.length, 2);
});

test('orca.open: Explorer / Search open Orca\'s own view after showing the workspace', async () => {
  const fake = start({ rows: [{ id: 'ws-ldb', kind: 'worktree', name: 'l', path: fx.ldb, hostId: 'local' }] });
  await fake.request('orca.open', { root: fx.ldb, view: 'search' });
  await fake.request('orca.open', { root: fx.ldb, view: 'explorer' });
  const acts = fake.calls.filter((c) => c.method !== 'workspace.list').map((c) => c.params.action ?? c.method);
  assert.deepEqual(acts, ['workspace.open', 'sidebar.search.toggle', 'workspace.open', 'sidebar.explorer.toggle']);
});

test('orca.open: an absolute path Orca refuses is sent again relative to the workspace', async () => {
  const fake = start({ rows: [{ id: 'ws-ldb', kind: 'worktree', name: 'l', path: fx.ldb, hostId: 'local' }], refuse: { 'editor.open': ['invalid_params'] } });
  const res = await fake.request('orca.open', { root: fx.ldb, path: 'README.md' });
  assert.equal(res.ok, true);
  const opens = fake.calls.filter((c) => c.method === 'editor.open');
  assert.equal(opens.length, 2);
  assert.equal(opens[1].params.path, 'README.md');
  assert.equal(fake.logs.length, 1);
});

test('orca.open: a worktree that is no Orca workspace is refused without touching Orca', async () => {
  const fake = start({ rows: [] });
  const res = await fake.request('orca.open', { root: fx.client, view: 'search' });
  assert.equal(res.ok, false);
  assert.match(res.message, /chưa là workspace/);
  assert.deepEqual(fake.calls.map((c) => c.method), ['workspace.list']);
});

test('orca.back runs Orca\'s own history back', async () => {
  const fake = start();
  await fake.request('orca.back', {});
  assert.deepEqual(fake.calls, [{ method: 'commands.run', params: { action: 'worktree.history.back' } }]);
});
