// 中継サーバー経由のコメント取得を、実際の Electron で確かめる。事前に npm ci --prefix server が必要。
// YouTube の API は偽物に差し替える。
const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRelayServer } = require('../server/src/server.cjs');

const KEY = 'dummy-broadcaster-key-for-source-test-0001';
const SPEED = 20;

(async () => {
  const root = path.join(__dirname, '..');
  const output = process.env.VK_LIVE_COMMENTS_SCREENSHOTS || path.join(root, 'artifacts');
  await fs.mkdir(output, { recursive: true });
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-source-smoke-'));
  const pages = [];
  const fetchImpl = async url => new Response(JSON.stringify(url.pathname.endsWith('/videos')
    ? { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] }
    : { nextPageToken: 't', items: pages.shift() ?? [] }));
  // 10秒の取得間隔を待たずに確かめるため、サーバーの時計を速める
  const clock = { now: () => performance.now() * SPEED, wallNow: Date.now, setTimeout: (fn, ms) => setTimeout(fn, ms / SPEED), clearTimeout };
  const relay = createRelayServer(
    { broadcasterKey: KEY, port: 0, host: '127.0.0.1', allowedOrigin: 'https://live.example.test', trustFlyClientIp: false, youtubeApiKey: 'dummy-youtube-api-key-for-smoke' },
    { clock, fetchImpl, logger: { info() {}, error() {} } },
  );
  const { port } = await relay.listen();
  let app;
  try {
    app = await electron.launch({ args: [root, '--smoke-test'], env: { ...process.env, VK_LIVE_COMMENTS_TEST_DATA: profile } });
    const page = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    await page.waitForSelector('#relay-form');
    const overlay = app.windows().find(p => p.url().endsWith('overlay.html'));
    const text = (selector, value) => page.waitForFunction(([selector, value]) => document.querySelector(selector).textContent === value, [selector, value], { timeout: 15000 });
    const count = value => page.waitForFunction(value => document.querySelectorAll('.comment-item').length === value, value, { timeout: 15000 });
    const comment = (id, body) => ({
      id,
      snippet: { type: 'textMessageEvent', displayMessage: body, publishedAt: new Date().toISOString(), authorChannelId: `UC-${id}` },
      authorDetails: { displayName: `視聴者 ${id}`, profileImageUrl: '' },
    });

    await page.evaluate(() => window.liveComments.setReviewSeconds(0));
    assert.equal(await page.locator('#source-lock').isHidden(), true);
    await page.locator('#relay-url').fill(`ws://127.0.0.1:${port}`);
    await page.locator('#relay-key').fill(KEY);
    await page.locator('#relay-connect').click();
    await text('#connection-status', '配信未指定');
    assert.equal(await page.locator('#source-lock').isVisible(), true);
    assert.equal(await page.locator('#connect').isDisabled(), true);
    const refused = await page.evaluate(() => window.liveComments.connect({ url: 'https://youtu.be/dQw4w9WgXcQ', key: 'test-key' }));
    assert.equal(refused.ok, false);

    pages.push([comment('a', 'ひとつ目'), comment('b', 'ふたつ目')]);
    await page.locator('#viewer-video').fill('https://youtu.be/dQw4w9WgXcQ');
    await page.locator('#apply-video').click();
    await count(2);
    await text('#connection-status', '中継で受信中');
    await overlay.waitForFunction(() => document.getElementById('message').textContent === 'ひとつ目', null, { timeout: 15000 });
    await page.locator('#connection-status').scrollIntoViewIfNeeded();
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.connection-section:not(.viewer-section)').screenshot({ path: path.join(output, `manager-source-${theme}.png`) });
    }

    // 表示中のコメントが削除されると、一覧・プレビュー・配信画面から消え、次が表示される
    pages.push([{ id: 'd', snippet: { type: 'messageDeletedEvent', messageDeletedDetails: { deletedMessageId: 'a' } } }]);
    await count(1);
    await overlay.waitForFunction(() => document.getElementById('message').textContent !== 'ひとつ目', null, { timeout: 3000 });
    await page.waitForFunction(() => document.getElementById('preview-message')?.textContent !== 'ひとつ目', null, { timeout: 3000 });

    // 中継を切断すると直接の接続を使えるが、自動では始めない
    await page.locator('#relay-disconnect').click();
    await text('#connection-status', '未接続');
    assert.equal(await page.locator('#source-lock').isHidden(), true);
    assert.equal(await page.locator('#connect').isDisabled(), false);
    console.log('source smoke: OK');
  } finally {
    await app?.close();
    await relay.close();
    await fs.rm(profile, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
