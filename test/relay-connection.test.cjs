const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { RelayClient } = require('../src/relay-client.cjs');
const { RelayConnection } = require('../src/relay-connection.cjs');
const { RelayKey } = require('../src/relay-key.cjs');
const { watchRelayInterruptions } = require('../src/relay-interruptions.cjs');

const OLD_KEY = 'dummy-broadcaster-key-for-unit-test-old1';
const NEW_KEY = 'dummy-broadcaster-key-for-unit-test-new1';
const OLD_URL = 'https://old.example.test';
const NEW_URL = 'https://new.example.test';
const tick = () => new Promise(resolve => setImmediate(resolve));

async function until(condition) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await tick();
  }
  throw new Error('条件が満たされません。');
}

// 暗号化は行わない代替実装。fail と hold で、保存の失敗と保存待ちを作る
function createEncryption() {
  const encryption = {
    fail: false,
    hold: null,
    isAsyncEncryptionAvailable: async () => true,
    async encryptStringAsync(text) {
      encryption.encrypting = true;
      await encryption.hold;
      if (encryption.fail) throw new Error('dummy');
      return Buffer.from(text);
    },
    decryptStringAsync: async buffer => ({ result: buffer.toString(), shouldReEncrypt: false }),
  };
  return encryption;
}

async function setup(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-relay-connection-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'relay.enc');
  const encryption = createEncryption();
  await new RelayKey(file, encryption).save(OLD_URL, OLD_URL, OLD_KEY);
  encryption.encrypting = false;

  const sockets = [];
  const timers = [];
  class FakeSocket extends EventTarget {
    constructor(url, options) {
      super();
      Object.assign(this, { url, options, readyState: 0 });
      sockets.push(this);
    }
    send() {}
    close() {}
    terminate() {}
    deliver(data) { this.readyState = 1; this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(data) })); }
    authenticate() { this.deliver({ type: 'authenticated' }); }
    drop() { this.dispatchEvent(Object.assign(new Event('close'), { code: 1006 })); }
    reject() { this.dispatchEvent(Object.assign(new Event('close'), { code: 4401 })); }
  }
  const client = new RelayClient({
    WebSocketImpl: FakeSocket,
    clock: { now: () => 0, setTimeout: (callback, ms) => { timers.push({ callback, ms }); return timers.length; }, clearTimeout: () => {} },
    onStatus: status => connection.statusChanged(status.phase),
  });
  const store = new RelayKey(file, encryption);
  const net = { online: true, isOnline() { return this.online; } };
  let poll;
  const watcher = watchRelayInterruptions({
    powerMonitor: { on() {} }, net, client,
    timers: { setInterval: callback => { poll = callback; return 1; }, clearInterval() {} },
  });
  const connection = new RelayConnection({ client, store, urlOptions: {}, beforeConnect: watcher.check });
  // 保存してある組が、次の起動で使えることを確かめる
  const assertSaved = async (url, key) => {
    const reopened = new RelayKey(file, createEncryption());
    assert.equal(reopened.savedUrl(), url);
    assert.equal(await reopened.load(url), key);
  };
  const socket = async count => { await until(() => sockets.length === count); return sockets.at(-1); };
  return { connection, client, store, encryption, sockets, socket, assertSaved, net, retry: () => timers.filter(timer => timer.ms <= 1000).at(-1).callback(), poll: () => poll() };
}

test('認証できるまで保存せず、認証できたら接続先とキーを一組で保存する', async t => {
  const s = await setup(t);
  assert.equal(s.connection.url, OLD_URL);
  const result = s.connection.connect({ url: `${NEW_URL}/`, key: NEW_KEY });
  const socket = await s.socket(1);
  await s.assertSaved(OLD_URL, OLD_KEY);
  socket.authenticate();
  assert.deepEqual(await result, { ok: true });
  await s.assertSaved(NEW_URL, NEW_KEY);
  assert.equal(s.connection.url, NEW_URL);
  assert.equal(s.connection.keyOrigin, NEW_URL);
  assert.equal(s.connection.error, '');
});

test('誤ったキーで拒否された場合は、従来の設定を残す', async t => {
  const s = await setup(t);
  const result = s.connection.connect({ url: OLD_URL, key: NEW_KEY });
  (await s.socket(1)).reject();
  const { ok, error } = await result;
  assert.equal(ok, false);
  assert.match(error, /接続キーが違います/);
  await s.assertSaved(OLD_URL, OLD_KEY);
});

test('認証後の保存に失敗した場合は、接続を続けて理由を示し、従来の設定を残す', async t => {
  const s = await setup(t);
  s.encryption.fail = true;
  const result = s.connection.connect({ url: NEW_URL, key: NEW_KEY });
  (await s.socket(1)).authenticate();
  const { ok, error } = await result;
  assert.equal(ok, false);
  assert.match(error, /保存できませんでした/);
  assert.equal(error.includes(NEW_KEY), false);
  assert.equal(s.connection.saveError, error);
  assert.equal(s.connection.error, '');
  assert.equal(s.client.status.phase, 'connected');
  assert.equal(s.connection.url, OLD_URL);
  await s.assertSaved(OLD_URL, OLD_KEY);

  s.connection.disconnect();
  assert.equal(s.connection.saveError, '');
});

test('保存できていない案内は、自動の再接続と部屋の終了の後も残り、次の保存の成功で消える', async t => {
  const s = await setup(t);
  s.encryption.fail = true;
  const result = s.connection.connect({ url: NEW_URL, key: NEW_KEY });
  const first = await s.socket(1);
  first.authenticate();
  const { error } = await result;

  first.drop();
  assert.equal(s.client.status.phase, 'reconnecting');
  assert.equal(s.connection.saveError, error);
  s.retry();
  (await s.socket(2)).authenticate();
  assert.equal(s.client.status.phase, 'connected');
  assert.equal(s.connection.saveError, error);
  // 通信の状態の文は、保存の案内と別に持つ
  s.sockets[1].deliver({ type: 'roomClosed' });
  assert.match(s.client.status.message, /受付が終了しました/);
  assert.equal(s.connection.saveError, error);

  s.encryption.fail = false;
  const again = s.connection.connect({ url: NEW_URL, key: NEW_KEY });
  (await s.socket(3)).authenticate();
  assert.equal((await again).ok, true);
  assert.equal(s.connection.saveError, '');
});

test('保存を待つ間の切断は、従来の設定を残す', async t => {
  const s = await setup(t);
  let release;
  s.encryption.hold = new Promise(resolve => { release = resolve; });
  const result = s.connection.connect({ url: NEW_URL, key: NEW_KEY });
  (await s.socket(1)).authenticate();
  await until(() => s.encryption.encrypting);
  s.connection.disconnect();
  release();
  assert.equal((await result).ok, false);
  await s.assertSaved(OLD_URL, OLD_KEY);
  assert.equal(s.connection.url, OLD_URL);
  assert.equal(s.connection.error, '');
});

// 切断してから次の接続を始め、前の操作の待ちが後から終わる順序
function gate() {
  let release;
  const promise = new Promise((resolve, reject) => { release = { resolve, reject }; });
  return { promise, ...release };
}

test('前の操作のキーの読み出しが後から終わっても、次の接続と保存を変えない', async t => {
  for (const outcome of ['読み出し成功', '保存先の違い', '読み出し失敗']) {
    const s = await setup(t);
    const held = gate();
    const decrypt = s.encryption.decryptStringAsync;
    let reading = false;
    s.encryption.decryptStringAsync = async buffer => { reading = true; await held.promise; return decrypt(buffer); };
    // 空のキーは保存したキーを読み出す。違う接続先を指定すると、読み出しの後で失敗する
    const old = s.connection.connect({ url: outcome === '保存先の違い' ? 'https://other.example.test' : OLD_URL, key: '' });
    await until(() => reading);
    s.connection.disconnect();

    const next = s.connection.connect({ url: NEW_URL, key: NEW_KEY });
    (await s.socket(1)).authenticate();
    // 次の保存は、前の読み出しの後に行う
    if (outcome === '読み出し失敗') held.reject(new Error('dummy'));
    else held.resolve();
    assert.equal((await old).ok, false, outcome);
    assert.deepEqual(await next, { ok: true }, outcome);
    assert.equal(s.sockets.length, 1, outcome);
    assert.equal(s.client.status.phase, 'connected', outcome);
    assert.equal(s.connection.url, NEW_URL, outcome);
    assert.equal(s.connection.keyOrigin, NEW_URL, outcome);
    assert.equal(s.connection.error, '', outcome);
    assert.equal(s.connection.saveError, '', outcome);
    await s.assertSaved(NEW_URL, NEW_KEY);
  }
});

test('前の操作の保存が後から終わっても、次の接続の組と保存の案内を変えない', async t => {
  const NEXT_URL = 'https://next.example.test';
  const NEXT_KEY = 'dummy-broadcaster-key-for-unit-test-next';
  for (const [oldFails, nextFails] of [[false, false], [true, false], [false, true], [true, true]]) {
    const name = `前の保存${oldFails ? '失敗' : '成功'}・次の保存${nextFails ? '失敗' : '成功'}`;
    const s = await setup(t);
    const held = gate();
    let calls = 0;
    s.encryption.encryptStringAsync = async text => {
      const first = ++calls === 1;
      if (first) await held.promise;
      if (first ? oldFails : nextFails) throw new Error('dummy');
      return Buffer.from(text);
    };
    const old = s.connection.connect({ url: NEW_URL, key: NEW_KEY });
    (await s.socket(1)).authenticate();
    await until(() => calls === 1);
    s.connection.disconnect();

    const next = s.connection.connect({ url: NEXT_URL, key: NEXT_KEY });
    (await s.socket(2)).authenticate();
    held.resolve();
    assert.equal((await old).ok, false, name);
    assert.equal((await next).ok, !nextFails, name);
    assert.equal(s.client.status.phase, 'connected', name);
    assert.equal(s.connection.error, '', name);
    assert.equal(s.connection.saveError !== '', nextFails, name);
    assert.equal(s.connection.url, nextFails ? OLD_URL : NEXT_URL, name);
    assert.equal(s.connection.keyOrigin, nextFails ? OLD_URL : NEXT_URL, name);
    await s.assertSaved(nextFails ? OLD_URL : NEXT_URL, nextFails ? OLD_KEY : NEXT_KEY);
  }
});

test('接続の開始前や認証の前に切断した場合は、接続も保存もしない', async t => {
  const s = await setup(t);
  const early = s.connection.connect({ url: OLD_URL, key: '' });
  s.connection.disconnect();
  assert.equal((await early).ok, false);
  assert.equal(s.sockets.length, 0);

  const pending = s.connection.connect({ url: NEW_URL, key: NEW_KEY });
  await s.socket(1);
  s.connection.disconnect();
  assert.equal((await pending).ok, false);
  await s.assertSaved(OLD_URL, OLD_KEY);
});

test('入力の誤りと保存先の違いは、接続せずに理由を示す', async t => {
  const s = await setup(t);
  for (const [options, message] of [
    [{ url: `${NEW_URL}/sub/../`, key: NEW_KEY }, /https:\/\//],
    [{ url: NEW_URL, key: 'short' }, /32〜512文字/],
    [{ url: NEW_URL, key: '' }, /接続キーを入力/],
  ]) {
    const { ok, error } = await s.connection.connect(options);
    assert.equal(ok, false);
    assert.match(error, message);
    assert.equal(s.connection.error, error);
  }
  assert.equal(s.sockets.length, 0);
  await s.assertSaved(OLD_URL, OLD_KEY);
});

test('保存したキーで接続先の書き方だけを変えた場合も、認証後に保存する', async t => {
  const s = await setup(t);
  const result = s.connection.connect({ url: 'wss://old.example.test', key: '' });
  const socket = await s.socket(1);
  assert.equal(socket.options.headers.Authorization, `Bearer ${OLD_KEY}`);
  socket.authenticate();
  assert.equal((await result).ok, true);
  assert.equal(s.connection.url, 'wss://old.example.test');
});

test('回線の変化を検知する前に始めた手動の接続は、後の検知で捨てない', async t => {
  const orders = {
    'オフライン化 → 接続 → 監視 → オンライン': ['offline', 'connect', 'poll', 'online', 'poll'],
    'オフライン化 → 監視 → 接続 → オンライン': ['offline', 'poll', 'connect', 'online', 'poll'],
    'オフライン化 → 監視 → オンライン → 接続 → 監視': ['offline', 'poll', 'online', 'connect', 'poll'],
  };
  for (const [name, order] of Object.entries(orders)) {
    const s = await setup(t);
    // 中断の前に使っていた接続
    const previous = s.connection.connect({ url: OLD_URL, key: '' });
    (await s.socket(1)).authenticate();
    await previous;
    s.connection.disconnect();

    let result;
    for (const event of order) {
      if (event === 'offline') s.net.online = false;
      else if (event === 'online') s.net.online = true;
      else if (event === 'poll') s.poll();
      else {
        result = s.connection.connect({ url: OLD_URL, key: '' });
        await s.socket(2);
      }
    }
    assert.equal(s.sockets.length, 2, name);
    s.sockets[1].authenticate();
    assert.equal((await result).ok, true, name);
  }
});

test('置き換えた後の切断は、成功にせず、保存先の表示はファイルに合わせる', async t => {
  const s = await setup(t);
  const save = s.store.save.bind(s.store);
  s.store.save = async (...args) => {
    const saved = await save(...args);
    s.connection.disconnect();
    return saved;
  };
  const result = s.connection.connect({ url: NEW_URL, key: NEW_KEY });
  (await s.socket(1)).authenticate();
  assert.equal((await result).ok, false);
  await s.assertSaved(NEW_URL, NEW_KEY);
  assert.equal(s.connection.url, NEW_URL);
});
