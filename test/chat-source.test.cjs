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
const { createStream } = require('../src/chat-stream.cjs');
const { DirectChat, RELAY_SOURCE } = require('../src/direct-chat.cjs');
const { selectStreamComments } = require('../src/chat-stream.cjs');

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { CASES, CURRENT, OTHER: OTHER_CASE } = require('../server/test/chat-remove-cases.cjs');

const AT = Date.parse('2026-01-01T00:00:00Z');
const VIDEO = 'abcdefghijk';
const comment = (id, { key = 'author', seconds = 0, videoId = VIDEO } = {}) => ({
  id: `youtube:${id}`, videoId, author: id, text: id, source: 'youtube', authorKey: key, timestamp: new Date(AT + seconds * 1000).toISOString(),
});

function createList() {
  let now = AT;
  const timers = [];
  const playback = new CommentPlayback({ onChange() {}, now: () => now, schedule: fn => timers.push(fn), cancel() {}, delaySeconds: 0 });
  return { playback, list: new CommentList({ playback, now: () => now }) };
}
const ids = list => list.comments.map(c => c.id.slice('youtube:'.length));
// コメントを区別する値（動画とコメント ID の組）
const key = (id, videoId = VIDEO) => `${videoId}\nyoutube:${id}`;

test('削除されたコメントは、一覧・表示中・自動表示の待ち行列・ストリームから消え、再び追加できない', () => {
  const { playback, list } = createList();
  for (const id of ['a', 'b', 'c']) list.add(comment(id));
  assert.equal(playback.selected.id, 'youtube:a');
  const stream = () => selectStreamComments(list.comments, { enabled: true, count: 10 }, 0, AT).map(c => c.id);

  // 表示中と、待機中を消す
  list.remove({ videoId: VIDEO, ids: ['a', 'b'] });
  assert.deepEqual(ids(list), ['c']);
  assert.equal(playback.selected.id, 'youtube:c');
  assert.equal(playback.comments.has(key('b')), false);
  assert.deepEqual(stream(), ['youtube:c']);
  assert.deepEqual(list.takeCleared(), [key('a'), key('b')]);
  assert.deepEqual(list.takeCleared(), []);
  list.add(comment('a'));
  list.add(comment('b'));
  assert.deepEqual(ids(list), ['c']);

  // 手動で固定表示中のコメントも消える
  playback.setEnabled(false);
  playback.select(key('c'));
  list.remove({ videoId: VIDEO, ids: ['c'] });
  assert.equal(playback.selected, null);
  assert.deepEqual(ids(list), []);
});

test('届く前に削除を知ったコメントは、後から届いても出さない', () => {
  const { list } = createList();
  list.remove({ videoId: VIDEO, ids: ['late'] });
  list.add(comment('late'));
  assert.deepEqual(ids(list), []);
});

test('追放された投稿者の、追放より前のコメントを消す', () => {
  const { playback, list } = createList();
  list.add(comment('a1', { key: 'bad', seconds: 1 }));
  list.add(comment('b1', { key: 'good', seconds: 2 }));
  list.add(comment('a2', { key: 'bad', seconds: 3 }));
  list.remove({ videoId: VIDEO, authors: [{ by: 'bad', before: AT + 10000 }] });
  assert.deepEqual(ids(list), ['b1']);
  assert.equal(playback.selected.id, 'youtube:b1');
  list.add(comment('a1', { key: 'bad', seconds: 1 }));
  list.add(comment('a3', { key: 'bad', seconds: 5 }));
  list.add(comment('a4', { key: 'bad', seconds: 20 }));
  assert.deepEqual(ids(list), ['b1', 'a4']);
  // 投稿者の目印が無いコメントは、追放の対象にしない
  list.remove({ videoId: VIDEO, authors: [{ by: '', before: AT + 10000 }] });
  list.add({ ...comment('m', { seconds: 1 }), authorKey: undefined });
  assert.equal(ids(list).includes('m'), true);
});

test('追放は動画と投稿者の組に適用し、同じ動画は取得元を切り替えても続け、別の動画には適用しない', async () => {
  const OTHER = 'zyxwvutsrqp';
  const publishedAt = '2026-01-01T00:00:00Z';
  const item = id => ({ id, name: id, text: id, avatar: '', by: serverAuthorKey('UC-a'), at: AT });
  const message = id => ({ id, snippet: { type: 'textMessageEvent', hasDisplayContent: true, displayMessage: id, publishedAt, authorChannelId: 'UC-a' } });
  const ban = { id: 'ban', snippet: { type: 'userBannedEvent', publishedAt: '2026-01-01T00:00:10Z', userBannedDetails: { bannedUserDetails: { channelId: 'UC-a' } } } };

  for (const source of ['direct', 'relay']) {
    const { list } = createList();
    relayComments({ videoId: OTHER, items: [item('other-before')] }).forEach(c => list.add(c));
    let pages = [];
    const chat = new YouTubeChat({
      onComment: c => list.add(c), onRemove: change => list.remove(change), onStatus() {}, schedule: () => 1, cancel() {},
      fetchImpl: async url => ({ ok: true, json: async () => url.pathname.endsWith('/videos')
        ? { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] } : { items: pages.shift() ?? [] } }),
    });
    if (source === 'direct') {
      pages = [[message('a'), ban]];
      await chat.connect({ url: VIDEO, key: 'test-key' });
      chat.disconnect();
    } else {
      relayComments({ videoId: VIDEO, items: [item('a')] }).forEach(c => list.add(c));
      list.remove(relayRemovals({ videoId: VIDEO, ids: [], authors: [{ by: serverAuthorKey('UC-a'), before: AT + 10000 }] }));
    }
    assert.deepEqual(ids(list), ['other-before'], source);

    // 同じ動画は、もう一方の取得元から届いても出さない
    pages = [[message('same-direct')]];
    await chat.connect({ url: VIDEO, key: 'test-key' });
    chat.disconnect();
    relayComments({ videoId: VIDEO, items: [item('same-relay')] }).forEach(c => list.add(c));
    assert.deepEqual(ids(list), ['other-before'], source);

    // 別の動画は、どちらの取得元でも出す
    pages = [[message('other-direct')]];
    await chat.connect({ url: OTHER, key: 'test-key' });
    chat.disconnect();
    relayComments({ videoId: OTHER, items: [item('other-relay')] }).forEach(c => list.add(c));
    assert.deepEqual(ids(list).sort(), ['other-before', 'other-direct', 'other-relay'], source);
  }
});

test('件数の上限で一覧から外れた固定表示のコメントも、削除と追放で消す', () => {
  for (const change of [{ ids: ['old'] }, { authors: [{ by: 'bad', before: AT + 1000 }] }]) {
    const { playback, list } = createList();
    playback.setEnabled(false);
    list.add(comment('old', { key: 'bad' }));
    playback.select(key('old'));
    for (let i = 0; i < 500; i++) list.add(comment(`n${i}`, { seconds: 10 }));
    assert.equal(list.comments.some(c => c.id === 'youtube:old'), false);
    assert.equal(playback.selected.id, 'youtube:old');

    list.remove({ videoId: VIDEO, ...change });
    assert.equal(playback.selected, null);
    assert.ok(list.takeCleared().includes(key('old')));
    // 削除の記録が後から増えても、再び出さない
    list.add(comment('old', { key: 'bad' }));
    assert.equal(list.comments.some(c => c.id === 'youtube:old'), false);
  }
});

test('確かめられなくなったコメントは一覧と表示から外し、消した記録には残さない', () => {
  const { playback, list } = createList();
  list.add(comment('relay'));
  list.add(comment('direct', { videoId: 'zyxwvutsrqp' }));
  assert.equal(playback.selected.id, 'youtube:relay');
  list.apply({ videoIds: [VIDEO] });
  assert.deepEqual(ids(list), ['direct']);
  assert.notEqual(playback.selected?.id, 'youtube:relay');
  assert.deepEqual(list.takeCleared(), [key('relay')]);
  list.add(comment('relay'));
  assert.deepEqual(ids(list).sort(), ['direct', 'relay']);
});

test('別の動画に同じ ID のコメントがあっても、画面の削除は動画と ID の組で判定する', () => {
  const OTHER = 'zyxwvutsrqp';
  const { list } = createList();
  list.add(comment('same', { videoId: OTHER }));
  list.remove({ videoId: VIDEO, ids: ['same'] });
  const clearedKeys = [key('same')];

  // 一覧・プレビュー・配信画面で使う消え方の判定
  const window = { matchMedia: () => ({ matches: true }) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/comment-transition.js'), 'utf8'), { window });
  let shown;
  const transition = window.commentTransition.create({ element: {}, onContent: c => { shown = c?.videoId ?? null; } });
  const show = (videoId, blockedComments = []) => {
    transition.update({ id: 'youtube:same', videoId }, { blockedComments, clearedKeys });
    return shown;
  };
  assert.equal(show(OTHER), OTHER);
  assert.equal(show(VIDEO), null);
  assert.equal(show(OTHER, [{ id: 'youtube:same', videoId: VIDEO }]), OTHER);
  assert.equal(show(OTHER, [{ id: 'youtube:same', videoId: OTHER }]), null);
});

test('chatRemove は、決めた形だけを反映する', () => {
  for (const { name, message, mac } of CASES) {
    const { list } = createList();
    const t = createRelay({ onChat: comments => comments.forEach(c => list.add(c)), onChatRemove: change => list.apply(change) });
    t.socket.deliver({ type: 'authenticated', chat: true });
    enterRoom(t.socket);
    const relayed = { a: 'k', b: 'j' };
    t.socket.deliver({ type: 'chat', videoId: CURRENT, items: Object.entries(relayed).map(([id, by]) => ({ id, name: id, text: id, by, at: AT })) });
    list.add(comment('d', { key: 'j', videoId: CURRENT }));
    list.add(comment('c', { key: 'k', videoId: OTHER_CASE }));
    t.socket.deliver(message);
    assert.deepEqual(ids(list).sort(), mac, name);
  }
});

test('個別の削除は、指定した動画のコメントだけに適用する', () => {
  const OTHER = 'zyxwvutsrqp';
  const { list } = createList();
  list.add(comment('same', { videoId: OTHER }));
  list.remove({ videoId: VIDEO, ids: ['same', 'later'] });
  assert.deepEqual(ids(list), ['same']);
  list.add(comment('later', { videoId: OTHER }));
  list.add(comment('later'));
  assert.deepEqual(ids(list), ['same', 'later']);
  assert.equal(list.comments[1].videoId, OTHER);
  list.remove({ videoId: OTHER, ids: ['later'] });
  assert.deepEqual(ids(list), ['same']);
});

test('動画 ID が無効な削除の通知は、アプリへ渡さない', () => {
  const t = createRelay();
  t.socket.deliver({ type: 'authenticated', chat: true });
  enterRoom(t.socket);
  for (const videoId of [undefined, '', 'short']) t.socket.deliver({ type: 'chatRemove', videoId, ids: ['a'], authors: [], all: true });
  assert.deepEqual(t.removed, []);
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
  relayComments({ videoId: VIDEO, items: [{ id: 'one', name: 'x', text: '本文', avatar: '', by: serverAuthorKey('UC-a'), at: AT }] }).forEach(c => list.add(c));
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
  const [got, ...rest] = relayComments({ videoId: VIDEO, items: [item, null, { ...item, id: 'bad id' }, { ...item, id: 'e', text: '' }, { ...item, id: 't', at: 'now' }, { ...item, id: 'h', at: 1e20 }] });
  assert.equal(rest.length, 0);
  assert.equal(got.id, 'youtube:ok');
  assert.equal(got.author.length, 60);
  assert.equal(Array.from(got.text).length, 500);
  assert.equal(got.avatarUrl, '');
  assert.equal(got.authorKey, '');
  for (const url of ['https://yt3.ggpht.com/a', 'https://lh3.googleusercontent.com/a', 'https://ggpht.com.evil.example/a', 'http://yt3.ggpht.com/a', 'javascript:alert(1)']) {
    assert.equal(avatarUrl(url), serverAvatarUrl(url), url);
  }
  assert.deepEqual(relayRemovals({ videoId: VIDEO, ids: ['a', 1, 'b c'], authors: [{ by: 'k', before: 1 }, { by: 'k' }, null] }), { videoId: VIDEO, ids: ['a'], authors: [{ by: 'k', before: 1 }], all: false, more: false });
  assert.equal(relayRemovals({ videoId: VIDEO, ids: [], authors: [], more: true }).more, true);
  assert.equal(relayRemovals({ videoId: VIDEO, ids: [], authors: [], more: 'true' }), null);
  // 動画が分からないコメントと追放は使わない
  for (const videoId of [undefined, 'short', 1]) {
    assert.deepEqual(relayComments({ videoId, items: [item] }), []);
    assert.equal(relayRemovals({ videoId, ids: ['a'], authors: [{ by: 'k', before: 1 }], all: true }), null);
  }
  assert.equal(relayRemovals({ scope: 'room' }), null);
});

test('投稿者の目印は中継サーバーと同じで、チャンネル ID を含まない', () => {
  for (const id of ['UC-abc', '', null]) assert.equal(authorKey(id), serverAuthorKey(id));
  assert.equal(authorKey('UC-abc').includes('UC-abc'), false);
});

const ROOM = 'abcdefghijklmnopqrstuv';
const enterRoom = socket => socket.deliver({ type: 'room', roomId: ROOM, viewerUrl: `https://relay.example.test/r/${ROOM}`, reactionsEnabled: true, videoId: VIDEO });

function createRelay(handlers = {}) {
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
    onChat: comments => received.push(...comments), onChatRemove: change => { removed.push(change); return []; },
    ...handlers,
  });
  client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) });
  return { client, socket: sockets[0], sockets, received, removed };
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
  enterRoom(t.socket);
  t.socket.deliver({ type: 'chatStatus', status: 'quota' });
  t.socket.deliver({ type: 'chatStatus', status: '<b>' });
  assert.equal(t.client.status.chatStatus, 'quota');
  t.socket.deliver({ type: 'chat', videoId: VIDEO, items: [{ id: 'one', name: 'a', text: 'b', at: AT }] });
  t.socket.deliver({ type: 'chatRemove', videoId: VIDEO, ids: ['one'], authors: [] });
  assert.deepEqual(t.received.map(c => c.id), ['youtube:one']);
  assert.deepEqual(t.removed, [{ videoId: VIDEO, ids: ['one'], authors: [], all: false }]);
  t.client.disconnect();
  assert.equal(t.client.status.chatSupported, false);
  assert.equal(t.client.status.chatStatus, null);
});

const chatMessages = [
  { type: 'chat', videoId: 'abcdefghijk', items: [{ id: 'one', name: 'a', text: 'b', at: AT }] },
  { type: 'chatRemove', videoId: 'abcdefghijk', ids: ['one'], authors: [] },
  { type: 'chatStatus', status: 'active' },
];
const ignored = (t, label) => {
  assert.deepEqual([t.received.length, t.removed.length, t.client.status.chatStatus], [0, 0, null], label);
};

test('チャットの通知は、受け取りを希望した接続で、部屋に入っている間だけ受け付ける', () => {
  for (const chat of [undefined, false]) {
    const t = createRelay();
    t.socket.deliver({ type: 'authenticated', chat });
    enterRoom(t.socket);
    chatMessages.forEach(m => t.socket.deliver(m));
    ignored(t, `未対応 ${chat}`);
    // チャットに未対応の版と、API キーが無い版を区別する
    assert.equal(t.client.status.chatKeyMissing, chat === false);
  }

  const t = createRelay();
  t.socket.deliver({ type: 'authenticated', chat: true });
  chatMessages.forEach(m => t.socket.deliver(m));
  ignored(t, '入室前');
  enterRoom(t.socket);
  chatMessages.forEach(m => t.socket.deliver(m));
  assert.deepEqual([t.received.length, t.removed.length, t.client.status.chatStatus], [1, 1, 'active']);

  t.socket.deliver({ type: 'roomClosed', reason: 'ended' });
  // 終了前の取得の状態は残さない
  assert.equal(t.client.status.chatStatus, null);
  chatMessages.forEach(m => t.socket.deliver(m));
  assert.deepEqual([t.received.length, t.removed.length, t.client.status.chatStatus], [1, 1, null]);

  // 次の部屋を作った直後は、届くまで未指定
  t.client.createRoom();
  enterRoom(t.socket);
  assert.equal(t.client.status.chatStatus, null);
});

test('削除と追放を受け取れなくなった部屋は、その部屋で受け取った動画を外すように知らせる', () => {
  const ENDPOINT = { endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) };
  const lost = [{ videoIds: [VIDEO] }];
  const close = (socket, code) => socket.dispatchEvent(Object.assign(new Event('close'), { code }));
  const join = () => {
    const t = createRelay();
    t.socket.deliver({ type: 'authenticated', chat: true });
    enterRoom(t.socket);
    t.socket.deliver(chatMessages[0]);
    return t;
  };
  const table = {
    利用者の切断: t => t.client.disconnect(),
    別の接続に置き換えられた: t => close(t.socket, 4409),
    別の接続先への接続: t => t.client.connect({ ...ENDPOINT, endpoint: 'wss://other.example.test/ws/broadcaster' }),
    切れた後の戻り先が無い: t => {
      close(t.socket, 1006);
      t.client.connect(ENDPOINT);
      const next = t.sockets.at(-1);
      next.deliver({ type: 'authenticated', chat: true });
      assert.deepEqual(t.removed, []);
      next.deliver({ type: 'error', code: 'room_not_found' });
    },
  };
  for (const [name, lose] of Object.entries(table)) {
    const t = join();
    lose(t);
    assert.deepEqual(t.removed, lost, name);
  }

  // 自動で接続し直している間は、戻って受け取り直せるため外さない
  const kept = join();
  close(kept.socket, 1006);
  assert.deepEqual(kept.removed, []);
  // roomClosed より前に、削除と追放はすべて届いている
  const closed = join();
  closed.socket.deliver({ type: 'roomClosed', reason: 'ended' });
  close(closed.socket, 1006);
  closed.client.disconnect();
  assert.deepEqual(closed.removed, []);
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

const OTHER_VIDEO = 'zyxwvutsrqp';
const relayItem = id => ({ id, name: id, text: id, by: `by-${id}`, at: AT });

// 中継の接続と一覧をつないだもの。shown は、配信の表示に出たコメントの記録
function createMacLike({ delaySeconds = 0 } = {}) {
  let now = AT;
  const shown = [];
  const cleared = [];
  const playback = new CommentPlayback({
    onChange() { if (playback.selected) shown.push(playback.selected.key); },
    now: () => now, schedule: () => 1, cancel() {}, delaySeconds,
  });
  const list = new CommentList({ playback, now: () => now });
  const t = createRelay({
    onChat: comments => comments.forEach(c => list.add(c)),
    onChatRemove: change => { const removed = list.apply(change); cleared.push(...list.takeCleared()); return removed; },
    onChatHold: held => playback.hold(held),
  });
  const connect = socket => {
    socket.deliver({ type: 'authenticated', chat: true });
    enterRoom(socket);
  };
  connect(t.socket);
  const find = (id, videoId = VIDEO) => list.comments.find(c => c.key === key(id, videoId));
  const advance = ms => { now += ms; playback.tick(); };
  return { ...t, list, playback, shown, cleared, find, connect, advance };
}

const closeWith = (socket, code) => socket.dispatchEvent(Object.assign(new Event('close'), { code }));
const reconnect = t => {
  t.client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) });
  t.connect(t.sockets.at(-1));
  return t.sockets.at(-1);
};

// 外す理由。restores は、届き直したコメントを出すか
const REASONS = {
  個別の削除: { restores: false, run: t => t.socket.deliver({ type: 'chatRemove', videoId: VIDEO, ids: ['off', 'done', 'pin'], authors: [] }) },
  追放: { restores: false, run: t => t.socket.deliver({ type: 'chatRemove', videoId: VIDEO, ids: [], authors: ['off', 'done', 'pin'].map(id => ({ by: `by-${id}`, before: AT + 1000 })) }) },
  all: { restores: true, run: t => t.socket.deliver({ type: 'chatRemove', videoId: VIDEO, ids: [], authors: [], all: true }) },
  映像の切り替え: { restores: true, run: t => { t.client.setVideo('qqqqqqqqqqq'); t.socket.deliver({ type: 'video', videoId: 'qqqqqqqqqqq' }); } },
  切断: { restores: true, run: t => t.client.disconnect() },
  打ち切り: { restores: true, run: t => { closeWith(t.socket, 1006); t.client.giveUp(); } },
};

for (const [reason, { restores, run }] of Object.entries(REASONS)) {
  test(`外す理由ごとの扱い: ${reason}`, () => {
    const t = createMacLike();
    t.playback.setEnabled(false);
    const items = ['off', 'done', 'pin'].map(relayItem);
    t.socket.deliver({ type: 'chat', videoId: VIDEO, items });
    const other = { ...comment('off', { videoId: OTHER_VIDEO, key: 'by-off' }) };
    t.list.add(other);
    t.playback.setBlocked(key('off'), true);
    t.playback.select(key('done'));
    t.playback.select(key('pin'));
    t.shown.length = 0;

    run(t);
    // すぐに一覧と表示から外し、画面にも消すコメントを知らせる
    assert.deepEqual(ids(t.list), ['off']);
    assert.equal(t.list.comments[0], other);
    assert.equal(t.playback.selected, null);
    assert.deepEqual([...t.cleared].sort(), [key('done'), key('off'), key('pin')]);
    // 別の動画のコメントは変えない
    assert.deepEqual([other.blocked, other.displayStatus], [false, 'manual']);

    // 同じコメントが届き直す。待ち時間は 0 秒で、自動表示はオン
    t.playback.setEnabled(true);
    t.shown.length = 0;
    const socket = reconnect(t);
    socket.deliver({ type: 'chat', videoId: VIDEO, items });
    assert.deepEqual(ids(t.list).sort(), restores ? ['done', 'off', 'off', 'pin'] : ['off']);
    assert.equal(t.shown.includes(key('off')), false);
    assert.equal(t.shown.includes(key('done')), false);
    assert.equal(t.shown.includes(key('pin')), false);
    if (!restores) return;
    assert.deepEqual([t.find('off').blocked, t.find('off').displayStatus], [true, 'blocked']);
    assert.deepEqual([t.find('done').hasBeenDisplayed, t.find('done').displayStatus], [true, 'displayed']);
    // 固定表示は、自動では戻さない
    assert.deepEqual([t.find('pin').displayStatus, t.playback.selected], ['displayed', null]);
  });
}

test('直接の取得で同じコメントが届いても、配信者の指定を引き継ぐ', async () => {
  const t = createMacLike();
  t.playback.setEnabled(false);
  t.socket.deliver({ type: 'chat', videoId: VIDEO, items: [relayItem('one')] });
  t.playback.setBlocked(key('one'), true);
  t.client.disconnect();
  t.playback.setEnabled(true);
  const chat = new YouTubeChat({
    onComment: c => t.list.add(c), onStatus() {}, schedule: () => 1, cancel() {},
    fetchImpl: async url => ({ ok: true, json: async () => url.pathname.endsWith('/videos')
      ? { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] }
      : { items: [{ id: 'one', snippet: { type: 'textMessageEvent', hasDisplayContent: true, displayMessage: 'one', publishedAt: '2026-01-01T00:00:00Z', authorChannelId: 'UC-a' } }] } }),
  });
  await chat.connect({ url: VIDEO, key: 'test-key' });
  chat.disconnect();
  assert.deepEqual([t.find('one').blocked, t.playback.selected], [true, null]);
});

test('覚えておく指定が上限を超える場合は、配信に出さない指定を残して、古いものから忘れる', () => {
  const { playback, list } = createList();
  playback.setEnabled(false);
  list.add(comment('off'));
  playback.setBlocked(key('off'), true);
  list.apply({ videoId: VIDEO, all: true });
  for (let round = 0; round < 5; round += 1) {
    for (let i = 0; i < 500; i += 1) {
      list.add(comment(`r${round}-${i}`, { seconds: 1 }));
      playback.select(key(`r${round}-${i}`));
    }
    list.apply({ videoId: VIDEO, all: true });
  }
  assert.equal(playback.records.size, 2000);
  assert.equal(playback.records.get(key('off')).blocked, true);
  assert.equal(playback.records.has(key('r0-0')), false);
  assert.equal(playback.records.has(key('r4-499')), true);
});

test('コメントは動画と ID の組で区別し、別の動画の固定表示と待ち行列は変えない', () => {
  const { playback, list } = createList();
  playback.setEnabled(false);
  list.add(comment('same', { videoId: OTHER_VIDEO }));
  list.add(comment('same'));
  assert.equal(list.comments.length, 2);
  playback.select(key('same', OTHER_VIDEO));
  list.apply({ videoId: VIDEO, all: true });
  assert.equal(playback.selected.videoId, OTHER_VIDEO);
  assert.equal(playback.comments.has(key('same', OTHER_VIDEO)), true);
  assert.equal(playback.comments.has(key('same')), false);
});

test('割り当てた動画は、コメントが1件も届いていなくても、外す対象にする', async () => {
  const lost = videoId => [{ videoIds: videoId }];
  const joined = createRelay();
  joined.socket.deliver({ type: 'authenticated', chat: true });
  enterRoom(joined.socket);
  joined.client.disconnect();
  assert.deepEqual(joined.removed, lost([VIDEO]));

  const switched = createRelay();
  switched.socket.deliver({ type: 'authenticated', chat: true });
  enterRoom(switched.socket);
  const applied = switched.client.setVideo(OTHER_VIDEO);
  switched.socket.deliver({ type: 'video', videoId: OTHER_VIDEO });
  assert.equal(await applied, true);
  switched.client.disconnect();
  // 指定の確定で前の映像と切り替え先の映像を外し、切断では今の映像を外す
  assert.deepEqual(switched.removed, [...lost([VIDEO, OTHER_VIDEO]), ...lost([OTHER_VIDEO])]);
});

test('コメントを外した場合だけ、状態の文で伝える', () => {
  const NOTE = '受け取ったコメントは、一覧と配信画面から外しました。';
  const send = t => t.socket.deliver({ type: 'chat', videoId: VIDEO, items: [relayItem('one')] });
  const cases = {
    切断: [t => t.client.disconnect(),
      '切断しました。30分以内に接続し直すと、同じ公開 URL を使えます。',
      '切断しました。中継サーバー経由のコメントは、一覧と配信画面から外しました。30分以内に接続し直すと、同じ公開 URL を使えて、直近のコメントも戻ります。'],
    打ち切り: [t => { closeWith(t.socket, 1006); t.client.giveUp(); },
      '中継サーバーに接続できませんでした。通信状況と URL を確認して、再接続してください。',
      '中継サーバーに接続できないため、受け取ったコメントを一覧と配信画面から外しました。通信状況と URL を確認して、再接続してください。'],
  };
  for (const [name, [run, plain, removed]] of Object.entries(cases)) {
    for (const received of [false, true]) {
      const t = createMacLike();
      if (received) send(t);
      run(t);
      assert.equal(t.client.status.message, received ? removed : plain, `${name} ${received}`);
    }
  }
  for (const received of [false, true]) {
    // 別の接続に置き換えられた場合
    const fatal = createMacLike();
    if (received) send(fatal);
    closeWith(fatal.socket, 4409);
    assert.equal(fatal.client.status.message.endsWith(NOTE), received, fatal.client.status.message);

    // 前の部屋へ戻れなかった場合
    const gone = createMacLike();
    if (received) send(gone);
    closeWith(gone.socket, 1006);
    gone.client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) });
    const back = gone.sockets.at(-1);
    back.deliver({ type: 'authenticated', chat: true });
    back.deliver({ type: 'error', code: 'room_not_found' });
    assert.equal(gone.client.status.message.endsWith(NOTE), received, gone.client.status.message);

    // 別の接続先の部屋へ移る場合
    const moved = createMacLike();
    if (received) send(moved);
    moved.client.connect({ endpoint: 'wss://other.example.test/ws/broadcaster', key: 'k'.repeat(32) });
    const next = moved.sockets.at(-1);
    next.deliver({ type: 'authenticated', chat: true });
    const roomId = 'z'.repeat(22);
    next.deliver({ type: 'room', roomId, viewerUrl: `https://other.example.test/r/${roomId}`, reactionsEnabled: true });
    assert.equal(moved.client.status.message, `中継サーバー 接続中${received ? `。${NOTE}` : ''}`);
  }
});

test('外したコメントは、フェード中でもすぐに消し、届き直せば出す', () => {
  let animating = 0;
  const window = { matchMedia: () => ({ matches: false }) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/comment-transition.js'), 'utf8'), { window });
  let shown;
  const element = { animate: () => { animating += 1; return { cancel() {} }; } };
  const transition = window.commentTransition.create({ element, onContent: c => { shown = c?.id ?? null; } });
  const one = { id: 'youtube:one', videoId: VIDEO };
  transition.update(one);
  transition.update(null);
  assert.deepEqual([shown, animating], ['youtube:one', 1]);
  transition.update(null, { clearedKeys: [key('one')] });
  assert.equal(shown, null);
  transition.update(one);
  assert.equal(shown, 'youtube:one');
});

// コメントが一覧から無くなる経路ごとの、配信者の指定の扱い。
// inherit は届き直して指定を引き継ぐ、drop は届き直しても戻さない、stay は一覧に残る
const fillList = (list, videoId = OTHER_VIDEO, prefix = 'new') => {
  for (let i = 0; i < 500; i += 1) list.add(comment(`${prefix}${i}`, { videoId, seconds: 60 + i }));
};
const PATHS = {
  一覧の上限: ['inherit', ({ list }) => { fillList(list); list.apply({ videoIds: [OTHER_VIDEO] }); }],
  上限で外れた後の一括消去: ['inherit', ({ list }) => { fillList(list); list.apply({ videoId: VIDEO, all: true }); list.apply({ videoIds: [OTHER_VIDEO] }); }],
  '切断・打ち切り・映像の切り替え': ['inherit', ({ list }) => list.apply({ videoIds: [VIDEO] })],
  動画の全部: ['inherit', ({ list }) => list.apply({ videoId: VIDEO, all: true })],
  個別の削除: ['drop', ({ list }) => list.apply({ videoId: VIDEO, ids: ['off', 'done', 'wait'].map(id => `${id}`) })],
  追放: ['drop', ({ list }) => list.apply({ videoId: VIDEO, authors: [{ by: 'author', before: AT + 1000 }] })],
  上限で外れた後の個別の削除: ['drop', ({ list }) => { fillList(list); list.apply({ videoId: VIDEO, ids: ['off', 'done', 'wait'] }); list.apply({ videoIds: [OTHER_VIDEO] }); }],
  上限で外れた後の追放: ['drop', ({ list }) => { fillList(list); list.apply({ videoId: VIDEO, authors: [{ by: 'author', before: AT + 1000 }] }); list.apply({ videoIds: [OTHER_VIDEO] }); }],
  画面から消す: ['stay', ({ playback }) => playback.hide()],
};

for (const [path_, [result, run]] of Object.entries(PATHS)) {
  test(`一覧から無くなる経路ごとの指定: ${path_}`, () => {
    const t = createList();
    const { list, playback } = t;
    playback.setEnabled(false);
    // off は配信に出さない、done は表示済み、wait は手動で表示
    for (const id of ['off', 'done', 'wait']) list.add(comment(id));
    playback.setBlocked(key('off'), true);
    playback.select(key('done'));
    playback.hide();

    run(t);
    if (result !== 'stay') {
      assert.equal(list.comments.some(c => c.videoId === VIDEO), false);
      // 同じコメントが届き直す。待ち時間は 0 秒で、自動表示はオン
      playback.setEnabled(true);
      for (const id of ['off', 'done', 'wait']) list.add(comment(id));
    }
    const states = list.comments.filter(c => c.videoId === VIDEO)
      .map(c => [c.id.slice('youtube:'.length), c.blocked, c.hasBeenDisplayed, c.displayStatus]);
    assert.deepEqual(states.sort(), result === 'drop' ? [] : [
      ['done', false, true, 'displayed'], ['off', true, false, 'blocked'], ['wait', false, false, 'manual'],
    ]);
  });
}

test('一覧にあるコメントの分を除いて2000件まで指定を覚え、届き直した分は忘れない', () => {
  const { list, playback } = createList();
  playback.setEnabled(false);
  list.add(comment('off'));
  playback.setBlocked(key('off'), true);
  // 手動で表示の指定だけのコメントが、1件ずつ押し出される
  for (let i = 0; i < 3000; i += 1) list.add(comment(`m${i}`, { seconds: 1 + i }));
  assert.equal(list.comments.length, 500);
  assert.equal(playback.records.size, 2500);
  assert.equal(playback.records.get(key('off')).blocked, true);
  // 上限より古いコメントが届き直しても一覧に入らない場合は、指定を残す
  list.add(comment('off'));
  assert.equal(list.comments.some(c => c.key === key('off')), false);
  assert.equal(playback.records.get(key('off')).blocked, true);
  // 覚えている中で最も古いコメントが届き直すと、別のコメントが押し出されても指定が残る
  playback.setEnabled(true);
  list.add(comment('m501', { seconds: 100000 }));
  assert.equal(list.comments.at(-1).displayStatus, 'manual');
  assert.equal(playback.records.size, 2500);
});

// 直接取得の1回の応答を、待ち時間 0 秒の一覧に反映する。shown は表示に出たもの、streamed はストリームに出たもの
async function directResponses(pages) {
  const shown = new Set();
  const streamed = new Set();
  let list;
  const playback = new CommentPlayback({
    onChange() {
      if (playback.selected) shown.add(playback.selected.id.slice('youtube:'.length));
      for (const c of selectStreamComments(list?.comments ?? [], { enabled: true, count: 10 }, 0, Infinity)) streamed.add(c.id.slice('youtube:'.length));
    },
    schedule: () => 1, cancel() {}, delaySeconds: 0,
  });
  list = new CommentList({ playback });
  let next;
  const chat = new YouTubeChat({
    onComment: c => list.add(c), onRemove: change => { list.apply(change); playback.tick(); }, onStatus() {},
    schedule: fn => { next = fn; return 1; }, cancel() {},
    fetchImpl: async url => ({ ok: true, json: async () => (url.pathname.endsWith('/videos')
      ? { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] }
      : { items: pages.shift() ?? [] }) }),
  });
  await chat.connect({ url: VIDEO, key: 'test-key' });
  while (pages.length) await next();
  chat.disconnect();
  return { list, playback, shown, streamed };
}

const posted = (id, channel = 'UC-bad', second = 1) => ({ id, snippet: { type: 'textMessageEvent', hasDisplayContent: true, displayMessage: id, publishedAt: new Date(AT + second * 1000).toISOString(), authorChannelId: channel } });
const MODERATION = {
  削除: id => ({ id: `event-${id}`, snippet: { type: 'messageDeletedEvent', messageDeletedDetails: { deletedMessageId: id } } }),
  墓標: id => ({ id, snippet: { type: 'tombstone' } }),
  追放: () => ({ id: 'ban', snippet: { type: 'userBannedEvent', publishedAt: new Date(AT + 10000).toISOString(), userBannedDetails: { bannedUserDetails: { channelId: 'UC-bad' } } } }),
};

for (const [kind, moderation] of Object.entries(MODERATION)) {
  test(`直接取得の同じ応答にある${kind}は、本文の前後どちらでも、表示へ渡す前に反映する`, async () => {
    for (const items of [[posted('bad'), moderation('bad')], [moderation('bad'), posted('bad')]]) {
      // 墓標は元の ID に残るため、本文と同じ応答には入らないが、順番によらず反映する
      const { list, shown, streamed } = await directResponses([[...items, posted('ok', 'UC-ok', 2)]]);
      assert.deepEqual(ids(list), ['ok']);
      assert.deepEqual([[...shown], [...streamed]], [['ok'], ['ok']]);
    }
  });
}

test('追放より後の投稿は、同じ応答でも出す', async () => {
  const { list } = await directResponses([[posted('before'), MODERATION.追放(), posted('after', 'UC-bad', 11)]]);
  assert.deepEqual(ids(list), ['after']);
});

test('前の応答のコメントを同じ応答で2件消す場合、次の表示に対象を選ばない', async () => {
  const { list, shown } = await directResponses([
    [posted('a', 'UC-a', 1), posted('b', 'UC-b', 2), posted('c', 'UC-c', 3)],
    [MODERATION.削除('a'), MODERATION.削除('b')],
  ]);
  assert.deepEqual(ids(list), ['c']);
  assert.deepEqual([...shown], ['a', 'c']);
});

// 映像の指定の結果と、手元のコメントの扱い。removed は前の映像、replaced は切り替え先の映像を外したと伝えるか
const changeVideo = (t, videoId) => {
  const state = { removed: false, replaced: false };
  state.result = t.client.setVideo(videoId, notes => Object.assign(state, notes));
  return state;
};
const sendOne = socket => socket.deliver({ type: 'chat', videoId: VIDEO, items: [relayItem('one')] });
// 直接取得で取り込んだ分
const addDirect = t => t.list.add(comment('direct'));

test('映像の変更と指定の解除が確定すると、前の映像のコメントを取得元を問わず外す', async () => {
  for (const [videoId, ended] of [[OTHER_VIDEO, false], ['', false], [OTHER_VIDEO, true]]) {
    const t = createMacLike();
    sendOne(t.socket);
    addDirect(t);
    if (ended) t.socket.deliver({ type: 'chatStatus', status: 'ended' });
    const change = changeVideo(t, videoId);
    // 返事を受け取るまでは外さない
    assert.equal(t.list.comments.length, 2);
    t.socket.deliver({ type: 'video', videoId });
    assert.equal(await change.result, true);
    assert.deepEqual([ids(t.list), change.removed, t.playback.selected], [[], true, null], videoId);
  }
});

test('同じ映像の指定と、失敗した指定では、コメントを外さない', async () => {
  for (const [videoId, reply] of [[VIDEO, { type: 'video', videoId: VIDEO }], [OTHER_VIDEO, { type: 'error', code: 'no_room' }]]) {
    const t = createMacLike();
    sendOne(t.socket);
    const change = changeVideo(t, videoId);
    t.socket.deliver(reply);
    assert.equal(await change.result, videoId === VIDEO);
    assert.deepEqual([ids(t.list), change.removed], [['one'], false]);
  }
  // 外すコメントが無ければ、外したと伝えない
  const empty = createMacLike();
  const change = changeVideo(empty, OTHER_VIDEO);
  empty.socket.deliver({ type: 'video', videoId: OTHER_VIDEO });
  assert.equal(await change.result, true);
  assert.equal(change.removed, false);
});

test('指定の返事の前に切れた場合は、戻った時の映像で外し、状態の文と送り直しの結果で伝える', async () => {
  const NOTE = '前の映像のコメントは、一覧と配信画面から外しました。';
  for (const [roomVideo, removed] of [[OTHER_VIDEO, true], [VIDEO, false]]) {
    const t = createMacLike();
    sendOne(t.socket);
    addDirect(t);
    const lost = changeVideo(t, OTHER_VIDEO);
    closeWith(t.socket, 1006);
    assert.equal(await lost.result, false);
    assert.equal(t.list.comments.length, 2);

    t.client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) });
    const socket = t.sockets.at(-1);
    socket.deliver({ type: 'authenticated', chat: true });
    socket.deliver({ type: 'room', roomId: ROOM, viewerUrl: `https://relay.example.test/r/${ROOM}`, reactionsEnabled: true, videoId: roomVideo });
    assert.equal(t.list.comments.length, removed ? 0 : 2);
    assert.equal(t.client.status.message, removed ? `中継サーバー 接続中。${NOTE}` : '中継サーバー 接続中');

    const again = changeVideo(t, OTHER_VIDEO);
    socket.deliver({ type: 'video', videoId: OTHER_VIDEO });
    assert.equal(await again.result, true);
    assert.equal(again.removed, true, roomVideo);
    // 伝えるのは一度だけ
    const next = changeVideo(t, OTHER_VIDEO);
    socket.deliver({ type: 'video', videoId: OTHER_VIDEO });
    assert.equal(await next.result, true);
    assert.equal(next.removed, false);
  }
});

test('固定表示中に上限で外れて届き直したコメントの指定は、古い表示が残っていても最後の指定になる', () => {
  const { playback, list } = createList();
  playback.setEnabled(false);
  list.add(comment('pinned'));
  playback.select(key('pinned'));
  for (let i = 0; i < 500; i += 1) list.add(comment(`a${i}`, { seconds: 1 + i }));
  assert.equal(list.comments.some(c => c.key === key('pinned')), false);
  // 届き直した分を「配信に出さない」にして、また上限で外れる
  list.add(comment('pinned', { seconds: 600 }));
  playback.setBlocked(key('pinned'), true);
  assert.equal(playback.selected, null);
  for (let i = 0; i < 500; i += 1) list.add(comment(`b${i}`, { seconds: 1000 + i }));
  list.apply({ videoId: VIDEO, all: true });
  list.add(comment('pinned'));
  assert.deepEqual([list.comments[0].blocked, list.comments[0].displayStatus], [true, 'blocked']);
});

test('固定表示中に届き直したコメントは、表示中として扱う', () => {
  const { playback, list } = createList();
  playback.setEnabled(false);
  list.add(comment('pinned'));
  playback.select(key('pinned'));
  for (let i = 0; i < 500; i += 1) list.add(comment(`a${i}`, { seconds: 1 + i }));
  list.add(comment('pinned', { seconds: 600 }));
  assert.equal(list.comments.at(-1).displayStatus, 'showing');
});

test('直接取得では、記録の上限を超える数の追放でも、同じ応答の本文に当てる', async () => {
  const bans = Array.from({ length: 201 }, (_, i) => ({
    id: `ban-${i}`,
    snippet: { type: 'userBannedEvent', publishedAt: new Date(AT + 10000).toISOString(), userBannedDetails: { bannedUserDetails: { channelId: `UC-${i}` } } },
  }));
  const { list, shown, streamed } = await directResponses([[posted('first', 'UC-0'), posted('keep', 'UC-keep'), ...bans]]);
  assert.deepEqual(ids(list), ['keep']);
  assert.deepEqual([[...shown], [...streamed]], [['keep'], ['keep']]);
});

test('削除と追放の記録は、通知が重なった記録を後まで残す', () => {
  const { list } = createList();
  const ban = by => ({ by, before: AT + 10000 });
  list.remove({ videoId: VIDEO, ids: ['old'], authors: [ban('old')] });
  list.remove({ videoId: VIDEO, ids: Array.from({ length: 1999 }, (_, i) => `d${i}`), authors: Array.from({ length: 199 }, (_, i) => ban(`b${i}`)) });
  list.remove({ videoId: VIDEO, ids: ['old'], authors: [ban('old')] });
  list.remove({ videoId: VIDEO, ids: ['new'], authors: [ban('new')] });
  list.add(comment('old'));
  list.add(comment('other', { key: 'old' }));
  assert.deepEqual(ids(list), []);
});

test('映像が変わった時は、チャットを受け取る接続だけが、前の映像と切り替え先の映像のコメントを一度に外す', async () => {
  for (const chat of [true, false]) {
    for (const [from, to, videoIds] of [[VIDEO, OTHER_VIDEO, [VIDEO, OTHER_VIDEO]], [VIDEO, '', [VIDEO]], ['', OTHER_VIDEO, [OTHER_VIDEO]]]) {
      const t = createRelay();
      t.socket.deliver({ type: 'authenticated', chat });
      t.socket.deliver({ type: 'room', roomId: ROOM, viewerUrl: `https://relay.example.test/r/${ROOM}`, reactionsEnabled: true, videoId: from });
      const applied = t.client.setVideo(to);
      t.socket.deliver({ type: 'video', videoId: to });
      assert.equal(await applied, true);
      assert.deepEqual(t.removed, chat ? [{ videoIds }] : [], `${chat} ${from} ${to}`);
    }
  }
});

test('前の映像が無い指定では、切り替え先のコメントを外しても、前の映像を外したとは伝えない', async () => {
  const t = createMacLike();
  const cleared = changeVideo(t, '');
  t.socket.deliver({ type: 'video', videoId: '' });
  await cleared.result;
  addDirect(t);
  const change = changeVideo(t, VIDEO);
  t.socket.deliver({ type: 'video', videoId: VIDEO });
  await change.result;
  assert.deepEqual([ids(t.list), change.removed, change.replaced], [[], false, true]);
});

test('切り替え先の手元のコメントを実際に外した場合だけ伝え、前の映像も外した場合は続けて並べる', async () => {
  const PREVIOUS = '前の映像のコメントは、一覧と配信画面から外しました。';
  const REPLACED = '受け取り済みのコメントは、中継サーバーから届く直近のコメントに入れ替えます。固定表示は戻りません。';
  for (const previous of [true, false]) {
    for (const replaced of [true, false]) {
      // 返事を受け取った場合と、返事の前に切れて戻った場合
      for (const lost of [true, false]) {
        const t = createMacLike();
        if (previous) sendOne(t.socket);
        if (replaced) t.list.add(comment('destination', { videoId: OTHER_VIDEO }));
        let change = changeVideo(t, OTHER_VIDEO);
        let socket = t.socket;
        if (lost) {
          closeWith(socket, 1006);
          t.client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) });
          socket = t.sockets.at(-1);
          socket.deliver({ type: 'authenticated', chat: true });
          socket.deliver({ type: 'room', roomId: ROOM, viewerUrl: `https://relay.example.test/r/${ROOM}`, reactionsEnabled: true, videoId: OTHER_VIDEO });
          const notes = `${previous ? PREVIOUS : ''}${replaced ? REPLACED : ''}`;
          assert.equal(t.client.status.message, notes ? `中継サーバー 接続中。${notes}` : '中継サーバー 接続中', `${previous} ${replaced}`);
          change = changeVideo(t, OTHER_VIDEO);
        }
        socket.deliver({ type: 'video', videoId: OTHER_VIDEO });
        assert.equal(await change.result, true);
        assert.deepEqual([change.removed, change.replaced], [previous, replaced], `${previous} ${replaced} ${lost}`);
      }
    }
  }
});

test('戻った時に映像が変わっていた場合も、切り替え先の手元のコメントを一緒に外す', async () => {
  // 切れる前の映像が指定されている場合と、指定されていない場合
  for (const before of [VIDEO, '']) {
    const t = createMacLike();
    if (!before) {
      const cleared = changeVideo(t, '');
      t.socket.deliver({ type: 'video', videoId: '' });
      await cleared.result;
    }
    t.list.add(comment('destination', { videoId: OTHER_VIDEO }));
    const lost = changeVideo(t, OTHER_VIDEO);
    closeWith(t.socket, 1006);
    assert.equal(await lost.result, false);
    assert.equal(t.list.comments.length, 1);

    t.client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) });
    const socket = t.sockets.at(-1);
    socket.deliver({ type: 'authenticated', chat: true });
    socket.deliver({ type: 'room', roomId: ROOM, viewerUrl: `https://relay.example.test/r/${ROOM}`, reactionsEnabled: true, videoId: OTHER_VIDEO });
    assert.deepEqual(ids(t.list), [], before);
  }
});

test('個別に消えたコメントの指定は忘れ、有効な指定を押し出さない', () => {
  const removals = {
    削除: { ids: ['target'], authors: [] },
    投稿者の追放: { ids: [], authors: [{ by: 'by-target', before: Date.parse('2026-01-02T00:00:00Z') }] },
  };
  const videoId = 'abcdefghijk';
  const comment = id => ({ id: `youtube:${id}`, videoId, authorKey: `by-${id}`, timestamp: '2026-01-01T00:00:00.000Z', text: id });
  for (const [label, { ids, authors }] of Object.entries(removals)) {
    // outside は、件数の上限などで一覧から外れた後に消す場合
    for (const outside of [false, true]) {
      const playback = new CommentPlayback({ onChange() {}, schedule: () => 1, cancel() {}, delaySeconds: 0 });
      const list = new CommentList({ playback });
      const block = id => {
        list.add(comment(id));
        playback.setBlocked(`${videoId}\nyoutube:${id}`, true);
      };
      // 一覧の外に、消すコメントの指定と合わせて上限を超えない数のオフの指定を覚える
      for (let i = 0; i < (outside ? 1999 : 2000); i += 1) {
        block(`off${i}`);
        list.apply({ videoIds: [videoId] });
      }
      block('target');
      if (outside) list.apply({ videoIds: [videoId] });
      list.apply({ videoId, ids, authors });
      assert.equal(playback.records.has(`${videoId}\nyoutube:target`), false, `${label} ${outside}`);
      list.add(comment('off0'));
      assert.equal(list.comments[0].blocked, true, `${label} ${outside}`);
    }
  }
});

// 分けて届く削除の1通目を受け取った後に、ほかの出来事が起きた場合。
// left は一覧に残るコメント、held は新しいコメントを自動で出さない状態が続くか
const removal = (ids, fields = {}) => ({ type: 'chatRemove', videoId: VIDEO, ids, authors: [], ...fields });
const chatOf = (...list) => ({ type: 'chat', videoId: VIDEO, items: list.map(relayItem) });
const deliver = message => t => t.socket.deliver(message);
const rest = ['two', 'three', 'four'];
const BETWEEN = {
  続きの通知: [deliver(removal(['two'], { more: true })), ['three', 'four'], true],
  最後の通知: [deliver(removal(['two'])), ['three', 'four'], false],
  同じ動画の全部: [deliver(removal([], { all: true })), [], false],
  別の動画の削除: [deliver(removal(['x'], { videoId: OTHER_VIDEO })), rest, false],
  コメント: [deliver(chatOf('five')), [...rest, 'five'], false],
  チャットの状態: [deliver({ type: 'chatStatus', status: 'error' }), rest, true],
  リアクション: [deliver({ type: 'reactions', counts: { heart: 1 } }), rest, true],
  操作の拒否: [deliver({ type: 'error', code: 'no_room' }), rest, true],
  同じ映像の指定の確定: [t => { t.client.setVideo(VIDEO); t.socket.deliver({ type: 'video', videoId: VIDEO }); }, rest, true],
  映像の変更: [t => { t.client.setVideo(OTHER_VIDEO); t.socket.deliver({ type: 'video', videoId: OTHER_VIDEO }); }, [], false],
  映像の指定の解除: [t => { t.client.setVideo(''); t.socket.deliver({ type: 'video', videoId: '' }); }, [], false],
  ルームの終了: [deliver({ type: 'roomClosed', reason: 'max_lifetime' }), rest, false],
  ルームの終了の後の別のルーム: [t => {
    t.socket.deliver({ type: 'roomClosed', reason: 'max_lifetime' });
    t.client.createRoom();
    t.socket.deliver({ type: 'room', roomId: 'z'.repeat(22), viewerUrl: `https://relay.example.test/r/${'z'.repeat(22)}`, reactionsEnabled: true, videoId: '' });
  }, rest, false],
  '戻れずに別のルーム': [t => {
    closeWith(t.socket, 1006);
    t.client.connect({ endpoint: 'wss://other.example.test/ws/broadcaster', key: 'k'.repeat(32) });
    t.connect(t.sockets.at(-1));
  }, [], false],
  通信の切断: [t => closeWith(t.socket, 1006), rest, false],
  接続し直し: [t => { t.client.suspend('offline'); t.client.resume('offline'); }, rest, false],
  利用者の切断: [t => t.client.disconnect(), [], false],
  再接続の打ち切り: [t => { closeWith(t.socket, 1006); t.client.giveUp(); }, [], false],
  再接続しない切断: [t => closeWith(t.socket, 4409), [], false],
};

for (const [event, [run, left, held]] of Object.entries(BETWEEN)) {
  test(`分けて届く削除の途中の出来事: ${event}`, () => {
    const t = createMacLike();
    t.socket.deliver(chatOf('one', 'two', 'three', 'four'));
    t.socket.deliver(removal(['one'], { more: true }));
    assert.deepEqual([ids(t.list), t.playback.held], [rest, true]);
    run(t);
    assert.deepEqual([ids(t.list), t.playback.held], [left, held]);
  });
}

test('分けて届く削除は届いた分から反映し、最後の通知まで次のコメントを自動で出さない', () => {
  const t = createMacLike();
  t.socket.deliver(chatOf('one', 'two', 'three'));
  assert.equal(t.playback.selected.key, key('one'));
  // 表示中のコメントは、1通目で消える。後の通知で消えるコメントも、次としては出さない
  t.socket.deliver(removal(['one'], { more: true }));
  assert.equal(t.playback.selected, null);
  t.advance(20000);
  assert.equal(t.playback.selected, null);
  t.socket.deliver(removal(['two']));
  assert.equal(t.playback.selected.key, key('three'));
  assert.deepEqual([...new Set(t.shown)], [key('one'), key('three')]);
});

test('分けて届く削除では、削除されていない固定表示を外さない', () => {
  const t = createMacLike();
  t.socket.deliver(chatOf('one', 'pin', 'two'));
  t.playback.select(key('pin'));
  // 通信が切れて戻り、削除の記録を最初から受け直す
  t.socket.deliver(removal(['one'], { more: true }));
  closeWith(t.socket, 1006);
  const socket = reconnect(t);
  socket.deliver(removal(['one'], { more: true }));
  socket.deliver(removal(['two']));
  socket.deliver(chatOf('pin'));
  assert.deepEqual([ids(t.list), t.playback.selected.key, t.playback.settings.manualHold], [['pin'], key('pin'), true]);
  assert.equal(t.client.status.message, '中継サーバー 接続中');
});

test('分けて届く削除と追放の後に全部を消す通知が届いても、有効な指定を押し出さない', () => {
  const removals = { 削除: removal(['target'], { more: true }), 追放: removal([], { authors: [{ by: 'by-target', before: AT + 1000 }], more: true }) };
  for (const [label, message] of Object.entries(removals)) {
    const t = createMacLike();
    const block = id => {
      t.socket.deliver(chatOf(id));
      t.playback.setBlocked(key(id), true);
    };
    // 一覧の外に、オフの指定を上限まで覚える
    for (let i = 0; i < 2000; i += 1) {
      block(`off${i}`);
      t.list.apply({ videoIds: [VIDEO] });
    }
    block('target');
    t.socket.deliver(message);
    t.socket.deliver(removal([], { all: true }));
    t.socket.deliver(chatOf('off0'));
    assert.deepEqual([ids(t.list), t.list.comments[0].blocked, t.playback.held], [['off0'], true, false], label);
  }
});

test('全部を消す指示と個別の指定を併せ持つ通知は使わない', () => {
  assert.equal(relayRemovals({ videoId: VIDEO, ids: ['a'], authors: [], all: true }), null);
  assert.equal(relayRemovals({ videoId: VIDEO, ids: [], authors: [{ by: 'k', before: 1 }], all: true }), null);
  assert.equal(relayRemovals({ videoId: VIDEO, ids: [], authors: [], all: true }).all, true);
});

test('動画の全部を消す通知は、コメントを実際に外した場合だけ、状態の文で伝える', () => {
  for (const received of [true, false]) {
    const t = createMacLike();
    if (received) t.socket.deliver(chatOf('one'));
    t.socket.deliver(removal([], { all: true }));
    assert.equal(t.client.status.message.includes('この映像のコメントを外しました。直近の分は、取得できしだい表示します。'), received);
  }
});

test('映像を変えると、前の映像についての状態の文を取り除く', () => {
  const change = (t, videoId) => {
    t.client.setVideo(videoId);
    t.socket.deliver({ type: 'video', videoId });
  };
  // 動画の全部を消す通知で外した場合
  const replaced = createMacLike();
  replaced.socket.deliver(chatOf('one'));
  replaced.socket.deliver(removal([], { all: true }));
  const shown = replaced.client.status.message;
  change(replaced, VIDEO);
  assert.equal(replaced.client.status.message, shown);
  change(replaced, OTHER_VIDEO);
  assert.equal(replaced.client.status.message, '中継サーバー 接続中');

  // ルームへ戻った時点で、前の映像と切り替え先の手元のコメントを外した場合
  const t = createMacLike();
  t.socket.deliver(chatOf('one'));
  t.list.add(comment('destination', { videoId: OTHER_VIDEO }));
  closeWith(t.socket, 1006);
  t.client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: 'k'.repeat(32) });
  t.socket = t.sockets.at(-1);
  t.socket.deliver({ type: 'authenticated', chat: true });
  t.socket.deliver({ type: 'room', roomId: ROOM, viewerUrl: `https://relay.example.test/r/${ROOM}`, reactionsEnabled: true, videoId: OTHER_VIDEO });
  assert.match(t.client.status.message, /前の映像.*受け取り済み/);
  change(t, '');
  assert.equal(t.client.status.message, '中継サーバー 接続中');
});

// 待つ間の操作。表示中の one と、チャットストリームの two・three がある状態で、新しいコメントを待たせて始める
function createHeld({ streamEnabled = true } = {}) {
  let now = AT;
  const playback = new CommentPlayback({ onChange() {}, now: () => now, schedule: () => 1, cancel() {}, delaySeconds: 10 });
  const list = new CommentList({ playback, now: () => now });
  const settings = { enabled: streamEnabled, count: 2 };
  const select = createStream(playback);
  const stream = () => select(list.comments, settings, now).map(c => c.id.slice('youtube:'.length));
  const advance = ms => { now += ms; playback.tick(); };
  const add = id => list.add(comment(id, { seconds: list.order }));
  ['one', 'two', 'three'].forEach(add);
  advance(10000);
  add('four');
  stream();
  playback.hold(true);
  const selected = () => playback.selected?.id.slice('youtube:'.length) ?? null;
  const output = () => [selected(), stream()];
  return { playback, list, settings, stream, output, advance, add, off: id => playback.setBlocked(key(id), true), on: id => playback.setBlocked(key(id), false) };
}

// 値は [操作, 1件の表示, チャットストリーム]
const HELD = {
  時間の経過: [t => t.advance(20000), null, ['two', 'three']],
  '待ち時間を短くする': [t => t.playback.setDelaySeconds(0), 'one', ['two', 'three']],
  '待ち時間を長くする': [t => t.playback.setDelaySeconds(300), 'one', []],
  '自動表示の停止と再開': [t => { t.playback.setEnabled(false); t.playback.setEnabled(true); t.advance(20000); }, null, ['two', 'three']],
  '配信に出さない': [t => t.off('three'), 'one', ['two']],
  '表示中を配信に出さない': [t => t.off('one'), null, ['two', 'three']],
  '配信に出すへ戻す': [t => { t.off('three'); t.stream(); t.on('three'); t.advance(20000); }, null, ['two']],
  '出していないコメントを手動で選ぶ': [t => t.playback.select(key('four')), 'four', ['three', 'four']],
  '出しているコメントを手動で選ぶ': [t => t.playback.select(key('two')), 'two', ['two', 'three']],
  '手動で選んで消す': [t => { t.playback.select(key('four')); t.stream(); t.playback.select(key('four')); t.advance(20000); }, null, ['three', 'four']],
  '画面から消す': [t => { t.playback.hide(); t.settings.enabled = false; }, null, []],
  'チャットストリームを無効にして有効にする': [t => { t.settings.enabled = false; t.stream(); t.settings.enabled = true; }, 'one', []],
  '画面から消した後にチャットストリームを有効にする': [t => { t.playback.hide(); t.settings.enabled = false; t.stream(); t.settings.enabled = true; }, null, []],
  'ストリームが無効の間に手動で選ぶ': [t => { t.settings.enabled = false; t.stream(); t.playback.select(key('four')); t.stream(); t.settings.enabled = true; }, 'four', ['four']],
  '件数を減らして戻す': [t => { t.settings.count = 1; t.stream(); t.settings.count = 2; }, 'one', ['three']],
  '待ち時間を長くして戻す': [t => { t.playback.setDelaySeconds(300); t.stream(); t.playback.setDelaySeconds(10); }, 'one', []],
  '待ち時間を長くして、その時間が過ぎる': [t => { t.playback.setDelaySeconds(300); t.stream(); t.advance(400000); }, null, []],
  '手動で選んだコメントが押し出した後に、選んだコメントを配信に出さない': [t => { t.playback.select(key('four')); t.stream(); t.off('four'); }, null, ['three']],
  '手動で選んだコメントが押し出した後に、選んだコメントを削除する': [t => { t.playback.select(key('four')); t.stream(); t.list.apply({ videoId: VIDEO, ids: ['four'] }); }, null, ['three']],
  '件数を増やす': [t => { t.settings.count = 10; }, 'one', ['two', 'three']],
  '件数を減らす': [t => { t.settings.count = 1; }, 'one', ['three']],
  削除: [t => t.list.apply({ videoId: VIDEO, ids: ['two'] }), 'one', ['three']],
  '表示中の削除': [t => t.list.apply({ videoId: VIDEO, ids: ['one'] }), null, ['two', 'three']],
  'コメントの追加': [t => { t.add('five'); t.playback.setDelaySeconds(0); t.advance(20000); }, null, ['two', 'three']],
};

for (const [operation, [run, selected, streamed]] of Object.entries(HELD)) {
  test(`削除の続きを待つ間の操作: ${operation}`, () => {
    const t = createHeld();
    assert.deepEqual(t.output(), ['one', ['two', 'three']]);
    run(t);
    assert.deepEqual(t.output(), [selected, streamed]);
  });
}

test('待つ間にストリームから外れたコメントは、待ち終わったら一覧全体から選び直す', () => {
  const t = createHeld();
  t.settings.count = 1;
  t.stream();
  t.settings.count = 2;
  assert.deepEqual(t.stream(), ['three']);
  t.playback.hold(false);
  assert.deepEqual(t.stream(), ['two', 'three']);
});

test('チャットストリームが無効のまま待ち始めた場合は、有効にしても待ち終わるまで出さない', () => {
  const t = createHeld({ streamEnabled: false });
  t.settings.enabled = true;
  assert.deepEqual(t.stream(), []);
  t.playback.hold(false);
  assert.deepEqual(t.stream(), ['two', 'three']);
});

test('待つ間に「配信に出す」へ戻したコメントは、待ち終わってから、戻した時刻からの待ち時間で出す', () => {
  const t = createHeld();
  t.settings.count = 10;
  t.off('four');
  t.advance(5000);
  t.on('four');
  t.advance(20000);
  assert.equal(t.stream().includes('four'), false);
  t.playback.hold(false);
  assert.equal(t.stream().includes('four'), true);

  const early = createHeld();
  early.settings.count = 10;
  early.off('four');
  early.on('four');
  early.playback.hold(false);
  assert.equal(early.stream().includes('four'), false);
  early.advance(10000);
  assert.equal(early.stream().includes('four'), true);
});
