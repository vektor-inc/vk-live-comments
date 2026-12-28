// 実際の中継サーバー（server/）とつないで、接続から配信画面の表示までを確かめる。
// 事前に npm ci --prefix server と、Chromium の準備（npx playwright install chromium）が必要。
const { _electron: electron, chromium } = require('playwright');
const AppWebSocket = require('ws');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const net = require('node:net');
const { createRelayServer } = require('../server/src/server.cjs');

const KEY = 'dummy-broadcaster-key-for-smoke-test-0001';
const ORIGIN = 'https://live.example.test';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition) {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await wait(20);
  }
  throw new Error('条件が満たされません。');
}

// リアクションの出現と消去を、画面の中で記録する。表示は画面の時計で消えるため、Node 側で待ってから
// 数えると、負荷で往復が延びた時に結果が変わる。記録は、消えた後でも読める
const recordReactions = overlay => overlay.evaluate(() => {
  globalThis.observer?.disconnect();
  globalThis.shown = [];
  const log = globalThis.reactionLog = { added: [], peak: 0, deliveries: [], offAt: null };
  const lane = document.getElementById('reactions');
  const entries = new Map();
  // アプリより後に登録するので、呼ばれた時点でアプリの処理は終わっている
  if (!globalThis.subscribed) {
    globalThis.subscribed = true;
    window.liveComments.onReactions(counts => { globalThis.reactionLog.deliveries.push(counts); });
    // 出力ウィンドウのアプリは state を受け取らないので、届くのは markOff の目印だけ
    window.liveComments.onState(() => { globalThis.reactionLog.offAt ??= performance.now(); });
  }
  globalThis.observer = new MutationObserver(records => {
    const at = performance.now();
    for (const record of records) {
      for (const node of record.addedNodes) {
        const entry = {
          reaction: node.matches('.reaction'), type: node.dataset.type, tag: node.tagName, text: node.textContent, childCount: node.childElementCount,
          width: node.offsetWidth, height: node.offsetHeight, fontSize: parseFloat(getComputedStyle(node).fontSize),
          animations: node.getAnimations().length, loaded: node.naturalWidth > 0, addedAt: at, removedAt: null,
        };
        node.addEventListener('load', () => { entry.loaded = node.naturalWidth > 0; }, { once: true });
        entries.set(node, entry);
        log.added.push(entry);
        globalThis.shown.push(entry.type);
      }
      for (const node of record.removedNodes) if (entries.has(node)) entries.get(node).removedAt = at;
    }
    log.peak = Math.max(log.peak, lane.childElementCount);
  });
  globalThis.observer.observe(lane, { childList: true });
});

// 見た目の指定と後始末の確認はクラスに頼るため、記録を読むたびに、追加された全要素に付いていることも確かめる
async function readLog(overlay) {
  const log = await overlay.evaluate(() => globalThis.reactionLog);
  assert.deepEqual(log.added.filter(entry => !entry.reaction), []);
  return log;
}

// クラスの有無によらず、表示領域に残っている要素を数える
const shownCount = overlay => overlay.evaluate(() => document.getElementById('reactions').childElementCount);

// 記録を始めてから count 個が現れるまで待ち、ちょうど count 個が同時に出ていたことを確かめる
async function appeared(overlay, count) {
  await overlay.waitForFunction(count => globalThis.reactionLog.added.length >= count, count, { timeout: 8000 });
  const log = await readLog(overlay);
  assert.equal(log.added.length, count);
  assert.equal(log.peak, count);
  return log;
}

// 出力ウィンドウの setTimeout / clearTimeout を、テストが進める時計に差し替える。表示時間はこの時計だけで進むので、
// 負荷に左右されない。performance.now は本物のまま。Playwright の clock は管理画面にも及び、元に戻せないので使わない
const holdTimers = overlay => overlay.evaluate(() => {
  const real = { setTimeout: window.setTimeout, clearTimeout: window.clearTimeout };
  const tasks = new Map();
  let now = 0;
  let lastId = 0;
  // 本物のタイマーの番号と重ならないように、負の番号を使う
  window.setTimeout = (callback, ms = 0) => { tasks.set(--lastId, { callback, due: now + ms }); return lastId; };
  window.clearTimeout = id => { if (!tasks.delete(id)) real.clearTimeout.call(window, id); };
  globalThis.testClock = {
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const [next] = [...tasks].filter(([, task]) => task.due <= end).sort((a, b) => a[1].due - b[1].due);
        if (!next) break;
        tasks.delete(next[0]);
        now = next[1].due;
        next[1].callback();
      }
      now = end;
    },
    release() {
      Object.assign(window, real);
      return tasks.size;
    },
  };
});
const advance = (overlay, ms) => overlay.evaluate(ms => globalThis.testClock.advance(ms), ms);

// 本物のタイマーに戻す。残ったタイマーがあると後の確認に影響するので、無いことも確かめる
async function releaseTimers(overlay) {
  assert.equal(await overlay.evaluate(() => globalThis.testClock.release()), 0);
}

// 静止表示は、始まってから1.2秒の時点で消える
async function assertStillLifetime(overlay, count) {
  await advance(overlay, 1199);
  assert.equal(await shownCount(overlay), count);
  await advance(overlay, 1);
  assert.equal(await shownCount(overlay), 0);
}

// オフから消えるまでの時間は、管理画面・メインプロセス・出力ウィンドウの3区間を、それぞれの時計で測って足す。
// プロセスの間の配送待ちは入らないので、負荷で配送が遅れても差は広がらない

// メインプロセスの処理の入口を順に記録する。アプリがハンドラーを登録する前に -r で読み込み、登録を見届けたら元に戻す
function recordIpcEntries() {
  const { ipcMain } = require('electron');
  const handle = ipcMain.handle;
  const waiting = new Set(['get-state', 'reactions-enabled']);
  globalThis.ipcEntries = [];
  ipcMain.handle = (channel, listener) => {
    const record = waiting.delete(channel);
    if (!waiting.size) ipcMain.handle = handle;
    handle.call(ipcMain, channel, record ? (...args) => {
      globalThis.ipcEntries.push({ channel, at: performance.now() });
      return listener(...args);
    } : listener);
  };
}

// 管理画面の区間は、変更イベントの発生から、アプリの処理が終わるまで。終わりに get-state を呼び、
// メインプロセスに reactions-enabled が先に届くことで、アプリの呼び出しまでを測れていることを確かめる
const timeOffChange = page => page.evaluate(() => {
  let start;
  globalThis.offChange = null;
  window.addEventListener('change', event => { start = event.timeStamp; }, { capture: true, once: true });
  window.addEventListener('change', () => {
    globalThis.offChange = { ms: performance.now() - start, sentinel: window.liveComments.getState() };
  }, { once: true });
});
const offChangeMs = page => page.evaluate(async () => {
  await globalThis.offChange.sentinel;
  return globalThis.offChange.ms;
});

// メインプロセスの区間は、reactions-enabled の処理の入口から、オフの通知を送る直前まで。そこで同じ出力ウィンドウへ
// 目印を送り、出力ウィンドウの区間の起点にする。届く順は送った順なので、アプリがオフを処理する時間はすべて入る
const markOff = app => app.evaluate(({ BrowserWindow }) => {
  const { webContents } = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('overlay.html'));
  const send = webContents.send;
  globalThis.ipcEntries.length = 0;
  globalThis.offMainMs = null;
  webContents.send = (channel, ...args) => {
    if (channel === 'overlay' && !args[0].reactions.enabled) {
      const [entry] = globalThis.ipcEntries;
      if (entry) globalThis.offMainMs ??= performance.now() - entry.at;
      send.call(webContents, 'state', null);
    }
    send.call(webContents, channel, ...args);
  };
  globalThis.unmarkOff = () => { webContents.send = send; };
});

// オフが届いた後に、表示中の count 個がすべて消える。消し方（まとめてか1つずつか）は問わない
function assertCleared(log, count, { manager, main }) {
  assert.equal(log.added.length, count);
  assert.notEqual(log.offAt, null);
  assert.ok(Number.isFinite(manager) && Number.isFinite(main), `測れていない区間があります: 管理画面 ${manager}, メイン ${main}`);
  for (const { removedAt } of log.added) assert.notEqual(removedAt, null);
  const overlay = log.added.map(({ removedAt }) => removedAt - log.offAt);
  const [first, last] = [Math.min(...overlay), Math.max(...overlay)];
  const detail = `オフから消えるまで(ms) ${count}個: 合計 ${(manager + main + last).toFixed(1)} = 管理画面 ${manager.toFixed(1)} + メイン ${main.toFixed(1)} + 出力画面 ${last.toFixed(1)}`;
  console.log(detail);
  assert.ok(first >= 0 && manager + main + last < 500, detail);
}

// アプリと中継サーバーの間に挟み、通信を切れるようにする
function createProxy(port) {
  const sockets = new Set();
  let blocked = false;
  let rooms = 0;
  const server = net.createServer(client => {
    if (blocked) { client.destroy(); return; }
    const upstream = net.connect(port, '127.0.0.1');
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
    }
    client.pipe(upstream).pipe(client);
    // 配信者へ届くフレームは平文なので、ルームに入った応答を数えられる
    upstream.on('data', data => { rooms += data.toString().split('"type":"room"').length - 1; });
  });
  return {
    get rooms() { return rooms; },
    listen: () => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    cut() { blocked = true; for (const socket of sockets) socket.destroy(); },
    restore() { blocked = false; },
    close() { this.cut(); server.close(); },
  };
}

// 視聴者ページの代わりの接続。連打制限は接続元ごとにも数えるため、接続元を1つずつ変える
let viewers = 0;
async function createViewer(port, roomId) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/rooms/${roomId}`, { headers: { Origin: ORIGIN, 'Fly-Client-IP': `192.0.2.${++viewers}` } });
  const messages = [];
  socket.addEventListener('message', event => messages.push(JSON.parse(event.data)));
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject); });
  return { socket, messages, react: counts => socket.send(JSON.stringify({ type: 'reaction', counts })) };
}

// 中継サーバーが配る視聴者ページを、公開用のオリジンのまま手元のサーバーで開く
async function openViewerPage(browser, port, roomId) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.route(() => true, async route => {
    const target = new URL(route.request().url());
    if (target.origin !== ORIGIN) return route.abort();
    const response = await fetch(`http://127.0.0.1:${port}${target.pathname}`);
    return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
  });
  await context.routeWebSocket(/\/ws\/rooms\//, socket => {
    const upstream = new AppWebSocket(`ws://127.0.0.1:${port}/ws/rooms/${roomId}`, { headers: { Origin: ORIGIN, 'Fly-Client-IP': '192.0.2.200' } });
    upstream.on('message', data => socket.send(data.toString()));
    socket.onMessage(message => upstream.send(message));
    socket.onClose(() => upstream.close());
  });
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/r/${roomId}`);
  return page;
}

(async () => {
  const root = path.join(__dirname, '..');
  const output = process.env.VK_LIVE_COMMENTS_SCREENSHOTS || path.join(root, 'artifacts');
  await fs.mkdir(output, { recursive: true });
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-reaction-smoke-'));
  const relay = createRelayServer({ broadcasterKey: KEY, port: 0, host: '127.0.0.1', allowedOrigin: ORIGIN, trustFlyClientIp: true });
  const { port } = await relay.listen();
  const proxy = createProxy(port);
  const proxyUrl = `ws://127.0.0.1:${await proxy.listen()}`;
  let logs = '';
  let app;
  const recorder = path.join(profile, 'record-ipc-entries.cjs');
  await fs.writeFile(recorder, `(${recordIpcEntries})();`);
  const launch = async () => {
    app = await electron.launch({ args: ['-r', recorder, root, '--smoke-test'], env: { ...process.env, VK_LIVE_COMMENTS_TEST_DATA: profile } });
    for (const stream of [app.process().stdout, app.process().stderr]) stream.on('data', data => { logs += data; });
    const page = await app.waitForEvent('window', { predicate: p => p.url().endsWith('index.html') });
    await page.waitForSelector('#relay-form');
    const overlay = app.windows().find(p => p.url().endsWith('overlay.html'));
    for (const target of [page, overlay]) target.on('console', message => { logs += message.text(); });
    return { page, overlay };
  };
  let viewer;
  let browser;
  try {
    let { page, overlay } = await launch();
    await overlay.emulateMedia({ reducedMotion: 'no-preference' });
    await overlay.setViewportSize({ width: 1280, height: 720 });
    const gone = () => overlay.waitForFunction(() => document.getElementById('reactions').childElementCount === 0, null, { timeout: 8000 });
    const status = text => page.waitForFunction(text => document.getElementById('relay-status').textContent === text, text, { timeout: 15000 });

    // 中継サーバーに接続していなくても、表示を試せる
    assert.equal(await page.locator('#relay-status').textContent(), '未接続');
    await recordReactions(overlay);
    await page.locator('#test-reactions').click();
    await overlay.waitForFunction(() => globalThis.reactionLog.added.length >= 10 && globalThis.reactionLog.added.every(entry => entry.loaded), null, { timeout: 8000 });
    const { added: tested, peak } = await readLog(overlay);
    assert.equal(tested.length, 10);
    assert.equal(peak, 10);
    assert.deepEqual([...new Set(tested.map(entry => entry.type))].sort(), ['clap', 'cracker', 'heart', 'hundred', 'surprised']);
    await gone();

    // 映像の欄が空で未編集なら、配信URL の欄の有効な値を写す（送信はしない）
    const videoMessage = page.locator('#viewer-video-message');
    const videoText = text => page.waitForFunction(text => document.getElementById('viewer-video-message').textContent.startsWith(text), text, { timeout: 5000 });
    await page.locator('#video-url').fill('https://youtu.be/dQw4w9WgXcQ');
    await page.locator('#video-url').press('Tab');
    await page.waitForFunction(() => document.getElementById('viewer-video').value === 'https://youtu.be/dQw4w9WgXcQ');
    assert.equal(await videoMessage.textContent(), '接続すると、この映像を視聴者ページに反映します。');
    assert.equal(await page.locator('#apply-video').isDisabled(), true);

    // 通常の平文 URL は拒否し、接続キーが違う場合は再接続しない
    await page.locator('#relay-url').fill('http://127.0.0.1:1');
    await page.locator('#relay-key').fill(KEY);
    const message = page.locator('#relay-message');
    await page.locator('#relay-connect').click();
    await page.waitForFunction(() => document.getElementById('relay-message').classList.contains('error'));
    assert.match(await message.textContent(), /https:\/\//);
    // 失敗した場合は、入力を残す
    await page.waitForFunction(() => !document.getElementById('relay-key').disabled);
    assert.equal(await page.locator('#relay-key').inputValue(), KEY);
    assert.equal(await page.locator('#notice').isHidden(), true);
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.viewer-section').screenshot({ path: path.join(output, `viewer-section-input-error-${theme}.png`) });
    }
    await page.emulateMedia({ colorScheme: null });
    await page.locator('#relay-url').fill(proxyUrl);
    await page.locator('#relay-key').fill('wrong-broadcaster-key-for-smoke-test-0001');
    await page.locator('#relay-connect').click();
    await status('接続エラー');
    assert.match(await message.textContent(), /接続キーが違います/);
    assert.equal(await page.locator('#relay-connect').textContent(), '再接続する');
    assert.equal(await page.locator('#relay-key').inputValue(), 'wrong-broadcaster-key-for-smoke-test-0001');
    assert.equal(await page.locator('#relay-key-status').textContent(), '未保存');
    // 空の状態通知の要素は、隠さずに置いておく
    assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('copy-status')).display), 'block');

    // 未接続のときは、リアクション欄から視聴者ページの設定へ移動できる
    await page.locator('.reaction-settings').screenshot({ path: path.join(output, 'reaction-settings-offline.png') });
    await page.locator('.viewer-section').screenshot({ path: path.join(output, 'viewer-section-error.png') });

    // 接続すると部屋ができ、公開 URL が出る
    await page.locator('#relay-key').fill(KEY);
    await page.locator('#relay-connect').click();
    await status('接続中');
    await page.waitForFunction(() => document.getElementById('viewer-url').value.startsWith('https://live.example.test/r/'));
    const viewerUrl = await page.locator('#viewer-url').inputValue();
    const roomId = viewerUrl.split('/').at(-1);
    await page.waitForFunction(() => document.getElementById('relay-key').value === '');
    assert.equal(await page.locator('#relay-key-status').textContent(), '保存済み');

    // コピーは利用者のクリップボードを使わず、書き込む値だけを確かめる
    await app.evaluate(({ clipboard }) => { clipboard.writeText = text => { globalThis.copied = text; }; });
    await page.locator('#copy-viewer-url').click();
    await page.waitForFunction(() => document.getElementById('copy-status').textContent === 'コピーしました');
    assert.equal(await app.evaluate(() => globalThis.copied), viewerUrl);

    // 視聴者のリアクションが配信画面に出る
    viewer = await createViewer(port, roomId);

    // 先に入力した映像は、部屋に入った時点で届く
    const videos = () => viewer.messages.filter(m => m.type === 'video').map(m => m.videoId);
    await until(() => videos().at(-1) === 'dQw4w9WgXcQ');
    await videoText('視聴者ページに反映しました。');
    // 形式の誤りでは、映している映像を変えない
    await page.locator('#viewer-video').fill('https://studio.youtube.com/video/abcdefghijk/livestreaming');
    await videoText('まだ反映していません。');
    await page.locator('#apply-video').click();
    await videoText('YouTube の配信 URL として読み取れません。');
    assert.equal(videos().at(-1), 'dQw4w9WgXcQ');
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.viewer-section').screenshot({ path: path.join(output, `viewer-video-invalid-${theme}.png`) });
    }
    await page.emulateMedia({ colorScheme: null });
    // 空で反映すると消え、キーボードの Enter でも反映できる
    await page.locator('#viewer-video').fill('');
    await page.locator('#apply-video').click();
    await videoText('視聴者ページの映像を消しました。');
    await until(() => videos().at(-1) === '');
    await page.locator('#viewer-video').fill('https://www.youtube.com/watch?v=abcdefghijk');
    await page.locator('#viewer-video').press('Enter');
    await videoText('視聴者ページに反映しました。');
    await until(() => videos().at(-1) === 'abcdefghijk');
    await recordReactions(overlay);
    viewer.react({ heart: 2, clap: 1 });
    await appeared(overlay, 3);
    await gone();

    // 実際の視聴者ページのパネルから送った絵文字が、配信画面に文字として出る
    browser = await chromium.launch();
    const viewerPage = await openViewerPage(browser, port, roomId);
    await viewerPage.waitForFunction(() => document.getElementById('buttons').dataset.state === 'ready');
    await recordReactions(overlay);
    await holdTimers(overlay);
    await viewerPage.getByRole('button', { name: 'ほかの絵文字を選ぶ' }).click();
    await viewerPage.getByRole('button', { name: '炎を送る' }).click();
    await viewerPage.getByRole('button', { name: 'コーヒーを送る' }).click();
    const emojis = (await appeared(overlay, 2)).added;
    assert.deepEqual(emojis.map(entry => [entry.tag, entry.type, entry.text]), [['SPAN', '🔥', '🔥'], ['SPAN', '☕', '☕']]);
    // 画像と同じ大きさの箱で、字の大きさも箱に合わせる
    for (const { width, height, fontSize } of emojis) {
      assert.ok(Math.abs(width - height) <= 1 && Math.abs(width - fontSize) <= 1, `${width}x${height} ${fontSize}`);
    }
    await overlay.evaluate(() => {
      document.body.style.background = '#6b7480';
      for (const element of document.querySelectorAll('.reaction')) {
        for (const animation of element.getAnimations()) { animation.pause(); animation.currentTime = 700; }
      }
    });
    await overlay.screenshot({ path: path.join(output, 'reactions-emoji.png') });
    await overlay.evaluate(() => {
      document.body.style.background = '';
      for (const element of document.querySelectorAll('.reaction')) for (const animation of element.getAnimations()) animation.play();
    });
    await browser.close();
    await advance(overlay, 10000);
    await releaseTimers(overlay);
    await gone();

    // 24個の上限は5種類と共通で、種類ごとに順番に出す。名前は HTML として挿入しない
    const deliver = counts => app.evaluate(({ BrowserWindow }, counts) => {
      BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('overlay.html')).webContents.send('reactions', counts);
    }, counts);
    await recordReactions(overlay);
    await deliver({ '🔥': 24, '☕': 24, heart: 24 });
    const mixed = (await appeared(overlay, 24)).added;
    assert.deepEqual(['heart', '🔥', '☕'].map(type => mixed.filter(entry => entry.type === type).length), [8, 8, 8]);
    await gone();
    await recordReactions(overlay);
    await deliver({ '<b>x</b>': 1 });
    assert.deepEqual((await appeared(overlay, 1)).added.map(entry => [entry.text, entry.childCount]), [['<b>x</b>', 0]]);
    await gone();

    // 多くの視聴者が押しても、24個で頭打ちになる（中継サーバーは1接続あたり5秒で10回まで）
    const crowd = await Promise.all(Array.from({ length: 4 }, () => createViewer(port, roomId)));
    await recordReactions(overlay);
    await holdTimers(overlay);
    for (const [index, type] of ['heart', 'clap', 'surprised', 'cracker'].entries()) crowd[index].react({ [type]: 10 });
    // 24個は3接続分で埋まる。残りが後から届くと、消えた後の表示や次の確認に混ざるので、4接続分が届ききるまで待つ
    await overlay.waitForFunction(() => ['heart', 'clap', 'surprised', 'cracker'].every(type =>
      globalThis.reactionLog.deliveries.reduce((sum, counts) => sum + (counts[type] ?? 0), 0) >= 10), null, { timeout: 8000 });
    assert.equal(await shownCount(overlay), 24);
    for (const member of crowd) member.socket.close();
    // 視聴者の分で満杯の間は、試し表示を押しても増えない。100点は試し表示だけに含まれるので、到着を見分けられる
    await page.locator('#test-reactions').click();
    await overlay.waitForFunction(() => globalThis.reactionLog.deliveries.some(counts => counts.hundred), null, { timeout: 8000 });
    const full = await readLog(overlay);
    assert.equal(full.peak, 24);
    assert.equal(full.added.length, 24);
    // すべて消えた後にも、超えた分は出ない
    await advance(overlay, 10000);
    assert.equal(await shownCount(overlay), 0);
    assert.equal((await readLog(overlay)).added.length, 24);
    await releaseTimers(overlay);
    // 桁違いの回数が渡っても、24個を超える要素は作らない
    await gone();
    await recordReactions(overlay);
    await deliver({ heart: 1e9, hundred: 1e9 });
    await appeared(overlay, 24);
    const layout = await overlay.evaluate(() => ({
      width: innerWidth,
      lane: document.getElementById('reactions').getBoundingClientRect().toJSON(),
      layers: ['reactions', 'chat-stream', 'card'].map(id => Number(getComputedStyle(document.getElementById(id)).zIndex)),
    }));
    assert.ok(Math.abs(layout.lane.width - layout.width * .1) < 1);
    assert.ok(Math.abs(layout.lane.right - layout.width) < 1);
    assert.ok(layout.layers[0] < layout.layers[1] && layout.layers[0] < layout.layers[2]);

    // 右帯の見た目を、コメントと一緒に撮る
    await page.evaluate(async () => {
      await window.liveComments.setAutoDisplay(false);
      await window.liveComments.setReviewSeconds(0);
      await window.liveComments.add({ author: 'テスト花子', text: 'いまの説明、とても参考になりました' });
      await window.liveComments.select((await window.liveComments.getState()).comments[0].id);
      await window.liveComments.setChatStream({ enabled: true, count: 3, position: 'top-left', fontSize: 24 });
    });
    const freeze = () => overlay.evaluate(() => {
      document.body.style.background = '#6b7480';
      for (const [index, image] of [...document.querySelectorAll('.reaction')].entries()) {
        for (const animation of image.getAnimations()) { animation.pause(); animation.currentTime = 500 + index * 220; }
      }
    });
    await gone();
    await recordReactions(overlay);
    await page.locator('#test-reactions').click();
    await appeared(overlay, 10);
    await freeze();
    await overlay.screenshot({ path: path.join(output, 'reactions-right.png') });

    // チャットストリームが右側なら、左端の帯に出す
    await page.evaluate(() => window.liveComments.setChatStream({ enabled: true, count: 3, position: 'top-right', fontSize: 24 }));
    await overlay.waitForFunction(() => document.getElementById('reactions').dataset.side === 'left');
    assert.equal(await overlay.locator('#reactions').evaluate(el => el.getBoundingClientRect().left), 0);
    await gone();
    await recordReactions(overlay);
    await page.locator('#test-reactions').click();
    await appeared(overlay, 10);
    await freeze();
    await overlay.screenshot({ path: path.join(output, 'reactions-left.png') });
    await overlay.evaluate(() => { document.body.style.background = ''; });

    // 管理画面の2欄を撮る
    await page.setViewportSize({ width: 1180, height: 820 });
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.reaction-settings').screenshot({ path: path.join(output, `reaction-settings-${theme}.png`) });
      await page.locator('.viewer-section').screenshot({ path: path.join(output, `viewer-section-${theme}.png`) });
      await page.screenshot({ path: path.join(output, `manager-relay-${theme}.png`), fullPage: true });
    }
    // ウィンドウの最小幅でも、公開 URL の行が崩れないことを撮る
    await page.setViewportSize({ width: 820, height: 620 });
    for (const theme of ['light']) {
      await page.emulateMedia({ colorScheme: theme });
      await page.locator('.viewer-section').screenshot({ path: path.join(output, 'viewer-section-narrow.png') });
      await page.locator('.reaction-settings').screenshot({ path: path.join(output, 'reaction-settings-narrow.png') });
    }

    // オフにすると表示中のものがすぐ消え、視聴者ページへ伝わる
    // 時計を止めて、自然には消えない状態でオフにする
    const turnOff = async count => {
      assert.equal(await shownCount(overlay), count);
      await markOff(app);
      await timeOffChange(page);
      await page.locator('#reaction-enabled').uncheck();
      await gone();
      const manager = await offChangeMs(page);
      const { main, entries } = await app.evaluate(() => ({ main: globalThis.offMainMs, entries: globalThis.ipcEntries.map(entry => entry.channel) }));
      assert.deepEqual(entries.slice(0, 2), ['reactions-enabled', 'get-state']);
      assertCleared(await readLog(overlay), count, { manager, main });
      await app.evaluate(() => globalThis.unmarkOff());
      await releaseTimers(overlay);
    };
    await gone();
    await recordReactions(overlay);
    await holdTimers(overlay);
    await page.locator('#test-reactions').click();
    await appeared(overlay, 10);
    await turnOff(10);
    await page.waitForFunction(() => document.getElementById('reaction-status').textContent === '非表示');
    assert.equal(await page.locator('#test-reactions').isDisabled(), true);
    await until(() => viewer.messages.at(-1).enabled === false);
    assert.deepEqual(viewer.messages.at(-1), { type: 'reactionsEnabled', enabled: false });

    // オフの間にアプリへ届いても出さない。メインプロセスは送らず、出力ウィンドウも描かない
    await recordReactions(overlay);
    await app.evaluate(({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('overlay.html'));
      const send = webContents.send.bind(webContents);
      globalThis.reactionSends = 0;
      webContents.send = (channel, ...args) => { if (channel === 'reactions') globalThis.reactionSends++; send(channel, ...args); };
    });
    await page.evaluate(() => window.liveComments.testReactions());
    assert.equal(await app.evaluate(() => globalThis.reactionSends), 0);
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('overlay.html')).webContents.send('reactions', { heart: 3 });
    });
    // 出力ウィンドウに届いた後で確かめる
    await overlay.waitForFunction(() => globalThis.reactionLog.deliveries.length === 1, null, { timeout: 8000 });
    assert.deepEqual(await overlay.evaluate(() => globalThis.shown), []);
    await page.locator('#reaction-enabled').check();
    await until(() => viewer.messages.at(-1).enabled === true);

    // 通信が切れると自動で同じ部屋へ戻り、切れていた間のリアクションは一度も出ない
    await recordReactions(overlay);
    let joined = proxy.rooms;
    proxy.cut();
    await status('再接続中…');
    assert.equal(await page.locator('#viewer-url').inputValue(), viewerUrl);
    viewer.react({ heart: 4 });
    await wait(600);
    proxy.restore();
    await until(() => proxy.rooms > joined);
    viewer.react({ cracker: 1 });
    await overlay.waitForFunction(() => globalThis.shown.includes('cracker'));
    // 同じ部屋へ戻った後も、映像の指定は保たれる
    await videoText('視聴者ページに反映しました。');
    // 中継サーバーがまとめて送る間隔より長く待ち、遅れて届くものが無いことを確かめる
    await wait(1000);
    assert.deepEqual(await overlay.evaluate(() => globalThis.shown), ['cracker']);
    await gone();

    // 切断してから接続し直しても、同じ公開 URL で過去分は出ない
    await page.locator('#relay-disconnect').click();
    await status('未接続');
    assert.equal(await page.locator('#viewer-url-block').isHidden(), true);
    await recordReactions(overlay);
    viewer.react({ clap: 2 });
    await wait(600);
    joined = proxy.rooms;
    await page.locator('#relay-connect').click();
    await until(() => proxy.rooms > joined);
    await page.waitForFunction(url => document.getElementById('viewer-url').value === url, viewerUrl);
    viewer.react({ hundred: 1 });
    await overlay.waitForFunction(() => globalThis.shown.includes('hundred'));
    await wait(1000);
    assert.deepEqual(await overlay.evaluate(() => globalThis.shown), ['hundred']);
    await gone();

    // 浮かんでいる途中で動きを減らす設定にすると、その場の位置・大きさ・濃さで止まり、約1.2秒で消える。
    // 表示時間はテスト用の時計で進める（浮かぶ動きは時計で止まらないので、アニメーションの側で止める）
    const appearance = () => overlay.evaluate(() => [...document.getElementById('reactions').children].map(image => {
      const { x, y, width, height } = image.getBoundingClientRect();
      return [x, y, width, height, Number(getComputedStyle(image).opacity)];
    }));
    const floatThenReduce = async () => {
      await gone();
      await recordReactions(overlay);
      await holdTimers(overlay);
      await page.locator('#test-reactions').click();
      await appeared(overlay, 10);
      // 偶数番目は開始待ち、奇数番目は浮かんでいる途中にして止める
      const waiting = await overlay.evaluate(() => [...document.getElementById('reactions').children].map((image, index) => {
        const [animation] = image.getAnimations();
        const { delay, duration } = animation.effect.getTiming();
        animation.pause();
        animation.currentTime = index % 2 ? delay + duration * (.15 + index * .06) : delay / 2;
        return animation.effect.getComputedTiming().progress === 0;
      }));
      assert.deepEqual(waiting, waiting.map((_, index) => index % 2 === 0));
      // 出てから時間がたった後に切り替えて、切り替えた時点から数え直すことを確かめられるようにする
      await advance(overlay, 600);
      const before = await appearance();
      assert.equal(before.length, 10);
      await overlay.emulateMedia({ reducedMotion: 'reduce' });
      await overlay.waitForFunction(() => [...document.getElementById('reactions').children].every(image => !image.getAnimations().length), null, { timeout: 8000 });
      return before;
    };
    const before = await floatThenReduce();
    const after = await appearance();
    assert.equal(after.length, before.length);
    for (const [index, values] of after.entries()) {
      if (index % 2) {
        for (const [key, value] of values.entries()) assert.ok(Math.abs(value - before[index][key]) < .5 / (key === 4 ? 50 : 1), `${index}番目の${key}: ${before[index][key]} → ${value}`);
      } else {
        // 開始待ちだったものは、見える状態で画面内に置く
        assert.equal(before[index][4], 0);
        assert.equal(values[4], 1, `${index}番目の濃さ`);
        const [, y, , height] = values;
        assert.ok(y >= 0 && y + height <= await overlay.evaluate(() => innerHeight), `${index}番目の高さの位置: ${y}`);
      }
    }
    await overlay.screenshot({ path: path.join(output, 'reactions-reduced.png') });
    await assertStillLifetime(overlay, 10);
    await releaseTimers(overlay);

    // 止めたものも上限に数え、表示をオフにするとすぐ消える
    await overlay.emulateMedia({ reducedMotion: 'no-preference' });
    await floatThenReduce();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('overlay.html')).webContents.send('reactions', { heart: 1e9 });
    });
    await appeared(overlay, 24);
    await turnOff(24);
    await page.waitForFunction(() => !document.getElementById('reaction-enabled').disabled);
    await page.locator('#reaction-enabled').check();
    await page.waitForFunction(() => !document.getElementById('test-reactions').disabled);

    // 動きを減らす設定では、動かさず約1.2秒で消す
    await recordReactions(overlay);
    await holdTimers(overlay);
    await page.locator('#test-reactions').click();
    const still = (await appeared(overlay, 10)).added;
    assert.deepEqual(still.map(entry => entry.animations), still.map(() => 0));
    await assertStillLifetime(overlay, 10);
    await releaseTimers(overlay);

    // OBS用の表示方法でも出る
    await page.locator('#output-mode').selectOption('obs');
    await page.waitForFunction(async () => (await window.liveComments.getState()).outputMode === 'obs');
    await recordReactions(overlay);
    viewer.react({ hundred: 1 });
    await appeared(overlay, 1);

    // 接続キーは画面の状態・ファイルの平文・ログに出ない
    assert.equal(JSON.stringify(await page.evaluate(() => window.liveComments.getState())).includes(KEY), false);
    assert.equal((await page.content()).includes(KEY), false);
    const encrypted = await fs.readFile(path.join(profile, 'relay-connection.enc'));
    assert.equal(encrypted.includes(Buffer.from(KEY)), false);
    const saved = await fs.readFile(path.join(profile, 'preferences.json'), 'utf8');
    assert.equal(saved.includes(KEY), false);
    assert.equal(saved.includes('/r/'), false);

    // 映像欄の返事待ち、確認の失敗、戻る前の案内を撮る。返事はメインプロセス側で差し替える（直後に再起動する）
    const captureVideo = async (name, text) => {
      await page.waitForFunction(text => document.getElementById('viewer-video-message').textContent === text, text);
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator('.viewer-section').screenshot({ path: path.join(output, `viewer-video-${name}-${theme}.png`) });
      }
      await page.emulateMedia({ colorScheme: null });
    };
    const replaceVideoHandler = result => app.evaluate(({ ipcMain }, result) => {
      ipcMain.removeHandler('viewer-video');
      ipcMain.handle('viewer-video', () => result ?? new Promise(() => {}));
    }, result);
    await page.locator('#viewer-video').fill('https://youtu.be/abcdefghijk');
    await replaceVideoHandler({ ok: false });
    await page.locator('#apply-video').click();
    await captureVideo('failed', '反映できたか確認できませんでした。「映像を反映」をもう一度押してください。');
    await replaceVideoHandler(null);
    await page.locator('#apply-video').click();
    await captureVideo('sending', '視聴者ページに反映しています…');
    await page.locator('#viewer-video').fill('https://youtu.be/dQw4w9WgXcQ');
    await page.locator('#relay-disconnect').click();
    await captureVideo('returning', '接続したあと「映像を反映」を押すと、視聴者ページに反映します。');
    // 接続先の欄を別の中継サーバーにすると、そこには戻る部屋が無い。元へ戻すと案内も戻る
    await page.locator('#relay-url').fill('wss://other.example.test');
    await videoText('接続すると、この映像を視聴者ページに反映します。');
    await page.locator('#relay-url').fill(proxyUrl);
    await videoText('接続したあと「映像を反映」を押すと');
    await page.locator('#relay-connect').click();
    await status('接続中');

    // 再起動すると URL と保存状態が戻り、キーを入力せずに接続できる
    await page.locator('#reaction-enabled').uncheck();
    await page.waitForFunction(async () => !(await window.liveComments.getState()).reactionsEnabled);
    await app.close();
    ({ page, overlay } = await launch());
    await page.waitForFunction(url => document.getElementById('relay-url').value === url, proxyUrl);
    assert.equal(await page.locator('#reaction-enabled').isChecked(), false);
    assert.equal(await page.locator('#relay-key').inputValue(), '');
    assert.equal(await page.locator('#viewer-url-block').isHidden(), true);
    await page.locator('#relay-connect').click();
    await status('接続中');
    await page.waitForFunction(() => document.getElementById('viewer-url').value.startsWith('https://live.example.test/r/'));

    // 切断中に配信URL の欄から写した値は、同じ部屋へ戻った時に一度だけ送る
    const rejoined = await createViewer(port, (await page.locator('#viewer-url').inputValue()).split('/').at(-1));
    const sentVideos = () => rejoined.messages.filter(m => m.type === 'video').map(m => m.videoId);
    await until(() => sentVideos().length === 1);
    await page.locator('#relay-disconnect').click();
    await status('未接続');
    await page.locator('#video-url').fill('https://youtu.be/dQw4w9WgXcQ');
    await page.locator('#video-url').press('Tab');
    await page.waitForFunction(() => document.getElementById('viewer-video').value === 'https://youtu.be/dQw4w9WgXcQ');
    await page.locator('#relay-connect').click();
    await status('接続中');
    await page.waitForFunction(() => document.getElementById('viewer-video-message').textContent === '視聴者ページに反映しました。');
    await until(() => sentVideos().length === 2);
    await wait(500);
    assert.deepEqual(sentVideos(), ['', 'dQw4w9WgXcQ']);
    // チャットを配らない中継サーバーでは、映像を指定していても、コメントが外れる予告を出さない
    assert.equal(await page.locator('#apply-video-help').isHidden(), true);
    assert.equal(await page.locator('#apply-video').getAttribute('aria-describedby'), null);
    rejoined.socket.close();

    // 自動の再接続で映像を送っても、操作していないエラー通知は消さず、送信に失敗した場合は通知する
    const notice = page.locator('#notice');
    const reconnectWithVideo = async (url, shown) => {
      proxy.cut();
      await status('再接続中…');
      await page.locator('#viewer-video').fill(url);
      await page.evaluate(shown);
      proxy.restore();
      await status('接続中');
    };
    await reconnectWithVideo('https://youtu.be/abcdefghijk', () => notice(new Error('YouTube に接続できませんでした。')));
    await videoText('視聴者ページに反映しました。');
    assert.equal(await notice.isVisible(), true);
    assert.equal(await notice.textContent(), 'YouTube に接続できませんでした。');
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('viewer-video');
      ipcMain.handle('viewer-video', () => { throw new Error('dummy-video-failure'); });
    });
    await reconnectWithVideo('https://youtu.be/dQw4w9WgXcQ', () => { document.getElementById('notice').hidden = true; });
    await videoText('反映できたか確認できませんでした。');
    await notice.waitFor();
    assert.match(await notice.textContent(), /dummy-video-failure/);

    // 保存先と違うホストへは、保存した接続キーを送らない
    await page.locator('#relay-disconnect').click();
    await status('未接続');
    let received = 0;
    const other = net.createServer(socket => { received++; socket.destroy(); });
    await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
    const otherUrl = `ws://127.0.0.1:${other.address().port}`;
    await page.locator('#relay-url').fill(otherUrl);
    assert.equal(await page.locator('#relay-key-status').textContent(), '再入力が必要');
    assert.equal(await page.locator('#relay-key').getAttribute('required'), '');
    assert.match(await page.locator('#relay-key').getAttribute('placeholder'), /接続先が変わった/);
    await page.locator('.viewer-section').screenshot({ path: path.join(output, 'viewer-section-key-required.png') });
    // 画面の入力チェックを通さず呼んでも、メインプロセスが拒否する
    const rejected = await page.evaluate(url => window.liveComments.connectRelay({ url, key: '' }), otherUrl);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /接続キーを入力/);
    // 保存してある URL を書き換えても、送らない
    await app.close();
    const connectionFile = path.join(profile, 'relay-connection.enc');
    const connection = JSON.parse(await fs.readFile(connectionFile, 'utf8'));
    assert.equal(connection.url, proxyUrl);
    await fs.writeFile(connectionFile, JSON.stringify({ ...connection, url: otherUrl }));
    ({ page, overlay } = await launch());
    await page.waitForFunction(url => document.getElementById('relay-url').value === url, otherUrl);
    const tampered = await page.evaluate(url => window.liveComments.connectRelay({ url, key: '' }), otherUrl);
    assert.equal(tampered.ok, false);
    await wait(500);
    assert.equal(received, 0);
    other.close();
    // 元の URL に戻せば、保存したキーで接続できる
    await page.locator('#relay-url').fill(proxyUrl);
    assert.equal(await page.locator('#relay-key-status').textContent(), '保存済み');
    await page.locator('#relay-connect').click();
    await status('接続中');

    // 認証後の保存に失敗した案内は、接続の状態の文と別の行に出し、再接続を挟んでも残す
    await page.locator('#relay-disconnect').click();
    await status('未接続');
    await app.evaluate(({ safeStorage }) => { safeStorage.encryptStringAsync = async () => { throw new Error('dummy'); }; });
    const saveError = page.locator('#relay-save-error');
    // 文が出る前から、読み上げの対象を置いておく
    assert.equal(await saveError.evaluate(el => getComputedStyle(el).display), 'block');
    await page.locator('#relay-key').fill(KEY);
    await page.locator('#relay-connect').click();
    await status('接続中');
    await page.waitForFunction(() => document.getElementById('relay-save-error').textContent !== '');
    assert.match(await saveError.textContent(), /保存できませんでした/);
    const captureSaveError = async phase => {
      assert.equal(await saveError.isVisible(), true);
      assert.equal(await page.locator('#relay-message').isVisible(), true);
      for (const theme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator('.viewer-section').screenshot({ path: path.join(output, `viewer-section-save-error-${phase}-${theme}.png`) });
      }
      await page.emulateMedia({ colorScheme: null });
    };
    await captureSaveError('connected');
    proxy.cut();
    await status('再接続中…');
    assert.match(await page.locator('#relay-message').textContent(), /通信が切れています/);
    await captureSaveError('reconnecting');
    proxy.restore();
    await status('接続中');
    assert.match(await saveError.textContent(), /保存できませんでした/);
    await page.locator('#relay-disconnect').click();
    await page.waitForFunction(() => document.getElementById('relay-save-error').textContent === '');

    // 保存したキーの読み出し中に切断すると、読み出しの完了を待たずに次の接続を入力できる
    await app.evaluate(({ safeStorage }) => {
      const decrypt = safeStorage.decryptStringAsync.bind(safeStorage);
      const held = new Promise(resolve => { globalThis.release = resolve; });
      safeStorage.decryptStringAsync = async buffer => { globalThis.reading = true; await held; return decrypt(buffer); };
    });
    // 保存に失敗した入力は残っているため、空にして保存したキーを使う
    await page.locator('#relay-key').fill('');
    await page.locator('#relay-connect').click();
    for (let i = 0; i < 500 && !await app.evaluate(() => globalThis.reading); i++) await wait(20);
    assert.equal(await app.evaluate(() => globalThis.reading), true);
    assert.equal(await page.locator('#relay-url').isDisabled(), true);
    await page.locator('#relay-disconnect').click();
    await page.waitForFunction(() => ['relay-url', 'relay-key', 'relay-connect'].every(id => !document.getElementById(id).disabled));
    await page.locator('#relay-key').fill(KEY);
    await page.locator('#relay-connect').click();
    await status('接続中');
    await app.evaluate(() => globalThis.release());
    await wait(500);
    assert.equal(await page.locator('#relay-status').textContent(), '接続中');
    await page.locator('#relay-disconnect').click();
    await status('未接続');

    // 接続先を変えたら、入力中の接続キーを入れ直す
    await app.evaluate(({ ipcMain }) => {
      const connect = ipcMain._invokeHandlers.get('relay-connect');
      globalThis.requests = [];
      ipcMain._invokeHandlers.set('relay-connect', (event, options) => { globalThis.requests.push(options); return connect(event, options); });
    });
    // 接続できないループバックへの接続を、取り消す
    const [firstUrl, secondUrl] = ['ws://127.0.0.1:1', 'ws://127.0.0.1:2'];
    await page.locator('#relay-url').fill(firstUrl);
    await page.locator('#relay-key').fill(KEY);
    await page.locator('#relay-connect').click();
    await status('再接続中…');
    await page.locator('#relay-disconnect').click();
    await status('未接続');
    assert.equal(await page.locator('#relay-key').inputValue(), KEY);
    await page.locator('#relay-url').fill(secondUrl);
    await page.locator('#relay-key').focus();
    assert.equal(await page.locator('#relay-key').inputValue(), '');
    assert.equal(await page.locator('#relay-key-status').textContent(), '再入力が必要');
    await page.locator('#relay-connect').click();
    await page.locator('#relay-url').fill(proxyUrl);
    await page.locator('#relay-connect').click();
    await status('接続中');
    assert.deepEqual(await app.evaluate(() => globalThis.requests), [{ url: firstUrl, key: KEY }, { url: proxyUrl, key: '' }]);
    await page.locator('#relay-disconnect').click();
    await status('未接続');
    assert.equal(logs.includes(KEY), false);
    console.log('PASS: 中継サーバーへの接続・公開URL・コピー・接続キーの非開示・通常の平文URLの拒否');
    console.log('PASS: リアクションの表示・24個の上限・右端と左端の帯・オフ・動きを減らす設定・OBS用');
    console.log('PASS: 自動の再接続と切断後の接続で同じ部屋へ戻り、過去分を表示しない・再起動後の復元');
    console.log('PASS: 接続キーは保存先の中継サーバーにだけ送り、接続先が変わると再入力を求める');
    console.log(`スクリーンショット: ${output}`);
  } finally {
    viewer?.socket.close();
    await browser?.close();
    await app?.close();
    proxy.close();
    await relay.close();
    await fs.rm(profile, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
