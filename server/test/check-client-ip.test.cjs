const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { WebSocketServer } = require('ws');
const { KEY, ORIGIN } = require('./helpers.cjs');
const { judge, measure, parseTarget } = require('../scripts/check-client-ip.cjs');
const { createRelayServer } = require('../src/server.cjs');

const SCRIPT = path.join(__dirname, '../scripts/check-client-ip.cjs');

test('確認の接続先は https だけを受け付け、wss の接続先にする', () => {
  assert.equal(parseTarget('https://live.vektor-inc.co.jp'), 'wss://live.vektor-inc.co.jp');
  assert.equal(parseTarget('HTTPS://example.com:8443/path'), 'wss://example.com:8443');
  for (const value of ['http://example.com', 'ws://example.com', 'wss://example.com', 'example.com', 'file:///tmp/x', '',
    'https://user@example.com', 'https://user:pass@example.com', 'https://example.com/?a=1', 'https://example.com/?',
    'https://example.com/#a', 'https://example.com/#']) {
    assert.throws(() => parseTarget(value), undefined, value);
  }
});

test('https でない接続先には、接続せず判定不能で終了する', async (t) => {
  let connections = 0;
  const listener = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => listener.close());
  const child = spawn(process.execPath, [SCRIPT, `http://127.0.0.1:${listener.address().port}`], { env: { BROADCASTER_KEY: KEY } });
  let output = '';
  child.stderr.on('data', (data) => { output += data; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 2);
  assert.equal(connections, 0);
  assert.equal(output.includes(KEY), false);
});

test('回数と時間がそろったときだけ OK か NG にする', () => {
  for (const [total, elapsedMs, expected] of [
    [10, 100, 'ok'], [10, 4500, 'ok'], [10, 4501, 'unknown'], [20, 100, 'ng'], [20, 6000, 'ng'],
    [0, 100, 'unknown'], [9, 100, 'unknown'], [15, 100, 'unknown'],
  ]) {
    assert.equal(judge({ total, elapsedMs }), expected, `${total} ${elapsedMs}`);
  }
});

// 実際の時計で動くサーバーに対して測る
async function startRealServer(t, trustFlyClientIp, limits) {
  const server = createRelayServer(
    { broadcasterKey: KEY, port: 0, host: '127.0.0.1', allowedOrigin: ORIGIN, trustFlyClientIp },
    { logger: { info() {}, error() {} }, limits },
  );
  const { port } = await server.listen();
  t.after(() => server.close());
  return `ws://127.0.0.1:${port}`;
}

test('ヘッダーがそのまま届くサーバーは NG、使わないサーバーは OK になる', async (t) => {
  for (const [trust, expected] of [[false, 'ok'], [true, 'ng']]) {
    const base = await startRealServer(t, trust);
    assert.equal(judge(await measure(base, ORIGIN, KEY)), expected, String(trust));
  }
});

test('片方の接続が入れない場合は、結果を出さない', async (t) => {
  const base = await startRealServer(t, false, { maxViewers: 1 });
  await assert.rejects(measure(base, ORIGIN, KEY));
});

test('片方の接続の処理完了を確かめられない場合は、届いた回数が10でも結果を出さない', async (t) => {
  // 2人目の視聴者の ping にだけ応えないサーバー
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', autoPong: false });
  let viewers = 0;
  server.on('connection', (socket, request) => {
    const isViewer = request.url.startsWith('/ws/rooms/');
    const silent = isViewer && (viewers += 1) === 2;
    const reply = (message) => socket.send(JSON.stringify(message));
    socket.on('ping', (data) => silent || socket.pong(data));
    if (isViewer) {
      reply({ type: 'reactionsEnabled', enabled: true });
      return;
    }
    socket.on('message', (data) => {
      const { type } = JSON.parse(data.toString());
      if (type === 'auth') {
        reply({ type: 'authenticated' });
      } else if (type === 'createRoom') {
        reply({ type: 'room', roomId: 'x' });
        reply({ type: 'reactions', counts: { heart: 10 } });
      } else {
        reply({ type: 'roomClosed', reason: 'ended' });
      }
    });
  });
  await once(server, 'listening');
  t.after(() => server.close());
  await assert.rejects(measure(`ws://127.0.0.1:${server.address().port}`, ORIGIN, KEY));
});
