const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
(async () => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-obs-smoke-'));
  const launch = () => electron.launch({ args: [path.join(__dirname, '..'), '--smoke-test'], env: { ...process.env, VK_LIVE_COMMENTS_TEST_DATA: profile } });
  let app = await launch();
  const nativeState = () => app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('overlay.html'));
    return { title: win.getTitle(), alwaysOnTop: win.isAlwaysOnTop(), focusable: win.isFocusable(), allSpaces: win.isVisibleOnAllWorkspaces(), throttled: win.webContents.getBackgroundThrottling() };
  });
  try {
    let page = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    const overlay = app.windows().find(p => p.url().endsWith('overlay.html'));
    await page.waitForSelector('#output-mode');
    assert.equal((await nativeState()).alwaysOnTop, true);
    await page.selectOption('#output-mode', 'obs');
    await page.waitForFunction(async () => (await window.liveComments.getState()).outputMode === 'obs');
    assert.deepEqual(await nativeState(), { title: 'VK Live Comments - コメント出力', alwaysOnTop: false, focusable: true, allSpaces: false, throttled: false });
    const rejected = await page.evaluate(() => window.liveComments.setOutputMode('unknown'));
    assert.equal(rejected.ok, false);
    await page.evaluate(async () => { await window.liveComments.setAutoDisplay(false); await window.liveComments.add({ author: 'OBS確認', text: 'キャプチャ用コメント' }); const s = await window.liveComments.getState(); await window.liveComments.select(s.comments[0].id); });
    await overlay.waitForFunction(() => document.getElementById('name').textContent === 'OBS確認');
    assert.equal(await overlay.locator('.stage-caption').count(), 0);
    await app.close(); app = await launch();
    page = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    await page.waitForFunction(() => document.getElementById('output-mode').value === 'obs');
    assert.equal((await nativeState()).alwaysOnTop, false);
    await page.selectOption('#output-mode', 'desktop');
    await page.waitForFunction(async () => (await window.liveComments.getState()).outputMode === 'desktop');
    const restored = await nativeState();
    assert.equal(restored.alwaysOnTop, true);
    assert.equal(restored.focusable, false);
    assert.equal(restored.allSpaces, true);
    console.log('PASS: OBS用の通常ウィンドウ・固定タイトル・コメント描画・不正設定の拒否・再起動時の復元・画面共有モードへの復帰');
  } finally { await app.close(); await fs.rm(profile, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
