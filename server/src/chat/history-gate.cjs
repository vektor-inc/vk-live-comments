// 視聴者へ直近の一覧（履歴）を送り始める量を、一定の期間ごとに限る。超える分は順番を待つ
const WINDOW_MS = 250;

/**
 * @param {Object} options
 * @param {Object} options.clock      setTimeout / clearTimeout を持つ時計。
 * @param {number} options.totalBytes 1期間に送り始める量（全体）。
 * @param {number} options.roomBytes  1期間に送り始める量（ルームごと）。
 * @return {Object} request / cancel / stop。
 */
function createHistoryGate({ clock, totalBytes, roomBytes }) {
  // 順番を待つルームと、そのルームで待つ接続
  const queues = new Map();
  const roomUsed = new Map();
  let used = 0;
  let timer = null;

  // 期間の最初の1件は、上限より大きくても通す。後回しになり続けないようにする
  const fits = (spent, limit, size) => spent === 0 || spent + size <= limit;

  // ルームを順に回して、上限に収まる間、1件ずつ送り始める
  function grant() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [room, queue] of [...queues]) {
        const [socket, prepare] = queue.entries().next().value;
        const { bytes, start } = prepare();
        const spent = roomUsed.get(room) ?? 0;
        if (!fits(used, totalBytes, bytes) || !fits(spent, roomBytes, bytes)) continue;
        used += bytes;
        roomUsed.set(room, spent + bytes);
        // 送ったルームは後ろへ回す
        queue.delete(socket);
        queues.delete(room);
        if (queue.size) queues.set(room, queue);
        progressed = true;
        start();
      }
    }
  }

  function arm() {
    if (timer !== null || (used === 0 && queues.size === 0)) return;
    timer = clock.setTimeout(() => {
      timer = null;
      used = 0;
      roomUsed.clear();
      grant();
      arm();
    }, WINDOW_MS);
  }

  return {
    /**
     * @param {Object} room      接続が参加しているルーム。
     * @param {Object} socket    送り先。同じ接続の前の依頼は置き換える。
     * @param {Function} prepare 送る量と送り始める処理（{ bytes, start }）を返す。
     */
    request(room, socket, prepare) {
      if (!queues.has(room)) queues.set(room, new Map());
      queues.get(room).set(socket, prepare);
      grant();
      arm();
    },

    cancel(room, socket) {
      const queue = queues.get(room);
      queue?.delete(socket);
      if (queue?.size === 0) queues.delete(room);
    },

    stop() {
      clock.clearTimeout(timer);
      timer = null;
      queues.clear();
      roomUsed.clear();
      used = 0;
    },
  };
}

module.exports = { createHistoryGate };
