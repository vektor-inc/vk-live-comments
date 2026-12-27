// 一覧のコメントと、削除・追放の反映
const MAX_COMMENTS = 500;
const MAX_REMOVED = 2000;
const MAX_BANNED = 200;
// 画面の表示を即座に消すために知らせる、直近の削除の数
const RECENT_REMOVED = 100;

const youtubeId = id => `youtube:${id}`;
// 追放は、動画と投稿者の組で持つ
const banKey = (videoId, author) => `${videoId}\n${author}`;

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
    // 削除と追放の記録。取得元を切り替えても、後から出さない
    this.removed = new Set();
    this.banned = new Map();
  }

  get removedIds() {
    return [...this.removed].slice(-RECENT_REMOVED);
  }

  isRemoved({ id, videoId, authorKey, timestamp }) {
    return this.removed.has(id) || Date.parse(timestamp) <= this.banned.get(banKey(videoId, authorKey));
  }

  add(comment) {
    if (this.isRemoved(comment) || this.comments.some(c => c.id === comment.id)) return;
    comment.receivedAt = this.now();
    comment.receivedOrder = ++this.order;
    this.comments.push(comment);
    this.comments.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    if (this.comments.length > MAX_COMMENTS) this.comments.shift();
    this.playback.retain(new Set(this.comments.map(c => c.id)));
    if (this.comments.includes(comment)) this.playback.add(comment);
  }

  /**
   * 削除されたコメントと、追放された投稿者のコメントを消す。
   *
   * @param {Object} change
   * @param {string} [change.videoId]   追放した動画の ID。
   * @param {string[]} [change.ids]     YouTube のメッセージ ID。
   * @param {Object[]} [change.authors] 投稿者の { by, before }。before より後の投稿は残す。
   */
  remove({ videoId, ids = [], authors = [] }) {
    for (const id of ids) this.removed.add(youtubeId(id));
    for (const { by, before } of authors) {
      if (!videoId || !by) continue;
      const key = banKey(videoId, by);
      this.banned.set(key, Math.max(before, this.banned.get(key) ?? 0));
    }
    // 追放で消すコメントも、消した ID として覚える。画面が即座に消せるように、直近の削除にする
    const gone = this.drop(c => this.isRemoved(c));
    for (const id of gone) this.removed.add(id);
    // 表示中だったコメントは、画面が即座に消せるように、直近の削除に入れ直す
    const shown = this.playback.selected?.id;
    if (gone.has(shown) && !this.removedIds.includes(shown)) {
      this.removed.delete(shown);
      this.removed.add(shown);
    }
    while (this.removed.size > MAX_REMOVED) this.removed.delete(this.removed.values().next().value);
    while (this.banned.size > MAX_BANNED) this.banned.delete(this.banned.keys().next().value);
    if (gone.size) this.playback.remove(gone);
  }

  /**
   * 削除と追放を確かめられなくなったコメントを、一覧と表示から外す。消した記録には残さず、再び届けば出す。
   *
   * @param {Function} matches 外すコメントを選ぶ。
   */
  discard(matches) {
    const gone = this.drop(matches);
    if (gone.size) this.playback.remove(gone);
  }

  // 一覧から外して、外した ID を返す。固定表示は、件数の上限で一覧から外れた後も対象にする
  drop(matches) {
    const { selected } = this.playback;
    const targets = selected && !this.comments.includes(selected) ? [selected, ...this.comments] : this.comments;
    const gone = new Set(targets.filter(matches).map(c => c.id));
    // 一覧から外してから表示を更新する
    this.comments = this.comments.filter(c => !gone.has(c.id));
    return gone;
  }
}

module.exports = { CommentList };
