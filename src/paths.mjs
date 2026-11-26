// Path rules shared by the board and the file browser. They match the worktree-slots mod
// (~/.claude/mods/worktree-slots/hooks/worktrees.ts), so a worktree is the same one on both sides.
import { join } from 'node:path';

const WINDOWS_DRIVE = /^[a-z]:\//i;
// Worktrees Claude Code makes for a subagent or EnterWorktree: there for one job, not a slot.
const TEMPORARY = /\/\.claude\/worktrees\//;
const MAIN_LABEL = 'main';
// What joins a worktree's folder name to the main one's: `code-server-mailbox` is the `mailbox` slot.
const LABEL_JOINER = /^[-_.]+/;

// Git spells a Windows path with `/`, Claude Code with `\`, and a drive's paths match whatever the case.
export function normalizePath(path) {
  const slashed = String(path).replace(/\\/g, '/').replace(/\/+$/, '');
  return WINDOWS_DRIVE.test(`${slashed}/`) ? slashed.toLowerCase() : slashed;
}

export function isInside(path, folder) {
  const inner = normalizePath(path);
  const outer = normalizePath(folder);
  return inner === outer || inner.startsWith(`${outer}/`);
}

export function folderOf(path) {
  return String(path).replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? String(path);
}

// A worktree by what tells it apart: the main one `main`, a sibling folder by what follows the main
// folder's name, any other by its folder.
export function labelOf(worktree, main) {
  if (worktree.isMain) {
    return MAIN_LABEL;
  }

  const folder = folderOf(worktree.path);
  const mainFolder = main ? folderOf(main.path) : '';
  const isSibling = mainFolder !== '' && folder.toLowerCase().startsWith(mainFolder.toLowerCase());
  const rest = isSibling ? folder.slice(mainFolder.length).replace(LABEL_JOINER, '') : '';
  return rest || folder;
}

export function isTemporary(path) {
  return TEMPORARY.test(normalizePath(path));
}

// `rel` (from the panel) inside `root`, or null when it is absolute or climbs out with `..`.
export function resolveInside(root, rel) {
  if (typeof rel !== 'string' || rel.includes('\0')) {
    return null;
  }

  const clean = rel.replace(/\\/g, '/');
  if (clean.startsWith('/') || /^[a-z]:/i.test(clean)) {
    return null;
  }

  const parts = clean.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.includes('..')) {
    return null;
  }

  return parts.length ? join(root, ...parts) : root;
}

// A relative path the way the panel shows and sends it: `/` only, no leading `./`.
export function toRel(path) {
  return String(path).replace(/\\/g, '/').replace(/^\.\//, '');
}
