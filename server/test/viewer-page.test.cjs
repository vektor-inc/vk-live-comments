const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { ORIGIN, rejectedStatus, startServer } = require('./helpers.cjs');
const { REACTIONS } = require('../src/protocol.cjs');

const ROOM = 'abcdefghijklmnopqrstuv';
const VIDEO = 'dQw4w9WgXcQ';

// fetch はパスを正規化するため、書いたとおりのパスで要求する
function get(base, url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const [host, port] = base.split(':');
    const request = http.request({ host, port, path: url, method }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (data) => { body += data; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('/r/<22文字> は、ルームの有無にかかわらず同じ HTML を返す', async (t) => {
  const context = await startServer(t);
  const { roomId } = await context.createRoom();
  const existing = await get(context.base, `/r/${roomId}`);
  const missing = await get(context.base, `/r/${ROOM}`);
  assert.equal(existing.status, 200);
  assert.equal(existing.body, missing.body);
  assert.match(existing.body, /<title>ライブ配信<\/title>/);
  assert.equal(existing.body.includes(roomId), false);
});

test('クエリが付いていても同じページを返し、クエリは応答にもログにも出さない', async (t) => {
  const context = await startServer(t);
  const plain = await get(context.base, `/r/${ROOM}`);
  for (const query of ['?', '?fbclid=Shared123', '?utm_source=sns&fbclid=Shared123', '?next=/ws/broadcaster']) {
    const response = await get(context.base, `/r/${ROOM}${query}`);
    assert.equal(response.status, 200, query);
    assert.equal(response.body, plain.body, query);
    assert.deepEqual({ ...response.headers, date: '' }, { ...plain.headers, date: '' }, query);
  }
  assert.doesNotMatch(JSON.stringify(context.logs), /Shared123|fbclid/);
  // 視聴者の WebSocket は、クエリを付けると今までどおり受け付けない
  const { roomId } = await context.createRoom();
  assert.equal(await rejectedStatus(`ws://${context.base}/ws/rooms/${roomId}?fbclid=Shared123`, { origin: ORIGIN }), 404);
});

test('視聴者ページの応答ヘッダーは、必要な資産と接続だけを許可する', async (t) => {
  const context = await startServer(t);
  const { headers } = await get(context.base, `/r/${ROOM}`);
  assert.equal(headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['referrer-policy'], 'strict-origin-when-cross-origin');
  assert.equal(headers['x-robots-tag'], 'noindex');
  assert.equal(headers.connection, 'close');
  assert.deepEqual(headers['content-security-policy'].split('; '), [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' https://ggpht.com https://*.ggpht.com https://googleusercontent.com https://*.googleusercontent.com",
    `connect-src 'self' ${ORIGIN.replace('https:', 'wss:')}`, 'frame-src https://www.youtube-nocookie.com',
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ]);
});

const CLIENT_ID = '1234567890-abc123def456.apps.googleusercontent.com';

test('OAuth クライアント ID を設定した場合だけ、ページへ埋め込み、Google への接続を許可する', async (t) => {
  const plain = await startServer(t);
  const without = await get(plain.base, `/r/${ROOM}`);
  assert.match(without.body, /<meta name="google-client-id" content="">/);
  assert.doesNotMatch(without.headers['content-security-policy'], /accounts\.google|googleapis\.com/);

  const context = await startServer(t, { googleClientId: CLIENT_ID });
  const { body, headers } = await get(context.base, `/r/${ROOM}`);
  assert.ok(body.includes(`<meta name="google-client-id" content="${CLIENT_ID}">`));
  assert.deepEqual(headers['content-security-policy'].split('; '), [
    "default-src 'none'", "script-src 'self' https://accounts.google.com/gsi/client", "style-src 'self'",
    "img-src 'self' https://ggpht.com https://*.ggpht.com https://googleusercontent.com https://*.googleusercontent.com",
    `connect-src 'self' ${ORIGIN.replace('https:', 'wss:')} https://accounts.google.com/gsi/ https://oauth2.googleapis.com/revoke https://www.googleapis.com/youtube/v3/`,
    'frame-src https://www.youtube-nocookie.com https://accounts.google.com/gsi/',
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ]);
  assert.doesNotMatch(headers['content-security-policy'], /unsafe-/);
});

const GUARD = '/assets/guard.js';

test('ページが参照する資産をすべて返し、インラインのスクリプトとスタイルは使わない', async (t) => {
  const context = await startServer(t);
  const { body } = await get(context.base, `/r/${ROOM}`);
  assert.doesNotMatch(body, /<script(?![^>]*\ssrc=)|<style|\sstyle=|\son[a-z]+=/);
  // 資産はこのサーバーのパスだけ。外部の URL は、利用者が押すリンクにだけ使う
  const urls = [...body.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((match) => match[1]);
  assert.ok(urls.length >= 10);
  assert.doesNotMatch(body, /(?:\ssrc|<link[^>]*\shref)="(?!\/)/);
  for (const url of urls) {
    const asset = await get(context.base, url);
    assert.equal(asset.status, 200, url);
    // 版の合わない場合を扱うスクリプトは、ブラウザに残さない
    assert.equal(asset.headers['cache-control'], url === GUARD ? 'no-store' : 'public, max-age=300', url);
    assert.equal(asset.headers['x-content-type-options'], 'nosniff', url);
    assert.match(asset.headers['content-type'], /^(text\/css|text\/javascript|image\/svg\+xml)/, url);
  }
});

test('資産の URL には内容から作る版が入り、版の無い URL は返さない', async (t) => {
  const context = await startServer(t);
  const { body } = await get(context.base, `/r/${ROOM}`);
  const all = [...body.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
  // 版の合わない場合を扱うスクリプトは、前の版のページからも読める固定の URL で、ほかの資産より先に読む
  assert.equal(all[0], GUARD);
  assert.match(body, /<script src="\/assets\/guard\.js"><\/script>/);
  const urls = all.slice(1);
  const versions = new Set(urls.map((url) => url.split('/')[2]));
  assert.equal(versions.size, 1);
  const [version] = versions;
  assert.match(version, /^[0-9a-f]{16}$/);

  // 版は、配信する資産の名前・長さ・内容から決まる（内容が変われば URL が変わる）
  const names = [
    'viewer.css', 'connection.js', 'sender.js', 'view-state.js', 'view.js', 'chat-list.js', 'emoji.js', 'picker.js', 'youtube-post.js', 'composer.js', 'composer-view.js', 'main.js',
    ...REACTIONS.map((name) => `reactions/${name}.svg`),
  ];
  const digest = crypto.createHash('sha256');
  for (const name of names) {
    const file = fs.readFileSync(path.join(__dirname, '../src/viewer', name));
    digest.update(`${name}\0${file.length}\0`).update(file);
  }
  assert.equal(version, digest.digest('hex').slice(0, 16));
  for (const name of ['chat-list.js', 'viewer.css', 'reactions/heart.svg']) {
    assert.equal((await get(context.base, `/assets/${name}`)).status, 404, name);
  }
});

test('形式が違うパスと、一覧に無いファイルは 404 になる', async (t) => {
  const context = await startServer(t);
  for (const url of [
    '/r/', `/r/${ROOM.slice(1)}`, `/r/${ROOM}x`, `/r/${ROOM}/`, `/r/${ROOM}/?a=1`, `/r/${ROOM}x?a=1`, `/r/${ROOM.slice(1)}?a=1`, `/r/${ROOM.slice(1)}.`,
    '/assets/', '/assets/index.html', '/assets/../viewer-page.cjs', '/assets/%2e%2e/protocol.cjs',
    '/assets/viewer.css?v=1', '/viewer.css', '/index.html', '/healthz?a=1',
  ]) {
    assert.equal((await get(context.base, url)).status, 404, url);
  }
  assert.equal((await get(context.base, `/r/${ROOM}`, 'POST')).status, 404);
});

test('配信する SVG は、Mac アプリの絵柄と一致する', () => {
  for (const name of REACTIONS) {
    const read = (directory) => fs.readFileSync(path.join(__dirname, directory, `${name}.svg`), 'utf8');
    assert.equal(read('../src/viewer/reactions'), read('../../src/assets/reactions'), name);
  }
});

test('映像の指定は、接続時と変更時に同じルームの視聴者へ届く', async (t) => {
  const context = await startServer(t);
  const { client, room, roomId } = await context.createRoom();
  const other = await context.createRoom();
  assert.equal(room.videoId, '');
  const viewer = await context.viewer(roomId);
  const stranger = await context.viewer(other.roomId);
  assert.deepEqual(viewer.video, { type: 'video', videoId: '' });

  client.send({ type: 'setVideo', videoId: VIDEO });
  assert.deepEqual(await viewer.next(), { type: 'video', videoId: VIDEO });
  // 配信者には、確定した指定を返す
  assert.deepEqual(await client.next(), { type: 'video', videoId: VIDEO });
  // 視聴者へは同じ値を送り直さないが、配信者には返事をする
  client.send({ type: 'setVideo', videoId: VIDEO });
  assert.deepEqual(await client.next(), { type: 'video', videoId: VIDEO });
  await viewer.sync();
  await stranger.sync();
  assert.equal(viewer.inbox.length, 0);
  assert.equal(stranger.inbox.length, 0);
  assert.deepEqual((await context.viewer(roomId)).video, { type: 'video', videoId: VIDEO });

  // 戻った配信者には、指定中の映像を伝える
  client.send({ type: 'joinRoom', roomId });
  assert.equal((await client.next()).videoId, VIDEO);

  client.send({ type: 'setVideo', videoId: '' });
  assert.deepEqual(await viewer.next(), { type: 'video', videoId: '' });
  assert.deepEqual(await client.next(), { type: 'video', videoId: '' });
});

test('形式が違う動画 ID は 4400 で切断し、ルームが無ければ no_room を返す', async (t) => {
  const context = await startServer(t);
  for (const videoId of ['short', `${VIDEO}x`, 'dQw4w9WgXc/', `https://youtu.be/${VIDEO}`, 1, null]) {
    const { client } = await context.createRoom();
    client.send({ type: 'setVideo', videoId });
    assert.equal((await client.closed).code, 4400, String(videoId));
  }
  const client = await context.broadcaster();
  client.send({ type: 'setVideo', videoId: VIDEO });
  assert.deepEqual(await client.next(), { type: 'error', code: 'no_room' });
});

test('視聴者は映像を指定できない', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  client.send({ type: 'setVideo', videoId: VIDEO });
  await client.next();
  const watcher = await context.viewer(roomId);
  const viewer = await context.viewer(roomId);
  viewer.send({ type: 'setVideo', videoId: 'abcdefghijk' });
  assert.equal((await viewer.closed).code, 4400);
  await watcher.sync();
  assert.deepEqual(watcher.inbox, []);
  assert.deepEqual((await context.viewer(roomId)).video, { type: 'video', videoId: VIDEO });
});

test('配信者の切断と復帰で、視聴者の受け付け状態が変わる', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  await context.disconnect(client);
  assert.deepEqual(await viewer.next(), { type: 'reactionsEnabled', enabled: false });
  assert.equal((await context.viewer(roomId)).state.enabled, false);

  const back = await context.broadcaster();
  back.send({ type: 'joinRoom', roomId });
  // 配信者へは、表示の設定そのものを返す
  assert.equal((await back.next()).reactionsEnabled, true);
  assert.deepEqual(await viewer.next(), { type: 'reactionsEnabled', enabled: true });

  // 置き換えは切断を挟まないため、変化を送らない
  const next = await context.broadcaster();
  next.send({ type: 'joinRoom', roomId });
  await next.next();
  await viewer.sync();
  assert.equal(viewer.inbox.length, 0);
});

test('表示がオフの間は、配信者の切断と復帰で受け付け状態を送らない', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  client.send({ type: 'setReactionsEnabled', enabled: false });
  assert.deepEqual(await viewer.next(), { type: 'reactionsEnabled', enabled: false });
  await context.disconnect(client);
  const back = await context.broadcaster();
  back.send({ type: 'joinRoom', roomId });
  assert.equal((await back.next()).reactionsEnabled, false);
  await viewer.sync();
  assert.equal(viewer.inbox.length, 0);
});

test('部屋へ戻る要求に添えた表示の設定を、受け付けを知らせる前に使う', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  await context.disconnect(client);
  assert.deepEqual(await viewer.next(), { type: 'reactionsEnabled', enabled: false });

  // オフにして戻った場合は、「オン」が一度も届かない
  const off = await context.broadcaster();
  off.send({ type: 'joinRoom', roomId, reactionsEnabled: false });
  assert.equal((await off.next()).reactionsEnabled, false);
  assert.equal((await context.viewer(roomId)).state.enabled, false);
  await viewer.sync();
  assert.deepEqual(viewer.inbox, []);

  // 添えない旧版は、部屋に保存した設定を使う
  await context.disconnect(off);
  const old = await context.broadcaster();
  old.send({ type: 'joinRoom', roomId });
  assert.equal((await old.next()).reactionsEnabled, false);
  await viewer.sync();
  assert.deepEqual(viewer.inbox, []);

  // オンにして戻った場合は、一度だけ知らせる
  await context.disconnect(old);
  const on = await context.broadcaster();
  on.send({ type: 'joinRoom', roomId, reactionsEnabled: true });
  assert.equal((await on.next()).reactionsEnabled, true);
  assert.deepEqual(await viewer.next(), { type: 'reactionsEnabled', enabled: true });
  await viewer.sync();
  assert.deepEqual(viewer.inbox, []);

  // 以前の接続を置き換える場合も、変わった設定を知らせる
  const replacing = await context.broadcaster();
  replacing.send({ type: 'joinRoom', roomId, reactionsEnabled: false });
  await replacing.next();
  assert.deepEqual(await viewer.next(), { type: 'reactionsEnabled', enabled: false });
});

// 指定すると、横向きの端末の切り欠きに映像やチャットが隠れる
test('視聴者ページは、画面の端まで広げる指定をしない', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '../src/viewer', file), 'utf8');
  assert.doesNotMatch(read('index.html'), /viewport-fit/);
  assert.doesNotMatch(read('viewer.css'), /safe-area-inset/);
});

test('前の版のページが版の無い URL で読むスクリプトには、読み込み直すスクリプトを返す', async (t) => {
  const context = await startServer(t);
  // main の視聴者ページの HTML（この版より前に配ったもの）
  const previous = fs.readFileSync(path.join(__dirname, 'fixtures/viewer-previous.html'), 'utf8');
  const scripts = [...previous.matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(scripts.length, 5);
  for (const url of scripts) {
    const response = await get(context.base, url);
    assert.equal(response.status, 200, url);
    assert.equal(response.headers['cache-control'], 'no-store', url);
    assert.match(response.headers['content-type'], /^text\/javascript/, url);
    assert.equal(response.body, fs.readFileSync(path.join(__dirname, '../src/viewer/reload.js'), 'utf8'), url);
  }
});

test('前の版のページの読み込み直しは一度だけで、読み込み直さない場合は案内を一度だけ出す', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/viewer/reload.js'), 'utf8');
  const element = (tag) => ({
    tag, children: [], attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    append(...nodes) { this.children.push(...nodes); },
  });
  const texts = (node) => [node.textContent, ...(node.children ?? []).flatMap(texts)].filter(Boolean);
  // 前の版のページは、5つの URL から同じスクリプトを読む
  const run = (sessionStorage, reload) => {
    let reloads = 0;
    const app = element('div');
    const boxes = [];
    const document = {
      getElementById: (id) => (id === 'app' ? app : boxes.find((box) => box.id === id) ?? null),
      createElement: element,
      body: { prepend: (node) => boxes.push(node) },
    };
    const context = vm.createContext({ sessionStorage, document, location: { reload: () => { reloads += 1; reload?.(); } } });
    context.window = context;
    for (let i = 0; i < 5; i += 1) {
      try { vm.runInContext(source, context); } catch (error) { assert.equal(error.message, 'refused'); }
    }
    return { reloads, app, boxes };
  };
  const stored = new Map();
  const storage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };
  const first = run(storage);
  assert.deepEqual([first.reloads, first.boxes.length], [1, 0]);

  const cases = {
    読み込み直しても前の版のまま: run(storage),
    記録できない: run({ getItem: () => null, setItem: () => { throw new Error('blocked'); } }),
    読み込み直しに失敗: run({ getItem: () => null, setItem() {} }, () => { throw new Error('refused'); }),
  };
  for (const [name, { boxes, app }] of Object.entries(cases)) {
    assert.equal(boxes.length, 1, name);
    assert.deepEqual(texts(boxes[0]), ['ページを読み込めませんでした。', '読み込み直す'], name);
    assert.equal(app.attributes.hidden, '', name);
  }
  assert.equal(cases.記録できない.reloads, 0);
});
