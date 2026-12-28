// 視聴者ページをブラウザ（非表示の Chromium）で操作して確かめる。事前に npm ci --prefix server と、Chromium の準備（npx playwright install chromium）が必要。
// YouTube の埋め込みは偽物に差し替え、ほかの外部への通信は止める。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const AppWebSocket = require('ws');
const { createRelayServer } = require('../server/src/server.cjs');
const checkComments = require('./viewer-comment-smoke.cjs');

const KEY = 'dummy-broadcaster-key-for-viewer-test-0001';
const MISSING_ROOM = 'abcdefghijklmnopqrstuv';
const FIRST_VIDEO = 'dQw4w9WgXcQ';
const SECOND_VIDEO = 'abcdefghijk';
const PHONE = { width: 390, height: 844 };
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

async function createBroadcaster(port) {
  const socket = new AppWebSocket(`ws://127.0.0.1:${port}/ws/broadcaster`, { headers: { Authorization: `Bearer ${KEY}` } });
  const messages = [];
  socket.on('message', data => messages.push(JSON.parse(data.toString())));
  await until(() => messages.length === 1);
  return {
    messages,
    send: message => socket.send(JSON.stringify(message)),
    close: () => socket.close(),
    async room(message) {
      const before = messages.length;
      socket.send(JSON.stringify(message));
      await until(() => messages.slice(before).some(m => m.type === 'room'));
      return messages.slice(before).find(m => m.type === 'room');
    },
    reactions: () => messages.filter(m => m.type === 'reactions').map(m => m.counts),
  };
}

(async () => {
  const output = process.env.VK_LIVE_COMMENTS_SCREENSHOTS || path.join(__dirname, '..', 'artifacts');
  await fs.mkdir(output, { recursive: true });
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const relay = createRelayServer({ broadcasterKey: KEY, port, host: '127.0.0.1', allowedOrigin: origin, trustFlyClientIp: false }, { logger: { info() {}, error() {} } });
  await relay.listen();
  let browser;
  const errors = [];
  const external = [];

  async function open(url, options = {}, prepare = async () => {}) {
    const context = await browser.newContext({ viewport: PHONE, ...options });
    await context.route(target => new URL(target).origin !== origin, route => {
      const target = new URL(route.request().url());
      if (target.hostname === 'www.youtube-nocookie.com') {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8"><body style="margin:0;background:#5b6570;color:#fff;font:14px sans-serif;display:grid;place-items:center;height:100vh">埋め込みプレーヤー（偽物）' });
      }
      external.push(target.href);
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (/Content Security Policy/i.test(message.text())) errors.push(message.text()); });
    await prepare(page);
    await page.goto(url);
    return page;
  }

  const pill = (page, text) => page.waitForFunction(text => document.getElementById('pill-text').textContent === text, text, { timeout: 15000 });
  const line = (page, text) => page.waitForFunction(text => document.getElementById('line-text').textContent === text, text, { timeout: 15000 });
  const bandText = page => page.locator('#band-text').textContent();
  // 送信する5種類のボタン。絵文字のパネルを開くボタンは別に確かめる
  const buttons = page => page.locator('#buttons button[data-type]');
  const disabled = page => buttons(page).evaluateAll(list => list.map(el => el.getAttribute('aria-disabled')));
  const all = value => Array(5).fill(value);
  const box = (page, selector) => page.locator(selector).evaluate(el => el.getBoundingClientRect().toJSON());
  const noHorizontalScroll = page => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  const rows = page => page.locator('#buttons button').evaluateAll(list => {
    const rects = list.map(el => el.getBoundingClientRect());
    const tops = [...new Set(rects.map(rect => Math.round(rect.top)))];
    return { counts: tops.map(top => rects.filter(rect => Math.round(rect.top) === top).length), width: Math.min(...rects.map(rect => rect.width)), height: Math.min(...rects.map(rect => rect.height)) };
  });
  const shot = (page, name) => page.screenshot({ path: path.join(output, `viewer-${name}.png`), animations: 'disabled' });

  // 絵文字のパネルの開閉・キーボード・送信・配置
  async function checkPicker() {
    // 直前までの送信は別の接続だが、接続元が同じため、中継サーバーの連打制限の期間が明けるのを待つ
    await wait(5500);
    const broadcaster = await createBroadcaster(port);
    const room = await broadcaster.room({ type: 'createRoom' });
    broadcaster.send({ type: 'setVideo', videoId: FIRST_VIDEO });
    const page = await open(`${origin}/r/${room.roomId}`, { colorScheme: 'light', reducedMotion: 'no-preference' });
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');
    await page.frameLocator('#video iframe').locator('body').waitFor();

    const panel = page.locator('#picker');
    const opener = page.getByRole('button', { name: 'ほかの絵文字を選ぶ' });
    const emoji = name => page.getByRole('button', { name: `${name}を送る`, exact: true });
    const focused = () => page.evaluate(() => document.activeElement.getAttribute('aria-label'));
    const isOpen = async () => {
      const open = await panel.isVisible();
      assert.equal(await opener.getAttribute('aria-expanded'), String(open));
      return open;
    };

    assert.equal(await isOpen(), false);
    await opener.click();
    assert.equal(await isOpen(), true);
    assert.equal(await page.getByRole('dialog', { name: '絵文字を選ぶ' }).count(), 1);
    assert.equal(await panel.getByRole('group').count(), 7);
    assert.equal(await panel.locator('.emoji').count(), 64);
    assert.equal(await focused(), '笑顔を送る');
    // 開いてもページは動かず、映像と5種類のボタンに重ならない
    const inside = async label => {
      const [picker, video, row] = [await box(page, '#picker'), await box(page, '#video'), await box(page, '#buttons')];
      assert.ok(picker.top >= video.bottom - .5, `${label}: 映像 ${picker.top} / ${video.bottom}`);
      assert.ok(picker.bottom <= row.top + .5, `${label}: ボタン ${picker.bottom} / ${row.top}`);
      return picker;
    };
    assert.equal(await page.evaluate(() => window.scrollY), 0);
    assert.equal((await inside('390x844')).height, 320);
    // 見えている端どうしの間隔は「分類の中 < 分類どうし <= パネルの内側の余白」（issue #7）。
    // 字面の端は、文字の箱の中心から文字サイズの半分として求める（文字列の左右は文字の箱の端）
    const gaps = await page.evaluate(() => {
      const panel = document.getElementById('picker');
      const list = document.getElementById('picker-scroll');
      const measure = element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const rect = range.getBoundingClientRect();
        const half = parseFloat(getComputedStyle(element).fontSize) / 2;
        const x = (rect.left + rect.right) / 2;
        const y = (rect.top + rect.bottom) / 2;
        return { text: { left: rect.left, right: rect.right, top: y - half, bottom: y + half }, glyph: { left: x - half, right: x + half, top: y - half, bottom: y + half } };
      };
      const text = element => measure(element).text;
      const groups = [...list.querySelectorAll('.picker-group')].map(group => {
        // 段はボタンの位置で分ける。字形の端はフォントによって同じ段でもずれる
        const rows = new Map();
        for (const button of group.querySelectorAll('.emoji')) {
          const key = Math.round(button.getBoundingClientRect().top);
          rows.set(key, [...rows.get(key) || [], measure(button.firstElementChild).glyph]);
        }
        const lines = [...rows.keys()].sort((a, b) => a - b).map(key => ({
          glyphs: rows.get(key),
          top: Math.min(...rows.get(key).map(glyph => glyph.top)),
          bottom: Math.max(...rows.get(key).map(glyph => glyph.bottom)),
        }));
        return { heading: text(group.querySelector('h3')), lines, glyphs: lines.flatMap(line => line.glyphs) };
      });
      const rect = panel.getBoundingClientRect();
      const style = getComputedStyle(panel);
      const inner = {
        top: rect.top + parseFloat(style.borderTopWidth),
        left: rect.left + parseFloat(style.borderLeftWidth),
        right: rect.right - parseFloat(style.borderRightWidth),
        bottom: rect.bottom - parseFloat(style.borderBottomWidth),
      };
      const title = text(document.getElementById('picker-title'));
      // 閉じる印の線の端は、20pxの絵の端から3px内側
      const svg = document.querySelector('#picker-close svg').getBoundingClientRect();
      const close = { left: svg.left + 3, right: svg.right - 3, top: svg.top + 3 };
      const boxes = [title, close, ...groups.flatMap(group => [group.heading, ...group.glyphs])];
      const margins = {
        top: Math.min(title.top, close.top) - inner.top,
        left: Math.min(...boxes.map(box => box.left)) - inner.left,
        right: inner.right - Math.max(...boxes.map(box => box.right)),
      };
      // 下側は、一覧を最後まで送った状態で、最も下の字形まで
      list.scrollTop = list.scrollHeight;
      margins.bottom = inner.bottom - Math.max(...[...list.querySelectorAll('.emoji > span')].map(span => measure(span).glyph.bottom));
      list.scrollTop = 0;
      return {
        margins,
        groups: groups.slice(1).map((group, index) => group.heading.top - Math.max(...groups[index].glyphs.map(glyph => glyph.bottom))),
        names: groups.map(group => group.lines[0].top - group.heading.bottom),
        rows: groups.flatMap(group => group.lines.slice(1).map((line, index) => line.top - group.lines[index].bottom)),
      };
    });
    assert.equal(gaps.groups.length, 6, JSON.stringify(gaps));
    assert.ok(gaps.rows.length > 0 && Math.max(...gaps.names, ...gaps.rows) < Math.min(...gaps.groups), JSON.stringify(gaps));
    assert.ok(Math.max(...gaps.groups) <= Math.min(...Object.values(gaps.margins)), JSON.stringify(gaps));
    const cell = await box(page, '.emoji[tabindex="0"]');
    assert.ok(cell.height >= 44 && cell.width >= 43.99, `${cell.width}x${cell.height}`);
    await shot(page, 'picker-phone');

    // Enter で送っても閉じず、手元の反応はパネルの中に出る
    await page.keyboard.press('Enter');
    assert.equal(await panel.locator('.float').count(), 1);
    await until(() => broadcaster.reactions().length === 1);
    assert.deepEqual(broadcaster.reactions()[0], { '😄': 1 });
    assert.equal(await isOpen(), true);

    // 矢印キーは前後と上下の行、Home / End は最初と最後
    for (const [key, name] of [['ArrowLeft', '笑顔'], ['ArrowRight', 'うれし泣きの顔'], ['ArrowDown', '冷や汗の笑顔'], ['ArrowUp', 'うれし泣きの顔'], ['End', '桜'], ['ArrowRight', '桜'], ['Home', '笑顔'], ['ArrowRight', 'うれし泣きの顔']]) {
      await page.keyboard.press(key);
      assert.equal(await focused(), `${name}を送る`, key);
    }
    assert.equal(await panel.locator('.emoji[tabindex="0"]').count(), 1);

    // Esc で閉じて開くボタンへ戻り、開き直すと前回の絵文字から始まる
    await page.keyboard.press('Escape');
    assert.equal(await isOpen(), false);
    assert.equal(await focused(), 'ほかの絵文字を選ぶ');
    await page.keyboard.press('Enter');
    assert.equal(await isOpen(), true);
    assert.equal(await focused(), 'うれし泣きの顔を送る');

    // Tab は開くボタン、閉じるボタン、絵文字の順に止まり、その先へ出ると閉じる
    await opener.focus();
    await page.keyboard.press('Tab');
    assert.equal(await focused(), '絵文字の選択を閉じる');
    await page.keyboard.press('Tab');
    assert.equal(await focused(), 'うれし泣きの顔を送る');
    await page.keyboard.press('Tab');
    assert.equal(await isOpen(), false);
    assert.notEqual(await focused(), 'ほかの絵文字を選ぶ');
    // 5種類のボタンへ戻る移動では閉じない
    await opener.click();
    await opener.focus();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await focused(), '100点を送る');
    assert.equal(await isOpen(), true);

    // 閉じるボタンと、開くボタンのもう一度の操作
    await page.getByRole('button', { name: '絵文字の選択を閉じる' }).click();
    assert.equal(await isOpen(), false);
    assert.equal(await focused(), 'ほかの絵文字を選ぶ');
    await opener.click();
    await opener.click();
    assert.equal(await isOpen(), false);

    // 5種類のボタンと映像の操作では閉じず、外側を押すと閉じて開くボタンへ戻る
    await opener.click();
    await page.getByRole('button', { name: 'ハートを送る', exact: true }).click();
    await page.locator('#video').dispatchEvent('click');
    assert.equal(await isOpen(), true);
    // コメント一覧はキーボードで移れる要素だが、ボタンやリンクではないため開くボタンへ戻る
    for (const outside of ['.head h1', '#chat-title', '#chat-scroll']) {
      if (!await isOpen()) await opener.click();
      // 一覧の下側はパネルが重なるため、上端の近くを押す
      await page.locator(outside).click({ position: { x: 8, y: 8 } });
      assert.equal(await isOpen(), false, outside);
      assert.equal(await focused(), 'ほかの絵文字を選ぶ', outside);
    }

    // 連打制限中は開いたまま絵文字を薄くし、1列では下の1行だけに理由を出す
    await opener.click();
    for (let i = 0; i < 10; i++) await emoji('炎').click({ force: true });
    await line(page, 'いまは送れません。数秒待つと、また送れます。');
    assert.equal(await isOpen(), true);
    assert.equal(await emoji('炎').getAttribute('aria-disabled'), 'true');
    assert.equal(await panel.locator('.emoji > span').first().evaluate(el => getComputedStyle(el).opacity), '0.55');
    assert.equal(await page.locator('#picker-status').isVisible(), false);
    await shot(page, 'picker-phone-limited');
    // 2列では、離れた1行に気づけるようにパネル内にも出す
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await page.locator('#picker-status').isVisible(), true);
    assert.equal(await page.locator('#picker-status').textContent(), 'いまは送れません。数秒待つと、また送れます。');
    await shot(page, 'picker-pc-limited');
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready', null, { timeout: 8000 });
    assert.equal(await page.locator('#picker-status').isVisible(), false);

    // PC はチャット列の下端に重ね、映像には重ねない
    let picker = await box(page, '#picker');
    let chat = await box(page, '.chat');
    assert.ok(Math.abs(picker.left - chat.left) <= 1 && Math.abs(picker.width - chat.width) <= 1, `${picker.left} ${picker.width} / ${chat.left} ${chat.width}`);
    assert.ok(picker.left >= (await box(page, '#video')).right - .5 && picker.height === 416);
    assert.equal(await noHorizontalScroll(page), true);
    await shot(page, 'picker-pc');

    // 横向きは右の列全体
    await page.setViewportSize({ width: 844, height: 390 });
    picker = await box(page, '#picker');
    assert.ok(picker.top <= 1 && picker.bottom >= 389 && picker.left >= (await box(page, '#video')).right - .5, `${picker.top} ${picker.bottom}`);
    await shot(page, 'picker-landscape');

    // 小さい画面の1列
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await until(async () => {
      const [a, video] = [await box(page, '#picker'), await box(page, '#video')];
      return a.top >= video.bottom - .5;
    });
    await inside('320x568');
    assert.equal(await noHorizontalScroll(page), true);
    await shot(page, 'picker-phone-small');

    // 低い画面の1列は、重ねずにボタンの上へ流し込み、開くと画面内に入る
    await page.getByRole('button', { name: '絵文字の選択を閉じる' }).click();
    await page.setViewportSize({ width: 390, height: 440 });
    await opener.click();
    assert.equal(await panel.evaluate(el => getComputedStyle(el).position), 'relative');
    picker = await box(page, '#picker');
    assert.ok(picker.top >= -.5 && picker.bottom <= (await box(page, '#buttons')).top + .5, `${picker.top} ${picker.bottom}`);
    assert.ok(picker.top >= (await box(page, '.comment')).bottom - .5);
    assert.ok((await box(page, '#buttons')).bottom <= 440.5, '5種類のボタンも画面に入る');
    assert.equal(await noHorizontalScroll(page), true);
    await shot(page, 'picker-phone-low');

    // 重ねると高さが足りない1列（issue #7）: 開く、絵文字が見える、選ぶ、Esc で開くボタンへ戻る
    // フォーカス中のボタンが見えている高さ。絵文字の本体が欠けている場合は 0
    // scrollTop の端数の丸めでボタンの端が欠けるため、44pxのボタンは0.5pxの許容差を付けて43.5以上で確かめる
    const emojiVisible = () => page.evaluate(() => {
      const cell = document.activeElement.getBoundingClientRect();
      const glyph = document.activeElement.firstElementChild.getBoundingClientRect();
      const list = document.getElementById('picker-scroll').getBoundingClientRect();
      const top = Math.max(list.top, 0);
      const bottom = Math.min(list.bottom, innerHeight);
      if (glyph.top < top - .5 || glyph.bottom > bottom + .5) return 0;
      return Math.min(cell.bottom, bottom) - Math.max(cell.top, top);
    });
    for (const { width, height, fontSize, offline } of [{ width: 390, height: 480, fontSize: '', offline: true }, { width: 320, height: 568, fontSize: '200%', offline: false }]) {
      const label = `${width}x${height} ${fontSize}`;
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width, height });
      await page.evaluate(size => { document.documentElement.style.fontSize = size; window.scrollTo(0, 0); }, fontSize);
      await opener.click();
      assert.equal(await panel.evaluate(el => getComputedStyle(el).position), 'relative', label);
      assert.ok(await emojiVisible() >= 43.5, label);
      if (offline) {
        await page.context().setOffline(true);
        await until(async () => await page.locator('#picker-status').isVisible());
        assert.ok(await emojiVisible() >= 43.5, `${label}: 再接続中`);
        await page.context().setOffline(false);
        await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');
      }
      const sent = broadcaster.reactions().length;
      await page.keyboard.press('Enter');
      await until(() => broadcaster.reactions().length === sent + 1);
      await page.keyboard.press('Escape');
      assert.equal(await isOpen(), false, label);
      assert.equal(await focused(), 'ほかの絵文字を選ぶ', label);
    }
    // 再接続の文が遅れて出て一覧が低くなっても、配置とページの位置は変えず、フォーカス中の絵文字は見える（issue #7）
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await page.setViewportSize({ width: 320, height: 530 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await opener.click();
    const placement = () => page.evaluate(() => ({
      position: getComputedStyle(document.getElementById('picker')).position,
      scrollY: window.scrollY,
      panel: document.getElementById('picker').getBoundingClientRect().toJSON(),
    }));
    const opened = await placement();
    assert.equal(opened.position, 'absolute');
    await page.context().setOffline(true);
    await until(async () => await page.locator('#picker-status').isVisible());
    await until(async () => await emojiVisible() >= 43.5, '320x530: 再接続中の絵文字');
    assert.deepEqual(await placement(), opened);
    await page.context().setOffline(false);
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');
    assert.deepEqual(await placement(), opened);
    await page.keyboard.press('Escape');
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await page.setViewportSize(PHONE);
    await opener.click();

    // 再接続中は開いたまま、帯の文をパネル内にも出す
    await page.context().setOffline(true);
    await pill(page, '再接続中');
    assert.equal(await isOpen(), true);
    await until(async () => await page.locator('#picker-status').isVisible());
    assert.equal(await page.locator('#picker-status').textContent(), '接続が切れました。自動で再接続しています。');
    await shot(page, 'picker-phone-reconnecting');
    await page.context().setOffline(false);
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');
    assert.equal(await page.locator('#picker-status').isVisible(), false);

    // 受付停止中は開いたまま。閉じると開き直せない
    broadcaster.send({ type: 'setReactionsEnabled', enabled: false });
    await line(page, 'いまはリアクションを受け付けていません。');
    assert.equal(await isOpen(), true);
    assert.equal(await emoji('炎').getAttribute('aria-disabled'), 'true');
    await opener.click();
    assert.equal(await isOpen(), false);
    assert.equal(await opener.getAttribute('aria-disabled'), 'true');
    await opener.click({ force: true });
    assert.equal(await isOpen(), false);
    broadcaster.send({ type: 'setReactionsEnabled', enabled: true });
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');

    // ダーク表示
    await page.emulateMedia({ colorScheme: 'dark' });
    await opener.click();
    await shot(page, 'picker-phone-dark');

    // 待っても戻らない状態では自動で閉じ、パネル内にあったフォーカスは開くボタンへ戻す
    broadcaster.send({ type: 'endRoom' });
    await pill(page, '配信終了');
    assert.equal(await isOpen(), false);
    assert.equal(await focused(), 'ほかの絵文字を選ぶ');
    assert.equal(await opener.getAttribute('aria-disabled'), 'true');
    broadcaster.close();
    await page.context().close();
  }

  try {
    browser = await chromium.launch();
    const broadcaster = await createBroadcaster(port);
    const room = await broadcaster.room({ type: 'createRoom' });
    const url = `${origin}/r/${room.roomId}`;
    const page = await open(url, { colorScheme: 'light', reducedMotion: 'no-preference' }, async target => {
      // チャット欄の大きさが変わった後の処理が終わったことを待てるように、終わった時の大きさを残す
      await target.addInitScript(() => {
        window.ResizeObserver = class extends window.ResizeObserver {
          constructor(callback) {
            super((entries, observer) => {
              callback(entries, observer);
              for (const { target: el } of entries) {
                if (el.id === 'chat-scroll') window.chatResized = { width: innerWidth, height: innerHeight, clientWidth: el.clientWidth, clientHeight: el.clientHeight };
              }
            });
          }
        };
      });
    });

    // API キーの無いサーバーは、接続できると「接続中」になる。映像は未指定
    await pill(page, '接続中');
    assert.deepEqual(await disabled(page), all('false'));
    assert.equal(await bandText(page), '');
    assert.equal(await page.locator('#video-note').textContent(), '配信の映像は、まだ指定されていません。指定されると、ここに表示されます。');
    // 連携の設定が無く映像も未指定の間は、コメント欄に出すものが無い
    assert.equal(await page.locator('.comment').isHidden(), true);
    await shot(page, 'phone-no-video-light');

    // 読み上げの対象は、状態の文とお知らせで分け、ほかの対象やボタンを含めない
    const regions = await page.locator('[role="status"], [role="alert"], [aria-live]').evaluateAll(list => list.map(el => ({
      id: el.id, mixed: el.querySelectorAll('button, [role="status"], [role="alert"], [aria-live]').length,
    })));
    assert.deepEqual(regions, ['load-error', 'band-text', 'band-announce', 'chat-empty', 'chat-announce', 'comment-announce', 'line-text', 'line-announce', 'page-announce'].map(id => ({ id, mixed: 0 })));
    assert.equal(await page.locator('#retry').evaluate(el => el.closest('[role="status"], [role="alert"], [aria-live]')), null);

    // SNS で共有するとクエリが付くことがある。ルーム ID はパスだけから取り、クエリは接続先に含めない
    const sharedSockets = [];
    const shared = await open(`${url}?fbclid=Shared123&utm_source=sns`, {}, async target => {
      target.on('websocket', socket => sharedSockets.push(socket.url()));
    });
    await pill(shared, '接続中');
    assert.deepEqual(sharedSockets, [`${origin.replace('http:', 'ws:')}/ws/rooms/${room.roomId}`]);
    await shared.context().close();

    // 映像の指定と変更
    const frame = page.locator('#video iframe');
    broadcaster.send({ type: 'setVideo', videoId: FIRST_VIDEO });
    await frame.waitFor();
    assert.equal(await frame.getAttribute('src'), `https://www.youtube-nocookie.com/embed/${FIRST_VIDEO}?playsinline=1&rel=0`);
    assert.equal(await frame.getAttribute('title'), '配信の映像');
    assert.equal(await frame.getAttribute('referrerpolicy'), 'strict-origin-when-cross-origin');
    assert.equal(await page.locator('#video-note').isHidden(), true);
    broadcaster.send({ type: 'setVideo', videoId: SECOND_VIDEO });
    await page.waitForFunction(id => document.querySelector('#video iframe')?.src.includes(id), SECOND_VIDEO);
    assert.equal(await frame.count(), 1);
    assert.equal(await page.locator('#line-announce').textContent(), '映像が変わりました。');
    // 受付の状態が変わっても、映像のお知らせは残る
    broadcaster.send({ type: 'setReactionsEnabled', enabled: false });
    await line(page, 'いまはリアクションを受け付けていません。');
    assert.equal(await page.locator('#line-announce').textContent(), '映像が変わりました。');
    broadcaster.send({ type: 'setReactionsEnabled', enabled: true });
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');
    await page.frameLocator('#video iframe').locator('body').waitFor();

    // このページでコメントを読めない場合は、YouTube で開くリンクを出す
    const link = page.locator('#empty-link');
    assert.equal(await link.getAttribute('href'), `https://www.youtube.com/watch?v=${SECOND_VIDEO}`);
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    // 字の外側も押せる
    const area = await link.evaluate(el => {
      el.scrollIntoView({ block: 'center' });
      const box = el.getBoundingClientRect();
      const x = box.x + box.width / 2;
      const hit = y => document.elementFromPoint(x, y)?.id;
      return { height: box.height, line: parseFloat(getComputedStyle(el).lineHeight), edges: [hit(box.top - 6.5), hit(box.top + 34.5)] };
    });
    // 1行のリンクの高さは行の高さのままで、見た目の余白は増やさない
    assert.ok(Math.abs(area.height - area.line) < .1, `${area.height} / ${area.line}`);
    assert.deepEqual(area.edges, ['empty-link', 'empty-link']);
    assert.deepEqual(await page.locator('#chat-state').evaluate(el => {
      const style = getComputedStyle(el);
      return [style.rowGap, style.paddingTop, style.paddingLeft, parseFloat(style.paddingBottom).toFixed(1)];
    }), ['8px', '8px', '16px', '13.6']);
    assert.equal(await page.locator('#band-link').isHidden(), true);
    await shot(page, 'phone-youtube-link');

    // 低い画面でも、最初の画面にリアクションボタンが収まる
    // 375x550 は文が欄からあふれるかが字の形で変わるため、あふれていることは 320x568 で確かめる
    for (const { overflows, ...size } of [{ width: 320, height: 568, overflows: true }, { width: 375, height: 550 }]) {
      await page.evaluate(() => { window.chatResized = null; });
      await page.setViewportSize(size);
      await page.evaluate(() => window.scrollTo(0, 0));
      // 指定した大きさと位置になり、その大きさでのチャット欄の処理が終わってから確かめる
      await page.waitForFunction(({ width, height }) => {
        const chat = document.getElementById('chat-scroll');
        const done = window.chatResized;
        return innerWidth === width && innerHeight === height && scrollY === 0 && done?.width === width && done.height === height
          && done.clientWidth === chat.clientWidth && done.clientHeight === chat.clientHeight;
      }, size, { timeout: 15000 });
      assert.ok((await box(page, '#buttons')).bottom <= size.height, `${size.width}x${size.height}: ${(await box(page, '#buttons')).bottom}`);
      // 空の状態の文は、欄からあふれていても先頭が隠れない
      const chat = await page.locator('#chat-scroll').evaluate(el => ({ top: el.scrollTop, over: el.scrollHeight > el.clientHeight }));
      if (overflows) assert.equal(chat.over, true, `${size.width}x${size.height} の文があふれていません。`);
      assert.equal(chat.top, 0, `${size.width}x${size.height} のスクロール位置`);
      assert.ok((await box(page, '#chat-empty')).top >= (await box(page, '#chat-scroll')).top, `${size.width}x${size.height} の文`);
      await shot(page, `phone-first-view-${size.width}x${size.height}`);
    }
    await page.setViewportSize(PHONE);

    // 押すと手元に反応が出て、まとめて配信者へ届く。初回だけ案内を出す
    await page.getByRole('button', { name: 'ハートを送る' }).click();
    assert.equal(await page.locator('.float').count(), 1);
    await until(() => broadcaster.reactions().length === 1);
    assert.deepEqual(broadcaster.reactions()[0], { heart: 1 });
    await line(page, '送信しました。映像には少し遅れて表示されます。');
    await shot(page, 'phone-sent-light');

    // 10回目で連打制限になり、数秒で戻る
    for (let i = 0; i < 9; i++) await page.getByRole('button', { name: '拍手を送る' }).click();
    await line(page, 'いまは送れません。数秒待つと、また送れます。');
    assert.deepEqual(await disabled(page), all('true'));
    assert.equal(await page.locator('#buttons').getAttribute('data-state'), 'limited');
    await shot(page, 'phone-limited-light');
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready', null, { timeout: 8000 });
    assert.equal(await page.locator('#line-announce').textContent(), 'また送れます。');
    await until(() => broadcaster.reactions().reduce((sum, counts) => sum + (counts.clap || 0), 0) === 9);
    // 解除のお知らせは、残っている間に受付がオフになったら消える
    assert.equal(await page.locator('#line-announce').textContent(), 'また送れます。');
    broadcaster.send({ type: 'setReactionsEnabled', enabled: false });
    await line(page, 'いまはリアクションを受け付けていません。');
    assert.equal(await page.locator('#line-announce').textContent(), '');
    broadcaster.send({ type: 'setReactionsEnabled', enabled: true });
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');

    // 320 / 375 / 390px で、6個が1列に収まり、44px 以上で横スクロールが出ない
    for (const width of [320, 375, 390]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
      const layout = await rows(page);
      assert.deepEqual(layout.counts, [6], `${width}px`);
      assert.ok(layout.width >= 43.99 && layout.height >= 44, `${width}px: ${layout.width}x${layout.height}`);
      assert.equal(await noHorizontalScroll(page), true, `${width}px`);
      await shot(page, `phone-${width}`);
      // 映像は 200px 以上で、上から映像・チャット・コメント欄・ボタンの順
      const video = await box(page, '#video');
      const [chat, comment, reactions] = [await box(page, '.chat'), await box(page, '.comment'), await box(page, '#buttons')];
      assert.ok(video.height >= 200);
      assert.ok(video.bottom <= chat.top + .5 && chat.bottom <= comment.top + .5);
      assert.ok(comment.top < reactions.top);
    }

    // 文字サイズ 200% では、1段に3個で折り返す
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    assert.deepEqual((await rows(page)).counts, [3, 3]);
    assert.equal(await noHorizontalScroll(page), true);
    await page.screenshot({ path: path.join(output, 'viewer-phone-320-text200.png'), fullPage: true });
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });

    // PC は映像の横にチャット、ボタンは映像の下で左寄せ
    await page.setViewportSize({ width: 1280, height: 720 });
    let video = await box(page, '#video');
    let chat = await box(page, '.chat');
    const first = await box(page, '#buttons button:first-child');
    assert.ok(chat.left >= video.right - .5);
    assert.ok(first.top >= video.bottom - .5);
    assert.deepEqual([first.left, first.width, first.height], [24, 72, 56]);
    assert.equal(await noHorizontalScroll(page), true);
    await shot(page, 'pc-light');

    // hidden を付けた要素は、ほかのスタイルの指定があっても表示しない
    for (const size of [PHONE, { width: 1280, height: 720 }]) {
      await page.setViewportSize(size);
      assert.deepEqual(await page.evaluate(() => {
        const filled = [...document.querySelectorAll('.band, .chat-state')].filter(el => !el.classList.contains('filled'));
        filled.forEach(el => el.classList.add('filled'));
        const shown = [...document.querySelectorAll('body *')].filter(el => !['SCRIPT', 'STYLE'].includes(el.tagName)).filter(el => {
          const before = el.hasAttribute('hidden');
          el.setAttribute('hidden', '');
          const display = getComputedStyle(el).display;
          if (!before) el.removeAttribute('hidden');
          return display !== 'none';
        }).map(el => el.id || el.className || el.tagName);
        filled.forEach(el => el.classList.remove('filled'));
        return shown;
      }), [], `${size.width}x${size.height}`);
    }
    await page.setViewportSize({ width: 1280, height: 720 });

    // 横向きは2列で、見出し行を隠しても読み上げには残し、6個が1列に収まる
    for (const size of [{ width: 568, height: 320 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(size);
      const layout = await rows(page);
      assert.deepEqual(layout.counts, [6], `${size.width}px`);
      assert.ok(layout.width >= 43.99 && layout.height >= 44);
      video = await box(page, '#video');
      chat = await box(page, '.chat');
      assert.ok(chat.left >= video.right - .5 && video.height >= 200);
      assert.ok((await box(page, '.head')).height <= 1);
      assert.equal(await page.getByRole('heading', { name: 'ライブ配信' }).count(), 1);
      assert.equal(await noHorizontalScroll(page), true);
      await shot(page, `landscape-${size.width}`);
    }

    // ダーク設定に従う
    await page.setViewportSize(PHONE);
    await page.emulateMedia({ colorScheme: 'dark' });
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(20, 24, 27)');
    await shot(page, 'phone-dark');
    await page.setViewportSize({ width: 1280, height: 720 });
    await shot(page, 'pc-dark');
    await page.setViewportSize(PHONE);
    await page.emulateMedia({ colorScheme: 'light' });

    // 動きを減らす設定では、浮く絵柄を出さず、色の変化だけにする
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForFunction(() => !document.querySelector('.float'));
    await page.getByRole('button', { name: 'ハートを送る' }).click();
    assert.equal(await page.locator('.float').count(), 0);
    assert.equal(await page.locator('[data-type="heart"]').evaluate(el => el.classList.contains('pressed') && getComputedStyle(el).transform), 'none');
    // 背景の色に加えて、枠と内側の線でも押したことを示す。寸法は変えない
    const pressed = await page.locator('[data-type="heart"]').evaluate(el => {
      const style = getComputedStyle(el);
      const { width, height } = el.getBoundingClientRect();
      return { border: style.borderTopColor, shadow: style.boxShadow, width: style.borderTopWidth, size: [width, height] };
    });
    assert.equal(pressed.border, 'rgb(17, 102, 74)');
    assert.match(pressed.shadow, /rgb\(17, 102, 74\).*inset/);
    assert.equal(pressed.width, '1px');
    // 幅を6個で割ると端数が出るため、1px 未満の差は同じとみなす
    const other = await page.locator('[data-type="clap"]').evaluate(el => [el.getBoundingClientRect().width, el.getBoundingClientRect().height]);
    pressed.size.forEach((value, i) => assert.ok(Math.abs(value - other[i]) < .1, `${value} / ${other[i]}`));
    await page.emulateMedia({ reducedMotion: 'no-preference' });

    // キーボードの順は5個のボタンの並びで、Enter と Space で送れる。名前で読み上げられる
    const names = ['ハートを送る', '拍手を送る', '驚いている顔を送る', 'クラッカーを送る', '100点を送る'];
    await page.evaluate(() => document.activeElement.blur());
    await page.reload();
    await pill(page, '接続中');
    const focused = [];
    for (let i = 0; i < 10 && focused.length < 7; i++) {
      await page.keyboard.press('Tab');
      const name = await page.evaluate(() => document.activeElement.getAttribute('aria-label'));
      if (name) focused.push(name);
    }
    // コメント一覧はキーボードでスクロールできるため、ボタンの前に止まる
    assert.deepEqual(focused, ['コメント一覧', ...names, 'ほかの絵文字を選ぶ']);
    assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), 'solid');
    await page.keyboard.press('Shift+Tab');
    const before = broadcaster.reactions().length;
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    await until(() => broadcaster.reactions().length > before);
    assert.deepEqual(broadcaster.reactions().at(-1), { hundred: 2 });
    for (const name of names) assert.equal(await page.getByRole('button', { name }).count(), 1);
    assert.equal(await page.getByRole('group', { name: 'リアクション' }).count(), 1);

    // オフの間は押せず、押しても送らない。フォーカスは残る
    broadcaster.send({ type: 'setReactionsEnabled', enabled: false });
    await line(page, 'いまはリアクションを受け付けていません。');
    assert.deepEqual(await disabled(page), all('true'));
    const count = broadcaster.reactions().length;
    await page.getByRole('button', { name: 'ハートを送る' }).click({ force: true });
    await page.keyboard.press('Enter');
    await wait(800);
    assert.equal(broadcaster.reactions().length, count);
    await shot(page, 'phone-off-light');
    broadcaster.send({ type: 'setReactionsEnabled', enabled: true });
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');

    // 配信者が切れている間も押せず、戻れば押せる。映像はそのまま
    broadcaster.close();
    await line(page, 'いまはリアクションを受け付けていません。');
    assert.deepEqual(await disabled(page), all('true'));
    assert.equal(await page.locator('#pill-text').textContent(), '接続中');
    const back = await createBroadcaster(port);
    await back.room({ type: 'joinRoom', roomId: room.roomId });
    await page.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');
    assert.equal(await frame.count(), 1);

    // 受付の終了。ボタンは押せないまま残し、映像も消さない
    back.send({ type: 'endRoom' });
    await pill(page, '配信終了');
    assert.equal(await bandText(page), '配信は終了しました。コメントとリアクションの受付も終了しています。');
    assert.equal(await page.locator('#retry').isHidden(), true);
    assert.equal(await buttons(page).count(), 5);
    assert.deepEqual(await disabled(page), all('true'));
    assert.equal(await page.locator('#line-text').textContent(), '');
    assert.equal(await frame.count(), 1);
    await shot(page, 'phone-closed-light');

    // 終了後に開いた URL と、存在しないルームは、同じ案内だけを出す
    for (const target of [url, `${origin}/r/${MISSING_ROOM}`]) {
      const missing = await open(target);
      await missing.locator('#unavailable').waitFor();
      // 読み上げ先は、使えない URL の画面で隠れる欄の外に置く
      assert.equal(await missing.locator('.app > #page-announce').count(), 1);
      for (const selector of ['#video', '.chat', '.comment', '.reactions', '#retry']) assert.equal(await missing.locator(selector).isHidden(), true, selector);
      assert.equal(await missing.getByRole('heading', { name: 'この URL は現在使えません' }).count(), 1);
      await shot(missing, 'phone-unavailable');
      // 文字サイズ 200% の見出しと本文の折り返し
      for (const width of [320, 375]) {
        await missing.setViewportSize({ width, height: width === 320 ? 568 : 844 });
        await missing.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
        assert.equal(await noHorizontalScroll(missing), true, `${width}px`);
        await shot(missing, `unavailable-${width}-text200`);
      }
      await missing.context().close();
    }

    // ここからは、接続の結果を差し替えて確かめる。時刻は進めて待つ
    let mode = 'fail';
    let sockets = 0;
    let live;
    const mocked = await open(`${origin}/r/${MISSING_ROOM}`, {}, async target => {
      await target.clock.install();
      await target.routeWebSocket(/\/ws\/rooms\//, socket => {
        sockets++;
        live = socket;
        if (mode === 'fail') socket.close({ code: 1011 });
        else if (mode === 'incompatible') socket.close({ code: 4400 });
        else if (mode === 'ok') socket.send(JSON.stringify({ type: 'reactionsEnabled', enabled: true }));
      });
    });
    const runUntil = async text => {
      for (let i = 0; i < 40; i++) {
        if (await mocked.locator('#pill-text').textContent() === text) return;
        await mocked.clock.runFor(31000);
        await wait(50);
      }
      throw new Error(`${text} になりません。`);
    };
    const bandAfterDelay = async text => {
      await mocked.clock.runFor(2000);
      await until(async () => await bandText(mocked) === text, text);
    };

    // 一度もつながらない場合。10回の再試行でやめて、「再接続する」を出す
    await pill(mocked, '再接続中');
    await mocked.clock.runFor(2100);
    assert.equal(await bandText(mocked), '接続できていません。自動でもう一度試しています。');
    assert.deepEqual(await disabled(mocked), all('true'));
    await shot(mocked, 'phone-reconnecting');
    await runUntil('切断');
    assert.equal(sockets, 11);
    assert.equal(await bandText(mocked), '接続できませんでした。');
    assert.equal(await mocked.locator('#line-text').textContent(), '');
    await shot(mocked, 'phone-failed');

    // 「再接続する」はキーボードでも押せて、フォーカスは帯へ移る
    mode = 'hold';
    await mocked.getByRole('button', { name: '再接続する' }).focus();
    await mocked.keyboard.press('Enter');
    await pill(mocked, '接続しています…');
    assert.equal(await mocked.evaluate(() => document.activeElement.id), 'band');
    assert.deepEqual(await disabled(mocked), all('true'));
    live.send(JSON.stringify({ type: 'reactionsEnabled', enabled: true }));
    await pill(mocked, '受信中');

    // 接続後に切れた場合は帯の文が変わり、戻ると読み上げる
    mode = 'hold';
    await live.close({ code: 1011 });
    await pill(mocked, '再接続中');
    await bandAfterDelay('接続が切れました。自動で再接続しています。');
    mode = 'ok';
    await live.close({ code: 1011 }).catch(() => {});
    await runUntil('受信中');
    assert.equal(await mocked.locator('#band-announce').textContent(), '接続しました。');
    mode = 'fail';
    await live.close({ code: 1011 });
    await pill(mocked, '再接続中');
    assert.equal(await mocked.locator('#band-announce').textContent(), '');
    await runUntil('切断');
    assert.equal(await bandText(mocked), '接続が切れました。コメントを表示できず、リアクションも送れません。');

    // 内容の食い違いによる切断は、再接続せずに案内する
    mode = 'incompatible';
    const attempts = sockets;
    await mocked.getByRole('button', { name: '再接続する' }).click();
    await pill(mocked, '切断');
    await until(async () => (await bandText(mocked)).startsWith('接続できませんでした。再読み込み'));
    await mocked.clock.runFor(120000);
    assert.equal(sockets, attempts + 1);
    await shot(mocked, 'phone-incompatible');

    // 取り決めが合わない場合のボタンは、ページを読み込み直す
    await mocked.evaluate(() => { window.beforeReload = true; });
    await mocked.getByRole('button', { name: 'ページを再読み込み' }).click();
    await mocked.waitForFunction(() => window.beforeReload === undefined);
    await until(() => sockets === attempts + 2);

    // ページと資産の版が合わない場合（配備の切り替え中に開いた場合）。スクリプトの失敗は、この中だけで起きる
    for (const kind of ['old-page', 'missing-module']) {
      const stale = await browser.newContext({ viewport: PHONE });
      await stale.route(target => new URL(target).origin !== origin, route => route.abort());
      const view = await stale.newPage();
      const blocked = [];
      view.on('console', message => { if (/Content Security Policy/i.test(message.text())) blocked.push(message.text()); });
      let documents = 0;
      view.on('request', request => { if (request.resourceType() === 'document' && /\/r\//.test(request.url())) documents += 1; });
      // 最初に開いたページの資産は、配備が切り替わって無くなった扱いにする。ページ本体は差し替えない
      // （差し替えると、Chromium がローカル宛ての WebSocket を止める）
      if (kind === 'old-page') {
        await view.route(/\/assets\/[0-9a-f]{16}\//, route => (documents === 1 ? route.fulfill({ status: 404, body: '' }) : route.continue()));
      }
      // 入口のスクリプトは読めて、途中の1つだけが無い
      if (kind === 'missing-module') await view.route('**/assets/*/view.js', route => route.fulfill({ status: 404, body: '' }));
      const room = await (await createBroadcaster(port)).room({ type: 'createRoom' });
      await view.goto(`${origin}/r/${room.roomId}`);
      if (kind === 'old-page') {
        await pill(view, '接続中');
        assert.equal(await view.locator('#load-error').isHidden(), true);
      } else {
        await view.locator('#load-error').waitFor({ state: 'visible' });
        assert.equal(await view.locator('#app').isHidden(), true);
        assert.equal(await view.locator('#boot-note').count(), 0);
        await shot(view, 'phone-load-error');
        // PC と横向きの2列でも、本体は消えて、案内が最初の画面に見える
        for (const size of [{ width: 1280, height: 720 }, { width: 899, height: 700 }, { width: 667, height: 375 }, { width: 568, height: 320 }, PHONE]) {
          const label = `${size.width}x${size.height}`;
          await view.setViewportSize(size);
          await view.evaluate(() => window.scrollTo(0, 0));
          assert.equal(await view.locator('#app').isHidden(), true, label);
          const notice = await box(view, '#load-error');
          assert.ok(notice.top >= 0 && notice.bottom <= size.height, `${label}: ${notice.top}-${notice.bottom}`);
          await shot(view, `load-error-${label}`);
        }
      }
      await wait(1000);
      // 読み込み直すのは一度だけ
      assert.equal(documents, 2, kind);
      assert.deepEqual(blocked, []);
      await stale.close();
    }

    // この版より前の HTML（main の視聴者ページ）から切り替える。版の無い URL を読むため、読み込み直して今の版になる
    const previous = await fs.readFile(path.join(__dirname, '../server/test/fixtures/viewer-previous.html'), 'utf8');
    const scripts = ['connection.js', 'sender.js', 'view-state.js', 'view.js', 'main.js'];
    const cases = {
      'どれもキャッシュに無い': [],
      // 前の版の main.js だけが残っている（ほかが無いまま動くと失敗する）
      'main.js だけがキャッシュにある': ['main.js'],
      'main.js だけがキャッシュに無い': scripts.slice(0, -1),
      '読み込み直しても前の版の HTML が返る': [],
    };
    for (const [label, cached] of Object.entries(cases)) {
      const context = await browser.newContext({ viewport: PHONE });
      await context.route(target => new URL(target).origin !== origin, route => route.abort());
      const view = await context.newPage();
      const again = label === '読み込み直しても前の版の HTML が返る';
      let documents = 0;
      await view.route(/\/r\//, route => {
        documents += 1;
        return documents === 1 || again ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: previous }) : route.continue();
      });
      for (const name of cached) {
        await view.route(`**/assets/${name}`, route => route.fulfill({ contentType: 'text/javascript', body: name === 'main.js' ? 'window.createViewerView();' : '' }));
      }
      const room = await (await createBroadcaster(port)).room({ type: 'createRoom' });
      await view.goto(`${origin}/r/${room.roomId}`);
      await until(() => documents === 2, label);
      if (!again) {
        await pill(view, '接続中');
        assert.equal(await view.locator('#boot-note').count(), 0, label);
      }
      await wait(1000);
      assert.equal(documents, 2, label);
      if (again) {
        // 読み込み直さない場合は、案内と手動のリンクを1つだけ出し、「接続しています…」は残さない
        const retry = view.getByRole('link', { name: '読み込み直す' });
        assert.equal(await retry.count(), 1);
        assert.equal(await view.getByRole('alert').getByText('ページを読み込めませんでした。').isVisible(), true);
        assert.equal(await view.locator('#app').isHidden(), true);
        await shot(view, 'phone-previous-page');
        await view.setViewportSize({ width: 320, height: 480 });
        await view.emulateMedia({ colorScheme: 'dark' });
        await shot(view, 'phone-previous-page-320-dark');
        // 押す前のページにもリンクが出ているため、読み込み直しの完了を待つ
        await Promise.all([view.waitForEvent('load'), retry.click()]);
        await until(() => documents === 3, label);
        await retry.waitFor();
      }
      await context.close();
    }

    // 前の版へ戻した直後は、今の版の HTML が読む資産がどれも無い。最初の HTML の案内がそのまま出る。
    // スタイルだけを読めた場合は、しばらく残ったときに出る
    for (const [label, missing] of [['資産がどれも無い', /\/assets\//], ['スクリプトがどれも無い', /\/assets\/.*\.js$/]]) {
      const context = await browser.newContext({ viewport: PHONE });
      await context.route(target => new URL(target).origin !== origin, route => route.abort());
      const view = await context.newPage();
      await view.route(missing, route => route.fulfill({ status: 404, body: '' }));
      const room = await (await createBroadcaster(port)).room({ type: 'createRoom' });
      await view.goto(`${origin}/r/${room.roomId}`);
      const note = view.locator('#boot-note');
      assert.equal(await note.textContent(), '表示が変わらないときは、ページを読み込み直してください。', label);
      if (label === 'スクリプトがどれも無い') assert.equal(await note.isVisible(), false, label);
      await note.waitFor({ state: 'visible', timeout: 10000 });
      await shot(view, label === '資産がどれも無い' ? 'phone-boot-note-unstyled' : 'phone-boot-note');
      await context.close();
    }

    await checkPicker();
    await checkComments({ browser, output, freePort, createBroadcaster, key: KEY, until, wait });

    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log(`視聴者ページの操作テストが完了しました。画像: ${output}`);
  } finally {
    await browser?.close();
    await relay.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
