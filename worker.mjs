// Worker of the Orca plugin "Worktree slots" (manifest: orca-plugin.json). Orca forks it on the first
// request of the panel (panel/index.html) and stops it after a few idle minutes. Panels have no file
// system, so every read goes through the handlers below: the board (src/board.mjs) with each session's
// Orca workspace and chat (src/agents.mjs), and the file browser (src/files.mjs). It never writes a file:
// the only actions are Orca's own (show a workspace or a chat's terminal, open a file of a workspace in
// Orca's editor, toggle Orca's Explorer or Search).
import { createAgents, describeOrca } from './src/agents.mjs';
import { createBoard } from './src/board.mjs';
import { createFiles } from './src/files.mjs';
import { resolveInside } from './src/paths.mjs';
import { createWorkspaces, matchWorkspace } from './src/workspaces.mjs';

const VIEW_ACTIONS = { explorer: 'sidebar.explorer.toggle', search: 'sidebar.search.toggle' };
const BACK_ACTION = 'worktree.history.back';
const NOT_A_WORKSPACE = 'Worktree này chưa là workspace trong Orca, nên Orca không mở được nó (dùng trình duyệt file trong panel này).';
const NOT_IN_ORCA = 'Session này không chạy trong terminal nào của Orca (hoặc Orca chưa cho plugin đọc danh sách agent).';
// What `editor.open` takes as a path is not spelled out: absolute first, relative to the workspace if
// Orca refuses that.
const RETRY_CODES = new Set(['invalid_params', 'action_failed']);

export default function activate(orca) {
  setup(orca);
}

// `options` replace the real board, files, workspace and agent lists in tests and the browser harness.
export function setup(orca, options = {}) {
  const board = options.board ?? createBoard();
  const files = options.files ?? createFiles();
  const workspaces = options.workspaces ?? createWorkspaces(orca.host);
  const agents = options.agents ?? createAgents(orca.host);
  // sessionId → the Orca terminal its chat runs in, from the last board read: `orca.focus` goes only there.
  let terminals = new Map();

  // The worktree root the panel names, as the board knows it; reads the board first after a restart.
  async function rootFor(input) {
    const named = input?.root;
    const known = board.rootOf(named) ?? (await board.read(), board.rootOf(named));
    if (!known) {
      throw Object.assign(new Error(`Không phải worktree của một session đang chạy: ${named}`), { code: 'unknown_root' });
    }

    return known;
  }

  orca.panels.handle('board', async (input) => {
    const shown = await board.read({ refresh: Boolean(input?.refresh) });
    const rows = await workspaces.list();
    const live = [...shown.sessions, ...shown.outsideGit];
    const found = await agents.list(rows, live);
    const named = describeOrca(live, rows, found, { hasAgents: !agents.lastError() || found.length > 0 });
    for (const session of live) {
      session.orca = named.get(session.sessionId) ?? null;
      for (const held of session.held ?? []) {
        held.orca = matchWorkspace(rows, held.path);
      }
    }

    terminals = new Map([...named].filter(([, chat]) => chat.terminalId).map(([sessionId, chat]) => [sessionId, chat.terminalId]));
    return { ...shown, ripgrep: Boolean(files.ripgrep), orcaError: workspaces.lastError(), agentsError: agents.lastError() };
  });

  orca.panels.handle('tree', async (input) => files.listDir(await rootFor(input), String(input?.dir ?? '')));
  orca.panels.handle('names', async (input) => files.findNames(await rootFor(input), String(input?.query ?? '')));
  orca.panels.handle('grep', async (input, context) => {
    const root = await rootFor(input);
    return files.grep(root, {
      query: String(input?.query ?? ''),
      caseSensitive: Boolean(input?.caseSensitive),
      regex: Boolean(input?.regex),
      wholeWord: Boolean(input?.wholeWord),
      exclude: board.nestedIn(root),
    }, context?.signal);
  });
  orca.panels.handle('read', async (input) => files.readText(await rootFor(input), String(input?.path ?? '')));

  // Shows the worktree in Orca: its workspace, then a file in Orca's editor or Orca's Explorer / Search.
  // The toggles open the view: the person pressed a button in this panel, so this panel is the one the
  // right sidebar shows.
  orca.panels.handle('orca.open', async (input) => {
    const root = await rootFor(input);
    const workspace = await workspaces.find(root);
    if (!workspace) {
      return { ok: false, message: NOT_A_WORKSPACE };
    }

    if (input?.path) {
      const file = resolveInside(root, String(input.path));
      if (!file) {
        return { ok: false, message: `Đường dẫn không hợp lệ: ${input.path}` };
      }

      await openInEditor(orca, workspace.id, file.replace(/\\/g, '/'), String(input.path));
    }

    await orca.host.call('workspace.open', { workspaceId: workspace.id });
    const action = VIEW_ACTIONS[input?.view];
    if (action) {
      await orca.host.call('commands.run', { action });
    }

    return { ok: true, message: `Đã chuyển Orca sang workspace ${workspace.name || workspace.path}.`, workspace };
  });

  // Shows the chat of a session in Orca: its workspace, its terminal focused, as clicking it in Orca does.
  orca.panels.handle('orca.focus', async (input) => {
    const terminalId = terminals.get(String(input?.sessionId ?? ''));
    if (!terminalId) {
      return { ok: false, message: NOT_IN_ORCA };
    }
    if (typeof orca.host.has === 'function' && !orca.host.has('terminal.focus')) {
      return { ok: false, message: 'Orca này chưa có lệnh focus terminal cho plugin (cần Orca 1.4.259 trở lên).' };
    }

    const answer = await orca.host.call('terminal.focus', { terminalId });
    return answer?.focused === false
      ? { ok: false, message: 'Orca chưa chuyển sang chat đó (một lệnh mở khác vừa chen vào), bấm lại.' }
      : { ok: true, message: 'Đã mở chat trong Orca.' };
  });

  orca.panels.handle('orca.back', async () => {
    await orca.host.call('commands.run', { action: BACK_ACTION });
    return { ok: true };
  });
}

async function openInEditor(orca, workspaceId, absolute, rel) {
  try {
    await orca.host.call('editor.open', { workspaceId, path: absolute });
  } catch (err) {
    if (!RETRY_CODES.has(err?.code)) {
      throw err;
    }

    orca.log(`editor.open refused the absolute path (${err.code}), trying it relative to the workspace`);
    await orca.host.call('editor.open', { workspaceId, path: rel });
  }
}
