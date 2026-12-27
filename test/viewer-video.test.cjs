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
  const client = new RelayClient({ WebSocketImpl: FakeSocket, clock: { now: () => 0, setTimeout: () => 1, clearTimeout: () => {} } });
  const deliver = message => socket.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }));
  client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) });
  deliver({ type: 'authenticated' });
  deliver({ type: 'room', roomId: ROOM, viewerUrl: VIEWER_URL, reactionsEnabled: true, ...room });
  return { client, sent, deliver, videos: () => sent.filter(message => message.type === 'setVideo') };
}

test('部屋の応答の videoId を持ち、指定した動画を送る', () => {
  const t = joined({ videoId: '' });
  assert.equal(t.client.status.inRoom, true);
  assert.equal(t.client.status.videoId, '');
  assert.equal(t.client.setVideo(VIDEO), true);
  assert.equal(t.client.status.videoId, VIDEO);
  assert.equal(t.client.setVideo(''), true);
  assert.deepEqual(t.videos(), [{ type: 'setVideo', videoId: VIDEO }, { type: 'setVideo', videoId: '' }]);
});

test('videoId を返さない中継サーバーと、部屋の外では送らない', () => {
  const old = joined();
  assert.equal(old.client.status.videoId, null);
  assert.equal(old.client.setVideo(VIDEO), false);

  const closed = joined({ videoId: VIDEO });
  closed.deliver({ type: 'roomClosed', reason: 'ended' });
  assert.equal(closed.client.status.videoId, null);
  assert.equal(closed.client.setVideo(VIDEO), false);

  const disconnected = joined({ videoId: VIDEO });
  disconnected.client.disconnect();
  assert.equal(disconnected.client.setVideo(VIDEO), false);

  const invalid = joined({ videoId: '' });
  assert.equal(invalid.client.setVideo('https://youtu.be/x'), false);
  assert.deepEqual([...old.videos(), ...closed.videos(), ...disconnected.videos(), ...invalid.videos()], []);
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
