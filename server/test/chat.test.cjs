// YouTube のチャットの取得と配信。YouTube への通信は偽物に差し替える
const assert = require('node:assert/strict');
const test = require('node:test');
const { KEY, startServer } = require('./helpers.cjs');
const { loadConfig } = require('../src/config.cjs');
const { MAX_FRAME_BYTES } = require('../src/chat/chat-outbox.cjs');
const { parseItems } = require('../src/chat/chat-items.cjs');
const { authorKey } = require('../src/chat/author-key.cjs');
const { classify } = require('../src/chat/youtube-api.cjs');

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
    video: { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat-id' } }] },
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
      const next = resource === 'videos' ? youtube.video : youtube.pages.shift() ?? { items: [] };
      if (next instanceof Error) throw next;
      if (next.status) return new Response(JSON.stringify(next.body), { status: next.status });
      return new Response(JSON.stringify(resource === 'videos' ? next : { nextPageToken: 'token', pollingIntervalMillis: youtube.interval, ...next }));
    },
  };
  return youtube;
}

async function setup(t, { apiKey = API_KEY, video = VIDEO, subscribe = true } = {}) {
  const youtube = createYouTube();
  const context = await startServer(t, { youtubeApiKey: apiKey }, {}, youtube.fetch);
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
