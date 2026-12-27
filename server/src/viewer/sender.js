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
      // 実際に送った時刻と回数
      this.sent = [];
      // 未送信の予約。捨てた分は連打制限に数えない
      this.pending = {};
      this.flushTimer = null;
      this.limitTimer = null;
      this.limited = false;
      // 最初の送信の案内がまだ読まれていない間は true
      this.notice = false;
      this.noticed = false;
      this.noticeTimer = null;
    }

    /**
     * @param {string} type 押された種類。
     * @return {boolean} 受け付けた場合は true。
     */
    press(type) {
      if (this.used() >= LIMIT) {
        this.updateLimit();
        return false;
      }
      this.pending[type] = (this.pending[type] || 0) + 1;
      if (this.flushTimer === null) this.flushTimer = this.clock.setTimeout(() => this.flush(), FLUSH_MS);
      this.updateLimit();
      return true;
    }

    // 期間内に送った回数と、これから送る回数の合計
    used() {
      const now = this.clock.now();
      this.sent = this.sent.filter(({ at }) => now - at < WINDOW_MS);
      return this.sent.reduce((total, { count }) => total + count, this.pendingCount());
    }

    pendingCount() {
      return Object.values(this.pending).reduce((total, count) => total + count, 0);
    }

    // 上限に達している間は受け付けない。送った分がある場合は、いちばん古い分が期間を過ぎる時に見直す
    updateLimit() {
      const limited = this.used() >= LIMIT;
      if (this.limitTimer !== null) this.clock.clearTimeout(this.limitTimer);
      this.limitTimer = null;
      if (limited && this.sent.length) {
        this.limitTimer = this.clock.setTimeout(() => {
          this.limitTimer = null;
          this.updateLimit();
        }, this.sent[0].at + WINDOW_MS - this.clock.now());
      }
      if (limited === this.limited) return;
      this.limited = limited;
      this.onChange();
    }

    flush() {
      this.flushTimer = null;
      const count = this.pendingCount();
      const counts = this.pending;
      this.pending = {};
      const delivered = count > 0 && this.send(counts);
      if (delivered) this.sent.push({ at: this.clock.now(), count });
      this.updateLimit();
      if (!delivered || this.noticed) return;
      this.noticed = true;
      this.notice = true;
      this.onChange();
    }

    /**
     * 案内が画面に出ているかを受け取る。出ている時間が5秒続いたら、読まれたとみなして消す。
     * 別の文に隠れた場合は、次に出た時点から数え直す。
     *
     * @param {boolean} shown 画面に出ていれば true。
     */
    noticeShown(shown) {
      if (!shown) {
        if (this.noticeTimer !== null) this.clock.clearTimeout(this.noticeTimer);
        this.noticeTimer = null;
      } else if (this.notice && this.noticeTimer === null) {
        this.noticeTimer = this.clock.setTimeout(() => {
          this.noticeTimer = null;
          this.notice = false;
          this.onChange();
        }, NOTICE_MS);
      }
    }

    // 未送信分を捨てる。後から送り直さない
    discard() {
      if (this.flushTimer !== null) this.clock.clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this.pending = {};
      this.updateLimit();
    }
  };
})();
