const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

(async () => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-layout-smoke-'));
  const launch = () => electron.launch({ args: [path.join(__dirname, '..'), '--smoke-test'], env: { ...process.env, VK_LIVE_COMMENTS_TEST_DATA: profile } });
  let app = await launch();
  try {
    const page = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    const overlay = app.windows().find(p => p.url().endsWith('overlay.html'));
    await page.locator('#edit-layout').click();
    await page.waitForFunction(() => !document.getElementById('preview-card').hidden);
    assert.equal(await overlay.locator('#card').evaluate(el => el.hidden), true);

    async function drag(locator, dx, dy = 0) {
      await locator.scrollIntoViewIfNeeded();
      const box = await locator.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 12 });
      await page.mouse.up();
      await page.waitForFunction(() => document.getElementById('layout-status').textContent === '保存しました');
    }
    const stage = await page.locator('#preview-stage').boundingBox();
    await drag(page.locator('.layout-handle-left'), stage.width * .25);
    let settings = (await page.evaluate(() => window.liveComments.getState())).commentLayout;
    assert.ok(Math.abs(settings.left - 30) < 1);
    assert.ok(Math.abs(settings.width - 65) < 1);

    // カード自体をドラッグして移動。左右の余白と下からの距離を保つ。
    await drag(page.locator('#preview-card'), -stage.width * .02, -stage.height * .08);
    await drag(page.locator('.layout-handle-right'), -stage.width * .1);
    settings = (await page.evaluate(() => window.liveComments.getState())).commentLayout;
    assert.ok(Math.abs(settings.left - 28) < 1);
    assert.ok(Math.abs(settings.width - 55) < 1);
    assert.ok(Math.abs(settings.bottom - 14) < 1);

    // キーボードでも横幅を調整できる。
    await page.locator('.layout-handle-right').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.getElementById('layout-status').textContent === '保存しました');
    const keyboardLayout = (await page.evaluate(() => window.liveComments.getState())).commentLayout;
    assert.ok(keyboardLayout.width > settings.width);

    await page.evaluate(async () => {
      await window.liveComments.setAutoDisplay(false);
      await window.liveComments.add({ author: 'レイアウト確認', text: '左側に余白を空けて、位置と横幅を自由に調整できます。' });
      const state = await window.liveComments.getState();
      await window.liveComments.select(state.comments[0].id);
    });
    await overlay.waitForFunction(() => document.getElementById('name').textContent === 'レイアウト確認');
    const live = await overlay.locator('#card').evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left / innerWidth * 100, width: rect.width / innerWidth * 100, bottom: (innerHeight - rect.bottom) / innerHeight * 100 };
    });
    for (const key of ['left', 'width', 'bottom']) assert.ok(Math.abs(live[key] - keyboardLayout[key]) < .5);
    await page.locator('.preview-stage').screenshot({ path: path.join(__dirname, '..', 'artifacts', 'comment-layout-preview.png'), animations: 'disabled' });

    // 次回起動時もドラッグ後の位置を復元する。
    await app.close();
    app = await launch();
    const reopened = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    await reopened.waitForFunction(() => Boolean(window.liveComments));
    assert.deepEqual((await reopened.evaluate(() => window.liveComments.getState())).commentLayout, keyboardLayout);
    await reopened.locator('#reset-layout').click();
    await reopened.waitForFunction(() => document.getElementById('layout-status').textContent === '保存しました');
    assert.deepEqual((await reopened.evaluate(() => window.liveComments.getState())).commentLayout, { left: 5, bottom: 6, width: 90 });
    console.log('PASS: 配信しない調整サンプル・左右リサイズ・移動・矢印キー・配信画面との一致・再起動後の復元・リセット');
  } finally { await app.close(); await fs.rm(profile, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
