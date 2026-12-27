// 視聴者ページのチャットの状態と文。一覧の画面操作は test/viewer-smoke.cjs で確かめる
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createFakeClock } = require('./helpers.cjs');
const { AT, CASES, CURRENT } = require('./chat-remove-cases.cjs');

const window = {};
for (const file of ['connection.js', 'view-state.js']) {
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/viewer', file), 'utf8'), { window });
}
const { ViewerConnection, viewerState } = window;
const idle = { limited: false, notice: false };
const END = '配信は終了しました。コメントとリアクションの受付も終了しています。';

function view(connection, hasMessages = false) {
  const state = { phase: 'connected', everConnected: true, enabled: true, chatStatus: 'active', closeReason: '', ...connection };
  const { pill, band, buttons, line, empty } = viewerState(state, idle, hasMessages);
  return { pill: pill.text, band: band.text.join(''), buttons, line: line.join(''), empty: empty.join('') };
}

test('コメントが無い理由ごとに、違う文を出す', () => {
  const messages = ['disabled', 'none', 'waiting', 'active', 'quota', 'error', 'unavailable'].map((chatStatus) => view({ chatStatus }).empty);
  assert.equal(new Set(messages).size, messages.length);
  assert.ok(messages.every((message) => message.length > 0));
  assert.equal(view({ phase: 'connecting', chatStatus: null }).empty, 'チャットを確認しています…');
  assert.equal(view({ phase: 'reconnecting' }).empty, '');
});

test('チャットの状態ごとに、状態の表示を切り替える', () => {
  for (const [chatStatus, text, tone] of [
    ['active', '受信中', 'active'], [null, '受信中', 'active'], ['quota', '取得停止', 'warning'], ['unavailable', '取得停止', 'warning'],
    ['error', '再試行中', 'warning'], ['disabled', '接続中', 'idle'], ['none', '配信待ち', 'idle'], ['waiting', '配信待ち', 'idle'],
    ['ended', '配信終了', 'idle'],
  ]) {
    const state = { phase: 'connected', everConnected: true, enabled: true, chatStatus, closeReason: '' };
    assert.deepEqual({ ...viewerState(state, idle).pill }, { text, tone }, String(chatStatus));
  }
  // 接続の状態が「接続中」でなければ、チャットの状態で上書きしない
  assert.equal(view({ phase: 'reconnecting', chatStatus: 'quota' }).pill, '再接続中');
});

test('YouTube へのリンクは、動画があり、このページで読めない場合だけ、1か所に出す', () => {
  const link = (connection, hasMessages = false) => {
    const state = { phase: 'connected', everConnected: true, enabled: true, chatStatus: 'quota', closeReason: '', videoId: 'dQw4w9WgXcQ', ...connection };
    const found = viewerState(state, idle, hasMessages).link;
    return found && { ...found };
  };
  const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  for (const chatStatus of ['disabled', 'quota', 'unavailable']) {
    assert.deepEqual(link({ chatStatus }), { place: 'empty', url });
    assert.deepEqual(link({ chatStatus }, true), { place: 'band', url });
  }
  assert.deepEqual(link({ phase: 'closed', closeReason: 'max_lifetime' }), { place: 'band', url });
  for (const chatStatus of ['none', 'waiting', 'active', 'error', 'ended', null]) assert.equal(link({ chatStatus }), null, String(chatStatus));
  assert.equal(link({ phase: 'closed', closeReason: 'ended' }), null);
  assert.equal(link({ phase: 'reconnecting' }), null);
  // 動画 ID は、形を確かめてから URL にする
  for (const videoId of [null, '', 'short', 'dQw4w9WgXcQx', 'dQw4w9WgXc&', 'javascript:1']) assert.equal(link({ videoId }), null, String(videoId));
});

test('コメントがある間は、新しい分が届かない理由を帯に出す', () => {
  assert.equal(view({}, true).band, '');
  assert.equal(view({}, true).empty, '');
  for (const chatStatus of ['disabled', 'quota', 'error', 'unavailable']) {
    assert.notEqual(view({ chatStatus }, true).band, '', chatStatus);
  }
  // 接続の問題は、チャットの問題より先に出す
  assert.match(view({ phase: 'reconnecting', chatStatus: 'quota' }, true).band, /接続が切れました/);
});

test('配信の終了と、配信者がルームを終えた場合は同じ文。ほかの理由で閉じた場合は、配信が続く可能性を伝える', () => {
  for (const connection of [{ chatStatus: 'ended' }, { phase: 'closed', closeReason: 'ended' }, { phase: 'closed', chatStatus: 'ended' }]) {
    const result = view(connection, true);
    assert.equal(result.band, END);
    assert.equal(result.pill, '配信終了');
    assert.equal(result.buttons, 'off');
    assert.equal(result.line, '');
  }
  for (const closeReason of ['broadcaster_timeout', 'max_lifetime', 'server_shutdown', '']) {
    const result = view({ phase: 'closed', closeReason }, true);
    assert.notEqual(result.band, END);
    assert.equal(result.pill, '受付終了');
    assert.match(result.band, /配信が続いている場合は/);
  }
});

function connect() {
  const sockets = [];
  class FakeSocket extends EventTarget {
    constructor() { super(); this.readyState = 0; sockets.push(this); }
    close() { this.readyState = 3; }
    deliver(message) {
      this.readyState = 1;
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }));
    }
  }
  const changes = [];
  const connection = new ViewerConnection({
    url: 'wss://relay.example.test/ws/rooms/x', WebSocketImpl: FakeSocket, clock: createFakeClock(), onChat: (change) => changes.push(change),
  });
  connection.start();
  return { connection, socket: sockets[0], changes };
}

test('チャットの状態と一覧の変更を受け取り、形が違う項目は捨てる', () => {
  const t = connect();
  const item = { id: 'a', name: 'n', text: 't', avatar: '', by: 'k', at: 1 };
  t.socket.deliver({ type: 'chatStatus', status: 'waiting' });
  t.socket.deliver({ type: 'chatStatus', status: 'bogus' });
  assert.equal(t.connection.state.chatStatus, 'waiting');
  t.socket.deliver({ type: 'chat', videoId: CURRENT, reset: true, items: [item, null, { ...item, id: 1 }, { ...item, at: 'x' }] });
  t.socket.deliver({ type: 'chatRemove', videoId: CURRENT, ids: ['a', 2], authors: [{ by: 'k', before: 1 }, { by: 1 }] });
  t.socket.deliver({ type: 'chat', items: 'x' });
  assert.deepEqual(JSON.parse(JSON.stringify(t.changes)), [
    { type: 'chat', reset: true, items: [item] },
    { type: 'chatRemove', ids: ['a'], authors: [{ by: 'k', before: 1 }] },
  ]);
});

test('閉じた理由を、通知と切断の理由から覚える', () => {
  const notified = connect();
  notified.socket.deliver({ type: 'roomClosed', reason: 'ended' });
  assert.equal(notified.connection.state.closeReason, 'ended');

  const closed = connect();
  closed.socket.dispatchEvent(Object.assign(new Event('close'), { code: 4000, reason: 'max_lifetime' }));
  assert.equal(closed.connection.state.closeReason, 'max_lifetime');
});

test('chatRemove は、決めた形で表示中の動画の分だけを反映する', () => {
  for (const { name, message, viewer } of CASES) {
    const t = connect();
    const items = [['a', 'k'], ['b', 'j']].map(([id, by]) => ({ id, name: id, text: id, avatar: '', by, at: AT }));
    t.socket.deliver({ type: 'chat', videoId: CURRENT, reset: true, items });
    t.socket.deliver(message);
    // chat-list.js と同じ意味で、一覧の変更を反映する
    let list = [];
    for (const change of t.changes) {
      if (change.type === 'chat') list = [...(change.reset ? [] : list), ...change.items];
      else list = list.filter((item) => !change.ids.includes(item.id) && !change.authors.some((ban) => ban.by === item.by && item.at <= ban.before));
    }
    assert.deepEqual(list.map((item) => item.id), viewer, name);
  }
});

test('削除と追放をすべて受け取れた場合（roomClosed）のほかは、受け取りをやめる時に一覧を捨てる', () => {
  const drop = (code) => (t) => t.socket.dispatchEvent(Object.assign(new Event('close'), { code }));
  const notify = (t) => t.socket.deliver({ type: 'roomClosed', reason: 'ended' });
  const table = {
    'roomClosed の後の切断': [[notify, drop(4000)], false],
    'roomClosed が届かない終了': [[drop(4000)], true],
    '接続し直した先にルームが無い': [[drop(4404)], true],
    取り決めの不一致: [[drop(4400)], true],
    自動の再接続を待つ間: [[drop(1006)], false],
  };
  for (const [name, [steps, cleared]] of Object.entries(table)) {
    const t = connect();
    t.socket.deliver({ type: 'reactionsEnabled', enabled: true });
    for (const step of steps) step(t);
    assert.deepEqual(JSON.parse(JSON.stringify(t.changes)), cleared ? [{ type: 'chat', reset: true, items: [] }] : [], name);
  }
});
