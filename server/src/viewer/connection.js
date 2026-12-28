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
  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
  const CHAT_STATUSES = ['disabled', 'none', 'waiting', 'active', 'quota', 'error', 'unavailable', 'ended'];

  // 一覧を捨てる変更
  const CLEAR = () => ({ type: 'chat', reset: true, items: [] });

  /**
   * chatRemove を、一覧の変更にする。受け付ける形は docs/spec.md の「ライブチャット」。
   *
   * @param {Object} message chatRemove。
   * @param {string} videoId 一覧に出している動画。
   * @return {?Object} 一覧の変更。使わない通知は null。
   */
  function removal({ videoId: target, ids, authors, all }, videoId) {
    if (typeof target !== 'string' || !VIDEO_ID.test(target) || target !== videoId) return null;
    if (!Array.isArray(ids) || !Array.isArray(authors) || !['undefined', 'boolean'].includes(typeof all)) return null;
    // 個別に消せない場合は、一覧を捨てる。個別の指定を併せ持つ通知は使わない
    if (all) return ids.length || authors.length ? null : CLEAR();
    return {
      type: 'chatRemove',
      ids: ids.filter((id) => typeof id === 'string'),
      authors: authors.filter((ban) => typeof ban?.by === 'string' && Number.isFinite(ban.before)),
    };
  }

  const isMessage = (item) => ['id', 'name', 'text', 'avatar', 'by'].every((key) => typeof item?.[key] === 'string')
    && Number.isFinite(item.at);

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
     * @param {Function} [options.onChat] 一覧の変更を受け取る（{ type: 'chat' | 'chatRemove', ... }）。
     */
    constructor({ url, WebSocketImpl, clock, random = Math.random, onChange = () => {}, isOnline = () => true, onChat = () => {} }) {
      Object.assign(this, { url, WebSocketImpl, clock, random, onChange, isOnline, onChat });
      // null は、まだ通知が届いていない
      this.chatStatus = null;
      this.closeReason = '';
      // connecting / connected / reconnecting / failed / incompatible / closed / unavailable
      this.phase = 'connecting';
      this.everConnected = false;
      this.enabled = false;
      // null は、まだ通知が届いていない
      this.videoId = null;
      // 今の接続で映像の指定を受け取ったか。再接続の直後は、videoId が切断前の値のことがある
      this.videoConfirmed = false;
      // 一覧に出している動画
      this.chatVideoId = '';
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
      const { phase, everConnected, enabled, videoId, chatStatus, closeReason } = this;
      return { phase, everConnected, enabled, videoId, chatStatus, closeReason };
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

    // 今の接続が開いているか。読むだけで、再接続などは起こさない
    get socketOpen() {
      return this.socket?.readyState === 1;
    }

    // 時刻の飛びでスリープを見つける
    tick() {
      const now = this.clock.wallNow();
      const gap = now - this.lastTick;
      this.lastTick = now;
      if (gap <= SLEEP_GAP_MS) return;
      this.interruptions++;
      this.resume();
    }

    /**
     * 今の回線の状態を読む。切れていれば、通知が届く前でも setOffline() と同じ扱いにする。
     * 接続、送信、記録の消去、再試行を進める前は、必ずこれを通す。
     *
     * @return {boolean} 進めてよければ true。切れているか、通知された切断の復帰の通知がまだなら false。
     */
    checkLine() {
      if (!this.isOnline()) this.setOffline();
      return !this.offline;
    }

    // 回線が切れたら、接続と待機を捨てる。戻るまで試行しない
    setOffline() {
      this.offline = true;
      this.interruptions++;
      if (this.stopped) return;
      this.discard();
      this.update('reconnecting');
    }

    // 回線が戻った通知。再試行を使い切って止まった場合（failed）は、切断の通知が無くても1回だけ試す。
    // ほかの理由（配信終了、非互換、使えない URL）で止まった場合は動かさない
    setOnline() {
      const exhausted = this.phase === 'failed';
      if (!this.offline && !exhausted) return;
      this.offline = false;
      // 通知を処理する前にまた切れていた場合は、次の通知を待つ
      if (!this.checkLine()) return;
      if (exhausted) this.stopped = false;
      if (this.stopped) return;
      if (this.unattempted) {
        this.update('connecting');
        this.open();
        return;
      }
      // 回数を使い切る直前や、使い切った後でも、戻ったら1回は試す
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

    // 再接続をやめる。削除と追放をすべて受け取れた場合（roomClosed）のほかは、確かめられない一覧を残さない
    end(phase, { complete = false } = {}) {
      this.stopped = true;
      this.discard();
      if (!complete) this.onChat(CLEAR());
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
      this.unattempted = !this.checkLine();
      if (this.unattempted) {
        this.update('reconnecting');
        return;
      }
      // ここより前の時刻の飛びは、この接続とは関係が無い。後の tick() で数えると、始めたばかりの接続を捨てる
      this.lastTick = this.clock.wallNow();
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
      this.videoConfirmed = false;
      this.attemptDeadline = this.clock.now() + CONNECT_TIMEOUT_MS;
      this.setTimer('attempt', CONNECT_TIMEOUT_MS, () => this.lost());
      socket.addEventListener('message', (event) => {
        if (current()) this.receive(event.data);
      });
      socket.addEventListener('close', (event) => {
        if (!current()) return;
        if (event.code === 4000) {
          this.closeReason ||= event.reason || '';
          this.end('closed');
        }
        else if (event.code === 4404) this.end(this.everConnected ? 'closed' : 'unavailable');
        else if ([4400, 1008, 1009].includes(event.code)) this.end('incompatible');
        else this.lost();
      });
    }

    // 切れた、または試行に失敗した。上限内なら次の試行を予約する
    lost({ immediately = false } = {}) {
      this.discard();
      // 回線が切れている間は、再試行を予約も加算もしない。戻ったら setOnline() が接続する
      if (!this.checkLine()) {
        this.update('reconnecting');
        return;
      }
      if (this.retries >= MAX_RETRIES) {
        this.end('failed');
        return;
      }
      this.update('reconnecting');
      const retry = () => {
        // 回数を加える前に確かめる
        if (!this.checkLine()) return;
        if (this.retries >= MAX_RETRIES) {
          this.end('failed');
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
        this.videoConfirmed = true;
        this.update();
      } else if (message?.type === 'chatStatus' && CHAT_STATUSES.includes(message.status)) {
        this.chatStatus = message.status;
        this.update();
      } else if (message?.type === 'chat' && Array.isArray(message.items)) {
        if (typeof message.videoId === 'string') this.chatVideoId = message.videoId;
        this.onChat({ type: 'chat', reset: message.reset === true, items: message.items.filter(isMessage) });
      } else if (message?.type === 'chatRemove') {
        const change = removal(message, this.chatVideoId);
        if (change) this.onChat(change);
      } else if (message?.type === 'roomClosed') {
        this.closeReason = typeof message.reason === 'string' ? message.reason : '';
        this.end('closed', { complete: true });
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
        const continued = this.checkLine() && interruptions === this.interruptions
          && this.clock.now() - since <= STABLE_MS + STABLE_LATE_MS;
        if (continued) this.retries = 0;
      });
      this.update('connected');
    }

    /**
     * 今の接続が使えるか。スリープと回線の切断は、通知やタイマーより先にここで確かめる。
     *
     * @return {boolean} 使える場合は true。今の接続を捨てた場合は、新しい接続の状態にかかわらず false。
     */
    checkConnection() {
      const { generation } = this;
      this.tick();
      return generation === this.generation && this.checkLine()
        && this.phase === 'connected' && this.socketOpen;
    }

    /**
     * 今リアクションを受け付けて送れるか。
     *
     * @return {boolean} 送れる場合は true。
     */
    canSendReaction() {
      return this.checkConnection() && this.enabled;
    }

    /**
     * リアクションを送れる場合だけ送る。
     *
     * @param {Object} message 送る内容。
     * @return {boolean} 送った場合は true。
     */
    send(message) {
      if (!this.canSendReaction()) return false;
      this.socket.send(JSON.stringify(message));
      return true;
    }
  };
})();
