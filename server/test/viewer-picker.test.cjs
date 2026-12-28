// 絵文字のパネルの配置の判定。実際の画面での配置は test/viewer-smoke.cjs で確かめる
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const window = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/viewer/picker.js'), 'utf8'), { window });

const overlay = { twoColumns: false, tall: true, room: 200, head: 44, status: 0, rem: 16 };
const inline = (layout) => window.pickerInline({ ...overlay, ...layout });

test('2列は、高さや残りによらず流し込まない', () => {
  assert.equal(inline({ twoColumns: true, tall: false, room: -100, status: 200 }), false);
});

test('1列は、高さ30em未満か、ボタンの上の残りが10rem未満なら流し込む', () => {
  assert.equal(inline({ tall: false, room: 400 }), true);
  assert.equal(inline({ room: 160 }), false);
  assert.equal(inline({ room: 159 }), true);
  // 文字を大きくすると、10rem も大きくなる
  assert.equal(inline({ room: 319, rem: 32 }), true);
  assert.equal(inline({ room: 320, rem: 32 }), false);
});

test('状態の文を出すと一覧の高さが4.5rem未満になる1列は流し込む', () => {
  assert.equal(inline({ room: 160, status: 44 }), false);
  assert.equal(inline({ room: 160, status: 45 }), true);
  // パネルの高さは20remまでのため、残りが多くても状態の文の分は増えない
  assert.equal(inline({ room: 600, status: 205 }), true);
});
