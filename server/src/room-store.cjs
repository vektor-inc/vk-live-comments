const crypto = require('node:crypto');
const { REACTIONS } = require('./protocol.cjs');
const { send } = require('./send.cjs');

const BROADCASTER_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;
const FLUSH_INTERVAL_MS = 250;
// 1回にまとめる絵文字の種類の上限。配信画面に同時に表示できるのは24個までで、超える種類は表示しきれない
const MAX_PENDING_EMOJI_KINDS = 24;

const CLOSE_ROOM_CLOSED = 4000;
const CLOSE_GOING_AWAY = 1001;

/**
 * ルームの状態と寿命をメモリで管理する。
 *
 * @param {Object} options
 * @param {Object} options.clock  now（単調増加）/ wallNow / setTimeout / clearTimeout を持つ時計。
 * @param {Object} options.logger 記録先。ルーム ID は渡さない。
 * @return {Object} ルームの操作。
 */
function createRoomStore({ clock, logger, onDestroy }) {
  const rooms = new Map();

  // まとめ中の状態を空にする
  function resetPending(room) {
    clock.clearTimeout(room.flushTimer);
    room.flushTimer = null;
    room.pending = {};
    room.reservations = [];
  }

  // 未送信のリアクションを捨てて、連打制限の数からも外す
  function discardPending(room) {
    for (const hit of room.reservations) {
      hit.count = 0;
    }
    resetPending(room);
  }

  // まとめた回数を配信者へ送る。送れた分は連打制限に数えたままにする
  function flush(room) {
    if (expire(room)) {
      return;
    }
    if (room.broadcaster && send(room.broadcaster, { type: 'reactions', counts: room.pending })) {
      resetPending(room);
    } else {
      discardPending(room);
    }
  }

  // 期限を過ぎていれば破棄する。タイマーが遅れても期限切れを受け付けない
  function expire(room) {
    const idle = room.idleDeadline ?? Infinity;
    if (clock.now() < Math.min(room.lifetimeDeadline, idle)) {
      return false;
    }
    destroy(room, idle < room.lifetimeDeadline ? 'broadcaster_timeout' : 'max_lifetime');
    return true;
  }

  function sendToViewers(room, message) {
    for (const viewer of room.viewers) {
      send(viewer, message);
    }
  }

  // 視聴者の受け付け状態が前から変わった場合だけ知らせる
  function announceAccepting(room, before) {
    const enabled = isAccepting(room);
    if (enabled !== before) {
      sendToViewers(room, { type: 'reactionsEnabled', enabled });
    }
  }

  /**
   * ルームを破棄して、視聴者と配信者へ知らせる。
   *
   * @param {Object} room   対象のルーム。
   * @param {string} reason ended / broadcaster_timeout / max_lifetime / server_shutdown。
   */
  function destroy(room, reason) {
    if (rooms.get(room.id) !== room) {
      return;
    }
    // 参照とタイマーを消す
    rooms.delete(room.id);
    discardPending(room);
    clock.clearTimeout(room.idleTimer);
    clock.clearTimeout(room.lifetimeTimer);
    // 配信者には、未送信の削除と追放を送り終えてから知らせる
    const { broadcaster } = room;
    onDestroy(room, () => {
      if (broadcaster) send(broadcaster, { type: 'roomClosed', reason });
    });

    // 視聴者は知らせて切断する
    const code = reason === 'server_shutdown' ? CLOSE_GOING_AWAY : CLOSE_ROOM_CLOSED;
    for (const viewer of room.viewers) {
      viewer.room = null;
      send(viewer, { type: 'roomClosed', reason });
      viewer.close(code, reason);
    }
    room.viewers.clear();

    // 配信者の接続は残し、次のルームを作れるようにする
    if (room.broadcaster) {
      room.broadcaster.room = null;
      room.broadcaster = null;
    }
    logger.info(`ルームを破棄しました: ${reason}`);
  }

  function isAccepting(room) {
    return room.reactionsEnabled && room.broadcaster !== null && !room.chatEnded;
  }

  return {
    destroy,

    create() {
      const room = {
        id: crypto.randomBytes(16).toString('base64url'),
        viewers: new Set(),
        broadcaster: null,
        reactionsEnabled: true,
        videoId: '',
        chatEnded: false,
        pending: {},
        reservations: [],
        flushTimer: null,
        idleTimer: null,
        idleDeadline: null,
        lifetimeTimer: null,
        lifetimeDeadline: clock.now() + MAX_LIFETIME_MS,
        expiresAt: clock.wallNow() + MAX_LIFETIME_MS,
      };
      room.lifetimeTimer = clock.setTimeout(() => destroy(room, 'max_lifetime'), MAX_LIFETIME_MS);
      rooms.set(room.id, room);
      logger.info('ルームを作成しました');
      return room;
    },

    /**
     * 有効なルームを返す。期限を過ぎていれば破棄する。
     *
     * @param {string} roomId ルーム ID。
     * @return {Object|undefined} ルーム。
     */
    get(roomId) {
      const room = rooms.get(roomId);
      return room && !expire(room) ? room : undefined;
    },

    /**
     * 配信者の接続をルームへ結び付ける。
     *
     * @param {Object} room                対象のルーム。
     * @param {Object} socket              配信者の接続。
     * @param {boolean} [reactionsEnabled] 配信者の今の表示の設定。省略時はルームの値を使う。
     * @return {Object|null} 置き換えられた以前の接続。
     */
    attach(room, socket, reactionsEnabled = room.reactionsEnabled) {
      const previous = room.broadcaster === socket ? null : room.broadcaster;
      const before = isAccepting(room);
      // 受け付けを知らせる前に設定を合わせ、視聴者に古い「オン」が届かないようにする
      room.reactionsEnabled = reactionsEnabled;
      if (!reactionsEnabled) {
        discardPending(room);
      }
      if (previous) {
        previous.room = null;
        discardPending(room);
      }
      clock.clearTimeout(room.idleTimer);
      room.idleTimer = null;
      room.idleDeadline = null;
      room.broadcaster = socket;
      socket.room = room;
      announceAccepting(room, before);
      return previous;
    },

    // 配信者が切れたら、未送信分を捨てて破棄までの時間を計り始める
    detach(room, socket) {
      if (room.broadcaster !== socket) {
        return;
      }
      const before = isAccepting(room);
      room.broadcaster = null;
      socket.room = null;
      discardPending(room);
      announceAccepting(room, before);
      room.idleDeadline = clock.now() + BROADCASTER_TIMEOUT_MS;
      room.idleTimer = clock.setTimeout(() => destroy(room, 'broadcaster_timeout'), BROADCASTER_TIMEOUT_MS);
    },

    setReactionsEnabled(room, enabled) {
      room.reactionsEnabled = enabled;
      if (!enabled) {
        discardPending(room);
      }
      // 配信者には設定そのものを、視聴者には受け付けられる状態かを返す
      if (room.broadcaster) {
        send(room.broadcaster, { type: 'reactionsEnabled', enabled });
      }
      sendToViewers(room, { type: 'reactionsEnabled', enabled: isAccepting(room) });
    },

    // 配信者が受け取れる状態か
    isAccepting,

    // 配信が終了している間は、リアクションを受け付けない
    setChatEnded(room, ended) {
      if (room.chatEnded === ended) {
        return;
      }
      const before = isAccepting(room);
      room.chatEnded = ended;
      if (ended) {
        discardPending(room);
      }
      announceAccepting(room, before);
    },

    // 映像の指定を覚えて、変わった場合だけ視聴者へ知らせる
    setVideo(room, videoId) {
      if (room.videoId === videoId) {
        return;
      }
      room.videoId = videoId;
      sendToViewers(room, { type: 'video', videoId });
    },

    /**
     * 受け付けたリアクションを、次の送信分に足す。
     *
     * @param {Object} room   対象のルーム。
     * @param {Object} counts 種類ごとの回数。
     * @param {Object} hit    連打制限の記録。count を超えた分は捨てる。
     */
    addReactions(room, counts, hit) {
      let rest = hit.count;
      let emojiKinds = Object.keys(room.pending).filter((name) => !REACTIONS.includes(name)).length;
      // 5種類を先に足し、絵文字の種類の上限に関係なく届ける
      const emojis = Object.keys(counts).filter((name) => !REACTIONS.includes(name));
      for (const name of [...REACTIONS, ...emojis]) {
        const count = Math.min(rest, Object.hasOwn(counts, name) ? counts[name] : 0);
        if (count <= 0) continue;
        if (!REACTIONS.includes(name) && !Object.hasOwn(room.pending, name)) {
          if (emojiKinds >= MAX_PENDING_EMOJI_KINDS) continue;
          emojiKinds += 1;
        }
        room.pending[name] = (room.pending[name] || 0) + count;
        rest -= count;
      }
      // 捨てた分は、連打制限に数えない
      hit.count -= rest;
      // 採用した件数が無ければ、予約に残さない
      if (hit.count === 0) return;
      room.reservations.push(hit);
      if (room.flushTimer === null) {
        room.flushTimer = clock.setTimeout(() => flush(room), FLUSH_INTERVAL_MS);
      }
    },

    destroyAll(reason) {
      for (const room of [...rooms.values()]) {
        destroy(room, reason);
      }
    },

    size: () => rooms.size,
  };
}

module.exports = { createRoomStore };
