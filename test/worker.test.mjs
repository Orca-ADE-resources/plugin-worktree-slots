import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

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

// Orca's worker `orca` object, with a host that answers workspace.list from `rows` and records the rest.
function fakeOrca({ rows = [], refuse = {} } = {}) {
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
  setup(fake.orca, { board, files: createFiles({ ripgrep: null }), workspaces: createWorkspaces(fake.orca.host) });
  return fake;
}

test('registers exactly the handlers the panel calls', () => {
  const fake = start();
  assert.deepEqual([...fake.handlers.keys()].sort(), ['board', 'grep', 'names', 'orca.back', 'orca.open', 'read', 'tree']);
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
