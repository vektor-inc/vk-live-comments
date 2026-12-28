const { validDelay } = require('./preferences.cjs');

// 表示を終えた直後で、画面に残っていることがあるコメントとして覚える数
const MAX_RECENT = 10;
// 一覧に無いコメントの指定を覚えておく数
const MAX_KEPT = 2000;

// コメントを区別する値。動画があるものは、動画とコメント ID の組。画面側（comment-transition.js）と同じ形にする
const commentKey = ({ videoId, id }) => (videoId ? `${videoId}\n${id}` : id);

class CommentPlayback {
  constructor({ onChange, now = Date.now, schedule = setTimeout, cancel = clearTimeout, delaySeconds = 10 }) {
    Object.assign(this, { onChange, now, schedule, cancel });
    this.comments = new Map();
    // 配信者の指定（{ blocked, shown, manual }）。コメントの組ごとに1つだけ持ち、読むのも書くのもここにする
    this.records = new Map();
    this.enabled = true;
    this.selected = null;
    this.recent = [];
    this.expiresAt = null;
    // 削除と追放の続きを待っていて、新しいコメントを自動で出さない状態。1件の表示とチャットストリームで使う
    this.held = false;
    this.delayMs = (validDelay(delaySeconds) ? delaySeconds : 10) * 1000;
    this.holdMs = 10000;
  }

  get settings() {
    return { enabled: this.enabled, delayMs: this.delayMs, holdMs: this.holdMs, manualHold: Boolean(this.selected && this.expiresAt === null) };
  }

  /**
   * @param {Object} comment   追加するコメント。blocked・hasBeenDisplayed・displayStatus は、指定の記録を読む。
   * @param {Object} [dropped] 件数の上限で、同時に一覧から外れるコメント。
   */
  add(comment, dropped) {
    comment.key = commentKey(comment);
    const record = this.records.get(comment.key) ?? { blocked: false, shown: false, manual: false };
    // 自動表示を止めている間に届いたコメントは、再開しても自動では出さない
    if (!this.enabled && !record.shown) record.manual = true;
    // 削除と追放に当たる記録を、一覧から外れた後も選べるようにする
    Object.assign(record, { videoId: comment.videoId, authorKey: comment.authorKey, timestamp: comment.timestamp });
    this.records.set(comment.key, record);
    const view = get => ({ get, enumerable: true, configurable: true });
    Object.defineProperties(comment, {
      blocked: view(() => record.blocked),
      hasBeenDisplayed: view(() => record.shown),
      displayStatus: view(() => this.statusOf(comment.key, record)),
    });
    comment.reviewStartedAt = this.now();
    comment.readyAt = comment.reviewStartedAt + this.delayMs;
    this.comments.set(comment.key, comment);
    if (dropped) this.leave(dropped.key);
    this.trim();
    this.tick();
  }

  // 一覧に無い記録を、上限まで忘れる
  trim() {
    while (this.records.size - this.comments.size > MAX_KEPT) this.records.delete(this.forgettable());
  }

  statusOf(key, { blocked, shown, manual }) {
    if (blocked) return 'blocked';
    if (this.selected?.key === key) return 'showing';
    if (shown) return 'displayed';
    return manual ? 'manual' : 'pending';
  }

  // 一覧から外れた。指定があるコメントは、届き直した時のために記録を残し、忘れる順の最後にする
  leave(key) {
    this.comments.delete(key);
    const record = this.records.get(key);
    if (!record) return;
    this.records.delete(key);
    if (record.blocked || record.shown || record.manual) this.records.set(key, record);
  }

  // 一覧に無い記録のうち、忘れるもの。配信に出さないと指定していないものから選ぶ
  forgettable() {
    let blockedKey;
    for (const [key, { blocked }] of this.records) {
      if (this.comments.has(key)) continue;
      if (!blocked) return key;
      blockedKey ??= key;
    }
    return blockedKey;
  }

  // 個別に削除・追放されたコメントの指定は忘れる。isDeleted は、キーと記録を受け取る
  forget(isDeleted) {
    for (const [key, record] of this.records) if (isDeleted(key, record)) this.records.delete(key);
  }

  // 削除されたコメントは、表示中でもすぐに消す
  remove(comments) {
    const gone = new Set(comments);
    for (const comment of gone) if (this.comments.get(comment.key) === comment) this.leave(comment.key);
    this.trim();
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
    const free = !this.selected && !this.held;
    if (this.enabled && free) {
      const next = pending.find(c => c.readyAt <= now);
      if (next) {
        this.records.get(next.key).shown = true;
        this.selected = next;
        this.expiresAt = now + this.holdMs;
      }
    }
    if (this.enabled) {
      const deadline = this.expiresAt
        ?? (!this.selected && !this.held && pending.length ? Math.min(...pending.map(c => c.readyAt)) : null);
      if (deadline !== null) this.timer = this.schedule(() => this.tick(), Math.max(1, deadline - now));
    }
    this.onChange();
  }

  // 新しいコメントを自動で出さない状態を切り替える。表示中のコメントと、手動の操作はそのまま
  hold(held) {
    if (held === this.held) return;
    this.held = held;
    // 待ち始めは画面に知らせない。続けて反映する削除と追放が知らせる（反映前の一覧を配信へ出し直さない）
    if (!held) this.tick();
  }

  setEnabled(enabled) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    // 停止中に溜まったコメントを、再開時にまとめて配信へ出さない。
    this.holdPending();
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
    this.records.get(key).shown = true;
    // 手動で選んだコメントは、明示的に消すまで固定する。
    this.tick();
  }

  hide() {
    this.finishCurrent();
    this.enabled = false;
    this.holdPending();
    this.tick();
  }

  // 表示を待つコメントを、自動では出さないようにする
  holdPending() {
    for (const { key, displayStatus } of this.comments.values()) {
      if (displayStatus === 'pending') this.records.get(key).manual = true;
    }
  }

  setBlocked(key, blocked) {
    const comment = this.comments.get(key);
    if (!comment || comment.blocked === blocked) return;
    const record = this.records.get(key);
    record.blocked = blocked;
    if (blocked) {
      if (this.selected?.key === key) this.finishCurrent();
    } else {
      record.manual = !this.enabled && !record.shown;
      comment.reviewStartedAt = this.now();
      comment.readyAt = comment.reviewStartedAt + this.delayMs;
    }
    this.tick();
  }

  dispose() { this.cancel(this.timer); }
}

module.exports = { CommentPlayback, commentKey };
