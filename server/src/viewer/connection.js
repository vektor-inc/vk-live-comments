// 中継サーバーとの接続と再接続。取り決めは docs/spec.md の「中継サーバー」
(() => {
  const CONNECT_TIMEOUT_MS = 10000;
  const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
  const MAX_RETRY_DELAY_MS = 30000;
  const MAX_RETRIES = 10;
  const STABLE_MS = 60000;
  // 60秒のタイマーがこれより遅れた場合は、途中で止まっていたとみなす
  const STABLE_LATE_MS = 5000;
  const TICK_MS = 3000;
  // 時刻がこれ以上飛んだらスリープとみなす。裏のタブはタイマーが約1分間隔になるため、それより長くする
  const SLEEP_GAP_MS = 75000;

  window.ViewerConnection = class ViewerConnection {
    /**
     * @param {Object} options
     * @param {string} options.url 接続先。
     * @param {Function} options.WebSocketImpl WebSocket。
     * @param {Object} options.clock now（端末の時刻の補正に影響されない経過時間）、wallNow（端末の時刻。
     *   スリープの検知だけに使う）、setTimeout、clearTimeout。
     * @param {Function} [options.isOnline] 回線がつながっていれば true を返す。
     * @param {Function} [options.random] 0 以上 1 未満の乱数。
     * @param {Function} [options.onChange] 状態が変わったときに呼ぶ。
     */
    constructor({ url, WebSocketImpl, clock, random = Math.random, onChange = () => {}, isOnline = () => true }) {
      Object.assign(this, { url, WebSocketImpl, clock, random, onChange, isOnline });
      // connecting / connected / reconnecting / failed / incompatible / closed / unavailable
      this.phase = 'connecting';
      this.everConnected = false;
      this.enabled = false;
      // null は、まだ通知が届いていない
      this.videoId = null;
      this.retries = 0;
      this.generation = 0;
      this.interruptions = 0;
      this.offline = false;
      // 回線待ちで、まだ始めていない接続（最初と利用者の操作）。再試行に数えない
      this.unattempted = false;
      this.stopped = false;
      this.socket = null;
      this.timers = {};
    }

    get state() {
      return { phase: this.phase, everConnected: this.everConnected, enabled: this.enabled, videoId: this.videoId };
    }

    start({ online = true } = {}) {
      this.offline = !online;
      this.lastTick = this.clock.wallNow();
      const loop = () => {
        this.clock.setTimeout(loop, TICK_MS);
        this.tick();
      };
      this.clock.setTimeout(loop, TICK_MS);
      this.open();
    }

    update(phase = this.phase) {
      this.phase = phase;
      this.onChange(this.state);
    }

    // 時刻の飛びでスリープを見つける
    tick() {
      const now = this.clock.wallNow();
      const gap = now - this.lastTick;
      this.lastTick = now;
      if (gap <= SLEEP_GAP_MS) return;
      this.interruptions++;
      if (!this.offline) this.resume();
    }

    // 回線が切れたら、接続と待機を捨てる。戻るまで試行しない
    setOffline() {
      this.offline = true;
      this.interruptions++;
      if (this.stopped) return;
      this.discard();
      this.update('reconnecting');
    }

    setOnline() {
      if (!this.offline) return;
      this.offline = false;
      if (this.unattempted && !this.stopped) {
        this.update('connecting');
        this.open();
        return;
      }
      // 回数を使い切る直前に回線が切れた場合も、戻ったら1回は試す
      this.retries = Math.min(this.retries, MAX_RETRIES - 1);
      this.resume();
    }

    // 復帰したら、今の接続や試行、待機を捨てて待たずに接続し直す
    resume() {
      if (!this.stopped) this.lost({ immediately: true });
    }

    // スリープを挟んで期限が来たタイマーは、復帰の処理に任せる
    setTimer(name, ms, action) {
      this.clearTimer(name);
      this.timers[name] = this.clock.setTimeout(() => {
        const { generation } = this;
        this.tick();
        if (generation === this.generation) action();
      }, ms);
    }

    clearTimer(name) {
      if (this.timers[name] !== undefined) this.clock.clearTimeout(this.timers[name]);
      delete this.timers[name];
    }

    // 今の接続と待機を捨てる。世代を進めるので、捨てた接続からの通知は無視される
    discard() {
      this.generation++;
      for (const name of Object.keys(this.timers)) this.clearTimer(name);
      const { socket } = this;
      this.socket = null;
      socket?.close(1000);
    }

    // 再接続をやめる
    end(phase) {
      this.stopped = true;
      this.discard();
      this.update(phase);
    }

    // 利用者の操作。記録を消して、最初の接続としてすぐに接続する
    reconnect() {
      this.stopped = false;
      this.retries = 0;
      this.discard();
      this.update('connecting');
      this.open();
    }

    open() {
      this.unattempted = this.offline;
      if (this.offline) {
        this.update('reconnecting');
        return;
      }
      const { generation } = this;
      const current = () => generation === this.generation;
      let socket;
      try {
        socket = new this.WebSocketImpl(this.url);
      } catch {
        this.lost();
        return;
      }
      this.socket = socket;
      this.live = false;
      this.attemptDeadline = this.clock.now() + CONNECT_TIMEOUT_MS;
      this.setTimer('attempt', CONNECT_TIMEOUT_MS, () => this.lost());
      socket.addEventListener('message', (event) => {
        if (current()) this.receive(event.data);
      });
      socket.addEventListener('close', (event) => {
        if (!current()) return;
        if (event.code === 4000) this.end('closed');
        else if (event.code === 4404) this.end(this.everConnected ? 'closed' : 'unavailable');
        else if ([4400, 1008, 1009].includes(event.code)) this.end('incompatible');
        else this.lost();
      });
    }

    // 切れた、または試行に失敗した。上限内なら次の試行を予約する
    lost({ immediately = false } = {}) {
      this.discard();
      // 回線が切れている間は、再試行を予約も加算もしない。戻ったら setOnline() が接続する
      if (this.offline) {
        this.update('reconnecting');
        return;
      }
      if (this.retries >= MAX_RETRIES) {
        this.giveUp();
        return;
      }
      this.update('reconnecting');
      const retry = () => {
        if (this.retries >= MAX_RETRIES) {
          this.giveUp();
          return;
        }
        this.retries++;
        this.open();
      };
      if (immediately) {
        retry();
        return;
      }
      // 待ち時間は回数で決め、50〜100%の乱数にする
      const base = RETRY_DELAYS_MS[this.retries] ?? MAX_RETRY_DELAY_MS;
      this.setTimer('retry', Math.round(base * (0.5 + this.random() * 0.5)), retry);
    }

    // 再試行の上限に達した。切断や期限切れを回線断の通知より先に処理した場合は、回線が戻るのを待つ
    giveUp() {
      if (this.isOnline()) this.end('failed');
      else this.setOffline();
    }

    receive(data) {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (message?.type === 'reactionsEnabled' && typeof message.enabled === 'boolean') {
        // 打ち切りのタイマーが遅れていても、期限を過ぎた応答では成功にしない
        if (!this.live && this.clock.now() >= this.attemptDeadline) {
          this.lost();
          return;
        }
        this.enabled = message.enabled;
        // 最初の受け付け状態が届いた時点で、接続の成功とする
        if (this.live) this.update();
        else this.succeed();
      } else if (message?.type === 'video' && /^(?:[A-Za-z0-9_-]{11})?$/.test(message.videoId)) {
        this.videoId = message.videoId;
        this.update();
      } else if (message?.type === 'roomClosed') {
        this.end('closed');
      }
    }

    // 60秒続いたら、再試行の記録を消す
    succeed() {
      this.live = true;
      this.everConnected = true;
      this.clearTimer('attempt');
      const since = this.clock.now();
      const { interruptions } = this;
      this.setTimer('stable', STABLE_MS, () => {
        const continued = !this.offline && interruptions === this.interruptions
          && this.clock.now() - since <= STABLE_MS + STABLE_LATE_MS;
        if (continued) this.retries = 0;
      });
      this.update('connected');
    }

    /**
     * 接続中だけ送る。
     *
     * @param {Object} message 送る内容。
     * @return {boolean} 送った場合は true。
     */
    send(message) {
      if (this.offline || this.phase !== 'connected' || this.socket?.readyState !== 1) return false;
      this.socket.send(JSON.stringify(message));
      return true;
    }
  };
})();
