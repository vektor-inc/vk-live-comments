// ページと資産の版が合わずに読み込めなかった場合に、一度だけ読み込み直し、それでも駄目なら案内を出す
(() => {
  const KEY = 'viewer-reloaded';
  let failed = false;

  function show() {
    document.getElementById('load-error').hidden = false;
    // 「接続しています…」のままの画面は出さない
    document.getElementById('app').hidden = true;
    document.getElementById('boot-note')?.remove();
  }

  // 読み込みの失敗は伝播しないため、取り込みの段階で受ける
  window.addEventListener('error', (event) => {
    const { target } = event;
    const url = target?.getAttribute?.('src') ?? target?.getAttribute?.('href');
    if (failed || !url?.startsWith('/assets/')) return;
    failed = true;
    try {
      // 読み込み直したことを覚えられない場合は、繰り返さないように読み込み直さない
      if (!sessionStorage.getItem(KEY)) {
        sessionStorage.setItem(KEY, '1');
        location.reload();
        return;
      }
    } catch {}
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', show);
    else show();
  }, true);

  window.addEventListener('load', () => {
    try {
      if (!failed) sessionStorage.removeItem(KEY);
    } catch {}
  });
})();
