const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { loadRelayUrl, saveRelayUrl, loadReactionsEnabled, saveReactionsEnabled, saveDelay } = require('../src/preferences.cjs');
const { KeyStore } = require('../src/key-store.cjs');

async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-relay-storage-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('中継サーバーの URL とリアクションの表示を保存し、不正な値は保存しない', async t => {
  const file = path.join(await temporaryDirectory(t), 'preferences.json');
  assert.equal(loadRelayUrl(file), '');
  assert.equal(loadReactionsEnabled(file), true);
  await saveRelayUrl(file, 'https://relay.example.com/');
  await saveReactionsEnabled(file, false);
  await saveDelay(file, 15);
  assert.equal(loadRelayUrl(file), 'https://relay.example.com');
  assert.equal(loadReactionsEnabled(file), false);
  for (const bad of ['http://relay.example.com', 'https://u:p@relay.example.com', 'ws://127.0.0.1:1']) await assert.rejects(saveRelayUrl(file, bad), /https/);
  await assert.rejects(saveReactionsEnabled(file, 'false'));
  assert.equal(loadRelayUrl(file), 'https://relay.example.com');
  assert.equal(loadReactionsEnabled(file), false);
});

test('テストで保存した ws の URL は、通常の起動では読み込まない', async t => {
  const file = path.join(await temporaryDirectory(t), 'preferences.json');
  await saveRelayUrl(file, 'ws://127.0.0.1:8080', { allowLoopback: true });
  assert.equal(loadRelayUrl(file), '');
  assert.equal(loadRelayUrl(file, { allowLoopback: true }), 'ws://127.0.0.1:8080');
});

test('接続キーの保存に失敗したエラー文は、接続キーの名前を使いキーを含めない', async t => {
  const file = path.join(await temporaryDirectory(t), 'relay.enc');
  const store = new KeyStore(file, { isAsyncEncryptionAvailable: async () => false }, '接続キー');
  const key = 'dummy-broadcaster-key-for-unit-test-0002';
  await assert.rejects(store.save(key), error => /接続キーを保存できません/.test(error.message) && !error.message.includes(key));
});
