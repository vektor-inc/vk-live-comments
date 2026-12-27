const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { KEY, ORIGIN } = require('./helpers.cjs');
const { EXIT, judge, measure, parseTarget } = require('../scripts/check-client-ip.cjs');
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

const reply = (clientAddress, clientAddressFromHeader = true, trustFlyClientIp = true) => (
  { type: 'authenticated', clientAddress, clientAddressFromHeader, trustFlyClientIp }
);

test('2回の応答がそろい、ヘッダーから同じ本物の接続元が採られたときだけ OK にする', () => {
  const real = reply('198.51.100.5');
  for (const [responses, expected] of [
    [[real, real], 'ok'],
    [[reply('2001:db8:5:5::/64'), reply('2001:db8:5:5::/64')], 'ok'],
    [[reply('203.0.113.77'), real], 'ng'],
    [[real, reply('2001:db8:77:1::/64')], 'ng'],
    [[reply('203.0.113.77'), reply('2001:db8:77:1::/64')], 'ng'],
    [[reply('127.0.0.1', false, false), reply('127.0.0.1', false, false)], 'untrusted'],
    [[real, reply('198.51.100.5', true, false)], 'untrusted'],
    [[reply('10.0.0.1', false), reply('10.0.0.1', false)], 'unused'],
    [[real, reply('198.51.100.5', false)], 'unused'],
    [[real, reply('198.51.100.6')], 'unknown'],
    [[real], 'unknown'],
    [[], 'unknown'],
    [[real, { type: 'authenticated' }], 'unknown'],
    [[real, reply(undefined)], 'unknown'],
  ]) {
    assert.equal(judge(responses), expected, JSON.stringify(responses));
  }
  assert.deepEqual(EXIT, { ok: 0, ng: 1, untrusted: 2, unused: 2, unknown: 2 });
});

// 実際の時計で動くサーバーを起動する
async function startRealServer(t, trustFlyClientIp) {
  const server = createRelayServer(
    { broadcasterKey: KEY, port: 0, host: '127.0.0.1', allowedOrigin: ORIGIN, trustFlyClientIp },
    { logger: { info() {}, error() {} } },
  );
  const { port } = await server.listen();
  t.after(() => server.close());
  return port;
}

// 接続要求のヘッダーを書き換えて中継する（手前に置かれた中継役の代わり）
async function startProxy(t, port, rewrite) {
  const sockets = [];
  const proxy = net.createServer((client) => {
    const upstream = net.connect(port, '127.0.0.1');
    sockets.push(client, upstream);
    [client, upstream].forEach((socket) => socket.on('error', () => {}));
    client.once('data', (data) => {
      upstream.write(rewrite(data.toString('latin1')), 'latin1');
      client.pipe(upstream);
    });
    upstream.pipe(client);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    sockets.forEach((socket) => socket.destroy());
    proxy.close();
  });
  return proxy.address().port;
}

test('実際のサーバーへの確認で、ヘッダーの扱いごとに結果が分かれる', async (t) => {
  const line = /^fly-client-ip:.*$/im;
  for (const [name, trust, rewrite, expected] of [
    ['ヘッダーを使わない設定', false, null, 'untrusted'],
    ['書いたヘッダーがそのまま届く', true, null, 'ng'],
    ['中継役が上書きする', true, (head) => head.replace(line, 'Fly-Client-IP: 198.51.100.9'), 'ok'],
    ['中継役が追加する', true, (head) => head.replace(line, (found) => `${found}\r\nFly-Client-IP: 198.51.100.9`), 'unused'],
  ]) {
    let port = await startRealServer(t, trust);
    if (rewrite) {
      port = await startProxy(t, port, rewrite);
    }
    assert.equal(judge(await measure(`ws://127.0.0.1:${port}`, KEY)), expected, name);
  }
});

test('認証できないキーでは、結果を出さない', async (t) => {
  const port = await startRealServer(t, true);
  await assert.rejects(measure(`ws://127.0.0.1:${port}`, 'wrong-key'), /4401/);
});

test('ヘッダーに載らないキーでは、キーを出力せず判定不能で終了する', async () => {
  const child = spawn(process.execPath, [SCRIPT, 'https://127.0.0.1:1'], { env: { BROADCASTER_KEY: `${KEY}\n${KEY}` } });
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 2);
  assert.equal(output.includes(KEY), false);
});
