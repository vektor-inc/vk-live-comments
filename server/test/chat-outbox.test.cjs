// 1接続あたりの送信待ち
const assert = require('node:assert/strict');
const test = require('node:test');
const { createOutbox, historyFrames } = require('../src/chat/chat-outbox.cjs');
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

test('ルームを終える時の通知を送りきれない場合は接続を打ち切り、後の roomClosed も送らない', () => {
  const t = setup({ isBroadcaster: true });
  t.box.push({ videoId: VIDEO, items: items(0, 100) });
  t.box.push({ videoId: VIDEO, ids: ['m1'], authors: [] });
  t.socket.bufferedAmount = 64 * 1024;
  t.box.close();
  assert.equal(t.socket.readyState, 2);
  assert.equal(send(t.socket, { type: 'roomClosed', reason: 'ended' }), false);
});

const manyIds = (count) => Array.from({ length: count }, (_, i) => `gone-${i}-${'x'.repeat(40)}`);
const ALL = { type: 'chatRemove', videoId: VIDEO, ids: [], authors: [], all: true };

test('配信者には、削除と追放が1通に収まらない場合は全部を消す1通にして、直近の一覧を送り直す', () => {
  for (const isBroadcaster of [true, false]) {
    const t = setup({ isBroadcaster });
    t.box.push({ videoId: VIDEO, ids: manyIds(100), authors: [], items: [], recent: items(0, 3) });
    t.drain();
    const removals = t.sent.filter((frame) => frame.type === 'chatRemove');
    if (isBroadcaster) {
      assert.deepEqual(removals, [ALL]);
      assert.deepEqual(t.ids(), ['m0', 'm1', 'm2']);
      assert.ok(t.sent.findIndex((frame) => frame.all) < t.sent.findIndex((frame) => frame.items?.length));
    } else {
      assert.ok(removals.length > 1);
      assert.equal(removals.some((frame) => frame.all), false);
    }
  }
});

test('送信待ちの削除が合わせて1通に収まらなくなった場合も、全部を消す1通にする', () => {
  const t = setup({ isBroadcaster: true });
  // 1回の期間に送る量を使い切り、削除が送信待ちになる状況
  t.box.push({ videoId: VIDEO, items: items(0, 100) });
  for (const ids of [manyIds(50), manyIds(100).slice(50)]) t.box.push({ videoId: VIDEO, ids, authors: [], recent: items(100, 2) });
  t.drain();
  assert.deepEqual(t.sent.filter((frame) => frame.type === 'chatRemove'), [ALL]);
  assert.deepEqual(t.ids().slice(-2), ['m100', 'm101']);
});

test('動画の切り替えを送る前でも、削除と追放より先に直近の一覧を送らない', () => {
  const t = setup({ isBroadcaster: true });
  t.box.push({ videoId: OTHER, items: items(0, 100) });
  const before = t.sent.length;
  t.box.push({ videoId: VIDEO, reset: true });
  t.box.push({ videoId: VIDEO, ids: manyIds(100), authors: [], items: items(200, 2), recent: items(200, 2) });
  t.drain();
  const sent = t.sent.slice(before);
  assert.deepEqual(sent.filter((frame) => frame.all || frame.items?.length).map((frame) => frame.all ?? frame.items.map((item) => item.id)), [true, ['m200', 'm201']]);
});

test('ルームを終える時も、1通に収まらない削除は全部を消す1通にして、直近の一覧を続けて送る', () => {
  const t = setup({ isBroadcaster: true });
  t.box.push({ videoId: VIDEO, items: items(0, 100) });
  const before = t.sent.length;
  t.box.push({ videoId: VIDEO, ids: manyIds(100), authors: [], recent: items(100, 2) });
  t.box.close();
  const sent = t.sent.slice(before);
  assert.deepEqual(sent[0], ALL);
  assert.deepEqual(sent.slice(1).flatMap((frame) => frame.items.map((item) => item.id)), ['m100', 'm101']);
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
