const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { loadReactionsEnabled, saveReactionsEnabled, saveDelay } = require('../src/preferences.cjs');
const { KeyStore } = require('../src/key-store.cjs');

async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-relay-storage-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('リアクションの表示を保存し、不正な値は保存しない', async t => {
  const file = path.join(await temporaryDirectory(t), 'preferences.json');
  assert.equal(loadReactionsEnabled(file), true);
  await saveReactionsEnabled(file, false);
  await saveDelay(file, 15);
  assert.equal(loadReactionsEnabled(file), false);
  await assert.rejects(saveReactionsEnabled(file, 'false'));
  assert.equal(loadReactionsEnabled(file), false);
});

test('接続キーの保存に失敗したエラー文は、接続キーの名前を使いキーを含めない', async t => {
  const file = path.join(await temporaryDirectory(t), 'relay.enc');
  const store = new KeyStore(file, { isAsyncEncryptionAvailable: async () => false }, '接続キー');
  const key = 'dummy-broadcaster-key-for-unit-test-0002';
  await assert.rejects(store.save(key), error => /接続キーを保存できません/.test(error.message) && !error.message.includes(key));
});
