// Applies the saved light / dark choice before the page paints ("system" = no attribute).
(function () {
  var saved = null;
  try {
    saved = localStorage.getItem('worktree-slots-theme');
  } catch (e) {
    saved = null;
  }
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.setAttribute('data-theme', saved);
  }
})();
