const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

class KeyStore {
  constructor(file, encryption, label = 'APIキー', maxLength = 512) {
    this.label = label;
    this.maxLength = maxLength;
    this.file = file;
    this.encryption = encryption;
    this.hasSavedKey = fs.existsSync(file);
    this.pending = Promise.resolve();
  }

  run(action) {
    const result = this.pending.then(action);
    this.pending = result.catch(() => {});
    return result;
  }

  async requireEncryption() {
    if (process.platform !== 'darwin' || !await this.encryption.isAsyncEncryptionAvailable()) {
      throw new Error('Macの安全な保存機能を利用できません。キーチェーンのアクセスを許可して、もう一度保存してください。');
    }
  }

  // 保存するファイルの形。暗号化した内容に平文の付加情報を足す場合は、派生クラスで置き換える
  pack(encrypted) {
    return encrypted;
  }

  unpack(data) {
    return { encrypted: data };
  }

  async write(key, context, commit = () => true) {
    if (typeof key !== 'string' || !key.trim() || key.length > this.maxLength) throw new Error(`${this.label}を入力してください。`);
    await this.requireEncryption();
    const encrypted = await this.encryption.encryptStringAsync(key.trim());
    if (!Buffer.isBuffer(encrypted) || !encrypted.length) throw new Error(`${this.label}を暗号化できませんでした。`);
    await fsp.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    let replaced = false;
    try {
      await fsp.writeFile(temporary, this.pack(encrypted, context), { mode: 0o600, flag: 'wx' });
      // 保存を待つ間に取り消された場合は、前の内容を残す。
      // 確認と置き換えの間に取り消しが入らないよう、同じ同期処理で行う
      if (!commit()) return false;
      fs.renameSync(temporary, this.file);
      replaced = true;
      this.hasSavedKey = true;
      return true;
    } finally {
      if (!replaced) await fsp.rm(temporary, { force: true });
    }
  }

  save(key, context, commit) {
    return this.run(async () => {
      try { return await this.write(key, context, commit); }
      catch { throw new Error(`${this.label}を保存できませんでした。キーチェーンへのアクセスとMacの空き容量を確認してください。`); }
    });
  }

  load() {
    return this.run(async () => {
      try {
        await this.requireEncryption();
        const { encrypted, context } = this.unpack(await fsp.readFile(this.file));
        const decrypted = await this.encryption.decryptStringAsync(encrypted);
        if (typeof decrypted.result !== 'string' || !decrypted.result.trim()) throw new Error();
        if (decrypted.shouldReEncrypt) await this.write(decrypted.result, context);
        return decrypted.result;
      } catch {
        throw new Error(`保存した${this.label}を読み込めません。キーチェーンのアクセスを許可するか、${this.label}を入力し直して保存してください。`);
      }
    });
  }

  remove() {
    return this.run(async () => {
      try { await fsp.rm(this.file, { force: true }); this.hasSavedKey = false; }
      catch { throw new Error(`${this.label}を削除できませんでした。もう一度お試しください。`); }
    });
  }
}

module.exports = { KeyStore };
