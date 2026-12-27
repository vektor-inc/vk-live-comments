// 削除と追放を、動画ごとに重複なくまとめて持つ。同じ内容を何度足しても増えず、受け手は何度受け取っても同じ結果になる

// 保持する上限。ID と投稿者は、全部の動画の合計
const MAX_VIDEOS = 64;
const MAX_IDS = 2000;
const MAX_AUTHORS = 200;

const size = (value) => Buffer.byteLength(JSON.stringify(value));

/**
 * @return {Object} add / next / changes / clear / empty。
 */
function createModeration() {
  // 動画ごとの { all, ids, authors }。all は、その動画の個別の記録を持ちきれなかった状態
  const videos = new Map();
  // 動画の数が上限を超えて、どの動画の記録を失ったか分からない状態
  let room = false;

  const invalidate = (video) => {
    video.all = true;
    video.ids.clear();
    video.authors.clear();
  };
  const total = (key) => [...videos.values()].reduce((sum, video) => sum + video[key].size, 0);

  function entry(videoId) {
    if (!videos.has(videoId)) {
      if (videos.size >= MAX_VIDEOS) {
        videos.clear();
        room = true;
      }
      videos.set(videoId, { all: false, ids: new Set(), authors: new Map() });
    }
    return videos.get(videoId);
  }

  return {
    get empty() { return !room && videos.size === 0; },

    /**
     * @param {Object} change
     * @param {string} [change.scope]   'room' は、ルームで受け取った全部を消す指示。
     * @param {string} [change.videoId] どの動画の内容か。
     * @param {boolean} [change.all]    その動画の全部を消す指示。
     * @param {string[]} [change.ids]   削除されたコメントの ID。
     * @param {Object[]} [change.authors] 追放された投稿者の { by, before }。
     */
    add({ scope, videoId, all, ids = [], authors = [] }) {
      if (scope === 'room') room = true;
      if (!videoId || (!all && !ids.length && !authors.length)) return;
      const video = entry(videoId);
      if (all) invalidate(video);
      if (video.all) return;
      for (const id of ids) video.ids.add(id);
      for (const { by, before } of authors) video.authors.set(by, Math.max(before, video.authors.get(by) ?? 0));
      // 超えた分は、古い動画から個別の記録をやめる
      for (const older of videos.values()) {
        if (total('ids') <= MAX_IDS && total('authors') <= MAX_AUTHORS) break;
        if (older.ids.size || older.authors.size) invalidate(older);
      }
    },

    // 持っている内容を、add() に渡せる形で返す
    changes() {
      return [
        ...(room ? [{ scope: 'room' }] : []),
        ...[...videos].map(([videoId, { all, ids, authors }]) => ({
          videoId, all, ids: [...ids], authors: [...authors].map(([by, before]) => ({ by, before })),
        })),
      ];
    },

    /**
     * 通知の1通分を取り出す。
     *
     * @param {number} limit 1通の大きさの上限。
     * @return {?Object} chatRemove。残りが無ければ null。
     */
    next(limit) {
      if (room) {
        room = false;
        return { type: 'chatRemove', scope: 'room' };
      }
      const [videoId, video] = videos.entries().next().value ?? [];
      if (!video) return null;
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
      if (!video.ids.size && !video.authors.size) videos.delete(videoId);
      return video.all ? { ...frame, all: true } : frame;
    },

    clear() {
      videos.clear();
      room = false;
    },
  };
}

module.exports = { MAX_AUTHORS, MAX_IDS, MAX_VIDEOS, createModeration };
