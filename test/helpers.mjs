// Fixtures for the tests: real git repositories with worktrees in a temp folder, and a Claude Code
// configuration folder holding session files and claim files the way Claude Code and the mod write them.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function tempDir(prefix = 'wts-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

export function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function write(root, rel, content) {
  const file = join(root, ...rel.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

// A repository with one commit holding `files` ({ 'src/a.txt': 'text' }).
export function makeRepo(path, files) {
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  for (const [rel, content] of Object.entries(files)) {
    write(path, rel, content);
  }

  git(path, 'add', '-A');
  git(path, 'commit', '-q', '-m', 'init');
  return path;
}

export function addWorktree(repo, path, branch) {
  git(repo, 'worktree', 'add', '-q', '-b', branch, path);
  return path;
}

// <config>/sessions/<pid>.json and <config>/worktree-slots/claims/<sessionId>.json.
export function writeSession(config, session, claims) {
  write(config, `sessions/${session.pid}.json`, JSON.stringify(session));
  if (claims) {
    write(config, `worktree-slots/claims/${session.sessionId}.json`, JSON.stringify({ folders: claims }));
  }
}
