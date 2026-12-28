// 1つの動画の削除と追放を、重複なくまとめて持つ。同じ内容を何度足しても増えず、受け手は何度受け取っても同じ結果になる

// 保持する上限
const MAX_IDS = 2000;
const MAX_AUTHORS = 200;

const size = (value) => Buffer.byteLength(JSON.stringify(value));

/**
 * @return {Object} add / collapse / next / changes / clear / empty。
 */
function createModeration() {
  // 1つの動画の { videoId, all, ids, authors }。all は、個別の記録を持ちきれなかった状態。
  // 映像を変えると受け手は前の動画のコメントを外すため、複数の動画は持たない
  let video = null;

  // 個別の記録を捨てて、動画の全部を消す指示にする
  function toAll() {
    video.all = true;
    video.ids.clear();
    video.authors.clear();
  }

  return {
    get empty() { return video === null; },

    /**
     * @param {Object} change
     * @param {string} [change.videoId] どの動画の内容か。持っている動画と違う場合は、入れ替える。
     * @param {boolean} [change.all]    その動画の全部を消す指示。
     * @param {string[]} [change.ids]   削除されたコメントの ID。
     * @param {Object[]} [change.authors] 追放された投稿者の { by, before }。
     */
    add({ videoId, all, ids = [], authors = [] }) {
      if (!videoId || (!all && !ids.length && !authors.length)) return;
      if (video?.videoId !== videoId) video = { videoId, all: false, ids: new Set(), authors: new Map() };
      if (!all && !video.all) {
        for (const id of ids) video.ids.add(id);
        for (const { by, before } of authors) video.authors.set(by, Math.max(before, video.authors.get(by) ?? 0));
        if (video.ids.size <= MAX_IDS && video.authors.size <= MAX_AUTHORS) return;
      }
      toAll();
    },

    /**
     * 残りが1通に収まらない場合は、動画の全部を消す指示にする。
     *
     * @param {number} limit 1通の大きさの上限。
     * @return {boolean} 残りが、動画の全部を消す指示なら true。
     */
    collapse(limit) {
      if (!video) return false;
      if (video.all) return true;
      const { videoId, ids, authors } = this.changes()[0];
      const empty = size({ type: 'chatRemove', videoId, ids: [], authors: [] });
      if ([...ids, ...authors].reduce((sum, value) => sum + size(value) + 1, empty) <= limit) return false;
      toAll();
      return true;
    },

    // 持っている内容を、add() に渡せる形で返す
    changes() {
      if (!video) return [];
      const { videoId, all, ids, authors } = video;
      return [{ videoId, all, ids: [...ids], authors: [...authors].map(([by, before]) => ({ by, before })) }];
    },

    /**
     * 通知の1通分を取り出す。
     *
     * @param {number} limit 1通の大きさの上限。
     * @return {?Object} chatRemove。残りが無ければ null。
     */
    next(limit) {
      if (!video) return null;
      const { videoId } = video;
      const frame = { type: 'chatRemove', videoId, ids: [], authors: [] };
      let bytes = size(frame);
      // 収まる分を移す。1通には、必ず1件は入れる
      const fits = (value) => (bytes += size(value) + 1) <= limit || (!frame.ids.length && !frame.authors.length);
      for (const id of video.ids) {
        if (!fits(id)) break;
        frame.ids.push(id);
        video.ids.delete(id);
      }
      for (const [by, before] of video.authors) {
        if (!fits({ by, before })) break;
        frame.authors.push({ by, before });
        video.authors.delete(by);
      }
      const { all } = video;
      if (!video.ids.size && !video.authors.size) video = null;
      return all ? { ...frame, all: true } : frame;
    },

    clear() {
      video = null;
    },
  };
}

module.exports = { MAX_AUTHORS, MAX_IDS, createModeration };
