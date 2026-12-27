// 直近の一覧（履歴）を送り始める量の制限
const assert = require('node:assert/strict');
const test = require('node:test');
const { createHistoryGate } = require('../src/chat/history-gate.cjs');
const { createFakeClock } = require('./helpers.cjs');

// 接続ごとの、送る量が決まった列
function setup(totalBytes, roomBytes) {
  const clock = createFakeClock();
  const gate = createHistoryGate({ clock, totalBytes, roomBytes });
  const sent = [];
  const request = (room, name, sizes = [100]) => {
    const queue = [...sizes];
    gate.request(room, name, {
      offer: () => queue[0] ?? null,
      send() {
        queue.shift();
        sent.push(name);
        return queue.length > 0;
      },
    });
    return queue;
  };
  return { clock, gate, sent, request, take: () => sent.splice(0) };
}

test('1期間に送る量を全体とルームごとに限り、ルームを順に回して、全部に送る', () => {
  const t = setup(300, 200);
  for (const name of ['a1', 'a2', 'a3', 'a4', 'a5']) t.request('a', name);
  assert.deepEqual(t.take(), ['a1', 'a2']);
  // 別のルームは、混んでいるルームの後ろに並ばない
  t.request('b', 'b1');
  assert.deepEqual(t.take(), ['b1']);
  t.request('b', 'b2');
  assert.deepEqual(t.take(), []);
  t.clock.advance(250);
  assert.deepEqual(t.take(), ['a3', 'b2', 'a4']);
  t.clock.advance(250);
  assert.deepEqual(t.take(), ['a5']);
  t.clock.advance(500);
  assert.equal(t.clock.pending(), 0);
});

test('長い履歴は分けて、期間の残りに収まる分ずつ送る。送れない接続は飛ばす', () => {
  const t = setup(100, 100);
  t.request('a', 'long', [60, 60, 60]);
  t.request('a', 'next', [40]);
  assert.deepEqual(t.take(), ['long']);
  t.clock.advance(250);
  assert.deepEqual(t.take(), ['long']);
  t.clock.advance(250);
  assert.deepEqual(t.take(), ['long', 'next']);
  // 今は送れない接続（0）は後ろを止めず、切れた接続（null）は量を使わずに外す
  t.clock.advance(250);
  t.request('a', 'busy', [0]);
  t.request('a', 'closed', [null]);
  t.request('a', 'ready', [100]);
  assert.deepEqual(t.take(), ['ready']);
});

test('取り消した接続と停止後は送らない', () => {
  const t = setup(100, 100);
  t.request('a', 'first');
  t.request('c', 'cancelled');
  assert.deepEqual(t.take(), ['first']);
  t.gate.cancel('c', 'cancelled');
  t.clock.advance(250);
  assert.deepEqual(t.take(), []);
  t.request('a', 'now');
  t.request('a', 'stopped');
  t.gate.stop();
  t.clock.advance(1000);
  assert.deepEqual(t.take(), ['now']);
  assert.equal(t.clock.pending(), 0);
});

test('送信を始められなかった分は量に数えず、接続を外して同じ期間のうちに次へ進む', () => {
  const t = setup(100, 100);
  let offered = 0;
  t.gate.request('a', 'cut', { offer: () => { offered += 1; return 100; }, send: () => null });
  t.request('a', 'next');
  assert.deepEqual(t.take(), ['next']);
  t.clock.advance(1000);
  assert.equal(offered, 1);
  assert.equal(t.clock.pending(), 0);
});
