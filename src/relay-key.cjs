const fs = require('node:fs');
const { KeyStore } = require('./key-store.cjs');

// 暗号化した内容と接続先の URL を1つのファイルに置き、書き換えを一度で終える
class ConnectionStore extends KeyStore {
  pack(encrypted, url) {
    return JSON.stringify({ url, secret: encrypted.toString('base64') });
  }

  unpack(data) {
    const { url, secret } = JSON.parse(data);
    return { encrypted: Buffer.from(secret, 'base64'), context: url };
  }
}

/**
 * 中継サーバーの接続先と接続キーを、一組で保存する。
 * キーは送ってよい中継サーバーと一緒に暗号化するため、ファイルの URL を書き換えても別のサーバーへは送られない。
 */
class RelayKey {
  constructor(file, encryption) {
    // 保存先とキーをまとめた長さが入る上限
    this.store = new ConnectionStore(file, encryption, '接続キー', 4096);
  }

  get hasSavedKey() {
    return this.store.hasSavedKey;
  }

  // 画面に出す接続先は、復号せずに読む
  savedUrl() {
    try {
      const { context } = this.store.unpack(fs.readFileSync(this.store.file));
      return typeof context === 'string' ? context : '';
    } catch { return ''; }
  }

  /**
   * @param {string} url 画面に出す接続先の URL。
   * @param {string} origin 接続キーを送ってよい中継サーバー。
   * @param {string} key 接続キー。
   * @param {Function} [commit] 書き換える直前に呼び、false なら前の内容を残す。
   * @return {Promise<boolean>} 保存したら true。
   */
  save(url, origin, key, commit) {
    return this.store.save(JSON.stringify({ origin, key }), url, commit);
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
