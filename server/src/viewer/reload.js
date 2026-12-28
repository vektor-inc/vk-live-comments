// 版の無い URL を読む前の版のページを、一度だけ読み込み直す。読み込み直さない場合は、案内と手動のリンクを出す
(() => {
  // guard.js と同じ名前にし、今の版のページを読み込めた時点で記録が消えるようにする
  const KEY = 'viewer-reloaded';
  // 前の版のページは、このスクリプトを複数の URL から読む。読み込み直しを始めた後は、何もしない
  if (window.viewerReloading) return;

  // 前の版のページには今の版のスタイルが無いため、要素の標準の見た目で読める形にする
  function show() {
    if (document.getElementById('load-error')) return;
    const box = document.createElement('div');
    box.id = 'load-error';
    box.setAttribute('role', 'alert');
    const text = document.createElement('p');
    text.textContent = 'ページを読み込めませんでした。';
    const retry = document.createElement('p');
    const link = document.createElement('a');
    link.href = '';
    link.textContent = '読み込み直す';
    retry.append(link);
    box.append(text, retry);
    document.body.prepend(box);
    // 「接続しています…」のままの画面は出さない
    document.getElementById('app')?.setAttribute('hidden', '');
  }

  try {
    // 読み込み直したことを覚えられない場合は、繰り返さないように読み込み直さない
    if (!sessionStorage.getItem(KEY)) {
      sessionStorage.setItem(KEY, '1');
      window.viewerReloading = true;
      location.reload();
      return;
    }
  } catch {
    window.viewerReloading = false;
  }
  show();
})();
