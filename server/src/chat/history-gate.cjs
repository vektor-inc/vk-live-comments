// 視聴者へ直近の一覧（履歴）を送る量を、一定の期間ごとに限る。超える分は次の期間を待つ
const WINDOW_MS = 250;

/**
 * @param {Object} options
 * @param {Object} options.clock      setTimeout / clearTimeout を持つ時計。
 * @param {number} options.totalBytes 1期間に送る量（全体）。1通の上限以上にする。
 * @param {number} options.roomBytes  1期間に送る量（ルームごと）。1通の上限以上にする。
 * @return {Object} request / cancel / stop。
 */
function createHistoryGate({ clock, totalBytes, roomBytes }) {
  // 順番を待つルームと、そのルームで待つ接続
  const queues = new Map();
  const roomUsed = new Map();
  let used = 0;
  let timer = null;

  // ルームの中の、今送れる最初の接続の1通を送る。送れない接続は飛ばし、終わった接続は外す。
  // 量は、送信を始められた分だけを数える
  function sendOne(room, queue) {
    for (const [socket, job] of queue) {
      const size = job.offer();
      if (size === null) queue.delete(socket);
      if (!size) continue;
      const spent = roomUsed.get(room) ?? 0;
      if (used + size > totalBytes || spent + size > roomBytes) return false;
      const more = job.send();
      if (more !== true) queue.delete(socket);
      if (more === null) continue;
      used += size;
      roomUsed.set(room, spent + size);
      return true;
    }
    return false;
  }

  // ルームを順に回して、上限に収まる間、1通ずつ送る
  function grant() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [room, queue] of [...queues]) {
        const sent = sendOne(room, queue);
        if (sent) progressed = true;
        // 送ったルームは後ろへ回す
        if (sent || !queue.size) queues.delete(room);
        if (sent && queue.size) queues.set(room, queue);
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
     * @param {Object} room   接続が参加しているルーム。
     * @param {Object} socket 送り先。同じ接続の前の依頼は置き換える。
     * @param {Object} job    offer()（次の1通の大きさ。今は送れなければ 0、もう無ければ null）と、
     *                        send()（送って、残りがあれば true、無ければ false。送れなければ null）。
     */
    request(room, socket, job) {
      if (!queues.has(room)) queues.set(room, new Map());
      queues.get(room).set(socket, job);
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
