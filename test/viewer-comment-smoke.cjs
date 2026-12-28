// 視聴者ページのコメント投稿（Google 連携）の表示と操作を確かめる。viewer-smoke.cjs から呼ぶ。
// Google のライブラリと YouTube は偽物に差し替え、実際の通信はしない。
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRelayServer } = require('../server/src/server.cjs');

const CLIENT_ID = '1234567890-abc123def456.apps.googleusercontent.com';
const SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const VIDEO = 'dQw4w9WgXcQ';
const OTHER_VIDEO = 'abcdefghijk';
const TOKEN = 'dummy-access-token-for-smoke-test';
const NAME = 'サンプルチャンネル <img src=x>';
const PHONE = { width: 390, height: 844 };
const CANCELLED = 'Google の画面が開いたままの場合は、閉じてください。許可した場合は、Google アカウントの設定で取り消せます。';
const LONG_NAME = 'とても長いチャンネル名のサンプルです'.repeat(3) + 'abcdefghijklmnopqrstuvwxyz0123456789';

const FAKE_GIS = `
  window.gis = { requests: [], activations: [], revoked: [] };
  window.google = { accounts: { oauth2: {
    initTokenClient: (config) => ({ requestAccessToken: () => {
      window.gis.requests.push(config);
      window.gis.activations.push(navigator.userActivation.isActive);
    } }),
    hasGrantedAllScopes: (response, scope) => String(response.scope).split(' ').includes(scope),
    revoke: (token, done) => { window.gis.revoked.push(token); done({ successful: true }); },
  } } };
`;
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

module.exports = async function checkComments({ browser, output, freePort, createBroadcaster, key, until, wait }) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const relay = createRelayServer({ broadcasterKey: key, port, host: '127.0.0.1', allowedOrigin: origin, trustFlyClientIp: false, googleClientId: CLIENT_ID }, { logger: { info() {}, error() {} } });
  await relay.listen();
  const errors = [];
  const external = [];
  const contexts = [];
  const shot = (page, name) => page.screenshot({ path: path.join(output, `viewer-comment-${name}.png`), animations: 'disabled' });

  // YouTube の偽物。応答は fake の値で切り替える
  async function open(roomId, { options = {}, library = true } = {}) {
    const fake = { channel: { items: [{ id: 'UC-smoke', snippet: { title: NAME, thumbnails: { default: { url: 'https://yt3.ggpht.com/sample' } } } }] }, insert: null, posted: [], requests: [], hold: null, lookup: null };
    const context = await browser.newContext({ viewport: PHONE, ...options });
    contexts.push(context);
    await context.route(target => new URL(target).origin !== origin, async route => {
      const request = route.request();
      const target = new URL(request.url());
      const json = (status, body) => route.fulfill({ status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
      if (target.hostname === 'www.youtube-nocookie.com') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8"><body style="background:#5b6570">' });
      if (target.href === 'https://accounts.google.com/gsi/client') {
        return library ? route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: FAKE_GIS }) : route.abort();
      }
      if (target.hostname === 'yt3.ggpht.com') return route.fulfill({ contentType: 'image/png', body: PIXEL });
      if (target.href.startsWith('https://www.googleapis.com/youtube/v3/')) {
        fake.requests.push({ url: target.href, authorization: (await request.allHeaders()).authorization });
        if (target.pathname.endsWith('/channels')) return json(200, fake.channel);
        if (target.pathname.endsWith('/videos') && fake.lookup) return json(fake.lookup.status, { error: { errors: [{ reason: fake.lookup.reason }] } });
        if (target.pathname.endsWith('/videos')) return json(200, { items: [{ liveStreamingDetails: { activeLiveChatId: `chat-${target.searchParams.get('id')}` } }] });
        fake.posted.push(request.postDataJSON().snippet);
        await fake.hold;
        return fake.insert ? json(fake.insert.status, { error: { errors: [{ reason: fake.insert.reason }] } }) : json(200, {});
      }
      external.push(target.href);
      return route.abort();
    });
    const page = await context.newPage();
    const logs = [];
    const frames = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      logs.push(message.text());
      if (/Content Security Policy/i.test(message.text())) errors.push(message.text());
    });
    page.on('websocket', socket => socket.on('framesent', frame => frames.push(String(frame.payload))));
    await page.goto(`${origin}/r/${roomId}`);
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');
    return { page, fake, logs, frames };
  }

  async function room() {
    const broadcaster = await createBroadcaster(port);
    const { roomId } = await broadcaster.room({ type: 'createRoom' });
    broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    return { broadcaster, roomId };
  }

  const answer = (page, response = {}) => page.evaluate(([token, scope, extra]) => window.gis.requests.at(-1).callback({ access_token: token, expires_in: 3600, scope, ...extra }), [TOKEN, SCOPE, response]);
  const focused = page => page.evaluate(() => document.activeElement.id);
  const box = (page, selector) => page.locator(selector).evaluate(el => el.getBoundingClientRect().toJSON());
  const noHorizontalScroll = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  // 欄の中の要素が、欄とその端からはみ出さない
  const contained = page => page.evaluate(() => {
    const outer = document.getElementById('comment').getBoundingClientRect();
    return [...document.querySelectorAll('#comment :is(p, button, input, a, .comment-channel)')]
      .filter(el => el.checkVisibility())
      .every(el => {
        const rect = el.getBoundingClientRect();
        return rect.left >= outer.left - .5 && rect.right <= outer.right + .5 && el.scrollWidth <= el.clientWidth + 1;
      });
  });
  // スクロールせずに、画面の中で固定したリアクションの欄に隠れずに見える
  const inFirstView = (page, selector) => page.locator(selector).evaluate(el => {
    const rect = el.getBoundingClientRect();
    const reactions = document.querySelector('.reactions');
    const bottom = getComputedStyle(reactions).position === 'sticky' ? reactions.getBoundingClientRect().top : innerHeight;
    return rect.height > 0 && rect.top >= -.5 && rect.bottom <= bottom + .5;
  });
  // 区切り（span）の途中で折り返していない
  const unbroken = (page, selector) => page.locator(`${selector} span`).evaluateAll(spans => spans.length > 0
    && spans.every(span => span.getBoundingClientRect().height < parseFloat(getComputedStyle(span).lineHeight) * 1.5));
  const link = async (page) => {
    await page.locator('#comment-connect').click();
    await page.locator('#consent-accept').click();
    await answer(page);
    await page.locator('#comment-form').waitFor();
  };

  try {
    const main = await room();
    const { page, fake, logs, frames } = await open(main.roomId);
    const connect = page.getByRole('button', { name: /^Google で連携して ?コメントする$/ });
    const input = page.getByRole('textbox', { name: 'コメントを入力' });
    // 改行位置を決める区切りは、名前では空白になることがある
    const dialog = page.getByRole('dialog', { name: /^Google アカウントと ?連携してコメントする$/ });

    // 未連携
    assert.equal(await page.locator('#comment-message').textContent(), '視聴・チャットの閲覧・リアクションは、連携なしで使えます。');
    assert.equal(await input.isVisible(), false);
    assert.equal(await page.locator('#comment-link').getAttribute('href'), `https://www.youtube.com/watch?v=${VIDEO}`);
    await page.locator('#comment-connect[aria-disabled="false"]').waitFor();
    await shot(page, 'unlinked-phone');

    // 確認のダイアログ。閉じると連携ボタンへ戻り、Google の画面は開かない
    await connect.click();
    await dialog.waitFor();
    assert.equal(await dialog.locator('li').count(), 3);
    await shot(page, 'consent-phone');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await focused(page), 'comment-connect');
    await page.keyboard.press('Enter');
    await dialog.getByRole('button', { name: 'キャンセル' }).click();
    assert.equal(await focused(page), 'comment-connect');
    assert.equal(await page.evaluate(() => window.gis.requests.length), 0);

    // 連携ウィンドウを閉じた場合と、許可を外した場合
    await connect.click();
    await page.locator('#consent-accept').click();
    await page.evaluate(() => window.gis.requests.at(-1).error_callback({ type: 'popup_closed' }));
    assert.match(await page.locator('#comment-notice').textContent(), /閉じられた/);
    await connect.click();
    await page.locator('#consent-accept').click();
    await answer(page, { scope: 'openid' });
    assert.match(await page.locator('#comment-notice').textContent(), /チェックを入れてください/);
    await shot(page, 'notice-phone');

    // 連携の結果を待つのをやめると、もう一度押せる
    await connect.click();
    await page.locator('#consent-accept').click();
    assert.equal(await page.locator('#comment-connect').getAttribute('aria-disabled'), 'true');
    await page.getByRole('button', { name: '連携をやめる' }).click();
    await page.locator('#comment-connect[aria-disabled="false"]').waitFor();
    assert.equal(await focused(page), 'comment-connect');
    assert.equal(await page.locator('#comment-notice').textContent(), CANCELLED);
    assert.equal(await page.locator('#comment-security').isVisible(), true);

    // 連携済み。ポップアップは押した操作の中で開く
    await link(page);
    assert.deepEqual(await page.evaluate(() => [window.gis.requests.at(-1).scope, window.gis.requests.at(-1).include_granted_scopes, window.gis.activations.every(Boolean)]), [SCOPE, false, true]);
    assert.equal(await page.locator('#comment-channel').textContent(), NAME);
    assert.equal(await page.locator('#comment-channel img').count(), 0);
    assert.equal(await page.locator('#comment-avatar img').getAttribute('src'), 'https://yt3.ggpht.com/sample');
    assert.equal(await focused(page), 'comment-input');
    assert.equal(await page.locator('#comment-link').isVisible(), false);
    await shot(page, 'linked-phone');

    // 日本語変換を確定する Enter は、送信の操作を止める
    for (const extra of [{ isComposing: true }, { keyCode: 229 }]) {
      assert.equal(await input.evaluate((el, extra) => !el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...extra })), extra), true, JSON.stringify(extra));
    }

    // 送信中は重ねて送らない。送れたら入力欄を空にし、一覧へ先に描かない
    let release;
    fake.hold = new Promise(resolve => { release = resolve; });
    await input.fill('こんにちは');
    await input.press('Enter');
    await until(() => fake.posted.length === 1);
    await input.press('Enter');
    await page.getByRole('button', { name: '送信' }).click({ force: true });
    await wait(100);
    release();
    fake.hold = null;
    await until(async () => await input.inputValue() === '');
    assert.deepEqual(fake.posted, [{ liveChatId: `chat-${VIDEO}`, type: 'textMessageEvent', textMessageDetails: { messageText: 'こんにちは' } }]);
    assert.equal(await page.locator('#chat-list li').count(), 0);
    assert.equal(await page.locator('#comment-announce').textContent(), 'コメントを送信しました。');
    assert.equal(await page.locator('#comment-hint').textContent(), 'コメントを送信しました。');

    // 長すぎる文は切らずに残し、理由を出して送らない
    await input.fill('あ'.repeat(201));
    assert.equal((await input.inputValue()).length, 201);
    assert.equal(await page.locator('#comment-error').textContent(), '200文字以内にしてください（現在 201 文字）');
    assert.equal(await page.locator('#comment-send').getAttribute('aria-disabled'), 'true');
    assert.equal(await page.locator('#comment-hint').isVisible(), false);
    await input.press('Enter');
    assert.equal(fake.posted.length, 1);

    // 失敗の理由は入力欄の直下に出し、入力した文字を残す
    fake.insert = { status: 403, reason: 'liveChatEnded' };
    await input.fill('残る文');
    await page.getByRole('button', { name: '送信' }).click();
    await page.locator('#comment-error').waitFor();
    assert.equal(await input.inputValue(), '残る文');
    const [form, error] = [await box(page, '#comment-form'), await box(page, '#comment-error')];
    assert.ok(error.top - form.bottom >= 4 && error.top - form.bottom <= 12, `${error.top - form.bottom}`);
    await shot(page, 'error-phone');

    // 映像が変わると、前の映像の失敗を消し、新しい映像のチャットへ送る
    fake.insert = null;
    main.broadcaster.send({ type: 'setVideo', videoId: OTHER_VIDEO });
    await page.locator('#comment-error').waitFor({ state: 'hidden' });
    await input.press('Enter');
    await until(async () => await input.inputValue() === '');
    assert.equal(fake.posted.at(-1).liveChatId, `chat-${OTHER_VIDEO}`);

    // 期限切れ。入力中の文は残し、確認のダイアログなしで連携し直す
    fake.insert = { status: 401, reason: 'authError' };
    await input.fill('入力中の文');
    await input.press('Enter');
    const again = page.getByRole('button', { name: /^Google で ?もう一度連携する$/ });
    await again.waitFor();
    assert.equal(await input.isVisible(), false);
    assert.equal(await page.locator('#comment-destination').isVisible(), false);
    assert.equal(await focused(page), 'comment-message');
    await shot(page, 'expired-phone');
    fake.insert = null;
    fake.channel = { items: [{ id: 'UC-second', snippet: { title: LONG_NAME } }] };
    await again.click();
    assert.equal(await dialog.isVisible(), false);
    await answer(page);
    await input.waitFor();
    assert.equal(await input.inputValue(), '入力中の文');
    assert.equal(await page.locator('#comment-channel').textContent(), LONG_NAME);

    // 画面の大きさと文字の大きさ
    for (const [name, viewport, scheme, fontSize] of [
      ['linked-small', { width: 320, height: 640 }, 'light', ''],
      ['linked-landscape', { width: 844, height: 390 }, 'light', ''],
      ['linked-pc', { width: 1280, height: 720 }, 'light', ''],
      ['linked-pc-dark', { width: 1280, height: 720 }, 'dark', ''],
      ['linked-phone-200', PHONE, 'light', '200%'],
      ['linked-landscape-200', { width: 844, height: 390 }, 'dark', '200%'],
      ['linked-pc-200', { width: 1280, height: 720 }, 'light', '200%'],
    ]) {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: scheme });
      await page.evaluate(size => { document.documentElement.style.fontSize = size; }, fontSize);
      await wait(100);
      assert.equal(await noHorizontalScroll(page), true, name);
      assert.equal(await contained(page), true, name);
      assert.ok((await box(page, '#video')).height >= 199.5, name);
      await page.locator('#comment-input').scrollIntoViewIfNeeded();
      // 固定したリアクションのボタンに、入力欄が隠れない
      await page.locator('#comment-input').evaluate(el => el.focus());
      const covered = await page.locator('#comment-input').evaluate(el => {
        const rect = el.getBoundingClientRect();
        return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) !== el;
      });
      assert.equal(covered, false, name);
      await shot(page, name);
    }
    await page.setViewportSize(PHONE);
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });

    // キーボードで移動する順序は、入力欄、送信、リアクション
    await input.focus();
    await page.keyboard.press('Tab');
    assert.equal(await focused(page), 'comment-send');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.type), 'heart');

    // 解除するとトークンを取り消し、未連携へ戻る
    await page.getByRole('button', { name: '連携を解除' }).click();
    await connect.waitFor();
    assert.deepEqual(await page.evaluate(() => window.gis.revoked), [TOKEN]);
    assert.equal(await focused(page), 'comment-connect');
    assert.equal(await input.isVisible(), false);
    await shot(page, 'unlinked-again-phone');

    // トークンは YouTube への Authorization ヘッダーにだけ載る
    assert.ok(fake.requests.every(request => request.authorization === `Bearer ${TOKEN}` && !request.url.includes(TOKEN)));
    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, location.href, document.documentElement.outerHTML]));
    assert.equal(`${stored}${logs.join()}${frames.join()}`.includes(TOKEN), false);

    // 配信の終了後は、入力欄を出さず、投稿先と解除は残す
    fake.channel = { items: [{ id: 'UC-smoke', snippet: { title: NAME } }] };
    await link(page);
    main.broadcaster.send({ type: 'endRoom' });
    await input.waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('button', { name: '連携を解除' }).isVisible(), true);
    assert.equal(await page.locator('#comment-link').isVisible(), false);
    await shot(page, 'ended-phone');
    await page.getByRole('button', { name: '連携を解除' }).click();
    await page.locator('#comment').waitFor({ state: 'hidden' });

    // 画面の高さや向きが違っても、主な操作と失敗の理由が見える
    for (const viewport of [{ width: 390, height: 664 }, PHONE, { width: 844, height: 390 }]) {
      const name = `${viewport.width}x${viewport.height}`;
      const view = await open((await room()).roomId, { options: { viewport } });
      await view.page.locator('#comment-connect[aria-disabled="false"]').waitFor();
      assert.equal(await inFirstView(view.page, '#comment-connect'), true, name);
      assert.equal(await unbroken(view.page, '#comment-message'), true, name);
      assert.equal(await unbroken(view.page, '#comment-connect'), true, name);
      await shot(view.page, `unlinked-${name}`);
      // 連携を待つのをやめた後の案内が見え、次の連携で消える
      await view.page.locator('#comment-connect').click();
      await view.page.locator('#consent-accept').click();
      await view.page.locator('#comment-cancel').click();
      await view.page.locator('#comment-notice').waitFor();
      assert.equal(await view.page.locator('#comment-notice').textContent(), CANCELLED);
      await until(() => inFirstView(view.page, '#comment-notice'));
      assert.equal(await unbroken(view.page, '#comment-notice'), true, name);
      assert.equal(await view.page.locator('#comment-security').isVisible(), true);
      await shot(view.page, `cancelled-${name}`);
      await link(view.page);
      assert.equal(await view.page.locator('#comment-notice').isVisible(), false);
      assert.equal(await view.page.locator('#comment-security').isVisible(), false);
      assert.equal(await inFirstView(view.page, '#comment-input'), true, name);
      assert.equal(await inFirstView(view.page, '#comment-send'), true, name);
      const [field, send] = [await box(view.page, '#comment-input'), await box(view.page, '#comment-send')];
      assert.equal(send.top, field.top, name);
      await shot(view.page, `linked-${name}`);
      await view.page.locator('#comment-input').fill('こんにちは');
      await view.page.locator('#comment-send').click();
      await view.page.locator('#comment-hint').waitFor();
      await until(() => inFirstView(view.page, '#comment-hint'));
      view.fake.insert = { status: 403, reason: 'liveChatEnded' };
      await view.page.locator('#comment-input').fill('こんにちは');
      await view.page.locator('#comment-send').click();
      await view.page.locator('#comment-error').waitFor();
      await until(() => inFirstView(view.page, '#comment-error'));
      await shot(view.page, `error-${name}`);

      // 結果が分からない投稿の後、送り直しがチャットの確認で失敗すると、今回の理由と前の投稿の案内を別の行に出す
      view.fake.insert = { status: 503, reason: 'backendError' };
      await view.page.locator('#comment-send').click();
      await view.page.locator('#comment-unconfirmed').waitFor();
      await view.page.locator('#comment-unlink').click();
      await link(view.page);
      view.fake.insert = null;
      view.fake.lookup = { status: 500, reason: 'backendError' };
      await view.page.locator('#comment-input').fill('こんにちは');
      await view.page.evaluate(() => {
        window.announced = [];
        const target = document.getElementById('comment-announce');
        new MutationObserver(() => window.announced.push(target.textContent)).observe(target, { childList: true });
      });
      for (const count of [1, 2]) {
        await view.page.locator('#comment-send').click();
        await until(async () => (await view.page.evaluate(() => window.announced.filter(text => text.includes('送信できませんでした')).length)) === count);
        await until(() => inFirstView(view.page, '#comment-error'));
        await until(() => inFirstView(view.page, '#comment-unconfirmed'));
      }
      assert.match(await view.page.locator('#comment-error').textContent(), /通信状況を確認して/);
      assert.equal(await view.page.locator('#comment-unconfirmed').textContent(), '前のコメントは、送り直す前に YouTube のチャットで確認してください。');
      assert.equal(await unbroken(view.page, '#comment-unconfirmed'), true, name);
      const [reason, warning] = [await box(view.page, '#comment-error'), await box(view.page, '#comment-unconfirmed')];
      assert.ok(warning.top >= reason.bottom, name);
      await shot(view.page, `resend-failed-${name}`);
      // 文字数を超えたまま送信を押すたびに、理由を読み上げ直す
      await view.page.locator('#comment-input').fill('あ'.repeat(201));
      for (const count of [2, 3]) {
        if (count === 3) await view.page.locator('#comment-input').press('Enter');
        await until(async () => (await view.page.evaluate(() => window.announced.filter(text => text.startsWith('200文字以内')).length)) === count - 1);
      }
    }

    // 2列では、コメント欄の中身が増えても映像の高さを変えず、ページを伸ばさない
    for (const viewport of [{ width: 844, height: 390 }, { width: 1280, height: 720 }]) {
      const target = await room();
      const view = await open(target.roomId, { options: { viewport } });
      // 映像の高さと、画面の高さからはみ出した量
      const layout = () => view.page.evaluate(() => [
        document.getElementById('video').getBoundingClientRect().height,
        document.documentElement.scrollHeight - innerHeight,
      ]);
      await view.page.locator('#comment-connect[aria-disabled="false"]').waitFor();
      const initial = await layout();
      const same = async state => assert.deepEqual(await layout(), initial, `${viewport.width}x${viewport.height} ${state}`);
      assert.equal(initial[1], 0);
      await link(view.page);
      await same('連携済み');
      view.fake.insert = { status: 503, reason: 'backendError' };
      await view.page.locator('#comment-input').fill('こんにちは');
      await view.page.locator('#comment-send').click();
      await view.page.locator('#comment-unconfirmed').waitFor();
      await same('送信失敗');
      await view.page.evaluate(() => { window.google.accounts.oauth2.revoke = (_, done) => done({ successful: false }); });
      await view.page.locator('#comment-unlink').click();
      await view.page.locator('#comment-revoke').waitFor();
      await same('解除を確認できない');
      // 収まらない分は右の列の中でスクロールし、出た案内は見える位置へ動く
      await until(() => inFirstView(view.page, '#comment-revoke'));
      await view.page.locator('#comment-link').focus();
      assert.equal(await inFirstView(view.page, '#comment-link'), true);
      // 配信の終了後、文字を大きくしてコメント欄が画面より下へ送られても、ページは伸びない
      target.broadcaster.send({ type: 'endRoom' });
      await view.page.getByText('配信は終了しました。').waitFor();
      await view.page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await wait(100);
      // 列の先頭を見ている間は、コメント欄の読み上げ用の要素が画面より下の位置になる
      await view.page.evaluate(() => { document.querySelector('.side').scrollTop = 0; });
      assert.equal((await layout())[1], 0, `${viewport.width}x${viewport.height} 200%`);
    }

    // チャンネルが無いアカウント
    const none = await open((await room()).roomId);
    none.fake.channel = { pageInfo: { totalResults: 0 } };
    await none.page.locator('#comment-connect').click();
    await none.page.locator('#consent-accept').click();
    await answer(none.page);
    await none.page.locator('#comment-create').waitFor();
    assert.match(await none.page.locator('#comment-message').textContent(), /YouTube チャンネルがありません/);
    assert.equal(await none.page.locator('#comment-form').isVisible(), false);
    await shot(none.page, 'no-channel-phone');

    // ライブラリを読み込めない場合は、理由と読み込み直すボタンと YouTube へのリンクを出す
    const blocked = await open((await room()).roomId, { library: false });
    await blocked.page.locator('#comment-retry').waitFor();
    assert.match(await blocked.page.locator('#comment-notice').textContent(), /読み込めませんでした/);
    assert.equal(await blocked.page.locator('#comment-connect').isVisible(), false);
    assert.equal(await blocked.page.locator('#comment-link').isVisible(), true);
    await blocked.page.locator('#comment-retry').click();
    await blocked.page.locator('#comment-retry').waitFor();
    await shot(blocked.page, 'library-failed-phone');

    // 読み込みの失敗はネットワークの記録だけで、ページの例外や CSP の違反は起きない
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    await relay.close();
  }
};
