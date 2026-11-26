// The file browser behind the panel: one folder level, file names, file contents and one file's text,
// always inside a worktree root the board knows (the worker checks that before calling here). Read-only.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { normalizePath, resolveInside, toRel } from './paths.mjs';
import { run as defaultRun } from './run.mjs';

const MAX_DIR_ENTRIES = 3000;
const FILE_LIST_TTL_MS = 30_000;
const GIT_TIMEOUT_MS = 20_000;
// Tracked files and untracked ones git does not ignore, NUL separated, paths as written.
const LS_FILES_ARGS = ['-c', 'core.quotepath=off', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'];
// Without git: a walk that skips these and stops at the cap.
const WALK_SKIP = new Set(['.git', 'node_modules']);
const MAX_WALK_FILES = 100_000;
const MAX_NAME_RESULTS = 200;
const MAX_MATCHES = 1000;
const MAX_MATCHES_PER_FILE = 50;
const MAX_LINE_CHARS = 400;
const GREP_TIMEOUT_MS = 20_000;
const SCAN_MAX_FILE_BYTES = 1024 * 1024;
const SCAN_MAX_FILES = 20_000;
const BINARY_SNIFF_BYTES = 8000;
// An answer to the panel is at most 1 MiB of JSON: the text sent stays well under it.
const MAX_READ_BYTES = 512 * 1024;
const SKIPPED_DIR = '.git';

// Orca ships ripgrep; the worker runs under Orca's own executable, so it sits next to it. Then PATH.
export function findRipgrep(env = process.env) {
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const platformDir = `${process.platform}-${process.arch}`;
  const candidates = [
    env.WORKTREE_SLOTS_RG,
    join(dirname(process.execPath), 'resources', 'ripgrep', platformDir, exe),
    process.resourcesPath && join(process.resourcesPath, 'ripgrep', platformDir, exe),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'ripgrep', platformDir, exe),
  ].filter(Boolean);
  const bundled = candidates.find((path) => existsSync(path));
  if (bundled) {
    return bundled;
  }

  const pathDirs = String(env.PATH || env.Path || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  return pathDirs.map((dir) => join(dir, exe)).find((path) => existsSync(path)) ?? null;
}

export function createFiles({ run = defaultRun, ripgrep = findRipgrep(), now = Date.now } = {}) {
  const lists = new Map();

  // One level of `rel` inside `root`: folders first, then files, `.git` left out.
  async function listDir(root, rel = '') {
    const dir = resolveInside(root, rel);
    if (!dir) {
      throw badPath(rel);
    }

    const entries = await readdir(dir, { withFileTypes: true });
    const shown = entries.filter((entry) => entry.name !== SKIPPED_DIR);
    const items = await Promise.all(shown.slice(0, MAX_DIR_ENTRIES).map(async (entry) => {
      const isLink = entry.isSymbolicLink();
      // A junction or link to a folder opens like a folder.
      const isDir = entry.isDirectory() || (isLink && (await stat(join(dir, entry.name)).then((s) => s.isDirectory(), () => false)));
      return { name: entry.name, path: toRel(rel ? `${toRel(rel)}/${entry.name}` : entry.name), kind: isDir ? 'dir' : 'file', ...(isLink && { link: true }) };
    }));
    items.sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    return { entries: items, truncated: shown.length > MAX_DIR_ENTRIES };
  }

  // Every file of the worktree as a relative path: what git tracks or would add, else a capped walk.
  async function fileList(root) {
    const key = normalizePath(root);
    const cached = lists.get(key);
    if (cached && now() - cached.at < FILE_LIST_TTL_MS) {
      return cached.files;
    }

    const ran = await run('git', LS_FILES_ARGS, { cwd: root, timeoutMs: GIT_TIMEOUT_MS });
    const files = ran.code === 0 ? [...new Set(ran.stdout.split('\0').filter(Boolean).map(toRel))] : await walk(root);
    lists.set(key, { at: now(), files });
    return files;
  }

  async function findNames(root, query) {
    const files = await fileList(root);
    const ranked = rankNames(files, query);
    return { results: ranked.slice(0, MAX_NAME_RESULTS), total: ranked.length, truncated: ranked.length > MAX_NAME_RESULTS, files: files.length };
  }

  // Lines matching `query`, grouped by file. ripgrep when there is one, else a scan of fileList.
  // `exclude`: folders (relative) left out, the worktrees nested in this one.
  async function grep(root, { query, caseSensitive = false, regex = false, wholeWord = false, exclude = [] } = {}, signal) {
    if (typeof query !== 'string' || query === '') {
      return { files: [], matches: 0, truncated: false, engine: 'none' };
    }
    if (regex) {
      try {
        new RegExp(query);
      } catch (err) {
        return { files: [], matches: 0, truncated: false, engine: 'none', error: `Regex lỗi: ${err.message}` };
      }
    }

    const options = { query, caseSensitive, regex, wholeWord, exclude };
    if (ripgrep) {
      return grepWithRipgrep(ripgrep, root, options, signal);
    }

    const files = (await fileList(root)).filter((path) => !exclude.some((folder) => path === folder || path.startsWith(`${folder}/`)));
    return grepByScan(root, files, options, signal);
  }

  // The text of one file, cut at MAX_READ_BYTES; a file with a NUL byte near the start is binary.
  async function readText(root, rel) {
    const file = resolveInside(root, rel);
    if (!file || !rel) {
      throw badPath(rel);
    }

    const info = await stat(file);
    if (!info.isFile()) {
      throw Object.assign(new Error(`${rel} không phải file`), { code: 'not_a_file' });
    }

    const handle = await open(file, 'r');
    try {
      const size = Math.min(info.size, MAX_READ_BYTES);
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      const bytes = buffer.subarray(0, bytesRead);
      if (isBinary(bytes)) {
        return { path: toRel(rel), size: info.size, binary: true };
      }

      return { path: toRel(rel), size: info.size, text: bytes.toString('utf8'), truncated: info.size > bytesRead };
    } finally {
      await handle.close();
    }
  }

  return { listDir, fileList, findNames, grep, readText, ripgrep };
}

// Best first: the file name starts with the query, then contains it, then the path holds every word of
// it; last, the file name holds its letters in order. Shorter paths first within a rank.
export function rankNames(files, query) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) {
    return [];
  }

  const words = needle.split(/\s+/);
  const ranked = [];
  for (const path of files) {
    const lower = path.toLowerCase();
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    let rank = -1;
    if (base.startsWith(needle)) {
      rank = 0;
    } else if (base.includes(needle)) {
      rank = 1;
    } else if (words.every((word) => lower.includes(word))) {
      rank = 2;
    } else if (!needle.includes(' ') && isSubsequence(needle, base)) {
      rank = 3;
    }
    if (rank >= 0) {
      ranked.push({ path, rank });
    }
  }

  ranked.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return ranked;
}

function isSubsequence(needle, text) {
  let at = 0;
  for (const char of text) {
    if (char === needle[at]) {
      at++;
      if (at === needle.length) {
        return true;
      }
    }
  }

  return false;
}

function grepWithRipgrep(rg, root, { query, caseSensitive, regex, wholeWord, exclude }, signal) {
  const args = [
    '--json', '--hidden', '--glob', `!${SKIPPED_DIR}`,
    ...exclude.flatMap((folder) => ['--glob', `!${folder}`]),
    '--max-columns', String(MAX_LINE_CHARS), '--max-columns-preview',
    '--max-count', String(MAX_MATCHES_PER_FILE), '--max-filesize', '2M',
    caseSensitive ? '--case-sensitive' : '--ignore-case',
    ...(regex ? [] : ['--fixed-strings']),
    ...(wholeWord ? ['--word-regexp'] : []),
    '--regexp', query, '--', '.',
  ];

  return new Promise((resolve) => {
    const byFile = new Map();
    let matches = 0;
    let truncated = false;
    let pending = '';
    let finished = false;
    const child = spawn(rg, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const stop = () => {
      truncated = true;
      child.kill();
    };
    const timer = setTimeout(stop, GREP_TIMEOUT_MS);
    signal?.addEventListener('abort', stop, { once: true });
    const finish = (error) => {
      if (finished) {
        return;
      }

      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve({ files: [...byFile.values()], matches, truncated, engine: 'ripgrep', ...(error && { error }) });
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (matches >= MAX_MATCHES) {
          stop();
          return;
        }

        const hit = parseRipgrepMatch(line);
        if (!hit) {
          continue;
        }

        const entry = byFile.get(hit.path) ?? { path: hit.path, matches: [] };
        entry.matches.push(hit.match);
        byFile.set(hit.path, entry);
        matches++;
      }
    });
    child.on('error', (err) => finish(`Không chạy được ripgrep: ${err.message}`));
    child.on('close', () => finish());
  });
}

// One `--json` line of ripgrep: a match, or undefined for begin / end / summary lines.
export function parseRipgrepMatch(line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (event?.type !== 'match') {
    return undefined;
  }

  const data = event.data;
  const path = data.path?.text;
  const raw = data.lines?.text;
  if (typeof path !== 'string' || typeof raw !== 'string') {
    return undefined;
  }

  const text = raw.replace(/\r?\n$/, '');
  // ripgrep gives byte offsets into the UTF-8 line; the panel needs character offsets.
  const bytes = Buffer.from(text, 'utf8');
  const toChar = (offset) => bytes.subarray(0, offset).toString('utf8').length;
  const ranges = (data.submatches ?? []).map((sub) => [toChar(sub.start), toChar(sub.end)]).filter(([start, end]) => end <= text.length && start < end);
  return { path: toRel(path), match: { line: data.line_number, text: clip(text), ranges: clipRanges(ranges) } };
}

async function grepByScan(root, files, { query, caseSensitive, regex, wholeWord }, signal) {
  const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(wholeWord ? `\\b(?:${source})\\b` : source, caseSensitive ? 'g' : 'gi');
  const deadline = Date.now() + GREP_TIMEOUT_MS;
  const found = [];
  let matches = 0;
  let truncated = false;
  for (const [index, rel] of files.entries()) {
    if (index >= SCAN_MAX_FILES || matches >= MAX_MATCHES || Date.now() > deadline || signal?.aborted) {
      truncated = true;
      break;
    }

    const file = join(root, rel);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile() || info.size > SCAN_MAX_FILE_BYTES) {
      continue;
    }

    const bytes = await readFile(file).catch(() => null);
    if (!bytes || isBinary(bytes.subarray(0, BINARY_SNIFF_BYTES))) {
      continue;
    }

    const hits = [];
    bytes.toString('utf8').split(/\r?\n/).forEach((text, lineIndex) => {
      if (hits.length >= MAX_MATCHES_PER_FILE || matches + hits.length >= MAX_MATCHES) {
        return;
      }

      const ranges = [...text.matchAll(pattern)].filter((m) => m[0] !== '').map((m) => [m.index, m.index + m[0].length]);
      if (ranges.length) {
        hits.push({ line: lineIndex + 1, text: clip(text), ranges: clipRanges(ranges) });
      }
    });
    if (hits.length) {
      found.push({ path: rel, matches: hits });
      matches += hits.length;
    }
  }

  return { files: found, matches, truncated, engine: 'scan' };
}

// A long line keeps MAX_LINE_CHARS characters; a match past them is not highlighted.
function clip(text) {
  return text.slice(0, MAX_LINE_CHARS);
}

function clipRanges(ranges) {
  return ranges.filter(([, end]) => end <= MAX_LINE_CHARS);
}

async function walk(root) {
  const files = [];
  const pending = [''];
  while (pending.length && files.length < MAX_WALK_FILES) {
    const rel = pending.pop();
    const entries = await readdir(join(root, rel), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !WALK_SKIP.has(entry.name)) {
        pending.push(path);
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  }

  return files.slice(0, MAX_WALK_FILES);
}

function isBinary(bytes) {
  return bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

function badPath(rel) {
  return Object.assign(new Error(`Đường dẫn không hợp lệ: ${rel}`), { code: 'bad_path' });
}
