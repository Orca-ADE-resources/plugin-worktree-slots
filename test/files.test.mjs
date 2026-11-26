import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createFiles, findRipgrep, parseRipgrepMatch, rankNames } from '../src/files.mjs';
import { makeFixture } from './fixture.mjs';
import { removeDir, write } from './helpers.mjs';

let fx;
before(() => {
  fx = makeFixture();
  // Bigger than what one read sends to the panel.
  write(fx.server, 'docs/big.txt', `${'x'.repeat(99)}\n`.repeat(6000));
});
after(() => removeDir(fx.base));

const ripgrep = findRipgrep();
const engines = [['scan', createFiles({ ripgrep: null })], ...(ripgrep ? [['ripgrep', createFiles({ ripgrep })]] : [])];

test('ripgrep is found (Orca ships one); without it the scan answers the same', () => {
  assert.ok(ripgrep, 'no ripgrep: only the scan is tested');
});

test('one folder level: folders first, .git left out, nothing outside the root', async () => {
  const files = createFiles({ ripgrep: null });
  const top = await files.listDir(fx.server, '');
  assert.ok(!top.entries.some((e) => e.name === '.git'));
  const kinds = top.entries.map((e) => e.kind);
  assert.deepEqual(kinds, [...kinds].sort((a, b) => Number(b === 'dir') - Number(a === 'dir')), 'folders before files');
  assert.ok(top.entries.some((e) => e.path === 'src' && e.kind === 'dir'));

  const leaderboard = await files.listDir(fx.server, 'src/projectx/leaderboard');
  assert.deepEqual(leaderboard.entries.map((e) => e.path), ['src/projectx/leaderboard/LdbRewards.java', 'src/projectx/leaderboard/RetryOutcome.java']);
  await assert.rejects(files.listDir(fx.server, '../drone-client'), { code: 'bad_path' });
  await assert.rejects(files.listDir(fx.server, fx.client), { code: 'bad_path' });
});

test('the file list is what git tracks or would add: ignored build output is not in it', async () => {
  const list = await createFiles({ ripgrep: null }).fileList(fx.ldb);
  assert.ok(list.includes('src/projectx/leaderboard/LdbSeason.java'), 'untracked, not ignored');
  assert.ok(list.includes('src/projectx/leaderboard/RetryOutcome.java'));
  const serverList = await createFiles({ ripgrep: null }).fileList(fx.server);
  assert.ok(!serverList.some((path) => path.startsWith('build/')));
});

test('names: file name start beats file name contains beats path words beats letters in order', () => {
  const files = ['src/a/RetryOutcome.java', 'src/retry/Other.java', 'docs/MyRetry.md', 'src/RetryOutcomeTest.java', 'src/r_e_t_r_y.txt'];
  assert.deepEqual(rankNames(files, 'retry').map((r) => [r.path, r.rank]), [
    ['src/a/RetryOutcome.java', 0],
    ['src/RetryOutcomeTest.java', 0],
    ['docs/MyRetry.md', 1],
    ['src/retry/Other.java', 2],
    ['src/r_e_t_r_y.txt', 3],
  ]);
  assert.deepEqual(rankNames(files, 'retry test').map((r) => r.path), ['src/RetryOutcomeTest.java']);
  assert.deepEqual(rankNames(files, '   '), []);
});

test('names search over a worktree', async () => {
  const found = await createFiles({ ripgrep: null }).findNames(fx.server, 'ldbrew');
  assert.equal(found.results[0].path, 'src/projectx/leaderboard/LdbRewards.java');
  assert.ok(found.files >= 6);
});

for (const [engine, files] of engines) {
  test(`contents (${engine}): matches by file and line, highlight offsets in characters, ignored, binary and nested worktree files skipped`, async () => {
    const res = await files.grep(fx.server, { query: 'RetryOutcome', exclude: ['.claude/worktrees/agent-1'] });
    assert.equal(res.engine, engine);
    const paths = res.files.map((f) => f.path).sort();
    assert.deepEqual(paths, ['README.md', 'docs/leaderboard.md', 'src/projectx/gm/GmLdbOps.java', 'src/projectx/leaderboard/LdbRewards.java', 'src/projectx/leaderboard/RetryOutcome.java']);
    const vietnamese = res.files.find((f) => f.path.endsWith('GmLdbOps.java')).matches[0];
    assert.equal(vietnamese.line, 3);
    const [start, end] = vietnamese.ranges[0];
    assert.equal(vietnamese.text.slice(start, end), 'RetryOutcome', 'offsets count characters, not UTF-8 bytes');
  });

  test(`contents (${engine}): case, whole word and regex options`, async () => {
    const exact = await files.grep(fx.ldb, { query: 'RETRYOUTCOME', caseSensitive: true });
    assert.deepEqual(exact.files.map((f) => f.path), ['docs/leaderboard.md'], 'the only upper-case spelling');
    const loose = await files.grep(fx.ldb, { query: 'RETRYOUTCOME' });
    assert.equal(loose.files.length, 4, 'any case: every file that names it');
    const word = await files.grep(fx.ldb, { query: 'retry', wholeWord: true });
    assert.deepEqual(word.files.map((f) => [f.path, f.matches[0].line]), [['src/projectx/leaderboard/RetryOutcome.java', 3]], 'the comment, not RetryOutcome');
    const regex = await files.grep(fx.ldb, { query: 'RETRY_\\w+', regex: true, caseSensitive: true });
    assert.deepEqual(regex.files.map((f) => f.path), ['src/projectx/leaderboard/RetryOutcome.java']);
    const broken = await files.grep(fx.server, { query: '(', regex: true });
    assert.match(broken.error, /Regex/);
  });
}

test('contents (ripgrep): a search aborted by the panel stops and answers', { skip: !ripgrep }, async () => {
  const controller = new AbortController();
  const pending = createFiles({ ripgrep }).grep(fx.server, { query: 'x' }, controller.signal);
  controller.abort();
  const res = await pending;
  assert.equal(res.engine, 'ripgrep');
});

test('parseRipgrepMatch keeps match lines only and strips ./ from paths', () => {
  const line = JSON.stringify({ type: 'match', data: { path: { text: './src/a.ts' }, lines: { text: 'héllo world\n' }, line_number: 4, submatches: [{ match: { text: 'world' }, start: 7, end: 12 }] } });
  assert.deepEqual(parseRipgrepMatch(line), { path: 'src/a.ts', match: { line: 4, text: 'héllo world', ranges: [[6, 11]] } });
  assert.equal(parseRipgrepMatch('{"type":"begin","data":{}}'), undefined);
  assert.equal(parseRipgrepMatch('garbage'), undefined);
});

test('read: text, binary, cut at the size the panel takes, never outside the root', async () => {
  const files = createFiles({ ripgrep: null });
  const text = await files.readText(fx.server, 'src/projectx/leaderboard/RetryOutcome.java');
  assert.match(text.text, /public enum RetryOutcome/);
  assert.equal(text.truncated, false);
  const binary = await files.readText(fx.server, 'data/blob.bin');
  assert.equal(binary.binary, true);
  assert.equal(binary.text, undefined);
  const big = await files.readText(fx.server, 'docs/big.txt');
  assert.equal(big.truncated, true);
  assert.ok(big.text.length <= 512 * 1024);
  await assert.rejects(files.readText(fx.server, '../drone-client/README.md'), { code: 'bad_path' });
  await assert.rejects(files.readText(fx.server, ''), { code: 'bad_path' });
  await assert.rejects(files.readText(fx.server, 'src'), { code: 'not_a_file' });
});
