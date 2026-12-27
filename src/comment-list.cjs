// 一覧のコメントと、削除・追放の反映
const MAX_COMMENTS = 500;
const MAX_REMOVED = 2000;
const MAX_BANNED = 200;
// 画面の表示を即座に消すために知らせる、直近の削除の数
const RECENT_REMOVED = 100;

const youtubeId = id => `youtube:${id}`;
// 削除と追放は、動画と組で持つ。画面側（comment-transition.js）の commentKey と同じ形にする
const inVideo = (videoId, value) => `${videoId || ''}\n${value}`;
const commentKey = ({ videoId, id }) => inVideo(videoId, id);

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
  }

  // 画面が即座に消すコメント（動画とコメント ID の組）
  get removedKeys() {
    return [...this.removed].slice(-RECENT_REMOVED);
  }

  isRemoved({ id, videoId, authorKey, timestamp }) {
    return this.removed.has(commentKey({ videoId, id })) || Date.parse(timestamp) <= this.banned.get(inVideo(videoId, authorKey));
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
   * 削除の通知を反映する。
   *
   * @param {Object} change { videoId, ids, authors, all } か { scope: 'room', videoIds }。
   *   all と scope は個別に消せないため、取得元を問わず、その動画のコメントを外す。
   */
  apply(change) {
    if (change.scope === 'room') this.discard(c => change.videoIds.includes(c.videoId));
    else if (change.all) this.discard(c => c.videoId === change.videoId);
    else this.remove(change);
  }

  /**
   * 削除されたコメントと、追放された投稿者のコメントを消す。
   *
   * @param {Object} change
   * @param {string} change.videoId     削除と追放をした動画の ID。無い場合は何もしない。
   * @param {string[]} [change.ids]     YouTube のメッセージ ID。
   * @param {Object[]} [change.authors] 投稿者の { by, before }。before より後の投稿は残す。
   */
  remove({ videoId, ids = [], authors = [] }) {
    if (!videoId) return;
    for (const id of ids) this.removed.add(inVideo(videoId, youtubeId(id)));
    for (const { by, before } of authors) {
      if (!by) continue;
      const key = inVideo(videoId, by);
      this.banned.set(key, Math.max(before, this.banned.get(key) ?? 0));
    }
    // 追放で消すコメントも、消した記録に入れる。画面が即座に消せるように、直近の削除にする
    const shown = this.playback.selected;
    const gone = this.drop(c => this.isRemoved(c));
    for (const comment of gone) this.removed.add(commentKey(comment));
    // 表示中だったコメントは、画面が即座に消せるように、直近の削除に入れ直す
    if (gone.includes(shown) && !this.removedKeys.includes(commentKey(shown))) {
      this.removed.delete(commentKey(shown));
      this.removed.add(commentKey(shown));
    }
    while (this.removed.size > MAX_REMOVED) this.removed.delete(this.removed.values().next().value);
    while (this.banned.size > MAX_BANNED) this.banned.delete(this.banned.keys().next().value);
    if (gone.length) this.playback.remove(new Set(gone.map(c => c.id)));
  }

  /**
   * 削除と追放を確かめられなくなったコメントを、一覧と表示から外す。消した記録には残さず、再び届けば出す。
   *
   * @param {Function} matches 外すコメントを選ぶ。
   */
  discard(matches) {
    const gone = this.drop(matches);
    if (gone.length) this.playback.remove(new Set(gone.map(c => c.id)));
  }

  // 一覧から外して、外したコメントを返す。固定表示は、件数の上限で一覧から外れた後も対象にする
  drop(matches) {
    const { selected } = this.playback;
    const targets = selected && !this.comments.includes(selected) ? [selected, ...this.comments] : this.comments;
    const gone = targets.filter(matches);
    // 一覧から外してから表示を更新する
    this.comments = this.comments.filter(c => !gone.includes(c));
    return gone;
  }
}

module.exports = { CommentList };
