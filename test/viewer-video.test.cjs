const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { RelayClient } = require('../src/relay-client.cjs');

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
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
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
  form.applied(VIDEO, VIDEO);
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
  form.sending();
  assert.equal(form.status(inside(), VIDEO).message, messages.sending);
  form.failed();
  assert.equal(form.status(inside(), VIDEO).message, messages.failed);
  assert.equal(form.status(outside, VIDEO).message, messages.offline);
  form.entered(outside, VIDEO);
  assert.equal(form.entered(inside(), VIDEO), true);
  form.sending();
  form.applied(VIDEO, VIDEO);
  assert.equal(form.status(inside(VIDEO), VIDEO).message, messages.applied);
  form.entered(outside, VIDEO);
  assert.equal(form.entered(inside(VIDEO), VIDEO), false);
});

test('部屋の外とサーバー未対応の案内は、前の形式の誤りより先に出す', () => {
  const { form, messages } = createForm();
  form.invalid();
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
  form.applied(` ${VIDEO} `, VIDEO);
  assert.equal(message(inside(VIDEO), VIDEO), messages.applied);
  assert.equal(message(inside(VIDEO), ''), messages.pending);
  form.applied('', '');
  assert.equal(message(inside(), ''), messages.cleared);
  form.invalid();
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
