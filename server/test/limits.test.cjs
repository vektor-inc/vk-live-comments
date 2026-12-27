const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');
const { WebSocket } = require('ws');
const { KEY, ORIGIN, createFakeClock, rejectedStatus, startServer, until } = require('./helpers.cjs');
const { createAuthThrottle } = require('../src/auth-throttle.cjs');
const { loadConfig } = require('../src/config.cjs');
const { DEFAULT_LIMITS } = require('../src/limits.cjs');
const { MAX_BUFFERED_BYTES, send } = require('../src/send.cjs');

const from = (address) => ({ headers: { 'Fly-Client-IP': address } });
const viewerOptions = (address) => ({ origin: ORIGIN, ...from(address) });

// 認証に1回失敗して、切断コードを返す
async function fail(context, address) {
  const client = await context.connect('/ws/broadcaster', from(address));
  client.send({ type: 'auth', key: 'wrong' });
  return (await client.closed).code;
}

async function login(context, address) {
  const client = await context.connect('/ws/broadcaster', from(address));
  client.send({ type: 'auth', key: KEY });
  assert.deepEqual(await client.next(), { type: 'authenticated' });
  return client;
}

test('視聴者の接続が全体の上限に達したら断り、配信者は受け付ける', async (t) => {
  const context = await startServer(t, {}, { maxViewers: 2 });
  const { roomId } = await context.createRoom();
  await context.viewer(roomId);
  const second = await context.viewer(roomId);
  assert.equal(await rejectedStatus(`ws://${context.base}/ws/rooms/${roomId}`, { origin: ORIGIN }), 503);
  await context.broadcaster();

  // 空きができれば受け付ける
  await context.disconnect(second);
  await context.viewer(roomId);
});

test('接続元ごとの視聴者の上限は、接続元を区別できる設定だけでかける', async (t) => {
  for (const trustFlyClientIp of [true, false]) {
    const context = await startServer(t, { trustFlyClientIp }, { maxViewersPerSource: 1 });
    const { roomId } = await context.createRoom();
    await context.viewer(roomId, { 'Fly-Client-IP': '192.0.2.1' });
    await context.viewer(roomId, { 'Fly-Client-IP': '192.0.2.2' });
    if (trustFlyClientIp) {
      assert.equal(await rejectedStatus(`ws://${context.base}/ws/rooms/${roomId}`, viewerOptions('192.0.2.1')), 503);
    } else {
      await context.viewer(roomId, { 'Fly-Client-IP': '192.0.2.1' });
    }
  }
});

test('既定の上限では、同じ接続元から150人がつなげる', async (t) => {
  const context = await startServer(t, { trustFlyClientIp: true });
  const { roomId } = await context.createRoom();
  await Promise.all(Array.from({ length: 150 }, () => context.viewer(roomId, { 'Fly-Client-IP': '192.0.2.1' })));
  assert.equal(context.server.stats().connections, 151);
});

test('認証待ちは接続元ごとに上限があり、認証済みは数えない', async (t) => {
  const context = await startServer(t, { trustFlyClientIp: true }, { maxPendingAuthPerSource: 2 });
  await login(context, '192.0.2.1');
  await context.connect('/ws/broadcaster', from('192.0.2.1'));
  await context.connect('/ws/broadcaster', from('192.0.2.1'));
  assert.equal(await rejectedStatus(`ws://${context.base}/ws/broadcaster`, from('192.0.2.1')), 503);
  await login(context, '192.0.2.2');
});

test('認証待ちが全体の上限なら、最も古い接続を打ち切って受け付ける', async (t) => {
  const context = await startServer(t, {}, { maxPendingAuth: 2 });
  const oldest = await context.connect('/ws/broadcaster');
  const newer = await context.connect('/ws/broadcaster');
  await context.broadcaster();
  await oldest.closed;
  await newer.sync();
  assert.equal(newer.socket.readyState, WebSocket.OPEN);
});

test('認証失敗が多い接続元は期間内だけ断り、ほかの接続元の配信者は受け付ける', async (t) => {
  const context = await startServer(t, { trustFlyClientIp: true }, { authFailures: 3 });
  // 失敗が上限に達する前に開いた接続
  const waiting = await context.connect('/ws/broadcaster', from('192.0.2.1'));
  for (let i = 0; i < 3; i += 1) {
    assert.equal(await fail(context, '192.0.2.1'), 4401);
  }
  assert.equal(await rejectedStatus(`ws://${context.base}/ws/broadcaster`, from('192.0.2.1')), 503);
  waiting.send({ type: 'auth', key: KEY });
  assert.equal((await waiting.closed).code, 4429);
  await login(context, '192.0.2.2');

  context.clock.advance(59999);
  assert.equal(await rejectedStatus(`ws://${context.base}/ws/broadcaster`, from('192.0.2.1')), 503);
  context.clock.advance(1);
  await login(context, '192.0.2.1');
});

test('認証前のバイナリと壊れた JSON も、失敗として数える', async (t) => {
  const context = await startServer(t, { trustFlyClientIp: true }, { authFailures: 1 });
  for (const [address, data] of [['192.0.2.1', Buffer.from('x')], ['192.0.2.2', 'not json']]) {
    const client = await context.connect('/ws/broadcaster', from(address));
    client.socket.send(data);
    assert.equal((await client.closed).code, 4400);
    assert.equal(await rejectedStatus(`ws://${context.base}/ws/broadcaster`, from(address)), 503);
  }
});

test('接続元を区別できない設定では、他人の認証失敗で配信者を断らない', async (t) => {
  const context = await startServer(t, {}, { authFailures: 3 });
  for (let i = 0; i < 6; i += 1) {
    assert.equal(await fail(context, '192.0.2.1'), 4401);
  }
  await context.broadcaster();
});

test('認証失敗のログはまとめ、覚える接続元の数に上限がある', () => {
  const clock = createFakeClock();
  const logs = [];
  const throttle = createAuthThrottle({
    clock,
    logger: { info: (line) => logs.push(line) },
    limits: { ...DEFAULT_LIMITS, authFailures: 1, maxAuthFailureSources: 2 },
  });
  for (const source of ['a', 'b', 'c', null]) {
    throttle.fail(source);
  }
  assert.equal(logs.length, 1);
  assert.equal(throttle.size(), 2);
  assert.deepEqual(['a', 'b', 'c'].map((source) => throttle.isBlocked(source)), [false, true, true]);

  clock.advance(60000);
  assert.match(logs[1], /ほかに 3 件/);
  clock.advance(120000);
  assert.equal(logs.length, 2);
  assert.equal(throttle.size(), 0);
  assert.equal(clock.pending(), 0);
});

test('受信通数が上限を超えた視聴者は、解析を続けずに切断する', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  // 配信者が受け取れない状態でも数える
  client.send({ type: 'setReactionsEnabled', enabled: false });
  await client.next();
  const message = JSON.stringify({ type: 'reaction', counts: { heart: 1 } });
  for (const frame of [(socket) => socket.send(message), (socket) => socket.ping()]) {
    const viewer = await context.viewer(roomId);
    for (let i = 0; i < 40; i += 1) {
      frame(viewer.socket);
    }
    await until(() => viewer.socket.bufferedAmount === 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(viewer.socket.readyState, WebSocket.OPEN);
    frame(viewer.socket);
    await until(() => viewer.socket.readyState !== WebSocket.OPEN);
    context.clock.advance(1000);
    assert.equal((await viewer.closed).code, 4429);
  }
});

test('0.5秒ごとに送り続ける視聴者は、受信通数の上限に当たらない', async (t) => {
  const context = await startServer(t);
  const { roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  for (let i = 0; i < 240; i += 1) {
    viewer.send({ type: 'reaction', counts: { heart: 1 } });
    await viewer.sync();
    context.clock.advance(500);
  }
  assert.equal(viewer.socket.readyState, WebSocket.OPEN);
});

test('送信待ちが上限を超えた接続は、送らずに切断する', () => {
  const calls = [];
  const socket = (bufferedAmount) => ({
    readyState: WebSocket.OPEN,
    bufferedAmount,
    send: () => calls.push('send'),
    terminate: () => calls.push('terminate'),
  });
  assert.equal(send(socket(MAX_BUFFERED_BYTES), {}), true);
  assert.equal(send(socket(MAX_BUFFERED_BYTES + 1), {}), false);
  assert.deepEqual(calls, ['send', 'terminate']);
});

test('TCP の接続数にも上限がある', async (t) => {
  const context = await startServer(t, {}, { maxTcpConnections: 1 });
  await context.broadcaster();
  const [host, port] = context.base.split(':');
  const extra = net.connect(Number(port), host);
  extra.on('error', () => {});
  t.after(() => extra.destroy());
  await new Promise((resolve) => extra.on('close', resolve));
});

test('認証メッセージが受信の上限に収まるキーだけで起動し、その長さで認証できる', async (t) => {
  const room = 1024 - Buffer.byteLength(JSON.stringify({ type: 'auth', key: '' }));
  // ASCII、UTF-8 で3バイトの文字、JSON でエスケープが要る文字
  for (const [char, bytes] of [['a', 1], ['あ', 3], ['"', 2], ['\\', 2], ['\u0001', 6]]) {
    const count = Math.floor(room / bytes);
    const key = `${'a'.repeat(room - count * bytes)}${char.repeat(count)}`;
    assert.equal(loadConfig({ BROADCASTER_KEY: key }).broadcasterKey, key);
    assert.throws(() => loadConfig({ BROADCASTER_KEY: `${key}a` }), (error) => !error.message.includes(key));

    const context = await startServer(t, { broadcasterKey: key });
    await context.broadcaster();
  }
});

test('32文字未満のキーでは起動しない', () => {
  assert.throws(() => loadConfig({ BROADCASTER_KEY: 'a'.repeat(31) }), /32 文字以上/);
  assert.equal(loadConfig({ BROADCASTER_KEY: 'a'.repeat(32) }).broadcasterKey.length, 32);
});
