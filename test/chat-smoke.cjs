// 視聴者ページのチャット一覧をブラウザ（非表示の Chromium）で操作して確かめる。事前に npm ci --prefix server が必要。
// YouTube の API は偽物に差し替え、外部への通信は止める。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const AppWebSocket = require('ws');
const { createRelayServer } = require('../server/src/server.cjs');

const KEY = 'dummy-broadcaster-key-for-chat-test-0001';
const VIDEO = 'dQw4w9WgXcQ';
const PHONE = { width: 390, height: 844 };
// 10秒の取得間隔を待たずに確かめるため、サーバーの時計を速める
const SPEED = 20;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition, label = '条件が満たされません。') {
  for (let i = 0; i < 500; i++) {
    if (await condition()) return;
    await wait(20);
  }
  throw new Error(label);
}

function freePort() {
  return new Promise(resolve => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

const comment = (id, text, { name = `視聴者 ${id}`, channel = `UC-${id}`, avatar = 'https://yt3.ggpht.com/ok' } = {}) => ({
  id,
  snippet: { type: 'textMessageEvent', displayMessage: text, publishedAt: new Date().toISOString(), authorChannelId: channel },
  authorDetails: { channelId: channel, displayName: name, profileImageUrl: avatar },
});
const deleted = id => ({ id: `d-${id}`, snippet: { type: 'messageDeletedEvent', messageDeletedDetails: { deletedMessageId: id } } });

(async () => {
  const output = process.env.VK_LIVE_COMMENTS_SCREENSHOTS || path.join(__dirname, '..', 'artifacts');
  await fs.mkdir(output, { recursive: true });
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const pages = [];
  let offline = false;
  const fetchImpl = async url => new Response(JSON.stringify(url.pathname.endsWith('/videos')
    ? { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] }
    : { nextPageToken: 't', items: pages.shift() ?? [], ...(offline ? { offlineAt: new Date().toISOString() } : {}) }));
  const clock = {
    now: () => performance.now() * SPEED,
    wallNow: Date.now,
    setTimeout: (fn, ms) => setTimeout(fn, ms / SPEED),
    clearTimeout,
  };
  const relay = createRelayServer(
    { broadcasterKey: KEY, port, host: '127.0.0.1', allowedOrigin: origin, trustFlyClientIp: false, youtubeApiKey: 'dummy-youtube-api-key-for-smoke' },
    { clock, fetchImpl, logger: { info() {}, error() {} } },
  );
  await relay.listen();
  let browser;
  let broadcaster;
  const errors = [];
  const external = [];
  const referers = [];

  try {
    broadcaster = new AppWebSocket(`ws://127.0.0.1:${port}/ws/broadcaster`, { headers: { Authorization: `Bearer ${KEY}` } });
    const messages = [];
    broadcaster.on('message', data => messages.push(JSON.parse(data.toString())));
    await until(() => messages.length === 1);
    broadcaster.send(JSON.stringify({ type: 'createRoom' }));
    await until(() => messages.some(m => m.type === 'room'));
    const { roomId } = messages.find(m => m.type === 'room');

    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: PHONE, colorScheme: 'light' });
    await context.route(target => new URL(target).origin !== origin, route => {
      const target = new URL(route.request().url());
      if (target.hostname === 'www.youtube-nocookie.com') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
      if (target.hostname === 'yt3.ggpht.com') {
        referers.push(route.request().headers().referer);
        return target.pathname === '/ok'
          ? route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#8ab"/></svg>' })
          : route.fulfill({ status: 404, body: '' });
      }
      external.push(target.href);
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (/Content Security Policy/i.test(message.text())) errors.push(message.text()); });
    await page.goto(`${origin}/r/${roomId}`);

    const empty = page.locator('#chat-empty');
    const items = page.locator('.chat-item');
    const button = page.locator('#chat-new');
    const scroller = page.locator('#chat-scroll');
    const atBottom = () => scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 2);
    const shot = name => page.screenshot({ path: path.join(output, `chat-${name}.png`), animations: 'disabled' });

    await until(async () => await empty.textContent() === '配信の映像が指定されると、チャットが表示されます。');

    // 名前と本文は文字として出し、アイコンが読めなければ頭文字にする
    pages.push([
      comment('a', '<img src=x onerror="window.injected=1"><b>太字</b>', { name: '<script>window.injected=1</script>' }),
      comment('b', 'こんにちは', { name: '佐藤', avatar: 'https://yt3.ggpht.com/missing' }),
      comment('c', '別の場所のアイコン', { name: '鈴木', avatar: 'https://example.com/x' }),
    ]);
    broadcaster.send(JSON.stringify({ type: 'setVideo', videoId: VIDEO }));
    await until(async () => await items.count() === 3);
    assert.equal(await empty.isHidden(), true);
    assert.equal(await items.nth(0).locator('.chat-text').textContent(), '<img src=x onerror="window.injected=1"><b>太字</b>');
    assert.equal(await page.locator('.chat-list b, .chat-list script, .chat-text img').count(), 0);
    assert.equal(await page.evaluate(() => window.injected), undefined);
    await until(async () => await items.nth(1).locator('img').evaluateAll(list => list.every(img => img.hidden || !img.isConnected)));
    assert.match(await items.nth(1).locator('.chat-avatar').textContent(), /佐/);
    assert.equal(await items.nth(2).locator('img').count(), 0);
    await until(() => referers.length >= 2);
    assert.equal(referers.every(value => value === undefined), true);
    await shot('phone-few');

    // 最下部を見ている間は、自動で追いかける
    pages.push(Array.from({ length: 40 }, (_, i) => comment(`m${i}`, `コメント ${i} 本文が少し長めの行です`)));
    await until(async () => await items.count() === 43);
    await until(atBottom);
    assert.equal(await button.isHidden(), true);

    // さかのぼっている間は位置を動かさず、新しい件数を出す
    await scroller.evaluate(el => { el.scrollTop = el.scrollHeight / 2; });
    await wait(100);
    const anchor = () => scroller.evaluate(el => {
      const top = el.getBoundingClientRect().top;
      const item = [...el.querySelectorAll('.chat-item')].find(li => li.getBoundingClientRect().bottom > top + 1);
      return { text: item.querySelector('.chat-text').textContent, offset: Math.round(item.getBoundingClientRect().top - top) };
    });
    const reading = await anchor();
    pages.push([comment('n1', '新着1'), comment('n2', '新着2')]);
    await until(async () => await items.count() === 45);
    assert.deepEqual(await anchor(), reading);
    assert.equal(await button.textContent(), '新しいコメント 2 件');
    assert.equal(await page.locator('#chat-announce').textContent(), '新しいコメントがあります。');
    await shot('phone-scrolled');

    // 読んでいる位置より上が削除されても、位置はずれない
    pages.push([deleted('m0'), deleted('m1'), deleted('n1')]);
    await until(async () => await items.count() === 42);
    assert.deepEqual(await anchor(), reading);
    assert.equal(await button.textContent(), '新しいコメント 1 件');

    // ボタンで最下部へ移り、ボタンは消える
    await button.click();
    await until(atBottom);
    await until(() => button.isHidden());

    // 一覧はキーボードでスクロールできる
    await scroller.focus();
    const before = await scroller.evaluate(el => el.scrollTop);
    await page.keyboard.press('PageUp');
    await until(async () => await scroller.evaluate(el => el.scrollTop) < before);

    for (const [name, size] of [['pc', { width: 1280, height: 720 }], ['landscape', { width: 844, height: 390 }], ['phone-320', { width: 320, height: 568 }]]) {
      await page.setViewportSize(size);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, name);
      await shot(name);
    }
    await page.setViewportSize(PHONE);
    await page.emulateMedia({ colorScheme: 'dark' });
    await shot('phone-dark');

    // 再読み込みしても、二重に出ず、削除したコメントは残らない
    await page.reload();
    await until(async () => await items.count() === 42);
    assert.equal(await page.locator('.chat-text', { hasText: '新着1' }).count(), 0);

    offline = true;
    await until(async () => await page.locator('#band-text').textContent() === '配信は終了しました。コメントとリアクションの受付も終了しています。');
    assert.equal(await page.locator('#pill-text').textContent(), '配信終了');
    assert.equal(await items.count(), 42);
    await shot('phone-ended');

    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log('chat smoke: OK');
  } finally {
    broadcaster?.close();
    await browser?.close();
    await relay.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
