const { parseRelayUrl, validBroadcasterKey } = require('./relay-url.cjs');

const SAVE_FAILED = '接続しましたが、接続先と接続キーを保存できませんでした。保存し直すには、切断してから接続し直してください。';

/**
 * 利用者の接続操作と、接続先・接続キーの保存をまとめる。
 * 入力は接続の操作ごとの候補として持ち、認証できて、その操作が取り消されていない場合だけ一組で保存する。
 */
class RelayConnection {
  /**
   * @param {Object} options
   * @param {Object} options.client RelayClient。
   * @param {Object} options.store RelayKey。
   * @param {Object} options.urlOptions parseRelayUrl に渡す指定。
   * @param {Function} [options.onChange] 保存した接続先や失敗の文が変わったときに呼ぶ。
   * @param {Function} [options.beforeConnect] 接続を始める直前に、回線の状態を接続へ伝える。
   */
  constructor({ client, store, urlOptions, onChange = () => {}, beforeConnect = () => {} }) {
    Object.assign(this, { client, store, urlOptions, onChange, beforeConnect });
    const saved = parseRelayUrl(store.savedUrl(), urlOptions);
    this.url = saved?.url || '';
    // 画面の案内に使う、接続キーの保存先。送ってよいかは接続のたびに暗号化した中身で判定する
    this.keyOrigin = saved?.origin || '';
    this.error = '';
    // 保存できていないことは通信の状態と別に持ち、手動の切断か次の保存の成功まで残す
    this.saveError = '';
    this.phase = client.status.phase;
    this.request = 0;
  }

  // 接続の段階が変わったら、前の操作の失敗の文を消す
  statusChanged(phase) {
    if (phase === this.phase) return;
    this.phase = phase;
    this.error = '';
  }

  fail(message) {
    this.error = message;
    this.onChange();
    return { ok: false, error: message };
  }

  /**
   * 接続し、認証できたら保存する。
   *
   * @param {{url: string, key: string}} options 画面の入力。key が空なら保存したキーを使う。
   * @return {Promise<{ok: boolean, error?: string}>} 保存まで終えたら ok。
   */
  async connect(options) {
    const request = ++this.request;
    const current = () => request === this.request;
    const cancelled = { ok: false, error: '接続を中止しました。' };
    this.error = '';
    this.onChange();
    try {
      const target = parseRelayUrl(options?.url, this.urlOptions);
      if (!target) throw new Error('中継サーバーの URL は https:// か wss:// で始まる、ホスト名までの形で入力してください。');
      const enteredKey = typeof options.key === 'string' ? options.key.trim() : '';
      if (!enteredKey && !this.store.hasSavedKey) throw new Error('接続キーを入力してください。');
      if (enteredKey && !validBroadcasterKey(enteredKey)) throw new Error('接続キーは、空白を含まない半角の英数字と記号で32〜512文字です。');
      // 保存したキーは、保存したときの中継サーバーにだけ送る
      const key = enteredKey || await this.store.load(target.origin);
      if (!current()) return cancelled;
      // 監視の間隔の間に起きた変化を、この接続より前の中断として扱う
      this.beforeConnect();
      const authenticated = await this.client.connect({ endpoint: target.endpoint, key });
      if (!current()) return cancelled;
      // 失敗の理由は接続の状態が表示している
      if (!authenticated) return { ok: false, error: this.client.status.message };
      if (enteredKey || target.url !== this.url) {
        let saved;
        try { saved = await this.store.save(target.url, target.origin, key, current); }
        catch {
          if (!current()) return cancelled;
          this.saveError = SAVE_FAILED;
          this.onChange();
          return { ok: false, error: SAVE_FAILED };
        }
        if (!saved) return cancelled;
        this.saveError = '';
        // 保存先はファイルの内容なので、操作の結果とは別に合わせる
        this.url = target.url;
        this.keyOrigin = target.origin;
        if (!current()) { this.onChange(); return cancelled; }
      }
      this.onChange();
      return { ok: true };
    } catch (error) {
      if (!current()) return cancelled;
      if (typeof error.savedOrigin === 'string') this.keyOrigin = error.savedOrigin;
      return this.fail(error.message);
    }
  }

  disconnect() {
    this.request++;
    this.error = '';
    this.saveError = '';
    this.client.disconnect();
    this.onChange();
  }
}

module.exports = { RelayConnection };
