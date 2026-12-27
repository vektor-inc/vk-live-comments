const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { RelayKey } = require('../src/relay-key.cjs');
const { parseRelayUrl } = require('../src/relay-url.cjs');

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
  await new RelayKey(file, encryption).save('https://relay.example.com', origin('https://relay.example.com'), KEY);
  const reopened = new RelayKey(file, encryption);
  for (const same of ['https://relay.example.com', 'wss://relay.example.com/', 'https://RELAY.example.com:443']) {
    assert.equal(await reopened.load(origin(same)), KEY);
  }
  for (const other of ['https://relay.example.org', 'https://relay.example.com:8443', 'https://sub.relay.example.com']) {
    await assert.rejects(reopened.load(origin(other)), error => /接続キーを入力/.test(error.message) && !error.message.includes(KEY));
  }
});

test('接続先とキーは一組で書き換え、保存の失敗と取り消しでは前の内容を残す', async t => {
  const file = path.join(await temporaryDirectory(t), 'relay.enc');
  const first = 'https://first.example.com';
  const second = 'https://second.example.com';
  const store = new RelayKey(file, encryption);
  assert.equal(store.savedUrl(), '');
  assert.equal(await store.save(first, origin(first), KEY), true);

  const failing = new RelayKey(file, { ...encryption, isAsyncEncryptionAvailable: async () => false });
  await assert.rejects(failing.save(second, origin(second), KEY), /接続キーを保存できません/);
  assert.equal(await store.save(second, origin(second), KEY, () => false), false);
  assert.equal(store.savedUrl(), first);
  assert.equal(await store.load(origin(first)), KEY);
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['relay.enc']);

  // ファイルの URL を書き換えても、別の中継サーバーへは返さない
  const content = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...content, url: second }));
  await assert.rejects(store.load(origin(second)), /接続キーを入力/);
});

test('暗号化し直す場合も、接続先の URL を残す', async t => {
  const file = path.join(await temporaryDirectory(t), 'relay.enc');
  const url = 'https://relay.example.com';
  const store = new RelayKey(file, { ...encryption, decryptStringAsync: async buffer => ({ result: buffer.toString(), shouldReEncrypt: true }) });
  await store.save(url, origin(url), KEY);
  assert.equal(await store.load(origin(url)), KEY);
  assert.equal(store.savedUrl(), url);
});

test('保存先を持たない内容は、どの中継サーバーにも返さない', async t => {
  const file = path.join(await temporaryDirectory(t), 'relay.enc');
  const wrap = content => JSON.stringify({ url: 'https://relay.example.com', secret: Buffer.from(content).toString('base64') });
  for (const content of [KEY, wrap(KEY), wrap('{}'), wrap('null'), wrap(JSON.stringify({ key: KEY }))]) {
    await fs.writeFile(file, content);
    await assert.rejects(new RelayKey(file, encryption).load(origin('https://relay.example.com')), error => !error.message.includes(KEY));
  }
});
