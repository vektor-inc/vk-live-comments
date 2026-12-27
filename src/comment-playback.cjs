const { validDelay } = require('./preferences.cjs');

class CommentPlayback {
  constructor({ onChange, now = Date.now, schedule = setTimeout, cancel = clearTimeout, delaySeconds = 10 }) {
    Object.assign(this, { onChange, now, schedule, cancel });
    this.comments = new Map();
    this.enabled = true;
    this.selected = null;
    this.expiresAt = null;
    this.delayMs = (validDelay(delaySeconds) ? delaySeconds : 10) * 1000;
    this.holdMs = 10000;
  }

  get settings() {
    return { enabled: this.enabled, delayMs: this.delayMs, holdMs: this.holdMs, manualHold: Boolean(this.selected && this.expiresAt === null) };
  }

  add(comment) {
    comment.blocked = false;
    comment.displayStatus = this.enabled ? 'pending' : 'manual';
    comment.reviewStartedAt = this.now();
    comment.readyAt = comment.reviewStartedAt + this.delayMs;
    comment.hasBeenDisplayed = false;
    this.comments.set(comment.id, comment);
    this.tick();
  }

  retain(ids) {
    for (const id of this.comments.keys()) if (!ids.has(id)) this.comments.delete(id);
  }

  // 削除されたコメントは、表示中でもすぐに消す
  remove(ids) {
    for (const id of ids) this.comments.delete(id);
    if (this.selected && ids.has(this.selected.id)) {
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
    if (this.selected) this.selected.displayStatus = this.selected.blocked ? 'blocked' : 'displayed';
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

  select(id) {
    const comment = this.comments.get(id);
    if (!comment || comment.blocked) return;
    if (this.selected?.id === id) {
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

  setBlocked(id, blocked) {
    const comment = this.comments.get(id);
    if (!comment || comment.blocked === blocked) return;
    comment.blocked = blocked;
    if (blocked) {
      if (this.selected?.id === id) this.finishCurrent();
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

module.exports = { CommentPlayback };
