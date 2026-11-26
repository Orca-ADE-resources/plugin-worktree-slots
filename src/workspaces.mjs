// Which worktrees are also Orca workspaces: only those can be shown in Orca's own Explorer, Search and
// editor, since Orca's plugin API opens files and sidebars of a workspace, never of a bare folder.
import { normalizePath } from './paths.mjs';

const LIST_TTL_MS = 30_000;
const LOCAL_HOST = 'local';

export function createWorkspaces(host, { now = Date.now } = {}) {
  let rows = [];
  let listedAt = 0;
  let error = null;

  async function list() {
    if (now() - listedAt < LIST_TTL_MS) {
      return rows;
    }

    try {
      const answer = await host.call('workspace.list', {});
      rows = Array.isArray(answer?.workspaces) ? answer.workspaces : [];
      error = null;
    } catch (err) {
      rows = [];
      error = `${err.code ?? 'error'}: ${err.message}`;
    }

    listedAt = now();
    return rows;
  }

  // The Orca workspace at exactly this worktree path, on this machine; null when Orca has none there.
  async function find(path) {
    return matchWorkspace(await list(), path);
  }

  return { list, find, lastError: () => error };
}

export function matchWorkspace(rows, path) {
  const key = normalizePath(path);
  const row = rows.find((one) => (one.hostId === null || one.hostId === undefined || one.hostId === LOCAL_HOST)
    && typeof one.path === 'string' && normalizePath(one.path) === key);
  return row ? { id: row.id, name: row.name ?? '', path: row.path } : null;
}
