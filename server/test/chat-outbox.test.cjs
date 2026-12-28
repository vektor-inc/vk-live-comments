// 1接続あたりの送信待ち
const assert = require('node:assert/strict');
const test = require('node:test');
const { createChatHub } = require('../src/chat/chat-hub.cjs');
const { MAX_FRAME_BYTES, createOutbox, historyFrames } = require('../src/chat/chat-outbox.cjs');
const { createHistoryGate } = require('../src/chat/history-gate.cjs');
const { send } = require('../src/send.cjs');
const { createFakeClock } = require('./helpers.cjs');

const VIDEO = 'abcdefghijk';
const OTHER = 'zyxwvutsrqp';
const items = (from, count) => Array.from({ length: count }, (_, i) => ({ id: `m${from + i}`, by: 'k', at: from + i, text: 'x'.repeat(200) }));

function setup({ isBroadcaster = false } = {}) {
  const clock = createFakeClock();
  const sent = [];
  const socket = {
    isBroadcaster, readyState: 1, bufferedAmount: 0,
    send(data) { sent.push(JSON.parse(data)); },
    terminate() { this.readyState = 2; },
  };
  const box = createOutbox(socket, clock);
  const offer = () => box.offerHistory((held) => historyFrames(VIDEO, held));
  // 直近の一覧を送り終えて、追加分も送りきる
  const drain = () => {
    for (let i = 0; i < 400; i += 1) {
      if (offer() > 0) box.sendHistory();
      else clock.advance(250);
    }
  };
  const ids = () => sent.flatMap((frame) => frame.items?.map((item) => item.id) ?? []);
  return { clock, sent, socket, box, offer, drain, ids };
}

test('直近の一覧の残りと追加分は合わせて300件までにし、古いものから外す', () => {
  for (const started of [false, true]) {
    const t = setup();
    t.box.hold(items(0, 50));
    // 一部を送った後は、残りだけを数える
    if (started) {
      assert.ok(t.offer() > 0);
      t.box.sendHistory();
    }
    const first = t.ids().length;
    assert.equal(first > 0, started);
    t.box.push({ videoId: VIDEO, items: items(50, 290) });
    t.drain();
    const all = items(0, 340).map((item) => item.id);
    assert.deepEqual(t.ids(), [...all.slice(0, first), ...all.slice(first).slice(-300)], String(started));
  }
});

test('分けて送る途中の残りからも、削除と動画の切り替えで取り除く', () => {
  const t = setup();
  t.box.hold(items(0, 50));
  assert.ok(t.offer() > 0);
  t.box.sendHistory();
  const first = t.ids().length;
  t.box.push({ videoId: VIDEO, items: items(50, 300) });
  t.box.push({ videoId: VIDEO, ids: ['m100', 'm340'], authors: [] });
  t.drain();
  // 送った順に反映して、最後に残る一覧
  const shown = t.sent.reduce((list, frame) => (frame.type === 'chatRemove'
    ? list.filter((id) => !frame.ids.includes(id))
    : [...list, ...frame.items.map((item) => item.id)]), []);
  assert.equal(shown.includes('m100') || shown.includes('m340'), false);
  assert.equal(shown.length, first + 298);

  const switched = setup();
  switched.box.hold(items(0, 50));
  switched.offer();
  switched.box.push({ videoId: OTHER, reset: true });
  assert.equal(switched.offer(), null);
});

test('直近の一覧の残りが無くなっても、待っている分があれば、同じ順番待ちで送り終えてから通常の送信にする', () => {
  const t = setup();
  t.box.hold(items(0, 50));
  assert.ok(t.offer() > 0);
  assert.equal(t.box.sendHistory(), true);
  const first = t.ids().length;
  t.box.push({ videoId: VIDEO, items: items(100, 200) });
  t.box.push({ videoId: VIDEO, ids: items(first, 50 - first).map((item) => item.id), authors: [] });
  // 削除の通知を先に送り、追加分は順番待ちの呼び出しでだけ送る
  t.clock.advance(1000);
  assert.equal(t.ids().length, first);
  assert.ok(t.offer() > 0);
  t.drain();
  assert.deepEqual(t.ids().slice(first), items(100, 200).map((item) => item.id));
  assert.equal(t.offer(), null);
  t.box.push({ videoId: VIDEO, items: items(400, 1) });
  t.clock.advance(1000);
  assert.equal(t.ids().at(-1), 'm400');
});

test('全部を消す指示より前の未送信の追加分は送らない', () => {
  const t = setup({ isBroadcaster: true });
  t.box.push({ videoId: VIDEO, items: items(0, 200) });
  const first = t.ids().length;
  assert.ok(first > 0 && first < 200);
  t.box.push({ videoId: VIDEO, all: true });
  t.box.push({ videoId: VIDEO, items: items(300, 1) });
  t.drain();
  assert.equal(t.sent.some((frame) => frame.type === 'chatRemove' && frame.all), true);
  assert.deepEqual(t.ids().slice(first), ['m300']);
});

test('順番待ちの途中で一覧の残りが無くなる接続も、止まらずに送り終える', () => {
  const t = setup();
  const gate = createHistoryGate({ clock: t.clock, totalBytes: 8 * 1024, roomBytes: 8 * 1024 });
  t.box.hold(items(0, 200));
  gate.request('room', t.socket, { offer: t.offer, send: () => t.box.sendHistory() });
  const first = t.ids().length;
  assert.ok(first > 0 && first < 200);
  t.box.push({ videoId: VIDEO, items: items(200, 100) });
  t.box.push({ videoId: VIDEO, ids: items(first, 200 - first).map((item) => item.id), authors: [] });
  t.clock.advance(60000);
  assert.deepEqual(t.ids().slice(first), items(200, 100).map((item) => item.id));
  assert.equal(t.offer(), null);
  assert.equal(t.clock.pending(), 0);
});

test('送信を始められない場合は、直近の一覧の送信の結果を null にする', () => {
  const t = setup();
  t.box.hold(items(0, 3));
  assert.ok(t.offer() > 0);
  t.socket.bufferedAmount = 64 * 1024;
  assert.equal(t.box.sendHistory(), null);
});

test('ルームを終える時は、視聴者に残る前の動画の一覧を捨ててもらい、追加分は送らない', () => {
  const t = setup();
  // 1回の期間に送る量を使い切り、一覧を捨てる指示が送信待ちになる状況
  t.box.push({ videoId: VIDEO, items: items(0, 100) });
  t.box.push({ videoId: OTHER, reset: true });
  t.box.push({ videoId: OTHER, ids: ['gone'], authors: [] });
  t.box.push({ videoId: OTHER, items: items(200, 1) });
  const before = t.sent.length;
  t.box.close();
  assert.deepEqual(t.sent.slice(before), [
    { type: 'chat', videoId: OTHER, reset: true, items: [] },
    { type: 'chatRemove', videoId: OTHER, ids: ['gone'], authors: [] },
  ]);
});

test('ルームを終える時の視聴者への通知を送りきれない場合は接続を打ち切り、後の roomClosed も送らない', () => {
  const t = setup();
  t.box.push({ videoId: VIDEO, items: items(0, 100) });
  t.box.push({ videoId: VIDEO, ids: ['m1'], authors: [] });
  t.socket.bufferedAmount = 64 * 1024;
  t.box.close();
  assert.equal(t.socket.readyState, 2);
  assert.equal(send(t.socket, { type: 'roomClosed', reason: 'ended' }), false);
});

const manyIds = (count) => Array.from({ length: count }, (_, i) => `gone-${i}-${'x'.repeat(40)}`);
const removalsOf = (frames) => frames.filter((frame) => frame.type === 'chatRemove');
const idsOf = (frames) => removalsOf(frames).flatMap((frame) => frame.ids);
// 分けた通知は、最後の1通だけに続きの印が無い
const assertSplit = (frames) => {
  const removals = removalsOf(frames);
  assert.ok(removals.length > 1);
  assert.deepEqual(removals.map((frame) => frame.more === true), removals.map((_, i) => i < removals.length - 1));
  assert.equal(removals.some((frame) => frame.all), false);
  for (const frame of removals) assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= MAX_FRAME_BYTES);
};

// 送った分が送信待ちに積まれ、時間が過ぎると受け取られる接続
function congested(t, drainMs = 250) {
  const state = { peak: 0 };
  const { send: record } = t.socket;
  t.socket.send = (data) => {
    record(data);
    t.socket.bufferedAmount += Buffer.byteLength(data);
    state.peak = Math.max(state.peak, t.socket.bufferedAmount);
  };
  state.advance = (times) => {
    for (let i = 0; i < times; i += 1) {
      t.socket.bufferedAmount = 0;
      t.clock.advance(drainMs);
    }
  };
  return state;
}

test('配信者には、1通に収まらない削除と追放を続きの印を付けて分け、追加分はその後に送る', () => {
  for (const isBroadcaster of [true, false]) {
    const t = setup({ isBroadcaster });
    const authors = Array.from({ length: 50 }, (_, i) => ({ by: `author-${i}`, before: i }));
    t.box.push({ videoId: VIDEO, ids: manyIds(300), authors, items: items(0, 3), recent: items(0, 3) });
    t.drain();
    assert.deepEqual(idsOf(t.sent), manyIds(300), String(isBroadcaster));
    assert.deepEqual(removalsOf(t.sent).flatMap((frame) => frame.authors), authors);
    assert.deepEqual(t.ids(), ['m0', 'm1', 'm2']);
    assert.ok(t.sent.findIndex((frame) => frame.items?.length) > t.sent.findLastIndex((frame) => frame.type === 'chatRemove'));
    if (isBroadcaster) assertSplit(t.sent);
    else assert.equal(removalsOf(t.sent).some((frame) => 'more' in frame), false);
  }
});

test('配信者へは、送信待ちの上限を超える量でも接続を打ち切らず、空きを待って続きを送る', () => {
  const t = setup({ isBroadcaster: true });
  const socket = congested(t);
  // 記録の上限の件数。合わせると送信待ちの上限（64KiB）を超える
  const ids = manyIds(2000);
  t.box.push({ videoId: VIDEO, ids, authors: [], items: items(0, 3) });
  // 受け取りが進まない間は、続きを送らずに待つ
  t.clock.advance(5000);
  const first = idsOf(t.sent).length;
  assert.ok(first > 0 && first < ids.length);
  socket.advance(40);
  assert.equal(t.socket.readyState, 1);
  assert.ok(socket.peak <= 64 * 1024, String(socket.peak));
  assert.deepEqual(idsOf(t.sent), ids);
  assertSplit(t.sent);
  assert.deepEqual(t.ids(), ['m0', 'm1', 'm2']);
});

test('ルームを終える時も、配信者へは空きを待ちながらすべて送り、送り終えてから完了を知らせる', () => {
  const t = setup({ isBroadcaster: true });
  const socket = congested(t);
  const ids = manyIds(2000);
  t.box.push({ videoId: VIDEO, ids, authors: [], items: items(0, 3) });
  let done = 0;
  t.box.close(() => { done += 1; });
  assert.equal(done, 0);
  socket.advance(40);
  assert.equal(done, 1);
  assert.equal(t.socket.readyState, 1);
  assert.ok(socket.peak <= 64 * 1024, String(socket.peak));
  assert.deepEqual(idsOf(t.sent), ids);
  assertSplit(t.sent);
  // 追加分は送らない
  assert.deepEqual(t.ids(), []);
  assert.equal(t.clock.pending(), 0);
});

test('送信待ちが空いていれば、ルームを終える時の配信者への分は、その場で送り終える', () => {
  const t = setup({ isBroadcaster: true });
  t.box.push({ videoId: VIDEO, items: items(0, 100) });
  t.box.push({ videoId: VIDEO, ids: manyIds(500), authors: [] });
  let done = 0;
  t.box.close(() => { done += 1; });
  assert.equal(done, 1);
  assert.deepEqual(idsOf(t.sent), manyIds(500));
  assertSplit(t.sent);
});

test('ルームを終える時の続きを待てなくなった場合は、動画の全部を消す1通で終える', () => {
  const t = setup({ isBroadcaster: true });
  congested(t);
  t.box.push({ videoId: VIDEO, ids: manyIds(2000), authors: [] });
  let done = 0;
  t.box.close(() => { done += 1; });
  t.box.finish();
  t.box.finish();
  assert.equal(done, 1);
  assert.deepEqual(removalsOf(t.sent).at(-1), { type: 'chatRemove', videoId: VIDEO, ids: [], authors: [], all: true });
  t.clock.advance(5000);
  assert.equal(done, 1);
});

const ALL = { type: 'chatRemove', videoId: VIDEO, ids: [], authors: [], all: true };

test('配信者の削除の記録を持ちきれない場合は、全部を消す1通にして、直近の一覧を送り直す', () => {
  const t = setup({ isBroadcaster: true });
  t.box.push({ videoId: VIDEO, ids: manyIds(2001), authors: [], recent: items(0, 3) });
  t.drain();
  assert.deepEqual(removalsOf(t.sent), [ALL]);
  assert.deepEqual(t.ids(), ['m0', 'm1', 'm2']);
});

test('直近の一覧を送り直す途中でルームを終える場合は、削除されたコメントの本文を送らない', () => {
  const t = setup({ isBroadcaster: true });
  // 全部を消す指示を送り終え、直近の一覧の残りが送信待ちになる状況
  t.box.push({ videoId: VIDEO, items: items(0, 100) });
  t.box.push({ videoId: VIDEO, ids: manyIds(2001), authors: [], recent: items(100, 100) });
  t.clock.advance(250);
  assert.ok(t.ids().includes('m100') && !t.ids().includes('m199'));
  t.box.push({ videoId: VIDEO, ids: ['m199'], authors: [] });
  t.box.close(() => {});
  assert.equal(t.ids().includes('m199'), false);
});

test('動画の切り替えを送る前でも、削除と追放より先に直近の一覧を送らない', () => {
  const t = setup({ isBroadcaster: true });
  t.box.push({ videoId: OTHER, items: items(0, 100) });
  const before = t.sent.length;
  t.box.push({ videoId: VIDEO, reset: true });
  t.box.push({ videoId: VIDEO, ids: manyIds(100), authors: [], items: items(200, 2), recent: items(200, 2) });
  t.drain();
  const sent = t.sent.slice(before);
  assert.deepEqual(idsOf(sent), manyIds(100));
  assert.deepEqual(sent.flatMap((frame) => frame.items?.map((item) => item.id) ?? []), ['m200', 'm201']);
  assert.ok(sent.findIndex((frame) => frame.items?.length) > sent.findLastIndex((frame) => frame.type === 'chatRemove'));
});

// 削除の記録が上限まである配信のルームを終える。配信者は、受け取りが遅い
async function endingRoom() {
  const clock = createFakeClock();
  const deleted = (i) => ({ id: `e${i}`, snippet: { type: 'messageDeletedEvent', publishedAt: new Date(clock.now()).toISOString(), messageDeletedDetails: { deletedMessageId: `gone-${i}-${'x'.repeat(40)}` } } });
  let page = 0;
  const hub = createChatHub({
    apiKey: 'dummy-youtube-api-key-for-test-0001',
    clock,
    logger: { info() {}, error() {} },
    onEnded() {},
    historyBytesPerWindow: 1e9,
    historyRoomBytesPerWindow: 1e9,
    async fetchImpl(url) {
      if (url.pathname.endsWith('/videos')) return new Response(JSON.stringify({ items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] }));
      const found = page < 4 ? Array.from({ length: 500 }, (_, i) => deleted(page * 500 + i)) : [];
      page += 1;
      return new Response(JSON.stringify({ nextPageToken: 't', items: found }));
    },
  });
  const t = { clock, sent: [] };
  t.socket = { isBroadcaster: true, wantsChat: true, readyState: 1, bufferedAmount: 0, send(data) { t.sent.push(JSON.parse(data)); }, terminate() { this.readyState = 3; } };
  const room = { videoId: VIDEO, viewers: new Set(), broadcaster: t.socket };
  hub.join(t.socket, room);
  hub.sync(room);
  for (let i = 0; i < 6; i += 1) {
    clock.advance(10000);
    for (let j = 0; j < 20; j += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  t.sent.length = 0;
  // 戻った配信者へ、記録を送り直す途中で終える
  congested(t);
  hub.join(t.socket, room);
  const done = [];
  hub.sync(room, true, () => done.push(removalsOf(t.sent).length));
  return { ...t, hub, done };
}

test('ルームの終了の知らせは、配信者へ残りを送り終えてから送る', async () => {
  const t = await endingRoom();
  assert.deepEqual(t.done, []);
  for (let i = 0; i < 40; i += 1) {
    t.socket.bufferedAmount = 0;
    t.clock.advance(250);
  }
  assert.equal(t.done.length, 1);
  assert.equal(idsOf(t.sent).length, 2000);
  assert.equal(t.done[0], removalsOf(t.sent).length);
  t.hub.stop();
});

test('残りを送り終える前に、次のルームに入るかサーバーを止める場合は、全部を消す1通の後で終了を知らせる', async () => {
  for (const finish of [(t) => t.hub.finishClosing(t.socket), (t) => t.hub.stop()]) {
    const t = await endingRoom();
    finish(t);
    assert.equal(t.done.length, 1);
    assert.equal(removalsOf(t.sent).at(-1).all, true);
    t.hub.stop();
  }
});

test('動画を切り替えると、配信者にも、前の動画の削除と追放は送らない', () => {
  const t = setup({ isBroadcaster: true });
  // 1回の期間に送る量を使い切り、削除が送信待ちになる状況
  t.box.push({ videoId: VIDEO, items: items(0, 100) });
  t.box.push({ videoId: VIDEO, ids: ['gone'], authors: [] });
  t.box.push({ videoId: OTHER, reset: true });
  t.clock.advance(1000);
  assert.equal(t.sent.some((frame) => frame.type === 'chatRemove'), false);
});
