const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');
const { WebSocket } = require('ws');
const { KEY, ORIGIN, createFakeClock, rawClient, rejectedStatus, startServer, until } = require('./helpers.cjs');
const { loadConfig } = require('../src/config.cjs');
const { createFailureLog } = require('../src/failure-log.cjs');
const { DEFAULT_LIMITS } = require('../src/limits.cjs');
const { FRAME_HEADER_BYTES, MAX_BUFFERED_BYTES, send, sendPing, sendPong } = require('../src/send.cjs');

const from = (address) => ({ headers: { 'Fly-Client-IP': address } });
const viewerOptions = (address) => ({ origin: ORIGIN, ...from(address) });
const AUTH = JSON.stringify({ type: 'auth', key: KEY });

// 認証に1回失敗して、切断コードを返す
async function fail(context, address) {
  const client = await context.connect('/ws/broadcaster', from(address));
  client.send({ type: 'auth', key: 'wrong' });
  return (await client.closed).code;
}

async function authenticate(client) {
  client.send({ type: 'auth', key: KEY });
  const reply = await client.next();
  assert.equal(reply.type, 'authenticated');
  return reply;
}

async function login(context, address) {
  const client = await context.connect('/ws/broadcaster', from(address));
  await authenticate(client);
  return client;
}

// 打ち切られていないことを確かめる
async function assertOpen(client) {
  await client.sync();
  assert.equal(client.socket.readyState, WebSocket.OPEN);
}

test('視聴者の接続が全体の上限に達したら断り、配信者は受け付ける', async (t) => {
  const context = await startServer(t, {}, { maxViewers: 2 });
  const { roomId } = await context.createRoom();
  await context.viewer(roomId);
  const second = await context.viewer(roomId);
  assert.equal(await rejectedStatus(`ws://${context.base}/ws/rooms/${roomId}`, { origin: ORIGIN }), 503);
  await context.broadcaster();

  // 枠が埋まっていても、無いルームへの接続は「ルームが無い」と伝える
  const missing = await context.connect('/ws/rooms/missing', { origin: ORIGIN });
  assert.equal((await missing.closed).code, 4404);

  // 空きができれば受け付ける
  await context.disconnect(second);
  assert.equal(context.server.stats().viewers, 1);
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
  assert.equal(context.server.stats().viewers, 150);
});

test('ルームが無くて切断中の視聴者は、視聴者の枠に数えない', async (t) => {
  const context = await startServer(t, {}, { maxViewers: 1 });
  const { roomId } = await context.createRoom();
  await rawClient(t, context.base, '/ws/rooms/missing');
  assert.equal(context.server.stats().viewers, 0);
  await context.viewer(roomId);
});

test('ルームの終了や視聴者からの切断で切断中になった接続は、視聴者の枠を空ける', async (t) => {
  const context = await startServer(t, {}, { maxViewers: 1 });
  const { client, roomId } = await context.createRoom();
  const stale = await rawClient(t, context.base, `/ws/rooms/${roomId}`);
  assert.equal(context.server.stats().viewers, 1);

  // ルームの終了
  client.send({ type: 'endRoom' });
  await client.next();
  client.send({ type: 'createRoom' });
  const next = (await client.next()).roomId;
  await until(() => stale.received.includes('ended'));
  const leaving = await rawClient(t, context.base, `/ws/rooms/${next}`);
  assert.match(leaving.received, /^HTTP\/1\.1 101/);

  // 視聴者からの切断（TCP は閉じない）
  const before = leaving.received.length;
  leaving.frame(8, [0x03, 0xe8]);
  await until(() => leaving.received.length > before && leaving.received.includes('\x88\x02'));
  await context.viewer(next);
});

test('認証待ちの枠は、認証できた接続と失敗した接続がすぐに空ける', async (t) => {
  const context = await startServer(t, { trustFlyClientIp: true }, { maxPendingAuthPerSource: 1 });
  const source = ['Fly-Client-IP: 192.0.2.1'];
  await login(context, '192.0.2.1');
  assert.equal(context.server.stats().pendingAuth, 0);

  // 失敗した接続が切断の手順に応えなくても、枠は空く
  const failed = await rawClient(t, context.base, '/ws/broadcaster', source);
  assert.equal(context.server.stats().pendingAuth, 1);
  failed.frame(1, JSON.stringify({ type: 'auth', key: 'wrong' }));
  await until(() => context.server.stats().pendingAuth === 0);
  await login(context, '192.0.2.1');

  // 自分から切断を始めて TCP を閉じない接続も、数えない
  const leaving = await rawClient(t, context.base, '/ws/broadcaster', source);
  leaving.frame(8, [0x03, 0xe8]);
  await until(() => leaving.received.includes('\x88\x02'));
  await login(context, '192.0.2.1');
});

test('認証待ちが全体の上限なら、猶予内は新しい接続を断り、過ぎたら最も古い接続と入れ替える', async (t) => {
  const context = await startServer(t, {}, { maxPendingAuth: 2 });
  const oldest = await context.connect('/ws/broadcaster');
  const newer = await context.connect('/ws/broadcaster');
  context.clock.advance(DEFAULT_LIMITS.pendingAuthGraceMs - 1);
  assert.equal(await rejectedStatus(`ws://${context.base}/ws/broadcaster`), 503);
  await assertOpen(oldest);

  context.clock.advance(1);
  await context.broadcaster();
  await oldest.closed;
  await assertOpen(newer);
});

test('成立しない接続要求では、待っている認証待ちを打ち切らない', async (t) => {
  const context = await startServer(t, {}, { maxPendingAuth: 1 });
  const waiting = await context.connect('/ws/broadcaster');
  context.clock.advance(DEFAULT_LIMITS.pendingAuthGraceMs);
  const invalid = await rawClient(t, context.base, '/ws/broadcaster', [], '7');
  assert.match(invalid.received, /^HTTP\/1\.1 400/);
  assert.equal(context.server.stats().pendingAuth, 1);
  await authenticate(waiting);
});

test('接続元の認証待ちが埋まったら、猶予後にその接続元の最も古い接続と入れ替える', async (t) => {
  const context = await startServer(t, { trustFlyClientIp: true }, { maxPendingAuthPerSource: 2 });
  const other = await context.connect('/ws/broadcaster', from('192.0.2.2'));
  const oldest = await context.connect('/ws/broadcaster', from('192.0.2.1'));
  const newer = await context.connect('/ws/broadcaster', from('192.0.2.1'));
  assert.equal(await rejectedStatus(`ws://${context.base}/ws/broadcaster`, from('192.0.2.1')), 503);
  await login(context, '192.0.2.3');

  context.clock.advance(DEFAULT_LIMITS.pendingAuthGraceMs);
  await login(context, '192.0.2.1');
  await oldest.closed;
  await assertOpen(newer);
  await assertOpen(other);
});

test('接続元を区別できない設定では、接続元ごとの認証待ちの上限をかけない', async (t) => {
  const context = await startServer(t, {}, { maxPendingAuthPerSource: 1 });
  await context.connect('/ws/broadcaster', from('192.0.2.1'));
  await context.connect('/ws/broadcaster', from('192.0.2.1'));
  assert.equal(context.server.stats().pendingAuth, 2);
});

test('同じ接続元で認証の失敗が続いても、正しいキーの配信者は認証できる', async (t) => {
  for (const trustFlyClientIp of [true, false]) {
    const context = await startServer(t, { trustFlyClientIp });
    const waiting = await context.connect('/ws/broadcaster', from('192.0.2.1'));
    for (let i = 0; i < 20; i += 1) {
      assert.equal(await fail(context, '192.0.2.1'), 4401);
    }
    await authenticate(waiting);
    await login(context, '192.0.2.1');
  }
});

test('認証できた応答には、その接続の接続元とヘッダーの設定が入り、視聴者も同じ決め方をする', async (t) => {
  for (const [trustFlyClientIp, expected] of [
    [true, { type: 'authenticated', clientAddress: '2001:db8:1:2::/64', clientAddressFromHeader: true, trustFlyClientIp: true }],
    [false, { type: 'authenticated', clientAddress: '127.0.0.1', clientAddressFromHeader: false, trustFlyClientIp: false }],
  ]) {
    const context = await startServer(t, { trustFlyClientIp });
    const client = await context.connect('/ws/broadcaster', from('2001:db8:1:2::1'));
    assert.deepEqual(await authenticate(client), expected);
  }

  // 視聴者の接続元ごとの上限も、同じ名前でまとまる
  const context = await startServer(t, { trustFlyClientIp: true }, { maxViewersPerSource: 1 });
  const { roomId } = await context.createRoom();
  await context.viewer(roomId, { 'Fly-Client-IP': '2001:db8:1:2::1' });
  assert.equal(await rejectedStatus(`ws://${context.base}/ws/rooms/${roomId}`, viewerOptions('2001:db8:1:2:ffff::9')), 503);
  await context.viewer(roomId, { 'Fly-Client-IP': '2001:db8:1:3::1' });
});

test('認証失敗のログは、最初の1件のあと期間ごとの件数にまとめる', () => {
  const clock = createFakeClock();
  const logs = [];
  const log = createFailureLog({ clock, logger: { info: (line) => logs.push(line) }, windowMs: 60000 });
  for (let i = 0; i < 4; i += 1) {
    log.record();
  }
  assert.equal(logs.length, 1);
  clock.advance(60000);
  assert.match(logs[1], /ほかに 3 件/);
  clock.advance(120000);
  assert.equal(logs.length, 2);
  assert.equal(clock.pending(), 0);
});

test('分割された1通は8個まで受け取り、超えたら切断する', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const message = JSON.stringify({ type: 'reaction', counts: { heart: 1 } });
  const sendParts = (viewer, parts) => {
    for (let i = 0; i < parts; i += 1) {
      viewer.socket.send(i < message.length && i < parts - 1 ? message[i] : message.slice(i), { fin: i === parts - 1 });
    }
  };
  const allowed = await context.viewer(roomId);
  sendParts(allowed, 8);
  await assertOpen(allowed);
  context.clock.advance(250);
  assert.deepEqual(await client.next(), { type: 'reactions', counts: { heart: 1 } });

  const exceeded = await context.viewer(roomId);
  sendParts(exceeded, 9);
  assert.equal((await exceeded.closed).code, 1008);

  // 最後まで送らなくても、超えた時点で切断する
  const unfinished = await context.connect('/ws/broadcaster');
  for (let i = 0; i < 9; i += 1) {
    unfinished.socket.send('x', { fin: false });
  }
  assert.equal((await unfinished.closed).code, 1008);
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

test('今回の分を足すと送信待ちが上限を超える接続は、送らずに切断する', () => {
  const calls = [];
  const socket = (bufferedAmount) => ({
    readyState: WebSocket.OPEN,
    bufferedAmount,
    send: () => calls.push('send'),
    pong: () => calls.push('pong'),
    ping: () => calls.push('ping'),
    terminate: () => calls.push('terminate'),
  });
  const message = { text: 'あ' };
  for (const [name, bytes, transmit] of [
    ['send', Buffer.byteLength(JSON.stringify(message)), (target) => send(target, message)],
    ['pong', 125, (target) => sendPong(target, Buffer.alloc(125))],
    ['ping', 0, (target) => sendPing(target)],
  ]) {
    calls.length = 0;
    const limit = MAX_BUFFERED_BYTES - bytes - FRAME_HEADER_BYTES;
    assert.equal(transmit(socket(limit)), true, name);
    assert.equal(transmit(socket(limit + 1)), false, name);
    assert.deepEqual(calls, [name, 'terminate']);
  }
});

test('ping には、同じ内容の pong を1回だけ返す', async (t) => {
  const context = await startServer(t);
  const client = await context.broadcaster();
  const pongs = [];
  client.socket.on('pong', (data) => pongs.push(data.toString()));
  client.socket.ping('marker');
  await until(() => pongs.length > 0);
  client.send({ type: 'createRoom' });
  await client.next();
  assert.deepEqual(pongs, ['marker']);
});

test('切断の手順に応えない接続は、時間を過ぎたら打ち切る', async (t) => {
  const context = await startServer(t, {}, { closeTimeoutMs: 200 });
  const raw = await rawClient(t, context.base, '/ws/rooms/missing');
  const startedAt = performance.now();
  await until(() => raw.ended);
  assert.ok(performance.now() - startedAt < 2000);
});

test('HTTP の要求を送り終えない接続は、期限と検査の間隔のうちに切断する', async (t) => {
  const context = await startServer(t, {}, { requestTimeoutMs: 300 });
  const [host, port] = context.base.split(':');
  await Promise.all(['', 'GET /healthz HTTP/1.1\r\nHost: x\r\n'].map(async (partial) => {
    const socket = net.connect(Number(port), host);
    t.after(() => socket.destroy());
    socket.on('error', () => {});
    socket.resume();
    const startedAt = performance.now();
    socket.write(partial);
    await new Promise((resolve) => socket.on('close', resolve));
    assert.ok(performance.now() - startedAt < 3000, JSON.stringify(partial));
  }));
  assert.equal(DEFAULT_LIMITS.requestTimeoutMs, 10000);
});

test('HTTP の応答を返した接続は閉じる', async (t) => {
  const context = await startServer(t);
  const response = await fetch(`http://${context.base}/healthz`);
  assert.equal(response.headers.get('connection'), 'close');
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
