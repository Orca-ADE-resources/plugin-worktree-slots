// Panel of the Orca plugin "Worktree slots" (../orca-plugin.json). Panels have no file system: every
// read goes to the plugin's worker (../worker.mjs) through orca.plugin.request. Three views:
//   list    the live Claude Code sessions, named as Orca's sidebar names their chat, each a card that
//           opens on the worktrees it holds; re-read every few seconds
//   browse  one worktree: Orca actions, its file tree, a Names / Contents search like Orca's own
//   file    one file, read-only, at the line a search hit points to
(function () {
  'use strict';

  var orca = window.orca && window.orca.plugin ? window.orca : null;
  var THEME_KEY = 'worktree-slots-theme';
  var PREFS_KEY = 'worktree-slots-prefs';
  var REFRESH_MS = 5000;
  var BOARD_TIMEOUT_MS = 30000;
  var SEARCH_TIMEOUT_MS = 60000;
  var ORCA_TIMEOUT_MS = 20000;
  var NAMES_DEBOUNCE_MS = 200;
  var GREP_DEBOUNCE_MS = 450;
  var GREP_MIN_CHARS = 2;
  var HIT_LEAD_CHARS = 16;
  var MESSAGE_MS = 6000;
  var MINUTE_MS = 60000;
  var HOUR_MS = 60 * MINUTE_MS;
  var DAY_MS = 24 * HOUR_MS;
  var STATUS_WORDS = { busy: 'đang làm', idle: 'rảnh', waiting: 'chờ bạn', shell: 'shell' };
  var HOW_WORDS = { runs: 'chạy ở đây', edits: 'đã sửa' };
  var STATUS_ORDER = { waiting: 0, busy: 1, idle: 2 };
  var OTHER_RANK = 3;
  var CLAUDE_PREFIX = 'Claude Code: ';
  var MODES = ['names', 'contents'];

  var prefs = readPrefs();
  var state = {
    board: null,
    boardJson: '',
    filter: '',
    view: 'list',
    wt: null,
    mode: MODES.indexOf(prefs.mode) >= 0 ? prefs.mode : 'names',
    opts: { caseSensitive: Boolean(prefs.caseSensitive), wholeWord: Boolean(prefs.wholeWord), regex: Boolean(prefs.regex) },
    query: '',
    dirs: {},
    expanded: {},
    open: openFromPrefs(prefs.open),
    searchSeq: 0,
    searchAbort: null,
    searchTimer: null,
    file: null,
    loading: false,
  };

  function $(id) { return document.getElementById(id); }

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'text') el.textContent = v;
        else if (k === 'class') el.className = v;
        else if (k.indexOf('on') === 0) el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c === null || c === undefined || c === false) continue;
      el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return el;
  }

  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
    return el;
  }

  // ------------------------------------------------------------ prefs + theme

  function readPrefs() {
    try {
      return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {};
    } catch (e) {
      return {};
    }
  }

  // The cards left open, by session id; one closed during a search is not kept.
  function openFromPrefs(ids) {
    var open = {};
    (Array.isArray(ids) ? ids : []).forEach(function (id) { if (typeof id === 'string') open[id] = true; });
    return open;
  }

  function savePrefs() {
    var openIds = Object.keys(state.open).filter(function (id) { return state.open[id]; });
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ mode: state.mode, caseSensitive: state.opts.caseSensitive, wholeWord: state.opts.wholeWord, regex: state.opts.regex, open: openIds }));
    } catch (e) {
      // Storage blocked: the choice lasts for this page view.
    }
  }

  function currentTheme() {
    var t = null;
    try {
      t = localStorage.getItem(THEME_KEY);
    } catch (e) {
      t = null;
    }
    return t === 'light' || t === 'dark' ? t : 'system';
  }

  // Orca puts a light / dark class on <html>: in Orca, "system" follows Orca's theme and its colors.
  function orcaScheme() {
    var c = document.documentElement.classList;
    return c.contains('dark') ? 'dark' : c.contains('light') ? 'light' : null;
  }

  function applyTheme(t) {
    var root = document.documentElement;
    var follow = t === 'system' && orca ? orcaScheme() : null;
    if (t === 'light' || t === 'dark') root.setAttribute('data-theme', t);
    else if (follow) root.setAttribute('data-theme', follow);
    else root.removeAttribute('data-theme');
    if (follow) root.setAttribute('data-orca-colors', '');
    else root.removeAttribute('data-orca-colors');
    try {
      if (t === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, t);
    } catch (e) {
      // Storage blocked: the choice lasts for this page view.
    }
    document.querySelectorAll('[data-theme-set]').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-theme-set') === t);
    });
  }

  // ------------------------------------------------------------ worker calls

  function call(name, input, options) {
    if (!orca) return Promise.reject(new Error('Panel này chạy trong Orca (plugin Worktree slots), không có Orca thì không đọc được gì.'));
    return orca.plugin.request(name, input || {}, options);
  }

  function errorText(e) {
    return e && e.message ? e.message : String(e);
  }

  var messageTimer = null;
  function showMessage(text, isError) {
    var box = $('message');
    box.textContent = text;
    box.className = 'message' + (isError ? ' error' : '');
    box.hidden = false;
    clearTimeout(messageTimer);
    messageTimer = setTimeout(function () { box.hidden = true; }, MESSAGE_MS);
  }

  // ------------------------------------------------------------ format

  function pad(n) { return n < 10 ? '0' + n : String(n); }

  function formatStarted(ms) {
    if (!ms) return '';
    var d = new Date(ms);
    var now = new Date();
    var sameDay = d.toDateString() === now.toDateString();
    return (sameDay ? 'hôm nay ' : pad(d.getDate()) + '/' + pad(d.getMonth() + 1) + ' ') + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function formatTime(ms) {
    var d = new Date(ms);
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function formatAgo(ms) {
    if (!ms) return '';
    var diff = Date.now() - ms;
    if (diff < MINUTE_MS) return 'vừa xong';
    if (diff < HOUR_MS) return Math.floor(diff / MINUTE_MS) + ' phút trước';
    if (diff < DAY_MS) return Math.floor(diff / HOUR_MS) + ' giờ trước';
    return Math.floor(diff / DAY_MS) + ' ngày trước';
  }

  function statusWord(status) {
    return STATUS_WORDS[status] || status || '?';
  }

  function statusClass(status) {
    return status === 'busy' || status === 'idle' || status === 'waiting' ? status : 'other';
  }

  function changesChip(changes) {
    if (changes === undefined) return h('span', { class: 'chip', title: 'Đang đếm thay đổi chưa commit…' }, '…');
    if (changes === null) return h('span', { class: 'chip', title: 'git status không trả lời' }, '✎?');
    if (changes === 0) return h('span', { class: 'chip clean', title: 'Không có thay đổi chưa commit' }, 'sạch');
    return h('span', { class: 'chip changes', title: changes + ' file thay đổi chưa commit' }, '✎' + changes);
  }

  function pathEl(path, cls) {
    return h('div', { class: 'path mono small muted' + (cls ? ' ' + cls : ''), title: path }, h('span', null, path));
  }

  function dirOf(rel) {
    var cut = rel.lastIndexOf('/');
    return cut > 0 ? rel.slice(0, cut) : '';
  }

  function baseOf(rel) {
    return rel.slice(rel.lastIndexOf('/') + 1);
  }

  // Text with the [start, end) ranges wrapped in <mark>.
  function marked(text, ranges) {
    var frag = document.createDocumentFragment();
    var at = 0;
    (ranges || []).slice().sort(function (a, b) { return a[0] - b[0]; }).forEach(function (r) {
      if (r[0] < at) return;
      frag.appendChild(document.createTextNode(text.slice(at, r[0])));
      frag.appendChild(h('mark', null, text.slice(r[0], r[1])));
      at = r[1];
    });
    frag.appendChild(document.createTextNode(text.slice(at)));
    return frag;
  }

  // A hit line as the narrow panel shows it: no indentation, and starting shortly before the first match
  // so the match is not cut off at the right edge.
  function aroundMatch(text, ranges) {
    var first = ranges && ranges.length ? ranges[0][0] : 0;
    var indent = text.length - text.replace(/^\s+/, '').length;
    var cut = Math.max(indent, first - HIT_LEAD_CHARS);
    if (cut <= 0) return { text: text, ranges: ranges };
    var dots = cut > indent ? '…' : '';
    var shift = cut - dots.length;
    return {
      text: dots + text.slice(cut),
      ranges: (ranges || []).map(function (r) { return [r[0] - shift, r[1] - shift]; }),
    };
  }

  // The search as a RegExp, the way the worker's scan builds it; null when the regex does not compile.
  function searchPattern(query, opts) {
    if (!query) return null;
    var source = opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      return new RegExp(opts.wholeWord ? '\\b(?:' + source + ')\\b' : source, opts.caseSensitive ? 'g' : 'gi');
    } catch (e) {
      return null;
    }
  }

  function rangesOf(text, pattern) {
    if (!pattern) return [];
    var out = [];
    pattern.lastIndex = 0;
    var m;
    while ((m = pattern.exec(text)) !== null) {
      if (m[0] === '') {
        pattern.lastIndex++;
        continue;
      }
      out.push([m.index, m.index + m[0].length]);
    }
    return out;
  }

  // ------------------------------------------------------------ views

  function show(view) {
    state.view = view;
    $('list-view').hidden = view !== 'list';
    $('browse-view').hidden = view !== 'browse';
    $('file-view').hidden = view !== 'file';
    window.scrollTo(0, 0);
  }

  // ------------------------------------------------------------ list view

  function loadBoard(refresh) {
    if (state.loading && !refresh) return Promise.resolve();
    state.loading = true;
    if (refresh) $('refresh').classList.add('spinning');
    return call('board', { refresh: Boolean(refresh) }, { timeoutMs: BOARD_TIMEOUT_MS })
      .then(function (board) {
        var json = JSON.stringify(board.sessions) + JSON.stringify(board.outsideGit);
        state.board = board;
        renderSummary();
        if (json !== state.boardJson) {
          state.boardJson = json;
          renderList();
          syncBrowsedWorktree();
        }
        renderFooter();
      })
      .catch(function (e) {
        showMessage('Không đọc được danh sách session: ' + errorText(e), true);
      })
      .then(function () {
        state.loading = false;
        $('refresh').classList.remove('spinning');
      });
  }

  function renderSummary() {
    var b = state.board;
    if (!b) return;
    var held = 0;
    b.sessions.forEach(function (s) { held += s.held.length; });
    $('summary').textContent = b.sessions.length + ' chat · ' + held + ' worktree';
  }

  // What Orca's sidebar calls the session: the workspace's name; Claude Code's own name outside Orca.
  function displayName(session) {
    return session.orca && session.orca.name ? session.orca.name : session.name;
  }

  function chatTitle(session) {
    var chat = session.orca;
    return chat && chat.title && chat.title !== chat.name ? chat.title : '';
  }

  function sessionWords(session) {
    var chat = session.orca || {};
    return [session.name, chat.name, chat.title, chat.project].join(' ').toLowerCase();
  }

  function matchesFilter(session, held, needle) {
    if (!needle) return true;
    var hay = [sessionWords(session), session.cwd, held.repo, held.label, held.branch, held.path].join(' ').toLowerCase();
    return needle.split(/\s+/).every(function (w) { return hay.indexOf(w) >= 0; });
  }

  // Sessions that wait on the person first, then the working ones, then the rest, each group in the
  // board's order (latest status change first).
  function sortedSessions(sessions) {
    var rank = function (s) { return STATUS_ORDER.hasOwnProperty(s.status) ? STATUS_ORDER[s.status] : OTHER_RANK; };
    return sessions
      .map(function (s, i) { return { s: s, i: i }; })
      .sort(function (a, b) { return rank(a.s) - rank(b.s) || a.i - b.i; })
      .map(function (one) { return one.s; });
  }

  // A card is closed until it is pressed; while the filter has text every card that matches is open,
  // unless it was closed during that search.
  function isOpen(sessionId, isFiltering) {
    var chosen = state.open[sessionId];
    return chosen === undefined ? isFiltering : chosen;
  }

  function toggleSession(sessionId) {
    state.open[sessionId] = !isOpen(sessionId, Boolean(state.filter.trim()));
    savePrefs();
    renderList();
  }

  function renderList() {
    var box = clear($('sessions'));
    var b = state.board;
    if (!b) return;
    var needle = state.filter.trim().toLowerCase();
    var shown = 0;
    sortedSessions(b.sessions).forEach(function (session) {
      var nameHit = needle && sessionWords(session).indexOf(needle) >= 0;
      var rows = session.held.filter(function (held) { return nameHit || matchesFilter(session, held, needle); });
      if (!rows.length) return;
      shown++;
      box.appendChild(sessionCard(session, rows, isOpen(session.sessionId, Boolean(needle))));
    });
    if (!shown) {
      box.appendChild(h('div', { class: 'empty muted' }, b.sessions.length
        ? 'Không chat nào khớp "' + state.filter + '".'
        : 'Không có session Claude Code nào đang giữ một git worktree.'));
    }
  }

  // Closed: the chat as Orca names it, its state, how many worktrees it holds, their uncommitted files and
  // how many another session holds too. Open: the worktrees themselves and the button to show the chat.
  function sessionCard(session, rows, open) {
    var st = statusClass(session.status);
    var chat = session.orca;
    var title = chatTitle(session);
    var changes = 0;
    var shared = 0;
    rows.forEach(function (held) {
      if (typeof held.changes === 'number') changes += held.changes;
      if (held.others && held.others.length) shared++;
    });
    var head = h('button', {
      class: 'session-head',
      type: 'button',
      'aria-expanded': open ? 'true' : 'false',
      title: (open ? 'Gập lại' : 'Xem các repo chat này đang giữ') + ' · ' + session.cwd,
      onclick: function () { toggleSession(session.sessionId); },
    },
    h('span', { class: 'twisty' }, open ? '▾' : '▸'),
    h('span', { class: 'dot ' + st }),
    h('span', { class: 'session-text' },
      h('span', { class: 'session-name' },
        h('span', { class: 'name' }, displayName(session)),
        chat ? null : h('span', { class: 'chip', title: 'Không chạy trong terminal nào của Orca: tên là tên Claude Code tự đặt theo thư mục' }, 'ngoài Orca')),
      title ? h('span', { class: 'session-chat' }, title) : null,
      chat && !title ? h('span', { class: 'session-chat small muted', title: 'Chat chưa có tên riêng trong Orca: tên Claude Code của session' }, CLAUDE_PREFIX + session.name) : null,
      h('span', { class: 'session-meta small' },
        h('span', { class: 'st-' + st }, statusWord(session.status)),
        h('span', { class: 'muted' }, ' · ' + rows.length + ' repo'),
        changes ? h('span', { class: 'changes-text', title: changes + ' file chưa commit trong các repo này' }, ' · ✎' + changes) : null,
        shared ? h('span', { class: 'shared', title: 'Số repo mà session khác cũng đang giữ' }, ' · ◎ chung ' + shared) : null),
      session.waitingFor ? h('span', { class: 'waiting-for small' }, 'chờ: ' + session.waitingFor) : null));
    var card = h('section', { class: 'session' + (open ? ' open' : ''), 'data-session': session.sessionId }, head);
    if (!open) return card;

    var since = 'bắt đầu ' + formatStarted(session.startedAt) + ' · pid ' + session.pid;
    card.appendChild(h('div', { class: 'session-info small muted', title: 'Đổi trạng thái lần cuối: ' + formatAgo(session.updatedAt) },
      chat && title ? CLAUDE_PREFIX + session.name + ' · ' + since : since));
    if (chat && chat.terminalId) {
      card.appendChild(h('div', { class: 'session-actions' },
        h('button', { class: 'btn', type: 'button', title: 'Chuyển Orca sang workspace ' + chat.name + ' và focus terminal của chat này', onclick: function () { focusChat(session); } }, 'Mở chat trong Orca')));
    }
    rows.forEach(function (held) { card.appendChild(worktreeRow(held)); });
    return card;
  }

  function focusChat(session) {
    return call('orca.focus', { sessionId: session.sessionId }, { timeoutMs: ORCA_TIMEOUT_MS })
      .then(function (res) { showMessage(res && res.message ? res.message : 'Đã mở chat trong Orca.', !(res && res.ok)); })
      .catch(function (e) { showMessage('Orca không mở được chat: ' + errorText(e), true); });
  }

  // Another session holding the same worktree, by the name its own card shows.
  function otherName(other) {
    var card = null;
    (state.board ? state.board.sessions : []).forEach(function (s) { if (s.sessionId === other.sessionId) card = s; });
    return card ? displayName(card) : other.name;
  }

  function worktreeRow(held) {
    var others = held.others && held.others.length
      ? h('div', { class: 'others small' }, '◎ cũng giữ: ' + held.others.map(otherName).join(', '))
      : null;
    return h('button', {
      class: 'wt ' + held.how,
      type: 'button',
      title: 'Duyệt file và tìm trong ' + held.path,
      'data-path': held.path,
      onclick: function () { openWorktree(held); },
    },
    h('div', { class: 'wt-line' },
      h('span', { class: 'repo-icon' }, '▦'),
      h('span', { class: 'wt-label' }, held.repo + '/' + held.label),
      h('span', { class: 'chips' },
        h('span', { class: 'chip how' }, HOW_WORDS[held.how] || held.how),
        held.temporary ? h('span', { class: 'chip', title: 'Worktree tạm trong .claude/worktrees' }, 'tạm') : null,
        held.orca ? h('span', { class: 'chip orca', title: 'Là workspace trong Orca: mở được Explorer / Search / editor của Orca' }, 'Orca') : null,
        changesChip(held.changes))),
    h('div', { class: 'branch mono small' }, held.branch || '(detached)'),
    pathEl(held.path),
    others);
  }

  function renderFooter() {
    var box = clear($('footer'));
    var b = state.board;
    if (!b) return;
    if (b.outsideGit && b.outsideGit.length) {
      var list = h('ul', null);
      b.outsideGit.forEach(function (s) {
        var title = chatTitle(s);
        list.appendChild(h('li', { title: s.cwd }, displayName(s) + (title ? ' · ' + title : '') + ' — ' + s.cwd));
      });
      box.appendChild(h('details', null, h('summary', null, b.outsideGit.length + ' session không giữ git worktree nào'), list));
    }
    box.appendChild(h('div', null, 'Đọc lúc ' + formatTime(b.readAt) + ' · tìm nội dung bằng ' + (b.ripgrep ? 'ripgrep' : 'quét file (không thấy ripgrep)')));
    if (b.orcaError) box.appendChild(h('div', null, 'Không hỏi được Orca danh sách workspace (' + b.orcaError + '): nút mở trong Orca tắt.'));
    if (b.agentsError) box.appendChild(h('div', { class: 'agents-error' }, 'Chưa đọc được tên chat từ Orca (' + b.agentsError + '): duyệt lại plugin để cho quyền agent:read; tạm gọi session theo workspace ở thư mục của nó hoặc tên Claude Code.'));
  }

  // ------------------------------------------------------------ browse view

  function openWorktree(held) {
    state.wt = held;
    state.dirs = {};
    state.expanded = {};
    state.query = '';
    $('query').value = '';
    renderWorktreeHead();
    renderActions();
    renderModes();
    show('browse');
    runSearch();
  }

  // The board re-read: keep the browsed worktree's branch, changes and Orca workspace current.
  function syncBrowsedWorktree() {
    if (!state.wt || !state.board) return;
    var key = state.wt.path.toLowerCase();
    var fresh = null;
    state.board.sessions.forEach(function (s) {
      s.held.forEach(function (held) { if (!fresh && held.path.toLowerCase() === key) fresh = held; });
    });
    if (!fresh) return;
    state.wt = fresh;
    renderWorktreeHead();
    renderActions();
  }

  function renderWorktreeHead() {
    var wt = state.wt;
    $('wt-name').textContent = wt.repo + '/' + wt.label;
    var chips = clear($('wt-chips'));
    chips.appendChild(changesChip(wt.changes));
    if (wt.orca) chips.appendChild(h('span', { class: 'chip orca' }, 'Orca'));
    $('wt-branch').textContent = wt.branch || '(detached)';
    var p = clear($('wt-path'));
    p.title = wt.path;
    p.className = 'path mono small muted';
    p.appendChild(h('span', null, wt.path));
    $('query').placeholder = 'Tìm trong ' + wt.label + '…';
  }

  function renderActions() {
    var box = clear($('orca-actions'));
    var wt = state.wt;
    if (!wt.orca) {
      box.appendChild(h('span', { class: 'note' }, 'Chưa là workspace trong Orca: duyệt và tìm ngay trong panel này.'));
      return;
    }
    box.appendChild(h('button', { class: 'btn', type: 'button', title: 'Chuyển Orca sang workspace này và mở Explorer của Orca', onclick: function () { orcaOpen({ view: 'explorer' }); } }, 'Explorer Orca'));
    box.appendChild(h('button', { class: 'btn', type: 'button', title: 'Chuyển Orca sang workspace này và mở Search (Names / Contents) của Orca', onclick: function () { orcaOpen({ view: 'search' }); } }, 'Tìm trong Orca'));
    box.appendChild(h('button', { class: 'btn', type: 'button', title: 'Quay về workspace Orca vừa xem trước đó', onclick: orcaBack }, '↩ Workspace trước'));
  }

  function orcaOpen(extra) {
    var input = { root: state.wt.path };
    Object.keys(extra || {}).forEach(function (k) { input[k] = extra[k]; });
    return call('orca.open', input, { timeoutMs: ORCA_TIMEOUT_MS })
      .then(function (res) { showMessage(res && res.message ? res.message : 'Đã mở trong Orca.', !(res && res.ok)); })
      .catch(function (e) { showMessage('Orca không mở được: ' + errorText(e), true); });
  }

  function orcaBack() {
    return call('orca.back', {}, { timeoutMs: ORCA_TIMEOUT_MS })
      .catch(function (e) { showMessage('Orca không quay lại được: ' + errorText(e), true); });
  }

  function renderModes() {
    document.querySelectorAll('[data-mode]').forEach(function (b) {
      var on = b.getAttribute('data-mode') === state.mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('grep-options').hidden = state.mode !== 'contents';
    document.querySelectorAll('[data-opt]').forEach(function (b) {
      b.classList.toggle('on', Boolean(state.opts[b.getAttribute('data-opt')]));
    });
  }

  function scheduleSearch() {
    clearTimeout(state.searchTimer);
    var wait = state.mode === 'contents' ? GREP_DEBOUNCE_MS : NAMES_DEBOUNCE_MS;
    state.searchTimer = setTimeout(runSearch, wait);
  }

  // Empty box: the file tree. Otherwise the names or the contents search, newest answer only.
  function runSearch() {
    clearTimeout(state.searchTimer);
    if (state.searchAbort) state.searchAbort.abort();
    state.searchAbort = null;
    var seq = ++state.searchSeq;
    var query = state.query;
    var info = $('results-info');
    if (!query) {
      info.textContent = '';
      return renderTree();
    }
    if (state.mode === 'contents' && query.length < GREP_MIN_CHARS) {
      info.textContent = 'Gõ ít nhất ' + GREP_MIN_CHARS + ' ký tự để tìm nội dung.';
      clear($('results'));
      return Promise.resolve();
    }
    info.textContent = 'Đang tìm…';
    if (state.mode === 'names') {
      return call('names', { root: state.wt.path, query: query }, { timeoutMs: SEARCH_TIMEOUT_MS })
        .then(function (res) { if (seq === state.searchSeq) renderNames(res, query); })
        .catch(function (e) { if (seq === state.searchSeq) info.textContent = 'Lỗi: ' + errorText(e); });
    }
    var abort = typeof AbortController === 'function' ? new AbortController() : null;
    state.searchAbort = abort;
    var options = { timeoutMs: SEARCH_TIMEOUT_MS };
    if (abort) options.signal = abort.signal;
    var input = { root: state.wt.path, query: query, caseSensitive: state.opts.caseSensitive, wholeWord: state.opts.wholeWord, regex: state.opts.regex };
    return call('grep', input, options)
      .then(function (res) { if (seq === state.searchSeq) renderGrep(res); })
      .catch(function (e) { if (seq === state.searchSeq && !(abort && abort.signal.aborted)) info.textContent = 'Lỗi: ' + errorText(e); });
  }

  function renderNames(res, query) {
    var box = clear($('results'));
    $('results-info').textContent = res.total
      ? res.total + ' file khớp' + (res.truncated ? ', hiện ' + res.results.length + ' đầu' : '') + ' (trong ' + res.files + ' file)'
      : 'Không file nào tên khớp (trong ' + res.files + ' file).';
    var needle = query.trim().toLowerCase();
    res.results.forEach(function (r) {
      var base = baseOf(r.path);
      var at = base.toLowerCase().indexOf(needle);
      box.appendChild(h('button', { class: 'row', type: 'button', title: r.path, onclick: function () { openFile(r.path, 0); } },
        h('span', { class: 'icon' }, '▤'),
        h('span', { class: 'name' }, at >= 0 ? marked(base, [[at, at + needle.length]]) : base),
        h('span', { class: 'dir-part' }, dirOf(r.path))));
    });
  }

  function renderGrep(res) {
    var box = clear($('results'));
    var info = $('results-info');
    if (res.error) {
      info.textContent = res.error;
      return;
    }
    info.textContent = res.matches
      ? res.matches + ' dòng khớp trong ' + res.files.length + ' file' + (res.truncated ? ' (đã dừng ở giới hạn)' : '')
      : 'Không dòng nào khớp.';
    res.files.forEach(function (f) {
      var group = h('div', { class: 'file-group' },
        h('button', { class: 'row', type: 'button', title: f.path, onclick: function () { openFile(f.path, f.matches[0] ? f.matches[0].line : 0); } },
          h('span', { class: 'icon' }, '▤'),
          h('span', { class: 'name' }, baseOf(f.path)),
          h('span', { class: 'dir-part' }, dirOf(f.path)),
          h('span', { class: 'count' }, String(f.matches.length))));
      f.matches.forEach(function (m) {
        var shown = aroundMatch(m.text.replace(/\t/g, ' '), m.ranges);
        group.appendChild(h('button', { class: 'hit', type: 'button', title: f.path + ':' + m.line, onclick: function () { openFile(f.path, m.line); } },
          h('span', { class: 'no' }, String(m.line)),
          h('span', { class: 'tx' }, marked(shown.text, shown.ranges))));
      });
      box.appendChild(group);
    });
  }

  // ------------------------------------------------------------ tree

  function loadDir(rel) {
    if (state.dirs[rel]) return Promise.resolve(state.dirs[rel]);
    var root = state.wt.path;
    return call('tree', { root: root, dir: rel }, { timeoutMs: SEARCH_TIMEOUT_MS }).then(function (res) {
      if (state.wt && state.wt.path === root) state.dirs[rel] = res;
      return res;
    });
  }

  function renderTree() {
    var seq = state.searchSeq;
    return loadDir('').then(function () {
      if (seq !== state.searchSeq || state.query) return;
      var box = clear($('results'));
      appendDir(box, '', 0);
    }).catch(function (e) {
      $('results-info').textContent = 'Không đọc được thư mục: ' + errorText(e);
    });
  }

  function appendDir(box, rel, depth) {
    var listing = state.dirs[rel];
    if (!listing) return;
    listing.entries.forEach(function (entry) {
      var isDir = entry.kind === 'dir';
      var open = isDir && state.expanded[entry.path];
      box.appendChild(h('button', {
        class: 'row',
        type: 'button',
        title: entry.path,
        style: 'padding-left:' + (4 + depth * 12) + 'px',
        onclick: function () { isDir ? toggleDir(entry.path) : openFile(entry.path, 0); },
      },
      h('span', { class: 'twisty' }, isDir ? (open ? '▾' : '▸') : ''),
      h('span', { class: 'icon' + (isDir ? ' dir' : '') }, isDir ? '▰' : '▤'),
      h('span', { class: 'name' }, entry.name + (entry.link ? ' ↗' : ''))));
      if (open) appendDir(box, entry.path, depth + 1);
    });
    if (listing.truncated) box.appendChild(h('div', { class: 'muted small', style: 'padding-left:' + (20 + depth * 12) + 'px' }, '… còn nữa, dùng ô tìm'));
  }

  function toggleDir(rel) {
    state.expanded[rel] = !state.expanded[rel];
    var y = window.scrollY;
    (state.expanded[rel] ? loadDir(rel) : Promise.resolve())
      .then(function () { return renderTree(); })
      .then(function () { window.scrollTo(0, y); })
      .catch(function (e) { showMessage('Không mở được ' + rel + ': ' + errorText(e), true); });
  }

  // ------------------------------------------------------------ file view

  function openFile(rel, line) {
    var wt = state.wt;
    var pattern = state.query && state.mode === 'contents' ? searchPattern(state.query, state.opts) : null;
    state.file = { path: rel, line: line };
    $('file-path').textContent = wt.label + ' / ' + rel;
    $('file-info').textContent = 'Đang đọc…';
    clear($('file-body'));
    $('open-in-orca').hidden = !wt.orca;
    show('file');
    call('read', { root: wt.path, path: rel }, { timeoutMs: SEARCH_TIMEOUT_MS })
      .then(function (res) {
        if (!state.file || state.file.path !== rel) return;
        renderFile(res, line, pattern);
      })
      .catch(function (e) { $('file-info').textContent = 'Không đọc được: ' + errorText(e); });
  }

  function renderFile(res, line, pattern) {
    var body = clear($('file-body'));
    var kb = Math.max(1, Math.round(res.size / 1024));
    if (res.binary) {
      $('file-info').textContent = kb + ' KB';
      body.appendChild(h('div', { class: 'note' }, 'File nhị phân, không hiện ở đây.' + (state.wt.orca ? ' Bấm "Mở trong Orca".' : '')));
      return;
    }
    var lines = res.text.split(/\r?\n/);
    $('file-info').textContent = lines.length + ' dòng · ' + kb + ' KB' + (res.truncated ? ' · chỉ hiện ' + Math.round(res.text.length / 1024) + ' KB đầu' : '') + ' · chỉ đọc';
    var frag = document.createDocumentFragment();
    var target = null;
    lines.forEach(function (text, i) {
      var no = i + 1;
      var row = h('div', { class: 'ln' + (no === line ? ' target' : '') },
        h('span', { class: 'no' }, String(no)),
        h('span', { class: 'tx' }, pattern ? marked(text, rangesOf(text, pattern)) : text));
      if (no === line) target = row;
      frag.appendChild(row);
    });
    body.appendChild(frag);
    if (target) target.scrollIntoView({ block: 'center' });
  }

  // ------------------------------------------------------------ wiring

  $('refresh').addEventListener('click', function () { loadBoard(true); });
  $('filter').addEventListener('input', function (e) { state.filter = e.target.value; renderList(); });
  $('back-to-list').addEventListener('click', function () { state.wt = null; show('list'); });
  $('back-to-browse').addEventListener('click', function () { state.file = null; show('browse'); });
  $('open-in-orca').addEventListener('click', function () {
    if (state.file) orcaOpen({ path: state.file.path });
  });
  $('query').addEventListener('input', function (e) { state.query = e.target.value; scheduleSearch(); });
  $('query').addEventListener('keydown', function (e) { if (e.key === 'Enter') runSearch(); });
  document.querySelectorAll('[data-mode]').forEach(function (b) {
    b.addEventListener('click', function () {
      state.mode = b.getAttribute('data-mode');
      savePrefs();
      renderModes();
      runSearch();
    });
  });
  document.querySelectorAll('[data-opt]').forEach(function (b) {
    b.addEventListener('click', function () {
      var key = b.getAttribute('data-opt');
      state.opts[key] = !state.opts[key];
      savePrefs();
      renderModes();
      runSearch();
    });
  });
  document.querySelectorAll('[data-theme-set]').forEach(function (b) {
    b.addEventListener('click', function () { applyTheme(b.getAttribute('data-theme-set')); });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || e.target.tagName === 'INPUT') return;
    if (state.view === 'file') $('back-to-browse').click();
    else if (state.view === 'browse') $('back-to-list').click();
  });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) loadBoard(false); });

  if (orca) {
    document.documentElement.classList.add('in-orca');
    var sys = document.querySelector('[data-theme-set="system"]');
    if (sys) {
      sys.textContent = 'Theo Orca';
      sys.title = 'Sáng / tối và màu theo theme của Orca';
    }
    if (typeof orca.on === 'function') orca.on('theme', function () { if (currentTheme() === 'system') applyTheme('system'); });
  }

  applyTheme(currentTheme());
  renderModes();
  loadBoard(false);
  setInterval(function () { if (!document.hidden) loadBoard(false); }, REFRESH_MS);
})();
