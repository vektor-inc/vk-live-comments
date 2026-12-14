const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CommentPlayback } = require('../src/comment-playback.cjs');

function setup() {
  let time = 0;
  let id = 0;
  const timers = new Map();
  const displayed = [];
  const playback = new CommentPlayback({ now: () => time,
    schedule: (fn, delay) => { timers.set(++id, { fn, at: time + delay }); return id; },
    cancel: key => timers.delete(key),
    onChange: () => { if (playback.selected) displayed.push(playback.selected.id); },
  });
  const advance = amount => {
    const end = time + amount;
    while (true) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      time = next[1].at;
      timers.delete(next[0]);
      next[1].fn();
    }
    time = end;
  };
  return { playback, advance, displayed };
}

test('確認時間の10秒を守り、1件ずつ10秒表示して消す', () => {
  const { playback, advance } = setup();
  playback.add({ id: 'a' });
  playback.add({ id: 'b' });
  advance(9999);
  assert.equal(playback.selected, null);
  advance(1);
  assert.equal(playback.selected.id, 'a');
  advance(9999);
  assert.equal(playback.selected.id, 'a');
  advance(1);
  assert.equal(playback.selected.id, 'b');
  advance(10000);
  assert.equal(playback.selected, null);
});

test('表示直前にオフにしたコメントは、後続が届いても一度も表示しない', () => {
  const { playback, advance, displayed } = setup();
  playback.add({ id: 'bad' });
  advance(9999);
  playback.setBlocked('bad', true);
  playback.add({ id: 'good' });
  advance(10001);
  assert.equal(playback.selected.id, 'good');
  assert.equal(displayed.includes('bad'), false);
});

test('表示中にオフにすると即消去し、再びオンにしても表示済みは繰り返さない', () => {
  const { playback, advance } = setup();
  playback.add({ id: 'a' });
  advance(10000);
  playback.setBlocked('a', true);
  assert.equal(playback.selected, null);
  playback.setBlocked('a', false);
  advance(20000);
  assert.equal(playback.selected, null);
});

test('停止・再開時に過去の待機分を流さず、新着だけを対象にする', () => {
  const { playback, advance, displayed } = setup();
  playback.add({ id: 'before' });
  playback.setEnabled(false);
  playback.add({ id: 'during' });
  playback.setEnabled(true);
  advance(20000);
  assert.equal(playback.selected, null);
  playback.add({ id: 'after' });
  advance(10000);
  assert.equal(playback.selected.id, 'after');
  assert.equal(displayed.includes('before'), false);
  assert.equal(displayed.includes('during'), false);
});

test('手動表示は維持され、消去すると自動表示も停止する', () => {
  const { playback, advance } = setup();
  playback.add({ id: 'a' });
  playback.add({ id: 'b' });
  playback.select('b');
  advance(60000);
  assert.equal(playback.selected.id, 'b');
  playback.hide();
  advance(60000);
  assert.equal(playback.selected, null);
  assert.equal(playback.enabled, false);
});

test('表示中のコメントを再クリックすると消去し、後続が勝手に表示されない', () => {
  const { playback, advance } = setup();
  playback.add({ id: 'a' });
  playback.add({ id: 'b' });
  playback.select('a');
  playback.select('a');
  advance(30000);
  assert.equal(playback.selected, null);
  assert.equal(playback.enabled, false);
  playback.select('a');
  assert.equal(playback.selected.id, 'a');
  playback.select('b');
  assert.equal(playback.selected.id, 'b');
});

test('未表示コメントを再許可したら、再び10秒の確認時間を設ける', () => {
  const { playback, advance } = setup();
  playback.add({ id: 'a' });
  playback.setBlocked('a', true);
  advance(20000);
  playback.setBlocked('a', false);
  advance(9999);
  assert.equal(playback.selected, null);
  advance(1);
  assert.equal(playback.selected.id, 'a');
});

test('待機中に時間を延長・短縮すると、受信時刻を基準に再計算する', () => {
  const { playback, advance } = setup();
  playback.add({ id: 'a' });
  advance(5000);
  playback.setDelaySeconds(20);
  advance(6000);
  assert.equal(playback.selected, null);
  playback.setDelaySeconds(10);
  assert.equal(playback.selected.id, 'a');
  // 待ち時間の設定は、表示中のコメントの保持時間を変えない。
  playback.setDelaySeconds(0);
  advance(9999);
  assert.equal(playback.selected.id, 'a');
  advance(1);
  assert.equal(playback.selected, null);
});

test('待ち時間0秒でも停止コメントは表示せず、不正な設定は受け付けない', () => {
  const { playback, displayed } = setup();
  playback.add({ id: 'bad' });
  playback.setBlocked('bad', true);
  playback.setDelaySeconds(0);
  playback.add({ id: 'good' });
  assert.equal(playback.selected.id, 'good');
  assert.equal(displayed.includes('bad'), false);
  for (const invalid of [-1, 1.5, 301, NaN, '10']) assert.throws(() => playback.setDelaySeconds(invalid));
});
