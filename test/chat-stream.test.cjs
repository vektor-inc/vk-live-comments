const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defaultStream, validStream, selectStreamComments } = require('../src/chat-stream.cjs');

test('確認時間を経た最新N件を受信順で表示し、停止したコメントは除外して補充する', () => {
  const comments = [
    { id: 'a', receivedOrder: 1, reviewStartedAt: 0 },
    { id: 'b', receivedOrder: 2, reviewStartedAt: 0, blocked: true },
    { id: 'c', receivedOrder: 3, reviewStartedAt: 0 },
    { id: 'd', receivedOrder: 4, reviewStartedAt: 0 },
    { id: 'new', receivedOrder: 5, reviewStartedAt: 9000 },
  ];
  const settings = { ...defaultStream, enabled: true, count: 2 };
  assert.deepEqual(selectStreamComments(comments, settings, 10000, 10000).map(c => c.id), ['c', 'd']);
  assert.deepEqual(selectStreamComments(comments, settings, 10000, 19000).map(c => c.id), ['d', 'new']);
  comments[3].blocked = true;
  assert.deepEqual(selectStreamComments(comments, settings, 10000, 10000).map(c => c.id), ['a', 'c']);
  assert.deepEqual(selectStreamComments(comments, { ...settings, enabled: false }, 0, 20000), []);
});

test('手動表示したコメントは確認済みとし、停止した場合は必ず除外する', () => {
  const comment = { id: 'manual', receivedOrder: 1, reviewStartedAt: 0, hasBeenDisplayed: true };
  const settings = { ...defaultStream, enabled: true };
  assert.equal(selectStreamComments([comment], settings, 10000, 1).length, 1);
  comment.blocked = true;
  assert.equal(selectStreamComments([comment], settings, 10000, 1).length, 0);
});

test('件数・表示位置・文字サイズの範囲を制限する', () => {
  assert.equal(validStream(defaultStream), true);
  for (const change of [{ count: 0 }, { count: 11 }, { count: 1.2 }, { fontSize: 8 }, { fontSize: 49 }, { position: 'center' }, { enabled: 'yes' }]) assert.equal(validStream({ ...defaultStream, ...change }), false);
});
