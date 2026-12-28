// 1接続あたりの送信を小分けにして、送信待ちの上限（64KiB）と、Mac アプリの受信上限（4096バイト）に収める
const { WebSocket } = require('ws');
const { send, sendData } = require('../send.cjs');
const { createModeration } = require('./moderation.cjs');

const MAX_FRAME_BYTES = 4000;
const WINDOW_BYTES = 16 * 1024;
const WINDOW_MS = 250;
// 送りきれないときに残すコメントの数（直近の一覧の残りと追加分の合計）。古いものから捨てる
const MAX_QUEUED_ITEMS = 300;
// ルームの終了時に、削除と追放をまとめて送る量の上限。超える場合は、その動画のコメント全部を消してもらう
const MAX_CLOSING_BYTES = 32 * 1024;

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

// queue の先頭から、上限に収まる分を frame へ移す。空の frame には、必ず1件は入れる
function fill(frame, queue) {
  let size = bytes(frame);
  while (queue.length) {
    const next = bytes(queue[0]) + 1;
    if (size + next > MAX_FRAME_BYTES && frame.items.length) break;
    frame.items.push(queue.shift());
    size += next;
  }
}

/**
 * 直近の一覧を、送る形に組み立てる。同じ内容は、複数の接続で使い回せる。
 *
 * @param {string} videoId 動画 ID。
 * @param {Object[]} items コメント。
 * @return {Object[]} 1通ごとの { data: JSON, bytes, items }。
 */
function historyFrames(videoId, items) {
  const queue = [...items];
  const frames = [];
  while (queue.length) {
    const frame = { type: 'chat', videoId, items: [] };
    fill(frame, queue);
    const data = JSON.stringify(frame);
    frames.push({ data, bytes: Buffer.byteLength(data), items: frame.items });
  }
  return frames;
}

// 削除されたか、追放された投稿者のコメント
const isRemoved = (item, { ids = [], authors = [] }) => ids.includes(item.id)
  || authors.some((ban) => ban.by === item.by && item.at <= ban.before);

/**
 * @param {Object} socket 送り先。
 * @param {Object} clock  setTimeout / clearTimeout を持つ時計。
 * @return {Object} push / hold / offerHistory / sendHistory / close / stop。
 */
function createOutbox(socket, clock) {
  let reset = false;
  const removals = createModeration();
  let items = [];
  let videoId = '';
  // 直近の一覧を送り終えるまでは、追加分を送らない
  let held = false;
  // 送っている途中の、直近の一覧の残り
  let history = null;
  let timer = null;
  // 今の期間に送った大きさ
  let spent = 0;

  const waiting = () => reset || !removals.empty || (!held && items.length > 0);

  // 一覧を捨てる指示、削除と追放、追加の順に1通送る。送った大きさを返し、送れなければ null
  function sendNext() {
    let frame = !reset && removals.next(MAX_FRAME_BYTES);
    if (!frame) {
      frame = { type: 'chat', videoId, ...(reset ? { reset: true } : {}), items: [] };
      reset = false;
      if (!held) fill(frame, items);
    }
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

  function release() {
    held = false;
    history = null;
    flush();
  }

  // 直近の一覧の残りから外す分があれば、残りだけを組み立て直す
  function keepHistory(select) {
    if (!history) return;
    const rest = history.flatMap((frame) => frame.items);
    const kept = select(rest);
    if (kept.length !== rest.length) history = historyFrames(videoId, kept);
  }

  return {
    stop() {
      clock.clearTimeout(timer);
      timer = null;
      spent = 0;
      reset = false;
      held = false;
      history = null;
      removals.clear();
      items = [];
    },

    /**
     * @param {Object} change
     * @param {string} [change.videoId]   どの動画の内容か。
     * @param {boolean} [change.reset]    表示中の一覧を捨ててもらう。
     * @param {string} [change.scope]     'room' は、ルームで受け取った全部を消す指示。
     * @param {boolean} [change.all]      その動画の全部を消す指示。
     * @param {string[]} [change.ids]     削除されたコメントの ID。
     * @param {Object[]} [change.authors] 追放された投稿者の { by, before }。
     * @param {Object[]} [change.items]   追加するコメント。
     */
    push(change) {
      if (change.reset) {
        items = [];
        videoId = change.videoId;
        held = false;
        history = null;
        reset = true;
        // 視聴者は一覧ごと捨てる。配信者は前の動画のコメントを持ち続けるため、削除と追放は残す
        if (!socket.isBroadcaster) removals.clear();
      }
      removals.add(change);
      // 消すコメントは、送る前の分からも外す
      if (change.videoId === videoId && (change.ids?.length || change.authors?.length)) {
        items = items.filter((item) => !isRemoved(item, change));
        keepHistory((rest) => rest.filter((item) => !isRemoved(item, change)));
      }
      if (change.items?.length) {
        videoId = change.videoId;
        items = [...items, ...change.items];
        // 上限を超える分は、直近の一覧の残り、追加分の順に古いものから外す
        const waitingHistory = history?.reduce((sum, frame) => sum + frame.items.length, 0) ?? 0;
        let excess = waitingHistory + items.length - MAX_QUEUED_ITEMS;
        if (excess > 0) {
          const fromHistory = Math.min(excess, waitingHistory);
          excess -= fromHistory;
          items = items.slice(excess);
          if (fromHistory) keepHistory((rest) => rest.slice(fromHistory));
        }
      }
      flush();
    },

    // 直近の一覧を送れるまで、追加分を一覧の後ろに足して止めておく
    hold(recent) {
      held = true;
      history = null;
      items = [...recent];
    },

    /**
     * 直近の一覧の、次の1通の大きさを調べる。
     *
     * @param {Function} build 止めている一覧を受け取り、送る形（historyFrames の形）を返す。
     * @return {?number} 大きさ。今は送れない場合は 0、送るものが無い場合は null。
     */
    offerHistory(build) {
      if (!held || socket.readyState !== WebSocket.OPEN) return null;
      if (reset || !removals.empty || spent >= WINDOW_BYTES) return 0;
      // 組み立てた分を使い切った後は、待つ間に届いた分を同じ順番待ちで送る
      if (!history?.length) {
        history = [...build(items)];
        items = [];
      }
      if (history.length) return history[0].bytes;
      release();
      return null;
    },

    // offerHistory() で調べた1通を送る。直近の一覧か待っている分が残れば true、無ければ false。送信を始められなければ null
    sendHistory() {
      const frame = history.shift();
      if (!sendData(socket, frame.data)) return null;
      spent += frame.bytes;
      if (history.length || items.length) {
        flush();
        return true;
      }
      release();
      return false;
    },

    // ルームを終える前に、未送信の削除と追放を、間隔を空けずに送る。追加分は送らない。
    // 送りきれない場合は send() が接続を打ち切るため、後に続く roomClosed も届かない
    close() {
      // 視聴者に前の動画の一覧が残っている場合は、先に捨ててもらう
      if (reset && !socket.isBroadcaster) send(socket, { type: 'chat', videoId, reset: true, items: [] });
      const changes = removals.changes();
      const frames = [];
      for (let frame = removals.next(MAX_FRAME_BYTES); frame; frame = removals.next(MAX_FRAME_BYTES)) frames.push(frame);
      if (frames.reduce((sum, frame) => sum + bytes(frame), 0) > MAX_CLOSING_BYTES) {
        for (const change of changes) {
          send(socket, change.scope ? { type: 'chatRemove', scope: change.scope }
            : { type: 'chatRemove', videoId: change.videoId, ids: [], authors: [], all: true });
        }
        return;
      }
      for (const frame of frames) send(socket, frame);
    },
  };
}

module.exports = { MAX_FRAME_BYTES, createOutbox, historyFrames };
