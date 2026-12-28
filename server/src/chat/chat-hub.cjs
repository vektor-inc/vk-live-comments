// 動画ごとの YouTube チャットの取得と、ルームへの配信。取り決めは docs/spec.md の「ライブチャット」
const { send } = require('../send.cjs');
const { parseItems } = require('./chat-items.cjs');
const { createOutbox, historyFrames } = require('./chat-outbox.cjs');
const { createHistoryGate } = require('./history-gate.cjs');
const { createModeration } = require('./moderation.cjs');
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

// 省略できる日時の欄。ある場合は、日時として読める文字列だけを受け付ける
const optionalTime = (value) => value === undefined || (typeof value === 'string' && Number.isFinite(Date.parse(value)));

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
 * @param {number} options.historyBytesPerWindow     期間ごとに履歴を送る量の上限（全体）。
 * @param {number} options.historyRoomBytesPerWindow 同じく、ルームごとの上限。
 * @return {Object} enabled / sync / join / leave / finishClosing / stop。
 */
function createChatHub({ apiKey, clock, logger, fetchImpl, onEnded, historyBytesPerWindow, historyRoomBytesPerWindow }) {
  const enabled = Boolean(apiKey);
  const request = createYouTubeApi({ apiKey, fetchImpl });
  const entries = new Map();
  const outboxes = new Map();
  const gate = createHistoryGate({ clock, totalBytes: historyBytesPerWindow, roomBytes: historyRoomBytesPerWindow });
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

  function outbox(socket, room) {
    if (!outboxes.has(socket)) outboxes.set(socket, createOutbox(socket, clock));
    const box = outboxes.get(socket);
    box.room = room;
    return box;
  }

  // held は、参加した時点の直近の一覧に、順番を待つ間の追加分を足して、削除されたものを除いた内容
  function historyFor(entry, held) {
    const same = held.length === entry.buffer.length && held.every((message, i) => message === entry.buffer[i]);
    if (!same) return historyFrames(entry.videoId, held);
    // 同じ内容は、動画ごとに組み立てたものを使い回す
    entry.history ??= historyFrames(entry.videoId, entry.buffer);
    return entry.history;
  }

  // 視聴者へ直近の一覧を送る。ほかの配信が滞らないように、順番と量を限る
  function sendHistory(socket, room) {
    const box = outbox(socket, room);
    const entry = bindings.get(room);
    if (!entry?.buffer.length) return;
    box.hold(entry.buffer);
    gate.request(room, socket, {
      offer: () => box.offerHistory((held) => historyFor(entry, held)),
      send: () => box.sendHistory(),
    });
  }

  // 接続した時と動画が変わった時に送る、直近の一覧。配信者には、今の動画の削除と追放を先に伝える
  function sendSnapshot(socket, room) {
    const entry = bindings.get(room);
    if (!socket.isBroadcaster) {
      sendHistory(socket, room);
      return;
    }
    if (entry) {
      outbox(socket, room).push({ videoId: entry.videoId, ...entry.moderation.changes()[0], items: entry.buffer, recent: entry.buffer });
    }
  }

  function setStatus(entry, status, log = true) {
    if (entry.status === status) return;
    entry.status = status;
    if (log && Object.hasOwn(LOG, status)) logger.info(LOG[status]);
    for (const room of entry.rooms) {
      for (const socket of subscribers(room)) sendStatus(socket, room);
    }
  }

  // 予約と通信中の要求を止める。止めた要求の結果は使わない
  function halt(entry) {
    clock.clearTimeout(entry.timer);
    entry.timer = null;
    entry.abort?.abort();
    entry.abort = null;
    entry.outdated?.abort();
    entry.outdated = null;
  }

  // 全部の動画の取得を止める。重なった場合は、期限が長いほうを残す
  function block(status, ms) {
    const until = clock.now() + ms;
    if (until > blocked.until) blocked = { until, status };
    logger.info(LOG[blocked.status]);
    for (const entry of entries.values()) {
      if (entry.status === 'ended') continue;
      clock.clearTimeout(entry.timer);
      entry.timer = null;
      // 通信中の要求は中止せずに残し、停止の理由だけを受け取る。順番によらず、長いほうの期限にする
      entry.outdated ??= entry.abort;
      entry.abort = null;
      setStatus(entry, blocked.status, false);
      schedule(entry);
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
        // 通知が重なった記録は、上限で捨てる順の最後にする
        const known = entry.removed.delete(operation.id);
        entry.removed.add(operation.id);
        if (known) continue;
        added.delete(operation.id);
        ids.push(operation.id);
      } else if (operation.kind === 'ban') {
        const { by, before } = operation;
        const known = entry.banned.get(by);
        entry.banned.delete(by);
        entry.banned.set(by, Math.max(before, known ?? 0));
        if (known >= before) continue;
        for (const [id, message] of added) {
          if (message.by === by && message.at <= before) added.delete(id);
        }
        authors.push({ by, before });
      } else ended = true;
    }
    remember(entry.seen, SEEN_LIMIT);
    remember(entry.removed, REMOVED_LIMIT);
    remember(entry.banned, BANNED_LIMIT);

    // 取り直した直後は、直近の件数だけを配る。配らない分も、重複の判定には入っている
    const items = [...added.values()].slice(entry.recentOnly ? -BUFFER_ITEMS : 0);
    entry.recentOnly = false;
    entry.moderation.add({ videoId: entry.videoId, ids, authors });
    entry.buffer = [...entry.buffer, ...items]
      .filter((message) => !entry.removed.has(message.id) && !(message.at <= entry.banned.get(message.by)))
      .slice(-BUFFER_ITEMS);
    if (ids.length || authors.length || items.length) {
      entry.history = null;
      for (const room of entry.rooms) {
        for (const socket of subscribers(room)) outbox(socket, room).push({ videoId: entry.videoId, ids, authors, items, recent: entry.buffer });
      }
    }
    return ended;
  }

  // 取得の続きの位置を捨てる。取得できていた動画は、直近の一覧と重複の判定も捨て、受け手の一覧を入れ替える。
  // 削除と追放の記録は残す
  function losePosition(entry) {
    const lost = entry.obtained && entry.pageToken !== null;
    entry.pageToken = null;
    if (!lost) return;
    const { videoId } = entry;
    entry.buffer = [];
    entry.history = null;
    entry.seen.clear();
    entry.recentOnly = true;
    // 切断中の配信者にも、戻った時に全部を消す指示が届くように、記録に残す
    entry.moderation.add({ videoId, all: true });
    for (const room of entry.rooms) {
      for (const socket of subscribers(room)) {
        gate.cancel(room, socket);
        outbox(socket, room).push(socket.isBroadcaster ? { videoId, all: true } : { videoId, reset: true });
      }
    }
  }

  // 失敗の種類ごとに、次に試すまでの時間を決める
  function fail(entry, failure) {
    const now = clock.now();
    const lookAgain = (ms) => {
      losePosition(entry);
      entry.chatId = null;
      entry.videoNotBefore = now + ms;
    };
    if (failure === 'quota') {
      block('quota', QUOTA_RETRY_MS);
    } else if (failure === 'key') {
      block('config', KEY_RETRY_MS);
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
      if (failure === 'token') losePosition(entry);
      const base = failure === 'rate' ? MINUTE : MIN_CHAT_INTERVAL_MS;
      const until = now + Math.min(base * 2 ** entry.failures, MAX_BACKOFF_MS);
      entry.chatNotBefore = Math.max(entry.chatNotBefore, until);
      entry.videoNotBefore = Math.max(entry.videoNotBefore, until);
      entry.failures += 1;
      setStatus(entry, 'error');
    }
  }

  // 全体停止より後に届いた応答は、停止の理由だけを使う
  function stale(entry, failure) {
    if (failure === 'quota' || failure === 'key') fail(entry, failure);
  }

  // 動画から、ライブチャットの ID を得る
  async function findChat(entry, signal, current) {
    entry.videoNotBefore = clock.now() + VIDEO_INTERVAL_MS;
    const { data, failure } = await request('videos', { part: 'liveStreamingDetails', id: entry.videoId }, signal);
    if (!current()) {
      if (!signal.aborted) stale(entry, failure);
      return;
    }
    if (failure) {
      fail(entry, failure);
      return;
    }
    const details = Array.isArray(data.items) ? data.items[0]?.liveStreamingDetails : undefined;
    // 形が違う応答は、通信の失敗として再試行する
    if (!Array.isArray(data.items) || !optionalTime(details?.actualEndTime)) {
      fail(entry, 'transient');
      return;
    }
    const chatId = details?.activeLiveChatId;
    if (typeof chatId === 'string' && /^[\x21-\x7e]{1,256}$/.test(chatId)) {
      entry.chatId = chatId;
    } else if (details?.actualEndTime && entry.obtained) {
      end(entry);
    } else if (!details || details.actualEndTime || entry.obtained) {
      // 取得できていた動画でチャットの ID が無くなった場合は、配信の開始待ちには戻さない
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
    if (!current()) {
      if (!signal.aborted) stale(entry, failure);
      return;
    }
    stamp();
    if (failure) {
      fail(entry, failure);
      return;
    }
    // 形が違う応答は、取得できたことにしない
    if (!Array.isArray(data.items) || !optionalTime(data.offlineAt)) {
      fail(entry, 'transient');
      return;
    }
    entry.failures = 0;
    entry.obtained = true;
    const { nextPageToken, offlineAt } = data;
    // 使えない形の場合は、今の位置から取り直す。重なる分は、重複の判定で出ない
    if (typeof nextPageToken === 'string' && nextPageToken.length >= 1 && nextPageToken.length <= 2048) entry.pageToken = nextPageToken;
    const interval = Number(data.pollingIntervalMillis) || 0;
    entry.chatNotBefore = clock.now() + Math.min(Math.max(interval, MIN_CHAT_INTERVAL_MS), MAX_CHAT_INTERVAL_MS);
    const ended = apply(entry, parseItems(data.items, Date.now()));
    if (ended || offlineAt) end(entry);
    else setStatus(entry, 'active');
  }

  // 次に呼び出せる時刻。ルームの指定は予約の後でも変わるため、呼び出しの直前にも確かめる
  const notBefore = (entry) => (entry.chatId
    ? Math.max(entry.chatNotBefore, ...[...entry.rooms].map((room) => roomNotBefore.get(room) ?? 0))
    : entry.videoNotBefore);

  async function step(entry) {
    entry.timer = null;
    if (stopped || !active(entry)) return;
    if (blocked.until > clock.now() || notBefore(entry) > clock.now()) {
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
    if (entry.outdated === controller) entry.outdated = null;
    // 止めた後に戻ってきた古い処理は、次を予約しない
    if (entry.abort !== controller) return;
    entry.abort = null;
    schedule(entry);
  }

  // 取得する相手がいれば次を予約し、いなければ通信とタイマーを止める
  function schedule(entry) {
    if (stopped || entry.status === 'ended' || !active(entry)) {
      halt(entry);
      return;
    }
    if (entry.timer !== null || entry.abort) return;
    const now = clock.now();
    entry.timer = clock.setTimeout(() => step(entry), Math.max(0, notBefore(entry) - now, blocked.until - now));
  }

  function entryFor(videoId) {
    let entry = entries.get(videoId);
    if (!entry) {
      entry = {
        videoId, rooms: new Set(), status: 'waiting', chatId: null, pageToken: null, obtained: false, recentOnly: false,
        buffer: [], history: null, seen: new Set(), removed: new Set(), banned: new Map(), moderation: createModeration(),
        chatNotBefore: 0, videoNotBefore: 0, failures: 0, timer: null, abort: null, outdated: null, expiry: null,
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
  function rebind(room, videoId, closed, afterRemovals) {
    unbind(room);
    const entry = videoId ? entryFor(videoId) : null;
    if (entry) {
      // 利用枠などで止めている間は、切り替え先でも同じ理由を伝える
      if (blocked.until > clock.now() && entry.status !== 'ended') setStatus(entry, blocked.status);
      bindings.set(room, entry);
      entry.rooms.add(room);
    }
    // 破棄したルームの追加分は捨て、削除と追放は、終了を知らせる前に配信者と視聴者へ送る
    if (closed) {
      const { broadcaster } = room;
      const box = broadcaster?.wantsChat ? outboxes.get(broadcaster) : undefined;
      for (const socket of subscribers(room)) {
        if (box && socket === broadcaster) continue;
        outboxes.get(socket)?.close();
        leave(socket);
      }
      // 配信者の分は、送信待ちが空くのを待って送るため、送り終えるまで残す
      if (!box) afterRemovals?.();
      else {
        box.close(() => {
          leave(broadcaster);
          afterRemovals?.();
        });
      }
      return;
    }
    for (const socket of subscribers(room)) {
      gate.cancel(room, socket);
      outbox(socket, room).push({ videoId: videoId || '', reset: true });
      sendStatus(socket, room);
      sendSnapshot(socket, room);
    }
    onEnded(room, entry?.status === 'ended');
  }

  function leave(socket) {
    const box = outboxes.get(socket);
    if (!box) return;
    gate.cancel(box.room, socket);
    box.stop();
    outboxes.delete(socket);
  }

  return {
    enabled,
    leave,

    // 終えたルームの残りを送る途中の接続が次のルームに入る場合は、残りをまとめて終える
    finishClosing(socket) {
      outboxes.get(socket)?.finish();
    },

    /**
     * ルームの映像・参加者の変化に、取得の対象を合わせる。
     *
     * @param {Object} room       対象のルーム。
     * @param {boolean} [closed] ルームを破棄した場合は true。
     * @param {Function} [afterRemovals] 破棄した場合に、配信者へ削除と追放を送り終えてから呼ぶ。
     */
    sync(room, closed = false, afterRemovals = undefined) {
      if (!enabled) {
        afterRemovals?.();
        return;
      }
      const videoId = closed ? '' : room.videoId;
      // 破棄は、映像の指定が無いルームでも後始末する
      if (closed || (bindings.get(room)?.videoId ?? '') !== videoId) rebind(room, videoId, closed, afterRemovals);
      const entry = bindings.get(room);
      if (entry) schedule(entry);
    },

    // 参加した接続へ、今の状態と直近の一覧を送る
    join(socket, room) {
      sendStatus(socket, room);
      if (!enabled) return;
      if (!socket.isBroadcaster) outbox(socket, room).push({ videoId: bindings.get(room)?.videoId ?? '', reset: true });
      // 配信者には、今の動画の削除と追放を、戻るたびに送り直す
      sendSnapshot(socket, room);
    },

    stop() {
      stopped = true;
      for (const entry of entries.values()) {
        clock.clearTimeout(entry.expiry);
        schedule(entry);
      }
      for (const outbox of outboxes.values()) {
        outbox.finish();
        outbox.stop();
      }
      outboxes.clear();
      gate.stop();
      entries.clear();
      bindings.clear();
    },
  };
}

module.exports = { MIN_CHAT_INTERVAL_MS, createChatHub };
