// 実際の中継サーバー（server/）で、生存確認に副作用が無いことと、無言の通信断を検知することを確かめる。
// Electron は使わない。事前に npm ci --prefix server が必要。
const assert = require('node:assert/strict');
const net = require('node:net');
const AppWebSocket = require('ws');
const { createRelayServer } = require('../server/src/server.cjs');
const { RelayClient, PROBE_MESSAGE } = require('../src/relay-client.cjs');

const KEY = 'dummy-broadcaster-key-for-probe-test-0001';
const ORIGIN = 'https://live.example.test';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function connect(url, headers) {
  const socket = new WebSocket(url, { headers });
  const messages = [];
  socket.addEventListener('message', event => messages.push(JSON.parse(event.data)));
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject); });
  return { socket, messages, send: message => socket.send(JSON.stringify(message)) };
}

async function until(condition) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await wait(20);
  }
  throw new Error('条件が満たされません。');
}

// 通信を閉じずに止められる中継。止めた後の新しい接続は通す
function createProxy(port) {
  const links = [];
  const server = net.createServer(client => {
    const link = { silent: false, closed: false };
    client.on('close', () => { link.closed = true; });
    const upstream = net.connect(port, '127.0.0.1');
    links.push(link);
    client.on('data', data => { if (!link.silent) upstream.write(data); });
    upstream.on('data', data => { if (!link.silent) client.write(data); });
    for (const socket of [client, upstream]) {
      socket.on('error', () => {});
      socket.on('close', () => { client.destroy(); upstream.destroy(); });
    }
  });
  return {
    listen: () => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    silence() { for (const link of links) link.silent = true; },
    // アプリ側の接続が閉じたか
    closed: index => links[index].closed,
    close: () => server.close(),
  };
}

(async () => {
  const relay = createRelayServer({ broadcasterKey: KEY, port: 0, host: '127.0.0.1', allowedOrigin: ORIGIN, trustFlyClientIp: false }, { logger: { info() {}, error() {} } });
  const { port } = await relay.listen();
  const proxy = createProxy(port);
  const proxyPort = await proxy.listen();
  let client;
  try {
    const broadcaster = await connect(`ws://127.0.0.1:${port}/ws/broadcaster`, { Authorization: `Bearer ${KEY}` });
    await until(() => broadcaster.messages.length === 1);

    // 部屋が無い状態: room_not_found が返るだけで、部屋はできない
    broadcaster.send(PROBE_MESSAGE);
    await until(() => broadcaster.messages.length === 2);
    assert.deepEqual(broadcaster.messages[1], { type: 'error', code: 'room_not_found' });
    assert.equal(relay.stats().rooms, 0);

    // 部屋にいる状態: already_in_room が返るだけで、部屋・視聴者・未送信のリアクションは変わらない
    broadcaster.send({ type: 'createRoom' });
    await until(() => broadcaster.messages.length === 3);
    const { roomId } = broadcaster.messages[2];
    const viewer = await connect(`ws://127.0.0.1:${port}/ws/rooms/${roomId}`, { Origin: ORIGIN });
    await until(() => viewer.messages.length === 2);
    viewer.send({ type: 'reaction', counts: { heart: 3 } });
    // まとめて送る前（0.25秒以内）に生存確認を挟む
    await wait(50);
    broadcaster.send(PROBE_MESSAGE);
    await until(() => broadcaster.messages.length === 5);
    assert.deepEqual(broadcaster.messages.slice(3), [{ type: 'error', code: 'already_in_room' }, { type: 'reactions', counts: { heart: 3 } }]);
    assert.equal(viewer.messages.length, 2);
    assert.equal(viewer.socket.readyState, WebSocket.OPEN);
    assert.equal(relay.stats().rooms, 1);
    viewer.socket.close();
    broadcaster.send({ type: 'endRoom' });
    await until(() => relay.stats().rooms === 0);
    broadcaster.socket.close();

    // 接続モジュール: 応答があれば接続を保ち、通信が無言で止まれば同じ部屋へ接続し直す
    const phases = [];
    const reactions = [];
    client = new RelayClient({
      WebSocketImpl: AppWebSocket,
      clock: { now: () => performance.now(), setTimeout, clearTimeout },
      probeIntervalMs: 150,
      replyTimeoutMs: 300,
      onStatus: status => phases.push(status.phase),
      onReactions: counts => reactions.push(counts),
    });
    client.connect({ endpoint: `ws://127.0.0.1:${proxyPort}/ws/broadcaster`, key: KEY });
    await until(() => client.status.viewerUrl);
    const { viewerUrl } = client.status;
    await wait(1000);
    assert.equal(client.status.phase, 'connected');
    assert.equal(phases.includes('reconnecting'), false);
    assert.equal(relay.stats().rooms, 1);

    proxy.silence();
    await until(() => client.status.phase === 'reconnecting');
    await until(() => client.status.phase === 'connected');
    assert.equal(client.status.viewerUrl, viewerUrl);
    // 応答の無くなった接続は、次の接続ができた時には閉じている
    assert.equal(proxy.closed(0), true);
    assert.equal(relay.stats().rooms, 1);
    const late = await connect(`ws://127.0.0.1:${port}/ws/rooms/${client.roomId}`, { Origin: ORIGIN });
    late.send({ type: 'reaction', counts: { clap: 2 } });
    await until(() => reactions.length === 1);
    assert.deepEqual(reactions, [{ clap: 2 }]);
    late.socket.close();
    // 応答の無い状態で切断しても、期限後に接続を閉じる
    proxy.silence();
    client.disconnect();
    await until(() => proxy.closed(1));
    console.log('PASS: 生存確認は部屋・視聴者・未送信のリアクションに影響せず、無言の通信断を検知して同じ部屋へ接続し直す');
  } finally {
    client?.disconnect();
    proxy.close();
    await relay.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
