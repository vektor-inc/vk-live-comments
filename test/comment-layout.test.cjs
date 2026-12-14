const { test } = require('node:test');
const assert = require('node:assert/strict');
const { defaultLayout, validLayout } = require('../src/comment-layout.cjs');

test('画面に収まる位置と幅だけを許可し、最小幅を守る', () => {
  assert.equal(validLayout(defaultLayout), true);
  assert.equal(validLayout({ left: 30, bottom: 8, width: 60 }), true);
  for (const value of [null, {}, { left: -1, bottom: 6, width: 90 }, { left: 80, bottom: 6, width: 21 }, { left: 0, bottom: 6, width: 19 }, { left: 0, bottom: 96, width: 90 }, { left: NaN, bottom: 6, width: 90 }]) assert.equal(Boolean(validLayout(value)), false);
});
