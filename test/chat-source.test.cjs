// 中継サーバーからのチャットの受け取り、削除の反映、直接取得との重複
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CommentList } = require('../src/comment-list.cjs');
const { CommentPlayback } = require('../src/comment-playback.cjs');
const { RelayClient } = require('../src/relay-client.cjs');
const { avatarUrl, relayComments, relayRemovals } = require('../src/relay-chat.cjs');
const { authorKey } = require('../src/author-key.cjs');
const serverAuthorKey = require('../server/src/chat/author-key.cjs').authorKey;
const { avatarUrl: serverAvatarUrl } = require('../server/src/chat/chat-items.cjs');
const { YouTubeChat } = require('../src/youtube.cjs');
const { DirectChat, RELAY_SOURCE } = require('../src/direct-chat.cjs');
const { selectStreamComments } = require('../src/chat-stream.cjs');

const AT = Date.parse('2026-01-01T00:00:00Z');
const comment = (id, { key = 'author', seconds = 0 } = {}) => ({
  id: `youtube:${id}`, author: id, text: id, source: 'youtube', authorKey: key, timestamp: new Date(AT + seconds * 1000).toISOString(),
});

function createList() {
  let now = AT;
  const timers = [];
  const playback = new CommentPlayback({ onChange() {}, now: () => now, schedule: fn => timers.push(fn), cancel() {}, delaySeconds: 0 });
  return { playback, list: new CommentList({ playback, now: () => now }) };
}
const ids = list => list.comments.map(c => c.id.slice('youtube:'.length));

test('削除されたコメントは、一覧・表示中・自動表示の待ち行列・ストリームから消え、再び追加できない', () => {
  const { playback, list } = createList();
  for (const id of ['a', 'b', 'c']) list.add(comment(id));
  assert.equal(playback.selected.id, 'youtube:a');
  const stream = () => selectStreamComments(list.comments, { enabled: true, count: 10 }, 0, AT).map(c => c.id);

  // 表示中と、待機中を消す
  list.remove({ ids: ['a', 'b'] });
  assert.deepEqual(ids(list), ['c']);
  assert.equal(playback.selected.id, 'youtube:c');
  assert.equal(playback.comments.has('youtube:b'), false);
  assert.deepEqual(stream(), ['youtube:c']);
  assert.deepEqual(list.removedIds, ['youtube:a', 'youtube:b']);
  list.add(comment('a'));
  list.add(comment('b'));
  assert.deepEqual(ids(list), ['c']);

  // 手動で固定表示中のコメントも消える
  playback.setEnabled(false);
  playback.select('youtube:c');
  list.remove({ ids: ['c'] });
  assert.equal(playback.selected, null);
  assert.deepEqual(ids(list), []);
});

test('届く前に削除を知ったコメントは、後から届いても出さない', () => {
  const { list } = createList();
  list.remove({ ids: ['late'] });
  list.add(comment('late'));
  assert.deepEqual(ids(list), []);
});

test('追放された投稿者の、追放より前のコメントを消す', () => {
  const { playback, list } = createList();
  list.add(comment('a1', { key: 'bad', seconds: 1 }));
  list.add(comment('b1', { key: 'good', seconds: 2 }));
  list.add(comment('a2', { key: 'bad', seconds: 3 }));
  list.remove({ authors: [{ by: 'bad', before: AT + 10000 }] });
  assert.deepEqual(ids(list), ['b1']);
  assert.equal(playback.selected.id, 'youtube:b1');
  list.add(comment('a1', { key: 'bad', seconds: 1 }));
  list.add(comment('a3', { key: 'bad', seconds: 5 }));
  list.add(comment('a4', { key: 'bad', seconds: 20 }));
  assert.deepEqual(ids(list), ['b1', 'a4']);
  // 投稿者の目印が無いコメントは、追放の対象にしない
  list.remove({ authors: [{ by: '', before: AT + 10000 }] });
  list.add({ ...comment('m', { seconds: 1 }), authorKey: undefined });
  assert.equal(ids(list).includes('m'), true);
});

test('直接取得と中継で同じ ID になり、二重に出ない', async () => {
  const { list } = createList();
  const chat = new YouTubeChat({
    onComment: c => list.add(c), onStatus() {}, schedule: () => 1, cancel() {},
    fetchImpl: async url => ({ ok: true, json: async () => url.pathname.endsWith('/videos')
      ? { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] }
      : { items: [{ id: 'one', snippet: { type: 'textMessageEvent', hasDisplayContent: true, displayMessage: '本文', publishedAt: '2026-01-01T00:00:00Z', authorChannelId: 'UC-a' } }] } }),
  });
  await chat.connect({ url: 'abcdefghijk', key: 'test-key' });
  chat.disconnect();
  relayComments([{ id: 'one', name: 'x', text: '本文', avatar: '', by: serverAuthorKey('UC-a'), at: AT }]).forEach(c => list.add(c));
  assert.equal(list.comments.length, 1);
  assert.equal(list.comments[0].authorKey, serverAuthorKey('UC-a'));
});

test('直接取得でも、削除・追放・終了を反映する', async () => {
  const { list } = createList();
  const pages = [
    { items: [
      { id: 'a', snippet: { type: 'textMessageEvent', hasDisplayContent: true, displayMessage: 'a', publishedAt: '2026-01-01T00:00:00Z', authorChannelId: 'UC-a' } },
      { id: 'b', snippet: { type: 'textMessageEvent', hasDisplayContent: true, displayMessage: 'b', publishedAt: '2026-01-01T00:00:00Z', authorChannelId: 'UC-b' } },
      { id: 'c', snippet: { type: 'textMessageEvent', hasDisplayContent: true, displayMessage: 'c', publishedAt: '2026-01-01T00:00:00Z', authorChannelId: 'UC-c' } },
    ] },
    { items: [
      { id: 'event', snippet: { type: 'messageDeletedEvent', messageDeletedDetails: { deletedMessageId: 'a' } } },
      { id: 'b', snippet: { type: 'tombstone' } },
      { id: 'ban', snippet: { type: 'userBannedEvent', publishedAt: '2026-01-01T00:00:10Z', userBannedDetails: { bannedUserDetails: { channelId: 'UC-c' } } } },
      { id: 'end', snippet: { type: 'chatEndedEvent' } },
    ] },
  ];
  let next;
  const chat = new YouTubeChat({
    onComment: c => list.add(c), onRemove: change => list.remove(change), onStatus() {}, schedule: fn => { next = fn; return 1; }, cancel() {},
    fetchImpl: async url => ({ ok: true, json: async () => url.pathname.endsWith('/videos')
      ? { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] } : pages.shift() }),
  });
  await chat.connect({ url: 'abcdefghijk', key: 'test-key' });
  assert.equal(list.comments.length, 3);
  await next();
  assert.equal(list.comments.length, 0);
  assert.equal(chat.status.message, 'ライブ配信が終了しました。');
});

test('中継から届いた値は、型・長さ・アイコンの取得先を確かめる', () => {
  const item = { id: 'ok', name: 'n'.repeat(100), text: '😀'.repeat(600), avatar: 'https://example.com/a', by: 'x y', at: AT };
  const [got, ...rest] = relayComments([item, null, { ...item, id: 'bad id' }, { ...item, id: 'e', text: '' }, { ...item, id: 't', at: 'now' }, { ...item, id: 'h', at: 1e20 }]);
  assert.equal(rest.length, 0);
  assert.equal(got.id, 'youtube:ok');
  assert.equal(got.author.length, 60);
  assert.equal(Array.from(got.text).length, 500);
  assert.equal(got.avatarUrl, '');
  assert.equal(got.authorKey, '');
  for (const url of ['https://yt3.ggpht.com/a', 'https://lh3.googleusercontent.com/a', 'https://ggpht.com.evil.example/a', 'http://yt3.ggpht.com/a', 'javascript:alert(1)']) {
    assert.equal(avatarUrl(url), serverAvatarUrl(url), url);
  }
  assert.deepEqual(relayRemovals({ ids: ['a', 1, 'b c'], authors: [{ by: 'k', before: 1 }, { by: 'k' }, null] }), { ids: ['a'], authors: [{ by: 'k', before: 1 }] });
  assert.deepEqual(relayRemovals({}), { ids: [], authors: [] });
});

test('投稿者の目印は中継サーバーと同じで、チャンネル ID を含まない', () => {
  for (const id of ['UC-abc', '', null]) assert.equal(authorKey(id), serverAuthorKey(id));
  assert.equal(authorKey('UC-abc').includes('UC-abc'), false);
});

function createRelay() {
  const sockets = [];
  class FakeSocket extends EventTarget {
    constructor() { super(); Object.assign(this, { readyState: 0, sent: [] }); sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    terminate() { this.readyState = 3; }
    deliver(message) {
      this.readyState = 1;
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }));
    }
  }
  const received = [];
  const removed = [];
  const client = new RelayClient({
    WebSocketImpl: FakeSocket, clock: { now: () => 0, setTimeout: () => 1, clearTimeout() {} },
    onChat: comments => received.push(...comments), onChatRemove: change => removed.push(change),
  });
  client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) });
  return { client, socket: sockets[0], received, removed };
}

test('チャットに対応した中継サーバーにだけ、受け取りを希望する（新旧の組み合わせ）', () => {
  const current = createRelay();
  current.socket.deliver({ type: 'authenticated', chat: true });
  assert.deepEqual(current.socket.sent.map(m => m.type), ['subscribeChat', 'createRoom']);
  assert.equal(current.client.status.chatSupported, true);

  for (const chat of [undefined, false, 'true']) {
    const old = createRelay();
    old.socket.deliver({ type: 'authenticated', chat });
    assert.deepEqual(old.socket.sent.map(m => m.type), ['createRoom']);
    assert.equal(old.client.status.chatSupported, false);
  }
});

test('チャットのメッセージを受け取り、切断すると対応の表示を戻す', () => {
  const t = createRelay();
  t.socket.deliver({ type: 'chat', items: [{ id: 'early', name: 'a', text: 'b', at: AT }] });
  assert.equal(t.received.length, 0);
  t.socket.deliver({ type: 'authenticated', chat: true });
  t.socket.deliver({ type: 'chatStatus', status: 'quota' });
  t.socket.deliver({ type: 'chatStatus', status: '<b>' });
  assert.equal(t.client.status.chatStatus, 'quota');
  t.socket.deliver({ type: 'chat', items: [{ id: 'one', name: 'a', text: 'b', at: AT }] });
  t.socket.deliver({ type: 'chatRemove', ids: ['one'], authors: [] });
  assert.deepEqual(t.received.map(c => c.id), ['youtube:one']);
  assert.deepEqual(t.removed, [{ ids: ['one'], authors: [] }]);
  t.client.disconnect();
  assert.equal(t.client.status.chatSupported, false);
  assert.equal(t.client.status.chatStatus, null);
});

function createDirect() {
  const state = { relay: false, calls: [] };
  const youtube = {
    status: { phase: 'idle' },
    async connect(options) { state.calls.push(options); this.status = { phase: 'connected' }; },
    disconnect() { state.calls.push('disconnect'); this.status = { phase: 'idle' }; },
  };
  return { state, youtube, direct: new DirectChat({ youtube, relayActive: () => state.relay }) };
}

test('中継がチャットを配る間は直接取得を止めて開始も断り、切断しても自動では始めない', async () => {
  const t = createDirect();
  assert.deepEqual(await t.direct.connect(async () => 'options'), { ok: true });
  t.direct.sync();
  assert.equal(t.youtube.status.phase, 'connected');

  t.state.relay = true;
  t.direct.sync();
  assert.equal(t.youtube.status.phase, 'idle');
  assert.deepEqual(await t.direct.connect(async () => assert.fail('準備しない')), { ok: false, error: RELAY_SOURCE });

  t.state.relay = false;
  t.direct.sync();
  assert.deepEqual(t.state.calls, ['options', 'disconnect']);
  assert.deepEqual(await t.direct.connect(async () => 'again'), { ok: true });
});

test('接続の準備中に中継がチャットを配り始めたら、直接取得を始めない', async () => {
  const t = createDirect();
  let release;
  const pending = t.direct.connect(() => new Promise(resolve => { release = resolve; }));
  t.state.relay = true;
  t.direct.sync();
  release('options');
  assert.equal((await pending).ok, false);
  assert.deepEqual(t.state.calls, ['disconnect']);
});
