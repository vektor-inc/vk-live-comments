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
   * @return {string} 接続先（https と wss などは 'https:'、ws は 'ws:' とホストとポート）。接続先がまだ無い入力
   *   （空か、https:// などの先頭からの一部）は ''。それ以外で接続先を決められなければ '?'（どの接続先とも別に扱う）。
   */
  destination(text) {
    // 全角の英数字と記号だけを半角にする。ほかの文字まで正規化すると、接続に使うホスト名と読み方がずれる
    const value = text.replace(/[\uff01-\uff5e]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).trim();
    // '' にするのはこの形だけ。ほかは必ず接続先か '?' を返す（'' の入力で入れたキーは、接続先に結び付かない）
    if (['https://', 'wss://', 'ws://', 'http://'].some(opening => opening.startsWith(value.toLowerCase()))) return '';
    // スキームとして読むのは、この 4 つに :// が付いた形だけ。ほかの名前に :// が続く形は、下の条件で '?' になる
    const scheme = /^(https?|wss?):\/\//i.exec(value);
    const rest = value.slice(scheme ? scheme[0].length : 0);
    const [authority] = rest.split(/[\/\\?#]/, 1);
    // ホストが無い形、ユーザー情報・%・空白がある形、末尾が : の形、ドットだけの形、スキームの区切りを誤った形は、どのホストに向けたのか決められない
    if (!authority || /[@%\s]|:$|^\.+(?=:|$)/.test(authority) || (!scheme && /^(?:(?:https?|wss?)[:\/\\]|[^\/\\?#.\[\]]+[\/\\]{2}[^\/\\])/i.test(rest))) return '?';
    const protocol = scheme?.[1].toLowerCase() === 'ws' ? 'ws:' : 'https:';
    try { return `${protocol}//${new URL(`${protocol}//${authority}`).host}`; } catch { return '?'; }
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
    const bind = url => { keyDestination = window.relayForm.destination(url) || keyDestination; };

    return {
      /**
       * 「視聴者ページの設定へ」で移る先の要素の ID。
       *
       * @param {boolean} urlDisabled URL の欄を編集できないか。
       * @param {{phase: string, chatSupported: boolean, chatStatus: ?string}} [relay] 接続の状態。
       */
      settingsField(urlDisabled, relay) {
        if (!urlDisabled) return 'relay-url';
        // 配信が未指定か取得できない場合は、映像の指定を直せる欄へ移る
        const video = relay?.phase === 'connected' && relay.chatSupported && ['none', 'unavailable'].includes(relay.chatStatus ?? 'none');
        return video ? 'viewer-video' : 'relay-disconnect';
      },
      // 接続の要求を出してから、結果が返るまで
      get operating() { return operating; },
      // 接続キーの入力欄が変わった時
      keyEntered(url, key) {
        if (key) bind(url);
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
        if (key) bind(url);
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
