// 実際の通信部品を、手元の一時サーバーにつないで確かめる
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');
const { RelayClient } = require('../src/relay-client.cjs');

const KEY = 'dummy-broadcaster-key-for-unit-test-wire';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition, timeout = 8000) {
  for (const end = Date.now() + timeout; Date.now() < end;) {
    if (condition()) return;
    await wait(20);
  }
  throw new Error('条件が満たされません。');
}

function createClient(t) {
  const statuses = [];
  const client = new RelayClient({
    WebSocketImpl: WebSocket,
    clock: { now: () => performance.now(), setTimeout, clearTimeout },
    onStatus: status => statuses.push(status),
  });
  t.after(() => client.disconnect());
  return { client, statuses };
}

async function createRelay(t, onConnection) {
  const server = new WebSocket.Server({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => server.on('listening', resolve));
  t.after(() => { for (const peer of server.clients) peer.terminate(); server.close(); });
  server.on('connection', onConnection);
  return `ws://127.0.0.1:${server.address().port}/`;
}

test('上限を超える受信は組み立てずに打ち切り、接続し直す', async t => {
  const codes = [];
  const endpoint = await createRelay(t, peer => {
    peer.on('close', code => codes.push(code));
    peer.send(JSON.stringify({ type: 'authenticated' }));
    peer.send('x'.repeat(5000));
  });
  const { client } = createClient(t);
  assert.equal(await client.connect({ endpoint, key: KEY }), true);
  await until(() => client.status.phase === 'reconnecting');
  await until(() => codes.length === 1);
  assert.equal(codes[0], 1009);
});

test('切断に応答しない接続は、期限後に閉じる', async t => {
  const endpoint = await createRelay(t, peer => {
    peer.send(JSON.stringify({ type: 'authenticated' }));
    // 受信を止めて、切断の通知に応答しない状態にする
    peer._socket.pause();
  });
  const { client } = createClient(t);
  await client.connect({ endpoint, key: KEY });
  const { socket } = client;
  let closed = false;
  socket.addEventListener('close', () => { closed = true; });
  client.disconnect();
  await until(() => closed);
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

test('転送の応答は追わず、接続キーを別の接続先へ送らない', async t => {
  let forwarded = 0;
  const listen = async server => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return server.address().port;
  };
  const target = http.createServer();
  target.on('upgrade', (request, socket) => { forwarded++; socket.destroy(); });
  const targetPort = await listen(target);
  const redirect = http.createServer();
  redirect.on('upgrade', (request, socket) => socket.end(`HTTP/1.1 302 Found\r\nLocation: ws://127.0.0.1:${targetPort}/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`));
  const port = await listen(redirect);
  const { client } = createClient(t);
  client.connect({ endpoint: `ws://127.0.0.1:${port}/`, key: KEY });
  await until(() => client.status.phase === 'reconnecting');
  await wait(100);
  assert.equal(forwarded, 0);
});
