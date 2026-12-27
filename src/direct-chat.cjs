// YouTube からの直接取得の開始と停止。チャットに対応した中継サーバーへ接続している間は使わない
const RELAY_SOURCE = '中継サーバーからコメントを受け取っているため、YouTube への直接の接続は使えません。';

class DirectChat {
  /**
   * @param {Object}   options
   * @param {Object}   options.youtube     YouTubeChat。
   * @param {Function} options.relayActive 中継サーバーがチャットを配っているか。
   */
  constructor({ youtube, relayActive }) {
    Object.assign(this, { youtube, relayActive });
    this.request = 0;
    // 接続を準備している数
    this.preparing = 0;
  }

  /**
   * @param {Function} prepare 接続の指定（{ url, key }）を用意する。
   * @return {Promise<{ok: boolean, error?: string}>}
   */
  async connect(prepare) {
    if (this.relayActive()) return { ok: false, error: RELAY_SOURCE };
    const request = ++this.request;
    this.preparing++;
    try {
      const options = await prepare();
      if (request !== this.request) return { ok: false, error: '接続を中止しました。' };
      await this.youtube.connect(options);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    } finally {
      this.preparing--;
    }
  }

  disconnect() {
    this.request++;
    this.youtube.disconnect();
  }

  // 中継サーバーの状態が変わるたびに呼ぶ。取得中や準備中なら止める。切断しても自動では始めない
  sync() {
    if (this.relayActive() && (this.youtube.status.phase !== 'idle' || this.preparing)) this.disconnect();
  }
}

module.exports = { DirectChat, RELAY_SOURCE };
