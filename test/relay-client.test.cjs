const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RelayClient, reactionCounts, PROBE_MESSAGE } = require('../src/relay-client.cjs');
const { watchRelayInterruptions } = require('../src/relay-interruptions.cjs');

const KEY = 'dummy-broadcaster-key-for-unit-test-0001';
const ENDPOINT = 'wss://relay.example.test/ws/broadcaster';
const ROOM = 'abcdefghijklmnopqrstuv';
const VIEWER_URL = `https://live.example.test/r/${ROOM}`;
const MINUTES = 60 * 1000;

// 経過時間はスリープ中も進む。sleep は時間だけを進め、期限を過ぎたタイマーは次の advance で動く
function createClock() {
  let now = 0;
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(callback, ms) { timers.set(++sequence, { at: now + ms, callback }); return sequence; },
    clearTimeout: id => timers.delete(id),
    sleep(ms) { now += ms; },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].callback();
      }
      now = Math.max(now, end);
    },
  };
}

function setup({ random = () => 1, reactionsEnabled = true, ...options } = {}) {
  const sockets = [];
  class FakeSocket extends EventTarget {
    constructor(url, options) {
      super();
      Object.assign(this, { url, options, readyState: 0, sent: [], closed: false });
      sockets.push(this);
    }
    // 生存確認には、silent にしない限り中継サーバーと同じ応答を返す
    send(data) {
      const message = JSON.parse(data);
      if (message.roomId !== PROBE_MESSAGE.roomId) { this.sent.push(message); return; }
      this.probes = (this.probes || 0) + 1;
      if (!this.silent) this.deliver({ type: 'error', code: 'already_in_room' });
    }
    close() { this.closed = true; this.readyState = 3; }
    terminate() { this.closed = true; this.terminated = true; this.readyState = 3; }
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
  const client = new RelayClient({ WebSocketImpl: FakeSocket, clock, random, reactionsEnabled, onReactions: c => reactions.push(c), onStatus: s => statuses.push(s), ...options });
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
  slept.client.suspend('sleeping');
  slept.clock.sleep(30 * MINUTES);
  slept.client.resume('sleeping');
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
  for (const reason of ['sleeping', 'offline']) {
    const t = setup();
    t.connect();
    t.last().drop();
    t.clock.advance(1000);
    t.authenticate();
    t.client.suspend(reason);
    t.clock.advance(60000);
    assert.equal(t.client.retries, 1);
  }
});

// 最初の接続が切れた後の再試行で認証して、記録が残っている状態にする
function retried(options) {
  const t = setup(options);
  t.connect();
  t.last().drop();
  t.clock.advance(1000);
  t.authenticate();
  return t;
}

test('60秒の直前から応答が無い接続を繰り返しても、記録を消さず30分でやめる', () => {
  const t = setup();
  t.join();
  let cycles = 0;
  while (t.client.status.phase !== 'error' && cycles < 100) {
    cycles++;
    t.clock.advance(45000);
    t.last().silent = true;
    // 60秒の生存確認に応答が無く、70秒で切れたとみなす
    t.clock.advance(25000);
    if (t.client.status.phase === 'error') break;
    const count = t.sockets.length;
    while (t.sockets.length === count && t.client.status.phase !== 'error') t.clock.advance(500);
    if (t.client.status.phase === 'error') break;
    t.authenticate();
    t.room();
  }
  assert.equal(t.client.status.phase, 'error');
  assert.ok(cycles > 1 && cycles < 30, String(cycles));
});

test('回線の切断を検知する前に60秒を過ぎても、何も届かなければ記録を消さない', () => {
  const t = retried();
  t.clock.advance(58999);
  t.last().silent = true;
  // 監視が気づくのは60秒より後
  t.clock.advance(2000);
  assert.equal(t.client.retries, 1);
  t.client.suspend('offline');
  t.client.resume('offline');
  assert.equal(t.client.retries, 2);
  assert.notEqual(t.client.retryStartedAt, null);
});

test('60秒以後に送った生存確認の応答で、記録を消す', () => {
  const t = retried();
  t.clock.advance(59999);
  assert.equal(t.client.retries, 1);
  t.clock.advance(1);
  assert.equal(t.client.retries, 0);
  assert.equal(t.client.retryStartedAt, null);
});

test('60秒より前に送った生存確認の応答と、ほかの受信では、記録を消さない', () => {
  for (const code of ['already_in_room', 'room_not_found']) {
    // 生存確認は55秒に送り、応答は60秒より後に届く
    const t = retried({ probeIntervalMs: 55000 });
    t.last().silent = true;
    t.clock.advance(61000);
    t.last().deliver({ type: 'reactions', counts: { heart: 1 } });
    t.last().deliver({ type: 'error', code });
    assert.equal(t.client.retries, 1, code);
    assert.notEqual(t.client.retryStartedAt, null, code);
    // 次の生存確認（110秒）の応答で消える
    t.last().silent = false;
    t.clock.advance(49000);
    assert.equal(t.client.retries, 0, code);
  }
});

test('応答は送った順に対応づけ、後の確認を送った後に届く前の応答では消さない', () => {
  const t = retried();
  t.last().silent = true;
  t.clock.advance(30000);
  // 30秒の確認には、ほかの受信だけが届いて、次の60秒の確認を送る
  t.last().deliver({ type: 'reactions', counts: { heart: 1 } });
  t.clock.advance(30000);
  assert.equal(t.client.probes.length, 2);
  t.last().deliver({ type: 'error', code: 'already_in_room' });
  assert.equal(t.client.retries, 1);
  t.last().deliver({ type: 'error', code: 'already_in_room' });
  assert.equal(t.client.retries, 0);
});

// 実際の回線の監視と組み合わせる。poll は3秒ごとの監視
function watched() {
  const net = { online: true, isOnline() { return this.online; } };
  let watcher;
  let poll;
  const t = retried({ checkOnline: () => watcher?.check() === true });
  watcher = watchRelayInterruptions({
    powerMonitor: { on() {} }, net, client: t.client,
    timers: { setInterval: callback => { poll = callback; return 1; }, clearInterval() {} },
  });
  return { ...t, net, watcher, poll: () => poll() };
}

// 60秒の生存確認を送り、応答をまだ処理していない状態にする
function awaiting() {
  const t = watched();
  t.room();
  t.clock.advance(30000);
  t.last().silent = true;
  t.clock.advance(30000);
  return t;
}
const ALIVE = { type: 'error', code: 'already_in_room' };

test('監視の合間に見つけた切断も中断として扱い、次の監視までに戻れば接続を作り直して記録を残す', () => {
  const t = awaiting();
  const first = t.last();
  t.net.online = false;
  first.deliver(ALIVE);
  assert.equal(t.client.offline, true);
  assert.equal(t.client.retries, 1);
  first.deliver({ type: 'reactions', counts: { heart: 1 } });
  assert.deepEqual(t.reactions, []);

  t.net.online = true;
  t.poll();
  assert.equal(first.terminated, true);
  assert.equal(t.sockets.length, 3);
  assert.equal(t.client.retries, 2);
  assert.notEqual(t.client.retryStartedAt, null);
});

test('応答の処理で回線が戻ったと分かれば接続を作り直し、古い応答で記録を消さない', () => {
  const t = awaiting();
  const first = t.last();
  t.net.online = false;
  t.poll();
  t.net.online = true;
  // 次の監視より先に、切断の前から待っていた応答を処理する
  first.deliver(ALIVE);
  assert.equal(first.terminated, true);
  assert.equal(t.sockets.length, 3);
  assert.equal(t.client.retries, 2);
  assert.notEqual(t.client.retryStartedAt, null);
  t.poll();
  assert.equal(t.sockets.length, 3);
});

test('監視をやめた後と、始める前は、応答で記録を消さない', () => {
  const stopped = awaiting();
  stopped.watcher.stop();
  stopped.last().deliver(ALIVE);
  assert.equal(stopped.client.retries, 1);

  const early = retried({ checkOnline: () => undefined === true });
  early.clock.advance(60000);
  assert.equal(early.client.retries, 1);
});

test('中断より前からの接続で、復帰の処理より先に届いたリアクションは捨て、入り直した後の分を表示する', () => {
  for (const reason of ['offline', 'sleeping']) {
    const t = setup();
    t.join();
    const first = t.last();
    t.client.suspend(reason);
    first.deliver({ type: 'reactions', counts: { heart: 1 } });
    assert.deepEqual(t.reactions, [], reason);
    t.client.resume(reason);
    t.authenticate();
    t.room();
    t.last().deliver({ type: 'reactions', counts: { clap: 2 } });
    assert.deepEqual(t.reactions, [{ clap: 2 }], reason);
  }
});

test('中断の後に始めた接続のリアクションは表示し、次の中断からは捨てる', () => {
  const t = setup();
  t.client.suspend('offline');
  t.join();
  t.last().deliver({ type: 'reactions', counts: { heart: 1 } });
  assert.deepEqual(t.reactions, [{ heart: 1 }]);
  t.client.suspend('sleeping');
  t.last().deliver({ type: 'reactions', counts: { clap: 1 } });
  assert.deepEqual(t.reactions, [{ heart: 1 }]);
});

test('中断の最中に部屋の応答・終了・エラーを処理しても、復帰後の接続と部屋を保つ', () => {
  const cases = {
    部屋の応答: { send: t => t.room(), sent: [{ type: 'joinRoom', roomId: ROOM }] },
    部屋の終了: { send: t => { t.room(); t.last().deliver({ type: 'roomClosed' }); }, sent: [] },
    部屋が無いという応答: { send: t => t.last().deliver({ type: 'error', code: 'no_room' }), sent: [] },
    受け付けないという応答: { send: t => t.last().deliver({ type: 'error', code: 'dummy' }), sent: [] },
  };
  for (const reason of ['offline', 'sleeping']) {
    for (const [name, { send, sent }] of Object.entries(cases)) {
      const t = setup();
      t.connect();
      t.client.suspend(reason);
      // 認証と部屋の作成の応答を、中断の最中に処理する
      t.authenticate();
      send(t);
      t.client.resume(reason);
      assert.equal(t.sockets.length, 2, `${reason} ${name}`);
      t.authenticate();
      assert.equal(t.client.status.phase, 'connected', `${reason} ${name}`);
      assert.deepEqual(t.last().sent, sent, `${reason} ${name}`);
    }
  }
});

test('中断の最中に届いた場合は、60秒以後に送った確認の応答でも記録を消さない', () => {
  for (const reason of ['sleeping', 'offline']) {
    const t = retried();
    t.client.suspend(reason);
    t.clock.sleep(2 * MINUTES);
    // この確認への応答は、中断の最中にすぐ届く
    t.client.probe();
    assert.equal(t.last().probes, 1, reason);
    assert.equal(t.client.retries, 1, reason);
  }
});

test('復帰すると接続を捨て、待たずに接続し直して同じ部屋へ戻る', () => {
  const t = setup();
  t.join();
  const first = t.last();
  t.client.suspend('sleeping');
  t.client.resume('sleeping');
  assert.equal(first.terminated, true);
  assert.equal(t.sockets.length, 2);
  assert.equal(t.client.status.viewerUrl, VIEWER_URL);
  t.authenticate();
  assert.deepEqual(t.last().sent, [{ type: 'joinRoom', roomId: ROOM }]);
});

test('切断や再接続の中止の後は、復帰しても接続しない', () => {
  const disconnected = setup();
  disconnected.join();
  disconnected.client.disconnect();
  disconnected.client.suspend('sleeping');
  disconnected.client.resume('sleeping');
  disconnected.clock.advance(MINUTES);
  assert.equal(disconnected.sockets.length, 1);
  assert.equal(disconnected.client.status.viewerUrl, '');

  const rejected = setup();
  rejected.connect();
  rejected.last().drop(4401);
  rejected.client.suspend('offline');
  rejected.client.resume('offline');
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

test('切断後の接続は同じ部屋へ戻り、接続先が違えば部屋の ID を送らない', () => {
  const other = 'wss://other.example.test/ws/broadcaster';
  const t = setup();
  t.join();
  t.client.disconnect();
  t.connect();
  t.authenticate();
  assert.deepEqual(t.last().sent, [{ type: 'joinRoom', roomId: ROOM }]);

  // 別の接続先で認証に失敗しても、元の接続先へ戻れば同じ部屋へ戻る
  t.client.connect({ endpoint: other, key: KEY });
  assert.deepEqual(t.last().sent, []);
  t.last().drop(4401);
  t.connect();
  t.authenticate();
  assert.deepEqual(t.last().sent, [{ type: 'joinRoom', roomId: ROOM }]);

  // 別の接続先の roomClosed では、元の部屋を忘れない
  t.client.connect({ endpoint: other, key: KEY });
  t.last().drop();
  t.clock.advance(1000);
  t.authenticate();
  t.last().deliver({ type: 'roomClosed' });
  assert.equal(t.client.roomId, ROOM);

  // 別の接続先で新しい部屋を確認したら、置き換える
  t.client.connect({ endpoint: other, key: KEY });
  t.authenticate();
  assert.deepEqual(t.last().sent, [{ type: 'createRoom' }]);
  assert.equal(t.client.roomId, ROOM);
  t.room({ roomId: 'ABCDEFGHIJKLMNOPQRSTUV', viewerUrl: 'https://live.example.test/r/ABCDEFGHIJKLMNOPQRSTUV' });
  t.connect();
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

test('公開 URL を使えない部屋は戻る先にせず、別の接続先で覚えた部屋を残す', () => {
  const other = 'wss://other.example.test/ws/broadcaster';
  const otherRoom = 'ABCDEFGHIJKLMNOPQRSTUV';
  // 部屋の ID は正しいが、公開 URL が使えない応答
  for (const viewerUrl of [`http://live.example.test/r/${otherRoom}`, VIEWER_URL, '', undefined]) {
    const t = setup();
    t.join();
    t.client.connect({ endpoint: other, key: KEY });
    t.authenticate();
    t.room({ roomId: otherRoom, viewerUrl });
    assert.equal(t.client.status.viewerUrl, '', viewerUrl);
    assert.match(t.client.status.message, /公開 URL を受け取れません/, viewerUrl);
    // 入室はしているので、重ねて部屋を作らせない
    assert.equal(t.client.status.canCreateRoom, false, viewerUrl);
    t.connect();
    t.authenticate();
    assert.deepEqual(t.last().sent, [{ type: 'joinRoom', roomId: ROOM }], viewerUrl);
  }
});

test('同じ接続先で公開 URL を使えない応答が続く場合、自動の再接続では作らず、利用者の接続で1回だけ作る', () => {
  const t = setup();
  t.connect();
  t.authenticate();
  t.room({ viewerUrl: '' });
  t.last().drop();
  t.clock.advance(1000);
  t.authenticate();
  assert.deepEqual(t.last().sent, []);
  assert.equal(t.client.status.canCreateRoom, true);
  t.connect();
  t.authenticate();
  assert.deepEqual(t.last().sent, [{ type: 'createRoom' }]);

  // 覚えている部屋へ戻った応答の公開 URL が使えない場合は、記録を残して次も同じ部屋へ戻る
  const joined = setup();
  joined.join();
  for (let i = 0; i < 2; i++) {
    joined.connect();
    joined.authenticate();
    assert.deepEqual(joined.last().sent, [{ type: 'joinRoom', roomId: ROOM }]);
    joined.room({ viewerUrl: '' });
  }
});

test('部屋の終了の後に届く no_room で、作成の応答待ちと案内を変えない', () => {
  const t = setup();
  t.join();
  // 表示の設定を送るのと、部屋の期限切れが重なる
  t.client.setReactionsEnabled(false);
  t.last().deliver({ type: 'roomClosed', reason: 'max_lifetime' });
  const closed = t.client.status.message;
  t.last().deliver({ type: 'error', code: 'no_room' });
  assert.equal(t.client.status.message, closed);
  assert.equal(t.client.status.canCreateRoom, true);

  // no_room より先に、利用者が公開 URL を作る
  t.client.setReactionsEnabled(true);
  t.client.createRoom();
  t.last().deliver({ type: 'error', code: 'no_room' });
  assert.equal(t.client.pending, 'create');
  assert.equal(t.client.status.canCreateRoom, false);
  t.room();
  assert.equal(t.client.status.viewerUrl, VIEWER_URL);
});

test('部屋の作成や復帰が返すエラーは、応答待ちを解く', () => {
  const create = setup();
  create.connect();
  create.authenticate();
  create.last().deliver({ type: 'error', code: 'already_in_room' });
  assert.equal(create.client.pending, null);
  assert.match(create.client.status.message, /操作を受け付けませんでした/);
  assert.equal(create.client.status.canCreateRoom, true);

  for (const code of ['already_in_room', 'room_not_found']) {
    const join = setup();
    join.join();
    join.connect();
    join.authenticate();
    join.last().deliver({ type: 'error', code });
    assert.equal(join.client.pending, null, code);
    // 復帰先を捨てるのは、部屋が見つからない場合だけ
    assert.equal(join.client.roomId, code === 'room_not_found' ? null : ROOM, code);
  }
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

test('届いたリアクションは、表示がオンで、今の接続が部屋に入っている場合だけ渡す', () => {
  const reconnects = {
    自動: t => { t.last().drop(); t.clock.advance(1000); },
    手動: t => { t.client.disconnect(); t.connect(); },
  };
  for (const [name, reconnect] of Object.entries(reconnects)) {
    const t = setup();
    t.join();
    const react = socket => socket.deliver({ type: 'reactions', counts: { heart: 1 } });

    t.client.setReactionsEnabled(false);
    react(t.last());
    assert.deepEqual(t.reactions, [], `${name} 表示オフ`);
    t.client.setReactionsEnabled(true);

    const old = t.last();
    reconnect(t);
    t.authenticate();
    t.room();
    assert.notEqual(t.last(), old, name);
    react(old);
    assert.deepEqual(t.reactions, [], `${name} 古い接続`);
    react(t.last());
    assert.deepEqual(t.reactions, [{ heart: 1 }], `${name} 今の接続`);
  }
});

test('絵文字は1文字の名前だけを受け付け、回数は24まで', () => {
  // 1文字と数える、異体字セレクタ・肌の色・結合した絵文字
  assert.deepEqual(reactionCounts({ '🔥': 2, '❤️': 1, '👍🏽': 1, '👨‍👩‍👧': 1, '☕': 1e9, heart: 1 }), { heart: 1, '🔥': 2, '❤️': 1, '👍🏽': 1, '👨‍👩‍👧': 1, '☕': 24 });
  // 文字、記号、2文字、絵文字の前後の文字、HTML、異体字セレクタの無いハート
  for (const name of ['a', '5', '#', '❤', '🔥🔥', '🔥a', ' 🔥', '🔥\n', '<img src=x>', '__proto__', 'constructor', 'toString']) {
    assert.equal(reactionCounts(JSON.parse(`{${JSON.stringify(name)}:1}`)), null, JSON.stringify(name));
  }
  assert.equal(reactionCounts({ '🔥': 0, '☕': '1', '🍵': 1.5 }), null);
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

test('認証後は30秒ごとに生存を確かめ、応答があれば接続を保つ', () => {
  const t = setup();
  t.join();
  const statuses = t.statuses.length;
  t.clock.advance(29999);
  assert.equal(t.last().probes, undefined);
  t.clock.advance(1);
  assert.equal(t.last().probes, 1);
  t.clock.advance(5 * MINUTES);
  assert.equal(t.last().probes, 11);
  assert.equal(t.sockets.length, 1);
  // 生存確認の応答で、表示する状態を変えない
  assert.equal(t.statuses.length, statuses);
});

test('生存確認に10秒応答が無ければ、切れたとみなして接続し直す', () => {
  const t = setup();
  t.join();
  t.last().silent = true;
  t.clock.advance(39999);
  assert.equal(t.client.status.phase, 'connected');
  t.clock.advance(1);
  assert.equal(t.client.status.phase, 'reconnecting');
  assert.equal(t.last().closed, true);
  t.clock.advance(1000);
  t.authenticate();
  assert.deepEqual(t.last().sent, [{ type: 'joinRoom', roomId: ROOM }]);
});

test('生存確認のほかのメッセージが届けば、切れたとみなさない', () => {
  const t = setup();
  t.join();
  t.last().silent = true;
  t.clock.advance(30000);
  t.last().deliver({ type: 'reactions', counts: { heart: 1 } });
  t.clock.advance(20000);
  assert.equal(t.client.status.phase, 'connected');
});

test('生存確認の応答を、部屋の作成の応答と取り違えない', () => {
  const t = setup();
  t.connect();
  t.last().drop();
  t.clock.advance(1000);
  t.authenticate();
  t.last().silent = true;
  t.clock.advance(30000);
  // 生存確認の応答が届く前に、利用者が公開 URL を作る
  t.client.createRoom();
  t.last().deliver({ type: 'error', code: 'room_not_found' });
  assert.equal(t.client.pending, 'create');
  assert.equal(t.client.status.canCreateRoom, false);
  t.room();
  assert.equal(t.client.status.viewerUrl, VIEWER_URL);
});

test('部屋の作成や復帰の応答が10秒無ければ接続し直し、待つ間は生存確認を送らない', () => {
  for (const prepare of [t => t.connect(), t => { t.join(); t.client.disconnect(); t.connect(); }]) {
    const t = setup();
    prepare(t);
    t.authenticate();
    const socket = t.last();
    t.clock.advance(9999);
    assert.equal(socket.closed, false);
    t.clock.advance(1);
    assert.equal(socket.closed, true);
    assert.equal(t.client.status.phase, 'reconnecting');
    assert.equal(socket.probes, undefined);
  }
});

test('応答の期限が復帰の通知より先に来ても、復帰の処理に任せる', () => {
  const prepared = {
    生存確認: t => { t.join(); t.last().silent = true; t.clock.advance(30000); },
    部屋の作成: t => { t.connect(); t.authenticate(); },
    接続の試行: t => t.connect(),
    再試行の待機: t => { t.connect(); t.last().drop(); },
  };
  for (const [name, prepare] of Object.entries(prepared)) {
    const t = setup();
    prepare(t);
    const count = t.sockets.length;
    const socket = t.last();
    const { phase } = t.client.status;
    t.client.suspend('sleeping');
    t.clock.sleep(MINUTES);
    t.clock.advance(0);
    assert.equal(t.sockets.length, count, name);
    assert.equal(t.client.status.phase, phase, name);
    t.client.resume('sleeping');
    assert.equal(t.sockets.length, count + 1, name);
    assert.ok(socket.closed, name);
  }
});

test('応答待ちの間にスリープを挟んだ接続が残る場合は、待ち直す', () => {
  const t = setup();
  t.join();
  t.last().silent = true;
  t.clock.advance(30000);
  // 復帰した時点でオフラインのため、接続し直さない
  t.client.suspend('sleeping');
  t.client.suspend('offline');
  t.clock.sleep(60 * MINUTES);
  t.client.resume('sleeping');
  t.clock.advance(0);
  assert.equal(t.client.status.phase, 'connected');
  assert.equal(t.last().probes, 2);
  t.clock.advance(10000);
  assert.equal(t.client.status.phase, 'reconnecting');
});

test('スリープとオフラインは、両方が解消した時に一度だけ接続し直す', () => {
  for (const order of [['sleeping', 'offline'], ['offline', 'sleeping']]) {
    const t = setup();
    t.join();
    t.client.suspend('offline');
    t.client.suspend('sleeping');
    t.client.resume(order[0]);
    assert.equal(t.sockets.length, 1, order[0]);
    t.client.resume(order[1]);
    assert.equal(t.sockets.length, 2, order[1]);
    t.client.resume(order[0]);
    t.client.resume(order[1]);
    assert.equal(t.sockets.length, 2);
  }
});

test('上限を過ぎるスリープは、期限と通知の順序にかかわらず再接続をやめる', () => {
  const orders = {
    '期限 → オフライン検知 → 復帰': ['timers', 'offline', 'wake'],
    'オフライン検知 → 期限 → 復帰': ['offline', 'timers', 'wake'],
    'オフライン検知 → 復帰 → 期限': ['offline', 'wake', 'timers'],
    '期限 → 復帰': ['timers', 'wake'],
    '復帰 → 期限': ['wake', 'timers'],
  };
  for (const [name, order] of Object.entries(orders)) {
    for (const stage of ['waiting', 'attempting']) {
      const t = setup();
      t.join();
      t.last().drop();
      if (stage === 'attempting') t.clock.advance(1000);
      t.client.suspend('sleeping');
      t.clock.sleep(30 * MINUTES);
      const count = t.sockets.length;
      const events = { timers: () => t.clock.advance(0), offline: () => t.client.suspend('offline'), wake: () => t.client.resume('sleeping') };
      for (const event of order) events[event]();
      t.clock.advance(0);
      assert.equal(t.client.status.phase, 'error', `${name} ${stage}`);
      assert.equal(t.sockets.length, count, `${name} ${stage}`);
    }
  }
});

test('上限の手前で復帰してオフラインなら、再接続中のまま上限でやめる', () => {
  const t = setup();
  t.join();
  t.last().drop();
  t.client.suspend('sleeping');
  t.clock.sleep(29 * MINUTES);
  t.clock.advance(0);
  t.client.suspend('offline');
  t.client.resume('sleeping');
  assert.equal(t.client.status.phase, 'reconnecting');
  t.clock.advance(MINUTES);
  assert.equal(t.client.status.phase, 'error');
});

test('中断の後に利用者が始めた接続は、復帰の通知で捨てない', () => {
  const t = setup();
  t.join();
  t.client.suspend('sleeping');
  t.client.suspend('offline');
  t.client.resume('sleeping');
  t.client.disconnect();
  t.connect();
  const manual = t.last();
  const count = t.sockets.length;
  t.client.resume('offline');
  assert.equal(t.sockets.length, count);
  assert.equal(manual.closed, false);
  // 利用者の接続のままなので、認証できれば部屋へ戻る
  t.authenticate();
  assert.deepEqual(manual.sent, [{ type: 'joinRoom', roomId: ROOM }]);
});

test('中断の前に利用者が始めた接続は、認証の前でも後でも、復帰で接続し直す', () => {
  for (const reasons of [['offline'], ['sleeping'], ['sleeping', 'offline']]) {
    for (const stage of ['connecting', 'authenticated']) {
      const t = setup();
      t.connect();
      if (stage === 'authenticated') t.authenticate();
      const manual = t.last();
      for (const reason of reasons) t.client.suspend(reason);
      for (const reason of reasons) t.client.resume(reason);
      assert.equal(manual.terminated, true, `${reasons} ${stage}`);
      assert.equal(t.sockets.length, 2, `${reasons} ${stage}`);
    }
  }
});

test('中断の後に利用者が始めた最初の接続は残し、その後の自動の再試行は復帰で待たずに接続し直す', () => {
  // 復帰の時点で、最初の接続か、その後の自動の再試行のどの段階か
  const stages = {
    最初の接続の処理中: { prepare: () => {}, kept: true },
    最初の接続で認証済み: { prepare: t => t.authenticate(), kept: true },
    再試行の待機中: { prepare: t => t.last().drop(), kept: false },
    再試行の試行中: { prepare: t => { t.last().drop(); t.clock.advance(1000); }, kept: false },
    再試行で認証済み: { prepare: t => { t.last().drop(); t.clock.advance(1000); t.authenticate(); }, kept: false },
  };
  // オフラインのまま始める場合と、両方の中断から先に起きて、オフラインのまま始める場合
  for (const woke of [false, true]) {
    for (const [name, { prepare, kept }] of Object.entries(stages)) {
      const t = setup();
      if (woke) t.client.suspend('sleeping');
      t.client.suspend('offline');
      if (woke) t.client.resume('sleeping');
      t.connect();
      prepare(t);
      const socket = t.last();
      const count = t.sockets.length;
      t.client.resume('offline');
      assert.equal(t.sockets.length, kept ? count : count + 1, `${name} ${woke}`);
      if (kept) assert.equal(socket.closed, false, `${name} ${woke}`);
      else assert.equal(socket.terminated, true, `${name} ${woke}`);
    }
  }
});

test('利用者が始めた接続も、その後に中断を挟めば、両方が解消した時に接続し直す', () => {
  const t = setup();
  t.client.suspend('offline');
  t.connect();
  const manual = t.last();
  t.client.suspend('sleeping');
  t.client.resume('offline');
  assert.equal(t.sockets.length, 1);
  t.client.resume('sleeping');
  assert.equal(manual.terminated, true);
  assert.equal(t.sockets.length, 2);
});

test('期限を過ぎて届いた認証は、タイマーより先に処理しても受け付けない', () => {
  const attempt = setup();
  const result = attempt.connect();
  attempt.clock.sleep(10000);
  attempt.authenticate();
  assert.equal(attempt.client.status.phase, 'reconnecting');
  assert.equal(attempt.last().terminated, true);
  attempt.client.disconnect();

  const limit = setup();
  limit.connect();
  limit.last().drop();
  // 上限の直前に試行を始め、試行の期限内に上限を過ぎる
  limit.clock.sleep(30 * MINUTES - 5000);
  limit.clock.advance(0);
  assert.equal(limit.sockets.length, 2);
  limit.clock.sleep(6000);
  limit.authenticate();
  assert.equal(limit.client.status.phase, 'error');
  return result.then(authenticated => assert.equal(authenticated, false));
});

test('切れた接続はすぐに閉じ、利用者の切断は通知してから閉じる', () => {
  const t = setup();
  t.join();
  const lost = t.last();
  lost.drop();
  assert.equal(lost.terminated, true);
  t.clock.advance(1000);
  const open = t.last();
  t.client.disconnect();
  assert.equal(open.closed, true);
  assert.equal(open.terminated, undefined);
  // 切断の応答を待つ接続は、次の接続を始める前に閉じる
  t.connect();
  assert.equal(open.terminated, true);
});

test('受信サイズの上限・圧縮なし・転送なし・切断の期限を通信層に指定する', () => {
  const t = setup();
  t.connect();
  const { maxPayload, perMessageDeflate, followRedirects, closeTimeout } = t.last().options;
  assert.deepEqual({ maxPayload, perMessageDeflate, followRedirects, closeTimeout }, { maxPayload: 4096, perMessageDeflate: false, followRedirects: false, closeTimeout: 3000 });
});

test('connect は、認証できたら true、拒否・切断・次の接続では false を返す', async () => {
  const t = setup();
  const retried = t.connect();
  t.last().drop();
  t.clock.advance(1000);
  t.authenticate();
  assert.equal(await retried, true);

  const rejected = t.connect();
  t.last().drop(4401);
  assert.equal(await rejected, false);

  const disconnected = t.connect();
  t.client.disconnect();
  assert.equal(await disconnected, false);

  const replaced = t.connect();
  const next = t.connect();
  assert.equal(await replaced, false);
  t.authenticate();
  assert.equal(await next, true);
});

test('応答待ちより短い間隔で確かめても、期限を掛け直さずに通信断を検知する', () => {
  const t = setup({ probeIntervalMs: 150, replyTimeoutMs: 300 });
  t.join();
  t.last().silent = true;
  t.clock.advance(450);
  assert.equal(t.client.status.phase, 'reconnecting');
});
