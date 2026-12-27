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
  const connection = new ViewerConnection({ url: 'wss://relay.example.test/ws/rooms/x', WebSocketImpl: FakeSocket, clock, random });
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
  return { connection, clock, sockets, last, succeed, nextAttempt };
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
  assert.deepEqual(view('failed'), ['切断', '接続が切れました。リアクションは送れません。', true, 'off', '']);
  assert.deepEqual(view('failed', { everConnected: false }), ['切断', '接続できませんでした。', true, 'off', '']);
  assert.deepEqual(view('incompatible'),
    ['切断', '接続できませんでした。再読み込みしても直らない場合は、配信者にお知らせください。', true, 'off', '']);
  assert.deepEqual(view('closed'), ['配信終了', 'このページでのリアクションの受付は終了しました。', false, 'off', '']);
});

test('回線が切れた状態で開くと、戻るまで試行せず、戻ったら接続する', () => {
  const t = setup({ online: false });
  assert.equal(t.connection.phase, 'reconnecting');
  t.clock.advance(310 * SECOND);
  assert.equal(t.sockets.length, 0);
  assert.equal(t.connection.retries, 0);
  t.connection.setOnline();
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
