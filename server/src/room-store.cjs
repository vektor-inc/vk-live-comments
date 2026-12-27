const crypto = require('node:crypto');
const { REACTIONS } = require('./protocol.cjs');
const { send } = require('./send.cjs');

const BROADCASTER_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;
const FLUSH_INTERVAL_MS = 250;

const CLOSE_ROOM_CLOSED = 4000;
const CLOSE_GOING_AWAY = 1001;

/**
 * ルームの状態と寿命をメモリで管理する。
 *
 * @param {Object} options
 * @param {Object} options.clock  now / setTimeout / clearTimeout を持つ時計。
 * @param {Object} options.logger 記録先。ルーム ID は渡さない。
 * @return {Object} ルームの操作。
 */
function createRoomStore({ clock, logger }) {
  const rooms = new Map();

  // 未送信のリアクションを捨てる
  function discardPending(room) {
    clock.clearTimeout(room.flushTimer);
    room.flushTimer = null;
    room.pending = {};
  }

  // まとめた回数を配信者へ送る
  function flush(room) {
    const counts = room.pending;
    discardPending(room);
    if (room.broadcaster && Object.keys(counts).length) {
      send(room.broadcaster, { type: 'reactions', counts });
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
      send(room.broadcaster, { type: 'roomClosed', reason });
      room.broadcaster.room = null;
      room.broadcaster = null;
    }
    logger.info(`ルームを破棄しました: ${reason}`);
  }

  return {
    destroy,

    create() {
      const room = {
        id: crypto.randomBytes(16).toString('base64url'),
        viewers: new Set(),
        broadcaster: null,
        reactionsEnabled: true,
        pending: {},
        flushTimer: null,
        idleTimer: null,
        lifetimeTimer: null,
        expiresAt: clock.now() + MAX_LIFETIME_MS,
      };
      room.lifetimeTimer = clock.setTimeout(() => destroy(room, 'max_lifetime'), MAX_LIFETIME_MS);
      rooms.set(room.id, room);
      logger.info('ルームを作成しました');
      return room;
    },

    get: (roomId) => rooms.get(roomId),

    /**
     * 配信者の接続をルームへ結び付ける。
     *
     * @param {Object} room   対象のルーム。
     * @param {Object} socket 配信者の接続。
     * @return {Object|null} 置き換えられた以前の接続。
     */
    attach(room, socket) {
      const previous = room.broadcaster === socket ? null : room.broadcaster;
      if (previous) {
        previous.room = null;
        discardPending(room);
      }
      clock.clearTimeout(room.idleTimer);
      room.idleTimer = null;
      room.broadcaster = socket;
      socket.room = room;
      return previous;
    },

    // 配信者が切れたら、未送信分を捨てて破棄までの時間を計り始める
    detach(room, socket) {
      if (room.broadcaster !== socket) {
        return;
      }
      room.broadcaster = null;
      socket.room = null;
      discardPending(room);
      room.idleTimer = clock.setTimeout(() => destroy(room, 'broadcaster_timeout'), BROADCASTER_TIMEOUT_MS);
    },

    setReactionsEnabled(room, enabled) {
      room.reactionsEnabled = enabled;
      if (!enabled) {
        discardPending(room);
      }
      for (const socket of [room.broadcaster, ...room.viewers]) {
        if (socket) {
          send(socket, { type: 'reactionsEnabled', enabled });
        }
      }
    },

    // 配信者が受け取れる状態か
    isAccepting: (room) => room.reactionsEnabled && room.broadcaster !== null,

    /**
     * 受け付けたリアクションを、次の送信分に足す。
     *
     * @param {Object} room     対象のルーム。
     * @param {Object} counts   種類ごとの回数。
     * @param {number} accepted 足してよい合計回数。超えた分は捨てる。
     */
    addReactions(room, counts, accepted) {
      let rest = accepted;
      for (const name of REACTIONS) {
        const count = Math.min(rest, Object.hasOwn(counts, name) ? counts[name] : 0);
        if (count > 0) {
          room.pending[name] = (room.pending[name] || 0) + count;
          rest -= count;
        }
      }
      if (accepted > 0 && room.flushTimer === null) {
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
