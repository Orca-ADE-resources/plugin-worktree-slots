import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createBoard } from '../src/board.mjs';
import { normalizePath } from '../src/paths.mjs';
import { makeFixture } from './fixture.mjs';
import { removeDir, writeSession } from './helpers.mjs';

let fx;
const readers = [];
before(() => {
  fx = makeFixture();
});
// A git status still running in a folder keeps Windows from deleting it.
after(async () => {
  await Promise.all(readers.map((reader) => reader.settled()));
  removeDir(fx.base);
});

const boardFor = (fixture, listProcesses = async () => fixture.processes) => {
  const reader = createBoard({ dirs: [fixture.config], listProcesses });
  readers.push(reader);
  return reader;
};
const byName = (board, name) => board.sessions.find((session) => session.name === name);
const same = (a, b) => normalizePath(a) === normalizePath(b);

test('one session id is one session: the process started last, when an older one still runs', async () => {
  const dup = makeFixture();
  try {
    const now = Date.now();
    writeSession(dup.config, { pid: 106, sessionId: 'sess-ldb', name: 'ldb-review', cwd: dup.ldb, status: 'idle', startedAt: now - 86_400_000, updatedAt: now - 86_400_000 });
    const processes = new Map([...dup.processes, [106, 'claude.exe']]);
    const board = await boardFor(dup, async () => processes).read();
    const ldb = board.sessions.filter((s) => s.sessionId === 'sess-ldb');
    assert.equal(ldb.length, 1);
    assert.equal(ldb[0].pid, 102);
  } finally {
    await Promise.all(readers.map((reader) => reader.settled()));
    removeDir(dup.base);
  }
});

test('each live session with the worktrees it holds, newest activity first; dead and outside-git ones apart', async () => {
  const board = await boardFor(fx).read();
  assert.deepEqual(board.sessions.map((s) => s.name), ['server-work', 'ldb-review', 'subagent']);
  assert.deepEqual(board.outsideGit.map((s) => s.name), ['notes']);
  assert.ok(!board.sessions.some((s) => s.name === 'crashed'), 'its pid runs explorer.exe now');

  const work = byName(board, 'server-work');
  assert.deepEqual(work.held.map((h) => [h.repo, h.label, h.branch, h.how]), [
    ['drone-server', 'main', 'main', 'runs'],
    ['drone-server', 'ldb', 'feature/leaderboard', 'edits'],
    ['drone-client', 'main', 'main', 'edits'],
  ]);
  assert.ok(same(work.held[1].path, fx.ldb), 'a claim inside a worktree holds that worktree');

  const review = byName(board, 'ldb-review');
  assert.equal(review.waitingFor, 'permission to run gradle');
  assert.deepEqual(review.held[0].others, [{ sessionId: 'sess-server', name: 'server-work', how: 'edits' }]);
  assert.deepEqual(work.held[1].others, [{ sessionId: 'sess-ldb', name: 'ldb-review', how: 'runs' }]);
});

test('a session in a temporary worktree holds that one, not the main worktree around it', async () => {
  const board = await boardFor(fx).read();
  const sub = byName(board, 'subagent');
  assert.equal(sub.held.length, 1);
  assert.ok(same(sub.held[0].path, fx.temporary));
  assert.equal(sub.held[0].temporary, true);
});

test('uncommitted changes are counted in the background and show on the next read', async () => {
  const reader = boardFor(fx);
  const first = await reader.read();
  assert.equal(byName(first, 'ldb-review').held[0].changes, undefined, 'not counted yet');
  await reader.settled();
  const second = await reader.read();
  assert.equal(byName(second, 'ldb-review').held[0].changes, 2);
  assert.equal(byName(second, 'server-work').held[0].changes, 2, 'untracked data/ and the nested .claude/ worktree; build/ is ignored');
});

test('rootOf takes any spelling of a known worktree and nothing else', async () => {
  const reader = boardFor(fx);
  await reader.read();
  assert.ok(same(reader.rootOf(fx.ldb.toUpperCase()), fx.ldb));
  assert.ok(same(reader.rootOf(`${fx.client}\\`), fx.client));
  assert.equal(reader.rootOf(fx.outside), null);
  assert.equal(reader.rootOf(`${fx.ldb}/src`), null, 'a folder inside a worktree is not a root');
  assert.equal(reader.rootOf(undefined), null);
});

test('nestedIn names the worktrees inside another, for a search of the outer one to leave out', async () => {
  const reader = boardFor(fx);
  await reader.read();
  assert.deepEqual(reader.nestedIn(fx.server), ['.claude/worktrees/agent-1']);
  assert.deepEqual(reader.nestedIn(fx.ldb), []);
});

test('without a process listing every session file counts', async () => {
  const board = await boardFor(fx, async () => undefined).read();
  assert.ok(byName(board, 'crashed'));
});
