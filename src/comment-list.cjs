// 一覧のコメントと、削除・追放の反映
const { commentKey } = require('./comment-playback.cjs');

const MAX_COMMENTS = 500;
const MAX_REMOVED = 2000;
const MAX_BANNED = 200;

const youtubeId = id => `youtube:${id}`;
// 削除と追放は、動画と組で持つ
const inVideo = (videoId, value) => commentKey({ videoId, id: value });

class CommentList {
  /**
   * @param {Object} options
   * @param {Object} options.playback CommentPlayback。
   * @param {Function} [options.now]  受信した時刻。
   */
  constructor({ playback, now = Date.now }) {
    Object.assign(this, { playback, now });
    this.comments = [];
    this.order = 0;
    // 削除と追放の記録。取得元を切り替えても、後から出さない。removed は動画とコメント ID の組
    this.removed = new Set();
    this.banned = new Map();
    // 前に画面へ知らせた後に外した、コメントの組
    this.cleared = [];
  }

  // 画面が、フェードせずに消すコメント。1回の表示の更新にだけ使う
  takeCleared() {
    return this.cleared.splice(0);
  }

  isRemoved({ id, videoId, authorKey, timestamp }) {
    return this.removed.has(inVideo(videoId, id)) || this.isBanned({ videoId, authorKey, timestamp });
  }

  // 追放の時刻以前の投稿か
  isBanned({ videoId, authorKey, timestamp }) {
    return Date.parse(timestamp) <= this.banned.get(inVideo(videoId, authorKey));
  }

  add(comment) {
    const key = commentKey(comment);
    if (this.isRemoved(comment) || this.comments.some(c => c.key === key)) return;
    comment.key = key;
    comment.receivedAt = this.now();
    comment.receivedOrder = ++this.order;
    this.comments.push(comment);
    this.comments.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    const dropped = this.comments.length > MAX_COMMENTS ? this.comments.shift() : null;
    // 届いた時点で上限の外になるコメントは、何も変えない
    if (dropped !== comment) this.playback.add(comment, dropped);
  }

  /**
   * 削除の通知を反映する。
   *
   * @param {Object} change { videoId, ids, authors, all } か { videoIds }。
   *   all と videoIds は個別に消さず、取得元を問わず、その動画のコメントを外す。
   * @return {boolean|string[]} コメントを外した場合は true。videoIds の場合は、コメントを外した動画の ID。
   */
  apply(change) {
    if (change.videoIds) return this.discardVideos(change.videoIds);
    if (!change.all) return this.remove(change);
    // 全部を外した後で、個別の削除と追放も記録する。届き直しても戻さない
    const removed = this.discard(c => c.videoId === change.videoId);
    this.remove(change);
    return removed;
  }

  /**
   * 削除されたコメントと、追放された投稿者のコメントを消す。
   *
   * @param {Object} change
   * @param {string} change.videoId     削除と追放をした動画の ID。無い場合は何もしない。
   * @param {string[]} [change.ids]     YouTube のメッセージ ID。
   * @param {Object[]} [change.authors] 投稿者の { by, before }。before より後の投稿は残す。
   * @return {boolean} コメントを外した場合は true。
   */
  remove({ videoId, ids = [], authors = [] }) {
    if (!videoId) return false;
    // 通知が重なった記録は、上限で捨てる順の最後にする
    const record = key => {
      this.removed.delete(key);
      this.removed.add(key);
    };
    for (const id of ids) record(inVideo(videoId, youtubeId(id)));
    for (const { by, before } of authors) {
      if (!by) continue;
      const key = inVideo(videoId, by);
      const latest = Math.max(before, this.banned.get(key) ?? 0);
      this.banned.delete(key);
      this.banned.set(key, latest);
    }
    const gone = this.matching(c => this.isRemoved(c));
    // 追放で消すコメントも、消した記録に入れる
    for (const comment of gone) record(comment.key);
    // 記録の上限の掃除より先に、消した分の指定を忘れる。指定のキーは、削除の記録と同じ動画とコメント ID の組
    this.playback.forget((key, value) => this.removed.has(key) || this.isBanned(value));
    while (this.removed.size > MAX_REMOVED) this.removed.delete(this.removed.values().next().value);
    while (this.banned.size > MAX_BANNED) this.banned.delete(this.banned.keys().next().value);
    return this.drop(gone);
  }

  /**
   * 削除と追放を確かめられなくなったコメントを、一覧と表示から外す。消した記録には残さず、再び届けば出す。
   *
   * @param {Function} matches 外すコメントを選ぶ。
   * @return {boolean} コメントを外した場合は true。
   */
  discard(matches) {
    return this.drop(this.matching(matches));
  }

  // 複数の動画のコメントをまとめて外し、一覧か画面にあったコメントを外した動画の ID を返す
  discardVideos(videoIds) {
    const gone = this.matching(c => videoIds.includes(c.videoId));
    const shown = videoIds.filter(videoId => gone.some(c => c.videoId === videoId && this.isShown(c)));
    this.drop(gone);
    return shown;
  }

  // 一覧か画面にあるか。表示を終えて件数の上限で一覧から外れたものは含まない
  isShown(comment) {
    return comment === this.playback.selected || this.comments.includes(comment);
  }

  // 一覧と画面にあるコメントから選ぶ。固定表示と表示を終えた直後のものは、件数の上限で一覧から外れた後も対象にする
  matching(matches) {
    const { selected, recent } = this.playback;
    return [...new Set([...recent, ...(selected ? [selected] : []), ...this.comments])].filter(matches);
  }

  drop(gone) {
    if (!gone.length) return false;
    const shown = gone.some(c => this.isShown(c));
    // 一覧から外してから表示を更新する
    this.comments = this.comments.filter(c => !gone.includes(c));
    this.cleared.push(...gone.map(c => c.key));
    this.playback.remove(gone);
    return shown;
  }
}

module.exports = { CommentList };
