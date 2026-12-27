const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const KEY = 'dummy-broadcaster-key-for-unit-test-form';
const NEXT_KEY = 'dummy-broadcaster-key-for-unit-test-next';

// 画面側のスクリプトなので、window を用意して読み込む
function createForm() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/relay-form.js'), 'utf8'), { window, URL });
  return window.relayForm.create();
}

test('接続キーの入力は、保存まで終えた今の操作だけが消す', () => {
  const form = createForm();
  const input = { value: KEY };
  const failed = form.start();
  assert.equal(form.operating, true);
  assert.equal(form.finish(failed, false, input), true);
  assert.equal(form.operating, false);
  assert.equal(input.value, KEY);

  assert.equal(form.finish(form.start(), true, input), true);
  assert.equal(input.value, '');
});

test('切断した操作の結果は、次の操作の入力と状態を変えない', () => {
  for (const saved of [true, false]) {
    const form = createForm();
    const input = { value: KEY };
    const old = form.start();
    form.cancel();
    assert.equal(form.operating, false);

    // 切断の後、次の接続の前に遅れて届く
    assert.equal(form.finish(old, saved, input), false);
    assert.equal(input.value, KEY);

    // 次の接続の途中に遅れて届く
    const next = form.start();
    input.value = NEXT_KEY;
    assert.equal(form.finish(old, saved, input), false);
    assert.equal(form.operating, true);
    assert.equal(input.value, NEXT_KEY);
    assert.equal(form.finish(next, true, input), true);
    assert.equal(form.operating, false);
  }
});
