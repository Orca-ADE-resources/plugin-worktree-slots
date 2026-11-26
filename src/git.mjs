// What git says about worktrees, parsed the way the worktree-slots mod parses it (hooks/worktrees.ts).

const WORKTREE_LINE = 'worktree ';
const BRANCH_LINE = 'branch ';
const HEADS = 'refs/heads/';
const PRUNABLE = 'prunable';
const BARE = 'bare';

// `git worktree list --porcelain`: a block per worktree, the main one first.
export function parseWorktrees(listing) {
  const worktrees = [];
  for (const block of String(listing).split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/).map((line) => line.trim());
    const path = lines.find((line) => line.startsWith(WORKTREE_LINE))?.slice(WORKTREE_LINE.length);
    if (!path) {
      continue;
    }

    const branch = lines.find((line) => line.startsWith(BRANCH_LINE))?.slice(BRANCH_LINE.length) ?? '';
    worktrees.push({
      path,
      branch: branch.startsWith(HEADS) ? branch.slice(HEADS.length) : branch,
      isMain: worktrees.length === 0,
      isPrunable: lines.some((line) => line === PRUNABLE || line.startsWith(`${PRUNABLE} `)),
      isBare: lines.includes(BARE),
    });
  }

  return worktrees;
}

// `git status --porcelain`: a line per changed or untracked path.
export function countChanges(status) {
  return String(status).split(/\r?\n/).filter((line) => line.trim() !== '').length;
}
