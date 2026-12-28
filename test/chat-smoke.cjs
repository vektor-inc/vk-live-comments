// 視聴者ページのチャット一覧をブラウザ（非表示の Chromium）で操作して確かめる。事前に npm ci --prefix server と、Chromium の準備（npx playwright install chromium）が必要。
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

// 大きさの変化やスクロールの後の処理は描画の時に走るため、描画の更新が1回終わるのを待つ。
// 「変わらないこと」を確かめる前に使う
const painted = async view => {
  // 前の呼び出しの結果で成立しないように、呼び出しごとに記録を作る
  const frames = await view.evaluateHandle(() => {
    const state = { done: false };
    requestAnimationFrame(() => requestAnimationFrame(() => { state.done = true; }));
    return state;
  });
  // waitForFunction は Promise を返す関数の結果を待たないため、同期の関数で記録を読む
  await view.waitForFunction(state => state.done, frames, { timeout: 15000 });
};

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

// YouTube へのリンクの、見た目の高さと押せる範囲
async function checkLink(view, place, label) {
  const result = await view.locator(`#${place}-link`).evaluate(el => {
    el.scrollIntoView({ block: 'center' });
    const box = el.getBoundingClientRect();
    const area = getComputedStyle(el, '::after');
    const x = box.x + box.width / 2;
    const top = box.top + parseFloat(area.top);
    const bottom = top + parseFloat(area.height);
    const text = el.parentElement.querySelector('p').getBoundingClientRect();
    // 当たりの判定は画素へ丸められるため、端から 1.5px 内側で確かめる
    const hit = y => document.elementFromPoint(x, y)?.id;
    return {
      height: box.height,
      line: parseFloat(getComputedStyle(el).lineHeight),
      area: bottom - top,
      edges: [hit(top + 1.5), hit(bottom - 1.5)],
      above: hit(text.bottom - 1.5) === el.id,
      inside: bottom <= el.parentElement.getBoundingClientRect().bottom + .1,
    };
  });
  // 1行のリンクの高さは、行の高さのまま
  assert.ok(Math.abs(result.height - result.line) < .1, `${label}: ${result.height} / ${result.line}`);
  assert.ok(result.area >= 43.9, `${label}: ${result.area}`);
  assert.deepEqual(result.edges, [`${place}-link`, `${place}-link`], label);
  assert.equal(result.above, false, `${label} 直前の文`);
  assert.equal(result.inside, true, `${label} 下の端`);
}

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
    // 次のキー操作の前にスクロールが終わったことを待てるように記録する。
    // 直前の操作で起きた scrollend で成立しないように、ボタンを押した時点から、最下部に着いた終了だけを記録する
    const scrolled = await scroller.evaluateHandle(el => {
      const state = { el, ended: false };
      document.getElementById('chat-new').addEventListener('click', () => {
        const record = () => {
          if (el.scrollHeight - el.scrollTop - el.clientHeight > 2) return;
          state.ended = true;
          el.removeEventListener('scrollend', record);
        };
        el.addEventListener('scrollend', record);
      }, { capture: true, once: true });
      return state;
    });
    await button.click();
    await page.waitForFunction(({ el, ended }) => ended && el.scrollHeight - el.scrollTop - el.clientHeight <= 2, scrolled, { timeout: 15000 });
    await until(() => button.isHidden());

    // 一覧はキーボードでスクロールできる
    await scroller.focus();
    assert.equal(await scroller.evaluate(el => document.activeElement === el), true);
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

    // 帯が出た状態でコメントがあっても、低い画面の最初の画面にリアクションボタンが収まる
    const history = Array.from({ length: 50 }, (_, i) => ({ id: `s${i}`, name: `視聴者 ${i}`, text: `コメント ${i} 本文が少し長めの行です`, avatar: '', by: 'k', at: i }));
    for (const size of [{ width: 320, height: 480 }, { width: 320, height: 568 }, { width: 375, height: 550 }, { width: 375, height: 667 }, { width: 500, height: 600 }, { width: 568, height: 320 }, { width: 667, height: 375 }]) {
      for (const status of ['quota', 'unavailable', 'error']) {
        const label = `${status} ${size.width}x${size.height}`;
        const small = await browser.newContext({ viewport: size });
        await small.route(target => new URL(target).origin !== origin, route => route.abort());
        const view = await small.newPage();
        view.on('pageerror', error => errors.push(error.message));
        let socket;
        await view.routeWebSocket(/\/ws\/rooms\//, mocked => { socket = mocked; });
        await view.goto(`${origin}/r/${roomId}`);
        await until(() => socket, label);
        const deliver = message => socket.send(JSON.stringify(message));
        deliver({ type: 'reactionsEnabled', enabled: true });
        deliver({ type: 'video', videoId: VIDEO });
        deliver({ type: 'chatStatus', status });
        deliver({ type: 'chat', videoId: VIDEO, reset: true, items: [] });
        // 空の状態の文が欄からあふれた後で、直近の一覧が届く
        // 接続前にも文が出ているため、指定した状態の文になるまで待つ
        const lead = { quota: '本日の', unavailable: 'この配信の', error: 'チャットを取得できません。' }[status];
        await until(async () => (await view.locator('#chat-empty').textContent()).startsWith(lead), label);
        deliver({ type: 'chat', videoId: VIDEO, items: history });
        const list = view.locator('#chat-scroll');
        await until(async () => await view.locator('.chat-item').count() === 50, label);
        await until(async () => await list.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 2), `${label} 最下部`);
        await painted(view);
        assert.equal(await view.locator('#chat-new').isHidden(), true, label);
        assert.notEqual(await view.locator('#band-text').textContent(), '', label);
        const bottom = await view.locator('#buttons').evaluate(el => el.getBoundingClientRect().bottom);
        assert.ok(bottom <= size.height, `${label}: ${bottom}`);
        assert.equal(await view.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, label);
        await view.screenshot({ path: path.join(output, `chat-band-${status}-${size.width}x${size.height}.png`) });
        // 帯のリンクは、字の外側も押せる
        if (status !== 'error') {
          await checkLink(view, 'band', label);
          await view.evaluate(() => window.scrollTo(0, 0));
        }

        // さかのぼっている間に届くと、ボタンを画面の中に出せる
        await list.evaluate(el => { el.scrollTop = 0; });
        await wait(100);
        deliver({ type: 'chat', videoId: VIDEO, items: [{ ...history[0], id: 'later', at: 100 }] });
        const newer = view.locator('#chat-new');
        await until(async () => await newer.isVisible(), label);
        // ページとチャット列をスクロールすれば、固定したボタンの裏に隠れず、帯・一覧・ボタンが読める
        const reachable = locator => locator.evaluate(el => {
          el.scrollIntoView({ block: 'center' });
          const box = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        });
        for (const target of [view.locator('#band-text'), view.locator('.chat-item').first(), newer]) {
          assert.equal(await reachable(target), true, `${label} ${await target.getAttribute('id')}`);
        }
        await view.screenshot({ path: path.join(output, `chat-band-new-${status}-${size.width}x${size.height}.png`) });

        // キーボードで移動した帯のリンクと一覧は、固定したボタンの裏に隠れない
        await view.evaluate(() => window.scrollTo(0, 0));
        await view.locator('h1').evaluate(el => { el.tabIndex = -1; el.focus({ preventScroll: true }); });
        const focused = [];
        for (let i = 0; i < 8; i += 1) {
          await view.keyboard.press('Tab');
          const target = await view.evaluate(() => {
            const el = document.activeElement;
            if (el.closest('.reactions')) return null;
            const box = el.getBoundingClientRect();
            const reactions = document.querySelector('.reactions');
            const sticky = getComputedStyle(reactions).position === 'sticky';
            const limit = sticky ? Math.min(innerHeight, reactions.getBoundingClientRect().top) : innerHeight;
            return { id: el.id || el.tagName, top: box.top, bottom: box.bottom, limit };
          });
          if (!target) break;
          // 外部を止めているため、映像の欄（iframe）の中は確かめない
          if (target.id === 'IFRAME') continue;
          assert.ok(target.top >= -1 && target.bottom <= target.limit + 1, `${label}: ${JSON.stringify(target)}`);
          focused.push(target.id);
        }
        // 固定したボタンへ移動しても、ページは動かない
        const moved = await view.evaluate(() => {
          if (getComputedStyle(document.querySelector('.reactions')).position !== 'sticky') return [];
          const range = document.documentElement.scrollHeight - innerHeight;
          return [0, Math.min(40, range)].flatMap(y => [...document.querySelectorAll('.reaction')].map(button => {
            document.activeElement.blur();
            window.scrollTo(0, y);
            const before = window.scrollY;
            button.focus();
            return window.scrollY - before;
          }));
        });
        assert.deepEqual(moved.filter(Boolean), [], `${label}: ${moved}`);
        assert.ok(focused.includes('chat-scroll'), `${label}: ${focused}`);
        if (status !== 'error') assert.ok(focused.includes('band-link'), `${label}: ${focused}`);
        await small.close();
      }
    }

    // コメントが無い間の文は、欄からあふれていても先頭から見せる
    for (const [name, size, scale] of [['320x568', { width: 320, height: 568 }, ''], ['320x480', { width: 320, height: 480 }, ''], ['375x550', { width: 375, height: 550 }, ''], ['text200', PHONE, '200%']]) {
      const none = await browser.newContext({ viewport: size });
      await none.route(target => new URL(target).origin !== origin, route => route.abort());
      const view = await none.newPage();
      view.on('pageerror', error => errors.push(error.message));
      let socket;
      await view.routeWebSocket(/\/ws\/rooms\//, mocked => { socket = mocked; });
      await view.goto(`${origin}/r/${roomId}`);
      await until(() => socket, name);
      await view.evaluate(value => { document.documentElement.style.fontSize = value; }, scale);
      const deliver = message => socket.send(JSON.stringify(message));
      const list = view.locator('#chat-scroll');
      // 通知は順に処理されるため、後に送った通知が反映されれば、先の通知も処理されている
      const processed = async () => {
        for (const [enabled, state] of [[false, 'off'], [true, 'ready']]) {
          deliver({ type: 'reactionsEnabled', enabled });
          await until(async () => await view.locator('#buttons').getAttribute('data-state') === state, `${name} ${state}`);
        }
      };
      const head = async label => {
        await painted(view);
        assert.equal(await list.evaluate(el => el.scrollTop), 0, `${name} ${label}`);
        assert.ok(await view.locator('#chat-empty').evaluate(el => el.getBoundingClientRect().top >= document.getElementById('chat-scroll').getBoundingClientRect().top), `${name} ${label}`);
      };
      const chat = items => deliver({ type: 'chat', videoId: VIDEO, reset: true, items });
      deliver({ type: 'reactionsEnabled', enabled: true });
      // 接続前の表示も off のため、有効化の反映を待ってから続きを送る
      await until(async () => await view.locator('#buttons').getAttribute('data-state') === 'ready', `${name} 接続`);
      deliver({ type: 'video', videoId: VIDEO });
      deliver({ type: 'chatStatus', status: 'quota' });
      chat([]);
      await processed();
      assert.ok((await view.locator('#chat-empty').textContent()).startsWith('本日の'), name);
      // 欄からあふれていなければ、確かめたことにならない
      assert.ok(await list.evaluate(el => el.scrollHeight > el.clientHeight), name);
      await head('新しく開いた');
      // 文が後から差し替わる
      deliver({ type: 'chatStatus', status: 'unavailable' });
      await until(async () => (await view.locator('#chat-empty').textContent()).startsWith('この配信の'), name);
      await head('文の差し替え');
      const post = i => ({ id: `e${i}`, name: `視聴者 ${i}`, text: `コメント ${i}`, avatar: '', by: 'k', at: i });
      const many = Array.from({ length: 30 }, (_, i) => post(i));
      // 最初のコメントが届くと、最下部へ寄る
      deliver({ type: 'chat', videoId: VIDEO, items: many });
      const bottom = () => until(async () => await list.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 2), `${name} 最下部`);
      await until(async () => await view.locator('.chat-item').count() === 30, name);
      await bottom();
      chat([]);
      await until(async () => await view.locator('.chat-item').count() === 0, name);
      await head('空の一覧への入れ替え');
      deliver({ type: 'chat', videoId: VIDEO, items: [post(100)] });
      await until(async () => await view.locator('.chat-item').count() === 1, name);
      await bottom();
      deliver({ type: 'chatRemove', videoId: VIDEO, ids: ['e100'], authors: [] });
      await until(async () => await view.locator('.chat-item').count() === 0, name);
      await head('最後の1件の削除');
      await view.screenshot({ path: path.join(output, `chat-empty-${name}.png`) });
      await none.close();
    }

    // 文字の大きさを変えても、リンクの見た目の高さは1行のままで、押せる範囲は隣の文にかからず、箱の中に収まる
    for (const scale of ['12px', '16px', '32px']) {
      const sized = await browser.newContext({ viewport: { width: 500, height: 900 } });
      await sized.route(target => new URL(target).origin !== origin, route => route.abort());
      const view = await sized.newPage();
      view.on('pageerror', error => errors.push(error.message));
      let socket;
      await view.routeWebSocket(/\/ws\/rooms\//, mocked => { socket = mocked; });
      await view.goto(`${origin}/r/${roomId}`);
      await until(() => socket, scale);
      await view.evaluate(value => { document.documentElement.style.fontSize = value; }, scale);
      const deliver = message => socket.send(JSON.stringify(message));
      deliver({ type: 'reactionsEnabled', enabled: true });
      deliver({ type: 'video', videoId: VIDEO });
      deliver({ type: 'chatStatus', status: 'quota' });
      await view.locator('#empty-link').waitFor();
      await checkLink(view, 'empty', `空の状態 ${scale}`);
      assert.deepEqual(await view.locator('#chat-state').evaluate(el => {
        const style = getComputedStyle(el);
        return [style.rowGap, style.paddingTop, style.paddingLeft, parseFloat(style.paddingBottom).toFixed(1)];
      }), ['8px', '8px', '16px', { '12px': '19.2', '16px': '13.6', '32px': '20.0' }[scale]], scale);
      await view.screenshot({ path: path.join(output, `chat-link-empty-${scale}.png`) });
      deliver({ type: 'chat', videoId: VIDEO, items: history.slice(0, 1) });
      await view.locator('#band-link').waitFor();
      await checkLink(view, 'band', `帯 ${scale}`);
      assert.equal(await view.locator('#band').evaluate(el => getComputedStyle(el).paddingTop), scale === '32px' ? '20px' : '12px', scale);
      await view.screenshot({ path: path.join(output, `chat-link-band-${scale}.png`) });
      await sized.close();
    }

    // 同じ動画の一覧の入れ替えでは追放の記録を残し、別の動画では適用しない
    {
      const kept = await browser.newContext({ viewport: PHONE });
      await kept.route(target => new URL(target).origin !== origin, route => route.abort());
      const view = await kept.newPage();
      view.on('pageerror', error => errors.push(error.message));
      let socket;
      await view.routeWebSocket(/\/ws\/rooms\//, mocked => { socket = mocked; });
      await view.goto(`${origin}/r/${roomId}`);
      await until(() => socket, 'records');
      const deliver = message => socket.send(JSON.stringify(message));
      const post = (id, by) => ({ id, name: id, text: id, avatar: '', by, at: 1 });
      const replace = videoId => deliver({ type: 'chat', videoId, reset: true, items: [post('banned', 'k'), post(`other-${videoId}`, 'j')] });
      const shown = () => view.locator('.chat-item .chat-text').allTextContents();
      const expectShown = async expected => {
        await until(async () => JSON.stringify(await shown()) === JSON.stringify(expected), `records: ${expected}`);
      };
      deliver({ type: 'reactionsEnabled', enabled: true });
      replace(VIDEO);
      await expectShown(['banned', `other-${VIDEO}`]);
      deliver({ type: 'chatRemove', videoId: VIDEO, ids: [], authors: [{ by: 'k', before: 1 }] });
      await expectShown([`other-${VIDEO}`]);
      // 入れ替えの前と違うコメントにして、処理されたことが分かるようにする
      deliver({ type: 'chat', videoId: VIDEO, reset: true, items: [post('banned', 'k'), post('second', 'j')] });
      await expectShown(['second']);
      replace('abcdefghijk');
      await expectShown(['banned', 'other-abcdefghijk']);
      await kept.close();
    }

    // 文字を 200% にした場合と、PC の幅
    for (const [name, size, scale] of [['text200-phone', PHONE, '200%'], ['text200-pc', { width: 1280, height: 800 }, '200%'], ['pc-band', { width: 1280, height: 800 }, '100%']]) {
      const wide = await browser.newContext({ viewport: size });
      await wide.route(target => new URL(target).origin !== origin, route => route.abort());
      const view = await wide.newPage();
      let socket;
      await view.routeWebSocket(/\/ws\/rooms\//, mocked => { socket = mocked; });
      await view.goto(`${origin}/r/${roomId}`);
      await until(() => socket, name);
      await view.evaluate(value => { document.documentElement.style.fontSize = value; }, scale);
      for (const message of [{ type: 'reactionsEnabled', enabled: true }, { type: 'video', videoId: VIDEO }, { type: 'chatStatus', status: 'quota' }, { type: 'chat', videoId: VIDEO, items: history }]) socket.send(JSON.stringify(message));
      await until(async () => await view.locator('.chat-item').count() === 50, name);
      assert.equal(await view.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, name);
      await view.locator('#buttons').scrollIntoViewIfNeeded();
      const buttonBox = await view.locator('#buttons').boundingBox();
      assert.ok(buttonBox.y >= 0 && buttonBox.y < size.height, `${name}: ${buttonBox.y}`);
      await view.evaluate(() => window.scrollTo(0, 0));
      await view.screenshot({ path: path.join(output, `chat-${name}.png`), fullPage: true });
      await wide.close();
    }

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
