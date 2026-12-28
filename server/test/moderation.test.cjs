// 削除と追放の持ち方と、保持する上限
const assert = require('node:assert/strict');
const test = require('node:test');
const { MAX_AUTHORS, MAX_IDS, createModeration } = require('../src/chat/moderation.cjs');

const frames = (moderation) => {
  const list = [];
  for (let frame = moderation.next(4000); frame; frame = moderation.next(4000)) list.push(frame);
  return list;
};

test('同じ記録は重ならず、追放は投稿者ごとの最大の時刻にし、送り出すと空になる', () => {
  const moderation = createModeration();
  for (const before of [5, 9, 7]) moderation.add({ videoId: 'a', ids: ['x', 'y'], authors: [{ by: 'k', before }] });
  assert.deepEqual(frames(moderation), [
    { type: 'chatRemove', videoId: 'a', ids: ['x', 'y'], authors: [{ by: 'k', before: 9 }] },
  ]);
  assert.equal(moderation.empty, true);
});

test('別の動画の記録を足すと、前の動画の分は持たない', () => {
  const moderation = createModeration();
  moderation.add({ videoId: 'a', ids: ['x'] });
  moderation.add({ videoId: 'b', ids: ['y'] });
  assert.deepEqual(moderation.changes(), [{ videoId: 'b', all: false, ids: ['y'], authors: [] }]);
});

test('ID か投稿者が上限を超えると、その動画の全部を消す指示に変える', () => {
  for (const [key, value, limit] of [['ids', (i) => `id${i}`, MAX_IDS], ['authors', (i) => ({ by: `k${i}`, before: 1 }), MAX_AUTHORS]]) {
    const moderation = createModeration();
    const values = (from, count) => Array.from({ length: count }, (_, i) => value(from + i));
    moderation.add({ videoId: 'a', [key]: values(0, limit) });
    assert.equal(moderation.changes()[0].all, false, key);
    moderation.add({ videoId: 'a', [key]: values(limit, 1) });
    moderation.add({ videoId: 'a', [key]: values(limit + 1, 1) });
    assert.deepEqual(moderation.changes(), [{ videoId: 'a', all: true, ids: [], authors: [] }], key);
    const copy = createModeration();
    moderation.changes().forEach((change) => copy.add(change));
    assert.deepEqual(frames(copy), [{ type: 'chatRemove', videoId: 'a', ids: [], authors: [], all: true }], key);
  }
});
