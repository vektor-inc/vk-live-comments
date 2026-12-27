// 1接続あたりの送信を小分けにして、送信待ちの上限（64KiB）と、Mac アプリの受信上限（4096バイト）に収める
const { send, sendData } = require('../send.cjs');

const MAX_FRAME_BYTES = 4000;
const WINDOW_BYTES = 16 * 1024;
const WINDOW_MS = 250;
// 送りきれないときに残すコメントの数。古いものから捨てる
const MAX_QUEUED_ITEMS = 300;
// ルームの終了時に、削除と追放をまとめて送る量の上限。超える場合は、その動画のコメント全部を消してもらう
const MAX_CLOSING_BYTES = 32 * 1024;

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

// queue の先頭から、上限に収まる分を frame へ移す。空の frame には、必ず1件は入れる
function fill(frame, key, queue, size) {
  while (queue.length) {
    const next = bytes(queue[0]) + 1;
    const empty = !(frame.ids?.length || frame.authors?.length || frame.items?.length);
    if (size + next > MAX_FRAME_BYTES && !empty) break;
    frame[key].push(queue.shift());
    size += next;
  }
  return size;
}

// 削除と追放の1まとまりから、1通分を取り出す
function removalFrame(removal) {
  const frame = { type: 'chatRemove', videoId: removal.videoId, ids: [], authors: [] };
  fill(frame, 'authors', removal.authors, fill(frame, 'ids', removal.ids, bytes(frame)));
  return frame;
}

/**
 * 直近の一覧を、送る形に組み立てる。同じ内容は、複数の接続で使い回せる。
 *
 * @param {string} videoId 動画 ID。
 * @param {Object[]} items コメント。
 * @return {{bytes: number, frames: string[]}} 合計の大きさと、1通ごとの JSON。
 */
function historyFrames(videoId, items) {
  const queue = [...items];
  const history = { bytes: 0, frames: [] };
  while (queue.length) {
    const frame = { type: 'chat', videoId, items: [] };
    fill(frame, 'items', queue, bytes(frame));
    const data = JSON.stringify(frame);
    history.frames.push(data);
    history.bytes += Buffer.byteLength(data);
  }
  return history;
}

/**
 * @param {Object} socket 送り先。
 * @param {Object} clock  setTimeout / clearTimeout を持つ時計。
 * @return {Object} push / hold / start / close / take / stop。
 */
function createOutbox(socket, clock) {
  let reset = false;
  // 削除と追放は、どの動画のものかを保って順に持つ
  let removals = [];
  let history = [];
  let items = [];
  let videoId = '';
  // 直近の一覧を送る順番を待つ間は、追加分を送らない
  let held = false;
  let timer = null;
  // 今の期間に送った大きさ
  let spent = 0;

  const waiting = () => reset || removals.length > 0 || (!held && (history.length > 0 || items.length > 0));

  // 一覧を捨てる指示、削除と追放、直近の一覧、追加の順に1通送る。送った大きさを返し、送れなければ null
  function sendNext() {
    if (!reset && removals.length) {
      const [removal] = removals;
      const frame = removalFrame(removal);
      if (!removal.ids.length && !removal.authors.length) removals.shift();
      if (send(socket, frame)) return bytes(frame);
      // 送れなかった削除と追放は、次の接続へ引き継げるように戻す
      removals.unshift({ videoId: frame.videoId, ids: frame.ids, authors: frame.authors });
      return null;
    }
    if (!reset && history.length) {
      const data = history.shift();
      return sendData(socket, data) ? Buffer.byteLength(data) : null;
    }
    const frame = { type: 'chat', videoId, ...(reset ? { reset: true } : {}), items: [] };
    reset = false;
    if (!held) fill(frame, 'items', items, bytes(frame));
    return send(socket, frame) ? bytes(frame) : null;
  }

  // 1回の期間に送る量を限る。余りがあれば、次の期間を待たずに送る
  function flush() {
    while (waiting() && spent < WINDOW_BYTES) {
      const sent = sendNext();
      if (sent === null) return;
      spent += sent;
    }
    if (timer !== null || spent === 0) return;
    timer = clock.setTimeout(() => {
      timer = null;
      spent = 0;
      flush();
    }, WINDOW_MS);
  }

  // 未送信の削除と追放を取り出す
  function take() {
    return removals.splice(0);
  }

  return {
    take,

    stop() {
      clock.clearTimeout(timer);
      timer = null;
      spent = 0;
      reset = false;
      held = false;
      removals = [];
      history = [];
      items = [];
    },

    /**
     * @param {Object} change
     * @param {string} change.videoId     どの動画の内容か。
     * @param {boolean} [change.reset]    表示中の一覧を捨ててもらう。
     * @param {string[]} [change.ids]     削除されたコメントの ID。
     * @param {Object[]} [change.authors] 追放された投稿者の { by, before }。
     * @param {Object[]} [change.items]   追加するコメント。
     */
    push(change) {
      const { ids = [], authors = [] } = change;
      if (change.reset) {
        history = [];
        items = [];
        videoId = change.videoId;
        held = false;
        reset = true;
        // 視聴者は一覧ごと捨てる。配信者は前の動画のコメントを持ち続けるため、削除と追放は残す
        if (!socket.isBroadcaster) removals = [];
      }
      if (ids.length || authors.length) {
        removals.push({ videoId: change.videoId, ids: [...ids], authors: [...authors] });
        // 消すコメントは、送る前の分からも外す
        items = items.filter((item) => !ids.includes(item.id)
          && !(change.videoId === videoId && authors.some((ban) => ban.by === item.by && item.at <= ban.before)));
      }
      if (change.items?.length) {
        videoId = change.videoId;
        items = [...items, ...change.items].slice(-MAX_QUEUED_ITEMS);
      }
      flush();
    },

    // 直近の一覧を送れるまで、追加分を止めておく
    hold() {
      held = true;
    },

    // 止めていた間の分は直近の一覧に含まれるため、置き換える
    start(frames) {
      held = false;
      removals = [];
      items = [];
      history = [...frames];
      flush();
    },

    // ルームを終える前に、未送信の削除と追放を、間隔を空けずに送る
    close() {
      const pending = take();
      const size = pending.reduce((sum, removal) => sum + bytes(removal), 0);
      if (size > MAX_CLOSING_BYTES) {
        for (const id of new Set(pending.map((removal) => removal.videoId))) {
          send(socket, { type: 'chatRemove', videoId: id, ids: [], authors: [], all: true });
        }
        return;
      }
      for (const removal of pending) {
        while (removal.ids.length || removal.authors.length) send(socket, removalFrame(removal));
      }
    },
  };
}

module.exports = { MAX_FRAME_BYTES, createOutbox, historyFrames };
