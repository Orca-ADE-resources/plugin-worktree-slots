// One machine in a temp folder: two repositories (the first with a sibling worktree and a temporary
// .claude/worktrees one), a folder outside git, and a Claude Code config folder with four session files:
//   pid 101 "server-work"   runs in drone-server, edited files in drone-server-ldb and drone-client
//   pid 102 "ldb-review"    runs in drone-server-ldb
//   pid 103 "notes"         runs outside git
//   pid 104 "crashed"       its pid now belongs to explorer.exe: not alive
//   pid 105 "subagent"      runs in the temporary worktree
// Used by the unit tests and by the browser harness (test/harness.mjs --fixture).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { addWorktree, makeRepo, tempDir, write, writeSession } from './helpers.mjs';

const RETRY_OUTCOME = `package projectx.leaderboard;

// How a reward claim ended, so the GM tool can tell a retry from a first claim.
public enum RetryOutcome {
    GRANTED,
    ALREADY_CLAIMED,
    RETRY_LATER;

    public boolean isFinal() {
        return this != RETRY_LATER;
    }
}
`;

export function makeFixture() {
  const base = tempDir('wts-fixture-');
  const server = makeRepo(join(base, 'drone-server'), {
    'README.md': '# Drone server\n\nLeaderboard rewards: see RetryOutcome.\n',
    'src/projectx/leaderboard/RetryOutcome.java': RETRY_OUTCOME,
    'src/projectx/leaderboard/LdbRewards.java': 'package projectx.leaderboard;\n\nclass LdbRewards {\n    RetryOutcome claim() {\n        return RetryOutcome.GRANTED;\n    }\n}\n',
    'src/projectx/gm/GmLdbOps.java': 'package projectx.gm;\n\n// Tiếng Việt: trả RetryOutcome cho GM\nclass GmLdbOps {}\n',
    'docs/leaderboard.md': `# Leaderboard\n\nretryoutcome lower case, RETRYOUTCOME upper case.\n\n| 6 | ${'a long table cell '.repeat(5)}| \`LdbRewards.RetryOutcome\` |\n`,
    '.gitignore': 'build/\n',
  });
  const ldb = addWorktree(server, join(base, 'drone-server-ldb'), 'feature/leaderboard');
  const temporary = addWorktree(server, join(server, '.claude', 'worktrees', 'agent-1'), 'agent-1');
  const client = makeRepo(join(base, 'drone-client'), {
    'Assets/Scripts/Leaderboard/LdbPanel.cs': 'class LdbPanel { void Show() {} }\n',
    'README.md': '# Drone client\n',
  });
  const outside = join(base, 'notes');
  mkdirSync(outside, { recursive: true });

  // Uncommitted work: one changed file and one new file in the ldb worktree, an ignored build output.
  write(ldb, 'README.md', '# Drone server (ldb)\n');
  write(ldb, 'src/projectx/leaderboard/LdbSeason.java', 'class LdbSeason {}\n');
  write(server, 'build/out.txt', 'RetryOutcome in an ignored file\n');
  write(server, 'data/blob.bin', Buffer.from([0x52, 0x65, 0x74, 0x72, 0x79, 0, 1, 2, 3]));

  const config = join(base, 'config');
  const now = Date.now();
  writeSession(config, { pid: 101, sessionId: 'sess-server', name: 'server-work', cwd: server, status: 'busy', startedAt: now - 3_600_000, updatedAt: now - 1000 },
    [join(ldb, 'src', 'projectx'), client]);
  writeSession(config, { pid: 102, sessionId: 'sess-ldb', name: 'ldb-review', cwd: ldb, status: 'waiting', waitingFor: 'permission to run gradle', startedAt: now - 7_200_000, updatedAt: now - 5000 });
  writeSession(config, { pid: 103, sessionId: 'sess-notes', name: 'notes', cwd: outside, status: 'idle', startedAt: now - 60_000, updatedAt: now - 60_000 });
  writeSession(config, { pid: 104, sessionId: 'sess-crashed', name: 'crashed', cwd: server, status: 'busy', startedAt: now - 86_400_000, updatedAt: now - 86_400_000 });
  writeSession(config, { pid: 105, sessionId: 'sess-sub', name: 'subagent', cwd: temporary, status: 'idle', startedAt: now - 120_000, updatedAt: now - 120_000 });

  const processes = new Map([[101, 'claude.exe'], [102, 'claude.exe'], [103, 'node.exe'], [104, 'explorer.exe'], [105, 'claude.exe']]);
  return { base, config, server, ldb, temporary, client, outside, processes };
}
