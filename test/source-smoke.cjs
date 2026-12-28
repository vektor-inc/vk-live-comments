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
  const others = [];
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

    // 自動表示は10秒で切り替わるため、手動で選んで固定するまでは自動で出さない
    await page.evaluate(() => window.liveComments.setReviewSeconds(300));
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
    await page.locator('#connection-status').scrollIntoViewIfNeeded();
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.connection-section:not(.viewer-section)').screenshot({ path: path.join(output, `manager-source-${theme}.png`) });
    }

    // 表示中のコメントが削除されると、一覧・プレビュー・配信画面から消え、次が表示される
    const screens = [[overlay, 'message'], [page, 'preview-text']];
    await page.locator('.comment-item', { hasText: 'ひとつ目' }).click();
    for (const [target, id] of screens) {
      await target.waitForFunction(id => document.getElementById(id).textContent === 'ひとつ目', id, { timeout: 15000 });
    }
    await page.evaluate(() => window.liveComments.setReviewSeconds(0));
    // 次の表示も10秒で終わるため、削除を送る前から、表示の移り変わりを記録する
    for (const [target, id] of screens) {
      await target.evaluate(id => {
        const element = document.getElementById(id);
        window.shownTexts = [];
        new MutationObserver(() => window.shownTexts.push(element.textContent)).observe(element, { childList: true, characterData: true, subtree: true });
      }, id);
    }
    pages.push([{ id: 'd', snippet: { type: 'messageDeletedEvent', messageDeletedDetails: { deletedMessageId: 'a' } } }]);
    await count(1);
    assert.match(await page.locator('.comment-item').textContent(), /ふたつ目/);
    for (const [target] of screens) {
      await target.waitForFunction(() => window.shownTexts.includes('ふたつ目'), null, { timeout: 15000 });
    }

    // 「視聴者ページの設定へ」は、受信中は「切断」、映像が未指定なら映像の欄へ移る
    const focusedFromSource = async () => {
      await page.locator('#open-source-settings').click();
      return page.evaluate(() => document.activeElement.id);
    };
    assert.equal(await focusedFromSource(), 'relay-disconnect');
    assert.equal(await page.locator('#relay-disconnect').getAttribute('aria-describedby'), 'relay-disconnect-help');

    // 映像を指定している間は、ボタンの直下で、変える前に予告する
    const videoHelp = async () => [await page.locator('#apply-video-help').isVisible(), await page.locator('#apply-video').getAttribute('aria-describedby')];
    // 案内の文は非表示の間も入っているため、表示されるまで待つ
    await page.locator('#apply-video-help').waitFor();
    await text('#apply-video-help', '映像を変えるか消すと、前の映像のコメントは一覧と配信画面から外れます。');
    assert.deepEqual(await videoHelp(), [true, 'apply-video-help']);
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.viewer-section').screenshot({ path: path.join(output, `manager-video-help-${theme}.png`) });
    }
    await page.emulateMedia({ colorScheme: 'light' });
    const fullSize = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await page.setViewportSize({ width: 400, height: 800 });
    await page.locator('.viewer-section').screenshot({ path: path.join(output, 'manager-video-help-narrow.png') });
    await page.setViewportSize(fullSize);

    // 映像を変えると前の映像のコメントを外し、戻すと直近の一覧が届き直す
    const removedNote = '前の映像のコメントは、一覧と配信画面から外しました。';
    await page.locator('#viewer-video').fill('https://youtu.be/abcdefghijk');
    await page.locator('#apply-video').click();
    await count(0);
    await text('#viewer-video-message', `視聴者ページに反映しました。${removedNote}`);
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.viewer-section').screenshot({ path: path.join(output, `manager-video-switched-${theme}.png`) });
    }
    await page.locator('#viewer-video').fill('');
    await page.locator('#apply-video').click();
    await text('#connection-status', '配信未指定');
    await text('#viewer-video-message', '視聴者ページの映像を消しました。');
    assert.deepEqual(await videoHelp(), [false, null]);
    assert.equal(await focusedFromSource(), 'viewer-video');
    await page.locator('#viewer-video').fill('https://youtu.be/dQw4w9WgXcQ');
    await page.locator('#apply-video').click();
    await count(1);
    await text('#viewer-video-message', '視聴者ページに反映しました。');

    // 切り替え先の手元のコメントを外した結果の文。直接取得の分は用意できないため、指定の返事を差し替える
    const replacedNote = '受け取り済みのコメントは、中継サーバーから届く直近のコメントに入れ替えます。固定表示は戻りません。';
    for (const [name, removed] of [['replaced', false], ['removed-replaced', true]]) {
      await app.evaluate(({ ipcMain }, removed) => {
        globalThis.videoHandler ??= ipcMain._invokeHandlers.get('viewer-video');
        ipcMain.removeHandler('viewer-video');
        ipcMain.handle('viewer-video', () => ({ ok: true, videoId: 'dQw4w9WgXcQ', removed, replaced: true }));
      }, removed);
      await page.locator('#apply-video').click();
      await text('#viewer-video-message', `視聴者ページに反映しました。${removed ? removedNote : ''}${replacedNote}`);
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator('.viewer-section').screenshot({ path: path.join(output, `manager-video-${name}-${theme}.png`) });
      }
      await page.setViewportSize({ width: 400, height: 800 });
      await page.locator('.viewer-section').screenshot({ path: path.join(output, `manager-video-${name}-narrow.png`) });
      await page.setViewportSize(fullSize);
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('viewer-video');
      ipcMain.handle('viewer-video', globalThis.videoHandler);
    });

    // 切断で起きることは、接続している間だけボタンの下に出す
    await page.locator('#relay-disconnect-help').waitFor();
    await text('#relay-disconnect-help', '切断すると、中継サーバー経由のコメントは一覧と配信画面から外れます。');
    assert.equal(await page.locator('#relay-disconnect-help').isVisible(), true);
    const viewerSection = async name => {
      await page.locator('#relay-disconnect').scrollIntoViewIfNeeded();
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator('.viewer-section').screenshot({ path: path.join(output, `manager-disconnect-${name}-${theme}.png`) });
      }
      const size = page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      await page.setViewportSize({ width: 400, height: 800 });
      await page.locator('.viewer-section').screenshot({ path: path.join(output, `manager-disconnect-${name}-narrow.png`) });
      await page.setViewportSize(size);
    };
    await viewerSection('before');

    // 切断で消えることを確かめるため、先に1件を表示する。手動で選んだコメントは時間では消えない
    // 「動きを減らす」設定ではフェードしないため、テストを動かす環境の設定によらず、フェードする状態にそろえる
    await overlay.emulateMedia({ reducedMotion: 'no-preference' });
    await page.locator('.comment-item', { hasText: 'ふたつ目' }).click();
    await overlay.waitForFunction(() => document.getElementById('message').textContent === 'ふたつ目', null, { timeout: 15000 });
    await overlay.locator('#card').waitFor();
    // この後にフェードを始めたかを記録する
    await overlay.locator('#card').evaluate(card => {
      window.faded = false;
      card.animate = (...args) => {
        window.faded = true;
        return Element.prototype.animate.apply(card, args);
      };
    });

    // 中継を切断すると直接の接続を使えるが、自動では始めない
    await page.locator('#relay-disconnect').click();
    await text('#connection-status', '未接続');
    await text('#relay-message', '切断しました。中継サーバー経由のコメントは、一覧と配信画面から外しました。30分以内に接続し直すと、同じ公開 URL を使えて、直近のコメントも戻ります。');
    await count(0);
    assert.equal(await page.locator('#relay-disconnect-help').isHidden(), true);
    // 配信画面は、フェードを待たずに消す
    await overlay.locator('#card').waitFor({ state: 'hidden' });
    assert.equal(await overlay.evaluate(() => window.faded), false);
    await viewerSection('after');
    assert.equal(await page.locator('#source-lock').isHidden(), true);
    assert.equal(await page.locator('#connect').isDisabled(), false);
    // 利用枠を超えた場合と、中継サーバーに API キーが無い場合の案内
    for (const [name, youtubeApiKey] of [['quota', 'dummy-youtube-api-key-for-smoke'], ['no-key', '']]) {
      const other = createRelayServer(
        { broadcasterKey: KEY, port: 0, host: '127.0.0.1', allowedOrigin: 'https://live.example.test', trustFlyClientIp: false, youtubeApiKey },
        { clock, fetchImpl: async () => new Response(JSON.stringify({ error: { errors: [{ reason: 'quotaExceeded' }] } }), { status: 403 }), logger: { info() {}, error() {} } },
      );
      others.push(other);
      const address = await other.listen();
      await page.locator('#relay-url').fill(`ws://127.0.0.1:${address.port}`);
      await page.locator('#relay-key').fill(KEY);
      await page.locator('#relay-connect').click();
      if (name === 'quota') {
        // 欄に残っている配信は、新しい部屋へ自動で反映される
        await text('#connection-status', '取得停止');
        await text('#connection-message', 'YouTube API の利用枠を使い切りました。利用枠は日本時間の 17 時（夏時間は 16 時）に戻ります。それまでは YouTube でコメントを確認してください。取得は 15 分ごとに自動で試し直します。');
        await page.locator('#connection-message').waitFor({ state: 'visible', timeout: 15000 });
        // 案内の文は非表示の間も入っているため、表示も確かめる
        assert.equal(await page.locator('#source-lock .help').isVisible(), true);
        assert.equal(await page.locator('#source-lock .help').textContent(), '中継サーバーに接続している間は、YouTube への直接の接続は使えません。直接取得するには、「視聴者ページ」の「切断」を押してください。切断している間は、視聴者のリアクションを受け付けません。');
        assert.equal(await page.locator('#relay-no-chat').isHidden(), true);
      } else {
        await text('#relay-no-chat', '接続中の中継サーバーはチャットを取得しないため、視聴者ページにコメントは表示されません。表示するには、中継サーバーの環境変数 YOUTUBE_API_KEY を設定して起動し直し、接続し直してください。この一覧には「YouTubeに接続」でコメントを取り込めます。');
        assert.equal(await page.locator('#relay-no-chat').isVisible(), true);
        assert.equal(await page.locator('#relay-no-chat').getAttribute('role'), 'status');
        assert.equal(await page.locator('#source-lock').isHidden(), true);
      }
      await page.locator('#connection-status').scrollIntoViewIfNeeded();
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator('.connection-section:not(.viewer-section)').screenshot({ path: path.join(output, `manager-source-${name}-${theme}.png`) });
      }
      await page.locator('#relay-disconnect').click();
      await text('#connection-status', '未接続');
      assert.equal(await page.locator('#relay-no-chat').isHidden(), true);
    }
    console.log('source smoke: OK');
  } finally {
    await app?.close();
    await relay.close();
    for (const other of others) await other.close();
    await fs.rm(profile, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
