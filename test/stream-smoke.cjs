const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

(async () => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-stream-smoke-'));
  const launch = () => electron.launch({ args: [path.join(__dirname, '..'), '--smoke-test'], env: { ...process.env, VK_LIVE_COMMENTS_TEST_DATA: profile } });
  let app = await launch();
  try {
    const page = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    const overlay = app.windows().find(p => p.url().endsWith('overlay.html'));
    await page.waitForFunction(() => Boolean(window.liveComments));
    await page.evaluate(async () => {
      await window.liveComments.setAutoDisplay(false);
      await window.liveComments.setReviewSeconds(1);
      for (const author of ['ストリームA', 'ストリームB', 'ストリームC']) {
        await window.liveComments.add({ author, text: `${author}からのコメントです。` });
      }
    });
    await page.locator('#stream-enabled').check();
    await page.locator('#stream-count').fill('2');
    await page.locator('#stream-font').fill('28');
    await page.locator('#save-stream').click();
    await overlay.waitForFunction(() => document.querySelectorAll('#chat-stream .stream-card').length === 2);
    assert.deepEqual(await overlay.locator('.stream-name').allTextContents(), ['ストリームB', 'ストリームC']);
    await page.waitForFunction(() => document.querySelectorAll('#preview-stream .stream-card').length === 2);
    assert.equal(await overlay.locator('#card').evaluate(el => el.hidden), true);

    // 表示中の停止と、直前のコメントの補充を確認する。
    await page.getByRole('switch', { name: 'ストリームCのコメントを配信に出す', exact: true }).uncheck();
    await overlay.waitForFunction(() => document.querySelectorAll('.stream-name')[1]?.textContent === 'ストリームB');
    assert.deepEqual(await overlay.locator('.stream-name').allTextContents(), ['ストリームA', 'ストリームB']);

    // 四隅への配置と、指定した文字サイズを実際の表示ウィンドウで確認する。
    const output = path.join(__dirname, '..', 'artifacts');
    await fs.mkdir(output, { recursive: true });
    for (const position of ['top-left', 'bottom-left', 'top-right', 'bottom-right']) {
      await page.locator('#stream-position').selectOption(position);
      await page.locator('#save-stream').click();
      await overlay.waitForFunction(position => document.getElementById('chat-stream').dataset.position === position, position);
      const geometry = await overlay.locator('#chat-stream').evaluate(el => {
        const rect = el.getBoundingClientRect();
        return { left: rect.left, top: rect.top, width: innerWidth, height: innerHeight, fontSize: getComputedStyle(el).fontSize };
      });
      assert.equal(geometry.left < geometry.width / 2, position.endsWith('left'));
      assert.equal(geometry.top < geometry.height / 2, position.startsWith('top'));
      assert.equal(geometry.fontSize, '28px');
      await page.waitForFunction(position => document.getElementById('preview-stream').dataset.position === position, position);
      await page.locator('.preview-stage').screenshot({ path: path.join(output, `stream-${position}.png`), animations: 'disabled' });
    }
    await page.locator('#stream-count').fill('3');
    await page.locator('#stream-font').fill('36');
    await page.locator('#save-stream').click();
    await page.waitForFunction(async () => (await window.liveComments.getState()).chatStream.fontSize === 36);
    await page.evaluate(() => window.liveComments.add({ author: 'ストリームD', text: '<script>文字として表示</script>' }));
    await overlay.waitForFunction(() => document.querySelectorAll('#chat-stream .stream-card').length === 3);
    assert.deepEqual(await overlay.locator('.stream-name').allTextContents(), ['ストリームA', 'ストリームB', 'ストリームD']);
    assert.equal(await overlay.locator('#chat-stream script').count(), 0);
    await page.locator('#hide').click();
    await overlay.waitForFunction(() => document.getElementById('chat-stream').hidden);
    assert.equal(await page.locator('#preview-stream').evaluate(el => el.hidden), true);

    // 保存した件数・位置・文字サイズと有効設定を次回起動時に復元する。
    await app.close();
    app = await launch();
    const reopened = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    await reopened.waitForFunction(() => document.getElementById('stream-font').value === '36');
    assert.equal(await reopened.locator('#stream-count').inputValue(), '3');
    assert.equal(await reopened.locator('#stream-position').inputValue(), 'bottom-right');
    assert.equal(await reopened.locator('#stream-enabled').isChecked(), true);
    console.log('PASS: 確認時間後の新着N件・配信停止と補充・四隅の配置・文字サイズ・HTML無害化・全消去・再起動後の復元');
  } finally { await app.close(); await fs.rm(profile, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
