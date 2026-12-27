// 押されたリアクションをまとめて送り、連打を制限する
(() => {
  const FLUSH_MS = 500;
  // 中継サーバーの制限（5秒で10回）を超えないよう、少し長い期間で数える
  const WINDOW_MS = 5500;
  const LIMIT = 10;
  const NOTICE_MS = 5000;

  window.ReactionSender = class ReactionSender {
    /**
     * @param {Object} options
     * @param {Object} options.clock now、setTimeout、clearTimeout。
     * @param {Function} options.send 種類ごとの回数を送り、送れたら true を返す。
     * @param {Function} [options.onChange] 制限や案内の状態が変わったときに呼ぶ。
     */
    constructor({ clock, send, onChange = () => {} }) {
      Object.assign(this, { clock, send, onChange });
      this.presses = [];
      this.pending = {};
      this.flushTimer = null;
      this.limited = false;
      // 最初に送ったことの案内を出している間は true
      this.notice = false;
      this.noticed = false;
    }

    /**
     * @param {string} type 押された種類。
     * @return {boolean} 受け付けた場合は true。
     */
    press(type) {
      if (this.limited) return false;
      const now = this.clock.now();
      this.presses = this.presses.filter((at) => now - at < WINDOW_MS);
      this.presses.push(now);
      this.pending[type] = (this.pending[type] || 0) + 1;
      if (this.flushTimer === null) this.flushTimer = this.clock.setTimeout(() => this.flush(), FLUSH_MS);
      if (this.presses.length >= LIMIT) this.limit(this.presses[0] + WINDOW_MS - now);
      return true;
    }

    // いちばん古い1回が期間を過ぎるまで、受け付けない
    limit(ms) {
      this.limited = true;
      this.clock.setTimeout(() => {
        this.limited = false;
        this.onChange();
      }, ms);
      this.onChange();
    }

    flush() {
      this.flushTimer = null;
      const counts = this.pending;
      this.pending = {};
      if (!Object.keys(counts).length || !this.send(counts) || this.noticed) return;
      this.noticed = true;
      this.notice = true;
      this.clock.setTimeout(() => {
        this.notice = false;
        this.onChange();
      }, NOTICE_MS);
      this.onChange();
    }

    // 未送信分を捨てる。後から送り直さない
    discard() {
      if (this.flushTimer !== null) this.clock.clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this.pending = {};
    }
  };
})();
