const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { RelayKey } = require('../src/relay-key.cjs');
const { parseRelayUrl } = require('../src/relay-url.cjs');
const { saveRelayUrl, loadRelayUrl } = require('../src/preferences.cjs');

const KEY = 'dummy-broadcaster-key-for-unit-test-0003';
const origin = url => parseRelayUrl(url).origin;

// 暗号化は行わない代替実装（保存先の判定だけを確かめる）
const encryption = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async text => Buffer.from(text),
  decryptStringAsync: async buffer => ({ result: buffer.toString(), shouldReEncrypt: false }),
};

async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-relay-key-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('接続キーは保存した中継サーバーにだけ返す（https と wss は同じ、ホストとポートは区別）', async t => {
  const file = path.join(await temporaryDirectory(t), 'relay.enc');
  await new RelayKey(file, encryption).save(origin('https://relay.example.com'), KEY);
  const reopened = new RelayKey(file, encryption);
  for (const same of ['https://relay.example.com', 'wss://relay.example.com/', 'https://RELAY.example.com:443']) {
    assert.equal(await reopened.load(origin(same)), KEY);
  }
  for (const other of ['https://relay.example.org', 'https://relay.example.com:8443', 'https://sub.relay.example.com']) {
    await assert.rejects(reopened.load(origin(other)), error => /接続キーを入力/.test(error.message) && !error.message.includes(KEY));
  }
});

test('URL とキーの保存が片方だけ成功しても、別の中継サーバーへ返さない', async t => {
  const directory = await temporaryDirectory(t);
  const file = path.join(directory, 'relay.enc');
  const preferences = path.join(directory, 'preferences.json');
  const store = new RelayKey(file, encryption);
  await store.save(origin('https://first.example.com'), KEY);
  await saveRelayUrl(preferences, 'https://first.example.com');

  // URL の保存だけが成功した状態
  await saveRelayUrl(preferences, 'https://second.example.com');
  await assert.rejects(store.load(origin(loadRelayUrl(preferences))), /接続キーを入力/);

  // キーの保存が失敗した状態では、前の保存内容が前の中継サーバーにだけ使える
  const failing = new RelayKey(file, { ...encryption, isAsyncEncryptionAvailable: async () => false });
  await assert.rejects(failing.save(origin('https://second.example.com'), KEY), /接続キーを保存できません/);
  await assert.rejects(store.load(origin('https://second.example.com')), /接続キーを入力/);
  assert.equal(await store.load(origin('https://first.example.com')), KEY);
});

test('保存先を持たない内容は、どの中継サーバーにも返さない', async t => {
  const file = path.join(await temporaryDirectory(t), 'relay.enc');
  for (const content of [KEY, '{}', 'null', JSON.stringify({ key: KEY })]) {
    await fs.writeFile(file, content);
    await assert.rejects(new RelayKey(file, encryption).load(origin('https://relay.example.com')), error => !error.message.includes(KEY));
  }
});
