// 動画ごとの YouTube チャットの取得と、ルームへの配信。取り決めは docs/spec.md の「ライブチャット」
const { send } = require('../send.cjs');
const { parseItems } = require('./chat-items.cjs');
const { createOutbox } = require('./chat-outbox.cjs');
const { createYouTubeApi } = require('./youtube-api.cjs');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
// チャットの取得間隔の下限と、YouTube の指定に従う上限
const MIN_CHAT_INTERVAL_MS = 10 * SECOND;
const MAX_CHAT_INTERVAL_MS = 5 * MINUTE;
// 配信の開始を待つ間の、動画の確認の間隔
const VIDEO_INTERVAL_MS = MINUTE;
const UNAVAILABLE_RETRY_MS = 5 * MINUTE;
const QUOTA_RETRY_MS = 15 * MINUTE;
const KEY_RETRY_MS = 60 * MINUTE;
const MAX_BACKOFF_MS = 5 * MINUTE;
// どのルームも指定していない動画の状態を残す時間（間隔の下限より長くすること）
const UNUSED_TTL_MS = 10 * MINUTE;
const BUFFER_ITEMS = 50;
const SEEN_LIMIT = 5000;
const REMOVED_LIMIT = 2000;
const BANNED_LIMIT = 200;

const LOG = {
  quota: 'YouTube API の利用枠を超えたため、チャットの取得を一時的に止めます',
  config: 'YouTube API のキーか設定に問題があるため、チャットの取得を一時的に止めます。YOUTUBE_API_KEY と API の有効化を確認してください',
  unavailable: 'ライブチャットを取得できない動画です',
  error: 'YouTube からのチャットの取得に失敗しました。間隔を延ばして再試行します',
  ended: 'ライブ配信の終了を検知しました',
};

// 古いものから捨てる
function remember(collection, limit) {
  while (collection.size > limit) collection.delete(collection.keys().next().value);
}

/**
 * @param {Object} options
 * @param {string} options.apiKey        API キー。空なら何も取得しない。
 * @param {Object} options.clock         now / setTimeout / clearTimeout を持つ時計。
 * @param {Object} options.logger        記録先。固定の文だけを渡す。
 * @param {Function} [options.fetchImpl] fetch。
 * @param {Function} options.onEnded     ルームの配信が終了したかを受け取る（room, ended）。
 * @return {Object} enabled / sync / join / leave / stop。
 */
function createChatHub({ apiKey, clock, logger, fetchImpl, onEnded }) {
  const enabled = Boolean(apiKey);
  const request = createYouTubeApi({ apiKey, fetchImpl });
  const entries = new Map();
  const outboxes = new Map();
  // ルームが指定している動画と、直近の取得による待ち時間
  const bindings = new Map();
  const roomNotBefore = new WeakMap();
  // キーと利用枠の問題は、全部の動画で共通
  let blocked = { until: 0, status: '' };
  let stopped = false;

  const subscribers = (room) => [
    ...room.viewers,
    ...(room.broadcaster?.wantsChat ? [room.broadcaster] : []),
  ];
  const active = (entry) => [...entry.rooms].some((room) => room.broadcaster !== null || room.viewers.size > 0);

  function sendStatus(socket, room) {
    let status = enabled ? bindings.get(room)?.status ?? 'none' : 'disabled';
    // 設定の誤りの詳しさは、視聴者には出さない
    if (status === 'config' && !socket.isBroadcaster) status = 'unavailable';
    send(socket, { type: 'chatStatus', status });
  }

  function outbox(socket) {
    if (!outboxes.has(socket)) outboxes.set(socket, createOutbox(socket, clock));
    return outboxes.get(socket);
  }

  // 接続した時と動画が変わった時に送る、直近の一覧。配信者には、切れている間の削除も伝える
  function sendSnapshot(socket, room) {
    const entry = bindings.get(room);
    if (!socket.isBroadcaster) {
      outbox(socket).push({ reset: true, items: entry?.buffer });
    } else if (entry) {
      outbox(socket).push({
        ids: [...entry.removed],
        authors: [...entry.banned].map(([by, before]) => ({ by, before })),
        items: entry.buffer,
      });
    }
  }

  function setStatus(entry, status) {
    if (entry.status === status) return;
    entry.status = status;
    if (Object.hasOwn(LOG, status)) logger.info(LOG[status]);
    for (const room of entry.rooms) {
      for (const socket of subscribers(room)) sendStatus(socket, room);
    }
  }

  function end(entry) {
    setStatus(entry, 'ended');
    for (const room of entry.rooms) onEnded(room, true);
  }

  // 応答の内容を、直近の一覧と削除の記録に反映して配る。終了が含まれていれば true
  function apply(entry, operations) {
    const added = new Map();
    const ids = [];
    const authors = [];
    let ended = false;
    for (const operation of operations) {
      if (operation.kind === 'message') {
        const { message } = operation;
        if (entry.seen.has(message.id) || entry.removed.has(message.id)) continue;
        if (message.at <= entry.banned.get(message.by)) continue;
        entry.seen.add(message.id);
        added.set(message.id, message);
      } else if (operation.kind === 'delete') {
        if (entry.removed.has(operation.id)) continue;
        entry.removed.add(operation.id);
        added.delete(operation.id);
        ids.push(operation.id);
      } else if (operation.kind === 'ban') {
        const { by, before } = operation;
        if (entry.banned.get(by) >= before) continue;
        entry.banned.delete(by);
        entry.banned.set(by, before);
        for (const [id, message] of added) {
          if (message.by === by && message.at <= before) added.delete(id);
        }
        authors.push({ by, before });
      } else ended = true;
    }
    remember(entry.seen, SEEN_LIMIT);
    remember(entry.removed, REMOVED_LIMIT);
    remember(entry.banned, BANNED_LIMIT);

    const items = [...added.values()];
    entry.buffer = [...entry.buffer, ...items]
      .filter((message) => !entry.removed.has(message.id) && !(message.at <= entry.banned.get(message.by)))
      .slice(-BUFFER_ITEMS);
    if (ids.length || authors.length || items.length) {
      for (const room of entry.rooms) {
        for (const socket of subscribers(room)) outbox(socket).push({ ids, authors, items });
      }
    }
    return ended;
  }

  // 失敗の種類ごとに、次に試すまでの時間を決める
  function fail(entry, failure) {
    const now = clock.now();
    const lookAgain = (ms) => {
      entry.chatId = null;
      entry.pageToken = null;
      entry.videoNotBefore = now + ms;
    };
    if (failure === 'quota' || failure === 'key') {
      const status = failure === 'quota' ? 'quota' : 'config';
      blocked = { until: now + (failure === 'quota' ? QUOTA_RETRY_MS : KEY_RETRY_MS), status };
      setStatus(entry, status);
    } else if (failure === 'ended' && entry.obtained) {
      end(entry);
    } else if (failure === 'ended') {
      // 一度も取得できていない場合は、終了とは扱わない
      lookAgain(VIDEO_INTERVAL_MS);
      setStatus(entry, 'waiting');
    } else if (failure === 'chat') {
      lookAgain(UNAVAILABLE_RETRY_MS);
      setStatus(entry, 'unavailable');
    } else {
      if (failure === 'token') entry.pageToken = null;
      const base = failure === 'rate' ? MINUTE : MIN_CHAT_INTERVAL_MS;
      const until = now + Math.min(base * 2 ** entry.failures, MAX_BACKOFF_MS);
      entry.chatNotBefore = Math.max(entry.chatNotBefore, until);
      entry.videoNotBefore = Math.max(entry.videoNotBefore, until);
      entry.failures += 1;
      setStatus(entry, 'error');
    }
  }

  // 動画から、ライブチャットの ID を得る
  async function findChat(entry, signal, current) {
    entry.videoNotBefore = clock.now() + VIDEO_INTERVAL_MS;
    const { data, failure } = await request('videos', { part: 'liveStreamingDetails', id: entry.videoId }, signal);
    if (!current()) return;
    if (failure) {
      fail(entry, failure);
      return;
    }
    const details = Array.isArray(data.items) ? data.items[0]?.liveStreamingDetails : undefined;
    const chatId = details?.activeLiveChatId;
    if (typeof chatId === 'string' && /^[\x21-\x7e]{1,256}$/.test(chatId)) {
      entry.chatId = chatId;
    } else if (!details || details.actualEndTime) {
      entry.videoNotBefore = clock.now() + UNAVAILABLE_RETRY_MS;
      setStatus(entry, 'unavailable');
    } else setStatus(entry, 'waiting');
  }

  async function readChat(entry, signal, current) {
    // 取得の下限は、動画にもルームにも数える。出入りや動画の付け替えで縮まないようにする
    const stamp = () => {
      const until = clock.now() + MIN_CHAT_INTERVAL_MS;
      entry.chatNotBefore = Math.max(entry.chatNotBefore, until);
      for (const room of entry.rooms) roomNotBefore.set(room, until);
    };
    stamp();
    const params = { liveChatId: entry.chatId, part: 'snippet,authorDetails', maxResults: '200' };
    if (entry.pageToken) params.pageToken = entry.pageToken;
    const { data, failure } = await request('liveChat/messages', params, signal);
    if (!current()) return;
    stamp();
    if (failure) {
      fail(entry, failure);
      return;
    }
    entry.failures = 0;
    entry.obtained = true;
    const { nextPageToken, offlineAt } = data;
    if (typeof nextPageToken === 'string' && nextPageToken.length <= 2048) entry.pageToken = nextPageToken;
    const interval = Number(data.pollingIntervalMillis) || 0;
    entry.chatNotBefore = clock.now() + Math.min(Math.max(interval, MIN_CHAT_INTERVAL_MS), MAX_CHAT_INTERVAL_MS);
    const ended = apply(entry, parseItems(data.items, Date.now()));
    if (ended || offlineAt) end(entry);
    else setStatus(entry, 'active');
  }

  async function step(entry) {
    entry.timer = null;
    if (stopped || !active(entry)) return;
    if (blocked.until > clock.now()) {
      setStatus(entry, blocked.status);
      schedule(entry);
      return;
    }
    const controller = new AbortController();
    entry.abort = controller;
    const current = () => entry.abort === controller && !controller.signal.aborted;
    try {
      await (entry.chatId ? readChat : findChat)(entry, controller.signal, current);
    } catch (error) {
      logger.error(`チャットの処理中にエラーが発生しました: ${error?.name || 'Error'}`);
      entry.videoNotBefore = entry.chatNotBefore = clock.now() + MAX_BACKOFF_MS;
    }
    // 止めた後に戻ってきた古い処理は、次を予約しない
    if (entry.abort !== controller) return;
    entry.abort = null;
    schedule(entry);
  }

  // 取得する相手がいれば次を予約し、いなければ通信とタイマーを止める
  function schedule(entry) {
    if (stopped || entry.status === 'ended' || !active(entry)) {
      clock.clearTimeout(entry.timer);
      entry.timer = null;
      entry.abort?.abort();
      entry.abort = null;
      return;
    }
    if (entry.timer !== null || entry.abort) return;
    const notBefore = entry.chatId
      ? Math.max(entry.chatNotBefore, ...[...entry.rooms].map((room) => roomNotBefore.get(room) ?? 0))
      : entry.videoNotBefore;
    entry.timer = clock.setTimeout(() => step(entry), Math.max(0, notBefore - clock.now(), blocked.until - clock.now()));
  }

  function entryFor(videoId) {
    let entry = entries.get(videoId);
    if (!entry) {
      entry = {
        videoId, rooms: new Set(), status: 'waiting', chatId: null, pageToken: null, obtained: false,
        buffer: [], seen: new Set(), removed: new Set(), banned: new Map(),
        chatNotBefore: 0, videoNotBefore: 0, failures: 0, timer: null, abort: null, expiry: null,
      };
      entries.set(videoId, entry);
    }
    clock.clearTimeout(entry.expiry);
    return entry;
  }

  function unbind(room) {
    const entry = bindings.get(room);
    if (!entry) return;
    bindings.delete(room);
    entry.rooms.delete(room);
    schedule(entry);
    if (entry.rooms.size === 0) {
      entry.expiry = clock.setTimeout(() => entries.delete(entry.videoId), UNUSED_TTL_MS);
    }
  }

  // ルームの指定が変わった場合に、取得の対象を付け替えて、参加者の一覧を入れ替える
  function rebind(room, videoId, closed) {
    unbind(room);
    const entry = videoId ? entryFor(videoId) : null;
    if (entry) {
      // 利用枠などで止めている間は、切り替え先でも同じ理由を伝える
      if (blocked.until > clock.now() && entry.status !== 'ended') setStatus(entry, blocked.status);
      bindings.set(room, entry);
      entry.rooms.add(room);
    }
    // 破棄したルームの未送信分は、後から届かないようにする
    if (closed) {
      for (const socket of subscribers(room)) leave(socket);
      return;
    }
    for (const socket of subscribers(room)) {
      outbox(socket).push({ reset: true });
      sendStatus(socket, room);
      sendSnapshot(socket, room);
    }
    onEnded(room, entry?.status === 'ended');
  }

  function leave(socket) {
    outboxes.get(socket)?.stop();
    outboxes.delete(socket);
  }

  return {
    enabled,
    leave,

    /**
     * ルームの映像・参加者の変化に、取得の対象を合わせる。
     *
     * @param {Object} room       対象のルーム。
     * @param {boolean} [closed] ルームを破棄した場合は true。
     */
    sync(room, closed = false) {
      if (!enabled) return;
      const videoId = closed ? '' : room.videoId;
      if ((bindings.get(room)?.videoId ?? '') !== videoId) rebind(room, videoId, closed);
      const entry = bindings.get(room);
      if (entry) schedule(entry);
    },

    // 参加した接続へ、今の状態と直近の一覧を送る
    join(socket, room) {
      sendStatus(socket, room);
      if (enabled) sendSnapshot(socket, room);
    },

    stop() {
      stopped = true;
      for (const entry of entries.values()) {
        clock.clearTimeout(entry.expiry);
        schedule(entry);
      }
      for (const outbox of outboxes.values()) outbox.stop();
      outboxes.clear();
      entries.clear();
      bindings.clear();
    },
  };
}

module.exports = { MIN_CHAT_INTERVAL_MS, createChatHub };
