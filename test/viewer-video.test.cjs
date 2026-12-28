const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { RelayClient } = require('../src/relay-client.cjs');
const { parseRelayUrl } = require('../src/relay-url.cjs');

const ROOM = 'abcdefghijklmnopqrstuv';
const VIEWER_URL = `https://live.example.test/r/${ROOM}`;
const VIDEO = 'dQw4w9WgXcQ';

// 認証して、部屋に入った状態の接続を作る。videoId を省くと、未対応の中継サーバーの応答になる
function joined(room = {}) {
  const sent = [];
  let socket;
  class FakeSocket extends EventTarget {
    constructor() { super(); this.readyState = 1; socket = this; }
    send(data) { sent.push(JSON.parse(data)); }
    close() {}
    terminate() {}
  }
  // 返事の期限を確かめるため、期限順にタイマーを進める
  let now = 0;
  let sequence = 0;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimeout: (callback, ms) => { timers.set(++sequence, { at: now + ms, callback }); return sequence; },
    clearTimeout: id => timers.delete(id),
    // タイマーを実行せずに時刻だけを進める
    stall(ms) { now += ms; },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].callback();
      }
      now = end;
    },
  };
  const client = new RelayClient({ WebSocketImpl: FakeSocket, clock, random: () => 1 });
  const deliver = message => socket.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }));
  const connect = () => client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) });
  const enter = (authenticated = {}) => {
    deliver({ type: 'authenticated', ...authenticated });
    deliver({ type: 'room', roomId: ROOM, viewerUrl: VIEWER_URL, reactionsEnabled: true, ...room });
  };
  connect();
  enter();
  return { client, clock, sent, deliver, enter, socket: () => socket, videos: () => sent.filter(message => message.type === 'setVideo') };
}

// 返事を受けた時点の結果を返す
async function confirmed(t, videoId) {
  const result = t.client.setVideo(videoId);
  t.deliver({ type: 'video', videoId });
  return result;
}

test('中継サーバーが確定した指定を返してから、videoId を変える', async () => {
  const t = joined({ videoId: '' });
  assert.equal(t.client.status.inRoom, true);
  assert.equal(t.client.status.videoId, '');
  const result = t.client.setVideo(VIDEO);
  assert.equal(t.client.status.videoId, '');
  t.deliver({ type: 'video', videoId: VIDEO });
  assert.equal(await result, true);
  assert.equal(t.client.status.videoId, VIDEO);
  // 同じ値の指定と解除も、返事を受けて成功にする
  assert.equal(await confirmed(t, VIDEO), true);
  assert.equal(await confirmed(t, ''), true);
  assert.equal(t.client.status.videoId, '');

  // 続けて指定した場合は、送った順に返事を受ける
  const [first, second] = [t.client.setVideo(VIDEO), t.client.setVideo('')];
  t.deliver({ type: 'video', videoId: VIDEO });
  assert.equal(t.client.status.videoId, VIDEO);
  t.deliver({ type: 'video', videoId: '' });
  assert.deepEqual([await first, await second, t.client.status.videoId], [true, true, '']);
});

test('返事の前に切れた・部屋が無くなった・返事が来ない場合は、未反映にする', async () => {
  const cases = {
    通信の切断: t => t.socket().dispatchEvent(Object.assign(new Event('close'), { code: 1006 })),
    別の接続への置き換え: t => t.socket().dispatchEvent(Object.assign(new Event('close'), { code: 4409 })),
    利用者の切断: t => t.client.disconnect(),
    部屋の終了: t => t.deliver({ type: 'roomClosed', reason: 'max_lifetime' }),
    no_room: t => t.deliver({ type: 'error', code: 'no_room' }),
    返事の期限切れ: t => t.clock.advance(10000),
  };
  for (const [name, operate] of Object.entries(cases)) {
    const t = joined({ videoId: '' });
    const result = t.client.setVideo(VIDEO);
    operate(t);
    assert.equal(await result, false, name);
    assert.notEqual(t.client.status.videoId, VIDEO, name);
  }
  // 返事が来ない接続は、切れたとみなして接続し直す
  const silent = joined({ videoId: '' });
  silent.client.setVideo(VIDEO);
  silent.clock.advance(10000);
  assert.equal(silent.client.status.phase, 'reconnecting');
});

test('videoId を返さない中継サーバー、部屋の外、切断を始めた接続では送らない', async () => {
  const old = joined();
  assert.equal(old.client.status.videoId, null);
  assert.equal(await old.client.setVideo(VIDEO), false);

  const closed = joined({ videoId: VIDEO });
  closed.deliver({ type: 'roomClosed', reason: 'ended' });
  assert.equal(closed.client.status.videoId, null);
  assert.equal(await closed.client.setVideo(VIDEO), false);

  const disconnected = joined({ videoId: VIDEO });
  disconnected.client.disconnect();
  assert.equal(await disconnected.client.setVideo(VIDEO), false);

  const invalid = joined({ videoId: '' });
  assert.equal(await invalid.client.setVideo('https://youtu.be/x'), false);

  // 切断の通知より先に CLOSING になった接続
  const closing = joined({ videoId: '' });
  closing.socket().readyState = 2;
  assert.equal(await closing.client.setVideo(VIDEO), false);
  assert.equal(closing.client.status.videoId, '');
  assert.deepEqual([...old.videos(), ...closed.videos(), ...disconnected.videos(), ...invalid.videos(), ...closing.videos()], []);
});

test('部屋へ戻る要求には、対応する中継サーバーにだけ今の表示の設定を添える', () => {
  for (const [authenticated, settings] of [[{ joinReactionsEnabled: true }, { reactionsEnabled: false }], [{}, {}]]) {
    const t = joined({ videoId: '' });
    t.socket().dispatchEvent(Object.assign(new Event('close'), { code: 1006 }));
    t.client.setReactionsEnabled(false);
    t.clock.advance(1000);
    t.deliver({ type: 'authenticated', ...authenticated });
    assert.deepEqual(t.sent.at(-1), { type: 'joinRoom', roomId: ROOM, ...settings });
    // 応答を待つ間の変更も続けて送る
    t.client.setReactionsEnabled(true);
    assert.deepEqual(t.sent.at(-1), { type: 'setReactionsEnabled', enabled: true });
  }
});

function createForm() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/viewer-video-form.js'), 'utf8'), { window });
  return { form: window.viewerVideoForm.create(), messages: window.viewerVideoForm.messages };
}

const outside = { inRoom: false, videoId: null, viewerUrl: '' };
// 作った部屋へ戻る予定がある、部屋の外
const returning = { ...outside, returnsToRoom: true };
const inside = (videoId = '', viewerUrl = VIEWER_URL) => ({ inRoom: true, videoId, viewerUrl });

test('先に入力してあれば、新しい部屋に入った時点で一度だけ送る', () => {
  const { form } = createForm();
  assert.equal(form.entered(outside, VIDEO), false);
  assert.equal(form.entered(inside(), VIDEO), true);
  assert.equal(form.entered(inside(), VIDEO), false);
  const empty = createForm().form;
  // 入力して消した場合も、新しい部屋には空を送らない
  empty.edited(false);
  assert.equal(empty.entered(inside(), ''), false);
  const old = createForm().form;
  assert.equal(old.entered(inside(null), VIDEO), false);
});

test('同じ部屋へ戻った場合は、部屋の外で欄を変えたときだけ送る', () => {
  const { form } = createForm();
  form.entered(inside(), VIDEO);
  form.applied(form.sending(VIDEO), VIDEO);
  // 部屋にいる間の未反映の変更は、戻っても送らない
  form.edited(true);
  form.entered(outside, 'x');
  assert.equal(form.entered(inside(VIDEO), 'x'), false);
  form.entered(outside, 'x');
  form.edited(false);
  assert.equal(form.entered(inside(VIDEO), ''), true);
});

test('部屋の外で写した値は、同じ部屋へ戻った時に一度だけ送る', () => {
  const { form } = createForm();
  form.entered(inside(), '');
  form.entered(outside, '');
  form.prefilled(false);
  assert.equal(form.entered(inside(), VIDEO), true);
  form.entered(outside, VIDEO);
  assert.equal(form.entered(inside(), VIDEO), false);
  // 部屋にいる間に写した値は、戻っても送らない
  form.prefilled(true);
  form.entered(outside, VIDEO);
  assert.equal(form.entered(inside(), VIDEO), false);
});

test('反映を確認できなかった値は、同じ部屋へ戻った時に送り直す', () => {
  const { form, messages } = createForm();
  form.entered(inside(), '');
  const first = form.sending(VIDEO);
  assert.equal(form.status(inside(), VIDEO).message, messages.sending);
  form.failed(first);
  assert.equal(form.status(inside(), VIDEO).message, messages.failed);
  assert.equal(form.status(returning, VIDEO).message, messages.offline);
  form.entered(outside, VIDEO);
  assert.equal(form.entered(inside(), VIDEO), true);
  form.applied(form.sending(VIDEO), VIDEO);
  assert.equal(form.status(inside(VIDEO), VIDEO).message, messages.applied);
  form.entered(outside, VIDEO);
  assert.equal(form.entered(inside(VIDEO), VIDEO), false);
});

const OTHER = 'abcdefghijk';
// 欄の変え方と、変えた後の値
const CHANGES = {
  手入力: [(form, inRoom) => form.edited(inRoom), OTHER],
  消去: [(form, inRoom) => form.edited(inRoom), ''],
  写し: [(form, inRoom) => form.prefilled(inRoom), OTHER],
};

// 映像 VIDEO を反映済みで部屋にいるフォーム
function reflected() {
  const t = createForm();
  t.form.entered(inside(), '');
  t.form.applied(t.form.sending(VIDEO), VIDEO);
  // 反映した映像を含む状態が届く
  t.form.entered(inside(VIDEO), VIDEO);
  return t;
}

test('部屋の中で欄を変えた後の、要求の状態ごとの案内と、戻ったときに送るか', () => {
  // [要求の状態, 切る前の操作, 切った後の操作, 切った後の案内, 戻ったときに送るか]
  const cases = [
    ['要求なし', () => null, () => {}, 'returning', false],
    ['返事待ちで切断', (form, value) => form.sending(value), (form, request) => form.failed(request), 'offline', true],
    ['成功', (form, value) => {
      const request = form.sending(value);
      form.entered(inside(value), value);
      form.applied(request, value);
    }, () => {}, 'offline', false],
    ['失敗の後に切断', (form, value) => form.failed(form.sending(value)), () => {}, 'offline', true],
    ['期限切れ', (form, value) => form.sending(value), (form, request) => form.failed(request), 'offline', true],
  ];
  for (const [change, [apply, value]] of Object.entries(CHANGES)) {
    for (const [name, before, after, message, send] of cases) {
      const { form, messages } = reflected();
      apply(form, true);
      const request = before(form, value);
      form.entered(returning, value);
      after(form, request);
      assert.equal(form.status(returning, value).message, messages[message], `${change} ${name}`);
      assert.equal(form.entered(inside(VIDEO), value), send, `${change} ${name}`);
    }
  }
});

test('部屋の外で欄を変えた場合は、前の要求の結果にかかわらず戻ったときに送る', () => {
  const cases = {
    要求なし: () => {},
    返事が後から成功: (form, request) => form.applied(request, VIDEO),
    返事が後から失敗: (form, request) => form.failed(request),
  };
  for (const [change, [apply, value]] of Object.entries(CHANGES)) {
    for (const [name, result] of Object.entries(cases)) {
      const { form, messages } = reflected();
      const request = form.sending(VIDEO);
      form.entered(returning, VIDEO);
      apply(form, false);
      result(form, request);
      assert.equal(form.status(returning, value).message, messages.offline, `${change} ${name}`);
      assert.equal(form.entered(inside(VIDEO), value), true, `${change} ${name}`);
    }
  }
});

test('反映の結果は、送った指定に対して扱う', () => {
  for (const [change, [apply, value]] of Object.entries(CHANGES)) {
    for (const result of ['applied', 'failed', 'invalid']) {
      const { form, messages } = reflected();
      const request = form.sending(VIDEO);
      apply(form, true);
      assert.equal(form.status(inside(VIDEO), value).message, messages.pending, `${change} ${result}`);
      form[result](request, VIDEO);
      assert.equal(form.status(inside(VIDEO), value).message, messages.pending, `${change} ${result}`);
      form.entered(returning, value);
      assert.equal(form.entered(inside(VIDEO), value), false, `${change} ${result}`);
    }
  }
  // 後から出した指定の表示は、前の指定の結果で変えない
  for (const result of ['applied', 'failed']) {
    const { form, messages } = reflected();
    const first = form.sending(VIDEO);
    form.invalid(form.sending('x'));
    form[result](first, VIDEO);
    assert.equal(form.status(inside(VIDEO), 'x').message, messages.format, result);
  }
  // 別の部屋の指定の結果は使わない
  const { form, messages } = reflected();
  const request = form.sending(VIDEO);
  form.entered(outside, VIDEO);
  form.entered(inside('', `${VIEWER_URL}x`), VIDEO);
  form.applied(request, '');
  assert.equal(form.status(inside('', `${VIEWER_URL}x`), VIDEO).message, messages.pending);
});

test('接続すれば送る場合は、接続を案内する', () => {
  const { form, messages } = reflected();
  form.entered(returning, VIDEO);
  // 戻る部屋が無い場合は、新しい部屋へ欄の値を送る
  assert.equal(form.status(outside, VIDEO).message, messages.offline);
  assert.equal(form.status({ ...outside, canCreateRoom: true }, VIDEO).message, messages.roomless);
  assert.equal(form.status(returning, OTHER).message, messages.returning);
});

test('欄が反映済みの値と同じまま切断した場合は、「映像を反映」を押すよう案内しない', () => {
  const { form, messages } = reflected();
  const message = value => form.status(returning, value).message;
  form.entered(returning, VIDEO);
  // 前後の空白は除いて比べる
  assert.equal(message(VIDEO), messages.offline);
  assert.equal(message(` ${VIDEO} `), messages.offline);
  assert.equal(message(OTHER), messages.returning);
  assert.equal(message(''), messages.returning);

  // 反映後に別の値へ変えて、元の値へ戻した場合
  form.entered(inside(VIDEO), VIDEO);
  form.edited(true);
  form.edited(true);
  form.entered(returning, VIDEO);
  assert.equal(message(VIDEO), messages.offline);

  // 映像を消した後の、空の欄
  form.entered(inside(VIDEO), '');
  const request = form.sending('');
  form.entered(inside(''), '');
  form.applied(request, '');
  form.entered(returning, '');
  assert.equal(message(''), messages.offline);
  assert.equal(message(VIDEO), messages.returning);

  // 反映した値でも、部屋の映像が変わっていた場合は押すよう案内する
  const changed = reflected().form;
  changed.entered(inside(OTHER), VIDEO);
  changed.entered(returning, VIDEO);
  assert.equal(changed.status(returning, VIDEO).message, messages.returning);
});

test('反映の記録が無い場合は、欄が空で映像も未指定なら、押すよう案内しない', () => {
  // [部屋の映像, 欄の値, 切った後の案内]。起動直後で、この起動では反映していない
  const cases = [
    ['', '', 'offline'],
    [null, '', 'offline'],
    [VIDEO, '', 'returning'],
    ['', 'x', 'returning'],
  ];
  for (const [videoId, value, expected] of cases) {
    const { form, messages } = createForm();
    form.entered(inside(videoId), '');
    form.entered(returning, value);
    assert.equal(form.status(returning, value).message, messages[expected], `${videoId} ${value}`);
  }
});

test('映像の指定は、指定ごとに送った時点から10秒で打ち切る', async () => {
  // タイマーより先に届いた返事
  for (const [delay, expected] of [[9999, true], [10000, false], [10001, false]]) {
    const t = joined({ videoId: '' });
    const result = t.client.setVideo(VIDEO);
    t.clock.stall(delay);
    t.deliver({ type: 'video', videoId: VIDEO });
    assert.equal(await result, expected, `${delay}ms`);
  }
  // 先の返事を処理しても、後の指定の期限は延びない
  const t = joined({ videoId: '' });
  const first = t.client.setVideo(VIDEO);
  t.clock.advance(1000);
  const second = t.client.setVideo('');
  t.clock.advance(8000);
  t.deliver({ type: 'video', videoId: VIDEO });
  assert.equal(await first, true);
  t.clock.advance(1999);
  assert.equal(t.client.status.phase, 'connected');
  t.clock.advance(1);
  assert.equal(t.client.status.phase, 'reconnecting');
  assert.equal(await second, false);
});

// 返事を受ける接続を保ったままのスリープ（回線は戻っていない）
const shortSleep = (t, ms) => {
  t.client.suspend('offline');
  t.client.suspend('sleeping');
  t.clock.stall(ms);
  t.client.resume('sleeping');
};

test('先の指定を待ち直しても、スリープの後に送った指定は送った時点から10秒で打ち切る', async () => {
  // 2件目の後に送る指定の数 × 打ち切りの前に届く返事の有無
  for (const later of [0, 1]) {
    for (const replied of [false, true]) {
      const name = `${later} ${replied}`;
      const t = joined({ videoId: '' });
      const results = [t.client.setVideo(VIDEO)];
      t.clock.advance(1000);
      shortSleep(t, 5000);
      results.push(t.client.setVideo(''));
      if (later) { t.clock.advance(1000); results.push(t.client.setVideo(VIDEO)); }
      if (replied) t.deliver({ type: 'video', videoId: VIDEO });
      // 2件目は6秒の時点で送ったため、16秒が期限
      t.clock.advance(later ? 8999 : 9999);
      assert.equal(t.client.status.phase, 'connected', name);
      t.clock.advance(1);
      assert.equal(t.client.status.phase, 'reconnecting', name);
      assert.deepEqual(await Promise.all(results), [replied, false, ...(later ? [false] : [])], name);
    }
  }
});

test('続けて送った指定の間にスリープを挟んでも、残った指定の期限で打ち切る', async () => {
  const t = joined({ videoId: '' });
  const first = t.client.setVideo(VIDEO);
  t.clock.advance(1000);
  const second = t.client.setVideo('');
  shortSleep(t, 5000);
  t.clock.advance(1000);
  const third = t.client.setVideo(VIDEO);
  // 3件目を送った7秒の時点で、前の2件も待ち直す
  t.clock.advance(9000);
  t.deliver({ type: 'video', videoId: VIDEO });
  t.deliver({ type: 'video', videoId: '' });
  t.clock.advance(999);
  assert.equal(t.client.status.phase, 'connected');
  t.clock.advance(1);
  assert.equal(t.client.status.phase, 'reconnecting');
  assert.deepEqual([await first, await second, await third], [true, true, false]);
});

test('戻る部屋の有無を、接続の状態で伝える', () => {
  const t = joined({ videoId: '' });
  t.client.disconnect();
  assert.equal(t.client.status.returnsToRoom, true);
  const closed = joined({ videoId: '' });
  closed.deliver({ type: 'roomClosed', reason: 'ended' });
  assert.equal(closed.client.status.returnsToRoom, false);
});

// 期限を過ぎた後の、タイマーと返事の順
const ORDERS = {
  タイマーが先: (t, videoId) => { t.clock.advance(0); t.deliver({ type: 'video', videoId }); },
  返事が先: (t, videoId) => { t.deliver({ type: 'video', videoId }); t.clock.advance(0); },
};
// スリープを挟んで、接続を作り直さない経路
const SLEEPS = {
  // オフラインの通知が残っていると、スリープからの復帰では接続を残す
  復帰後もオフライン: t => {
    t.client.suspend('offline');
    t.client.suspend('sleeping');
    t.clock.stall(60000);
    t.client.resume('sleeping');
  },
  // 復帰の通知より先に、タイマーや返事を処理する
  復帰の通知前: t => {
    t.client.suspend('sleeping');
    t.clock.stall(60000);
  },
};

test('スリープを挟んだ映像の指定は、タイマーと返事のどちらが先でも返事を受け入れる', async () => {
  for (const [sleep, rest] of Object.entries(SLEEPS)) {
    for (const [order, arrive] of Object.entries(ORDERS)) {
      const name = `${sleep} ${order}`;
      const t = joined({ videoId: '' });
      const first = t.client.setVideo(VIDEO);
      t.clock.advance(1000);
      const second = t.client.setVideo('');
      rest(t);
      arrive(t, VIDEO);
      arrive(t, '');
      assert.equal(t.client.status.phase, 'connected', name);
      assert.deepEqual([await first, await second], [true, true], name);
    }
  }
});

test('スリープの後に待ち直した指定と、後から送った指定は、返事が無ければ期限で切る', async () => {
  for (const later of [false, true]) {
    const t = joined({ videoId: '' });
    const first = t.client.setVideo(VIDEO);
    SLEEPS['復帰後もオフライン'](t);
    t.clock.advance(0);
    // スリープの後に送った指定は、送った時点から数える
    const second = later ? t.client.setVideo('') : Promise.resolve(false);
    if (later) t.deliver({ type: 'video', videoId: VIDEO });
    t.clock.advance(9999);
    assert.equal(t.client.status.phase, 'connected', String(later));
    t.clock.advance(1);
    assert.equal(t.client.status.phase, 'reconnecting', String(later));
    assert.deepEqual([await first, await second], [later, false], String(later));
  }
});

test('切断中は接続先の欄の URL、接続中と自動の再接続中は今の接続先で、案内を決める', () => {
  const { form, messages } = reflected();
  form.entered(returning, VIDEO);
  // [接続の段階, 今の接続先に戻る部屋があるか, 欄の URL に戻る部屋があるか, 案内]
  const cases = [
    ['idle', true, false, 'offline'],
    ['idle', false, true, 'returning'],
    ['error', true, false, 'offline'],
    ['error', false, true, 'returning'],
    ['connecting', true, false, 'returning'],
    ['connecting', false, true, 'offline'],
    ['reconnecting', true, false, 'returning'],
    ['reconnecting', false, true, 'offline'],
  ];
  for (const [phase, returnsToRoom, urlReturns, expected] of cases) {
    const relay = { ...outside, phase, returnsToRoom };
    assert.equal(form.status(relay, OTHER, urlReturns).message, messages[expected], `${phase} ${returnsToRoom} ${urlReturns}`);
  }
});

test('接続先を変えると、案内と、認証して部屋に入った時に送るかが、その接続先で決まる', () => {
  const NEW_ROOM = 'ABCDEFGHIJKLMNOPQRSTUV';
  // [欄の URL, 切断中の案内, 認証して部屋に入った時に送るか]
  const cases = [
    ['https://relay.example.test', 'returning', false],
    ['wss://relay.example.test/', 'returning', false],
    ['https://other.example.test', 'offline', true],
    ['https://relay.example.test:8443', 'offline', true],
  ];
  for (const [url, expected, send] of cases) {
    const t = joined({ videoId: '' });
    const { form, messages } = createForm();
    form.entered(t.client.status, '');
    form.edited(true);
    t.client.disconnect();
    form.entered(t.client.status, VIDEO);
    const { endpoint } = parseRelayUrl(url);
    const message = () => form.status(t.client.status, VIDEO, t.client.returnsTo(endpoint)).message;
    assert.equal(message(), messages[expected], url);

    t.client.connect({ endpoint, key: 'k'.repeat(32) });
    t.deliver({ type: 'authenticated' });
    const rejoins = expected === 'returning';
    assert.equal(t.sent.at(-1).type, rejoins ? 'joinRoom' : 'createRoom', url);
    const roomId = rejoins ? ROOM : NEW_ROOM;
    t.deliver({ type: 'room', roomId, viewerUrl: `https://live.example.test/r/${roomId}`, reactionsEnabled: true, videoId: '' });
    assert.equal(form.entered(t.client.status, VIDEO), send, url);
    assert.equal(message(), messages.pending, url);
  }
});

test('別の接続先の試行に失敗した後も、欄を部屋の接続先へ戻せば、戻る案内にする', () => {
  const t = joined({ videoId: '' });
  t.client.disconnect();
  t.client.connect({ endpoint: parseRelayUrl('https://other.example.test').endpoint, key: 'k'.repeat(32) });
  t.client.disconnect();
  assert.equal(t.client.status.returnsToRoom, false);
  assert.equal(t.client.returnsTo(parseRelayUrl('https://relay.example.test').endpoint), true);
});

test('部屋の外とサーバー未対応の案内は、前の形式の誤りより先に出す', () => {
  const { form, messages } = createForm();
  form.invalid(form.sending('x'));
  assert.equal(form.status(inside(null), 'x').message, messages.unsupported);
  assert.equal(form.status(outside, 'x').message, messages.offline);
  assert.equal(form.status({ ...outside, canCreateRoom: true }, 'x').message, messages.roomless);
  assert.equal(form.status(inside(), 'x').message, messages.format);
});

test('欄の状態ごとの文を返す', () => {
  const { form, messages } = createForm();
  const message = (relay, value) => form.status(relay, value).message;
  assert.equal(message(outside, ''), messages.offline);
  form.entered(inside(), '');
  assert.equal(message(inside(), ''), messages.unspecified);
  assert.equal(message(inside(), VIDEO), messages.pending);
  form.applied(form.sending(` ${VIDEO} `), VIDEO);
  assert.equal(message(inside(VIDEO), VIDEO), messages.applied);
  assert.equal(message(inside(VIDEO), ''), messages.pending);
  form.applied(form.sending(''), '');
  assert.equal(message(inside(), ''), messages.cleared);
  form.invalid(form.sending('x'));
  assert.equal(message(inside(), 'x'), messages.format);
  form.edited(true);
  assert.equal(message(inside(), 'xy'), messages.pending);
  assert.equal(message(inside(null), ''), messages.unsupported);
});

test('配信 URL の欄の値を写せるのは、空で未編集の場合だけ', () => {
  const { form } = createForm();
  assert.equal(form.canPrefill(''), true);
  assert.equal(form.canPrefill(VIDEO), false);
  form.edited(false);
  assert.equal(form.canPrefill(''), false);
});

test('コメントを外した指定だけ、前の映像、切り替え先の順に結果の文の後ろに足す', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/viewer-video-form.js'), 'utf8'), { window });
  const { messages } = window.viewerVideoForm;
  assert.equal(messages.removed, '前の映像のコメントは、一覧と配信画面から外しました。');
  for (const [value, result] of [[VIDEO, messages.applied], ['', messages.cleared]]) {
    for (const [removed, replaced] of [[true, true], [true, false], [false, true], [false, false]]) {
      const form = window.viewerVideoForm.create();
      const relay = { phase: 'connected', inRoom: true, videoId: value, viewerUrl: VIEWER_URL, canCreateRoom: false, returnsToRoom: true };
      form.entered(relay, value);
      form.applied(form.sending(value), value, { removed, replaced });
      const notes = `${removed ? messages.removed : ''}${replaced ? messages.replaced : ''}`;
      assert.equal(form.status(relay, value, true).message, `${result}${notes}`);
    }
  }
});
