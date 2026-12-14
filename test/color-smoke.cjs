const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
(async () => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-color-smoke-'));
  const launch = () => electron.launch({ args: [path.join(__dirname, '..'), '--smoke-test'], env: { ...process.env, VK_LIVE_COMMENTS_TEST_DATA: profile } });
  let app = await launch();
  try {
    let page = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    const overlay = app.windows().find(p => p.url().endsWith('overlay.html'));
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    overlay.on('pageerror', e => errors.push(e.message));
    await page.evaluate(async () => {
      await window.liveComments.setAutoDisplay(false);
      await window.liveComments.setReviewSeconds(0);
      await window.liveComments.add({ author: '色の確認', text: '名前とラインの色を変更できます。' });
      const state = await window.liveComments.getState();
      await window.liveComments.select(state.comments[0].id);
      await window.liveComments.setChatStream({ enabled: true, count: 3, position: 'top-left', fontSize: 24 });
    });
    await page.waitForFunction(() => !document.getElementById('preview-card').hidden);
    const selectedId = (await page.evaluate(() => window.liveComments.getState())).selected.id;
    const before = await overlay.locator('#name').evaluate(el => getComputedStyle(el).color);
    await page.locator('#accent-color').evaluate(el => { el.value = '#8250db'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    assert.notEqual(await page.locator('#preview-name').evaluate(el => getComputedStyle(el).color), before);
    assert.equal(await overlay.locator('#name').evaluate(el => getComputedStyle(el).color), before);
    await page.locator('#save-color').click();
    await page.waitForFunction(() => document.getElementById('color-status').textContent === '保存しました');
    await overlay.waitForFunction(() => document.documentElement.style.getPropertyValue('--comment-accent') !== '#96e7c5');
    const expected = await page.locator('#preview-name').evaluate(el => getComputedStyle(el).color);
    assert.equal(await overlay.locator('#name').evaluate(el => getComputedStyle(el).color), expected);
    assert.equal(await overlay.locator('.stream-name').first().evaluate(el => getComputedStyle(el).color), expected);
    for (const [surface, selector] of [[page, '#preview-card'], [page, '#preview-stream .stream-card'], [overlay, '#card'], [overlay, '.stream-card']]) {
      assert.equal(await surface.locator(selector).first().evaluate(el => getComputedStyle(el).borderLeftColor), 'rgb(130, 80, 219)');
    }
    assert.equal((await page.evaluate(() => window.liveComments.getState())).selected.id, selectedId);
    assert.equal((await page.evaluate(() => window.liveComments.setAccentColor('red'))).ok, false);
    assert.equal((await page.evaluate(() => window.liveComments.getState())).accentColor, '#8250db');
    await page.locator('#color-form').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(__dirname, '..', 'artifacts', 'color-settings.png') });
    assert.deepEqual(errors, []);
    await app.close(); app = await launch();
    page = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    await page.waitForFunction(() => document.getElementById('accent-color').value === '#8250db');
    await page.locator('#reset-color').click();
    await page.waitForFunction(() => document.getElementById('accent-color').value === '#96e7c5');
    assert.equal((await page.evaluate(() => window.liveComments.getState())).accentColor, '#96e7c5');
    console.log('PASS: 色のプレビュー・保存後の配信反映・ストリームの共通配色・表示中コメント維持・不正色拒否・再起動時の復元・初期色へのリセット');
  } finally { await app.close(); await fs.rm(profile, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
