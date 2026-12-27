const { KeyStore } = require('./key-store.cjs');

/**
 * 中継サーバーの接続キーを、送ってよい中継サーバーと一緒に暗号化して保存する。
 * 保存先の情報を暗号化の中に持つため、設定ファイルの URL を書き換えても別のサーバーへは送られない。
 */
class RelayKey {
  constructor(file, encryption) {
    // 保存先とキーをまとめた長さが入る上限
    this.store = new KeyStore(file, encryption, '接続キー', 4096);
  }

  get hasSavedKey() {
    return this.store.hasSavedKey;
  }

  save(origin, key) {
    return this.store.save(JSON.stringify({ origin, key }));
  }

  /**
   * 保存先が一致する場合だけ、接続キーを返す。
   *
   * @param {string} origin これから接続する中継サーバー。
   * @return {Promise<string>} 接続キー。一致しなければ例外。
   */
  async load(origin) {
    const saved = await this.store.load();
    let value = null;
    // 例外の文には保存内容が入りうるため、使わない
    try { value = JSON.parse(saved); } catch {}
    if (value?.origin !== origin || typeof value.key !== 'string') {
      const error = new Error('接続先が保存したときと違います。この中継サーバーの接続キーを入力してください。');
      // 画面の案内を正しい保存先に直すために、呼び出し元へ渡す
      error.savedOrigin = typeof value?.origin === 'string' ? value.origin : '';
      throw error;
    }
    return value.key;
  }
}

module.exports = { RelayKey };
