// 視聴者ページの接続フォームの状態。画面への反映は renderer.js が行う
window.relayForm = {
  // 接続キーの保存先と比べるための形。送ってよいかの判定はメインプロセスが行う
  origin(text) {
    try {
      const url = new URL(text.trim());
      return `${url.protocol === 'wss:' ? 'https:' : url.protocol}//${url.host}`;
    } catch { return ''; }
  },

  create() {
    // 今の接続操作の識別子。切断と次の接続で進め、前の操作の結果を画面に反映しない
    let requestId = 0;
    let operating = false;
    // 入力中の接続キーを結び付けた接続先。接続先の変更で入力を消した後も、再入力の案内のために残す
    let keyDestination = '';

    // 接続先として読める形（スキーム、ホスト、任意のポート）の場合だけ返す。空や書きかけは ''
    const destination = url => /^(https|wss|ws):\/\/[^\/\\?#@\s]+\/?$/i.test(url.trim()) ? window.relayForm.origin(url) : '';
    const moved = url => {
      const next = destination(url);
      return Boolean(keyDestination && next && next !== keyDestination);
    };
    const bind = (url, key) => { keyDestination = destination(url) || (key ? keyDestination : ''); };

    return {
      // 接続の要求を出してから、結果が返るまで
      get operating() { return operating; },
      // 接続キーの入力欄が変わった時
      keyEntered(url, key) {
        if (key) bind(url, key);
        else keyDestination = '';
      },
      /**
       * 接続先が、入力中のキーを結び付けた接続先と違えば、入力を消す。
       *
       * @param {string} url 今の URL の入力。
       * @param {HTMLInputElement} keyInput 接続キーの入力欄。
       * @return {boolean} 消した場合は true。
       */
      discardMovedKey(url, keyInput) {
        if (!keyInput.value || !moved(url)) return false;
        keyInput.value = '';
        return true;
      },
      // 入力を消したままで、接続キーの再入力が必要か
      needsKey(url, key) {
        return !key && moved(url);
      },
      start(url, key) {
        if (key) bind(url, key);
        operating = true;
        return ++requestId;
      },
      cancel() {
        requestId++;
        operating = false;
      },
      /**
       * 接続の要求の結果を反映する。
       *
       * @param {number} id start() が返した識別子。
       * @param {boolean} saved 保存まで終えたら true。
       * @param {HTMLInputElement} keyInput 接続キーの入力欄。
       * @return {boolean} 今の操作の結果で、画面を更新する必要があれば true。
       */
      finish(id, saved, keyInput) {
        if (id !== requestId) return false;
        operating = false;
        // 入力は、保存まで終えた場合だけ消す
        if (saved) {
          keyInput.value = '';
          keyDestination = '';
        }
        return true;
      },
    };
  },
};
