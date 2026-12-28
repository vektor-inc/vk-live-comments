const { validDelay } = require('./preferences.cjs');

// 表示を終えた直後で、画面に残っていることがあるコメントとして覚える数
const MAX_RECENT = 10;

// コメントを区別する値。動画があるものは、動画とコメント ID の組。画面側（comment-transition.js）と同じ形にする
const commentKey = ({ videoId, id }) => (videoId ? `${videoId}\n${id}` : id);

class CommentPlayback {
  constructor({ onChange, now = Date.now, schedule = setTimeout, cancel = clearTimeout, delaySeconds = 10 }) {
    Object.assign(this, { onChange, now, schedule, cancel });
    this.comments = new Map();
    this.enabled = true;
    this.selected = null;
    this.recent = [];
    this.expiresAt = null;
    this.delayMs = (validDelay(delaySeconds) ? delaySeconds : 10) * 1000;
    this.holdMs = 10000;
  }

  get settings() {
    return { enabled: this.enabled, delayMs: this.delayMs, holdMs: this.holdMs, manualHold: Boolean(this.selected && this.expiresAt === null) };
  }

  /**
   * @param {Object} comment 追加するコメント。
   * @param {Object} [kept] 一度外したコメントに、配信者がしていた指定（{ blocked, shown, manual }）。
   */
  add(comment, { blocked = false, shown = false, manual = false } = {}) {
    comment.key = commentKey(comment);
    comment.blocked = blocked;
    comment.hasBeenDisplayed = shown;
    if (blocked) comment.displayStatus = 'blocked';
    else if (shown) comment.displayStatus = 'displayed';
    else comment.displayStatus = this.enabled && !manual ? 'pending' : 'manual';
    comment.reviewStartedAt = this.now();
    comment.readyAt = comment.reviewStartedAt + this.delayMs;
    this.comments.set(comment.key, comment);
    this.tick();
  }

  retain(keys) {
    for (const key of this.comments.keys()) if (!keys.has(key)) this.comments.delete(key);
  }

  // 削除されたコメントは、表示中でもすぐに消す
  remove(comments) {
    const gone = new Set(comments);
    for (const comment of gone) if (this.comments.get(comment.key) === comment) this.comments.delete(comment.key);
    this.recent = this.recent.filter(comment => !gone.has(comment));
    if (gone.has(this.selected)) {
      this.selected = null;
      this.expiresAt = null;
    }
    this.tick();
  }

  setDelaySeconds(seconds) {
    if (!validDelay(seconds)) throw new Error('待ち時間は0〜300秒の整数で入力してください。');
    this.delayMs = seconds * 1000;
    for (const comment of this.comments.values()) {
      if (comment.displayStatus === 'pending') comment.readyAt = comment.reviewStartedAt + this.delayMs;
    }
    this.tick();
  }

  finishCurrent() {
    if (this.selected) {
      this.selected.displayStatus = this.selected.blocked ? 'blocked' : 'displayed';
      this.recent = [...this.recent, this.selected].slice(-MAX_RECENT);
    }
    this.selected = null;
    this.expiresAt = null;
  }

  tick() {
    this.cancel(this.timer);
    const now = this.now();
    if (this.expiresAt !== null && now >= this.expiresAt) this.finishCurrent();
    const pending = [...this.comments.values()].filter(c => !c.blocked && c.displayStatus === 'pending');
    if (this.enabled && !this.selected) {
      const next = pending.find(c => c.readyAt <= now);
      if (next) {
        next.displayStatus = 'showing';
        next.hasBeenDisplayed = true;
        this.selected = next;
        this.expiresAt = now + this.holdMs;
      }
    }
    if (this.enabled) {
      const deadline = this.expiresAt ?? (!this.selected && pending.length ? Math.min(...pending.map(c => c.readyAt)) : null);
      if (deadline !== null) this.timer = this.schedule(() => this.tick(), Math.max(1, deadline - now));
    }
    this.onChange();
  }

  setEnabled(enabled) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    // 停止中に溜まったコメントを、再開時にまとめて配信へ出さない。
    for (const comment of this.comments.values()) {
      if (comment.displayStatus === 'pending') comment.displayStatus = 'manual';
    }
    if (!enabled) this.expiresAt = null;
    else if (this.selected) this.expiresAt = this.now() + this.holdMs;
    this.tick();
  }

  select(key) {
    const comment = this.comments.get(key);
    if (!comment || comment.blocked) return;
    if (this.selected?.key === key) {
      this.hide();
      return;
    }
    this.finishCurrent();
    this.selected = comment;
    comment.displayStatus = 'showing';
    comment.hasBeenDisplayed = true;
    // 手動で選んだコメントは、明示的に消すまで固定する。
    this.tick();
  }

  hide() {
    this.finishCurrent();
    this.enabled = false;
    for (const comment of this.comments.values()) if (comment.displayStatus === 'pending') comment.displayStatus = 'manual';
    this.tick();
  }

  setBlocked(key, blocked) {
    const comment = this.comments.get(key);
    if (!comment || comment.blocked === blocked) return;
    comment.blocked = blocked;
    if (blocked) {
      if (this.selected?.key === key) this.finishCurrent();
      comment.displayStatus = 'blocked';
    } else {
      comment.displayStatus = comment.hasBeenDisplayed ? 'displayed' : this.enabled ? 'pending' : 'manual';
      comment.reviewStartedAt = this.now();
      comment.readyAt = comment.reviewStartedAt + this.delayMs;
    }
    this.tick();
  }

  dispose() { this.cancel(this.timer); }
}

module.exports = { CommentPlayback, commentKey };
