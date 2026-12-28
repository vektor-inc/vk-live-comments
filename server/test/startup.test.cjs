const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { WebSocket } = require('ws');
const { KEY, ORIGIN, bearer, createClient, rawClient, startServer, until } = require('./helpers.cjs');
const { loadConfig } = require('../src/config.cjs');
const { normalizeAddress } = require('../src/client-address.cjs');

const ENTRY = path.join(__dirname, '../src/index.cjs');

test('接続キーが未設定・空なら起動に失敗する', () => {
  for (const env of [{}, { BROADCASTER_KEY: '' }, { BROADCASTER_KEY: '   ' }]) {
    const result = spawnSync(process.execPath, [ENTRY], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /BROADCASTER_KEY/);
  }
});

test('設定の誤りで起動に失敗しても、接続キーを出力しない', () => {
  for (const extra of [{ PORT: 'abc' }, { ALLOWED_ORIGIN: `https://example.com/${KEY}` }, { TRUST_FLY_CLIENT_IP: 'yes' },
    { BROADCASTER_KEY: ` ${KEY} ` }]) {
    const result = spawnSync(process.execPath, [ENTRY], {
      env: { BROADCASTER_KEY: KEY, ...extra }, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(KEY));
  }
});

test('設定の既定値は、自サイトだけを許可してヘッダーを信用しない', () => {
  const config = loadConfig({ BROADCASTER_KEY: KEY });
  assert.equal(config.googleClientId, '');
  const clientId = '1234567890-abc123def456.apps.googleusercontent.com';
  assert.equal(loadConfig({ BROADCASTER_KEY: KEY, GOOGLE_OAUTH_CLIENT_ID: clientId }).googleClientId, clientId);
  for (const value of [`"${clientId}"`, ` ${clientId}`, `${clientId}"><script>`, 'GOCSPX-dummy-client-secret', 'https://example.test']) {
    assert.throws(() => loadConfig({ BROADCASTER_KEY: KEY, GOOGLE_OAUTH_CLIENT_ID: value }), (error) => (
      error.message.includes('GOOGLE_OAUTH_CLIENT_ID') && !error.message.includes(value)
    ), value);
  }
  assert.equal(config.allowedOrigin, ORIGIN);
  assert.equal(config.trustFlyClientIp, false);
  assert.equal(config.port, 8080);
});

test('IPv6 の接続元は上位64ビットにまとめ、IPv4 射影は IPv4 にする', () => {
  assert.equal(normalizeAddress('2001:db8:1:2::1'), normalizeAddress('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'));
  assert.notEqual(normalizeAddress('2001:db8:1:2::1'), normalizeAddress('2001:db8:1:3::1'));
  assert.equal(normalizeAddress('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(normalizeAddress('::ffff:192.0.2.1'), '192.0.2.1');
});

test('Origin が無い・一致しない視聴者は拒否する', async (t) => {
  const context = await startServer(t);
  const { roomId } = await context.createRoom();
  for (const origin of [undefined, 'https://example.com', `${ORIGIN}.example.com`, `${ORIGIN}/`,
    'http://live.vektor-inc.co.jp', 'null']) {
    const socket = new WebSocket(`ws://${context.base}/ws/rooms/${roomId}`, { origin });
    const [, response] = await once(socket, 'unexpected-response');
    assert.equal(response.statusCode, 403, String(origin));
  }
});

test('存在しないルームは拒否する', async (t) => {
  const context = await startServer(t);
  const client = await context.connect('/ws/rooms/missing', { origin: ORIGIN });
  assert.deepEqual(await client.closed, { code: 4404, reason: 'room_not_found' });
});

test('HTTP は稼働確認と視聴者ページのほかには、内部の情報を返さない', async (t) => {
  const context = await startServer(t);
  const { roomId } = await context.createRoom();
  for (const [url, status, body] of [['/healthz', 200, 'ok'], [`/r/${roomId}/`, 404, 'not found'], ['/', 404, 'not found']]) {
    const response = await fetch(`http://${context.base}${url}`);
    assert.equal(response.status, status, url);
    assert.equal(await response.text(), body);
  }
});

test('接続キーがログと応答に出ず、SIGTERM で正常終了する', async (t) => {
  const child = spawn(process.execPath, [ENTRY], { env: { BROADCASTER_KEY: KEY, PORT: '0', HOST: '127.0.0.1' } });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  await until(() => /port=\d+/.test(output));
  const port = output.match(/port=(\d+)/)[1];

  // サーバーから届いた内容をすべて集める
  const received = [];
  const connect = async (url, options) => {
    const client = createClient(url, options);
    client.socket.on('message', (data) => received.push(data.toString()));
    await once(client.socket, 'open');
    return client;
  };

  // 違うキーと壊れた入力にキーを含めて送る
  const url = `ws://127.0.0.1:${port}/ws/broadcaster`;
  for (const authorization of [`Bearer ${KEY}x`, `Basic ${KEY}`, KEY]) {
    const client = await connect(url, { headers: { Authorization: authorization } });
    received.push((await client.closed).reason);
  }
  for (const data of [KEY, `{"type":"auth","key":"${KEY}"`]) {
    const client = await connect(url, { headers: bearer() });
    client.socket.send(data);
    received.push((await client.closed).reason);
  }

  // 成立しない接続要求の応答にもキーが出ない
  const invalid = await rawClient(t, `127.0.0.1:${port}`, '/ws/broadcaster', [`Authorization: Bearer ${KEY}`], '7');
  received.push(invalid.received);

  // 認証後の操作と、HTTP の要求にもキーを含める
  const broadcaster = await connect(url, { headers: bearer() });
  await broadcaster.next();
  broadcaster.send({ type: 'createRoom' });
  const { roomId } = await broadcaster.next();
  broadcaster.send({ type: 'joinRoom', roomId: KEY });
  await broadcaster.next();
  const viewer = await connect(`ws://127.0.0.1:${port}/ws/rooms/${roomId}`, { origin: ORIGIN });
  await viewer.next();
  received.push(await new Promise((resolve) => {
    http.get(`http://127.0.0.1:${port}/${KEY}`, (response) => {
      let body = JSON.stringify(response.headers);
      response.on('data', (data) => { body += data; });
      response.on('end', () => resolve(body));
    });
  }));

  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const [code, signal] = await exited;
  assert.deepEqual([code, signal], [0, null]);
  assert.equal((await viewer.closed).code, 1001);
  assert.doesNotMatch(output + received.join('\n'), new RegExp(KEY));
  // ルーム ID は視聴者向け URL の鍵なので、ログに出さない
  assert.equal(output.includes(roomId), false);
});

test('接続キーは、ヘッダーに載る文字で32〜512文字だけを受け付ける', async (t) => {
  for (const key of ['a'.repeat(32), 'a'.repeat(512), '!~'.repeat(16)]) {
    assert.equal(loadConfig({ BROADCASTER_KEY: key }).broadcasterKey, key);
    const context = await startServer(t, { broadcasterKey: key });
    await context.broadcaster();
  }
  const base = 'a'.repeat(31);
  for (const key of [base, 'a'.repeat(513), ` ${base}a`, `${base}a `, `${base} a`, `${base}\ta`, `${base}\n`,
    `${base}\u0001`, `${base}\u007f`, `${base}é`, `${base}あ`]) {
    assert.throws(() => loadConfig({ BROADCASTER_KEY: key }), (error) => (
      error.name === 'ConfigError' && !error.message.includes(base)
    ), JSON.stringify(key));
  }
});
