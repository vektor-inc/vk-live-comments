const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { createFakeClock } = require('./helpers.cjs');
const { createChatHub } = require('../src/chat/chat-hub.cjs');
const { authorKey } = require('../src/chat/author-key.cjs');
const { CommentList } = require('../../src/comment-list.cjs');
const { CommentPlayback, commentKey } = require('../../src/comment-playback.cjs');
const { RelayClient } = require('../../src/relay-client.cjs');
const { YouTubeChat } = require('../../src/youtube.cjs');
const { createStream } = require('../../src/chat-stream.cjs');

// 中継サーバーの配信と Mac アプリをつなぎ、操作を乱数の順で実行する。
// 配信に出たコメントに、その時点で消すと分かっているものと、配信に出さないものが無いことと、
// 削除・追放されておらず、外す決まりにも当たらない固定表示が、勝手に外れないことを確かめる。
// 分けて届く削除と追放は、最後の1通を受け取った時点で分かったことになる。
// 失敗した順を再現するには、表示された値を SEED に指定する
const SEEDS = process.env.SEED ? [Number(process.env.SEED)] : Array.from({ length: 14 }, (_, i) => i + 1);
const OPERATIONS = 300;
// 一覧の上限まで押し出す操作の回数の上限（指定を忘れる上限の 2000 件は超えない）
const MAX_BULKS = 2;
// 1回の実行で、まとまった数の削除に使える件数（一覧が覚える削除の記録の上限 2000 件を超えない）
const MAX_FILLERS = 1500;

const VIDEOS = ['dQw4w9WgXcQ', 'abcdefghijk'];
const CHANNELS = ['UC-a', 'UC-b', 'UC-c', 'UC-d'];
const ROOM_ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const ENDPOINT = 'wss://relay.example.test/ws/broadcaster';
const at = (seconds) => new Date(Date.parse('2026-01-01T00:00:00Z') + seconds * 1000).toISOString();

// 同じ値からは、同じ順の乱数を返す
function createRandom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

async function run(seed, counts) {
  const random = createRandom(seed);
  const below = (limit) => Math.floor(random() * limit);
  const pick = (values) => values[below(values.length)];
  const serverClock = createFakeClock();
  const macClock = createFakeClock();

  // 消すと分かっているもの（Mac アプリが受け取った分）と、配信者の指定
  const removed = new Set();
  const banned = new Map();
  const off = new Set();
  const shown = new Set();
  const manual = new Set();
  const log = [];
  let failure = null;
  let selectedKey = null;
  let selecting = false;
  // 固定表示しているコメント。外してよい操作や通知の前に null にする
  let pinned = null;
  // 削除と追放の続きを待っているはずか
  let held = false;
  // 直前にストリームに出たコメントと、待つ間に手動で選んで表示中のコメント
  let streamed = new Set();
  let picked = null;
  const streamSettings = { enabled: true, count: 10000 };
  // 今のルームで割り当てたか受け取った動画と、最後に確定した映像
  const roomVideos = new Set();
  let assigned = null;
  // まとめて追加する間は、1件ごとの確認を省く（終えた後に確かめる）
  let bulk = false;

  const keyOf = (videoId, id) => commentKey({ videoId, id: `youtube:${id}` });
  const know = ({ videoId, ids = [], authors = [] }) => {
    for (const id of ids) removed.add(keyOf(videoId, id));
    for (const { by, before } of authors) {
      const key = commentKey({ videoId, id: by });
      banned.set(key, Math.max(before, banned.get(key) ?? 0));
    }
  };
  const unpin = (videos) => {
    if (pinned && videos.includes(pinned.videoId)) pinned = null;
  };
  const gone = (c) => removed.has(c.key)
    || Date.parse(c.timestamp) <= banned.get(commentKey({ videoId: c.videoId, id: c.authorKey }));

  let list;
  const playback = new CommentPlayback({
    onChange: () => check(), now: macClock.now, schedule: macClock.setTimeout, cancel: macClock.clearTimeout, delaySeconds: below(2),
  });
  list = new CommentList({ playback, now: macClock.now });
  const selectStream = createStream(playback);
  // 一覧に入れようとしたコメントの内容。届き直しに使う
  const seen = new Map();
  const add = (comment) => {
    const { id, videoId, authorKey: by, timestamp } = comment;
    seen.set(keyOf(videoId, id.slice('youtube:'.length)), { id, videoId, authorKey: by, timestamp });
    list.add(comment);
  };

  // 失敗は最初の1件を覚え、操作の後で知らせる
  function expect(condition, label, key) {
    if (!condition && !failure) failure = `${label}: ${JSON.stringify(key)}`;
  }

  function check() {
    if (!list || bulk) return;
    const { selected } = playback;
    const stream = selectStream(list.comments, streamSettings, macClock.now());
    if (selecting && playback.held && selected) picked = selected.key;
    if (!playback.held || picked !== selected?.key) picked = null;
    if (playback.held) {
      for (const c of stream) expect(streamed.has(c.key) || c.key === picked, '待つ間に外れていたコメントがストリームに出た', c.key);
    }
    streamed = new Set(stream.map((c) => c.key));
    for (const c of [...stream, ...(selected ? [selected] : [])]) {
      expect(!gone(c), '消すと分かっているコメントが配信に出た', c.key);
      expect(!off.has(c.key), '配信に出さないコメントが配信に出た', c.key);
    }
    if (selected && selected.key !== selectedKey) {
      expect(selecting || !shown.has(selected.key), '表示済みのコメントが自動で出た', selected.key);
      expect(selecting || !playback.held, '削除がそろう前に次のコメントが自動で出た', selected.key);
    }
    if (pinned && gone(pinned)) pinned = null;
    if (pinned) expect(selected?.key === pinned.key, '固定表示が外れた', pinned.key);
    selectedKey = selected?.key ?? null;
    if (selected) shown.add(selected.key);
    for (const c of list.comments) {
      // 追加の途中で、指定を読む前のコメントは飛ばす
      if (!c.displayStatus) continue;
      expect(!gone(c), '消すと分かっているコメントが一覧にある', c.key);
      expect(c.blocked === off.has(c.key), '配信に出さない指定が失われた', c.key);
      expect(!shown.has(c.key) || c.hasBeenDisplayed, '表示済みの指定が失われた', c.key);
      expect(!manual.has(c.key) || c.displayStatus !== 'pending', '手動で表示する指定が失われた', c.key);
      if (c.displayStatus === 'manual') manual.add(c.key);
    }
  }

  // ---- 中継サーバー ----
  const pages = new Map(VIDEOS.map((videoId) => [videoId, []]));
  // 次の取得で、続きの位置を失わせる動画と、その応答の理由
  const losses = new Map();
  const hub = createChatHub({
    apiKey: 'dummy-youtube-api-key-for-test-0001',
    clock: serverClock,
    logger: { info() {}, error() {} },
    onEnded() {},
    historyBytesPerWindow: 1e9,
    historyRoomBytesPerWindow: 1e9,
    async fetchImpl(url) {
      const videos = url.pathname.endsWith('/videos');
      const id = url.searchParams.get(videos ? 'id' : 'liveChatId');
      if (!videos && url.searchParams.has('pageToken') && losses.has(id)) {
        const reason = losses.get(id);
        losses.delete(id);
        counts.lost += 1;
        return new Response(JSON.stringify({ error: { errors: [{ reason }] } }), { status: 400 + (reason === 'liveChatDisabled' ? 3 : 0) });
      }
      const body = videos
        ? { items: [{ liveStreamingDetails: { activeLiveChatId: id } }] }
        : { nextPageToken: 'token', pollingIntervalMillis: 0, items: pages.get(id).shift() ?? [] };
      return new Response(JSON.stringify(body));
    },
  });
  const room = { videoId: '', viewers: new Set(), broadcaster: null };
  let roomCreated = false;
  async function serve(ms = 10000) {
    serverClock.advance(ms);
    for (let i = 0; i < 12; i += 1) await tick();
  }

  // ---- 接続 ----
  let socket = null;
  class FakeSocket extends EventTarget {
    constructor() {
      super();
      this.readyState = 1;
      this.queue = [{ type: 'authenticated', chat: true }];
      // 中継サーバー側の接続
      const peer = {
        isBroadcaster: true, wantsChat: false, readyState: 1, bufferedAmount: 0,
        send: (data) => {
          assert.ok(Buffer.byteLength(data) <= 4096, '1通が Mac アプリの受信上限を超えた');
          this.queue.push(JSON.parse(data));
        },
        terminate() { this.readyState = 3; },
      };
      this.peer = peer;
      socket = this;
      // 前の接続の続きは待たない
      held = false;
    }

    send(data) {
      const message = JSON.parse(data);
      const { peer } = this;
      const sendRoom = () => peer.send(JSON.stringify({ type: 'room', roomId: ROOM_ID, viewerUrl: `https://relay.example.test/r/${ROOM_ID}`, videoId: room.videoId }));
      if (message.type === 'subscribeChat') peer.wantsChat = true;
      else if (message.type === 'createRoom' || (message.type === 'joinRoom' && message.roomId === ROOM_ID)) {
        roomCreated = true;
        room.broadcaster = peer;
        sendRoom();
        hub.join(peer, room);
        hub.sync(room);
      } else if (message.type === 'joinRoom') {
        peer.send(JSON.stringify({ type: 'error', code: roomCreated ? 'already_in_room' : 'room_not_found' }));
      } else if (message.type === 'setVideo') {
        room.videoId = message.videoId;
        peer.send(JSON.stringify({ type: 'video', videoId: room.videoId }));
        hub.sync(room);
      }
    }

    // 中継サーバーが、この接続を手放す
    release() {
      if (this.readyState !== 1) return;
      this.readyState = 3;
      this.peer.readyState = 3;
      if (room.broadcaster === this.peer) room.broadcaster = null;
      hub.leave(this.peer);
      hub.sync(room);
    }

    close() { this.release(); }

    terminate() { this.release(); }
  }

  const client = new RelayClient({
    WebSocketImpl: FakeSocket, clock: macClock, random,
    onChat: (comments) => comments.forEach(add),
    onChatRemove: (change) => list.apply(change), onChatHold: (held) => playback.hold(held),
  });
  const connect = () => client.connect({ endpoint: ENDPOINT, key: 'dummy-broadcaster-key' });

  // 届いた通知で分かることと、固定表示を外してよい理由を、アプリに渡す前に覚える
  function learnFrom(message) {
    if (!client.status.inRoom && message.type !== 'room') return;
    if (message.type === 'video' || message.type === 'room') {
      if (message.type === 'video' && !client.videoRequests.length) return;
      if (assigned !== null && assigned !== message.videoId) {
        unpin([...roomVideos, message.videoId]);
        roomVideos.clear();
        // 映像が変わると、前の映像の残りの通知は届かず、前の映像のコメントは全部外れる
        held = false;
      }
      assigned = message.videoId;
    } else if (message.type === 'chat' || message.type === 'roomClosed') {
      held = false;
    } else if (message.type === 'chatRemove') {
      know(message);
      if (message.all) unpin([message.videoId]);
      held = Boolean(message.more);
      if (held) counts.split += 1;
    }
    for (const videoId of [message.videoId]) if (videoId) roomVideos.add(videoId);
  }

  function deliver(count = Infinity) {
    for (let i = 0; i < count && socket?.queue.length && socket.readyState === 1; i += 1) {
      const message = socket.queue.shift();
      learnFrom(message);
      const previous = client.status.videoId;
      socket.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }));
      // 映像が変わった時は、直近の一覧が届き直すまで、前の映像と切り替え先のコメントは無い
      if (message.type === 'video' && previous !== null && previous !== message.videoId && client.status.videoId === message.videoId) {
        const left = [...list.comments, ...(playback.selected ? [playback.selected] : [])]
          .filter((c) => c.videoId === previous || c.videoId === message.videoId);
        expect(!left.length, '映像を変えた直後にコメントが残っている', left[0]?.key);
      }
      expect(held === playback.held, '削除がそろうのを待つ状態が合わない', message.type);
    }
  }

  // ---- 直接取得 ----
  const direct = new YouTubeChat({
    onStatus() {}, onComment: add, onRemove: (change) => list.apply(change), schedule: () => 0, cancel() {},
  });

  // ---- 投稿 ----
  let sequence = 0;
  const posted = new Map(VIDEOS.map((videoId) => [videoId, []]));
  const text = ({ id, channel, seconds }) => ({
    id,
    snippet: { type: 'textMessageEvent', hasDisplayContent: true, displayMessage: `本文 ${id}`, publishedAt: at(seconds), authorChannelId: channel },
    authorDetails: { displayName: '視聴者', profileImageUrl: '' },
  });
  const deleted = (target) => ({ id: `event-${target}`, snippet: { type: 'messageDeletedEvent', publishedAt: at(sequence), messageDeletedDetails: { deletedMessageId: target } } });

  // 1回の応答の内容。届き直し、個別の削除、追放、まとまった数の削除を混ぜる
  let fillers = 0;
  function page(videoId) {
    const known = posted.get(videoId);
    const items = [];
    for (let i = below(4); i >= 0; i -= 1) {
      sequence += 1;
      known.push({ id: `m${sequence}`, channel: pick(CHANNELS), seconds: sequence });
      items.push(text(known.at(-1)));
    }
    if (random() < 0.3) items.push(text(pick(known)));
    if (random() < 0.3) items.push(deleted(pick(known).id));
    if (random() < 0.15) {
      const channel = pick(CHANNELS);
      items.push({ id: `ban-${sequence}`, snippet: { type: 'userBannedEvent', publishedAt: at(sequence), userBannedDetails: { bannedUserDetails: { channelId: channel } } } });
    }
    // 1通に収まらない数の削除。新しい投稿の削除を、後ろの通知に入る位置に置く
    const count = random() < 0.3 ? 420 : 150;
    if (random() < 0.12 && fillers + count <= MAX_FILLERS) {
      fillers += count;
      items.push(...Array.from({ length: count }, (_, i) => deleted(`none-${sequence}-${i}-${'x'.repeat(20)}`)),
        ...known.slice(-12).filter(() => random() < 0.4).map(({ id }) => deleted(id)));
    }
    // 削除と追放が本文より後に並ぶ応答と、先に並ぶ応答がある
    return random() < 0.5 ? items.reverse() : items;
  }

  const relayActive = () => client.status.phase === 'connected' && client.status.chatSupported;
  let bulks = 0;

  // 一覧のコメントから1件選ぶ
  const target = () => (list.comments.length ? pick(list.comments) : null);

  function cut() {
    const lost = socket;
    if (!lost || lost.readyState !== 1) return;
    // 戻った時に全部を受け直す
    if (held) counts.cut += 1;
    held = false;
    lost.release();
    lost.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }));
  }

  function deliverUntilHeld() {
    while (socket?.queue.length && socket.readyState === 1 && !held) deliver(1);
  }

  // 待つ間にも配信者が行える、表示の設定の変更
  const settingChanges = [
    () => playback.setDelaySeconds(pick([0, 1, 30, 300])),
    () => { streamSettings.enabled = !streamSettings.enabled; },
    () => { streamSettings.count = pick([1, 3, 10000]); },
    () => { pinned = null; playback.setEnabled(!playback.enabled); },
    () => {
      const c = list.comments.find((comment) => comment.blocked);
      if (!c) return;
      off.delete(c.key);
      manual.delete(c.key);
      playback.setBlocked(c.key, false);
    },
  ];

  const operations = [
    [6, '表示の設定の変更', () => pick(settingChanges)()],
    [6, '受けかけでの設定の変更', () => {
      deliverUntilHeld();
      if (!held) return;
      counts.heldSettings += 1;
      for (let i = below(4) + 1; i > 0; i -= 1) {
        pick(settingChanges)();
        check();
        macClock.advance(pick([500, 2000, 35000]));
        check();
      }
    }],
    [3, '受けかけでの全部を消す通知', () => {
      deliverUntilHeld();
      if (!held || socket.readyState !== 1) return;
      counts.heldAll += 1;
      socket.queue.unshift({ type: 'chatRemove', videoId: client.status.videoId || room.videoId, ids: [], authors: [], all: true });
      deliver(1);
    }],
    [20, '中継の取得', async () => {
      const videoId = room.videoId || pick(VIDEOS);
      pages.get(videoId).push(page(videoId));
      await serve();
    }],
    [20, '受信', () => deliver(1 + below(3))],
    [1, '取得の続きの位置を失う', async () => {
      if (!room.videoId) return;
      const reason = pick(['pageTokenInvalid', 'liveChatDisabled']);
      losses.set(room.videoId, reason);
      await serve();
      // チャットを引き直す場合は、待った後に取り直す
      if (reason === 'liveChatDisabled') await serve(5 * 60000);
    }],
    [8, '直接取得', async () => {
      if (relayActive()) return;
      const videoId = pick(VIDEOS);
      const items = page(videoId);
      // この応答で分かる削除と追放
      for (const { snippet } of items) {
        if (snippet.type === 'messageDeletedEvent') know({ videoId, ids: [snippet.messageDeletedDetails.deletedMessageId] });
        if (snippet.type === 'userBannedEvent') {
          know({ videoId, authors: [{ by: authorKey(snippet.userBannedDetails.bannedUserDetails.channelId), before: Date.parse(snippet.publishedAt) }] });
        }
      }
      direct.videoId = videoId;
      direct.request = async () => ({ items });
      await direct.poll(direct.generation);
    }],
    [8, '配信に出さない', () => {
      const c = target();
      if (!c || c.blocked) return;
      off.add(c.key);
      if (pinned?.key === c.key) pinned = null;
      playback.setBlocked(c.key, true);
    }],
    [4, '配信に出す', () => {
      const c = list.comments.find((comment) => comment.blocked);
      if (!c) return;
      off.delete(c.key);
      manual.delete(c.key);
      playback.setBlocked(c.key, false);
    }],
    [8, '固定表示', () => {
      const c = target();
      if (!c) return;
      pinned = null;
      selecting = true;
      playback.select(c.key);
      selecting = false;
      if (playback.selected?.key === c.key && playback.settings.manualHold) {
        pinned = playback.selected;
        counts.pinned += 1;
      }
    }],
    [2, '画面から消す', () => {
      pinned = null;
      // アプリはチャットストリームも止める
      streamSettings.enabled = false;
      playback.hide();
    }],
    // 自動表示を再開すると、固定表示は時間で消える表示に戻る
    [3, '自動表示の切り替え', () => {
      pinned = null;
      playback.setEnabled(!playback.enabled);
    }],
    [8, '時間の経過', () => macClock.advance(pick([500, 2000, 11000, 35000]))],
    [2, '一覧の上限まで追加', () => {
      if (bulks >= MAX_BULKS) return;
      bulks += 1;
      const videoId = pick(VIDEOS);
      bulk = true;
      for (let i = 0; i < 500; i += 1) {
        sequence += 1;
        list.add({ id: `youtube:bulk${sequence}`, videoId, authorKey: 'bulk', timestamp: at(sequence) });
      }
      bulk = false;
    }],
    [8, '届き直し', () => {
      const keys = [...(playback.selected ? [playback.selected.key] : []), ...playback.recent.map((c) => c.key), ...off];
      const comment = seen.get(random() < 0.7 && keys.length ? pick(keys) : pick([...seen.keys()]));
      if (comment) list.add({ ...comment });
    }],
    [2, '映像のコメントを外す', () => {
      const videoId = pick(VIDEOS);
      unpin([videoId]);
      list.apply({ videoId, all: true });
    }],
    [6, '映像の変更', () => { client.setVideo(pick([...VIDEOS, ''])); }],
    [2, '通信の切断', () => cut()],
    // 分けて届く削除の途中まで受け取ってから切る
    [3, '受けかけでの切断', () => {
      deliverUntilHeld();
      if (held) cut();
    }],
    [1, '利用者の切断', () => {
      if (!['idle', 'error'].includes(client.status.phase)) unpin([...roomVideos]);
      held = false;
      client.disconnect();
    }],
    [4, '接続', () => { if (['idle', 'error'].includes(client.status.phase)) connect(); }],
  ];
  const total = operations.reduce((sum, [weight]) => sum + weight, 0);

  connect();
  deliver();
  client.setVideo(VIDEOS[0]);
  for (let step = 0; step < OPERATIONS; step += 1) {
    let choice = random() * total;
    const [, label, operate] = operations.find(([weight]) => (choice -= weight) < 0);
    log.push(label);
    await operate();
    if (random() < 0.3) deliver();
    check();
    if (failure) assert.fail(`SEED=${seed} ${step + 1}回目の操作の後、${failure}\n直近の操作: ${log.slice(-15).join(' → ')}`);
  }
  client.disconnect();
  playback.dispose();
  hub.stop();
  return log;
}

test('操作をどの順で行っても、消すコメントと配信に出さないコメントは配信に出ず、指定と固定表示を失わない', async () => {
  const counts = { split: 0, cut: 0, pinned: 0, heldSettings: 0, heldAll: 0, lost: 0 };
  for (const seed of SEEDS) {
    try {
      await run(seed, counts);
    } catch (error) {
      // 例外で止まった場合も、再現に使う値を表示する
      if (!error.message.includes('SEED=')) error.message = `SEED=${seed} ${error.message}`;
      throw error;
    }
  }
  // 分けて届く削除、受けかけでの切断、固定表示を、実際に通っていること
  if (!process.env.SEED) assert.ok(Object.values(counts).every(Boolean), JSON.stringify(counts));
});
