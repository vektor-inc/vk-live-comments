// 直近の一覧（履歴）を送り始める量の制限
const assert = require('node:assert/strict');
const test = require('node:test');
const { createHistoryGate } = require('../src/chat/history-gate.cjs');
const { createFakeClock } = require('./helpers.cjs');

function setup(totalBytes, roomBytes) {
  const clock = createFakeClock();
  const gate = createHistoryGate({ clock, totalBytes, roomBytes });
  const started = [];
  const request = (room, name, bytes = 100) => gate.request(room, name, () => ({ bytes, start: () => started.push(name) }));
  return { clock, gate, started, request, take: () => started.splice(0) };
}

test('1期間に送り始める量を全体とルームごとに限り、ルームを順に回して、全部に送る', () => {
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

test('上限より大きい1件は期間の最初に送り、取り消した接続と停止後は送らない', () => {
  const t = setup(100, 100);
  t.request('a', 'large', 1000);
  t.request('b', 'next', 1000);
  t.request('c', 'cancelled');
  assert.deepEqual(t.take(), ['large']);
  t.gate.cancel('c', 'cancelled');
  t.clock.advance(250);
  assert.deepEqual(t.take(), ['next']);
  t.request('a', 'stopped');
  t.gate.stop();
  t.clock.advance(1000);
  assert.deepEqual(t.take(), []);
  assert.equal(t.clock.pending(), 0);
});
