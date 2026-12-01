# Worktree slots (plugin cho Orca)

Panel ở sidebar phải của Orca, cho thấy **mỗi chat Claude Code đang giữ repo / worktree nào** (cùng dữ
liệu với `/slots` của mod `worktree-slots` trong `~/.claude/mods`). Chat được gọi **đúng tên như sidebar
trái của Orca**: tên workspace (`Leaderboard`) và tên chat (`Leaderboard tiếp nối handoff 2026-11-27`).
Bấm một chat để mở ra xem các repo nó giữ, rồi bấm một repo để **duyệt file, tìm tên file, tìm nội dung**
ngay trong repo đó, kể cả khi Orca đang ghim một repo khác.

Ví dụ: mở panel **Worktree slots** → thẻ **Leaderboard** ghi `rảnh · 5 repo · ✎44 · ◎ chung 2` → bấm vào →
thấy nó chạy ở `code-server-drone-strike/main`, đã sửa `khoa-setup/main`, `code-server-drone-strike/leaderboard`…
→ bấm `code-server-drone-strike/leaderboard` → tab **Nội dung** gõ `RetryOutcome` → bấm dòng kết quả để
xem file. Hoặc **Mở chat trong Orca** để nhảy sang đúng terminal của chat đó.

## Panel có gì

**Danh sách** (tự đọc lại mỗi 5 giây khi panel đang hiện), mỗi chat một thẻ, **gập sẵn**:

- Dòng 1: tên workspace trong Orca (`Leaderboard`, `master`…). Session không chạy trong Orca (terminal
  thường) giữ tên Claude Code tự đặt theo thư mục, kèm chip `ngoài Orca`.
- Dòng 2: tên chat trong Orca; chat chưa có tên riêng thì `Claude Code: <tên session>`.
- Dòng 3: trạng thái (`đang làm` / `rảnh` / `chờ bạn`), số repo nó giữ, tổng file chưa commit (`✎44`), và
  `◎ chung N` (đỏ) khi N repo trong đó session khác cũng đang giữ. Chat đang chờ bạn thì thêm `chờ: …`.
- Chat chờ bạn lên đầu, rồi chat đang làm, rồi chat rảnh (trong mỗi nhóm: đổi trạng thái gần nhất trước).
- **Bấm thẻ** để mở / gập (panel nhớ thẻ nào đang mở). Mở ra có: tên Claude Code của session, giờ bắt đầu,
  pid; nút **Mở chat trong Orca** (Orca chuyển sang workspace đó và focus terminal của chat); rồi các
  worktree nó giữ: `repo/nhãn` (nhãn như `/slots`: `main`, `leaderboard`…), nhánh, đường dẫn,
  `chạy ở đây` (session chạy trong đó) hay `đã sửa` (session sửa file trong đó từ chỗ khác), số file chưa
  commit (`✎14`, `sạch`, `…` khi đang đếm), `tạm` cho worktree trong `.claude/worktrees`, chip **Orca** khi
  worktree đó cũng là workspace của Orca, và `◎ cũng giữ: <tên chat khác>` (đỏ).
- Ô lọc theo tên workspace, tên chat, tên session, repo, nhánh, đường dẫn; đang lọc thì thẻ khớp tự mở.
  Cuối trang: các session không giữ git worktree nào.
- Nút ⟳ đọc lại ngay (kể cả đếm lại thay đổi). Sáng / Tối / Theo Orca (lưu trong panel).

**Bấm một worktree**:

- Cây file (thư mục trước, không có `.git`), mở từng tầng.
- Ô tìm với 2 tab như panel tìm của Orca: **Tên** (tên file, tên bắt đầu bằng chữ gõ lên đầu) và
  **Nội dung** (ripgrep đi kèm Orca; `Aa` phân biệt hoa thường, `ab` nguyên từ, `.*` regex; tối đa 1000
  dòng, 50 dòng một file). File bị `.gitignore` bỏ qua, worktree con (`.claude/worktrees/…`) không bị tìm
  lẫn vào.
- Bấm file / dòng kết quả: xem file **chỉ đọc**, nhảy tới đúng dòng, tô chữ tìm.
- Nếu worktree là workspace của Orca, thêm các nút của chính Orca:
  - **Explorer Orca** / **Tìm trong Orca**: chuyển Orca sang workspace đó và mở Explorer / Search
    (Names / Contents) của Orca.
  - **↩ Workspace trước**: quay lại workspace vừa xem (lịch sử Back của Orca).
  - **Mở trong Orca** (khi đang xem file): mở file trong editor của Orca, ở workspace đó.

## Vì sao có trình duyệt file riêng trong panel

Plugin API của Orca (host API 1.10, Orca 1.4.277) **không có lệnh nào trỏ Explorer / Search của Orca
vào một thư mục bất kỳ**:

- `editor.open { workspaceId, path }` chỉ mở file **của một workspace** Orca.
- `workspace.open { workspaceId }` chuyển **cả cửa sổ** Orca sang workspace đó (như bấm ở sidebar trái).
- `commands.run` chỉ bật / tắt các view có sẵn (`sidebar.explorer.toggle`, `sidebar.search.toggle`,
  `worktree.history.back`…) của workspace đang hiện.

Nên:

1. Trình duyệt trong panel chạy với **mọi** worktree, và không đổi cái Orca đang hiện.
2. Nút Orca chỉ có khi worktree là workspace của Orca (tra bằng `workspace.list`), và bấm vào thì Orca
   chuyển hẳn sang workspace đó; `↩ Workspace trước` để quay về. Worktree chưa có trong Orca thì thêm
   bằng tay (Orca → Add project, hoặc `orca repo add --path <thư mục>`); plugin không tự thêm.

## Chỉ đọc

Plugin không ghi gì vào repo hay vào dữ liệu của mod. Nó chỉ:

- đọc `sessions/<pid>.json` và `worktree-slots/claims/<sessionId>.json` (xem dưới);
- chạy `tasklist /FO CSV /NH` (`ps` trên macOS / Linux), `git worktree list --porcelain`,
  `git --no-optional-locks status --porcelain` (không giữ index lock của session đang làm ở đó),
  `git ls-files`, và ripgrep của Orca;
- đọc thư mục và file trong worktree khi bấm (tối đa 512 KB một file; file nhị phân không hiện);
- gọi Orca: `workspace.list` (quyền `workspace:read`), `agents.list` (quyền `agent:read`, xem dưới) để biết
  tên workspace + tên chat; `workspace.open`, `editor.open`, `commands.run`, `terminal.focus` (quyền
  `workspace:write`) khi bấm nút Orca.

Worker chỉ nhận đường dẫn nằm trong một worktree mà một session đang chạy giữ (`..`, đường dẫn tuyệt
đối, thư mục khác đều bị từ chối).

## Cài vào Orca (dev load)

```powershell
orca plugin dev load G:\code-plugin-orca-worktree-slots --json
```

Plugin chạy Node worker (`trusted-worker`) nên Orca bắt duyệt. Lệnh trên in ra `error.data.command` dạng:

```powershell
orca plugin dev reload G:\code-plugin-orca-worktree-slots --approve <fingerprint>
```

Chạy lệnh đó (fingerprint do Orca in ra, đổi khi đổi quyền / file). Quyền xin: chạy worker Node với
quyền user của máy, `workspace:read`, `workspace:write`, `agent:read` (từ bản 0.2.0, để gọi chat theo tên
của Orca: chưa duyệt thì panel vẫn chạy, gọi session theo workspace ở thư mục của nó hoặc tên Claude Code,
và cuối trang báo thiếu quyền). Sau đó mở panel bằng icon nhánh ở sidebar phải
của Orca, hoặc:

```powershell
orca plugin open local.worktree-slots --panel slots
```

Hoặc bằng tay: Orca → Settings → Plugins → bật Plugin system → Development plugin folder path → dán
đường dẫn thư mục này → Add path → duyệt.

Đổi code xong: `orca plugin dev reload G:\code-plugin-orca-worktree-slots` (đổi quyền thì Orca hỏi duyệt lại).

## Đọc slots thế nào

Giống hệt mod `worktree-slots` (`hooks/sessions.ts`, `hooks/worktrees.ts`, `hooks/slots.ts`):

| Đọc gì | Ở đâu | Dùng làm gì |
|---|---|---|
| Registry của Claude Code, mỗi session đang chạy một file | `<config>/sessions/<pid>.json` (`pid`, `sessionId`, `name`, `cwd`, `status`, `waitingFor`, `startedAt`, `updatedAt`) | Danh sách session; chỉ đọc file tên `^\d+\.json$` |
| Claim của mod: worktree session đã sửa file | `<config>/worktree-slots/claims/<sessionId>.json` = `{ "folders": [...] }` | Worktree `đã sửa` |
| Process đang chạy | `tasklist` / `ps` | Bỏ file của session đã chết (pid phải là `claude` / `node` / `bun`, Windows tái dùng pid) |
| Worktree của mỗi repo | `git worktree list --porcelain` chạy ở `cwd` + mỗi claim | Repo, nhánh, nhãn, worktree tạm / prunable |
| Thay đổi chưa commit | `git --no-optional-locks status --porcelain` | Số `✎`, đếm nền 4 cái một lúc, cache 60 s |

`<config>` là mọi thư mục cấu hình Claude Code trên máy: `CLAUDE_CONFIG_DIR` (nếu có), `~/.claude`, và
mỗi profile Claude của Orca (`%APPDATA%\orca\claude-profiles\<id>\home`: Orca chạy Claude với
`CLAUDE_CONFIG_DIR` trỏ vào đó; `sessions` ở đó là thư mục thật, `worktree-slots` là junction về
`~/.claude`). Nên panel thấy cả session mở trong terminal thường lẫn session Orca mở.

Một session giữ: worktree chứa `cwd` của nó (`chạy ở đây`, worktree dài nhất chứa nó, nên session trong
`.claude/worktrees/x` giữ worktree tạm đó), cộng worktree chứa mỗi claim (`đã sửa`). Session không giữ
worktree nào (chạy ngoài git, chưa sửa gì trong git) nằm ở dòng cuối.

Một chat bị resume trong khi tiến trình cũ còn chạy để lại hai file cùng `sessionId`: board chỉ giữ tiến
trình bắt đầu sau cùng (một session id là một chat).

Mod đổi định dạng file claim / registry thì sửa `src/sessions.mjs` cho khớp.

## Gọi tên chat như Orca

`agents.list { workspaceId }` của Orca trả mỗi agent trong workspace: terminal, tên chat, trạng thái và
`sessionId`. Với Claude Code, `sessionId` đó chính là session id của Claude (Orca lấy từ agent hook của nó,
`providerSession.id` trong code Orca), trùng `sessionId` trong `sessions/<pid>.json`. Nên:

1. `workspace.list` → các workspace local có `cwd` của một session nằm trong thư mục của nó (chỉ hỏi những
   cái đó, cache 10 s).
2. `agents.list` từng workspace đó → khớp agent với session theo `sessionId`: thẻ lấy tên workspace, tên
   chat, terminal (cho nút **Mở chat trong Orca**). Hai workspace cùng thư mục (vd. `Leaderboard` và
   `feature/DS-1861…` đều ở `G:\code-server-drone-strike`) vẫn tách đúng nhờ `sessionId`.
3. Agent Orca chưa biết `sessionId` (chat vừa mở): ghép với session duy nhất chưa có chủ trong đúng thư mục
   của workspace; nhiều hơn một thì không đoán.
4. Orca từ chối `agents.list` (chưa duyệt `agent:read`, Orca cũ): session lấy tên workspace ở đúng thư mục
   của nó khi chỉ có một, không có tên chat, không có nút mở chat.

## Dev

```powershell
node --test "test/*.test.mjs"      # 46 test: parser, board trên repo git thật trong thư mục tạm, tên chat Orca, file browser (scan + ripgrep), worker với Orca giả
node test/ui-test.mjs              # panel trong Edge headless với worker thật + repo giả: 30 bước, ảnh ở %TEMP%\orca-worktree-slots-ui\fixture\
node test/ui-test.mjs --real --repo leaderboard --grep RetryOutcome   # với session thật của máy này, chỉ đọc; ảnh ở %TEMP%\orca-worktree-slots-ui\real\
orca plugin validate . --json
```

Ảnh test nằm ngoài thư mục plugin (đổi bằng `--out <thư mục>`): Orca Settings Sync chép cả thư mục plugin
dev, kể cả file git bỏ qua, mà ảnh `--real` có đường dẫn và code thật.

Muốn xem panel trong trình duyệt (không cần Orca): chạy `test/harness.mjs` qua PM2 như mọi dev server
(`G:\pm2-local-services`, khối `tmp-worktree-slots-harness` chạy
`node test/harness.mjs --fixture --port <port>`), xoá khối khi xong. Nút Orca trong harness chỉ được ghi
lại, không gửi cho Orca. Với `--real`, `agents.list` giả lấy từ `orca agent list --json`, `sessionId` của
Claude tra qua `%APPDATA%\orca\agent-hooks\claude-agent-views.json` (pane → session, Orca tự ghi).

Đọc code theo thứ tự (mỗi file chỉ dùng các file phía trên nó):

| # | File | Chạy ở | Việc |
|---|---|---|---|
| 1 | `src/paths.mjs` | worker | So đường dẫn như mod (`\` → `/`, ổ đĩa không phân biệt hoa thường), nhãn worktree, giữ đường dẫn trong root |
| 2 | `src/run.mjs` | worker | Chạy git / tasklist, không bao giờ throw |
| 3 | `src/git.mjs` | worker | Parse `git worktree list --porcelain`, đếm `git status --porcelain` |
| 4 | `src/sessions.mjs` | worker | Parse registry session, claim, danh sách process; tìm thư mục cấu hình |
| 5 | `src/board.mjs` | worker | Session nào giữ worktree nào, nhánh, thay đổi (đếm nền), root hợp lệ |
| 6 | `src/files.mjs` | worker | Một tầng thư mục, danh sách file (`git ls-files`), tìm tên, tìm nội dung (ripgrep / quét), đọc file |
| 7 | `src/workspaces.mjs` | worker | Worktree nào là workspace Orca (`workspace.list`) |
| 8 | `src/agents.mjs` | worker | Session nào là chat nào của Orca (`agents.list`, khớp `sessionId`) |
| 9 | `worker.mjs` | worker (Node do Orca fork) | Handler cho panel, nút Orca |
| 10 | `panel/index.html`, `theme.js`, `style.css`, `app.js` | panel (iframe của Orca) | 3 màn: danh sách chat (thẻ gập / mở), duyệt worktree, xem file |
| 11 | `test/helpers.mjs`, `fixture.mjs` | Node | Repo git thật + thư mục cấu hình giả trong thư mục tạm |
| 12 | `test/*.test.mjs` | Node | Unit test |
| 13 | `test/harness.mjs`, `ui-test.mjs` | Node + Edge | Panel trong trình duyệt với worker thật, kiểm từng bước, chụp ảnh |

## Giới hạn

- Các nút Orca (`workspace.open`, `editor.open`, `commands.run`, `terminal.focus`) và `agents.list` đã test
  với host Orca giả (bản `--real` dùng dữ liệu thật của Orca qua CLI); trên Orca thật chỉ chạy được sau khi
  duyệt plugin. `sidebar.*.toggle` là bật / tắt: bấm khi panel này đang hiện
  thì nó mở Explorer / Search, nhưng nếu Explorer / Search đang mở sẵn thì bấm sẽ đóng.
- `editor.open` không nói rõ nhận đường dẫn tuyệt đối hay tương đối: plugin gửi tuyệt đối, Orca từ chối
  (`invalid_params` / `action_failed`) thì gửi lại tương đối.
- Mới chạy trên Windows (Orca 1.4.277, Node 26). macOS / Linux: dùng `ps`, đường dẫn Orca theo chuẩn
  của từng hệ, chưa thử.
- Không tô màu cú pháp trong trình xem file; file > 512 KB chỉ hiện phần đầu.
