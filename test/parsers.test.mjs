import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { countChanges, parseWorktrees } from '../src/git.mjs';
import { isInside, isTemporary, labelOf, normalizePath, resolveInside } from '../src/paths.mjs';
import { configDirs, isAlive, parseClaims, parseProcesses, parseSession } from '../src/sessions.mjs';
import { matchWorkspace } from '../src/workspaces.mjs';
import { removeDir, tempDir } from './helpers.mjs';

const dirs = [];
after(() => dirs.forEach(removeDir));

test('paths: Windows spellings of one folder are the same, a sibling prefix is not inside', () => {
  assert.equal(normalizePath('G:\\Code\\Repo\\'), 'g:/code/repo');
  assert.equal(normalizePath('/home/a/Repo/'), '/home/a/Repo');
  assert.ok(isInside('g:\\code\\repo\\src\\a.ts', 'G:/Code/Repo'));
  assert.ok(isInside('G:/Code/Repo', 'g:\\code\\repo'));
  assert.ok(!isInside('G:/Code/Repo-2/a.ts', 'G:/Code/Repo'));
  assert.ok(isTemporary('G:\\x\\.claude\\worktrees\\agent-1'));
  assert.ok(!isTemporary('G:/x/.claude-worktrees/agent-1'));
});

test('paths: a worktree label is what follows the main folder name, main is "main"', () => {
  const main = { path: 'G:/code-server', isMain: true };
  assert.equal(labelOf(main, main), 'main');
  assert.equal(labelOf({ path: 'G:/code-server-mailbox', isMain: false }, main), 'mailbox');
  assert.equal(labelOf({ path: 'G:/other/feature', isMain: false }, main), 'feature');
});

test('paths: resolveInside keeps the panel inside the root', () => {
  const root = join('G:', 'repo');
  assert.equal(resolveInside(root, ''), root);
  assert.equal(resolveInside(root, 'src/a.ts'), join(root, 'src', 'a.ts'));
  assert.equal(resolveInside(root, './src\\b.ts'), join(root, 'src', 'b.ts'));
  for (const bad of ['../x', 'src/../../x', '/etc/passwd', 'C:/Windows/win.ini', 'c:x', 'a\0b', 42]) {
    assert.equal(resolveInside(root, bad), null, String(bad));
  }
});

test('git: worktree list porcelain gives main first, branch without refs/heads, prunable and bare', () => {
  const listing = [
    'worktree G:/repo', 'HEAD 1111', 'branch refs/heads/main', '',
    'worktree G:/repo-feature', 'HEAD 2222', 'branch refs/heads/feature/x', '',
    'worktree G:/repo-detached', 'HEAD 3333', 'detached', '',
    'worktree G:/repo-gone', 'HEAD 4444', 'branch refs/heads/gone', 'prunable gitdir file points to non-existent location', '',
  ].join('\n');
  const worktrees = parseWorktrees(listing);
  assert.deepEqual(worktrees.map((w) => [w.path, w.branch, w.isMain, w.isPrunable]), [
    ['G:/repo', 'main', true, false],
    ['G:/repo-feature', 'feature/x', false, false],
    ['G:/repo-detached', '', false, false],
    ['G:/repo-gone', 'gone', false, true],
  ]);
  assert.equal(parseWorktrees('worktree /srv/bare.git\nbare\n')[0].isBare, true);
  assert.equal(countChanges(' M a\n?? b\n\n'), 2);
  assert.equal(countChanges(''), 0);
});

test('sessions: a registry file needs pid and cwd; the name falls back to the folder', () => {
  const session = parseSession(JSON.stringify({ pid: 7, sessionId: 'abc-1', cwd: 'G:\\code\\repo', status: 'waiting', waitingFor: 'permission', startedAt: 5, updatedAt: 9 }));
  assert.deepEqual(session, { pid: 7, sessionId: 'abc-1', name: 'repo', cwd: 'G:\\code\\repo', status: 'waiting', waitingFor: 'permission', startedAt: 5, updatedAt: 9, claims: [] });
  assert.equal(parseSession('{"pid":"7","cwd":"x"}'), undefined);
  assert.equal(parseSession('{"pid":7}'), undefined);
  assert.equal(parseSession('not json'), undefined);
  assert.equal(parseSession('null'), undefined);
});

test('sessions: claims keep only non-empty strings', () => {
  assert.deepEqual(parseClaims('{"folders":["G:/a",3,"","G:/b"]}'), ['G:/a', 'G:/b']);
  assert.deepEqual(parseClaims('{"folders":"G:/a"}'), []);
  assert.deepEqual(parseClaims('broken'), []);
});

test('sessions: a file counts while its pid runs Claude Code, not when Windows gave the pid to another program', () => {
  const processes = parseProcesses('"claude.exe","100","Console","1","1 K"\n"explorer.exe","200","Console","1","1 K"\n  300 node\n');
  assert.equal(processes.get(100), 'claude.exe');
  assert.equal(processes.get(300), 'node');
  assert.ok(isAlive({ pid: 100, startedAt: 0 }, processes, 1000));
  assert.ok(!isAlive({ pid: 200, startedAt: 0 }, processes, 1000));
  assert.ok(!isAlive({ pid: 999, startedAt: 500 }, processes, 1000));
  assert.ok(isAlive({ pid: 999, startedAt: 2000 }, processes, 1000), 'started after the listing');
  assert.ok(isAlive({ pid: 999, startedAt: 0 }, undefined, 0), 'no listing at all');
});

test('sessions: config folders are CLAUDE_CONFIG_DIR, ~/.claude and each Orca Claude profile home that has sessions', () => {
  const home = tempDir();
  dirs.push(home);
  const custom = join(home, 'custom');
  const appData = join(home, 'AppData', 'Roaming');
  const profile = join(appData, 'orca', 'claude-profiles', 'p1', 'home');
  for (const dir of [join(custom, 'sessions'), join(home, '.claude', 'sessions'), join(profile, 'sessions'), join(appData, 'orca', 'claude-profiles', 'p2', 'home')]) {
    mkdirSync(dir, { recursive: true });
  }

  const env = { CLAUDE_CONFIG_DIR: custom, USERPROFILE: home, HOME: home, APPDATA: appData, XDG_CONFIG_HOME: join(home, '.config') };
  const found = configDirs(env);
  assert.equal(found[0], custom);
  assert.equal(found[1], join(home, '.claude'));
  if (process.platform === 'win32') {
    assert.deepEqual(found.slice(2), [profile], 'p2 has no sessions folder');
  }
});

test('workspaces: an Orca workspace matches a worktree by path, any spelling, on this machine only', () => {
  const rows = [
    { id: 'remote', kind: 'worktree', name: 'r', path: 'G:/repo-a', hostId: 'ssh:box' },
    { id: 'ws-a', kind: 'worktree', name: 'feature/a', path: 'G:/repo-a', hostId: 'local' },
    { id: 'ws-b', kind: 'folder', name: 'b', path: 'G:\\Repo-B', hostId: null },
  ];
  assert.deepEqual(matchWorkspace(rows, 'g:\\repo-a\\'), { id: 'ws-a', name: 'feature/a', path: 'G:/repo-a' });
  assert.equal(matchWorkspace(rows, 'G:/repo-b').id, 'ws-b');
  assert.equal(matchWorkspace(rows, 'G:/repo-a/src'), null);
});
