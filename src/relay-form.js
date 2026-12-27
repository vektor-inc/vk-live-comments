// 視聴者ページの接続フォームの状態。画面への反映は renderer.js が行う
window.relayForm = {
  // 接続キーの保存先と比べるための形。送ってよいかの判定はメインプロセスが行う
  origin(text) {
    try {
      const url = new URL(text.trim());
      return `${url.protocol === 'wss:' ? 'https:' : url.protocol}//${url.host}`;
    } catch { return ''; }
  },

  /**
   * URL の入力が、どの接続先に向けたものかを読む。接続に使える URL かどうかの判定（parseRelayUrl）とは別で、
   * パスなどの余分な部分や、スキームの違いがあっても、ホストとポートが読めれば接続先にする。
   *
   * @param {string} text URL の入力。
   * @param {boolean} [attempted] この URL で接続を試す場合は true。打ちかけと区別できない語も接続先として読む。
   * @return {string} 接続先（https と wss などは 'https:'、ws は 'ws:' とホストとポート）。何かに向けているが
   *   接続先を決められなければ '?'（どの接続先とも別に扱う）。空や、ホストがまだ無い書きかけは ''。
   */
  destination(text, attempted = false) {
    const value = text.normalize('NFKC').trim();
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value) || /^(https?|wss?):/i.exec(value);
    const rest = value.slice(scheme ? scheme[0].length : 0).replace(/^[\/\\]+/, '');
    const [authority] = rest.split(/[\/\\?#]/, 1);
    if (!authority) return '';
    // ユーザー情報がある形と、スキームの区切りを誤った形は、どのホストに向けたのか決められない
    if (authority.includes('@') || (!scheme && /^[^\/\\?#.\[\]]+[\/\\]{2}[^\/\\]/.test(rest))) return '?';
    const protocol = scheme?.[1].toLowerCase() === 'ws' ? 'ws:' : 'https:';
    let url;
    try { url = new URL(`${protocol}//${authority}`); }
    catch {
      // 閉じていない IPv6 は、打っている途中として扱う
      return authority.startsWith('[') && !authority.includes(']') && !attempted ? '' : '?';
    }
    // スキームも点もポートも無い語は、打っている途中と区別できない
    const complete = scheme || attempted || url.hostname.includes('.') || url.hostname.startsWith('[') || url.hostname === 'localhost' || /:\d+$/.test(authority);
    return complete ? `${protocol}//${url.host}` : '';
  },

  create() {
    // 今の接続操作の識別子。切断と次の接続で進め、前の操作の結果を画面に反映しない
    let requestId = 0;
    let operating = false;
    // 入力中の接続キーを結び付けた接続先。接続先の変更で入力を消した後も、再入力の案内のために残す
    let keyDestination = '';

    const moved = url => {
      const next = window.relayForm.destination(url);
      return Boolean(keyDestination && next && next !== keyDestination);
    };
    const bind = (url, attempted) => { keyDestination = window.relayForm.destination(url, attempted) || keyDestination; };

    return {
      // 接続の要求を出してから、結果が返るまで
      get operating() { return operating; },
      // 接続キーの入力欄が変わった時
      keyEntered(url, key) {
        if (key) bind(url, false);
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
        if (key) bind(url, true);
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
