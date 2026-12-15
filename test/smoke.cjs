const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

(async () => {
  // 実際のElectronを起動し、ウィンドウを表示せずIPCと画面の反映を検証する。
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-smoke-profile-'));
  const launch = () => electron.launch({ args: [path.join(__dirname, '..'), '--smoke-test'], env: { ...process.env, VK_LIVE_COMMENTS_TEST_DATA: profile } });
  let app = await launch();
  try {
    const page = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    await page.waitForSelector('#demo');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.locator('#demo').click();
    await page.waitForFunction(() => document.querySelectorAll('.comment-item').length === 5);
    await page.locator('.comment-item').first().click();
    await page.waitForFunction(() => document.getElementById('visible-status').textContent === '表示中');
    const overlay = app.windows().find(p => p.url().endsWith('overlay.html'));
    await overlay.emulateMedia({ reducedMotion: 'no-preference' });
    await overlay.waitForFunction(() => !document.getElementById('card').hidden);
    assert.equal(await overlay.locator('#name').textContent(), '山田 はるか');
    // 同じコメントの再クリックで消え、再度クリックすれば表示できる。
    await page.locator('.comment-item').first().click();
    await overlay.waitForFunction(() => document.getElementById('card').hidden);
    assert.equal(await page.locator('.comment-item').first().getAttribute('aria-pressed'), 'false');
    await page.locator('.comment-item').first().click();
    await overlay.waitForFunction(() => !document.getElementById('card').hidden);
    const output = path.join(__dirname, '..', 'artifacts');
    await fs.mkdir(output, { recursive: true });
    await page.locator('.comment-item').nth(2).click();
    await overlay.waitForFunction(() => document.getElementById('name').textContent === '佐藤 みき');
    await page.waitForFunction(() => document.getElementById('preview-name').textContent === '佐藤 みき');
    // 画像未設定のコメントは、一覧・プレビュー・配信画面とも頭文字になる。
    assert.equal(await page.locator('.comment-item').nth(2).locator('.avatar').textContent(), '佐');
    assert.equal(await page.locator('#preview-avatar').textContent(), '佐');
    assert.equal(await overlay.locator('#avatar').textContent(), '佐');
    // 外部通信を行わず、YouTubeの画像URLを模した応答で画像読込を確認する。
    const avatarUrl = 'https://yt3.ggpht.com/avatar-test';
    const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="88" height="88"><rect width="88" height="88" fill="#aecde5"/><circle cx="44" cy="40" r="22" fill="#e8b486"/><path d="M12 88 Q12 58 44 58 Q76 58 76 88" fill="#45647c"/><circle cx="36" cy="38" r="2"/><circle cx="52" cy="38" r="2"/></svg>';
    for (const target of [page, overlay]) {
      await target.route(avatarUrl, route => route.fulfill({ contentType: 'image/svg+xml', body: picture }));
      await target.route('https://yt3.ggpht.com/avatar-missing', route => route.fulfill({ status: 404, body: '' }));
    }
    const avatarState = await page.evaluate(() => window.liveComments.getState());
    avatarState.comments[2].avatarUrl = avatarUrl;
    avatarState.selected = avatarState.comments[2];
    const deliver = state => app.evaluate(({ BrowserWindow }, state) => {
      BrowserWindow.getAllWindows().find(w => w.getTitle() === 'VK Live Comments').webContents.send('state', state);
      BrowserWindow.getAllWindows().find(w => w.getTitle() === 'VK Live Comments - コメント出力').webContents.send('overlay', { selected: state.selected, fontSize: state.fontSize, blockedIds: state.comments.filter(c => c.blocked).map(c => c.id), entranceEffect: state.entranceEffect });
    }, state);
    await deliver(avatarState);
    await page.waitForFunction(() => document.querySelector('#preview-avatar img')?.naturalWidth > 0 && !document.querySelector('#preview-avatar img').hidden);
    await page.waitForFunction(() => document.querySelector('.comment-item[aria-pressed="true"] .avatar img')?.naturalWidth > 0);
    await overlay.waitForFunction(() => document.querySelector('#avatar img')?.naturalWidth > 0 && !document.querySelector('#avatar img').hidden);
    await page.evaluate(() => { document.getElementById('comments').scrollTop = 0; });
    for (const theme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.screenshot({ path: path.join(output, `manager-${theme}.png`), fullPage: true });
    }
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({ path: path.join(output, 'manager.png'), fullPage: true });
    await overlay.screenshot({ path: path.join(output, 'overlay.png'), omitBackground: true });
    avatarState.comments[2].avatarUrl = 'https://yt3.ggpht.com/avatar-missing';
    await deliver(avatarState);
    await page.waitForFunction(() => !document.querySelector('#preview-avatar img'));
    await overlay.waitForFunction(() => !document.querySelector('#avatar img'));
    assert.equal(await overlay.locator('#avatar').textContent(), '佐');
    // URL偽装やスクリプトをアイコンとして使用しない。
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'https://ggpht.com.evil.example/icon.png', 'http://yt3.ggpht.com/icon.png']) {
      assert.equal(await page.evaluate(url => window.commentAvatar.imageUrl(url), bad), '');
    }
    // フェードの中間点でも本文を保持し、アニメーション完了時に消去する。
    await deliver({ ...avatarState, selected: null });
    for (const [target, selector] of [[page, '#preview-card'], [overlay, '#card']]) {
      await target.waitForFunction(selector => document.querySelector(selector).getAnimations().length > 0, selector);
      const opacity = await target.locator(selector).evaluate(el => {
        const animation = el.getAnimations()[0];
        animation.pause();
        animation.currentTime = 150;
        return Number(getComputedStyle(el).opacity);
      });
      assert.ok(opacity > 0 && opacity < 1);
      assert.equal(await target.locator(selector).evaluate(el => el.hidden), false);
      await target.locator(selector).evaluate(el => el.getAnimations()[0].finish());
      await target.waitForFunction(selector => document.querySelector(selector).hidden, selector);
    }
    // 切り替え中に次のコメントが来ても、古い完了処理で新しい表示を消さない。
    await deliver(avatarState);
    const newer = { ...avatarState.selected, id: 'fade-newer', author: '切り替え先' };
    await deliver({ ...avatarState, selected: newer });
    await overlay.waitForFunction(() => document.getElementById('card').getAnimations().length > 0);
    await overlay.locator('#card').evaluate(el => el.getAnimations()[0].pause());
    const latest = { ...newer, id: 'fade-latest', author: '最新のコメント' };
    await deliver({ ...avatarState, selected: latest });
    await overlay.locator('#card').evaluate(el => el.getAnimations()[0].finish());
    await overlay.waitForFunction(() => document.getElementById('name').textContent === '最新のコメント');
    await page.waitForFunction(() => document.getElementById('preview-name').textContent === '最新のコメント');
    // 非表示にしたコメントは、フェード中であっても即時に消す。
    await deliver({ ...avatarState, selected: null });
    await overlay.waitForFunction(() => document.getElementById('card').getAnimations().length > 0);
    await overlay.locator('#card').evaluate(el => el.getAnimations()[0].pause());
    await deliver({ ...avatarState, selected: null, comments: [...avatarState.comments, { ...latest, blocked: true }] });
    await overlay.waitForFunction(() => document.getElementById('card').hidden);
    assert.equal(await overlay.locator('#card').evaluate(el => el.getAnimations().length), 0);
    // 選択した入場エフェクトの方向を確認し、同じコメントでは再生し直さない。
    for (const effect of ['slide-up', 'slide-left', 'fade']) {
      await page.locator('#entrance-effect').selectOption(effect);
      await page.waitForFunction(() => !document.getElementById('entrance-effect').disabled);
      await page.waitForFunction(async effect => (await window.liveComments.getState()).entranceEffect === effect, effect);
      await deliver({ ...avatarState, selected: null, entranceEffect: effect });
      await overlay.waitForFunction(() => document.getElementById('card').hidden);
      const comment = { ...avatarState.selected, id: `effect-${effect}`, author: 'エフェクト確認' };
      const effectState = { ...avatarState, selected: comment, entranceEffect: effect };
      await deliver(effectState);
      await overlay.waitForFunction(() => document.getElementById('card').getAnimations().length > 0);
      const firstFrame = await overlay.locator('#card').evaluate(el => {
        const animation = el.getAnimations()[0];
        animation.pause();
        animation.id = 'entrance-once';
        return animation.effect.getKeyframes()[0];
      });
      if (effect === 'slide-up') assert.match(firstFrame.transform, /translateY\(36px\)/);
      if (effect === 'slide-left') assert.match(firstFrame.transform, /translateX\(-72px\)/);
      assert.equal(Number(firstFrame.opacity), 0);
      await deliver(effectState);
      assert.equal(await overlay.locator('#card').evaluate(el => el.getAnimations()[0]?.id), 'entrance-once');
      await overlay.locator('#card').evaluate(el => el.getAnimations()[0].finish());
    }
    await page.locator('#entrance-effect').selectOption('none');
    await page.waitForFunction(() => !document.getElementById('entrance-effect').disabled);
    // 外部コメントをHTMLとして解釈せず、文字として表示する。
    await page.locator('#author').fill('テスト');
    await page.locator('#text').fill('<img src=x onerror=alert(1)>');
    await page.locator('#manual-form button').click();
    await page.waitForFunction(() => document.querySelectorAll('.comment-item').length === 6);
    await page.locator('.comment-item').last().click();
    await overlay.waitForFunction(() => document.getElementById('message').textContent.includes('<img'));
    assert.equal(await overlay.locator('img').count(), 0);
    await page.locator('#hide').click();
    await overlay.waitForFunction(() => document.getElementById('card').hidden);
    await page.locator('#search').fill('存在しない検索');
    assert.equal(await page.locator('.comment-item').count(), 0);
    await page.locator('#search').fill('');
    await page.locator('.comment-item').nth(2).click();
    // ディスプレイ選択と文字サイズ変更も、表示ウィンドウへ渡ることを確認する。
    await page.locator('#font-size').fill('40');
    await overlay.waitForFunction(() => document.getElementById('message').style.fontSize === '40px');
    const native = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(w => w.getTitle() === 'VK Live Comments - コメント出力');
      return { top: win.isAlwaysOnTop(), focusable: win.isFocusable(), bounds: win.getBounds() };
    });
    assert.equal(native.top, true);
    assert.equal(native.focusable, false);
    await page.locator('#text').fill('長いコメントの表示確認です。'.repeat(30));
    await page.locator('#manual-form button').click();
    await page.waitForFunction(() => document.querySelectorAll('.comment-item').length === 7);
    await page.locator('.comment-item').last().click();
    await overlay.waitForFunction(() => document.getElementById('message').textContent.startsWith('長いコメント'));
    assert.equal(await overlay.locator('#message').evaluate(el => el.scrollHeight <= el.clientHeight), true);
    await page.keyboard.press('Escape');
    await overlay.waitForFunction(() => document.getElementById('card').hidden);
    const firstDisplay = await page.locator('#display option').first().getAttribute('value');
    await page.locator('#display').selectOption(firstDisplay);
    await page.locator('#video-url').fill('invalid');
    await page.locator('#api-key').fill('test-key');
    await page.locator('#connect').click();
    await page.waitForFunction(() => !document.getElementById('notice').hidden);
    assert.match(await page.locator('#notice').textContent(), /配信URL/);
    assert.equal(await page.locator('#api-key').inputValue(), '');
    // 自動表示の確認時間中に、問題のあるコメントだけを止める。
    await page.locator('#auto-display').check();
    await page.locator('#author').fill('自動表示テスト');
    await page.locator('#text').fill('このコメントは自動で表示されます');
    await page.locator('#manual-form button').click();
    await page.waitForFunction(() => document.querySelectorAll('.comment-item').length === 8);
    await page.locator('#author').fill('停止テスト');
    await page.locator('#text').fill('このコメントは配信しません');
    await page.locator('#manual-form button').click();
    await page.waitForFunction(() => document.querySelectorAll('.comment-item').length === 9);
    await page.getByRole('switch', { name: '停止テストのコメントを配信に出す', exact: true }).uncheck();
    await page.waitForFunction(() => document.querySelector('.comment-row:last-child .queue-status').textContent === '非表示');
    assert.equal(await page.locator('.comment-item').last().isEnabled(), false);
    assert.equal(await page.locator('.comment-item').nth(7).locator('.new-badge').textContent(), '新着');
    await page.screenshot({ path: path.join(output, 'moderation.png'), fullPage: true });
    await overlay.waitForFunction(() => document.getElementById('name').textContent === '自動表示テスト', { timeout: 15000 });
    await page.waitForFunction(() => !document.querySelectorAll('.comment-item')[7].querySelector('.new-badge'));
    await page.getByRole('switch', { name: '自動表示テストのコメントを配信に出す', exact: true }).uncheck();
    await overlay.waitForFunction(() => document.getElementById('card').hidden);
    await page.locator('#auto-display').uncheck();
    // 設定した秒数で自動表示され、保存した値が再起動しても維持される。
    await page.locator('#review-seconds').fill('1');
    await page.locator('#save-delay').click();
    await page.waitForFunction(() => document.getElementById('delay-status').textContent === '現在 1秒');
    await page.locator('#auto-display').check();
    await page.locator('#author').fill('待ち時間テスト');
    await page.locator('#text').fill('設定した1秒後に表示します');
    await page.locator('#manual-form button').click();
    await overlay.waitForFunction(() => document.getElementById('name').textContent === '待ち時間テスト', null, { timeout: 5000 });
    await page.locator('#hide').click();
    await page.locator('#review-seconds').fill('30');
    await page.locator('#save-delay').click();
    await page.waitForFunction(() => document.getElementById('delay-status').textContent === '現在 30秒');
    await page.locator('#entrance-effect').selectOption('slide-up');
    await page.waitForFunction(() => !document.getElementById('entrance-effect').disabled);
    await page.screenshot({ path: path.join(output, 'delay-settings.png'), fullPage: true });
    // ダミーキーでMacの暗号化保存と再起動後の状態を検証する。本物の設定は触らない。
    await page.locator('#api-key').fill('test-key-only-for-smoke');
    await page.locator('#save-key').click();
    await page.waitForFunction(() => document.getElementById('key-status').textContent === '保存済み');
    await page.waitForFunction(() => !document.getElementById('api-key').disabled);
    assert.equal(await page.locator('#api-key').inputValue(), '');
    const encrypted = await fs.readFile(path.join(profile, 'youtube-api-key.enc'));
    assert.equal(encrypted.includes(Buffer.from('test-key-only-for-smoke')), false);
    assert.equal(await app.evaluate(async ({ safeStorage, app }) => {
      const fs = process.getBuiltinModule('fs/promises');
      const path = process.getBuiltinModule('path');
      const value = await safeStorage.decryptStringAsync(await fs.readFile(path.join(app.getPath('userData'), 'youtube-api-key.enc')));
      return value.result === 'test-key-only-for-smoke';
    }), true);
    assert.equal(JSON.stringify(await page.evaluate(() => window.liveComments.getState())).includes('test-key-only-for-smoke'), false);
    await app.close();
    app = await launch();
    const reopened = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    await reopened.waitForFunction(() => document.getElementById('key-status').textContent === '保存済み');
    assert.equal(await reopened.locator('#review-seconds').inputValue(), '30');
    assert.equal((await reopened.evaluate(() => window.liveComments.getState())).autoDisplay.delayMs, 30000);
    assert.equal(await reopened.locator('#entrance-effect').inputValue(), 'slide-up');
    assert.equal(await reopened.locator('#api-key').inputValue(), '');
    assert.equal(await reopened.locator('#api-key').getAttribute('required'), null);
    await reopened.locator('#delete-key').click();
    await reopened.waitForFunction(() => document.getElementById('key-status').textContent === '未保存');
    await assert.rejects(fs.stat(path.join(profile, 'youtube-api-key.enc')), { code: 'ENOENT' });
    console.log('PASS: 投稿者アイコン（一覧・プレビュー・配信画面）・画像読込失敗時の代替・不正URL拒否・既存操作一式');
    console.log('PASS: Macの暗号化保存・復号・再起動後の再利用・削除・キーを画面の状態へ含めない');
    console.log('PASS: 新着の強調・10秒後の自動表示・配信前の停止・表示中の即時停止');
    console.log('PASS: 待ち時間設定の変更・1秒後の自動表示・再起動後の設定復元');
    console.log('PASS: フェード中の本文保持・終了時の消去・連続切り替え・配信停止時の即時消去');
    console.log('PASS: 表示エフェクト3種類・重複再生の防止・再起動後の選択復元');
  } finally { await app.close(); await fs.rm(profile, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
