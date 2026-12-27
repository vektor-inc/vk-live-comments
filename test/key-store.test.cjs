const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const { KeyStore } = require('../src/key-store.cjs');

// OSのキーチェーンを操作しない単体テスト。暗号化APIにはAESの代替実装を渡す。
function encryption() {
  const key = randomBytes(32);
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async text => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const content = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), content]);
    },
    decryptStringAsync: async buffer => {
      const decipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(0, 12));
      decipher.setAuthTag(buffer.subarray(12, 28));
      return { result: Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8'), shouldReEncrypt: false };
    },
  };
}

test('取り消しの確認の直後に、待ち時間なしで置き換える', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-key-commit-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'key.enc');
  const store = new KeyStore(file, encryption());
  await store.save('first-test-key');
  const before = await fs.readFile(file);

  let seen;
  // 確認の後に最初に割り込める時点では、置き換えが終わっている
  assert.equal(await store.save('second-test-key', undefined, () => {
    process.nextTick(() => { seen = readFileSync(file); });
    return true;
  }), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(seen.equals(before), false);
  assert.equal(await store.load(), 'second-test-key');

  assert.equal(await store.save('third-test-key', undefined, () => false), false);
  assert.equal(await store.load(), 'second-test-key');
  assert.deepEqual(await fs.readdir(directory), ['key.enc']);
});

test('キーを暗号化して保存し、新しいインスタンスから復元・削除できる', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-key-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'key.enc');
  const codec = encryption();
  const store = new KeyStore(file, codec);
  await store.save('test-key-only');
  assert.equal(store.hasSavedKey, true);
  assert.equal((await fs.readFile(file)).includes(Buffer.from('test-key-only')), false);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const reopened = new KeyStore(file, codec);
  assert.equal(reopened.hasSavedKey, true);
  assert.equal(await reopened.load(), 'test-key-only');
  await reopened.remove();
  assert.equal(reopened.hasSavedKey, false);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('暗号化が利用不可の場合に平文保存へ切り替えず、既存の保存内容を維持する', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-key-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'key.enc');
  const codec = encryption();
  const store = new KeyStore(file, codec);
  await store.save('old-test-key');
  const original = await fs.readFile(file);
  codec.isAsyncEncryptionAvailable = async () => false;
  await assert.rejects(store.save('new-secret-key'), /保存できません/);
  assert.deepEqual(await fs.readFile(file), original);
});

test('復号エラーにはキーを含めず、保存と削除が競合しても削除を完了する', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-key-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'key.enc');
  const store = new KeyStore(file, encryption());
  await store.save('test-key-only');
  const unreadable = new KeyStore(file, encryption());
  await assert.rejects(unreadable.load(), /読み込めません/);
  await Promise.all([store.save('updated-test-key'), store.remove()]);
  assert.equal(store.hasSavedKey, false);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});
