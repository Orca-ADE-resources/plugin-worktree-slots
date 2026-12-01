# CLAUDE.md

Orca plugin `local.worktree-slots`: a right-sidebar panel (`panel/`, HTML) backed by a Node worker
(`worker.mjs`, `trusted-worker`) that shows which git worktrees each live Claude Code session holds, and a
read-only file browser (tree, Names, Contents, viewer) for each. Sessions are named as Orca's sidebar
names their chat (workspace + chat title, `src/agents.mjs`: Orca's `agents.list` `sessionId` is Claude's
own session id), one collapsed card each that opens on the worktrees it holds. What it does, how it reads the slots, how
to load it and the file reading order: `README.md` (Vietnamese). Read it before changing anything.

## Rules

- **Read-only.** The plugin never writes into a repo, the worktree-slots mod's files or Claude Code's
  registry. Git runs only read commands (`worktree list`, `--no-optional-locks status`, `ls-files`).
  Anything that changes something goes through Orca's own host calls (`workspace.open`, `editor.open`,
  `commands.run`), on a press.
- **Every path from the panel is checked in the worker**: the root must be a worktree the board knows
  (`board.rootOf`), the relative path must stay inside it (`resolveInside`). Keep it that way for any new
  handler.
- **The mod owns the file formats.** `src/sessions.mjs`, `src/git.mjs` and `src/paths.mjs` mirror
  `~/.claude/mods/worktree-slots/hooks/{sessions,worktrees,slots}.ts`. When the mod changes how it writes
  claims or reads the registry, change both and keep the same test cases.
- **Do not guess Orca's plugin API.** Check `orca skills get orca-plugin-authoring --reference
  references/host-api.md` or `orca plugin types <dir>` (writes `.orca/types`, git-ignored) for this Orca.
- **No dependencies, no build step.** Node ESM (`.mjs`) for the worker and tests, plain browser JS for the
  panel (no inline scripts, no network: Orca panels have none).
- **Answers to the panel stay under 1 MiB** (Orca's limit): keep the caps in `src/files.mjs`.
- **Light and dark.** Colors are tokens on `:root` in `panel/style.css`, switched by
  `prefers-color-scheme`, the Sáng / Tối buttons (localStorage, wrapped in try/catch) and Orca's own
  `--orca-*` variables when following Orca. Check both themes (the UI test shoots both).
- Nothing generated goes inside this folder (screenshots, logs, caches): Orca Settings Sync copies the
  whole dev-plugin folder to Khoa's sync repo and other machines, git-ignored files included, and Orca
  caps a plugin at 2,000 files / 50 MiB.
- Code comments in English; README, commit messages and panel text in Vietnamese. Commit messages have
  no trailers.
- Never approve the plugin in Orca on Khoa's behalf: print the `--approve <fingerprint>` command Orca
  gives and let him run it.
- A server for manual testing (`test/harness.mjs`) runs through PM2 (`G:\pm2-local-services`, a `tmp-`
  block removed afterwards), never with `&` or a background shell.

## Before calling a change done

```powershell
node --test "test/*.test.mjs"
node test/ui-test.mjs                # fixture, every UI check, screenshots in %TEMP%\orca-worktree-slots-ui\fixture\
orca plugin validate . --json
```

Look at the screenshots. For a change that touches the live board, also
`node test/ui-test.mjs --real` (read-only on this machine's sessions).

## Manual test in Orca

1. `orca plugin dev load G:\code-plugin-orca-worktree-slots --json`, then run the `--approve` command it
   prints (Khoa). Expected: `orca plugin list --json` shows `local.worktree-slots` enabled.
2. `orca plugin open local.worktree-slots --panel slots`. Expected: one closed card per running Claude Code
   session that holds a worktree, titled with its Orca workspace (`Leaderboard`) and chat title as in
   Orca's left sidebar; `ngoài Orca` on a session run in a plain terminal. Press a card: its worktrees,
   branch, `✎` counts after a few seconds; **Mở chat trong Orca** focuses that chat's terminal.
3. Start or stop a Claude Code session. Expected: it appears / disappears within 5 s.
4. Bấm một worktree của repo khác repo Orca đang mở → tab Nội dung → gõ một từ có trong repo đó.
   Expected: các dòng khớp; bấm một dòng → file mở ở đúng dòng, chữ được tô.
5. On a worktree with the **Orca** chip: **Tìm trong Orca**. Expected: Orca switches to that workspace and
   shows its Search; **↩ Workspace trước** brings back the previous one. In the file view, **Mở trong
   Orca** opens the file in Orca's editor of that workspace.
6. On a worktree without the chip: no Orca buttons, the note says to browse in the panel.
7. Sáng / Tối / Theo Orca: the panel follows; switch Orca's theme with "Theo Orca" on.
