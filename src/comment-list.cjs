// 一覧のコメントと、削除・追放の反映
const { commentKey } = require('./comment-playback.cjs');

const MAX_COMMENTS = 500;
const MAX_REMOVED = 2000;
const MAX_BANNED = 200;
// 外したコメントに配信者がしていた指定を覚えておく数
const MAX_KEPT = 2000;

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
    // 削除と追放のほかの理由で一覧から外れたコメントの、配信者の指定。届き直した時に引き継ぐ
    this.kept = new Map();
    // 前に画面へ知らせた後に外した、コメントの組
    this.cleared = [];
  }

  // 画面が、フェードせずに消すコメント。1回の表示の更新にだけ使う
  takeCleared() {
    return this.cleared.splice(0);
  }

  isRemoved({ id, videoId, authorKey, timestamp }) {
    return this.removed.has(inVideo(videoId, id)) || Date.parse(timestamp) <= this.banned.get(inVideo(videoId, authorKey));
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
    this.playback.retain(new Set(this.comments.map(c => c.key)));
    // 届いた時点で上限の外になるコメントは、覚えてある指定を残す
    if (dropped === comment) return;
    // 上限で外れたコメントを覚える時に忘れないように、届いた分の指定を先に取り出す
    const kept = this.kept.get(key);
    this.kept.delete(key);
    if (dropped) this.keep([dropped]);
    this.playback.add(comment, kept);
  }

  // 一覧から外れるコメントに、配信者がしていた指定を覚える
  keep(comments) {
    for (const { key, blocked, hasBeenDisplayed, displayStatus } of comments) {
      const state = { blocked, shown: hasBeenDisplayed, manual: displayStatus === 'manual' };
      if (state.blocked || state.shown || state.manual) this.kept.set(key, state);
    }
    // 上限を超える分は、配信に出さないと指定していないものから忘れる
    while (this.kept.size > MAX_KEPT) this.kept.delete(this.forgettable());
  }

  forgettable() {
    for (const [key, { blocked }] of this.kept) if (!blocked) return key;
    return this.kept.keys().next().value;
  }

  /**
   * 削除の通知を反映する。
   *
   * @param {Object} change { videoId, ids, authors, all } か { videoIds }。
   *   all と videoIds は個別に消さず、取得元を問わず、その動画のコメントを外す。
   * @return {boolean} コメントを外した場合は true。
   */
  apply(change) {
    if (change.videoIds) return this.discard(c => change.videoIds.includes(c.videoId));
    if (change.all) return this.discard(c => c.videoId === change.videoId);
    return this.remove(change);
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
    for (const id of ids) this.removed.add(inVideo(videoId, youtubeId(id)));
    for (const { by, before } of authors) {
      if (!by) continue;
      const key = inVideo(videoId, by);
      this.banned.set(key, Math.max(before, this.banned.get(key) ?? 0));
    }
    const gone = this.matching(c => this.isRemoved(c));
    // 追放で消すコメントも、消した記録に入れる
    for (const comment of gone) this.removed.add(comment.key);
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
    const gone = this.matching(matches);
    this.keep(gone);
    return this.drop(gone);
  }

  // 一覧と画面にあるコメントから選ぶ。固定表示と表示を終えた直後のものは、件数の上限で一覧から外れた後も対象にする
  matching(matches) {
    const { selected, recent } = this.playback;
    return [...new Set([...recent, ...(selected ? [selected] : []), ...this.comments])].filter(matches);
  }

  drop(gone) {
    if (!gone.length) return false;
    // 一覧か画面にあったものを外したか。表示を終えて件数の上限で一覧から外れたものは数えない
    const shown = gone.some(c => c === this.playback.selected || this.comments.includes(c));
    // 一覧から外してから表示を更新する
    this.comments = this.comments.filter(c => !gone.includes(c));
    this.cleared.push(...gone.map(c => c.key));
    this.playback.remove(gone);
    return shown;
  }
}

module.exports = { CommentList };
