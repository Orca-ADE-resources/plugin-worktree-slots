// The panel in a normal browser, for the UI test: serves panel/ with a stand-in for Orca's frame API
// (window.orca) whose plugin.request goes to the real worker (worker.mjs) in this process. Orca's host
// is faked: workspace.list and agents.list answer from the fixture (with --real, from `orca worktree list
// --json` and `orca agent list --json`, Claude's session id taken from Orca's claude-agent-views.json),
// and every Orca action (workspace.open, editor.open, commands.run, terminal.focus) is only recorded,
// never sent to Orca.
//   import { startHarness } from './harness.mjs'      (test/ui-test.mjs)
//   node test/harness.mjs [--fixture] [--port <n>]  serves it until Ctrl-C (start it through PM2)
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createAgents } from '../src/agents.mjs';
import { createBoard } from '../src/board.mjs';
import { createFiles } from '../src/files.mjs';
import { createWorkspaces } from '../src/workspaces.mjs';
import { setup } from '../worker.mjs';
import { makeFixture } from './fixture.mjs';
import { removeDir } from './helpers.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PANEL = join(ROOT, 'panel');
const HOST = '127.0.0.1';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const MAX_BODY_BYTES = 64 * 1024;
const ORCA_CLI_TIMEOUT_MS = 20_000;
const FIXTURE_CHAT = 'Leaderboard tiếp nối handoff 2026-11-27';

// What Orca's frame gives a panel: window.orca with plugin.request, on(), and a light / dark class on
// <html> plus its --orca-* theme variables (here a dark theme, or light with ?orcaTheme=light).
const SHIM = `(function () {
  var scheme = new URLSearchParams(location.search).get('orcaTheme') === 'light' ? 'light' : 'dark';
  var root = document.documentElement;
  root.classList.add(scheme);
  var vars = scheme === 'dark'
    ? { background: '#1b1b1f', foreground: '#e4e4e7', card: '#232329', muted: '#2b2b31', 'muted-foreground': '#a1a1aa', border: '#3a3a42', primary: '#a78bfa', 'primary-foreground': '#111', accent: '#2f2f37' }
    : { background: '#fafafa', foreground: '#18181b', card: '#ffffff', muted: '#f1f1f3', 'muted-foreground': '#63636b', border: '#e1e1e6', primary: '#6d28d9', 'primary-foreground': '#fff', accent: '#ececf1' };
  Object.keys(vars).forEach(function (k) { root.style.setProperty('--orca-' + k, vars[k]); });
  window.orca = {
    plugin: {
      request: function (name, input, opts) {
        return fetch('/__harness/request', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name, input: input }), signal: opts && opts.signal })
          .then(function (r) { return r.json(); })
          .then(function (r) {
            if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code });
            return r.output;
          });
      }
    },
    on: function () {},
    host: { call: function () { return Promise.reject(new Error('not in the harness')); } }
  };
})();`;

export async function startHarness({ fixture = true, port = 0 } = {}) {
  const fx = fixture ? makeFixture() : null;
  const rows = fx
    ? [
      { id: 'ws-server', kind: 'worktree', name: 'Leaderboard', project: 'drone-server', path: fx.server, branch: 'main', hostId: 'local' },
      { id: 'ws-ldb', kind: 'worktree', name: 'feature/leaderboard', project: 'drone-server', path: fx.ldb, branch: 'feature/leaderboard', hostId: 'local' },
    ]
    : orcaWorkspaces();
  const agents = fx
    ? [
      { workspaceId: 'ws-server', terminalId: 'term-server', title: FIXTURE_CHAT, agent: 'claude', state: 'working', stateStartedAt: Date.now(), sessionId: 'sess-server' },
      { workspaceId: 'ws-ldb', terminalId: 'term-ldb', title: 'Review LDB-269', agent: 'claude', state: 'blocked', stateStartedAt: Date.now(), sessionId: 'sess-ldb' },
    ]
    : orcaAgents();
  const calls = [];
  const handlers = new Map();
  const host = {
    async call(method, params) {
      if (method === 'workspace.list') {
        return { workspaces: rows, truncated: false };
      }
      if (method === 'agents.list') {
        return { agents: agents.filter((a) => a.workspaceId === params.workspaceId).map(({ workspaceId, ...agent }) => agent) };
      }

      calls.push({ method, params });
      return { ok: true };
    },
  };
  const orca = { host, log: () => {}, panels: { handle: (name, fn) => handlers.set(name, fn) } };
  const board = fx ? createBoard({ dirs: [fx.config], listProcesses: async () => fx.processes }) : createBoard();
  setup(orca, { board, files: createFiles(), workspaces: createWorkspaces(host), agents: createAgents(host) });

  const server = http.createServer((req, res) => {
    serve(req, res, handlers).catch((err) => send(res, 500, 'text/plain', String(err)));
  });
  await new Promise((resolve) => server.listen(port, HOST, resolve));
  const url = `http://${HOST}:${server.address().port}/`;

  return {
    url,
    fx,
    calls,
    async close() {
      // A browser keeps keep-alive sockets open; close() alone would wait for them.
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await board.settled();
      if (fx) {
        removeDir(fx.base);
      }
    },
  };
}

async function serve(req, res, handlers) {
  const path = new URL(req.url, 'http://x').pathname;
  if (req.method === 'POST' && path === '/__harness/request') {
    const { name, input } = JSON.parse(await body(req));
    const handler = handlers.get(name);
    if (!handler) {
      return send(res, 200, 'application/json', JSON.stringify({ error: { code: 'unknown_method', message: name } }));
    }

    try {
      const output = await handler(input, { panel: { id: 'slots' } });
      return send(res, 200, 'application/json', JSON.stringify({ output }));
    } catch (err) {
      return send(res, 200, 'application/json', JSON.stringify({ error: { code: err.code ?? 'action_failed', message: err.message } }));
    }
  }
  if (path === '/__harness/shim.js') {
    return send(res, 200, TYPES['.js'], SHIM);
  }

  const file = path === '/' ? 'index.html' : path.slice(1);
  if (!/^[\w.-]+$/.test(file)) {
    return send(res, 404, 'text/plain', 'not found');
  }

  let text = await readFile(join(PANEL, file), 'utf8').catch(() => null);
  if (text === null) {
    return send(res, 404, 'text/plain', 'not found');
  }
  if (file === 'index.html') {
    text = text.replace('<head>', '<head>\n<script src="/__harness/shim.js"></script>');
  }

  return send(res, 200, TYPES[extname(file)] ?? 'application/octet-stream', text);
}

function body(req) {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      text += chunk;
      if (text.length > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('body too large'));
      }
    });
    req.on('end', () => resolve(text));
    req.on('error', reject);
  });
}

function send(res, status, type, text) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(text);
}

// The real Orca's workspaces, as workspace.list would give them, from the read-only CLI.
function orcaWorkspaces() {
  try {
    const answer = JSON.parse(execFileSync('orca', ['worktree', 'list', '--json'], { encoding: 'utf8', timeout: ORCA_CLI_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }));
    return (answer?.result?.worktrees ?? []).map((w) => ({ id: w.id, kind: 'worktree', name: w.displayName, project: w.repo ?? null, path: w.path, branch: w.branch, hostId: w.hostId ?? 'local' }));
  } catch {
    return [];
  }
}

// The real Orca's agents, as agents.list would give them: the CLI names Orca's own session id, so Claude's
// comes from the pane → session map Orca keeps for its Claude Code hooks (read-only).
function orcaAgents() {
  try {
    const answer = JSON.parse(execFileSync('orca', ['agent', 'list', '--json'], { encoding: 'utf8', timeout: ORCA_CLI_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] }));
    const views = JSON.parse(readFileSync(join(process.env.APPDATA ?? '', 'orca', 'agent-hooks', 'claude-agent-views.json'), 'utf8'));
    const sessionOf = new Map((views?.sessions ?? []).map((v) => [v.paneKey, v.sessionId]));
    return (answer?.result?.agents ?? []).map((a) => ({ workspaceId: a.worktreeId, terminalId: a.paneKey, title: a.title, agent: a.agent, state: a.state, stateStartedAt: a.updatedAt, sessionId: sessionOf.get(a.paneKey) ?? null }));
  } catch {
    return [];
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const portAt = args.indexOf('--port');
  const harness = await startHarness({ fixture: args.includes('--fixture'), port: portAt >= 0 ? Number(args[portAt + 1]) : 0 });
  console.log(`Worktree slots panel: ${harness.url}${harness.fx ? ' (fixture)' : ' (this machine)'}`);
  const stop = async () => {
    await harness.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
