// 削除と追放の持ち方と、保持する上限
const assert = require('node:assert/strict');
const test = require('node:test');
const { MAX_AUTHORS, MAX_IDS, MAX_VIDEOS, createModeration } = require('../src/chat/moderation.cjs');

const frames = (moderation) => {
  const list = [];
  for (let frame = moderation.next(4000); frame; frame = moderation.next(4000)) list.push(frame);
  return list;
};

test('同じ記録は重ならず、追放は投稿者ごとの最大の時刻にし、送り出すと空になる', () => {
  const moderation = createModeration();
  for (const before of [5, 9, 7]) moderation.add({ videoId: 'a', ids: ['x', 'y'], authors: [{ by: 'k', before }] });
  moderation.add({ videoId: 'b', ids: ['x'] });
  assert.deepEqual(frames(moderation), [
    { type: 'chatRemove', videoId: 'a', ids: ['x', 'y'], authors: [{ by: 'k', before: 9 }] },
    { type: 'chatRemove', videoId: 'b', ids: ['x'], authors: [] },
  ]);
  assert.equal(moderation.empty, true);
});

test('ID か投稿者が上限を超えると、古い動画から全部を消す指示に変える', () => {
  for (const [key, value, limit] of [['ids', (i) => `id${i}`, MAX_IDS], ['authors', (i) => ({ by: `k${i}`, before: 1 }), MAX_AUTHORS]]) {
    const moderation = createModeration();
    const values = (from, count) => Array.from({ length: count }, (_, i) => value(from + i));
    moderation.add({ videoId: 'old', [key]: values(0, limit) });
    moderation.add({ videoId: 'new', [key]: values(limit, 1) });
    moderation.add({ videoId: 'old', [key]: values(limit + 1, 1) });
    assert.deepEqual(moderation.changes(), [
      { videoId: 'old', all: true, ids: [], authors: [] },
      { videoId: 'new', all: false, ids: [], authors: [], [key]: values(limit, 1) },
    ], key);
  }
});

test('動画の数が上限を超えると、ルームの全部を消す指示を先に送る', () => {
  const moderation = createModeration();
  for (let i = 0; i <= MAX_VIDEOS; i += 1) moderation.add({ videoId: `v${i}`, ids: ['x'] });
  assert.deepEqual(moderation.changes(), [{ scope: 'room' }, { videoId: `v${MAX_VIDEOS}`, all: false, ids: ['x'], authors: [] }]);
  const copy = createModeration();
  moderation.changes().forEach((change) => copy.add(change));
  assert.deepEqual(frames(copy)[0], { type: 'chatRemove', scope: 'room' });
});
