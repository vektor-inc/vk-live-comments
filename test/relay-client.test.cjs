const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RelayClient, reactionCounts } = require('../src/relay-client.cjs');

const KEY = 'dummy-broadcaster-key-for-unit-test-0001';
const ENDPOINT = 'wss://relay.example.test/ws/broadcaster';
const ROOM = 'abcdefghijklmnopqrstuv';
const VIEWER_URL = `https://live.example.test/r/${ROOM}`;
const MINUTES = 60 * 1000;

// now はスリープ中も進み、awakeNow とタイマーは止まる時計
function createClock() {
  let now = 0;
  let awake = 0;
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => now,
    awakeNow: () => awake,
    setTimeout(callback, ms) { timers.set(++sequence, { at: awake + ms, callback }); return sequence; },
    clearTimeout: id => timers.delete(id),
    sleep(ms) { now += ms; },
    advance(ms) {
      const end = awake + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]);
        now += next[1].at - awake;
        awake = next[1].at;
        next[1].callback();
      }
      now += end - awake;
      awake = end;
    },
  };
}

function setup({ random = () => 1, reactionsEnabled = true } = {}) {
  const sockets = [];
  class FakeSocket extends EventTarget {
    constructor(url, options) {
      super();
      Object.assign(this, { url, options, readyState: 0, sent: [], closed: false });
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; this.readyState = 3; }
    deliver(data) {
      this.readyState = 1;
      this.dispatchEvent(Object.assign(new Event('message'), { data: typeof data === 'string' ? data : JSON.stringify(data) }));
    }
    drop(code = 1006) {
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code }));
    }
  }
  const clock = createClock();
  const reactions = [];
  const statuses = [];
  const client = new RelayClient({ WebSocketImpl: FakeSocket, clock, random, reactionsEnabled, onReactions: c => reactions.push(c), onStatus: s => statuses.push(s) });
  const last = () => sockets.at(-1);
  const authenticate = () => last().deliver({ type: 'authenticated' });
  const room = (extra = {}) => last().deliver({ type: 'room', roomId: ROOM, viewerUrl: VIEWER_URL, reactionsEnabled: true, ...extra });
  const connect = () => client.connect({ endpoint: ENDPOINT, key: KEY });
  const join = () => { connect(); authenticate(); room(); };
  return { client, clock, sockets, reactions, statuses, last, authenticate, room, connect, join };
}

test('接続キーをヘッダーで送り、利用者の接続では部屋を1回だけ作る', () => {
  const t = setup();
  t.connect();
  assert.equal(t.last().url, ENDPOINT);
  assert.deepEqual(t.last().options.headers, { Authorization: `Bearer ${KEY}` });
  assert.deepEqual(t.last().sent, []);
  t.authenticate();
  t.authenticate();
  assert.deepEqual(t.last().sent, [{ type: 'createRoom' }]);
  t.room();
  assert.equal(t.client.status.viewerUrl, VIEWER_URL);
  assert.equal(t.client.status.canCreateRoom, false);
  assert.equal(JSON.stringify(t.statuses).includes(KEY), false);
});

test('再試行の間隔は1・2・4・8・16秒、以後30秒で、50〜100%の乱数になる', () => {
  for (const [random, ratio] of [[() => 0, 0.5], [() => 1, 1]]) {
    const t = setup({ random });
    t.connect();
    for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
      const before = t.sockets.length;
      t.last().drop();
      t.clock.advance(seconds * 1000 * ratio - 1);
      assert.equal(t.sockets.length, before, `${seconds}秒より前に接続した`);
      t.clock.advance(1);
      assert.equal(t.sockets.length, before + 1, `${seconds}秒で接続しない`);
    }
  }
});

test('試行は10秒で打ち切り、捨てた接続からの通知は無視する', () => {
  const t = setup();
  t.connect();
  const first = t.last();
  t.clock.advance(9999);
  assert.equal(first.closed, false);
  t.clock.advance(1);
  assert.equal(first.closed, true);
  t.clock.advance(1000);
  assert.equal(t.sockets.length, 2);
  first.drop(4401);
  first.deliver({ type: 'authenticated' });
  assert.equal(t.client.status.phase, 'reconnecting');
  assert.equal(t.last().closed, false);
});

test('起点から30分で再試行をやめる（スリープ中の時間も数える）', () => {
  const awake = setup();
  awake.connect();
  awake.last().drop();
  awake.clock.advance(30 * MINUTES);
  assert.equal(awake.client.status.phase, 'error');
  const count = awake.sockets.length;
  awake.clock.advance(60 * MINUTES);
  assert.equal(awake.sockets.length, count);

  const slept = setup();
  slept.join();
  slept.last().drop();
  slept.clock.sleep(30 * MINUTES);
  slept.client.resume();
  assert.equal(slept.client.status.phase, 'error');
  assert.equal(slept.sockets.length, 1);
});

test('接続中は30分を過ぎても切らない', () => {
  const t = setup();
  t.join();
  t.clock.advance(120 * MINUTES);
  assert.equal(t.client.status.phase, 'connected');
  assert.equal(t.last().closed, false);
});

test('接続が60秒続くまで、回数と起点の記録を消さない', () => {
  const t = setup();
  t.connect();
  t.last().drop();
  t.clock.advance(1000);
  t.authenticate();
  t.clock.advance(59999);
  t.last().drop();
  // 記録が残っているので、次の待ち時間は2秒
  t.clock.advance(1999);
  assert.equal(t.sockets.length, 2);
  t.clock.advance(1);
  assert.equal(t.sockets.length, 3);
  t.authenticate();
  t.clock.advance(60000);
  t.last().drop();
  t.clock.advance(1000);
  assert.equal(t.sockets.length, 4);
});

test('60秒の間にスリープやオフラインを挟むと記録を消さない', () => {
  for (const interrupt of [t => t.clock.sleep(10000), t => t.client.suspend()]) {
    const t = setup();
    t.connect();
    t.last().drop();
    t.clock.advance(1000);
    t.authenticate();
    interrupt(t);
    t.clock.advance(60000);
    assert.equal(t.client.retries, 1);
  }
});

test('復帰すると接続を捨て、待たずに接続し直して同じ部屋へ戻る', () => {
  const t = setup();
  t.join();
  const first = t.last();
  t.client.suspend();
  t.client.resume();
  assert.equal(first.closed, true);
  assert.equal(t.sockets.length, 2);
  assert.equal(t.client.status.viewerUrl, VIEWER_URL);
  t.authenticate();
  assert.deepEqual(t.last().sent, [{ type: 'joinRoom', roomId: ROOM }]);
});

test('切断や再接続の中止の後は、復帰しても接続しない', () => {
  const disconnected = setup();
  disconnected.join();
  disconnected.client.disconnect();
  disconnected.client.resume();
  disconnected.clock.advance(MINUTES);
  assert.equal(disconnected.sockets.length, 1);
  assert.equal(disconnected.client.status.viewerUrl, '');

  const rejected = setup();
  rejected.connect();
  rejected.last().drop(4401);
  rejected.client.resume();
  rejected.clock.advance(MINUTES);
  assert.equal(rejected.sockets.length, 1);
});

test('4401・4409・4400・1008・1009は再接続せず、ほかは再接続する', () => {
  for (const [code, message] of [[4401, /接続キーが違います/], [4409, /置き換えられました/], [4400, /接続できません/], [1008, /接続できません/], [1009, /接続できません/]]) {
    const t = setup();
    t.join();
    t.last().drop(code);
    t.clock.advance(MINUTES);
    assert.equal(t.sockets.length, 1, `${code}で再接続した`);
    assert.equal(t.client.status.phase, 'error');
    assert.match(t.client.status.message, message);
  }
  for (const code of [1001, 1006, 1011]) {
    const t = setup();
    t.join();
    t.last().drop(code);
    t.clock.advance(1000);
    assert.equal(t.sockets.length, 2, `${code}で再接続しない`);
  }
});

test('自動の再接続では部屋を作らず、利用者の操作で作る', () => {
  const t = setup();
  t.connect();
  t.last().drop();
  t.clock.advance(1000);
  t.authenticate();
  assert.deepEqual(t.last().sent, []);
  assert.equal(t.client.status.canCreateRoom, true);
  t.client.createRoom();
  t.client.createRoom();
  assert.deepEqual(t.last().sent, [{ type: 'createRoom' }]);
});

test('切断後の接続は同じ部屋へ戻り、接続先が変われば roomId を捨てる', () => {
  const t = setup();
  t.join();
  t.client.disconnect();
  t.connect();
  t.authenticate();
  assert.deepEqual(t.last().sent, [{ type: 'joinRoom', roomId: ROOM }]);
  t.client.connect({ endpoint: 'wss://other.example.test/ws/broadcaster', key: KEY });
  t.authenticate();
  assert.deepEqual(t.last().sent, [{ type: 'createRoom' }]);
});

test('roomClosed と room_not_found で roomId を捨て、部屋を勝手に作らない', () => {
  const closed = setup();
  closed.join();
  closed.last().deliver({ type: 'roomClosed', reason: 'max_lifetime' });
  assert.equal(closed.client.roomId, null);
  assert.equal(closed.client.status.viewerUrl, '');
  assert.equal(closed.client.status.canCreateRoom, true);

  const missing = setup();
  missing.join();
  missing.client.disconnect();
  missing.connect();
  missing.authenticate();
  missing.last().deliver({ type: 'error', code: 'room_not_found' });
  assert.equal(missing.client.roomId, null);
  assert.equal(missing.client.status.canCreateRoom, true);
  assert.deepEqual(missing.last().sent, [{ type: 'joinRoom', roomId: ROOM }]);
});

test('保存してある表示の設定を正として、部屋の値を合わせる', () => {
  const t = setup({ reactionsEnabled: false });
  t.join();
  assert.deepEqual(t.last().sent.at(-1), { type: 'setReactionsEnabled', enabled: false });
  t.last().deliver({ type: 'reactions', counts: { heart: 1 } });
  assert.deepEqual(t.reactions, []);
  t.client.setReactionsEnabled(true);
  assert.deepEqual(t.last().sent.at(-1), { type: 'setReactionsEnabled', enabled: true });
});

test('サーバーからの値を検証し、不正なものは使わない', () => {
  assert.deepEqual(reactionCounts({ heart: 1e9, clap: -1, surprised: 1.5, cracker: '3', evil: 5 }), { heart: 24 });
  for (const bad of [null, 'heart', {}, { evil: 1 }, { heart: Infinity }]) assert.equal(reactionCounts(bad), null);

  const t = setup();
  t.connect();
  // 認証の前のメッセージは無視する
  t.room();
  t.last().deliver({ type: 'reactions', counts: { heart: 1 } });
  t.authenticate();
  for (const bad of ['not json', 'null', '"text"', 'x'.repeat(5000)]) t.last().deliver(bad);
  t.room({ roomId: '../etc' });
  assert.equal(t.client.status.viewerUrl, '');
  t.room({ viewerUrl: 'javascript:alert(1)' });
  assert.equal(t.client.status.viewerUrl, '');
  assert.match(t.client.status.message, /公開 URL を受け取れません/);
  assert.deepEqual(t.reactions, []);
});
