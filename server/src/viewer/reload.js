// 版の無い URL を読む前の版のページを、一度だけ読み込み直す。覚えられない場合は、繰り返さないように読み込み直さない
(() => {
  // guard.js と同じ名前にし、今の版のページを読み込めた時点で記録が消えるようにする
  const KEY = 'viewer-reloaded';
  try {
    if (sessionStorage.getItem(KEY)) return;
    sessionStorage.setItem(KEY, '1');
  } catch {
    return;
  }
  location.reload();
})();
