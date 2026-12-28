// YouTube のチャットの取得と配信。YouTube への通信は偽物に差し替える
const assert = require('node:assert/strict');
const test = require('node:test');
const { KEY, ORIGIN, startServer } = require('./helpers.cjs');
const { loadConfig } = require('../src/config.cjs');
const { MAX_FRAME_BYTES } = require('../src/chat/chat-outbox.cjs');
const { parseItems } = require('../src/chat/chat-items.cjs');
const { authorKey } = require('../src/chat/author-key.cjs');
const { classify } = require('../src/chat/youtube-api.cjs');
// 削除が Mac アプリの一覧に反映されることは、アプリ側の実装で確かめる
const { CommentList } = require('../../src/comment-list.cjs');
const { CommentPlayback, commentKey } = require('../../src/comment-playback.cjs');
const { RelayClient } = require('../../src/relay-client.cjs');

const API_KEY = 'dummy-youtube-api-key-for-test-0001';
const VIDEO = 'dQw4w9WgXcQ';
const OTHER = 'abcdefghijk';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const AVATAR = 'https://yt3.ggpht.com/avatar=s88';

const at = (seconds) => new Date(Date.parse('2026-01-01T00:00:00Z') + seconds * SECOND).toISOString();
const text = (id, body = `本文 ${id}`, { channel = 'UC-author', seconds = 1, name = '視聴者A', avatar = AVATAR } = {}) => ({
  id,
  snippet: { type: 'textMessageEvent', hasDisplayContent: true, displayMessage: body, publishedAt: at(seconds), authorChannelId: channel },
  authorDetails: { channelId: channel, displayName: name, profileImageUrl: avatar },
});
const deleted = (target) => ({ id: `event-${target}`, snippet: { type: 'messageDeletedEvent', publishedAt: at(100), messageDeletedDetails: { deletedMessageId: target } } });
const tombstone = (id) => ({ id, snippet: { type: 'tombstone', publishedAt: at(1) } });
const banned = (channel, seconds = 100, banType = 'permanent') => ({
  id: `ban-${channel}`,
  snippet: { type: 'userBannedEvent', publishedAt: at(seconds), userBannedDetails: { banType, bannedUserDetails: { channelId: channel } } },
});
const failure = (status, reason) => ({ status, body: { error: { code: status, message: `SECRET-BODY ${API_KEY}`, errors: [{ reason }] } } });

/**
 * 偽の YouTube。pages に積んだ順にチャットを返し、無くなれば空を返す。
 */
function createYouTube() {
  const calls = [];
  const youtube = {
    calls,
    pages: [],
    // null の場合は、動画ごとに違うチャットの ID を返す
    video: null,
    // true の間のチャットの要求は、中止されても、release() で指定した応答を後から返す
    defer: false,
    deferred: [],
    interval: 0,
    // true の間は、応答を返さない
    hold: false,
    signals: [],
    chatCalls: () => calls.filter((call) => call.resource === 'messages'),
    videoCalls: () => calls.filter((call) => call.resource === 'videos'),
    async fetch(url, options) {
      const resource = url.pathname.endsWith('/videos') ? 'videos' : 'messages';
      calls.push({ resource, url, options, at: youtube.clock.now() });
      youtube.signals.push(options.signal);
      if (youtube.hold) {
        await new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      let next;
      if (resource === 'videos') {
        next = youtube.video ?? { items: [{ liveStreamingDetails: { activeLiveChatId: `chat-${url.searchParams.get('id')}` } }] };
      } else if (youtube.defer) {
        next = await new Promise((release) => youtube.deferred.push({ chatId: url.searchParams.get('liveChatId'), signal: options.signal, release }));
      } else next = youtube.pages.shift() ?? { items: [] };
      if (next instanceof Error) throw next;
      if (next.status) return new Response(JSON.stringify(next.body), { status: next.status });
      return new Response(JSON.stringify(resource === 'videos' ? next : { nextPageToken: 'token', pollingIntervalMillis: youtube.interval, ...next }));
    },
  };
  return youtube;
}

async function setup(t, { apiKey = API_KEY, video = VIDEO, subscribe = true, limits = {} } = {}) {
  const youtube = createYouTube();
  const context = await startServer(t, { youtubeApiKey: apiKey }, limits, youtube.fetch);
  youtube.clock = context.clock;
  const clients = [];

  // 応答の読み取りと、WebSocket の往復が終わるまで待つ
  async function settle() {
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
      await Promise.all(clients.map((client) => client.sync()));
    }
  }
  async function advance(ms) {
    for (let rest = ms; rest > 0; rest -= 250) {
      context.clock.advance(Math.min(rest, 250));
      for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
    }
    await settle();
  }

  const { client: broadcaster, roomId } = await context.createRoom();
  clients.push(broadcaster);
  if (subscribe) broadcaster.send({ type: 'subscribeChat' });
  if (video) broadcaster.send({ type: 'setVideo', videoId: video });
  await broadcaster.sync();

  async function viewer(id = roomId) {
    const client = await context.viewer(id);
    clients.push(client);
    await client.sync();
    return client;
  }
  async function room(videoId) {
    const made = await context.createRoom();
    clients.push(made.client);
    made.client.send({ type: 'setVideo', videoId });
    await made.client.sync();
    return made;
  }
  async function newBroadcaster() {
    const client = await context.broadcaster();
    clients.push(client);
    return client;
  }
  return { ...context, youtube, broadcaster, roomId, viewer, room, newBroadcaster, advance, settle };
}

// 時計を 250ms ずつ進めるため、応答の時点から数える間隔は、1歩分まで長くなる
function assertGaps(calls, expected) {
  const gaps = calls.slice(1).map((call, i) => call.at - calls[i].at).slice(0, expected.length);
  assert.equal(gaps.length, expected.length);
  gaps.forEach((gap, i) => assert.ok(gap >= expected[i] && gap <= expected[i] + 250, `間隔 ${gaps}`));
}

const take = (client) => client.inbox.splice(0);
const chatItems = (messages) => messages.filter((m) => m.type === 'chat').flatMap((m) => m.items);
const statuses = (messages) => messages.filter((m) => m.type === 'chatStatus').map((m) => m.status);
const removals = (messages) => ({
  ids: messages.filter((m) => m.type === 'chatRemove').flatMap((m) => m.ids),
  authors: messages.filter((m) => m.type === 'chatRemove').flatMap((m) => m.authors),
});

test('取得したコメントを、視聴者と受け取りを希望した配信者へ配り、チャンネル ID は送らない', async (t) => {
  const context = await setup(t);
  const viewer = await context.viewer();
  take(viewer);
  context.youtube.pages.push({ items: [text('m1'), text('m2')] });
  await context.advance(SECOND);

  for (const client of [viewer, context.broadcaster]) {
    const messages = take(client);
    assert.deepEqual(chatItems(messages).map((item) => item.id), ['m1', 'm2']);
    assert.equal(statuses(messages).at(-1), 'active');
    assert.equal(JSON.stringify(messages).includes('UC-author'), false);
    assert.deepEqual(chatItems(messages)[0], {
      id: 'm1', name: '視聴者A', text: '本文 m1', avatar: AVATAR, by: authorKey('UC-author'), at: Date.parse(at(1)),
    });
  }
});

test('受け取りを希望しない配信者（旧版の Mac アプリ）には、チャットを送らない', async (t) => {
  const context = await setup(t, { subscribe: false });
  context.youtube.pages.push({ items: [text('m1')] });
  const viewer = await context.viewer();
  await context.advance(SECOND);
  assert.equal(chatItems(take(viewer)).length, 1);
  assert.deepEqual(take(context.broadcaster).filter((m) => m.type.startsWith('chat')), []);
});

test('受け取りの希望は、ルームを作る前でも後でも使える。認証の応答はキーの有無を伝える', async (t) => {
  for (const [apiKey, chat] of [[API_KEY, true], ['', false]]) {
    const context = await startServer(t, { youtubeApiKey: apiKey }, {}, () => assert.fail('通信'));
    const client = await context.connect('/ws/broadcaster', { headers: { Authorization: `Bearer ${KEY}` } });
    assert.equal((await client.next()).chat, chat);
    client.send({ type: 'subscribeChat' });
    client.send({ type: 'createRoom' });
    assert.equal((await client.next()).type, 'room');
    await client.sync();
    assert.deepEqual(statuses(take(client)), chat ? ['none'] : []);
  }
});

test('API キーが無ければ取得せず、視聴者には未設定を伝える。映像とリアクションは使える', async (t) => {
  const context = await setup(t, { apiKey: '' });
  const viewer = await context.viewer();
  await context.advance(MINUTE);
  assert.equal(context.youtube.calls.length, 0);
  assert.deepEqual(viewer.chatStatus, { type: 'chatStatus', status: 'disabled' });
  assert.equal(viewer.video.videoId, VIDEO);
  assert.equal(viewer.state.enabled, true);
});

test('取得は10秒以上の間隔で、YouTube がより長い間隔を返せば従う', async (t) => {
  const context = await setup(t);
  await context.advance(30 * SECOND);
  context.youtube.interval = 25000;
  await context.advance(60 * SECOND);
  assertGaps(context.youtube.chatCalls(), [10000, 10000, 10000, 25000, 25000]);
  assert.equal(context.youtube.videoCalls().length, 1);
  assert.equal(context.youtube.chatCalls().at(-1).url.searchParams.get('pageToken'), 'token');
});

test('同じ動画を指定する複数のルームは、取得を1本にまとめる', async (t) => {
  const context = await setup(t);
  const second = await context.room(VIDEO);
  const viewers = [await context.viewer(), await context.viewer(second.roomId)];
  viewers.forEach(take);
  context.youtube.pages.push({ items: [text('m1')] });
  await context.advance(12 * SECOND);
  assert.equal(context.youtube.videoCalls().length, 1);
  assert.equal(context.youtube.chatCalls().length, 2);
  for (const viewer of viewers) assert.deepEqual(chatItems(take(viewer)).map((item) => item.id), ['m1']);
});

test('配信者も視聴者もいない間は取得せず、戻ったら再開する', async (t) => {
  const context = await setup(t);
  const viewer = await context.viewer();
  await context.advance(SECOND);
  await context.disconnect(context.broadcaster);
  await context.advance(10 * SECOND);
  assert.equal(context.youtube.chatCalls().length, 2);
  await context.disconnect(viewer);
  await context.advance(MINUTE);
  assert.equal(context.youtube.chatCalls().length, 2);
  await context.viewer();
  await context.advance(SECOND);
  assert.equal(context.youtube.chatCalls().length, 3);
});

test('視聴者の接続し直しを繰り返しても、10秒の下限は破れない', async (t) => {
  const context = await setup(t, { video: '' });
  context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
  await context.broadcaster.sync();
  await context.disconnect(context.broadcaster);
  for (let i = 0; i < 8; i += 1) {
    const viewer = await context.viewer();
    await context.advance(2 * SECOND);
    await context.disconnect(viewer);
    await context.advance(SECOND);
  }
  const times = context.youtube.chatCalls().map((call) => call.at);
  assert.ok(times.length >= 2);
  times.slice(1).forEach((time, i) => assert.ok(time - times[i] >= 10000, `間隔 ${time - times[i]}`));
});

test('動画の付け替えを繰り返しても、1つのルームの取得は10秒に1回まで', async (t) => {
  const context = await setup(t);
  await context.advance(SECOND);
  for (let i = 0; i < 20; i += 1) {
    context.broadcaster.send({ type: 'setVideo', videoId: i % 3 === 0 ? VIDEO : i % 3 === 1 ? OTHER : `video-${String(i).padStart(5, '0')}` });
    await context.broadcaster.sync();
    await context.advance(SECOND);
  }
  const times = context.youtube.chatCalls().map((call) => call.at);
  assert.ok(times.length >= 2);
  times.slice(1).forEach((time, i) => assert.ok(time - times[i] >= 10000, `間隔 ${time - times[i]}`));
});

test('止めた要求が後から成功しても、旧動画のコメントと状態は配らず、次の取得も予約しない', async (t) => {
  // return は、別の動画を経て元の動画へ戻った後に、止めた要求が成功する場合
  for (const stop of ['switch', 'return', 'end']) {
    const context = await setup(t, { video: '' });
    const viewer = await context.viewer();
    context.youtube.defer = true;
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(SECOND);
    const old = context.youtube.deferred.shift();
    assert.equal(old.chatId, `chat-${VIDEO}`);
    context.youtube.defer = false;
    if (stop === 'end') context.broadcaster.send({ type: 'endRoom' });
    else {
      context.youtube.pages.push({ items: [text('new')] });
      context.broadcaster.send({ type: 'setVideo', videoId: OTHER });
    }
    await context.advance(12 * SECOND);
    assert.equal(old.signal.aborted, true);
    const before = take(viewer);
    const broadcasted = take(context.broadcaster);
    if (stop !== 'end') {
      assert.deepEqual(chatItems(before).map((item) => item.id), ['new']);
      assert.deepEqual(chatItems(broadcasted).map((item) => item.id), ['new']);
    }

    if (stop === 'return') {
      context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
      await context.advance(12 * SECOND);
      take(viewer);
      take(context.broadcaster);
    }

    // 新しい取得の予定を確かめてから、古い要求の応答を返す
    const count = context.youtube.calls.length;
    old.release({ items: [text('old')], offlineAt: at(10) });
    await context.settle();
    assert.deepEqual(chatItems(take(viewer)), []);
    const late = take(context.broadcaster);
    assert.deepEqual(chatItems(late), []);
    assert.deepEqual(statuses(late), []);
    assert.equal(context.youtube.calls.length, count);
    await context.advance(30 * SECOND);
    const chats = context.youtube.calls.slice(count).filter((call) => call.resource === 'messages');
    // 古い要求が次を予約すると、10秒ごとの取得が増える
    const next = { switch: OTHER, return: VIDEO }[stop];
    assert.deepEqual(chats.map((call) => call.url.searchParams.get('liveChatId')), next ? Array(3).fill(`chat-${next}`) : [], stop);
  }
});

// 切り替え先の取得の状態（別のルームが予約中／通信中）ごとに、切り替えたルームの下限を確かめる
test('別のルームが取得を予約・実行している動画へ切り替えても、ルームの10秒の下限を守る', async (t) => {
  for (const target of ['scheduled', 'in-flight']) {
    const context = await setup(t, { video: '' });
    context.youtube.defer = target === 'in-flight';
    await context.room(OTHER);
    await context.advance(SECOND);
    context.youtube.defer = false;
    await context.advance(4 * SECOND);
    // 切り替えるルームは、この時点で取得する
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(SECOND);
    const own = context.youtube.chatCalls().find((call) => call.url.searchParams.get('liveChatId') === `chat-${VIDEO}`);
    context.broadcaster.send({ type: 'setVideo', videoId: OTHER });
    await context.broadcaster.sync();
    context.youtube.deferred.shift()?.release({ items: [] });
    await context.advance(20 * SECOND);
    const next = context.youtube.chatCalls().find((call) => call.at > own.at && call.url.searchParams.get('liveChatId') === `chat-${OTHER}`);
    assert.ok(next.at - own.at >= 10 * SECOND, `${target}: ${next.at - own.at}`);
  }
});

test('重なった全体停止は、応答の順にかかわらず期限を短くせず、後から届く成功で表示を戻さない', async (t) => {
  const ok = { items: [text('late')] };
  const quota = failure(403, 'quotaExceeded');
  const config = failure(400, 'keyInvalid');
  for (const [first, second, status, minutes] of [
    [quota, ok, 'quota', 15], [config, ok, 'config', 60], [quota, config, 'config', 60], [config, quota, 'config', 60],
    [quota, quota, 'quota', 15], [config, failure(500, 'backendError'), 'config', 60],
  ]) {
    const context = await setup(t, { video: '' });
    const second_ = await context.room(OTHER);
    await context.advance(SECOND);
    context.youtube.defer = true;
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(10 * SECOND);
    const viewers = [await context.viewer(), await context.viewer(second_.roomId)];
    await context.settle();
    viewers.forEach(take);
    take(context.broadcaster);
    const [one, two] = context.youtube.deferred.splice(0);
    assert.ok(one && two);
    context.youtube.defer = false;
    const viewerStatus = status === 'config' ? 'unavailable' : status;
    // 1件目の時点では、1件目の理由を伝える
    const firstStatus = first === config ? 'unavailable' : first === quota ? 'quota' : viewerStatus;

    // 1件目の失敗の時点で、通信中の別の動画にも停止を伝える
    one.release(first);
    await context.settle();
    for (const viewer of viewers) assert.equal(statuses(take(viewer)).at(-1), firstStatus);
    // 通信中の要求は、停止の理由を受け取れるように残す
    assert.equal(two.signal.aborted, false);

    two.release(second);
    await context.settle();
    for (const viewer of viewers) {
      const messages = take(viewer);
      // 後の応答が期限を延ばす場合だけ、表示を変える
      assert.deepEqual(statuses(messages), firstStatus === viewerStatus ? [] : [viewerStatus]);
      assert.deepEqual(chatItems(messages), []);
    }
    const count = context.youtube.calls.length;
    await context.advance((minutes - 1) * MINUTE);
    assert.equal(context.youtube.calls.length, count, `${status} ${minutes}`);
    context.youtube.pages.push({ items: [] }, { items: [] });
    await context.advance(2 * MINUTE);
    assert.ok(context.youtube.calls.length > count);
    for (const viewer of viewers) assert.equal(statuses(take(viewer)).at(-1), 'active', `${status} ${minutes}`);
  }
});

// 取得実績の有無と、応答の形ごとの判定
test('終了の判定は、取得実績と応答の形で決める', async (t) => {
  const video = (details) => ({ items: [{ liveStreamingDetails: details }] });
  for (const [name, obtained, videoResponse, expected] of [
    ['取得後に終了日時', true, video({ actualEndTime: at(10) }), 'ended'],
    ['取得前に終了日時', false, video({ actualEndTime: at(10) }), 'unavailable'],
    ['終了日時が真偽値', true, video({ actualEndTime: true }), 'error'],
    ['終了日時が読めない文字列', true, video({ actualEndTime: 'soon' }), 'error'],
    ['items が無い', true, {}, 'error'],
    ['動画が無い', true, { items: [] }, 'unavailable'],
    ['チャット開始前', false, video({}), 'waiting'],
    ['取得後にチャットの ID が無い', true, video({}), 'unavailable'],
  ]) {
    const context = await setup(t, { video: '' });
    // 取得できた後にチャットが見つからなくなると、チャットの ID を引き直す
    if (obtained) context.youtube.pages.push({ items: [] }, failure(404, 'liveChatNotFound'));
    else context.youtube.video = videoResponse;
    const viewer = await context.viewer();
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(12 * SECOND);
    context.youtube.video = videoResponse;
    if (obtained) await context.advance(5 * MINUTE);
    const messages = take(viewer);
    assert.equal(statuses(messages).at(-1), expected, name);
    assert.equal(messages.some((m) => m.type === 'reactionsEnabled' && !m.enabled), expected === 'ended', name);
  }

  for (const [name, response] of [
    ['items が無い', {}],
    ['配列の応答', []],
    ['items が配列でない', { items: 'x' }],
    ['offlineAt が数値', { items: [], offlineAt: 1 }],
    ['offlineAt が読めない文字列', { items: [], offlineAt: 'soon' }],
  ]) {
    const context = await setup(t, { video: '' });
    context.youtube.pages.push(response, failure(403, 'liveChatEnded'));
    const viewer = await context.viewer();
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(SECOND);
    assert.equal(statuses(take(viewer)).at(-1), 'error', name);
    // 正常な取得が一度も無いため、その後の終了の通知は終了と扱わない
    await context.advance(11 * SECOND);
    const messages = take(viewer);
    assert.equal(statuses(messages).at(-1), 'waiting', name);
    assert.deepEqual(messages.filter((m) => m.type === 'reactionsEnabled'), [], name);
  }
});

// 送信の期間を進めずに、動画の確認とチャットの1回目の取得だけを終える
async function firstFetch(context) {
  for (let round = 0; round < 3; round += 1) {
    context.clock.advance(0);
    for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  await context.broadcaster.sync();
}

// 削除の通知が1回の送信の期間（16KiB）に収まらない件数
const fillers = (count) => Array.from({ length: count }, (_, i) => deleted(`${'x'.repeat(100)}${i}`));
const removedIds = (messages, videoId) => messages.filter((m) => m.type === 'chatRemove' && m.videoId === videoId).flatMap((m) => m.ids);

// Mac アプリの受け取り。サーバーから届いた通知を、本物の RelayClient と一覧に渡す
function createMac() {
  const playback = new CommentPlayback({ onChange() {}, schedule: () => 1, cancel() {}, delaySeconds: 0 });
  const list = new CommentList({ playback });
  let socket;
  class FakeSocket extends EventTarget {
    constructor() { super(); this.readyState = 1; socket = this; }
    send() {}
    close() {}
    terminate() {}
  }
  const client = new RelayClient({
    WebSocketImpl: FakeSocket, clock: { now: () => 0, setTimeout: () => 1, clearTimeout() {} },
    onChat: (comments) => comments.forEach((c) => list.add(c)), onChatRemove: (change) => list.apply(change), onChatHold: (held) => playback.hold(held),
  });
  const receive = (messages) => {
    for (const message of messages) socket.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }));
  };
  // 接続し直した場合は、中継サーバーの room の通知で同じルームへ戻る
  const connect = () => {
    client.connect({ endpoint: 'wss://relay.example.test/ws/broadcaster', key: KEY });
    receive([{ type: 'authenticated', chat: true }]);
  };
  connect();
  return {
    add: (comment) => list.add(comment),
    pin(videoId, id) {
      const key = commentKey({ videoId, id: `youtube:${id}` });
      // 自動で表示中のコメントは、一度消してから選び直す
      if (playback.selected?.key === key) playback.select(key);
      playback.select(key);
    },
    pinned: () => (playback.settings.manualHold ? playback.selected.id.slice('youtube:'.length) : null),
    ids: () => list.comments.map((c) => c.id.slice('youtube:'.length)).sort(),
    receive,
    connect,
    setVideo: (videoId) => client.setVideo(videoId),
    block: (videoId, id) => playback.setBlocked(commentKey({ videoId, id: `youtube:${id}` }), true),
    blocked: (videoId, id) => playback.comments.get(commentKey({ videoId, id: `youtube:${id}` }))?.blocked,
  };
}

// 時計を進めずに、予約した取得を1回実行する
async function poll(context) {
  for (let round = 0; round < 3; round += 1) {
    context.clock.advance(0);
    for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  await context.broadcaster.sync();
}

/**
 * 旧動画のコメント3件を Mac が受け取った後で、1件を削除、1件の投稿者を追放する。
 * 削除と追放の通知は、送信の期間に収まらない削除の後ろに並ぶ。
 */
async function moderated(t) {
  const context = await setup(t, { video: '' });
  const mac = createMac();
  mac.receive([{ type: 'room', roomId: context.roomId, viewerUrl: `${ORIGIN}/r/${context.roomId}`, videoId: '' }]);
  mac.setVideo(VIDEO);
  context.youtube.pages.push({ items: [text('keep'), text('gone'), text('ban', 'b', { channel: 'UC-banned' })] });
  context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
  await context.broadcaster.sync();
  await poll(context);
  mac.receive(take(context.broadcaster));
  assert.deepEqual(mac.ids(), ['ban', 'gone', 'keep']);
  context.youtube.pages.push({ items: [...fillers(300), deleted('gone'), banned('UC-banned')] });
  context.clock.advance(10 * SECOND);
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
  await context.broadcaster.sync();
  return { ...context, mac };
}

async function rejoin(context, client) {
  await context.disconnect(client);
  const next = await context.newBroadcaster();
  next.send({ type: 'subscribeChat' });
  next.send({ type: 'joinRoom', roomId: context.roomId });
  await next.sync();
  return next;
}

test('削除と追放と映像の切り替えは、解除・終了・接続し直しを経ても Mac の一覧に反映される', async (t) => {
  const change = (videoId) => async (context, client) => {
    context.mac.setVideo(videoId);
    client.send({ type: 'setVideo', videoId });
    await client.sync();
    return client;
  };
  const end = async (context, client) => {
    client.send({ type: 'endRoom' });
    await client.sync();
    return client;
  };
  // 受け取った分を、届く前に回線が切れたものとして捨てる
  const lose = async (context, client) => {
    take(client);
    context.mac.connect();
    return rejoin(context, client);
  };
  const reconnect = async (context, client) => {
    context.mac.receive(take(client));
    context.mac.connect();
    return rejoin(context, client);
  };
  // 前の映像のコメントは全部外し、同じ映像のままなら削除されていない分を残す
  const kept = ['direct', 'keep'];
  const switched = ['direct'];
  const table = {
    動画の切り替え: [[change(OTHER)], switched],
    動画の指定の解除: [[change('')], switched],
    同じ動画の指定し直し: [[change(VIDEO)], kept],
    ルームの終了: [[end], kept],
    解除の直後の終了: [[change(''), end], switched],
    同じ動画のまま到着前の切断: [[lose], kept],
    切り替え後の到着前の切断: [[change(OTHER), lose], switched],
    解除後の到着前の切断: [[change(''), lose], switched],
    同じルームへの復帰: [[change(OTHER), reconnect], switched],
    復帰直後の再切断: [[change(OTHER), lose, lose, lose], switched],
  };
  for (const [label, [steps, expected]] of Object.entries(table)) {
    const context = await moderated(t);
    // 別の動画で直接取得したコメントには、効かない
    context.mac.add({ id: 'youtube:direct', videoId: 'zyxwvutsrqp', authorKey: authorKey('UC-banned'), timestamp: at(1), text: 'd' });
    let client = context.broadcaster;
    for (const step of steps) client = await step(context, client);
    await context.advance(3 * SECOND);
    const received = take(client);
    context.mac.receive(received);
    assert.deepEqual(context.mac.ids(), expected, label);
    // 映像を変えた後は、前の映像の削除と追放を送らない
    const reply = received.findIndex((m) => m.type === 'video');
    if (reply >= 0 && expected === switched) assert.deepEqual(removedIds(received.slice(reply), VIDEO), [], label);
    // 同じ記録を重ねて送らない
    const sent = removedIds(received, VIDEO);
    assert.equal(sent.length, new Set(sent).size, label);
  }
});

test('映像を A から B、また A に戻すと、直近の一覧が届き直し、指定を引き継ぐ', async (t) => {
  const context = await setup(t);
  const mac = createMac();
  mac.receive([{ type: 'room', roomId: context.roomId, viewerUrl: `${ORIGIN}/r/${context.roomId}`, videoId: VIDEO }]);
  context.youtube.pages.push({ items: [text('keep'), text('off')] });
  await context.advance(SECOND);
  mac.receive(take(context.broadcaster));
  mac.block(VIDEO, 'off');
  for (const videoId of [OTHER, VIDEO]) {
    mac.setVideo(videoId);
    context.broadcaster.send({ type: 'setVideo', videoId });
    await context.broadcaster.sync();
    await context.advance(SECOND);
    mac.receive(take(context.broadcaster));
    assert.deepEqual(mac.ids(), videoId === VIDEO ? ['keep', 'off'] : [], videoId);
  }
  assert.equal(mac.blocked(VIDEO, 'off'), true);
  assert.equal(mac.blocked(VIDEO, 'keep'), false);
});

test('映像を切り替えると、切り替え先の手元のコメントは、直近の一覧にある分だけに戻る', async (t) => {
  const context = await setup(t);
  const mac = createMac();
  mac.receive([{ type: 'room', roomId: context.roomId, viewerUrl: `${ORIGIN}/r/${context.roomId}`, videoId: VIDEO }]);
  // 切り替え先の映像を直接取得した分。中継サーバーの直近の一覧には無い
  mac.add({ id: 'youtube:stale', videoId: OTHER, authorKey: 'x', timestamp: at(1), text: 'stale' });
  context.youtube.pages.push({ items: [text('keep')] });
  take(context.broadcaster);
  mac.setVideo(OTHER);
  context.broadcaster.send({ type: 'setVideo', videoId: OTHER });
  await context.broadcaster.sync();
  const received = take(context.broadcaster);
  const reply = received.findIndex((m) => m.type === 'video') + 1;
  mac.receive(received.slice(0, reply));
  assert.deepEqual(mac.ids(), []);
  await context.advance(SECOND);
  mac.receive([...received.slice(reply), ...take(context.broadcaster)]);
  assert.deepEqual(mac.ids(), ['keep']);
});

test('追放と削除の記録は、通知が重なった記録を後まで残す', async (t) => {
  const context = await setup(t);
  const push = async (items) => {
    context.youtube.pages.push({ items });
    await context.advance(10 * SECOND);
  };
  const bans = (from, count) => Array.from({ length: count }, (_, i) => banned(`UC-${from + i}`));
  await push([banned('UC-old'), deleted('old')]);
  await push(bans(0, 199));
  // 1回の応答で扱うのは500件まで
  for (let page = 0; page < 4; page += 1) await push(Array.from({ length: page ? 500 : 499 }, (_, i) => deleted(`d${page}-${i}`)));
  await push([banned('UC-old'), deleted('old')]);
  await push([banned('UC-new'), deleted('new')]);
  take(context.broadcaster);
  await push([text('old'), text('other', 'o', { channel: 'UC-old' }), text('shown')]);
  assert.deepEqual(chatItems(take(context.broadcaster)).map((item) => item.id), ['shown']);
});

test('復帰と再切断を繰り返しても、引き継ぐ削除と追放は増えない', async (t) => {
  const context = await moderated(t);
  let client = context.broadcaster;
  for (let i = 0; i < 4; i += 1) {
    client = await rejoin(context, client);
    await context.advance(3 * SECOND);
    // 1通に収まらない分は、続きの印を付けて分ける
    const removals = take(client).filter((m) => m.type === 'chatRemove');
    assert.ok(removals.length > 1);
    assert.deepEqual(removals.map((m) => m.more === true), removals.map((_, index) => index < removals.length - 1));
    assert.equal(removals.some((m) => m.all), false);
    assert.equal(removedIds(removals, VIDEO).length, 301);
    assert.equal(removals.flatMap((m) => m.authors).length, 1);
  }
});

test('ルームを終えてすぐ次のルームを作っても、前のルームの通知は届かない', async (t) => {
  for (const unset of [false, true]) {
    const context = await moderated(t);
    const client = context.broadcaster;
    if (unset) {
      context.mac.setVideo('');
      client.send({ type: 'setVideo', videoId: '' });
    }
    client.send({ type: 'endRoom' });
    client.send({ type: 'createRoom' });
    await client.sync();
    await context.advance(3 * SECOND);
    const received = take(client);
    const closed = received.findIndex((m) => m.type === 'roomClosed');
    assert.ok(closed >= 0);
    assert.deepEqual(received.slice(closed).filter((m) => m.type === 'chatRemove' || m.type === 'chat'), [], String(unset));
    context.mac.receive(received);
    assert.deepEqual(context.mac.ids(), unset ? [] : ['keep'], String(unset));
  }
});

test('保持できる量を超える動画は、取得元を問わず、その動画の全部を消すように伝える', async (t) => {
  const context = await moderated(t);
  const direct = (id, videoId) => ({ id: `youtube:${id}`, videoId, authorKey: 'x', timestamp: at(1), text: id });
  context.mac.add(direct('direct', VIDEO));
  context.mac.add(direct('elsewhere', OTHER));
  for (let page = 0; page < 5; page += 1) {
    context.youtube.pages.push({ items: fillers(500).map((item, i) => deleted(`${page}-${i}-${'y'.repeat(20)}`)) });
    await context.advance(10 * SECOND);
  }
  take(context.broadcaster);
  const client = await rejoin(context, context.broadcaster);
  await context.advance(3 * SECOND);
  const received = take(client);
  assert.deepEqual(received.filter((m) => m.all), [{ type: 'chatRemove', videoId: VIDEO, ids: [], authors: [], all: true }]);
  context.mac.receive(received);
  // 一度すべて消え、今の動画の直近の一覧が届き直す。別の動画のコメントは残る
  assert.deepEqual(context.mac.ids(), ['elsewhere', 'keep']);
});

test('記録の上限まで削除がある配信でも、接続を保って分けて受け取り、固定表示を残す。終了の知らせはその後に届く', async (t) => {
  const context = await moderated(t);
  for (let page = 0; page < 4; page += 1) {
    const count = page < 3 ? 500 : 199;
    context.youtube.pages.push({ items: fillers(count).map((item, i) => deleted(`${page}-${i}-${'y'.repeat(60)}`)) });
    await context.advance(10 * SECOND);
  }
  context.mac.receive(take(context.broadcaster));
  context.mac.pin(VIDEO, 'keep');
  context.mac.connect();
  const client = await rejoin(context, context.broadcaster);
  await context.advance(5 * SECOND);
  const rejoined = take(client);
  context.mac.receive(rejoined);
  assert.equal(rejoined.some((m) => m.all), false);
  assert.equal(removedIds(rejoined, VIDEO).length, 2000);
  assert.deepEqual([context.mac.ids(), context.mac.pinned()], [['keep'], 'keep']);

  client.send({ type: 'endRoom' });
  await client.sync();
  client.send({ type: 'createRoom' });
  await client.sync();
  const ended = take(client);
  assert.ok(ended.findIndex((m) => m.type === 'roomClosed') >= 0);
  assert.equal(ended.some((m) => m.all), false);
});

test('ルームを終える時は、未送信の削除と追放を、視聴者にも終了の知らせより先に送る', async (t) => {
  const context = await setup(t);
  context.youtube.pages.push({ items: [text('keep'), text('gone'), text('ban', 'b', { channel: 'UC-banned' })] });
  await context.advance(SECOND);
  const viewer = await context.viewer();
  await context.advance(SECOND);
  take(viewer);
  // 削除と追放が、送信の期間に収まらない削除の後ろに並んだまま、ルームを終える
  context.youtube.pages.push({ items: [...fillers(300), deleted('gone'), banned('UC-banned')] });
  context.clock.advance(10 * SECOND);
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
  context.broadcaster.send({ type: 'endRoom' });
  await viewer.closed;
  const received = take(viewer);
  assert.equal(received.at(-1).type, 'roomClosed');
  assert.ok(removedIds(received, VIDEO).includes('gone'));
  assert.ok(received.flatMap((m) => m.authors ?? []).some((ban) => ban.by === authorKey('UC-banned')));
});

test('履歴の送信が集中しても他のルームの配信は進み、待った視聴者にも履歴が届く', async (t) => {
  const limits = { historyBytesPerWindow: 8000, historyRoomBytesPerWindow: 4000 };
  const context = await setup(t, { limits });
  const items = Array.from({ length: 30 }, (_, i) => text(`h${i}`));
  context.youtube.pages.push({ items });
  await context.advance(SECOND);
  const other = await context.room(OTHER);
  await context.advance(SECOND);
  const live = await context.viewer(other.roomId);
  await context.advance(SECOND);
  take(live);

  const crowd = [];
  for (let i = 0; i < 16; i += 1) crowd.push(await context.viewer());
  await context.settle();
  const served = () => crowd.filter((viewer) => chatItems(viewer.inbox).length > 0).length;
  // 時計を進めていない間は、上限の分だけが届く
  assert.ok(served() <= 1, String(served()));
  // 待っている間のコメントは、履歴の後ろに重複なく並ぶ
  context.youtube.pages.push({ items: [text('now-a')] }, { items: [text('now-b')] });
  await context.advance(20 * SECOND);
  assert.equal(chatItems(take(live)).length, 1);
  for (const viewer of crowd) {
    const ids = chatItems(take(viewer)).map((item) => item.id);
    assert.equal(ids.length, new Set(ids).size);
    assert.deepEqual(ids.slice(0, 30), items.map((item) => item.id));
    assert.equal(ids.length, 31);
  }
});

test('履歴を待つ間に直近の件数を超える新着と削除が届いても、欠けも重複もなく届く', async (t) => {
  const context = await setup(t, { limits: { historyBytesPerWindow: 4000, historyRoomBytesPerWindow: 4000 } });
  const page = (from, count) => Array.from({ length: count }, (_, i) => text(`n${from + i}`, `本文 ${from + i}`, { seconds: from + i }));
  context.youtube.pages.push({ items: page(0, 50) });
  await context.advance(SECOND);
  const viewers = [];
  // 履歴は1件ずつ送るため、後ろの視聴者は、次の取得より長く待つ
  for (let i = 0; i < 60; i += 1) viewers.push(await context.viewer());
  await context.settle();
  const last = viewers.at(-1);
  assert.equal(chatItems(last.inbox).length, 0);
  context.youtube.pages.push({ items: [...page(50, 60), deleted('n3'), deleted('n55')] });
  await context.advance(60 * SECOND);
  const expected = page(0, 110).map((item) => item.id).filter((id) => id !== 'n3' && id !== 'n55');
  const messages = take(last);
  const shown = new Set();
  for (const message of messages) {
    if (message.type === 'chat') {
      for (const item of message.items) {
        assert.equal(shown.has(item.id), false, item.id);
        shown.add(item.id);
      }
    } else if (message.type === 'chatRemove') {
      for (const id of message.ids) shown.delete(id);
    }
  }
  const got = chatItems(messages).map((item) => item.id).filter((id) => id !== 'n3' && id !== 'n55');
  assert.deepEqual(got, expected);
});

test('履歴は期間ごとに上限の範囲で送り、切れた接続は後ろを止めない', async (t) => {
  const context = await setup(t, { limits: { historyBytesPerWindow: 16000, historyRoomBytesPerWindow: 8000 } });
  const items = Array.from({ length: 50 }, (_, i) => text(`big${i}`, '長'.repeat(500), { seconds: i }));
  context.youtube.pages.push({ items });
  await context.advance(SECOND);
  const viewers = [];
  for (let i = 0; i < 4; i += 1) viewers.push(await context.viewer());
  await context.settle();
  const size = (client) => client.inbox.filter((m) => m.type === 'chat' && m.items.length).reduce((sum, m) => sum + Buffer.byteLength(JSON.stringify(m)), 0);
  const total = () => viewers.slice(1).reduce((sum, client) => sum + size(client), 0);
  // 先頭の接続は、順番が来ている途中で切れる
  await context.disconnect(viewers[0]);
  let before = total();
  for (let window = 0; window < 200; window += 1) {
    context.clock.advance(250);
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    await Promise.all(viewers.slice(1).map((client) => client.sync()));
    assert.ok(total() - before <= 8000, `${total() - before}`);
    before = total();
  }
  for (const viewer of viewers.slice(1)) assert.deepEqual(chatItems(viewer.inbox).map((item) => item.id), items.map((item) => item.id));
});

test('動画の変更・ルームの終了・サーバー停止で、通信とタイマーを止め、古い結果を混ぜない', async (t) => {
  const context = await setup(t, { video: '' });
  const viewer = await context.viewer();
  for (const stop of [
    () => context.broadcaster.send({ type: 'setVideo', videoId: OTHER }),
    () => context.broadcaster.send({ type: 'endRoom' }),
  ]) {
    context.youtube.hold = false;
    await context.advance(MINUTE);
    context.youtube.hold = true;
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(MINUTE);
    const signal = context.youtube.signals.at(-1);
    assert.equal(signal.aborted, false);
    context.youtube.hold = false;
    stop();
    await context.advance(SECOND);
    assert.equal(signal.aborted, true);
  }
  take(viewer);
  const count = context.youtube.calls.length;
  await context.advance(10 * MINUTE);
  assert.equal(context.youtube.calls.length, count);
});

test('サーバーを停止すると、取得のタイマーが残らない', async (t) => {
  const context = await setup(t);
  await context.viewer();
  await context.advance(SECOND);
  await context.server.close();
  const count = context.youtube.calls.length;
  context.clock.advance(60 * MINUTE);
  assert.equal(context.youtube.calls.length, count);
  assert.equal(context.clock.pending(), 0);
});

test('同じ ID のコメントは、ページをまたいでも1回だけ配る', async (t) => {
  const context = await setup(t);
  context.youtube.pages.push({ items: [text('m1'), text('m1')] }, { items: [text('m1'), text('m2')] });
  await context.advance(11 * SECOND);
  assert.deepEqual(chatItems(take(context.broadcaster)).map((item) => item.id), ['m1', 'm2']);
});

test('削除されたコメントは消すように伝え、後から届いても、後から参加した視聴者にも出さない', async (t) => {
  for (const event of [deleted, tombstone]) {
    const context = await setup(t);
    const viewer = await context.viewer();
    context.youtube.pages.push({ items: [text('m1'), text('m2')] }, { items: [event('m1')] }, { items: [text('m1'), text('m3')] });
    await context.advance(21 * SECOND);
    const messages = take(viewer);
    assert.deepEqual(removals(messages).ids, ['m1']);
    assert.deepEqual(chatItems(messages).map((item) => item.id), ['m1', 'm2', 'm3']);
    const late = await context.viewer();
    await context.settle();
    assert.deepEqual(chatItems(take(late)).map((item) => item.id), ['m2', 'm3']);
  }
});

test('本文より先に削除が届いたコメントは、後から届いても配らない', async (t) => {
  const context = await setup(t);
  context.youtube.pages.push({ items: [deleted('m1')] }, { items: [text('m1'), text('m2')] });
  await context.advance(11 * SECOND);
  assert.deepEqual(chatItems(take(context.broadcaster)).map((item) => item.id), ['m2']);
});

test('利用枠を超えた時点で、ほかの動画の予約済みの取得も止める', async (t) => {
  const context = await setup(t);
  // 2本の取得の時刻をずらし、片方の予約が残った状態で超過させる
  await context.advance(5 * SECOND);
  await context.room(OTHER);
  await context.advance(SECOND);
  context.youtube.pages.push(failure(403, 'quotaExceeded'));
  await context.advance(5 * SECOND);
  const count = context.youtube.calls.length;
  await context.advance(14 * MINUTE);
  assert.equal(context.youtube.calls.length, count);
});

test('追放は永久も一時も、それより前の投稿を消す。一時的な追放の後の投稿は出る', async (t) => {
  for (const banType of ['permanent', 'temporary']) {
    const context = await setup(t);
    context.youtube.pages.push(
      { items: [text('a1', 'a', { channel: 'UC-bad' }), text('b1', 'b', { channel: 'UC-good' })] },
      { items: [banned('UC-bad', 100, banType)] },
      { items: [text('a2', 'old', { channel: 'UC-bad', seconds: 50 }), text('a3', 'new', { channel: 'UC-bad', seconds: 500 })] },
    );
    await context.advance(21 * SECOND);
    const messages = take(context.broadcaster);
    assert.deepEqual(removals(messages).authors, [{ by: authorKey('UC-bad'), before: Date.parse(at(100)) }]);
    assert.deepEqual(chatItems(messages).map((item) => item.id), ['a1', 'b1', 'a3']);
    assert.equal(JSON.stringify(messages).includes('UC-bad'), false);
    const late = await context.viewer();
    await context.settle();
    assert.deepEqual(chatItems(take(late)).map((item) => item.id), ['b1', 'a3']);
  }
});

test('切れていた間の削除は、接続し直した配信者にも伝える', async (t) => {
  const context = await setup(t);
  await context.viewer();
  context.youtube.pages.push({ items: [text('m1')] }, { items: [deleted('m1'), banned('UC-x')] });
  await context.advance(SECOND);
  await context.disconnect(context.broadcaster);
  await context.advance(11 * SECOND);
  const again = await context.newBroadcaster();
  again.send({ type: 'subscribeChat' });
  again.send({ type: 'joinRoom', roomId: context.roomId });
  await context.settle();
  await again.sync();
  const messages = take(again);
  assert.deepEqual(removals(messages).ids, ['m1']);
  assert.equal(removals(messages).authors.length, 1);
  assert.deepEqual(chatItems(messages), []);
});

test('配信の終了は、取得できた後だけ伝え、リアクションも止める。別の動画を指定すると再開する', async (t) => {
  for (const ending of [
    { items: [], offlineAt: at(10) },
    { items: [{ id: 'end', snippet: { type: 'chatEndedEvent', publishedAt: at(1) } }] },
    failure(403, 'liveChatEnded'),
  ]) {
    const context = await setup(t);
    const viewer = await context.viewer();
    context.youtube.pages.push({ items: [text('m1')] }, ending);
    await context.advance(11 * SECOND);
    let messages = take(viewer);
    assert.equal(statuses(messages).at(-1), 'ended');
    assert.deepEqual(messages.filter((m) => m.type === 'reactionsEnabled').at(-1), { type: 'reactionsEnabled', enabled: false });
    assert.equal(statuses(take(context.broadcaster)).at(-1), 'ended');
    const count = context.youtube.calls.length;
    await context.advance(10 * MINUTE);
    assert.equal(context.youtube.calls.length, count);
    assert.equal(context.server.stats().rooms, 1);

    context.broadcaster.send({ type: 'setVideo', videoId: OTHER });
    await context.broadcaster.sync();
    await context.advance(SECOND);
    messages = take(viewer);
    assert.deepEqual(messages.filter((m) => m.type === 'reactionsEnabled'), [{ type: 'reactionsEnabled', enabled: true }]);
    assert.equal(statuses(messages).at(-1), 'active');
  }
});

test('一度も取得できていないチャットの終了は、終了と扱わない', async (t) => {
  const context = await setup(t, { video: '' });
  context.youtube.pages.push(failure(403, 'liveChatEnded'));
  const viewer = await context.viewer();
  context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
  await context.advance(SECOND);
  const messages = take(viewer);
  assert.equal(statuses(messages).at(-1), 'waiting');
  assert.deepEqual(messages.filter((m) => m.type === 'reactionsEnabled'), []);
});

test('配信の開始前は、動画の確認を1分おきにして待つ', async (t) => {
  const context = await setup(t, { video: '' });
  context.youtube.video = { items: [{ liveStreamingDetails: { scheduledStartTime: at(1000) } }] };
  context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
  await context.advance(150 * SECOND);
  assert.equal(context.youtube.videoCalls().length, 3);
  assert.equal(context.youtube.chatCalls().length, 0);
  assert.equal(statuses(take(context.broadcaster)).at(-1), 'waiting');
});

test('利用枠を超えたら15分止め、動画を変えても叩かない', async (t) => {
  const context = await setup(t, { video: '' });
  context.youtube.pages.push(failure(403, 'quotaExceeded'));
  const viewer = await context.viewer();
  context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
  await context.advance(SECOND);
  assert.equal(statuses(take(viewer)).at(-1), 'quota');
  const count = context.youtube.calls.length;
  context.broadcaster.send({ type: 'setVideo', videoId: OTHER });
  await context.advance(14 * MINUTE);
  assert.equal(context.youtube.calls.length, count);
  assert.equal(statuses(take(viewer)).at(-1), 'quota');
  await context.advance(2 * MINUTE);
  assert.ok(context.youtube.calls.length > count);
  assert.equal(statuses(take(viewer)).at(-1), 'active');
});

test('通信エラーは間隔を延ばして再試行し、直れば元に戻る', async (t) => {
  const context = await setup(t, { video: '' });
  context.youtube.pages.push(new Error('network'), { status: 503, body: {} }, { status: 500, body: {} });
  const viewer = await context.viewer();
  context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
  await context.advance(90 * SECOND);
  assertGaps(context.youtube.chatCalls(), [10000, 20000, 40000, 10000]);
  const seen = statuses(take(viewer));
  assert.deepEqual(seen.slice(seen.indexOf('error')), ['error', 'active']);
});

// 取得の続きの位置を失う応答と、取り直すまで待つ時間
const LOSSES = {
  '無効なページトークン': [failure(400, 'pageTokenInvalid'), 10 * SECOND],
  'チャットの引き直し': [failure(403, 'liveChatDisabled'), 5 * MINUTE],
};

// 最後の reset より後に届いたコメント
const afterReset = (messages) => chatItems(messages.slice(messages.findLastIndex((m) => m.type === 'chat' && m.reset))).map((item) => item.id);

for (const [label, [response, wait]] of Object.entries(LOSSES)) {
  test(`取得の続きの位置を失うと、受け手の一覧を直近の分に入れ替える: ${label}`, async (t) => {
    const context = await setup(t, { video: '' });
    const mac = createMac();
    mac.receive([{ type: 'room', roomId: context.roomId, viewerUrl: `${ORIGIN}/r/${context.roomId}`, videoId: '' }]);
    mac.setVideo(VIDEO);
    context.youtube.pages.push({ items: [text('old'), text('off'), text('pin'), text('removed')] });
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(SECOND);
    context.youtube.pages.push({ items: [deleted('removed')] });
    await context.advance(10 * SECOND);
    mac.receive(take(context.broadcaster));
    mac.block(VIDEO, 'off');
    mac.pin(VIDEO, 'pin');
    const viewer = await context.viewer();
    take(viewer);

    context.youtube.pages.push(response);
    await context.advance(10 * SECOND);
    const lost = take(context.broadcaster);
    assert.deepEqual(lost.filter((m) => m.type === 'chatRemove').map((m) => [m.all, m.ids, m.authors]), [[true, [], []]]);
    mac.receive(lost);
    assert.deepEqual([mac.ids(), mac.pinned()], [[], null]);
    const emptied = take(viewer);
    assert.deepEqual(emptied.filter((m) => m.type === 'chat').map((m) => [m.reset, m.items]), [[true, []]]);
    const early = await context.viewer();
    assert.deepEqual(chatItems(take(early)), []);

    // 取り直した応答にあるコメントだけを配る。消したコメントは戻らず、同じコメントは1回だけ配る
    context.youtube.pages.push({ items: [text('off'), text('pin'), text('removed'), text('new')] });
    await context.advance(wait + 10 * SECOND);
    const refetched = take(context.broadcaster);
    mac.receive(refetched);
    assert.deepEqual(chatItems(refetched).map((item) => item.id), ['off', 'pin', 'new']);
    assert.deepEqual([mac.ids(), mac.blocked(VIDEO, 'off'), mac.pinned()], [['new', 'off', 'pin'], true, null]);
    for (const client of [viewer, early]) assert.deepEqual(chatItems(take(client)).map((item) => item.id), ['off', 'pin', 'new']);
    const late = await context.viewer();
    await context.advance(SECOND);
    assert.deepEqual(afterReset(take(late)), ['off', 'pin', 'new']);
  });

  test(`取得の続きの位置を失った時に切断中の配信者にも、戻った時に入れ替えを伝える: ${label}`, async (t) => {
    const context = await setup(t);
    const viewer = await context.viewer();
    context.youtube.pages.push({ items: [text('old')] });
    await context.advance(SECOND);
    await context.disconnect(context.broadcaster);
    context.youtube.pages.push(response, { items: [text('new')] });
    await context.advance(wait + 30 * SECOND);
    assert.deepEqual(afterReset(take(viewer)), ['new']);

    const next = await context.newBroadcaster();
    next.send({ type: 'subscribeChat' });
    next.send({ type: 'joinRoom', roomId: context.roomId });
    await context.settle();
    const messages = take(next);
    assert.equal(messages.find((m) => m.type === 'chatRemove').all, true);
    assert.deepEqual(chatItems(messages).map((item) => item.id), ['new']);
  });

  test(`取得の続きの位置を失うと、順番を待つ直近の一覧を捨てる: ${label}`, async (t) => {
    const limits = { historyBytesPerWindow: 4000, historyRoomBytesPerWindow: 4000 };
    const context = await setup(t, { limits });
    const old = Array.from({ length: 30 }, (_, i) => text(`h${i}`));
    context.youtube.pages.push({ items: old });
    await context.advance(SECOND);
    context.youtube.defer = true;
    await context.advance(10 * SECOND);
    const crowd = [];
    for (let i = 0; i < 8; i += 1) crowd.push(await context.viewer());
    // まだ直近の一覧が届いていない視聴者がいる
    assert.ok(crowd.some((viewer) => chatItems(viewer.inbox).length === 0));
    context.youtube.defer = false;
    context.youtube.pages.push({ items: [text('new')] });
    context.youtube.deferred[0].release(response);
    await context.advance(wait + 30 * SECOND);
    for (const viewer of crowd) assert.deepEqual(afterReset(take(viewer)), ['new']);
  });
}

// nextPageToken として使えない値。undefined は、応答に無いことを表す
const UNUSABLE_TOKENS = { 空文字: '', 欠落: undefined, 数値: 1, オブジェクト: { bad: true }, 長すぎる値: 'x'.repeat(2049) };

test('使えない形の nextPageToken では、今の続きの位置を保つ', async (t) => {
  for (const [label, nextPageToken] of Object.entries(UNUSABLE_TOKENS)) {
    const context = await setup(t, { video: '' });
    const viewer = await context.viewer();
    context.youtube.pages.push(
      { items: [text('old')], nextPageToken: 'first' },
      { items: [text('old'), text('mid')], nextPageToken },
      { items: [text('mid'), text('new')], nextPageToken: 'x'.repeat(2048) },
    );
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(32 * SECOND);
    const sent = context.youtube.chatCalls().map((call) => call.url.searchParams.get('pageToken'));
    assert.deepEqual(sent.slice(0, 4), [null, 'first', 'first', 'x'.repeat(2048)], label);
    const messages = take(viewer);
    assert.deepEqual(chatItems(messages).map((item) => item.id), ['old', 'mid', 'new'], label);
    assert.deepEqual(messages.filter((m) => m.type === 'chatRemove'), [], label);
  }
});

test('続きの位置を一度も得ていない動画は、チャットを引き直しても一覧を入れ替えない', async (t) => {
  for (const [label, nextPageToken] of Object.entries(UNUSABLE_TOKENS)) {
    const context = await setup(t, { video: '' });
    const viewer = await context.viewer();
    context.youtube.pages.push({ items: [text('old')], nextPageToken }, failure(403, 'liveChatDisabled'));
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(SECOND);
    take(viewer);
    take(context.broadcaster);
    await context.advance(12 * SECOND);
    for (const client of [viewer, context.broadcaster]) {
      assert.deepEqual(take(client).filter((m) => m.type === 'chatRemove' || m.reset), [], label);
    }
    // 引き直した後に位置を得ると、次の喪失では入れ替える
    context.youtube.pages.push({ items: [text('next')], nextPageToken: 'second' }, failure(400, 'pageTokenInvalid'));
    await context.advance(5 * MINUTE);
    await context.advance(11 * SECOND);
    assert.equal(context.youtube.chatCalls().some((call) => call.url.searchParams.get('pageToken') === 'second'), true, label);
    assert.equal(take(context.broadcaster).some((m) => m.type === 'chatRemove' && m.all), true, label);
  }
});

test('取得できていた動画でチャットの ID が無くなると、表示できない状態にして5分おきに確かめる', async (t) => {
  const context = await setup(t, { video: '' });
  context.youtube.pages.push({ items: [text('old')] }, failure(403, 'liveChatDisabled'));
  const viewer = await context.viewer();
  context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
  await context.advance(12 * SECOND);
  context.youtube.video = { items: [{ liveStreamingDetails: {} }] };
  const before = context.youtube.videoCalls().length;
  await context.advance(16 * MINUTE);
  assertGaps(context.youtube.videoCalls().slice(before), [5 * MINUTE, 5 * MINUTE]);
  assert.equal(statuses(take(viewer)).at(-1), 'unavailable');
});

for (const [label, [response, wait]] of Object.entries(LOSSES)) {
  test(`取り直した直後は、削除と追放を除いた直近50件だけを配る: ${label}`, async (t) => {
    const context = await setup(t, { video: '' });
    const viewer = await context.viewer();
    const mac = createMac();
    mac.receive([{ type: 'room', roomId: context.roomId, viewerUrl: `${ORIGIN}/r/${context.roomId}`, videoId: '' }]);
    mac.setVideo(VIDEO);
    const ids = (from, to) => Array.from({ length: to - from }, (_, i) => `m${from + i}`);
    const posts = (from, to) => ids(from, to).map((id) => text(id));
    // 初めての取得は、全部を配る
    context.youtube.pages.push({ items: posts(0, 60) });
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(2 * SECOND);
    assert.deepEqual(chatItems(take(context.broadcaster)).map((item) => item.id), ids(0, 60));
    take(viewer);

    context.youtube.pages.push(response);
    await context.advance(10 * SECOND);
    const banned1 = text('byBanned', '本文', { channel: 'UC-banned' });
    context.youtube.pages.push({ items: [...posts(0, 70), banned1, deleted('m69'), banned('UC-banned')] });
    await context.advance(wait + 10 * SECOND);
    const refetched = take(context.broadcaster);
    mac.receive(refetched);
    assert.deepEqual(chatItems(refetched).map((item) => item.id), ids(19, 69));
    assert.deepEqual(mac.ids().sort(), ids(19, 69).sort());
    assert.deepEqual(chatItems(take(viewer)).map((item) => item.id), ids(19, 69));
    assert.deepEqual(refetched.filter((m) => m.type === 'chatRemove').flatMap((m) => m.ids), ['m69']);

    // 配らなかった本文は後からも出さない。続きの取得は、件数を限らない
    context.youtube.pages.push({ items: [...posts(0, 19), ...posts(70, 130)] });
    await context.advance(10 * SECOND);
    assert.deepEqual(chatItems(take(context.broadcaster)).map((item) => item.id), ids(70, 130));
  });
}

test('取得の続きの位置を保つ失敗と、一度も取得できていない動画では、一覧を入れ替えない', async (t) => {
  const kept = {
    通信の失敗: new Error('network'),
    サーバーの失敗: { status: 503, body: {} },
    回数の制限: failure(429, 'rateLimitExceeded'),
    利用枠の超過: failure(403, 'quotaExceeded'),
    キーの誤り: failure(400, 'keyInvalid'),
    理由の分からない400: failure(400, 'badRequest'),
  };
  for (const [label, response] of Object.entries(kept)) {
    const context = await setup(t);
    const viewer = await context.viewer();
    context.youtube.pages.push({ items: [text('old')] });
    await context.advance(SECOND);
    take(viewer);
    take(context.broadcaster);
    context.youtube.pages.push(response);
    await context.advance(10 * SECOND);
    for (const client of [viewer, context.broadcaster]) {
      assert.deepEqual(take(client).filter((m) => m.type === 'chatRemove' || m.reset), [], label);
    }
    const late = await context.viewer();
    await context.advance(SECOND);
    assert.deepEqual(chatItems(take(late)).map((item) => item.id), ['old'], label);
  }
  for (const response of [failure(403, 'liveChatDisabled'), failure(403, 'liveChatEnded')]) {
    const context = await setup(t, { video: '' });
    const viewer = await context.viewer();
    take(viewer);
    context.youtube.pages.push(response);
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(SECOND);
    // 映像の指定による reset の後は、一覧を捨てる指示を足さない
    assert.equal(take(viewer).filter((m) => m.reset).length, 1);
    assert.deepEqual(take(context.broadcaster).filter((m) => m.type === 'chatRemove'), []);
  }
});

test('キーの誤りと無効なチャットは叩き続けず、視聴者には設定の詳しさを出さない', async (t) => {
  for (const [response, viewerStatus, broadcasterStatus, wait] of [
    [failure(400, 'keyInvalid'), 'unavailable', 'config', 59 * MINUTE],
    [failure(403, 'accessNotConfigured'), 'unavailable', 'config', 59 * MINUTE],
    [failure(403, 'liveChatDisabled'), 'unavailable', 'unavailable', 4 * MINUTE],
    [failure(404, 'liveChatNotFound'), 'unavailable', 'unavailable', 4 * MINUTE],
  ]) {
    const context = await setup(t, { video: '' });
    context.youtube.pages.push(response);
    const viewer = await context.viewer();
    context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
    await context.advance(SECOND);
    assert.equal(statuses(take(viewer)).at(-1), viewerStatus);
    assert.equal(statuses(take(context.broadcaster)).at(-1), broadcasterStatus);
    const count = context.youtube.calls.length;
    await context.advance(wait);
    assert.equal(context.youtube.calls.length, count);
  }
});

test('API キーはヘッダーで送り、URL・ログ・クライアントへの応答に出さない', async (t) => {
  const context = await setup(t, { video: '' });
  context.youtube.pages.push(failure(500, 'backendError'), failure(403, 'quotaExceeded'), failure(400, 'keyInvalid'));
  const viewer = await context.viewer();
  context.broadcaster.send({ type: 'setVideo', videoId: VIDEO });
  await context.advance(2 * SECOND);
  await context.advance(30 * MINUTE);
  for (const { url, options } of context.youtube.calls) {
    assert.equal(url.href.includes(API_KEY), false);
    assert.equal(options.headers['x-goog-api-key'], API_KEY);
    assert.equal(options.redirect, 'error');
  }
  const exposed = JSON.stringify([context.logs, take(viewer), take(context.broadcaster)]);
  assert.equal(exposed.includes(API_KEY), false);
  assert.equal(exposed.includes('SECRET-BODY'), false);
  assert.ok(context.logs.some((line) => line.includes('利用枠')));
});

test('YOUTUBE_API_KEY は省略でき、形式が違えば値を出さずに起動に失敗する', () => {
  const env = { BROADCASTER_KEY: KEY };
  assert.equal(loadConfig(env).youtubeApiKey, '');
  assert.equal(loadConfig({ ...env, YOUTUBE_API_KEY: '' }).youtubeApiKey, '');
  assert.equal(loadConfig({ ...env, YOUTUBE_API_KEY: API_KEY }).youtubeApiKey, API_KEY);
  for (const value of [' ', 'short', `${API_KEY}\n`, `"${API_KEY}"`, `${API_KEY} `, 'ａ'.repeat(39), 'a'.repeat(201)]) {
    assert.throws(() => loadConfig({ ...env, YOUTUBE_API_KEY: value }), (error) => (
      error.name === 'ConfigError' && (value.trim() === '' || !error.message.includes(value.trim()))
    ));
  }
});

test('上限いっぱいの長さの多バイト文字でも、1通は4000バイト以下で、接続は切れない', async (t) => {
  for (const [name, body] of [['😀'.repeat(100), '👨‍👩‍👧‍👦'.repeat(200)], ['"'.repeat(100), '\\'.repeat(900)], ['あ'.repeat(100), '漢'.repeat(900)]]) {
    const context = await setup(t);
    const sizes = [];
    const viewer = await context.viewer();
    for (const socket of [viewer.socket, context.broadcaster.socket]) socket.on('message', (data) => sizes.push(data.length));
    const avatar = `https://yt3.ggpht.com/${'a'.repeat(480)}`;
    context.youtube.pages.push({
      items: Array.from({ length: 200 }, (_, i) => text(`${'i'.repeat(240)}${i}`, body, { name, avatar })),
    });
    await context.advance(15 * SECOND);
    assert.ok(Math.max(...sizes) <= 4000 && MAX_FRAME_BYTES <= 4096, String(Math.max(...sizes)));
    for (const client of [viewer, context.broadcaster]) {
      const items = chatItems(take(client));
      assert.equal(items.length, 200);
      assert.ok(Array.from(items[0].text).length <= 500);
      assert.ok(Array.from(items[0].name).length <= 60);
      assert.equal(items[0].text.isWellFormed(), true);
    }
    // 後から参加した視聴者には、直近の50件だけを送る
    const late = await context.viewer();
    await context.advance(5 * SECOND);
    assert.equal(chatItems(take(late)).length, 50);
    assert.equal(late.socket.readyState, late.socket.OPEN);
  }
});

test('不正なデータは捨て、ほかのコメントの取得は止めない', async (t) => {
  const context = await setup(t);
  context.youtube.pages.push({
    items: [
      null, 'x', 5, {}, { id: 'no-snippet' }, { id: 1, snippet: { type: 'textMessageEvent', displayMessage: 'x' } },
      text('bad id', 'x'), text('x'.repeat(300), 'x'), text('empty', ''),
      { id: 'super', snippet: { type: 'superChatEvent', displayMessage: '¥500' } },
      text('ok', '<img src=x onerror=alert(1)>\u0000\n', { name: null }),
    ],
    pollingIntervalMillis: 'soon',
    nextPageToken: { bad: true },
  });
  await context.advance(SECOND);
  const items = chatItems(take(context.broadcaster));
  assert.deepEqual(items.map((item) => [item.id, item.name, item.text]), [['ok', '視聴者', '<img src=x onerror=alert(1)>  ']]);
  await context.advance(10 * SECOND);
  assert.equal(context.youtube.chatCalls().length, 2);
  assert.deepEqual(parseItems('not-array', 0), []);
});

test('アイコンは https の Google の画像配信ドメインだけを通す', () => {
  const pass = (avatar) => parseItems([text('m', 'x', { avatar })], 0)[0].message.avatar;
  for (const url of [AVATAR, 'https://ggpht.com/a', 'https://lh3.googleusercontent.com/a']) assert.equal(pass(url), url);
  for (const url of [
    'http://yt3.ggpht.com/a', 'https://ggpht.com.evil.example/a', 'https://evilggpht.com/a', 'https://example.com/a',
    'https://user@yt3.ggpht.com/a', 'https://yt3.ggpht.com:8443/a', 'javascript:alert(1)', 'data:image/png;base64,AA', '', null,
  ]) assert.equal(pass(url), '', String(url));
});

test('エラーの理由は、次の動きごとに分ける', () => {
  const data = (reason) => ({ error: { errors: [{ reason }] } });
  for (const [status, reason, paged, expected] of [
    [403, 'quotaExceeded', false, 'quota'], [403, 'dailyLimitExceeded', false, 'quota'], [403, 'rateLimitExceeded', false, 'rate'],
    [429, 'x', false, 'rate'], [403, 'liveChatEnded', false, 'ended'], [403, 'forbidden', false, 'chat'],
    [400, 'pageTokenInvalid', true, 'token'], [400, 'badRequest', false, 'key'], [401, 'x', false, 'key'], [500, 'backendError', false, 'transient'],
  ]) {
    assert.equal(classify(status, data(reason), 'liveChat/messages', paged), expected, reason);
  }
  assert.equal(classify(400, { error: { details: [{ reason: 'API_KEY_INVALID' }] } }, 'liveChat/messages', true), 'key');
  assert.equal(classify(500, null, 'videos', false), 'transient');

  // HTTP の状態、errors の理由（と場所）、ErrorInfo の理由、ページトークンの有無の組み合わせ
  for (const [status, errors, info, paged, expected] of [
    [403, ['forbidden'], 'SERVICE_DISABLED', false, 'key'],
    [403, ['forbidden'], 'API_KEY_SERVICE_BLOCKED', true, 'key'],
    [403, ['forbidden'], 'API_KEY_HTTP_REFERRER_BLOCKED', false, 'key'],
    [403, ['forbidden'], 'API_KEY_IP_ADDRESS_BLOCKED', false, 'key'],
    [403, ['forbidden'], 'CONSUMER_SUSPENDED', false, 'key'],
    [403, ['forbidden'], 'UNKNOWN_REASON', false, 'chat'],
    [403, ['quotaExceeded'], 'RATE_LIMIT_EXCEEDED', false, 'quota'],
    [403, [], 'RATE_LIMIT_EXCEEDED', false, 'rate'],
    [403, ['liveChatEnded', 'forbidden'], null, true, 'ended'],
    [400, ['invalidPageToken'], null, true, 'token'],
    [400, ['pageTokenInvalid'], null, false, 'chat'],
    [400, [{ reason: 'invalid', location: 'pageToken' }], null, true, 'token'],
    [400, ['badRequest'], null, true, 'transient'],
    [400, [], null, true, 'transient'],
    [400, ['badRequest'], null, false, 'key'],
    [400, ['badRequest'], 'API_KEY_INVALID', true, 'key'],
  ]) {
    const body = {
      error: {
        errors: errors.map((entry) => (typeof entry === 'string' ? { reason: entry } : entry)),
        ...(info ? { details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: info }] } : {}),
      },
    };
    assert.equal(classify(status, body, 'liveChat/messages', paged), expected, JSON.stringify([status, errors, info, paged]));
  }
});
