// 1接続あたりの送信を小分けにして、送信待ちの上限（64KiB）と、Mac アプリの受信上限（4096バイト）に収める
const { send } = require('../send.cjs');

const MAX_FRAME_BYTES = 4000;
const WINDOW_BYTES = 16 * 1024;
const WINDOW_MS = 250;
// 送りきれないときに残すコメントの数。古いものから捨てる
const MAX_QUEUED_ITEMS = 300;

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

/**
 * @param {Object} socket 送り先。
 * @param {Object} clock  setTimeout / clearTimeout を持つ時計。
 * @return {Object} push / stop。
 */
function createOutbox(socket, clock) {
  let reset = false;
  let ids = [];
  let authors = [];
  let items = [];
  let timer = null;

  const waiting = () => reset || ids.length > 0 || authors.length > 0 || items.length > 0;

  // 一覧を捨てる指示、削除、追加の順に送る
  function nextFrame() {
    if (!reset && (ids.length || authors.length)) {
      const frame = { type: 'chatRemove', ids: [], authors: [] };
      fill(frame, 'authors', authors, fill(frame, 'ids', ids, bytes(frame)));
      return frame;
    }
    const frame = { type: 'chat', ...(reset ? { reset: true } : {}), items: [] };
    reset = false;
    fill(frame, 'items', items, bytes(frame));
    return frame;
  }

  // 1回の期間に送る量を限る
  function flush() {
    let budget = WINDOW_BYTES;
    while (waiting() && budget > 0) {
      const frame = nextFrame();
      budget -= bytes(frame);
      if (!send(socket, frame)) {
        stop();
        return;
      }
    }
    timer = clock.setTimeout(() => {
      timer = null;
      if (waiting()) flush();
    }, WINDOW_MS);
  }

  function stop() {
    clock.clearTimeout(timer);
    timer = null;
    reset = false;
    ids = [];
    authors = [];
    items = [];
  }

  return {
    stop,

    /**
     * @param {Object} change
     * @param {boolean} [change.reset]    表示中の一覧を捨ててもらう。
     * @param {string[]} [change.ids]     削除されたコメントの ID。
     * @param {Object[]} [change.authors] 追放された投稿者の { by, before }。
     * @param {Object[]} [change.items]   追加するコメント。
     */
    push(change) {
      if (change.reset) {
        ids = [];
        authors = [];
        items = [];
        reset = true;
      }
      // 消すコメントは、送る前の分からも外す
      for (const id of change.ids ?? []) {
        ids.push(id);
        items = items.filter((item) => item.id !== id);
      }
      for (const ban of change.authors ?? []) {
        authors.push(ban);
        items = items.filter((item) => !(item.by === ban.by && item.at <= ban.before));
      }
      items = [...items, ...(change.items ?? [])].slice(-MAX_QUEUED_ITEMS);
      if (timer === null && waiting()) flush();
    },
  };
}

module.exports = { MAX_FRAME_BYTES, createOutbox };
