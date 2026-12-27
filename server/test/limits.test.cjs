const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');
const { WebSocket } = require('ws');
const { ORIGIN, bearer, createFakeClock, rawClient, rejectedStatus, startServer, until } = require('./helpers.cjs');
const { createFailureLog } = require('../src/failure-log.cjs');
const { DEFAULT_LIMITS } = require('../src/limits.cjs');
const { FRAME_HEADER_BYTES, MAX_BUFFERED_BYTES, send, sendPing, sendPong } = require('../src/send.cjs');

const viewerOptions = (address) => ({ origin: ORIGIN, headers: { 'Fly-Client-IP': address } });
// 切断の手順に応えないまま残る接続を作る（ルームの無い視聴者）
const stuck = (t, context) => rawClient(t, context.base, '/ws/rooms/missing');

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

test('応答しない相手が切断を待っていても、有効なルームへ接続できる', async (t) => {
  const context = await startServer(t, {}, { maxViewers: 1 });
  const { roomId } = await context.createRoom();
  await stuck(t, context);
  assert.equal(context.server.stats().viewers, 0);
  assert.equal(context.server.stats().closing, 1);
  await context.viewer(roomId);
});

test('ルームの終了や視聴者からの切断で切断待ちになった接続は、視聴者の枠を空ける', async (t) => {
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
  leaving.frame(8, [0x03, 0xe8]);
  await until(() => leaving.received.includes('\x88\x02'));
  await context.viewer(next);
});

test('視聴者と切断待ちの枠が埋まっていても、正しいキーの配信者は接続できる', async (t) => {
  const context = await startServer(t, { trustFlyClientIp: true }, { maxViewers: 1, maxViewersPerSource: 1, maxClosing: 2 });
  const { roomId } = await context.createRoom();
  await context.viewer(roomId, { 'Fly-Client-IP': '192.0.2.1' });
  await stuck(t, context);
  await stuck(t, context);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(await rejectedStatus(`ws://${context.base}/ws/broadcaster`, { headers: bearer('wrong') }), 401);
  }
  for (let i = 0; i < 10; i += 1) {
    await context.broadcaster({ 'Fly-Client-IP': '192.0.2.1' });
  }
});

test('切断待ちの上限を超える接続は、成立させずに HTTP で断る', async (t) => {
  const context = await startServer(t, {}, { maxClosing: 2 });
  const first = await stuck(t, context);
  const second = await rawClient(t, context.base, '/ws/broadcaster');
  assert.match(first.received, /^HTTP\/1\.1 101/);
  assert.match(second.received, /^HTTP\/1\.1 101/);
  assert.equal(context.server.stats().closing, 2);

  for (const [path, status] of [['/ws/rooms/missing', 404], ['/ws/broadcaster', 401]]) {
    const refused = await rawClient(t, context.base, path);
    assert.match(refused.received, new RegExp(`^HTTP/1\\.1 ${status}`), path);
    await until(() => refused.ended);
  }
  assert.equal(context.server.stats().connections, 2);
});

test('切断待ちの上限に達したら、理由を問わず切断の完了を待たずに打ち切る', async (t) => {
  const context = await startServer(t, {}, { maxClosing: 1, messageBurst: 1 });
  const broadcaster = await context.broadcaster();
  broadcaster.send({ type: 'createRoom' });
  const { roomId } = await broadcaster.next();
  // 大きすぎる（1009）、分割が多すぎる（1008）、相手からの切断、不正な内容、送りすぎ
  const causes = [
    (raw) => raw.socket.write(Buffer.from([0x81, 0xfe, 0x08, 0x00, 0, 0, 0, 0])),
    (raw) => raw.socket.write(Buffer.concat(Array.from({ length: 9 }, (_, i) => Buffer.from([i ? 0x00 : 0x01, 0x80, 0, 0, 0, 0])))),
    (raw) => raw.frame(8, [0x03, 0xe8]),
    (raw) => raw.frame(1, 'x'),
    (raw) => { raw.frame(9, ''); raw.frame(9, ''); },
  ];
  for (const [index, cause] of causes.entries()) {
    const held = await rawClient(t, context.base, `/ws/rooms/${roomId}`);
    const over = await rawClient(t, context.base, `/ws/rooms/${roomId}`);
    cause(held);
    await until(() => context.server.stats().closing === 1);
    cause(over);
    await until(() => over.ended);
    assert.equal(over.received.includes('\x88'), false, String(index));
    assert.equal(context.server.stats().closing, 1, String(index));
    held.socket.destroy();
    context.clock.advance(1000);
    await until(() => context.server.stats().closing === 0);
  }
});

test('相手が切断の手順に応じたら、切断待ちの枠が空く', async (t) => {
  const context = await startServer(t, {}, { maxClosing: 1 });
  for (let i = 0; i < 3; i += 1) {
    const client = await context.connect('/ws/rooms/missing', { origin: ORIGIN });
    assert.equal((await client.closed).code, 4404);
    await until(() => context.server.stats().closing === 0);
  }
});

test('配信者の切断待ちは枠に数えず、TCP の接続には数える', async (t) => {
  const context = await startServer(t, {}, { maxClosing: 1, maxTcpConnections: 1 });
  const silent = await rawClient(t, context.base, '/ws/broadcaster', [`Authorization: ${bearer().Authorization}`]);
  // 不正な内容で切断を始めさせ、応答を返さない（4400 の切断フレームが届くまで待つ）
  silent.frame(1, 'x');
  await until(() => silent.received.includes('\x88\x02\x11\x30'));
  assert.equal(context.server.stats().closing, 0);
  assert.equal(context.server.stats().connections, 1);

  const [host, port] = context.base.split(':');
  const extra = net.connect(Number(port), host);
  extra.on('error', () => {});
  t.after(() => extra.destroy());
  await new Promise((resolve) => extra.on('close', resolve));
});

test('切断待ちの枠が埋まっていても、認証済みの配信者には切断コードを送る', async (t) => {
  const context = await startServer(t, {}, { maxClosing: 1 });
  await stuck(t, context);
  const client = await context.broadcaster();
  client.socket.send('x');
  assert.equal((await client.closed).code, 4400);
});

test('ルームの終了では、切断待ちの上限を超えた視聴者にも終了の通知が届く', async (t) => {
  const context = await startServer(t, {}, { maxClosing: 2 });
  const { client, roomId } = await context.createRoom();
  const audience = await Promise.all(Array.from({ length: 5 }, () => context.viewer(roomId)));
  client.send({ type: 'endRoom' });
  const codes = await Promise.all(audience.map(async (viewer) => {
    assert.deepEqual(await viewer.next(), { type: 'roomClosed', reason: 'ended' });
    return (await viewer.closed).code;
  }));
  assert.deepEqual(codes.sort(), [1006, 1006, 1006, 4000, 4000]);
});

test('視聴者と切断待ちの上限を引いても、配信者（切断待ちを含む）と受付の余裕が TCP の上限に残る', () => {
  const { maxViewers, maxClosing, maxTcpConnections } = DEFAULT_LIMITS;
  assert.ok(maxTcpConnections - maxViewers - maxClosing >= 300);
});

test('視聴者の接続に Authorization を付けても、配信者の操作はできない', async (t) => {
  const context = await startServer(t);
  const { roomId } = await context.createRoom();
  for (const message of [{ type: 'createRoom' }, { type: 'endRoom' }]) {
    const viewer = await context.viewer(roomId, bearer());
    assert.deepEqual(viewer.state, { type: 'reactionsEnabled', enabled: true });
    viewer.send(message);
    assert.equal((await viewer.closed).code, 4400);
  }
  assert.equal(context.server.stats().rooms, 1);
});

test('認証できた応答には、その接続の接続元とヘッダーの設定が入り、視聴者も同じ決め方をする', async (t) => {
  for (const [trustFlyClientIp, expected] of [
    [true, { type: 'authenticated', clientAddress: '2001:db8:1:2::/64', clientAddressFromHeader: true, trustFlyClientIp: true, joinReactionsEnabled: true, chat: false }],
    [false, { type: 'authenticated', clientAddress: '127.0.0.1', clientAddressFromHeader: false, trustFlyClientIp: false, joinReactionsEnabled: true, chat: false }],
  ]) {
    const context = await startServer(t, { trustFlyClientIp });
    const client = await context.connect('/ws/broadcaster', { headers: { ...bearer(), 'Fly-Client-IP': '2001:db8:1:2::1' } });
    assert.deepEqual(await client.next(), expected);
    await assertOpen(client);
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
  const unfinished = await context.viewer(roomId);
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

test('配信者の接続には、受信通数の上限をかけない', async (t) => {
  const context = await startServer(t, {}, { messageBurst: 2 });
  const { client } = await context.createRoom();
  for (let i = 0; i < 10; i += 1) {
    client.send({ type: 'setReactionsEnabled', enabled: true });
    assert.deepEqual(await client.next(), { type: 'reactionsEnabled', enabled: true });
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
