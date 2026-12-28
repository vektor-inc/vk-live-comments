const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseRelayUrl } = require('../src/relay-url.cjs');

const KEY = 'dummy-broadcaster-key-for-unit-test-form';
const NEXT_KEY = 'dummy-broadcaster-key-for-unit-test-next';

// 画面側のスクリプトなので、window を用意して読み込む
function loadRelayForm() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/relay-form.js'), 'utf8'), { window, URL });
  return window.relayForm;
}
const createForm = () => loadRelayForm().create();

const A = 'https://a.example';
// 接続先がまだ無い入力。空と、スキームと区切りの打ちかけだけ
const NO_DESTINATION = [
  '', '   ',
  'h', 'ht', 'htt', 'http', 'https', 'https:', 'https:/', 'https://', 'http:', 'http:/', 'http://',
  'w', 'ws', 'wss', 'ws:', 'ws:/', 'ws://', 'wss:', 'wss:/', 'wss://',
  'H', 'HTTPS://', 'Wss:', '  https://  ', 'ｈｔｔｐｓ：／／',
];
// それ以外の入力の形ごとの接続先。[入力, 接続先]
const SHAPES = [
  // 単一ラベルのホスト名と、打ちかけの語
  ['relay', 'https://relay'], ['relay.', 'https://relay.'], ['relay/path', 'https://relay'], ['httpx', 'https://httpx'],
  ['https://rel', 'https://rel'], ['https://a.example:8', 'https://a.example:8'],
  // ホストが無い形
  ['wss://?x', '?'], ['https:?x', '?'], ['https:///', '?'], ['//', '?'], ['/', '?'], [':', '?'], ['?', '?'], ['#', '?'],
  // 閉じていない、または成り立たない IPv6
  ['[', '?'], ['https://[', '?'], ['https://[::1', '?'], ['https://[...', '?'], ['https://[zz]', '?'], ['[::1', '?'],
  // ホストが読める形
  ['a.example', A], ['a.example:8443', `${A}:8443`], ['localhost:8443', 'https://localhost:8443'],
  // 数字の表記は、https:// を付けた場合と同じ接続先
  ['8443', 'https://0.0.32.251'], ['0x7f.1', 'https://127.0.0.1'],
  // 有効な形、大文字、既定ポート、空白、全角
  [A, A], ['wss://a.example/', A], ['HTTPS://A.Example', A], ['https://a.example:443', A], ['wss://a.example:443/', A],
  [`  ${A}  `, A], ['ｈｔｔｐｓ：／／ａ．ｅｘａｍｐｌｅ', A], [`${A}:8443`, `${A}:8443`], ['https://[::1]:8443', 'https://[::1]:8443'],
  ['ws://a.example', 'ws://a.example'], ['ws://a.example:80', 'ws://a.example'],
  // 全角ではない互換文字は、ホスト名の読み方を変えない
  ['https://\u03f2a.example', 'https://xn--a-zmb.example'], ['https://\u03c2a.example', 'https://xn--a-xmb.example'],
  // 末尾の点は、保存先の判定と同じく別の接続先
  ['https://a.example.', 'https://a.example.'],
  // パス・クエリ・フラグメント
  [`${A}/path`, A], [`${A}?q=1`, A], [`${A}#f`, A], [`${A}\\path`, A], ['a.example/path', A], [`${A}//path`, A],
  // スキームの違い
  ['http://a.example', A], ['Http://a.example', A], ['WS://a.example', 'ws://a.example'], ['http://a.example:80', `${A}:80`],
  // 読むスキーム以外の名前に :// が続く形
  ['localhost://8443', '?'], ['relay://8443', '?'], ['ftp://a.example', '?'], ['htps://a.example', '?'],
  ['ftp:', '?'], ['a.example://', '?'], ['https://ftp://a.example', '?'], ['localhost:8443://a.example', '?'],
  // :// の無いスキーム名の形
  ['https:8443', '?'], ['http:8443', '?'], ['wss:8443', '?'], ['ws:8443', '?'], ['HTTPS:8443', '?'], ['https：8443', '?'],
  ['https:a.example', '?'], ['https:/a.example', '?'], ['https:\\\\a.example', '?'],
  // 先頭の区切り、末尾の :、%、空白、ドットだけの形
  ['//a.example', '?'], ['/a.example', '?'], ['https:///a.example', '?'], ['a.example:', '?'], ['htps:/a.example', '?'],
  ['a%2eexample', '?'], ['https://a%2eexample', '?'], ['https://a.exa\tmple', '?'], ['a.example /', '?'], ['..', '?'],
  // どこに向けたのか決められない形
  ['https://user@a.example', '?'], ['https://a.example@b.example', '?'], ['https//a.example', '?'], ['https;//a.example', '?'],
  ['https/a.example', '?'], ['https///a.example', '?'], ['https\\a.example', '?'], ['wss/a.example', '?'], ['https/', '?'],
  ['https://a.example:abc', '?'], ['https://a.example:99999', '?'], ['https://a .example', '?'], ['https://%', '?'],
];
const ALL_SHAPES = [...NO_DESTINATION.map(text => [text, '']), ...SHAPES];

test('接続先がまだ無いと読むのは、空とスキームの打ちかけだけ', () => {
  const { destination } = loadRelayForm();
  for (const text of NO_DESTINATION) assert.equal(destination(text), '', `入力 ${text}`);
  for (const [text] of SHAPES) assert.notEqual(destination(text), '', `入力 ${text}`);
});

test('URL の入力の形ごとに、向けた接続先を読む', () => {
  const { destination } = loadRelayForm();
  for (const [text, expected] of SHAPES) assert.equal(destination(text), expected, `入力 ${text}`);
});

test('接続に使える URL は、接続キーの保存先と同じ単位の接続先として読む', () => {
  const { destination } = loadRelayForm();
  const accepted = [];
  for (const [text] of ALL_SHAPES) {
    for (const allowLoopback of [false, true]) {
      const target = parseRelayUrl(text, { allowLoopback });
      if (!target) continue;
      accepted.push(text);
      assert.equal(destination(text), target.origin, text);
    }
  }
  assert.ok(accepted.length > 10);
});

test('入力した、または接続を試した URL から別の接続先へ変えたら、接続キーを入れ直す', () => {
  for (const [from, bound] of ALL_SHAPES) {
    for (const attempt of [false, true]) {
      for (const [to] of ALL_SHAPES) {
        const name = `${from} → ${to}（接続 ${attempt}）`;
        const s = createFields();
        s.typeUrl(from);
        s.typeKey(KEY);
        if (attempt) {
          const sent = s.submit();
          s.form.finish(sent.id, false, s.keyInput);
        }
        s.changeUrl(to);
        const sent = s.submit();
        const target = parseRelayUrl(to, { allowLoopback: false });
        // 向けた先がある場合、接続に使える別の接続先へは渡さない。同じ接続先なら残す
        if (bound && target) assert.equal(sent?.key ?? '', target.origin === bound ? KEY : '', name);
        // 向けた先が無い間の入力は消さない
        if (!bound) assert.equal(sent.key, KEY, name);
      }
    }
  }
});

test('スキームを省いた単一ラベルのホスト名で入れた接続キーは、別の接続先への接続で入れ直す', () => {
  for (const to of ['https://relay.example.com', 'relay.example.com']) {
    const s = createFields();
    s.typeUrl('relay');
    s.typeKey(KEY);
    s.changeUrl(to);
    assert.equal(s.keyInput.value, '', to);
    assert.equal(s.needsKey(), true, to);
    assert.equal(s.submit().key, '', to);
  }
  // 同じホストにスキームを足した場合は残す
  const s = createFields();
  s.typeUrl('relay');
  s.typeKey(KEY);
  s.changeUrl('https://relay');
  assert.equal(s.submit().key, KEY);
});

test('区切りを誤ったスキームで接続を試した接続キーは、直した接続先への接続で入れ直す', () => {
  for (const before of ['https/a.example', 'https///a.example', 'https\\a.example', 'https:///', '//']) {
    const s = createFields();
    s.typeUrl(before);
    s.typeKey(KEY);
    s.form.finish(s.submit().id, false, s.keyInput);
    s.changeUrl('https://b.example');
    assert.equal(s.keyInput.value, '', before);
    assert.equal(s.submit().key, '', before);
  }
});

test('スキーム名と : と数字の URL を確定して入れた接続キーは、完全な URL へ直すと入れ直す', () => {
  for (const name of ['https', 'http', 'wss', 'ws']) {
    for (const to of ['https://0.0.32.251', `https://${name}:8443`, 'https://a.example:8443']) {
      const s = createFields();
      s.changeUrl(`${name}:8443`);
      s.typeKey(KEY);
      s.changeUrl(to);
      assert.equal(s.keyInput.value, '', `${name} → ${to}`);
      assert.equal(s.needsKey(), true, `${name} → ${to}`);
      assert.equal(s.submit().key, '', `${name} → ${to}`);
    }
  }
});

test('読むスキーム以外の名前に :// が続く URL で入れた接続キーは、完全な URL へ直すと入れ直す', () => {
  for (const [before, to] of [
    ['localhost://8443', 'https://localhost:8443'], ['relay://8443', 'https://relay:8443'],
    ['ftp://a.example', A], ['htps://a.example', A],
  ]) {
    const s = createFields();
    s.changeUrl(before);
    s.typeKey(KEY);
    s.changeUrl(to);
    assert.equal(s.keyInput.value, '', before);
    assert.equal(s.needsKey(), true, before);
    assert.equal(s.submit().key, '', before);
  }
});

test('http:// の URL を https:// へ直しても、接続キーは残る', () => {
  const s = createFields();
  s.changeUrl('http://a.example');
  s.typeKey(KEY);
  s.changeUrl(A);
  assert.equal(s.submit().key, KEY);
});

test('閉じていない IPv6 で入れた接続キーは、別の接続先への接続で入れ直す', () => {
  for (const before of ['https://[', 'https://[...', 'https://[::1', '[']) {
    const s = createFields();
    s.typeUrl(before);
    s.typeKey(KEY);
    s.changeUrl('https://b.example');
    assert.equal(s.keyInput.value, '', before);
    assert.equal(s.submit().key, '', before);
  }
});

test('先に入れた接続キーは、接続を試した URL が読めない形でも結び付け、直した接続先への接続で入れ直す', () => {
  const s = createFields();
  s.typeKey(KEY);
  s.changeUrl('https://[');
  s.form.finish(s.submit().id, false, s.keyInput);
  s.changeUrl('https://b.example');
  assert.equal(s.keyInput.value, '');
});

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
  for (const before of ['', 'h', 'https', 'https:', 'https:/', 'https://', 'first.example.test', `${FIRST}/path`, 'http://first.example.test']) {
    const s = createFields();
    s.typeUrl(before);
    s.typeKey(KEY);
    s.changeUrl(FIRST);
    assert.equal(s.keyInput.value, KEY, before);
    assert.equal(s.submit().key, KEY, before);
  }
  // 同じ接続先で余分な部分を直した場合は、接続を試した後も残す
  for (const before of [`${FIRST}/path`, `${FIRST}?q=1`, `${FIRST}#f`, 'http://first.example.test']) {
    const s = createFields();
    s.typeKey(KEY);
    s.changeUrl(before);
    s.form.finish(s.submit().id, false, s.keyInput);
    s.changeUrl(FIRST);
    assert.equal(s.submit().key, KEY, before);
  }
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

test('「視聴者ページの設定へ」の移り先を、状態ごとに決める', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/relay-form.js'), 'utf8'), { window, URL });
  const form = window.relayForm.create();
  const connected = chatStatus => ({ phase: 'connected', chatSupported: true, chatStatus });
  const table = {
    配信未指定: [true, connected('none'), 'viewer-video'],
    状態が届く前: [true, connected(null), 'viewer-video'],
    取得不可: [true, connected('unavailable'), 'viewer-video'],
    受信中: [true, connected('active'), 'relay-disconnect'],
    再接続中: [true, { phase: 'reconnecting', chatSupported: false, chatStatus: null }, 'relay-disconnect'],
    チャットを配らないサーバー: [true, { phase: 'connected', chatSupported: false, chatStatus: null }, 'relay-disconnect'],
    接続の操作中: [true, { phase: 'idle', chatSupported: false, chatStatus: null }, 'relay-disconnect'],
    未接続: [false, { phase: 'idle', chatSupported: false, chatStatus: null }, 'relay-url'],
  };
  for (const [name, [disabled, relay, expected]] of Object.entries(table)) assert.equal(form.settingsField(disabled, relay), expected, name);
});
