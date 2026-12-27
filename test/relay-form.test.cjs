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

const FIRST = 'https://first.example.test';
const SECOND = 'https://second.example.test';

// 入力欄の操作の順に状態を進め、接続の要求に渡る値を確かめる
function createFields() {
  const form = createForm();
  const keyInput = { value: '' };
  let url = '';
  return {
    form,
    keyInput,
    typeUrl(value) { url = value; },
    changeUrl(value) { url = value; form.discardMovedKey(url, keyInput); },
    typeKey(value) { keyInput.value = value; form.keyEntered(url, value); },
    needsKey: () => form.needsKey(url, keyInput.value),
    // 入力を消した場合は要求を出さない（null）
    submit() {
      if (form.discardMovedKey(url, keyInput)) return null;
      const options = { url, key: keyInput.value };
      const id = form.start(options.url, options.key);
      return { ...options, id };
    },
  };
}

test('接続に失敗、または取り消した後に接続先を変えたら、入力中の接続キーを入れ直す', () => {
  for (const end of ['失敗', '取り消し']) {
    for (const [url, kept] of [
      [FIRST, true], [`${FIRST}/`, true], ['wss://first.example.test', true], ['HTTPS://FIRST.example.test:443', true],
      [SECOND, false], [`${FIRST}:8443`, false], ['ws://first.example.test', false],
    ]) {
      const name = `${end} → ${url}`;
      const s = createFields();
      s.typeUrl(FIRST);
      s.typeKey(KEY);
      const sent = s.submit();
      if (end === '失敗') s.form.finish(sent.id, false, s.keyInput);
      else s.form.cancel();
      s.changeUrl(url);
      assert.equal(s.keyInput.value, kept ? KEY : '', name);
      assert.equal(s.needsKey(), !kept, name);
      assert.equal(s.submit().key, kept ? KEY : '', name);
    }
  }
});

test('URL の確定を経ずに接続する場合も、接続先を変えたら入力中の接続キーを入れ直す', () => {
  const s = createFields();
  s.typeUrl(FIRST);
  s.typeKey(KEY);
  s.typeUrl(SECOND);
  assert.equal(s.submit(), null);
  assert.equal(s.keyInput.value, '');
  s.typeKey(NEXT_KEY);
  assert.equal(s.needsKey(), false);
  assert.equal(s.submit().key, NEXT_KEY);
});

test('接続キーを先に入力して、後から URL を入力する場合は消さない', () => {
  for (const before of ['', 'h', 'https:', 'https:/', 'https://', 'first.example.test', `${FIRST}/path`, 'http://first.example.test']) {
    const s = createFields();
    s.typeUrl(before);
    s.typeKey(KEY);
    s.changeUrl(FIRST);
    assert.equal(s.keyInput.value, KEY, before);
    assert.equal(s.submit().key, KEY, before);
  }
  // 接続先として読めない URL での接続は、結び付けない
  const s = createFields();
  s.typeKey(KEY);
  s.changeUrl('http://first.example.test');
  s.form.finish(s.submit().id, false, s.keyInput);
  s.changeUrl(FIRST);
  assert.equal(s.submit().key, KEY);
});

test('先に入力した接続キーは、接続を試した接続先に結び付ける', () => {
  const s = createFields();
  s.typeKey(KEY);
  s.changeUrl(FIRST);
  s.form.finish(s.submit().id, false, s.keyInput);
  s.changeUrl(SECOND);
  assert.equal(s.keyInput.value, '');
});

test('URL を空や書きかけにしても接続先の記録を残し、接続キーを打ち直せば今の接続先に結び付ける', () => {
  const s = createFields();
  s.typeUrl(FIRST);
  s.typeKey(KEY);
  s.changeUrl('https://');
  assert.equal(s.keyInput.value, KEY);
  s.typeKey(`${KEY}x`);
  s.changeUrl(SECOND);
  assert.equal(s.keyInput.value, '');
  // 元の接続先に戻した場合は、再入力の案内を出さない
  s.changeUrl(FIRST);
  assert.equal(s.needsKey(), false);
  s.changeUrl(SECOND);
  s.typeKey(NEXT_KEY);
  s.changeUrl(SECOND);
  assert.equal(s.keyInput.value, NEXT_KEY);
  // 入力を自分で消した場合は、記録も消す
  s.typeKey('');
  s.changeUrl(FIRST);
  assert.equal(s.needsKey(), false);
});

test('接続キーの入力は、保存まで終えた今の操作だけが消す', () => {
  const form = createForm();
  const input = { value: KEY };
  const failed = form.start('https://relay.example.test', KEY);
  assert.equal(form.operating, true);
  assert.equal(form.finish(failed, false, input), true);
  assert.equal(form.operating, false);
  assert.equal(input.value, KEY);

  assert.equal(form.finish(form.start('https://relay.example.test', KEY), true, input), true);
  assert.equal(input.value, '');
});

test('切断した操作の結果は、次の操作の入力と状態を変えない', () => {
  for (const saved of [true, false]) {
    const form = createForm();
    const input = { value: KEY };
    const old = form.start('https://relay.example.test', KEY);
    form.cancel();
    assert.equal(form.operating, false);

    // 切断の後、次の接続の前に遅れて届く
    assert.equal(form.finish(old, saved, input), false);
    assert.equal(input.value, KEY);

    // 次の接続の途中に遅れて届く
    const next = form.start('https://relay.example.test', NEXT_KEY);
    input.value = NEXT_KEY;
    assert.equal(form.finish(old, saved, input), false);
    assert.equal(form.operating, true);
    assert.equal(input.value, NEXT_KEY);
    assert.equal(form.finish(next, true, input), true);
    assert.equal(form.operating, false);
  }
});
