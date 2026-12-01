#!/usr/bin/env node
// Drives the panel in headless Edge / Chrome (DevTools protocol, no npm package) against the real worker
// through test/harness.mjs, checks each step and saves screenshots. No Orca needed.
//   node test/ui-test.mjs                       fixture repos and sessions (temp folder), every check
//   node test/ui-test.mjs --real [--repo <part of a worktree path>] [--grep <text>]
//                                               this machine's live sessions, read-only, fewer checks
// Screenshots go to <temp>/orca-worktree-slots-ui/<fixture|real>/ (or --out <dir>), outside the plugin
// folder: Orca Settings Sync copies that folder, git-ignored files included, and real shots show real code.
// Set BROWSER=<path to msedge.exe / chrome.exe> to pick the browser.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { normalizePath } from '../src/paths.mjs';
import { startHarness } from './harness.mjs';

const args = process.argv.slice(2);
const isReal = args.includes('--real');
const argOf = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const OUT = argOf('--out', join(tmpdir(), 'orca-worktree-slots-ui', isReal ? 'real' : 'fixture'));
const WIDTH = 380;
const NARROW_WIDTH = 280;
const HEIGHT = 900;
const SCALE = 2;
const WAIT_MS = 15_000;
const POLL_MS = 100;
const PROFILE_RELEASE_MS = 30_000;
const PROFILE_RETRY_MS = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
}

const browserPath = [
  process.env.BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean).find((p) => existsSync(p));
if (!browserPath) {
  throw new Error('no Chromium browser found; set BROWSER');
}

mkdirSync(OUT, { recursive: true });
const harness = await startHarness({ fixture: !isReal });
const profile = mkdtempSync(join(tmpdir(), 'wts-ui-'));
const browser = spawn(browserPath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', `--window-size=${WIDTH},${HEIGHT}`, 'about:blank'], { stdio: 'ignore' });

let cdp = null;
try {
  cdp = await connect(profile);
  const { send, evaluate } = cdp;
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false });
  const waitFor = async (expression, what, timeout = WAIT_MS) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evaluate(expression).catch(() => false)) return true;
      await sleep(POLL_MS);
    }
    check(`waited for ${what}`, false, expression);
    return false;
  };
  const click = (selector) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
  const type = (selector, text) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const text = (selector) => evaluate(`(document.querySelector(${JSON.stringify(selector)}) || {}).textContent || ''`);
  const shot = async (name) => {
    const height = await evaluate('Math.max(document.documentElement.scrollHeight, innerHeight)');
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: WIDTH, height: Math.min(height, 2400), scale: 1 } });
    const file = join(OUT, `${name}.png`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    console.log(`      shot ${file}`);
  };
  const scheme = (value) => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
  const bg = () => evaluate('getComputedStyle(document.body).backgroundColor');

  await scheme('light');
  await send('Page.navigate', { url: `${harness.url}?orcaTheme=dark` });
  await waitFor('document.querySelectorAll("#sessions .session").length > 0', 'the session cards');
  // The theme toggle state lives in localStorage across runs: start from "Sáng".
  await click('[data-theme-set="light"]');

  if (isReal) {
    await runReal({ evaluate, click, type, text, waitFor, shot, scheme });
  } else {
    await runFixture({ evaluate, click, type, text, waitFor, shot, scheme, bg, send });
  }
} finally {
  // Edge relaunches itself, so the process spawned here is not the browser: ask the browser to quit.
  await cdp?.closeBrowser().catch(() => {});
  browser.kill();
  await harness.close();
  // Edge's helper processes take some seconds more to let go of the profile.
  const deadline = Date.now() + PROFILE_RELEASE_MS;
  for (;;) {
    try {
      rmSync(profile, { recursive: true, force: true });
      break;
    } catch {
      if (Date.now() > deadline) {
        console.log(`      (browser profile ${profile} still locked, left in the temp folder)`);
        break;
      }
      await sleep(PROFILE_RETRY_MS);
    }
  }
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);

async function runFixture({ evaluate, click, type, text, waitFor, shot, scheme, bg, send }) {
  const { fx, calls } = harness;
  const names = await evaluate('[...document.querySelectorAll(".session .name")].map((e) => e.textContent)');
  check('list: sessions named as Orca names their chat\'s workspace, waiting first, outside Orca by Claude\'s name',
    JSON.stringify(names) === JSON.stringify(['feature/leaderboard', 'Leaderboard', 'subagent']), JSON.stringify(names));
  const chats = await evaluate('[...document.querySelectorAll(".session")].map((s) => (s.querySelector(".session-chat") || {}).textContent || "")');
  check('list: each Orca chat\'s title under its workspace', JSON.stringify(chats) === JSON.stringify(['Review LDB-269', 'Leaderboard tiếp nối handoff 2026-11-27', '']), JSON.stringify(chats));
  check('list: every card starts closed, no worktree rows', (await evaluate('document.querySelectorAll(".session .wt").length')) === 0);
  const metas = await evaluate('[...document.querySelectorAll(".session-meta")].map((e) => e.textContent)');
  check('list: a closed card says its state, how many repos and how many another session holds too',
    metas[0].startsWith('chờ bạn · 1 repo') && metas[0].includes('◎ chung 1') && metas[1].startsWith('đang làm · 3 repo') && metas[1].includes('◎ chung 1') && metas[2] === 'rảnh · 1 repo', JSON.stringify(metas));
  check('list: "ngoài Orca" only on the session Orca does not run', (await evaluate('[...document.querySelectorAll(".session")].map((s) => s.querySelector(".session-name .chip") ? 1 : 0).join("")')) === '001');
  check('list: what a waiting session waits on, on its closed card', (await text('.session .waiting-for')).includes('permission to run gradle'));
  check('list: the session outside git is counted apart', (await text('#footer')).includes('1 session không giữ git worktree nào'));
  await shot('01-list-closed-light');

  // Open "Leaderboard": the worktrees it holds and the button to show its chat in Orca.
  await evaluate(`[...document.querySelectorAll('.session')][1].querySelector('.session-head').click()`);
  const rows = await evaluate('[...document.querySelectorAll(".session")].map((s) => [...s.querySelectorAll(".wt-label")].map((e) => e.textContent))');
  check('open: the pressed card lists its worktrees as repo/label, the others stay closed', JSON.stringify(rows) === JSON.stringify([[], ['drone-server/main', 'drone-server/ldb', 'drone-client/main'], []]), JSON.stringify(rows));
  check('open: Claude Code\'s own name for the session', (await text('.session.open .session-info')).startsWith('Claude Code: server-work'));
  calls.length = 0;
  await evaluate(`[...document.querySelectorAll('.session.open .session-actions .btn')].find((b) => b.textContent === 'Mở chat trong Orca').click()`);
  await waitFor('!document.getElementById("message").hidden', 'the chat message');
  check('open: "Mở chat trong Orca" focuses the chat\'s terminal', JSON.stringify(calls) === JSON.stringify([{ method: 'terminal.focus', params: { terminalId: 'term-server' } }]), JSON.stringify(calls));
  await evaluate(`[...document.querySelectorAll('.session')][0].querySelector('.session-head').click()`);
  check('open: a session Orca does not run has no chat button', (await evaluate(`(() => { document.querySelectorAll('.session')[2].querySelector('.session-head').click(); return document.querySelectorAll('.session')[2].querySelectorAll('.session-actions').length; })()`)) === 0);
  await waitFor('!document.querySelector("#sessions .chip[title^=\\"Đang đếm\\"]")', 'the change counts (next 5 s poll)', 12_000);
  const ldbChips = await evaluate(`[...document.querySelectorAll('.wt')].filter((b) => b.querySelector('.wt-label').textContent === 'drone-server/ldb').map((b) => b.querySelector('.chips').textContent)`);
  check('open: ldb worktree shows "chạy ở đây" / "đã sửa", Orca and 2 changes', ldbChips[0] === 'chạy ở đâyOrca✎2' && ldbChips[1] === 'đã sửaOrca✎2', JSON.stringify(ldbChips));
  await shot('01b-list-open-light');

  await click('[data-theme-set="dark"]');
  check('theme: "Tối" turns the page dark', (await bg()) === 'rgb(13, 17, 23)', await bg());
  await shot('02-list-dark');
  await click('[data-theme-set="system"]');
  check('theme: "Theo Orca" takes Orca\'s colors', (await evaluate('document.documentElement.hasAttribute("data-orca-colors")')) && (await bg()) === 'rgb(27, 27, 31)', await bg());
  check('theme: the third button says "Theo Orca" inside Orca', (await text('[data-theme-set="system"]')) === 'Theo Orca');
  await shot('03-list-follow-orca-dark');
  await click('[data-theme-set="light"]');

  await type('#filter', 'client');
  const filtered = await evaluate('[...document.querySelectorAll(".wt-label")].map((e) => e.textContent)');
  check('filter: "client" keeps only the drone-client worktree', JSON.stringify(filtered) === JSON.stringify(['drone-client/main']), JSON.stringify(filtered));
  await type('#filter', '');

  await click('.session.open .session-head');
  check('open: pressing an open card closes it', (await evaluate('document.querySelectorAll(".session.open").length')) === 2);
  await evaluate(`document.querySelectorAll('.session')[0].querySelector('.session-head').click()`);

  // Browse the ldb worktree from the session that only edited files there ("Leaderboard", still open).
  await evaluate(`[...document.querySelectorAll('.session')][1].querySelectorAll('.wt')[1].click()`);
  await waitFor('!document.getElementById("browse-view").hidden && document.querySelectorAll("#results .row").length > 0', 'the file tree');
  const top = await evaluate('[...document.querySelectorAll("#results .row .name")].map((e) => e.textContent)');
  check('browse: the tree lists folders first, no .git', top[0] === 'docs' && top.includes('src') && !top.includes('.git') && top.includes('README.md'), JSON.stringify(top));
  check('browse: Orca buttons for a worktree that is an Orca workspace', (await evaluate('document.querySelectorAll("#orca-actions .btn").length')) === 3);
  await evaluate(`[...document.querySelectorAll('#results .row')].find((b) => b.textContent.includes('src')).click()`);
  await waitFor(`[...document.querySelectorAll('#results .row .name')].some((e) => e.textContent === 'projectx')`, 'src expanded');
  await shot('04-browse-tree');

  await click('[data-mode="names"]');
  await type('#query', 'ldbrew');
  await waitFor(`document.getElementById('results-info').textContent.includes('khớp')`, 'name results');
  check('names: LdbRewards.java first', (await text('#results .row .name')) === 'LdbRewards.java', await text('#results .row .name'));
  await shot('05-names');

  await click('[data-mode="contents"]');
  await type('#query', 'RetryOutcome');
  // The tab switch already searched the old text ("ldbrew"): wait for this query's answer.
  await waitFor(`[...document.querySelectorAll('#results mark')].some((m) => /retryoutcome/i.test(m.textContent))`, 'content results');
  const groups = await evaluate('[...document.querySelectorAll("#results .file-group > .row .name")].map((e) => e.textContent).sort()');
  check('contents: 4 files of the ldb worktree (README changed there)', JSON.stringify(groups) === JSON.stringify(['GmLdbOps.java', 'LdbRewards.java', 'RetryOutcome.java', 'leaderboard.md']), JSON.stringify(groups));
  check('contents: matches are highlighted', (await evaluate('document.querySelectorAll("#results mark").length')) >= 7);
  const longHit = await evaluate(`(() => { const tx = [...document.querySelectorAll('.hit .tx')].find((e) => e.textContent.startsWith('…')); return tx ? tx.textContent.indexOf(tx.querySelector('mark').textContent) : -1; })()`);
  check('contents: a long line starts shortly before its match, so the match shows', longHit > 0 && longHit <= 20, String(longHit));
  await shot('06-contents');

  await click('[data-theme-set="dark"]');
  await evaluate(`[...document.querySelectorAll('.hit')].find((b) => b.title.endsWith('RetryOutcome.java:4')).click()`);
  await waitFor('document.querySelectorAll("#file-body .ln").length > 0', 'the file');
  check('file: opened at the hit line, marked', (await text('#file-body .ln.target .no')) === '4' && (await evaluate('document.querySelectorAll("#file-body .ln.target mark").length')) === 1);
  check('file: read-only note and line count', (await text('#file-info')).includes('chỉ đọc'));
  await shot('07-file-dark');

  calls.length = 0;
  await click('#open-in-orca');
  await waitFor('!document.getElementById("message").hidden', 'the Orca message');
  const opened = calls.map((c) => c.method);
  const editorPath = calls[0]?.params?.path ?? '';
  check('file: "Mở trong Orca" opens it in Orca\'s editor of that workspace, then shows the workspace',
    JSON.stringify(opened) === JSON.stringify(['editor.open', 'workspace.open']) && calls[0].params.workspaceId === 'ws-ldb'
      && normalizePath(editorPath) === normalizePath(join(fx.ldb, 'src', 'projectx', 'leaderboard', 'RetryOutcome.java')), JSON.stringify(calls));

  await click('#back-to-browse');
  calls.length = 0;
  await evaluate(`[...document.querySelectorAll('#orca-actions .btn')].find((b) => b.textContent === 'Tìm trong Orca').click()`);
  await sleep(300);
  check('browse: "Tìm trong Orca" shows the workspace and toggles Orca\'s Search', JSON.stringify(calls.map((c) => c.params.action ?? c.method)) === JSON.stringify(['workspace.open', 'sidebar.search.toggle']), JSON.stringify(calls));
  calls.length = 0;
  await evaluate(`[...document.querySelectorAll('#orca-actions .btn')].find((b) => b.textContent.includes('Workspace trước')).click()`);
  await sleep(300);
  check('browse: "↩ Workspace trước" runs Orca\'s history back', calls[0]?.params?.action === 'worktree.history.back', JSON.stringify(calls));

  await click('#back-to-list');
  await click('[data-theme-set="light"]');
  await evaluate(`[...document.querySelectorAll('.wt')].find((b) => b.querySelector('.wt-label').textContent === 'drone-client/main').click()`);
  await waitFor('document.querySelectorAll("#results .row").length > 0', 'the client tree');
  check('browse: a worktree that is no Orca workspace has no Orca buttons, says so', (await evaluate('document.querySelectorAll("#orca-actions .btn").length')) === 0 && (await text('#orca-actions')).includes('Chưa là workspace'));
  await click('[data-mode="contents"]');
  await type('#query', 'Show');
  await waitFor(`document.getElementById('results-info').textContent.includes('dòng khớp')`, 'client content results');
  await shot('08-not-a-workspace');

  await send('Emulation.setDeviceMetricsOverride', { width: NARROW_WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false });
  await click('#back-to-list');
  await sleep(200);
  check(`layout: no sideways scroll at ${NARROW_WIDTH}px`, await evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), String(await evaluate('document.documentElement.scrollWidth')));
  await scheme('dark');
}

async function runReal({ evaluate, click, type, text, waitFor, shot }) {
  const repo = argOf('--repo', '');
  const query = argOf('--grep', '');
  const count = await evaluate('document.querySelectorAll(".session").length');
  check('real: the live sessions show', count > 0, `${count} session(s)`);
  const cards = await evaluate('[...document.querySelectorAll(".session")].map((s) => [s.querySelector(".name").textContent, (s.querySelector(".session-chat") || {}).textContent || "", s.querySelector(".session-meta").textContent].join(" | "))');
  cards.forEach((card) => console.log(`      ${card}`));
  await shot('01-list');
  await evaluate('document.querySelectorAll(".session-head").forEach((b) => b.click())');
  await waitFor('!document.querySelector("#sessions .chip[title^=\\"Đang đếm\\"]")', 'the change counts', 30_000);
  await shot('01b-list-open');
  const picked = await evaluate(`(() => { const rows = [...document.querySelectorAll('.wt')]; const row = rows.find((b) => b.dataset.path.toLowerCase().includes(${JSON.stringify(repo.toLowerCase())})) || rows[0]; row.click(); return row.dataset.path; })()`);
  console.log(`      browsing ${picked}`);
  await waitFor('document.querySelectorAll("#results .row").length > 0', 'the file tree', 30_000);
  await shot('02-tree');
  if (query) {
    await click('[data-mode="contents"]');
    await type('#query', query);
    await waitFor(`/dòng khớp|Không dòng/.test(document.getElementById('results-info').textContent)`, 'content results', 60_000);
    console.log(`      ${await text('#results-info')}`);
    check(`real: "${query}" found in ${picked}`, (await evaluate('document.querySelectorAll("#results .hit").length')) > 0);
    await shot('03-contents');
    await click('.hit');
    await waitFor('document.querySelectorAll("#file-body .ln").length > 0', 'the file', 30_000);
    await shot('04-file');
  }
}

async function connect(userDir) {
  let port = null;
  for (let i = 0; i < 100 && !port; i++) {
    try {
      port = readFileSync(join(userDir, 'DevToolsActivePort'), 'utf8').split('\n')[0];
    } catch {
      await sleep(POLL_MS);
    }
  }

  let page = null;
  for (let i = 0; i < 50 && !page; i++) {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    page = targets.find((t) => t.type === 'page');
    if (!page) await sleep(POLL_MS);
  }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (pending.has(d.id)) {
      pending.get(d.id)(d);
      pending.delete(d.id);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, (d) => (d.error ? reject(new Error(`${method}: ${d.error.message}`)) : resolve(d.result)));
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? 'evaluate failed');
    return res.result.value;
  };
  // Browser.close on the browser's own endpoint, then wait until the profile folder is free.
  const closeBrowser = async () => {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const root = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      root.onopen = resolve;
      root.onerror = reject;
    });
    const closed = new Promise((resolve) => {
      root.onclose = resolve;
    });
    root.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await Promise.race([closed, sleep(5000)]);
    ws.close();
  };
  return { send, evaluate, closeBrowser };
}
