// 絵文字のパネルの配置と一覧の送り量の判定。実際の画面での配置は test/viewer-smoke.cjs で確かめる
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const window = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/viewer/picker.js'), 'utf8'), { window });

const overlay = { twoColumns: false, tall: true, room: 200, rem: 16 };
const inline = (layout) => window.pickerInline({ ...overlay, ...layout });

test('2列は、高さや残りによらず流し込まない', () => {
  assert.equal(inline({ twoColumns: true, tall: false, room: -100 }), false);
});

test('1列は、高さ30em未満か、ボタンの上の残りが10rem未満なら流し込む', () => {
  assert.equal(inline({ tall: false, room: 400 }), true);
  assert.equal(inline({ room: 160 }), false);
  assert.equal(inline({ room: 159 }), true);
  // 文字を大きくすると、10rem も大きくなる
  assert.equal(inline({ room: 319, rem: 32 }), true);
  assert.equal(inline({ room: 320, rem: 32 }), false);
});

// 高さ117pxから59pxへ低くなった一覧。ボタンは高さ44px、本体はその8pxから36pxまで
const scrollBy = (offset) => window.pickerScrollBy({
  list: { top: 100, bottom: 159 },
  button: { top: 100 + offset, bottom: 144 + offset },
  glyph: { top: 108 + offset, bottom: 136 + offset },
  previous: 117,
  fade: 18,
});

test('縮む前に本体が見えていなかった絵文字には、一覧を送らない', () => {
  // ボタンの余白だけが上端・下端に残る
  for (const offset of [-40, -36, 109, 113]) assert.equal(scrollBy(offset), 0, `${offset}`);
  // ボタンごと外にある
  for (const offset of [-64, 130]) assert.equal(scrollBy(offset), 0, `${offset}`);
});

test('縮む前に本体が見えていた絵文字は、ボタンの外枠を基準に一覧を送る', () => {
  // 本体の一部が上端・下端に残る
  assert.equal(scrollBy(-35), -35);
  assert.equal(scrollBy(108), 108);
  // 本体が全部見えていて、縮んだ一覧の下へ出た
  assert.equal(scrollBy(73), 73);
  // 縮んだ後も収まる場合は送らない
  assert.equal(scrollBy(0), 0);
});
