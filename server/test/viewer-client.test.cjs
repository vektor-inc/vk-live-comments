// 視聴者ページのブラウザ用スクリプト（接続・送信・状態の判定）の単体テスト
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createFakeClock } = require('./helpers.cjs');

function load(...files) {
  const window = {};
  for (const file of files) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/viewer', file), 'utf8'), { window });
  }
  return window;
}

const { ViewerConnection, ReactionSender, viewerState } = load('connection.js', 'sender.js', 'view-state.js');
const SECOND = 1000;

function setup({ random = () => 0.999999, online = true } = {}) {
  // 回線の状態。通知より先に変わる場合を作るため、接続側の offline とは別に持つ
  const line = { online };
  const sockets = [];
  class FakeSocket extends EventTarget {
    constructor(url) {
      super();
      Object.assign(this, { url, readyState: 0, sent: [], closed: false });
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; this.readyState = 3; }
    deliver(message) {
      this.readyState = 1;
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }));
    }
    drop(code = 1006) {
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code }));
    }
  }
  const clock = createFakeClock();
  const connection = new ViewerConnection({ url: 'wss://relay.example.test/ws/rooms/x', WebSocketImpl: FakeSocket, clock, random, isOnline: () => line.online });
  connection.start({ online });
  const last = () => sockets.at(-1);
  const succeed = (enabled = true) => last().deliver({ type: 'reactionsEnabled', enabled });
  // 次の試行が始まるまで進めて、待った時間を返す
  const nextAttempt = () => {
    const before = sockets.length;
    let waited = 0;
    while (sockets.length === before && waited < 60 * SECOND) {
      clock.advance(100);
      waited += 100;
    }
    return waited;
  };
  return { connection, clock, sockets, last, succeed, nextAttempt, line };
}

test('最初の reactionsEnabled で接続の成功とし、映像の指定を受け取る', () => {
  const t = setup();
  t.last().deliver({ type: 'video', videoId: '' });
  assert.equal(t.connection.phase, 'connecting');
  t.succeed(false);
  assert.equal(t.connection.phase, 'connected');
  assert.equal(t.connection.enabled, false);
  t.last().deliver({ type: 'video', videoId: 'dQw4w9WgXcQ' });
  t.last().deliver({ type: 'video', videoId: '<script>' });
  assert.equal(t.connection.videoId, 'dQw4w9WgXcQ');
});

test('試行は10秒で打ち切り、間隔は1・2・4・8・16秒、以後30秒で、10回の再試行でやめる', () => {
  const t = setup();
  t.clock.advance(10 * SECOND);
  assert.equal(t.connection.phase, 'reconnecting');
  assert.equal(t.sockets[0].closed, true);
  const waits = [t.nextAttempt()];
  for (let i = 1; i < 10; i++) {
    t.last().drop();
    waits.push(t.nextAttempt());
  }
  assert.deepEqual(waits, [1, 2, 4, 8, 16, 30, 30, 30, 30, 30].map((s) => s * SECOND));
  t.last().drop();
  assert.equal(t.connection.phase, 'failed');
  t.clock.advance(120 * SECOND);
  assert.equal(t.sockets.length, 11);
});

test('待ち時間は 50〜100% の乱数にする', () => {
  const t = setup({ random: () => 0 });
  t.last().drop();
  assert.equal(t.nextAttempt(), 500);
});

test('捨てた接続からの通知は無視する', () => {
  const t = setup();
  const first = t.last();
  first.drop();
  t.nextAttempt();
  t.succeed();
  first.drop(4000);
  first.deliver({ type: 'roomClosed' });
  assert.equal(t.connection.phase, 'connected');
});

test('受け取ったものごとに、再接続するかと表示を分ける', () => {
  const cases = [
    [(t) => t.last().deliver({ type: 'roomClosed', reason: 'ended' }), 'closed', 'closed'],
    [(t) => t.last().drop(4000), 'closed', 'closed'],
    [(t) => t.last().drop(4404), 'unavailable', 'closed'],
    [(t) => t.last().drop(4400), 'incompatible', 'incompatible'],
    [(t) => t.last().drop(1008), 'incompatible', 'incompatible'],
    [(t) => t.last().drop(1009), 'incompatible', 'incompatible'],
  ];
  for (const [operate, before, after] of cases) {
    for (const [connected, expected] of [[false, before], [true, after]]) {
      const t = setup();
      if (connected) t.succeed();
      operate(t);
      assert.equal(t.connection.phase, expected);
      t.clock.advance(120 * SECOND);
      assert.equal(t.sockets.length, 1);
    }
  }
  for (const code of [1001, 1006, 1011, 4429]) {
    const t = setup();
    t.succeed();
    t.last().drop(code);
    assert.equal(t.connection.phase, 'reconnecting', String(code));
  }
});

test('接続が60秒続くまで、再試行の回数を消さない', () => {
  const t = setup();
  t.last().drop();
  t.nextAttempt();
  t.succeed();
  t.clock.advance(59 * SECOND);
  assert.equal(t.connection.retries, 1);
  t.clock.advance(SECOND);
  assert.equal(t.connection.retries, 0);
});

test('60秒のタイマーが遅れて動いた場合は、回数を消さない', () => {
  const t = setup();
  t.last().drop();
  t.nextAttempt();
  t.succeed();
  t.clock.stall(70 * SECOND);
  t.clock.advance(0);
  assert.equal(t.connection.retries, 1);
});

test('利用者の操作では、記録を消してすぐに接続する', () => {
  const t = setup();
  for (let i = 0; i < 10; i++) {
    t.last().drop();
    t.nextAttempt();
  }
  t.last().drop();
  assert.equal(t.connection.phase, 'failed');
  t.connection.reconnect();
  assert.equal(t.connection.phase, 'connecting');
  assert.equal(t.connection.retries, 0);
  assert.equal(t.sockets.length, 12);
});

test('オフラインから戻ったら、待たずに接続し直す', () => {
  const t = setup();
  t.succeed();
  t.connection.setOffline();
  assert.equal(t.sockets.length, 1);
  t.connection.setOnline();
  assert.equal(t.sockets[0].closed, true);
  assert.equal(t.sockets.length, 2);
  // オフラインになっていなければ、何もしない
  t.connection.setOnline();
  assert.equal(t.sockets.length, 2);
});

test('時刻が大きく飛んだらスリープからの復帰とみなし、約1分の飛びでは接続を保つ', () => {
  const t = setup();
  t.succeed();
  t.clock.stall(61 * SECOND);
  t.clock.advance(0);
  assert.equal(t.sockets.length, 1);
  t.clock.stall(10 * 60 * SECOND);
  t.clock.advance(0);
  assert.equal(t.sockets[0].closed, true);
  assert.equal(t.sockets.length, 2);
});

test('再接続をやめた後は、復帰しても接続しない', () => {
  const t = setup();
  t.succeed();
  t.last().drop(4000);
  t.connection.setOffline();
  t.connection.setOnline();
  t.clock.stall(10 * 60 * SECOND);
  t.clock.advance(3 * SECOND);
  assert.equal(t.sockets.length, 1);
});

function senderSetup({ accept = true } = {}) {
  const clock = createFakeClock();
  const sent = [];
  const sender = new ReactionSender({ clock, send: (counts) => { if (accept) sent.push(counts); return accept; } });
  return { clock, sender, sent };
}

test('押した回数を0.5秒ごとにまとめて送る', () => {
  const t = senderSetup();
  t.sender.press('heart');
  t.sender.press('heart');
  t.sender.press('clap');
  t.clock.advance(499);
  assert.equal(t.sent.length, 0);
  t.clock.advance(1);
  assert.deepEqual(JSON.parse(JSON.stringify(t.sent)), [{ heart: 2, clap: 1 }]);
});

test('直近5.5秒で10回を超える分は受け付けず、いちばん古い1回が過ぎたら解除する', () => {
  const t = senderSetup();
  t.sender.press('heart');
  t.clock.advance(1000);
  for (let i = 0; i < 9; i++) assert.equal(t.sender.press('clap'), true);
  assert.equal(t.sender.limited, true);
  assert.equal(t.sender.press('clap'), false);
  // 最初の1回を送った500ms の時点から数える
  t.clock.advance(4999);
  assert.equal(t.sender.limited, true);
  t.clock.advance(1);
  assert.equal(t.sender.limited, false);
  assert.equal(t.sender.press('clap'), true);
});

test('最初に送ったときだけ案内を5秒出す', () => {
  const t = senderSetup();
  t.sender.press('heart');
  t.clock.advance(500);
  assert.equal(t.sender.notice, true);
  t.sender.noticeShown(true);
  t.clock.advance(5000);
  assert.equal(t.sender.notice, false);
  t.sender.press('heart');
  t.clock.advance(500);
  assert.equal(t.sender.notice, false);
});

test('送れない分は捨てて、後から送らない', () => {
  const t = senderSetup({ accept: false });
  t.sender.press('heart');
  t.clock.advance(500);
  assert.equal(t.sender.notice, false);
  const discarded = senderSetup();
  discarded.sender.press('heart');
  discarded.sender.discard();
  discarded.clock.advance(5000);
  assert.equal(discarded.sent.length, 0);
});

test('状態ごとの表示の名前、帯、ボタン、下の1行', () => {
  const idle = { limited: false, notice: false };
  assert.equal(viewerState({ phase: 'incompatible', everConnected: true, enabled: true }, idle).band.reload, true);
  assert.equal(viewerState({ phase: 'failed', everConnected: true, enabled: true }, idle).band.reload, undefined);
  const view = (phase, { everConnected = true, enabled = true, sender = idle } = {}) => {
    const { pill, band, buttons, line } = viewerState({ phase, everConnected, enabled }, sender);
    return [pill.text, band.text.join(''), Boolean(band.retry), buttons, line.join('')];
  };
  assert.deepEqual(view('connecting', { everConnected: false }), ['接続しています…', '', false, 'off', '']);
  assert.deepEqual(view('connected'), ['受信中', '', false, 'ready', '']);
  assert.deepEqual(view('connected', { enabled: false, sender: { limited: true, notice: true } }),
    ['受信中', '', false, 'off', 'いまはリアクションを受け付けていません。']);
  assert.deepEqual(view('connected', { sender: { limited: true, notice: true } }),
    ['受信中', '', false, 'limited', 'いまは送れません。数秒待つと、また送れます。']);
  assert.deepEqual(view('connected', { sender: { limited: false, notice: true } }),
    ['受信中', '', false, 'ready', '送信しました。映像には少し遅れて表示されます。']);
  assert.deepEqual(view('reconnecting'), ['再接続中', '接続が切れました。自動で再接続しています。', false, 'off', '']);
  assert.deepEqual(view('reconnecting', { everConnected: false }),
    ['再接続中', '接続できていません。自動でもう一度試しています。', false, 'off', '']);
  assert.deepEqual(view('failed'), ['切断', '接続が切れました。コメントを表示できず、リアクションも送れません。', true, 'off', '']);
  assert.deepEqual(view('failed', { everConnected: false }), ['切断', '接続できませんでした。', true, 'off', '']);
  assert.deepEqual(view('incompatible'),
    ['切断', '接続できませんでした。再読み込みしても直らない場合は、配信者にお知らせください。', true, 'off', '']);
  assert.deepEqual(view('closed'), ['受付終了', 'このページでのコメントとリアクションの受付は終了しました。配信が続いている場合は、YouTube で視聴できます。', false, 'off', '']);
});

test('回線が切れた状態で開くと、戻るまで試行せず、戻ったら接続する', () => {
  const t = setup({ online: false });
  assert.equal(t.connection.phase, 'reconnecting');
  t.clock.advance(310 * SECOND);
  assert.equal(t.sockets.length, 0);
  assert.equal(t.connection.retries, 0);
  goOnline(t);
  assert.equal(t.sockets.length, 1);
  t.succeed();
  assert.equal(t.connection.phase, 'connected');
});

test('接続中に回線が切れたら送らず、切れている間は再試行を使わない', () => {
  const t = setup();
  t.succeed();
  t.connection.setOffline();
  assert.equal(t.connection.phase, 'reconnecting');
  assert.equal(t.sockets[0].closed, true);
  assert.equal(t.connection.send({ type: 'reaction', counts: { heart: 1 } }), false);
  assert.deepEqual(t.sockets[0].sent, []);
  t.sockets[0].drop();
  t.clock.advance(310 * SECOND);
  assert.equal(t.sockets.length, 1);
  assert.equal(t.connection.retries, 0);
  t.connection.setOnline();
  assert.equal(t.sockets.length, 2);
});

test('回数を使い切る直前に回線が切れても、戻ったら1回は試す', () => {
  const t = setup();
  for (let i = 0; i < 10; i++) {
    t.last().drop();
    t.nextAttempt();
  }
  t.connection.setOffline();
  t.connection.setOnline();
  assert.equal(t.connection.phase, 'reconnecting');
  assert.equal(t.sockets.length, 12);
});

test('打ち切りのタイマーが遅れても、10秒を過ぎた応答では成功にしない', () => {
  for (const [delay, phase] of [[9999, 'connected'], [10000, 'reconnecting'], [10001, 'reconnecting']]) {
    // 最初の接続、自動の再試行、利用者の再接続で同じ
    for (const prepare of [
      () => {},
      (t) => { t.last().drop(); t.nextAttempt(); },
      (t) => { t.last().drop(4400); t.connection.reconnect(); },
    ]) {
      const t = setup();
      prepare(t);
      t.clock.stall(delay);
      t.succeed();
      assert.equal(t.connection.phase, phase, `${delay}ms`);
    }
  }
});

// 中継サーバーの制限と同じ数え方。直近5秒に受けた数が10を超える分は捨てる
test('まとめ送信が遅れても、実際に送った時刻から5.5秒は次を受け付けない', () => {
  const t = senderSetup();
  for (let i = 0; i < 10; i++) t.sender.press('heart');
  t.clock.stall(1200);
  t.clock.advance(0);
  assert.equal(t.sent.length, 1);
  t.clock.advance(4300);
  assert.equal(t.sender.press('heart'), false);
  assert.equal(t.sender.limited, true);
  t.clock.advance(1199);
  assert.equal(t.sender.limited, true);
  t.clock.advance(1);
  assert.equal(t.sender.limited, false);
  assert.equal(t.sender.press('heart'), true);
});

test('送る前に捨てた分は、連打制限に数えない', () => {
  for (const operate of [
    (t) => t.sender.discard(),
    // 送れなかった場合
    (t) => { t.accept(false); t.clock.advance(500); t.accept(true); },
  ]) {
    let accept = true;
    const clock = createFakeClock();
    const sender = new ReactionSender({ clock, send: () => accept });
    const t = { sender, clock, accept: (value) => { accept = value; } };
    for (let i = 0; i < 10; i++) sender.press('heart');
    assert.equal(sender.limited, true);
    operate(t);
    assert.equal(sender.limited, false);
    for (let i = 0; i < 10; i++) assert.equal(sender.press('clap'), true);
  }
});

test('最初から連打しても、制限が解けた後に送信の案内を一度だけ読める', () => {
  const clock = createFakeClock();
  const lines = [];
  // main.js と同じく、画面に出したかを送信側へ返す
  const render = () => {
    const screen = viewerState({ phase: 'connected', everConnected: true, enabled: true }, sender);
    lines.push(screen.line.join(''));
    sender.noticeShown(screen.noticeShown);
  };
  const sender = new ReactionSender({ clock, send: () => true, onChange: render });
  const current = () => viewerState({ phase: 'connected', everConnected: true, enabled: true }, sender).line.join('');
  const notice = '送信しました。映像には少し遅れて表示されます。';
  for (let i = 0; i < 10; i++) sender.press('heart');
  clock.advance(500);
  assert.equal(current(), 'いまは送れません。数秒待つと、また送れます。');
  clock.advance(5500);
  assert.equal(current(), notice);
  clock.advance(4999);
  assert.equal(current(), notice);
  clock.advance(1);
  assert.equal(current(), '');
  sender.press('heart');
  clock.advance(500);
  assert.equal(current(), '');
});

test('案内が出てすぐ別の文に隠れた場合は、次に出た時点から5秒数える', () => {
  const t = senderSetup();
  t.sender.press('heart');
  t.clock.advance(500);
  t.sender.noticeShown(true);
  t.clock.advance(200);
  t.sender.noticeShown(false);
  t.clock.advance(60 * SECOND);
  assert.equal(t.sender.notice, true);
  t.sender.noticeShown(true);
  t.sender.noticeShown(true);
  t.clock.advance(5000);
  assert.equal(t.sender.notice, false);
});

// 回線の通知。line は navigator.onLine に当たる
const goOffline = (t) => { t.line.online = false; t.connection.setOffline(); };
const goOnline = (t) => { t.line.online = true; t.connection.setOnline(); };
// 再試行を count 回始めた状態にする
const retried = (t, count) => {
  for (let i = 0; i < count; i++) {
    t.last().drop();
    t.nextAttempt();
  }
};
// 切断の通知を offline より先に処理する
const dropBeforeOffline = (t) => { t.line.online = false; t.last().drop(); };
const expireBeforeOffline = (t) => { t.line.online = false; t.clock.advance(10 * SECOND); };

// 状態 × 出来事 → 次の状態、始めた接続の数、再試行の回数
const CONNECTION_CASES = [
  ['最初の回線待ち × online', { online: false }, [goOnline], 'connecting', 1, 0],
  ['最初の回線待ち × offline の通知 → online', { online: false }, [goOffline, goOnline], 'connecting', 1, 0],
  ['手動の回線待ち × online', {}, [(t) => retried(t, 10), (t) => t.last().drop(), goOffline, (t) => t.connection.reconnect(), goOnline], 'connecting', 12, 0],
  ['最初の試行中 × offline → online', {}, [goOffline, goOnline], 'reconnecting', 2, 1],
  ['最初の試行中 × close → offline → online', {}, [dropBeforeOffline, goOffline, goOnline], 'reconnecting', 2, 1],
  ['再試行中 × offline → online', {}, [(t) => retried(t, 1), goOffline, goOnline], 'reconnecting', 3, 2],
  ['再試行の待機中 × offline → online', {}, [(t) => t.last().drop(), goOffline, goOnline], 'reconnecting', 2, 1],
  ['接続中 × offline → online', {}, [(t) => t.succeed(), goOffline, goOnline], 'reconnecting', 2, 1],
  ['上限直前の待機中 × offline → online', {}, [(t) => retried(t, 9), (t) => t.last().drop(), goOffline, goOnline], 'reconnecting', 11, 10],
  ['10回目の試行中 × offline → online', {}, [(t) => retried(t, 10), goOffline, goOnline], 'reconnecting', 12, 10],
  ['10回目の試行中 × close が先（回線断）', {}, [(t) => retried(t, 10), dropBeforeOffline], 'reconnecting', 11, 10],
  ['10回目の試行中 × close → offline → online', {}, [(t) => retried(t, 10), dropBeforeOffline, goOffline, goOnline], 'reconnecting', 12, 10],
  ['10回目の試行中 × 期限切れ → offline → online', {}, [(t) => retried(t, 10), expireBeforeOffline, goOffline, goOnline], 'reconnecting', 12, 10],
  ['10回目の試行中 × close（回線あり）', {}, [(t) => retried(t, 10), (t) => t.last().drop()], 'failed', 11, 10],
  ['10回目の試行中 × 期限切れ（回線あり）', {}, [(t) => retried(t, 10), (t) => t.clock.advance(10 * SECOND)], 'failed', 11, 10],
  ['配信終了 × offline → online', {}, [(t) => t.last().drop(4000), goOffline, goOnline], 'closed', 1, 0],
  ['非互換 × offline → online', {}, [(t) => t.last().drop(4400), goOffline, goOnline], 'incompatible', 1, 0],
  ['回線待ち × 捨てた接続の close と応答', {}, [goOffline, (t) => t.sockets[0].drop(4000), (t) => t.succeed()], 'reconnecting', 1, 0],
];

test('接続の状態と出来事ごとに、次の状態と再試行の数え方が決まる', () => {
  for (const [name, options, events, phase, sockets, retries] of CONNECTION_CASES) {
    const t = setup(options);
    for (const event of events) event(t);
    assert.deepEqual([t.connection.phase, t.sockets.length, t.connection.retries], [phase, sockets, retries], name);
  }
});

test('回線待ちの後の最初の接続が失敗しても、再試行は10回残る', () => {
  const t = setup({ online: false });
  goOnline(t);
  retried(t, 10);
  assert.equal(t.sockets.length, 11);
  assert.notEqual(t.connection.phase, 'failed');
  t.last().drop();
  assert.equal(t.connection.phase, 'failed');
});

// main.js を含めた画面側の配線を、偽の時計・通信・画面で動かす
function createPage({ hidden = false, online = true } = {}) {
  const clock = createFakeClock();
  // 端末の時刻だけを補正する量
  const wall = { offset: 0 };
  const sockets = [];
  class FakeSocket extends EventTarget {
    constructor() {
      super();
      Object.assign(this, { readyState: 0, sent: [] });
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    deliver(message) {
      this.readyState = 1;
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }));
    }
    drop(code = 1006) {
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code }));
    }
  }
  const elements = {};
  // 映像の欄に足したプレーヤー
  const frames = [];
  const element = (id) => elements[id] ??= Object.assign(new EventTarget(), {
    id,
    textContent: '',
    replaceChildren(...children) { this.textContent = children.map((child) => child.textContent).join(''); },
    querySelector: () => null,
    append: (child) => { frames.push(child); },
    remove() { this.removed = true; },
  });
  const document = Object.assign(new EventTarget(), { hidden, getElementById: element, createElement: () => ({ textContent: '' }) });
  const navigator = { onLine: online };
  const shown = { line: '', pressed: 0 };
  const announced = [];
  const window = Object.assign(new EventTarget(), {
    WebSocket: FakeSocket,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    matchMedia: () => ({ matches: false }),
  });
  const context = vm.createContext({
    window,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    document,
    navigator,
    location: { pathname: '/r/x', protocol: 'https:', host: 'relay.example.test' },
    performance: { now: clock.now },
    Date: { now: () => clock.now() + wall.offset },
  });
  const run = (file) => vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/viewer', file), 'utf8'), context);
  ['connection.js', 'sender.js', 'view-state.js', 'view.js'].forEach(run);
  // お知らせと映像の欄は view.js の本物を使い、ほかの表示は記録だけする
  const createView = window.createViewerView;
  window.createViewerView = () => {
    const view = createView();
    return {
      render: (screen) => { Object.assign(shown, { pill: screen.pill.text, line: screen.line.join(''), buttons: screen.buttons }); },
      announce: (id, text) => { announced.push(text); view.announce(id, text); },
      retract: view.retract,
      renderVideo: view.renderVideo, showUnavailable() {}, pressed: () => { shown.pressed++; }, focusBand() {},
    };
  };
  // 一覧の画面操作は、ブラウザの操作テスト（test/viewer-smoke.cjs）で確かめる
  window.createChatList = () => ({ size: 0, reset() {}, add() {}, remove() {} });
  // 絵文字のパネルの画面操作も同じ。選んだ絵文字の送信だけをここから呼ぶ
  let selectEmoji;
  window.createEmojiPicker = ({ onSelect }) => {
    selectEmoji = (emoji) => onSelect({ dataset: { type: emoji }, getAttribute: () => String(shown.buttons !== 'ready') });
    return { render() {} };
  };
  // コメント欄は test/viewer-composer.test.cjs とブラウザの操作テストで確かめる。送り先の映像だけを記録する
  const comment = {};
  window.createCommentPanel = ({ verify }) => {
    comment.verify = verify;
    return { setStream: (stream) => { comment.stream = stream; }, checkExpiry() {} };
  };
  run('main.js');
  const last = () => sockets.at(-1);
  const enable = (enabled = true) => last().deliver({ type: 'reactionsEnabled', enabled });
  const press = () => {
    const button = { dataset: { type: 'heart' }, getAttribute: () => String(shown.buttons !== 'ready') };
    const event = new Event('click');
    Object.defineProperty(event, 'target', { value: { closest: () => button } });
    element('buttons').dispatchEvent(event);
  };
  const setHidden = (value) => {
    document.hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const retry = () => element('retry').dispatchEvent(new Event('click'));
  return { clock, wall, sockets, last, enable, press, selectEmoji: (emoji) => selectEmoji(emoji), retry,setHidden, shown, announced, element, frames, navigator, window, comment };
}

const NOTICE = '送信しました。映像には少し遅れて表示されます。';

test('閉じかけの接続は、切断の通知が届く前でもコメントの投稿先にしない', () => {
  for (const readyState of [2, 3]) {
    const p = createPage();
    p.enable();
    p.last().deliver({ type: 'video', videoId: 'dQw4w9WgXcQ' });
    assert.equal(p.comment.verify().target, 'ready');
    p.last().readyState = readyState;
    assert.equal(p.comment.verify().target, 'offline', String(readyState));
  }
});

test('描き直しで作るコメントの投稿先は、接続前・確認中・再接続中・配信終了で変わらない', () => {
  const p = createPage();
  const target = () => p.comment.stream.target;
  assert.equal(target(), 'waiting');
  p.enable();
  assert.equal(target(), 'waiting');
  p.last().deliver({ type: 'video', videoId: 'dQw4w9WgXcQ' });
  assert.equal(target(), 'ready');
  p.last().drop();
  assert.equal(target(), 'offline');
  p.clock.advance(2 * SECOND);
  p.enable();
  assert.equal(target(), 'waiting');
  p.last().drop(4000);
  assert.equal(target(), 'closed');
});

// 出来事 → 案内が出るか、表示時間を数えるか
test('送信の案内は、画面に出ていてタブが表示されている間だけ時間を数える', () => {
  // [名前, 案内を出した後の操作, 戻す操作, 操作中に出るか, 操作を続ける時間]
  const cases = [
    ['連打制限', (p) => { for (let i = 0; i < 9; i++) p.press(); }, (p) => p.clock.advance(4500), false, 0],
    ['受付停止', (p) => p.enable(false), (p) => p.enable(true), false, 20 * SECOND],
    ['切断', (p) => p.last().drop(), (p) => p.enable(), false, 8 * SECOND],
    ['非表示', (p) => p.setHidden(true), (p) => p.setHidden(false), true, 20 * SECOND],
  ];
  for (const [name, operate, restore, visible, duration] of cases) {
    const p = createPage();
    p.enable();
    p.press();
    p.clock.advance(500);
    assert.equal(p.shown.line, NOTICE, name);
    p.clock.advance(SECOND);
    operate(p);
    assert.equal(p.shown.line === NOTICE, visible, name);
    // 時間を数えていれば、ここで消えている
    p.clock.advance(duration);
    restore(p);
    assert.equal(p.shown.line, NOTICE, name);
    p.clock.advance(3999);
    assert.equal(p.shown.line, NOTICE, name);
  }
});

test('絵文字は5種類と同じ通知と連打制限で送る', () => {
  const p = createPage();
  p.enable();
  p.press();
  for (let i = 0; i < 12; i++) p.selectEmoji('🔥');
  p.clock.advance(500);
  assert.deepEqual(p.last().sent, [{ type: 'reaction', counts: { heart: 1, '🔥': 9 } }]);
});

test('絵文字のパネルは、待っても戻らない状態で閉じ、送れない間は理由を出す', () => {
  const sender = { limited: false, notice: false };
  const picker = (connection, state = sender) => {
    const { dismiss, status, fromBand } = viewerState({ enabled: true, everConnected: true, ...connection }, state).picker;
    return { dismiss, status: status.join(''), fromBand };
  };
  const stay = { dismiss: false, status: '', fromBand: false };
  assert.deepEqual(picker({ phase: 'connected' }), stay);
  assert.deepEqual(picker({ phase: 'connected' }, { limited: false, notice: true }), stay);
  assert.deepEqual(picker({ phase: 'connected' }, { limited: true, notice: false }), { ...stay, status: 'いまは送れません。数秒待つと、また送れます。' });
  assert.deepEqual(picker({ phase: 'connected', enabled: false }), { ...stay, status: 'いまはリアクションを受け付けていません。' });
  assert.deepEqual(picker({ phase: 'reconnecting' }), { ...stay, fromBand: true });
  for (const phase of ['failed', 'incompatible', 'closed', 'unavailable']) assert.equal(picker({ phase }).dismiss, true, phase);
  // 接続したまま配信が終了した場合
  assert.equal(picker({ phase: 'connected', chatStatus: 'ended' }).dismiss, true);
});

test('送る前からタブが裏にある場合は、表示に戻ってから5秒数える', () => {
  const p = createPage();
  p.enable();
  p.press();
  p.setHidden(true);
  p.clock.advance(30 * SECOND);
  p.setHidden(false);
  assert.equal(p.shown.line, NOTICE);
  p.clock.advance(4999);
  assert.equal(p.shown.line, NOTICE);
  p.clock.advance(1);
  assert.equal(p.shown.line, '');
});

test('端末の時刻を補正しても、接続の期限と安定は経過時間で判定する', () => {
  for (const offset of [15 * SECOND, -3600 * SECOND]) {
    const p = createPage();
    p.wall.offset = offset;
    p.clock.advance(200);
    p.enable();
    assert.equal(p.shown.buttons, 'ready', `${offset}ms`);
  }
  const p = createPage();
  p.last().drop();
  p.clock.advance(SECOND);
  p.enable();
  p.wall.offset = 30 * SECOND;
  p.clock.advance(60 * SECOND);
  // 回数が消えていれば、次の切断は最初の待ち時間（1秒以内）で再試行する
  p.last().drop();
  p.clock.advance(SECOND);
  assert.equal(p.sockets.length, 3);
});

test('端末の時刻を補正しても、連打制限は実際の5.5秒で解ける', () => {
  for (const offset of [-3600 * SECOND, 60 * SECOND]) {
    const p = createPage();
    p.enable();
    for (let i = 0; i < 10; i++) p.press();
    p.clock.advance(500);
    p.wall.offset = offset;
    p.clock.advance(5499);
    assert.equal(p.shown.buttons, 'limited', `${offset}ms`);
    p.press();
    p.clock.advance(1);
    assert.equal(p.shown.buttons, 'ready', `${offset}ms`);
  }
});

test('画面側は、上限の切断を確定する直前に回線の状態を読む', () => {
  const p = createPage();
  for (let i = 0; i < 10; i++) {
    p.last().drop();
    while (p.sockets.length < i + 2) p.clock.advance(100);
  }
  const attempts = p.sockets.length;
  assert.equal(attempts, 11);
  p.navigator.onLine = false;
  p.last().drop();
  p.window.dispatchEvent(new Event('offline'));
  p.navigator.onLine = true;
  p.window.dispatchEvent(new Event('online'));
  assert.equal(p.sockets.length, attempts + 1);
});

// 回線の観測値 × 通知 × 状態 × きっかけ の表
// 状態。kind は、持っているもの（試行、待機のタイマー、接続）か、止まっていること
const LINE_STATES = {
  最初の試行中: { kind: 'attempt', reach: () => {} },
  再試行の待機: { kind: 'wait', reach: (t) => { retried(t, 1); t.last().drop(); } },
  再試行の試行中: { kind: 'attempt', reach: (t) => retried(t, 1) },
  '10回目の試行中': { kind: 'attempt', reach: (t) => retried(t, 10) },
  接続中: { kind: 'connected', reach: (t) => { retried(t, 1); t.succeed(); } },
  failed: { kind: 'stopped', reach: (t) => { retried(t, 10); t.last().drop(); } },
  配信終了: { kind: 'stopped', reach: (t) => t.last().drop(4000) },
  非互換: { kind: 'stopped', reach: (t) => t.last().drop(4400) },
  使えないURL: { kind: 'stopped', reach: (t) => t.last().drop(4404) },
};
// 通知。適用した後の kind を返す。cut は、切断の通知で接続も待機も持たない状態
const NOTIFICATIONS = {
  未着: (t, kind) => kind,
  'offline 済み': (t, kind) => { goOffline(t); return kind === 'stopped' ? 'stopped' : 'cut'; },
  'online': (t, kind, name) => {
    goOffline(t);
    goOnline(t);
    // failed は1回だけ試す。ほかの停止は動かさない
    return kind !== 'stopped' || name === 'failed' ? 'attempt' : 'stopped';
  },
};
// きっかけ。on は、その kind で起こせるもの。クリックは画面側が呼ぶ checkLine()
const TRIGGERS = {
  クリック: { on: ['attempt', 'wait', 'connected', 'cut', 'stopped'], fire: (t) => t.connection.checkLine() },
  送信: { on: ['attempt', 'wait', 'connected', 'cut', 'stopped'], fire: (t) => t.connection.send({ type: 'reaction', counts: { heart: 1 } }) },
  安定の判定: { on: ['connected', 'cut', 'stopped'], fire: (t) => t.clock.advance(60 * SECOND) },
  再試行の開始: { on: ['wait', 'cut', 'stopped'], fire: (t) => t.clock.advance(2 * SECOND) },
  close: { on: ['attempt', 'wait', 'connected', 'cut', 'stopped'], fire: (t) => t.last().drop() },
  期限切れ: { on: ['attempt', 'cut', 'stopped'], fire: (t) => t.clock.advance(10 * SECOND) },
};

const snapshot = (t) => ({
  phase: t.connection.phase,
  sockets: t.sockets.length,
  retries: t.connection.retries,
  sent: t.sockets.reduce((total, socket) => total + socket.sent.length, 0),
});

// 止まっている場合と通知で切れた場合は変えない。回線が切れていれば、回数を変えず、接続も送信もせずに待つ
function expectedAfter(before, kind, observed, trigger) {
  if (kind === 'stopped' || kind === 'cut') return before;
  if (!observed) return { ...before, phase: 'reconnecting' };
  if (trigger === '送信' && kind === 'connected') return { ...before, sent: before.sent + 1 };
  if (trigger === '安定の判定') return { ...before, retries: 0 };
  if (trigger === '再試行の開始') return { ...before, sockets: before.sockets + 1, retries: before.retries + 1 };
  if ((trigger === 'close' || trigger === '期限切れ') && kind !== 'wait') {
    return { ...before, phase: before.retries >= 10 ? 'failed' : 'reconnecting' };
  }
  return before;
}

test('回線の観測値・通知・状態・きっかけの組み合わせごとに、次の状態と、戻ったときの接続が決まる', () => {
  let cells = 0;
  for (const observed of [true, false]) {
    for (const [notification, notify] of Object.entries(NOTIFICATIONS)) {
      for (const [state, { kind: initial, reach }] of Object.entries(LINE_STATES)) {
        for (const [trigger, { on, fire }] of Object.entries(TRIGGERS)) {
          const t = setup();
          reach(t);
          const kind = notify(t, initial, state);
          if (!on.includes(kind)) continue;
          const name = `回線${observed ? 'あり' : '断'} × ${notification} × ${state} × ${trigger}`;
          t.line.online = observed;
          const expected = expectedAfter(snapshot(t), kind, observed, trigger);
          fire(t);
          assert.deepEqual(snapshot(t), expected, name);
          // 改めて切断と復帰が通知されれば、failed を含めて接続し直す。ほかの停止は動かさない
          const stoppedForGood = ['closed', 'incompatible', 'unavailable'].includes(t.connection.phase);
          goOffline(t);
          goOnline(t);
          assert.equal(t.sockets.length, expected.sockets + (stoppedForGood ? 0 : 1), `${name} → 復帰`);
          cells++;
        }
      }
    }
  }
  assert.ok(cells > 200, String(cells));
});

test('failed の後は、切断の通知が無くても online で1回だけ接続し、失敗したら failed に戻る', () => {
  const t = setup();
  retried(t, 10);
  t.last().drop();
  assert.equal(t.connection.phase, 'failed');
  for (let round = 1; round <= 2; round++) {
    goOnline(t);
    assert.equal(t.sockets.length, 11 + round);
    t.last().drop();
    assert.equal(t.connection.phase, 'failed');
    t.clock.advance(120 * SECOND);
    assert.equal(t.sockets.length, 11 + round);
  }
  // 通知を処理する時点でまた切れていれば試さず、次の通知で試す
  t.line.online = false;
  t.connection.setOnline();
  assert.deepEqual([t.connection.phase, t.sockets.length], ['failed', 13]);
  goOnline(t);
  t.succeed();
  t.clock.advance(60 * SECOND);
  assert.deepEqual([t.connection.phase, t.sockets.length, t.connection.retries], ['connected', 14, 0]);
});

test('画面側は、切断の通知より先のクリックを受け付けない', () => {
  const p = createPage();
  p.enable();
  p.navigator.onLine = false;
  p.press();
  assert.equal(p.shown.buttons, 'off');
  p.clock.advance(SECOND);
  assert.deepEqual(p.last().sent, []);
});

// 回線が切れた端末がスリープから戻った場面を、main.js の配線ごと動かす
const pageLine = (p, online) => {
  p.navigator.onLine = online;
  p.window.dispatchEvent(new Event(online ? 'online' : 'offline'));
};
// 切断を count 回起こし、そのたびに次の試行を待つ
const pageRetried = (p, count) => {
  for (let i = 0; i < count; i++) {
    p.last().drop();
    p.clock.advance(31 * SECOND);
  }
};
// 失敗が続いた場合に、あと何回試すか
const attemptsLeft = (p) => {
  const before = p.sockets.length;
  for (let previous = 0; previous !== p.sockets.length;) {
    previous = p.sockets.length;
    pageRetried(p, 1);
  }
  return p.sockets.length - before;
};
// スリープへ入るまでの操作と、復帰で始めた接続が失敗した後に残る再試行の回数
const BEFORE_SLEEP = {
  最初の未開始: { reach: (p) => { pageLine(p, false); p.retry(); }, left: 10 },
  手動の未開始: { reach: (p) => { pageRetried(p, 11); pageLine(p, false); p.retry(); }, left: 10 },
  再試行9回使用後: { reach: (p) => { pageRetried(p, 9); pageLine(p, false); }, left: 0 },
  'failed 後の1回': { reach: (p) => { pageRetried(p, 11); pageLine(p, false); }, left: 0 },
};
const comeOnline = (p) => pageLine(p, true);
// 3秒ごとの時刻の確認と、画面へ戻った時の確認
const loopTick = (p) => p.clock.advance(0);
const visibleTick = (p) => p.setHidden(false);
const WAKE_ORDERS = {
  'online → タイマーの tick': [comeOnline, loopTick],
  'タイマーの tick → online': [loopTick, comeOnline],
  'online → visibilitychange の tick': [comeOnline, visibleTick],
  'visibilitychange の tick → online': [visibleTick, comeOnline],
  'online → visibilitychange の tick → タイマーの tick': [comeOnline, visibleTick, loopTick],
};

test('復帰の通知の順にかかわらず、接続は1回だけ始まり、再試行の数え方は変わらない', () => {
  for (const [state, { reach, left }] of Object.entries(BEFORE_SLEEP)) {
    for (const [order, events] of Object.entries(WAKE_ORDERS)) {
      const name = `${state} × ${order}`;
      const p = createPage();
      reach(p);
      p.clock.stall(80 * SECOND);
      const before = p.sockets.length;
      for (const event of events) event(p);
      assert.equal(p.sockets.length, before + 1, name);
      assert.equal(p.last().readyState, 0, name);
      assert.equal(attemptsLeft(p), left, name);
    }
  }
});

test('復帰で始めた接続でも、その後のスリープは時刻の飛びで見つけて接続し直す', () => {
  for (const connected of [false, true]) {
    for (const [order, check] of Object.entries({ タイマー: loopTick, visibilitychange: visibleTick })) {
      const name = `${connected ? '接続中' : '試行中'} × ${order}`;
      const p = createPage();
      pageLine(p, false);
      p.clock.stall(80 * SECOND);
      comeOnline(p);
      if (connected) p.enable();
      p.clock.stall(80 * SECOND);
      const before = p.sockets.length;
      check(p);
      assert.equal(p.sockets.length, before + 1, name);
    }
  }
});

const reactions = (socket) => JSON.parse(JSON.stringify(socket.sent));

test('スリープの直前に押した分は、復帰後にまとめ送信が先に動いても送らず、送信の案内も連打制限の数にも入れない', () => {
  const p = createPage();
  p.enable();
  p.press();
  p.clock.stall(80 * SECOND);
  // 期限の早いまとめ送信のタイマーが、時刻の確認より先に動く
  p.clock.advance(0);
  assert.deepEqual([p.sockets.length, reactions(p.sockets[0])], [2, []]);
  p.enable();
  assert.doesNotMatch(p.shown.line, /送信しました/);
  for (let i = 0; i < 10; i++) p.press();
  p.clock.advance(500);
  assert.deepEqual(reactions(p.last()), [{ type: 'reaction', counts: { heart: 10 } }]);
  // 初回の案内は、実際に送れた時点で出る（10回分は制限の文が先）
  p.clock.advance(5500);
  assert.equal(p.shown.line, NOTICE);
});

test('復帰直後のクリックは、時刻の確認より先でも反応を出さず、接続し直した後は押せる', () => {
  const p = createPage();
  p.enable();
  p.clock.stall(80 * SECOND);
  p.press();
  assert.deepEqual([p.sockets.length, p.shown.pressed, p.shown.buttons], [2, 0, 'off']);
  p.clock.advance(500);
  assert.deepEqual(p.sockets.map(reactions), [[], []]);
  p.enable();
  assert.doesNotMatch(p.shown.line, /送信しました/);
  p.press();
  p.clock.advance(500);
  assert.equal(p.shown.pressed, 1);
  assert.deepEqual(reactions(p.last()), [{ type: 'reaction', counts: { heart: 1 } }]);
});

test('時刻の飛びが無ければ、押した分をそのまま送る', () => {
  // 75秒は、スリープとみなさない上限
  for (const stall of [0, 75 * SECOND]) {
    const p = createPage();
    p.enable();
    p.press();
    p.clock.stall(stall);
    p.clock.advance(500);
    assert.deepEqual([p.sockets.length, p.shown.pressed, p.shown.line], [1, 1, NOTICE], String(stall));
    assert.deepEqual(reactions(p.last()), [{ type: 'reaction', counts: { heart: 1 } }], String(stall));
  }
});

test('再試行の待機中のスリープは、期限が来たタイマーから進んでも、接続を1回だけ始める', () => {
  const t = setup();
  t.last().drop();
  t.clock.stall(80 * SECOND);
  t.clock.advance(0);
  assert.deepEqual([t.sockets.length, t.connection.retries, t.last().closed], [2, 1, false]);
});

// 上限まで送り、解除のタイマーの直前まで進める。3秒ごとの時刻の確認より、解除が先に期限を迎える
function limitedPage() {
  const p = createPage();
  p.enable();
  p.clock.advance(SECOND);
  for (let i = 0; i < 10; i++) p.press();
  p.clock.advance(500);
  p.clock.advance(5499);
  assert.deepEqual([p.shown.buttons, p.announced], ['limited', []]);
  return p;
}

test('連打制限が解けた時に送れる状態なら、「また送れます。」を1回だけ読み上げる', () => {
  const p = limitedPage();
  p.clock.advance(1);
  p.clock.advance(30 * SECOND);
  p.setHidden(false);
  assert.deepEqual([p.shown.buttons, p.announced], ['ready', ['また送れます。']]);
});

test('出したお知らせは、状態が変わらなければ5秒残る', () => {
  const p = limitedPage();
  p.clock.advance(1);
  p.clock.advance(4999);
  assert.equal(p.element('line-announce').textContent, 'また送れます。');
  p.last().drop();
  p.clock.advance(2 * SECOND);
  p.enable();
  p.clock.advance(4999);
  assert.equal(p.element('band-announce').textContent, '接続しました。');
  p.clock.advance(1);
  assert.equal(p.element('band-announce').textContent, '');
});

// [名前, 解除の直前に起きたこと, 解除の後の状態の名前, ボタン, 接続の数]
for (const [name, happen, pill, buttons, sockets] of [
  ['スリープの検知', (p) => p.clock.stall(80 * SECOND), '再接続中', 'off', 2],
  ['offline の通知', (p) => { p.navigator.onLine = false; p.clock.stall(1); }, '再接続中', 'off', 1],
  // ソケットが閉じる途中の状態は、通知が来るまで表示に出ない
  ['close の通知', (p) => { p.last().readyState = 2; p.clock.stall(1); }, '受信中', 'ready', 1],
]) {
  test(`解除のタイマーが${name}より先に動いた場合は、「また送れます。」を読み上げない`, () => {
    const p = limitedPage();
    happen(p);
    p.clock.advance(0);
    assert.deepEqual([p.shown.pill, p.shown.buttons, p.sockets.length, p.announced], [pill, buttons, sockets, []]);
  });
}

test('解除の確認で接続し直した後は、最新の状態を表示し、接続の成功を1回だけ読み上げる', () => {
  const p = limitedPage();
  p.clock.stall(80 * SECOND);
  p.clock.advance(0);
  p.enable();
  assert.deepEqual([p.shown.pill, p.shown.buttons, p.sockets.length, p.announced], ['受信中', 'ready', 2, ['接続しました。']]);
});

test('切れた通知で未送信分を捨てて制限が解けても、スリープの後の接続し直しは重ならない', () => {
  const p = createPage();
  p.enable();
  for (let i = 0; i < 10; i++) p.press();
  p.clock.stall(80 * SECOND);
  p.last().drop();
  // 復帰直後の接続と、切れた通知の再試行が重ならないことを、試行の打ち切り（10秒）の前に数える
  p.clock.advance(5 * SECOND);
  assert.deepEqual([p.sockets.length, p.announced], [2, []]);
});

test('回線の切断の通知より先に届いた応答では、「接続しました。」を読み上げない', () => {
  for (const enabled of [true, false]) {
    const p = createPage();
    p.enable();
    p.last().drop();
    p.clock.advance(SECOND);
    p.navigator.onLine = false;
    p.enable(enabled);
    assert.deepEqual([p.shown.pill, p.shown.buttons, p.announced], ['再接続中', 'off', []], String(enabled));
    pageLine(p, true);
    p.enable(enabled);
    assert.deepEqual(p.announced, ['接続しました。'], String(enabled));
  }
});

// [名前, 解除の直後に起きたこと]
for (const [name, happen] of [
  ['再び上限まで押した', (p) => { for (let i = 0; i < 10; i++) p.press(); }],
  ['受付がオフになった', (p) => p.enable(false)],
  ['切断した', (p) => p.last().drop()],
]) {
  test(`制限の解除の直後に${name}場合は、「また送れます。」を消す`, () => {
    const p = limitedPage();
    p.clock.advance(1);
    assert.equal(p.element('line-announce').textContent, 'また送れます。');
    happen(p);
    assert.equal(p.element('line-announce').textContent, '');
  });
}

// 切って、次の試行が始まるまで進める
function dropAndWait(p) {
  const before = p.sockets.length;
  p.last().drop();
  while (p.sockets.length === before) p.clock.advance(100);
}

// [名前, 再接続の前に使う再試行の回数, 再接続の直後に起きたこと, 状態の名前]
for (const [name, retries, happen, pill] of [
  ['再び切断した', 1, (p) => p.last().drop(), '再接続中'],
  ['再試行が終わった', 10, (p) => p.last().drop(), '切断'],
  ['配信が終了した', 1, (p) => p.last().deliver({ type: 'roomClosed', reason: 'ended' }), '配信終了'],
  ['非互換になった', 1, (p) => p.last().drop(4400), '切断'],
]) {
  test(`再接続の直後に${name}場合は、「接続しました。」を消す`, () => {
    const p = createPage();
    p.enable();
    for (let i = 0; i < retries; i++) dropAndWait(p);
    p.enable();
    assert.equal(p.element('band-announce').textContent, '接続しました。');
    happen(p);
    assert.deepEqual([p.shown.pill, p.element('band-announce').textContent], [pill, '']);
  });
}

test('状態が変わっても、同じ場所の「映像が変わりました。」は消さない', () => {
  const p = createPage();
  p.enable();
  p.element('line-announce').textContent = '映像が変わりました。';
  p.element('band-announce').textContent = '映像が変わりました。';
  p.enable(false);
  p.last().drop();
  assert.deepEqual([p.element('line-announce').textContent, p.element('band-announce').textContent], ['映像が変わりました。', '映像が変わりました。']);
});

// [名前, ページの開き方, 接続の成功までに起きたこと]
for (const [name, options, happen] of [
  ['最初の接続の失敗から自動の再試行で', {}, dropAndWait],
  ['最初の接続が10回とも失敗してから「再接続する」で', {}, (p) => {
    for (let i = 0; i < 10; i++) dropAndWait(p);
    p.last().drop();
    assert.equal(p.shown.pill, '切断');
    p.retry();
  }],
  ['オフラインで開いて回線が戻り', { online: false }, (p) => {
    assert.equal(p.sockets.length, 0);
    pageLine(p, true);
  }],
  ['最初の接続の失敗の後、回線の切断の通知より先に応答が届いてから', {}, (p) => {
    dropAndWait(p);
    p.navigator.onLine = false;
    p.enable();
    assert.deepEqual(p.announced, []);
    pageLine(p, true);
  }],
]) {
  test(`一度もつながっていなくても、${name}つながると、「接続しました。」を1回だけ読み上げる`, () => {
    const p = createPage(options);
    happen(p);
    p.enable();
    p.enable(false);
    p.enable();
    assert.deepEqual([p.shown.pill, p.announced], ['受信中', ['接続しました。']]);
  });
}

test('最初の接続がそのまま成功した場合は読み上げず、切れて戻るたびに1回だけ読み上げる', () => {
  const p = createPage();
  p.enable();
  assert.deepEqual(p.announced, []);
  for (const count of [1, 2]) {
    dropAndWait(p);
    p.enable();
    p.enable(false);
    p.enable();
    assert.deepEqual(p.announced, Array(count).fill('接続しました。'));
  }
});

test('接続できない状態の後で使えない URL と分かった場合は、案内を1回だけ読み上げる', () => {
  const p = createPage();
  dropAndWait(p);
  p.last().drop(4404);
  assert.deepEqual(p.announced, ['この URL は現在使えません。URL が正しいか、配信者の案内を確認してください。']);
});

test('最初の接続で使えない URL と分かった場合は、読み上げない', () => {
  const p = createPage();
  p.last().drop(4404);
  assert.deepEqual(p.announced, []);
});

const NO_VIDEO = '配信の映像は、まだ指定されていません。指定されると、ここに表示されます。';
const videoNoteText = (p) => p.element('video-note').textContent;
const roomPage = (videoId) => {
  const p = createPage();
  p.enable();
  p.last().deliver({ type: 'video', videoId });
  return p;
};

test('映像が未指定の案内は、配信終了と切断で消え、接続し直すと戻る', () => {
  const closed = roomPage('');
  assert.equal(videoNoteText(closed), NO_VIDEO);
  closed.last().deliver({ type: 'roomClosed' });
  assert.equal(videoNoteText(closed), '');

  const failed = roomPage('');
  failed.last().drop();
  assert.equal(videoNoteText(failed), NO_VIDEO);
  pageRetried(failed, 11);
  assert.equal(failed.shown.pill, '切断');
  assert.equal(videoNoteText(failed), '');
  failed.retry();
  assert.equal(failed.shown.pill, '接続しています…');
  assert.equal(videoNoteText(failed), NO_VIDEO);
  failed.enable();
  assert.equal(videoNoteText(failed), NO_VIDEO);
  assert.deepEqual(failed.announced.filter((text) => text === '映像が変わりました。'), []);
});

test('指定済みの映像は、切断や配信終了で差し替えず、案内も表示しない', () => {
  const p = roomPage('abcdefghijk');
  p.last().drop();
  pageRetried(p, 11);
  p.retry();
  p.enable();
  p.last().deliver({ type: 'video', videoId: 'abcdefghijk' });
  p.last().deliver({ type: 'roomClosed' });
  assert.equal(p.frames.length, 1);
  assert.equal(p.element('video-note').hidden, true);
});

test('映像の指定は、接続し直すたびに受け取り直すまで確かめられていない扱いにする', () => {
  const t = setup();
  t.succeed();
  assert.equal(t.connection.videoConfirmed, false);
  t.last().deliver({ type: 'video', videoId: 'dQw4w9WgXcQ' });
  assert.equal(t.connection.videoConfirmed, true);
  t.last().drop();
  t.nextAttempt();
  t.succeed();
  assert.deepEqual([t.connection.phase, t.connection.videoId, t.connection.videoConfirmed], ['connected', 'dQw4w9WgXcQ', false]);
});
