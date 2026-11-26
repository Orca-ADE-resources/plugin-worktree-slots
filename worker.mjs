// Worker of the Orca plugin "Worktree slots" (manifest: orca-plugin.json). Orca forks it on the first
// request of the panel (panel/index.html) and stops it after a few idle minutes. Panels have no file
// system, so every read goes through the handlers below: the board (src/board.mjs) and the file browser
// (src/files.mjs). It never writes a file: the only actions are Orca's own (show a workspace, open a
// file of a workspace in Orca's editor, toggle Orca's Explorer or Search).
import { createBoard } from './src/board.mjs';
import { createFiles } from './src/files.mjs';
import { resolveInside } from './src/paths.mjs';
import { createWorkspaces, matchWorkspace } from './src/workspaces.mjs';

const VIEW_ACTIONS = { explorer: 'sidebar.explorer.toggle', search: 'sidebar.search.toggle' };
const BACK_ACTION = 'worktree.history.back';
const NOT_A_WORKSPACE = 'Worktree này chưa là workspace trong Orca, nên Orca không mở được nó (dùng trình duyệt file trong panel này).';
// What `editor.open` takes as a path is not spelled out: absolute first, relative to the workspace if
// Orca refuses that.
const RETRY_CODES = new Set(['invalid_params', 'action_failed']);

export default function activate(orca) {
  setup(orca);
}

// `options` replace the real board, files and workspace list in tests and the browser harness.
export function setup(orca, options = {}) {
  const board = options.board ?? createBoard();
  const files = options.files ?? createFiles();
  const workspaces = options.workspaces ?? createWorkspaces(orca.host);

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
    for (const session of shown.sessions) {
      for (const held of session.held) {
        held.orca = matchWorkspace(rows, held.path);
      }
    }

    return { ...shown, ripgrep: Boolean(files.ripgrep), orcaError: workspaces.lastError() };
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
