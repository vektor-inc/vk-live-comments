const { app, BrowserWindow, ipcMain, screen, globalShortcut, Menu, safeStorage, clipboard, powerMonitor, net } = require('electron');
const os = require('node:os');
const path = require('node:path');
const { YouTubeChat, videoIdFrom } = require('./youtube.cjs');
const { KeyStore } = require('./key-store.cjs');
const { RelayKey } = require('./relay-key.cjs');
const { CommentPlayback } = require('./comment-playback.cjs');
const { loadOutputMode, saveOutputMode, loadColor, saveColor, loadDelay, saveDelay, loadEffect, saveEffect, loadStream, saveStream, loadLayout, saveLayout, loadReactionsEnabled, saveReactionsEnabled, loadRelayUrl, saveRelayUrl } = require('./preferences.cjs');
const { RelayClient } = require('./relay-client.cjs');
const { relayUrlOptions, parseRelayUrl, validBroadcasterKey } = require('./relay-url.cjs');
const { validLayout } = require('./comment-layout.cjs');
const { selectStreamComments } = require('./chat-stream.cjs');

const hiddenTest = process.argv.includes('--smoke-test');
if (hiddenTest) {
  const fs = require('node:fs');
  app.setPath('userData', process.env.VK_LIVE_COMMENTS_TEST_DATA || fs.mkdtempSync(path.join(os.tmpdir(), 'vk-live-comments-test-')));
}
const keyStore = new KeyStore(path.join(app.getPath('userData'), 'youtube-api-key.enc'), safeStorage);
const preferencesFile = path.join(app.getPath('userData'), 'preferences.json');
const relayKey = new RelayKey(path.join(app.getPath('userData'), 'relay-broadcaster-key.enc'), safeStorage);
const relayOptions = relayUrlOptions(process.argv);
let relayUrl = loadRelayUrl(preferencesFile, relayOptions);
// 画面の案内に使う、接続キーの保存先。送ってよいかは接続のたびに暗号化した中身で判定する
let relayKeyOrigin = parseRelayUrl(relayUrl, relayOptions)?.origin || '';
let reactionsEnabled = loadReactionsEnabled(preferencesFile);
let relayRequest = 0;
let onlineTimer;
let outputMode = loadOutputMode(preferencesFile);
let accentColor = loadColor(preferencesFile);
let entranceEffect = loadEffect(preferencesFile);
let commentLayout = loadLayout(preferencesFile);
let streamSettings = loadStream(preferencesFile);
let streamSuppressed = false;
let streamTimer;
let receivedOrder = 0;
let quitting = false;
let connectionRequest = 0;
let manager;
let overlay;
let fontSize = 32;
let displayId;
const comments = [];
const ONLINE_CHECK_MS = 3000;
const webPreferences = { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true };

function displays() {
  return screen.getAllDisplays().map((d, i) => ({ id: d.id, width: d.bounds.width, height: d.bounds.height, label: `${d.label || `ディスプレイ ${i + 1}`} · ${d.size.width} × ${d.size.height}` }));
}

function streamState() {
  const settings = { ...streamSettings, enabled: streamSettings.enabled && !streamSuppressed };
  return { ...settings, comments: selectStreamComments(comments, settings, playback.delayMs) };
}

// チャットストリームが右側にあるときは、リアクションを左端に出す
function reactionLane() {
  return { enabled: reactionsEnabled, side: streamSettings.enabled && streamSettings.position.endsWith('right') ? 'left' : 'right' };
}

function showReactions(counts) {
  if (quitting || !reactionsEnabled || !overlay || overlay.isDestroyed()) return;
  overlay.webContents.send('reactions', counts);
}

function state() {
  return { outputMode, comments, selected: playback.selected, fontSize, displayId, displays: displays(), connection: youtube.status, hasSavedKey: keyStore.hasSavedKey, reactionsEnabled, relay: { ...relay.status, url: relayUrl, hasSavedKey: relayKey.hasSavedKey, keyOrigin: relayKeyOrigin }, autoDisplay: playback.settings, entranceEffect, chatStream: streamState(), commentLayout, accentColor };
}

function publish() {
  if (quitting) return;
  if (manager && !manager.isDestroyed()) manager.webContents.send('state', state());
  if (overlay && !overlay.isDestroyed()) overlay.webContents.send('overlay', { selected: playback.selected, fontSize, blockedIds: comments.filter(c => c.blocked).map(c => c.id), entranceEffect, chatStream: streamState(), commentLayout, accentColor, reactions: reactionLane() });
  clearTimeout(streamTimer);
  if (streamSettings.enabled && !streamSuppressed) {
    const now = Date.now();
    const deadlines = comments.filter(c => !c.blocked && !c.hasBeenDisplayed)
      .map(c => c.reviewStartedAt + playback.delayMs).filter(at => at > now);
    if (deadlines.length) streamTimer = setTimeout(publish, Math.max(1, Math.min(...deadlines) - now));
  }
}

function addComment(comment) {
  if (comments.some(c => c.id === comment.id)) return;
  comment.receivedAt = Date.now();
  comment.receivedOrder = ++receivedOrder;
  comments.push(comment);
  comments.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  if (comments.length > 500) comments.shift();
  playback.retain(new Set(comments.map(c => c.id)));
  if (comments.includes(comment)) playback.add(comment);
}

const playback = new CommentPlayback({ onChange: publish, delaySeconds: loadDelay(preferencesFile) });
const youtube = new YouTubeChat({ onComment: addComment, onStatus: publish });
const relay = new RelayClient({
  WebSocketImpl: WebSocket,
  // os.uptime はスリープ中も進み、端末の時刻の変更に影響されない
  clock: { now: () => os.uptime() * 1000, awakeNow: () => performance.now(), setTimeout, clearTimeout },
  onStatus: publish,
  onReactions: showReactions,
  reactionsEnabled,
});

// スリープとオフラインからの復帰を接続へ伝える
function watchRelayInterruptions() {
  powerMonitor.on('suspend', () => relay.suspend());
  powerMonitor.on('resume', () => relay.resume());
  let online = net.isOnline();
  onlineTimer = setInterval(() => {
    if (net.isOnline() === online) return;
    online = !online;
    if (online) relay.resume();
    else relay.suspend();
  }, ONLINE_CHECK_MS);
}

function hideOutputs() {
  streamSuppressed = true;
  playback.hide();
}

function placeOverlay() {
  const target = screen.getAllDisplays().find(d => d.id === displayId) || screen.getPrimaryDisplay();
  displayId = target.id;
  overlay.setBounds(target.bounds);
}

function secureWindow(win) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
}

function applyOutputMode() {
  const obs = outputMode === 'obs';
  overlay.setAlwaysOnTop(!obs, 'screen-saver');
  overlay.setFocusable(obs);
  overlay.setVisibleOnAllWorkspaces(!obs, { visibleOnFullScreen: !obs });
  overlay.setIgnoreMouseEvents(true);
}

async function createWindows() {
  displayId = screen.getPrimaryDisplay().id;
  overlay = new BrowserWindow({ ...screen.getPrimaryDisplay().bounds, title: 'VK Live Comments - コメント出力', frame: true, titleBarStyle: 'hidden', roundedCorners: false, transparent: true, hasShadow: false, resizable: false, movable: false, focusable: false, skipTaskbar: true, show: false, webPreferences: { ...webPreferences, backgroundThrottling: false } });
  if (process.platform === 'darwin') overlay.setWindowButtonVisibility(false);
  overlay.on('page-title-updated', event => event.preventDefault());
  applyOutputMode();
  secureWindow(overlay);
  await overlay.loadFile(path.join(__dirname, 'overlay.html'));
  if (!hiddenTest) overlay.showInactive();

  manager = new BrowserWindow({ width: 1180, height: 820, minWidth: 820, minHeight: 620, title: 'VK Live Comments', backgroundColor: '#101319', show: false, webPreferences });
  secureWindow(manager);
  await manager.loadFile(path.join(__dirname, 'index.html'));
  if (!hiddenTest) manager.show();
  manager.on('closed', () => app.quit());
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' }, { role: 'editMenu' },
    { label: '表示', submenu: [{ label: 'コメントを消す', accelerator: 'CmdOrCtrl+Shift+Backspace', click: hideOutputs }, { role: 'toggleDevTools' }] },
    { role: 'windowMenu' },
  ]));
  globalShortcut.register('CommandOrControl+Shift+Backspace', hideOutputs);
  for (const name of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(name, () => { placeOverlay(); publish(); });
  watchRelayInterruptions();
}

function handle(channel, action) {
  ipcMain.handle(channel, (event, ...args) => {
    if (event.sender !== manager?.webContents || event.senderFrame !== manager.webContents.mainFrame) throw new Error('操作を許可できません。');
    return action(...args);
  });
}

handle('get-state', state);
handle('output-mode', async mode => {
  try {
    await saveOutputMode(preferencesFile, mode);
    outputMode = mode;
    applyOutputMode();
    publish();
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});
handle('comment-layout', async (layout, persist = true) => {
  try {
    if (!validLayout(layout)) throw new Error('コメントが画面内に収まる位置と幅に調整してください。');
    if (persist !== false) await saveLayout(preferencesFile, layout);
    const { left, bottom, width } = layout;
    commentLayout = { left, bottom, width };
    publish();
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});
handle('accent-color', async color => {
  try {
    await saveColor(preferencesFile, color);
    accentColor = color.toLowerCase();
    publish();
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});
handle('select', id => playback.select(id));
handle('hide', hideOutputs);
handle('chat-stream-settings', async settings => {
  try {
    await saveStream(preferencesFile, settings);
    const { enabled, count, position, fontSize } = settings;
    streamSettings = { enabled, count, position, fontSize };
    streamSuppressed = false;
    publish();
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});
handle('auto-display', enabled => { if (typeof enabled === 'boolean') playback.setEnabled(enabled); });
handle('entrance-effect', async effect => {
  try {
    await saveEffect(preferencesFile, effect);
    entranceEffect = effect;
    publish();
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});
handle('review-seconds', async seconds => {
  try {
    await saveDelay(preferencesFile, seconds);
    playback.setDelaySeconds(seconds);
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});
handle('block-comment', (id, blocked) => { if (typeof blocked === 'boolean') playback.setBlocked(id, blocked); });
handle('add', ({ author, text }) => {
  if (typeof text !== 'string' || !text.trim() || text.length > 500) throw new Error('コメントは1〜500文字で入力してください。');
  addComment({ id: crypto.randomUUID(), author: String(author || '配信者').trim().slice(0, 60) || '配信者', text: text.trim(), source: 'manual', timestamp: new Date().toISOString() });
});
handle('demo', () => {
  const samples = [
    ['山田 はるか', 'こんにちは！ 今日の配信も楽しみにしていました。'],
    ['たかし', '音声も画面も、きれいに届いています！'],
    ['佐藤 みき', '質問です。初めて使う場合は、何から始めるのがおすすめですか？'],
    ['Ken', 'なるほど、その使い方は思いつきませんでした 👏'],
    ['ゆう', '実際の操作を見せてもらえると、とても分かりやすいです。'],
  ];
  samples.forEach(([author, text], i) => addComment({ id: crypto.randomUUID(), author, text, source: 'demo', timestamp: new Date(Date.now() - (samples.length - i) * 15000).toISOString() }));
});
handle('display', id => {
  if (!screen.getAllDisplays().some(d => d.id === id)) throw new Error('表示先を選び直してください。');
  displayId = id; placeOverlay(); publish();
});
handle('font', size => { fontSize = Math.max(24, Math.min(48, Number(size) || 32)); publish(); });
handle('youtube-connect', async options => {
  const request = ++connectionRequest;
  try {
    videoIdFrom(options.url);
    const enteredKey = typeof options.key === 'string' ? options.key.trim() : '';
    const key = enteredKey || (keyStore.hasSavedKey ? await keyStore.load() : '');
    if (!key) throw new Error('APIキーを入力してください。');
    if (enteredKey) { await keyStore.save(enteredKey); publish(); }
    if (request !== connectionRequest) return { ok: false, error: '接続を中止しました。' };
    await youtube.connect({ url: options.url, key });
    return { ok: true };
  }
  catch (error) { return { ok: false, error: error.message }; }
});
handle('youtube-disconnect', () => { connectionRequest++; youtube.disconnect(); });
handle('save-key', async key => {
  try { await keyStore.save(key); publish(); return { ok: true }; }
  catch (error) { return { ok: false, error: error.message }; }
});
handle('delete-key', async () => {
  try { await keyStore.remove(); publish(); return { ok: true }; }
  catch (error) { return { ok: false, error: error.message }; }
});

handle('reactions-enabled', async enabled => {
  try {
    await saveReactionsEnabled(preferencesFile, enabled);
    reactionsEnabled = enabled;
    relay.setReactionsEnabled(enabled);
    publish();
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});
// 中継サーバーを使わずに、5種類を2つずつ表示する
handle('reactions-test', () => showReactions({ heart: 2, clap: 2, surprised: 2, cracker: 2, hundred: 2 }));
handle('relay-connect', async options => {
  const request = ++relayRequest;
  try {
    const target = parseRelayUrl(options?.url, relayOptions);
    if (!target) throw new Error('中継サーバーの URL は https:// か wss:// で始まる、ホスト名までの形で入力してください。');
    const enteredKey = typeof options.key === 'string' ? options.key.trim() : '';
    if (!enteredKey && !relayKey.hasSavedKey) throw new Error('接続キーを入力してください。');
    if (enteredKey && !validBroadcasterKey(enteredKey)) throw new Error('接続キーは、空白を含まない半角の英数字と記号で32〜512文字です。');
    // 保存したキーは、保存したときの中継サーバーにだけ送る
    const key = enteredKey || await relayKey.load(target.origin);
    if (enteredKey) {
      await relayKey.save(target.origin, enteredKey);
      relayKeyOrigin = target.origin;
    }
    await saveRelayUrl(preferencesFile, target.url, relayOptions);
    relayUrl = target.url;
    if (request !== relayRequest) return { ok: false, error: '接続を中止しました。' };
    relay.connect({ endpoint: target.endpoint, key });
    return { ok: true };
  } catch (error) {
    if (typeof error.savedOrigin === 'string') relayKeyOrigin = error.savedOrigin;
    publish();
    return { ok: false, error: error.message };
  }
});
handle('relay-disconnect', () => { relayRequest++; relay.disconnect(); });
handle('relay-create-room', () => relay.createRoom());
// コピーする値はレンダラーから受け取らず、検証済みの公開 URL だけを使う
handle('relay-copy-url', () => {
  const { viewerUrl } = relay.status;
  if (!viewerUrl) return { ok: false, error: 'コピーできる公開 URL がありません。' };
  clipboard.writeText(viewerUrl);
  return { ok: true };
});

app.whenReady().then(createWindows);
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { quitting = true; clearTimeout(streamTimer); playback.dispose(); youtube.disconnect(); clearInterval(onlineTimer); relay.disconnect(); globalShortcut.unregisterAll(); });
