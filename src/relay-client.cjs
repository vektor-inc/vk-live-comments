const { validViewerUrl } = require('./relay-url.cjs');

const REACTION_TYPES = ['heart', 'clap', 'surprised', 'cracker', 'hundred'];
const MAX_REACTIONS = 24;
const CONNECT_TIMEOUT_MS = 10000;
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
const MAX_RETRY_DELAY_MS = 30000;
const RETRY_LIMIT_MS = 30 * 60 * 1000;
const STABLE_MS = 60000;
// 2つの時計の差がこれ以上なら、間にスリープがあったとみなす
const SLEEP_GAP_MS = 5000;
const MAX_MESSAGE_LENGTH = 4096;
const OPEN = 1;
const PROBE_INTERVAL_MS = 30000;
const REPLY_TIMEOUT_MS = 10000;
// 生存確認に使う、どの部屋でもない ID。部屋にいれば already_in_room、いなければ room_not_found が返るだけで何も変わらない
const PROBE_MESSAGE = Object.freeze({ type: 'joinRoom', roomId: 'relay-alive-probe-0000' });
const PROBE_ERRORS = ['already_in_room', 'room_not_found'];

const INCOMPATIBLE = '中継サーバーに接続できませんでした。アプリと中継サーバーのバージョンを確認してください。';
// 再接続しない切断コードと、表示する理由
const FATAL_CLOSE = {
  4401: '接続キーが違います。中継サーバーに設定したキーを入力して、再接続してください。',
  4409: '同じ配信への別の接続に置き換えられました。この Mac で続ける場合は再接続してください。',
  4400: INCOMPATIBLE,
  1008: INCOMPATIBLE,
  1009: INCOMPATIBLE,
};

/**
 * 届いた回数を、表示できる種類と数だけにする。
 *
 * @param {*} counts 中継サーバーから届いた値。
 * @return {Object|null} 種類ごとの回数（各 24 まで）。表示するものが無ければ null。
 */
function reactionCounts(counts) {
  if (!counts || typeof counts !== 'object') return null;
  const result = {};
  for (const type of REACTION_TYPES) {
    const count = Object.hasOwn(counts, type) ? counts[type] : 0;
    if (Number.isInteger(count) && count > 0) result[type] = Math.min(count, MAX_REACTIONS);
  }
  return Object.keys(result).length ? result : null;
}

/**
 * 中継サーバーへの配信者の接続を管理する。取り決めは docs/spec.md の「中継サーバー」。
 */
class RelayClient {
  /**
   * @param {Object} options
   * @param {Function} options.WebSocketImpl headers を指定できる WebSocket。
   * @param {Object} options.clock now（スリープ中も進む経過時間）、awakeNow（スリープ中は止まる経過時間）、setTimeout、clearTimeout。
   * @param {Function} [options.random] 0 以上 1 未満の乱数。
   * @param {Function} [options.onStatus] 状態が変わったときに呼ぶ。
   * @param {Function} [options.onReactions] 種類ごとの回数を受け取る。
   * @param {boolean} [options.reactionsEnabled] 保存してある表示の設定。
   * @param {number} [options.probeIntervalMs] 生存確認を送る間隔。
   * @param {number} [options.replyTimeoutMs] 応答を待つ時間。
   */
  constructor({ WebSocketImpl, clock, random = Math.random, onStatus = () => {}, onReactions = () => {}, reactionsEnabled = true, probeIntervalMs = PROBE_INTERVAL_MS, replyTimeoutMs = REPLY_TIMEOUT_MS }) {
    Object.assign(this, { WebSocketImpl, clock, random, onStatus, onReactions, reactionsEnabled, probeIntervalMs, replyTimeoutMs });
    this.generation = 0;
    this.socket = null;
    this.endpoint = null;
    this.key = null;
    this.roomId = null;
    this.suspended = false;
    this.timers = {};
    this.resetRecord();
    this.resetSession();
    this.phase = 'idle';
    this.message = '接続すると、視聴者向けの公開 URL を表示します。';
  }

  get status() {
    return {
      phase: this.phase,
      message: this.message,
      viewerUrl: this.viewerUrl,
      canCreateRoom: this.phase === 'connected' && !this.inRoom && !this.pending,
    };
  }

  resetRecord() {
    this.retryStartedAt = null;
    this.retries = 0;
  }

  resetSession() {
    this.authenticated = false;
    this.inRoom = false;
    this.pending = null;
    this.probes = 0;
    this.viewerUrl = '';
  }

  update(phase, message) {
    this.phase = phase;
    this.message = message;
    this.onStatus(this.status);
  }

  setTimer(name, ms, action) {
    this.clearTimer(name);
    this.timers[name] = this.clock.setTimeout(action, ms);
  }

  clearTimer(name) {
    if (this.timers[name] !== undefined) this.clock.clearTimeout(this.timers[name]);
    delete this.timers[name];
  }

  // 今の接続と待機を捨てる。世代を進めるので、捨てた接続からの通知は無視される
  discard() {
    this.generation++;
    for (const name of Object.keys(this.timers)) this.clearTimer(name);
    const socket = this.socket;
    this.socket = null;
    try { socket?.close(1000); } catch { /* 閉じられない接続も、世代が違うので影響しない */ }
  }

  // 利用者の操作で始める接続。記録を消してすぐに接続する
  connect({ endpoint, key }) {
    this.discard();
    if (endpoint !== this.endpoint) this.roomId = null;
    this.endpoint = endpoint;
    this.key = key;
    this.resetRecord();
    this.resetSession();
    this.update('connecting', '中継サーバーに接続しています…');
    this.open({ createRoom: true });
  }

  // 再接続をやめる。roomId は残すので、次の接続で同じ部屋へ戻れる
  stop(phase, message) {
    this.discard();
    this.key = null;
    this.resetSession();
    this.update(phase, message);
  }

  disconnect() {
    this.stop('idle', '切断しました。30分以内に接続し直すと、同じ公開 URL を使えます。');
  }

  // 1回の試行。createRoom は利用者の操作で始めた最初の試行だけ true
  open({ createRoom = false } = {}) {
    const generation = this.generation;
    const current = () => generation === this.generation;
    let socket;
    try {
      socket = new this.WebSocketImpl(this.endpoint, { headers: { Authorization: `Bearer ${this.key}` } });
    } catch {
      // 例外の文には接続キーが入りうるため、使わない
      this.lost();
      return;
    }
    this.socket = socket;
    this.setTimer('attempt', CONNECT_TIMEOUT_MS, () => { if (current()) this.lost(); });
    socket.addEventListener('message', event => { if (current()) this.receive(event.data, createRoom); });
    socket.addEventListener('error', () => {});
    socket.addEventListener('close', event => {
      if (!current()) return;
      if (Object.hasOwn(FATAL_CLOSE, event.code)) this.stop('error', FATAL_CLOSE[event.code]);
      else this.lost();
    });
  }

  expired() {
    return this.retryStartedAt !== null && this.clock.now() - this.retryStartedAt >= RETRY_LIMIT_MS;
  }

  giveUp() {
    this.stop('error', '中継サーバーに接続できませんでした。通信状況と URL を確認して、再接続してください。');
  }

  // 切れた、または試行に失敗した。上限内なら次の試行を予約する
  lost({ immediately = false } = {}) {
    this.discard();
    const { viewerUrl } = this;
    this.resetSession();
    // 再接続で同じ部屋へ戻るまで、案内済みの URL を表示し続ける
    this.viewerUrl = viewerUrl;
    if (this.retryStartedAt === null) this.retryStartedAt = this.clock.now();
    if (this.expired()) { this.giveUp(); return; }
    this.setTimer('limit', RETRY_LIMIT_MS - (this.clock.now() - this.retryStartedAt), () => this.giveUp());
    this.update('reconnecting', '中継サーバーとの通信が切れています。自動で接続し直します。');

    // 待ち時間は回数で決め、50〜100%の乱数にする
    const retry = () => {
      if (this.expired()) { this.giveUp(); return; }
      this.retries++;
      this.open();
    };
    if (immediately) { retry(); return; }
    const base = RETRY_DELAYS_MS[this.retries] ?? MAX_RETRY_DELAY_MS;
    this.setTimer('retry', Math.round(base * (0.5 + this.random() * 0.5)), retry);
  }

  suspend() {
    this.suspended = true;
  }

  // スリープやオフラインからの復帰。待たずに接続し直す
  resume() {
    this.suspended = false;
    if (this.key) this.lost({ immediately: true });
  }

  // 60秒続いたことを確かめてから、再試行の記録を消す
  watchStability() {
    const startedAt = this.clock.now();
    const awakeStartedAt = this.clock.awakeNow();
    this.setTimer('stable', STABLE_MS, () => {
      const slept = (this.clock.now() - startedAt) - (this.clock.awakeNow() - awakeStartedAt) >= SLEEP_GAP_MS;
      if (slept || this.suspended) this.watchStability();
      else this.resetRecord();
    });
  }

  send(message) {
    if (this.socket?.readyState === OPEN) this.socket.send(JSON.stringify(message));
  }

  // 期限までに応答が無ければ切れたとみなす。タイマーはスリープ中に止まるため、挟んだ場合は待ち直す
  expectReply(name, retry) {
    const startedAt = this.clock.now();
    const awakeStartedAt = this.clock.awakeNow();
    this.setTimer(name, this.replyTimeoutMs, () => {
      const slept = (this.clock.now() - startedAt) - (this.clock.awakeNow() - awakeStartedAt) >= SLEEP_GAP_MS;
      if (slept) retry();
      else this.lost();
    });
  }

  // 無言の通信断に気づくため、一定の間隔で応答を確かめる
  scheduleProbe() {
    this.setTimer('probe', this.probeIntervalMs, () => {
      this.scheduleProbe();
      // 部屋の作成や復帰の応答待ちは、その期限で確かめる。前の確認を待つ間は、期限を掛け直さない
      if (!this.pending && this.timers.alive === undefined) this.probe();
    });
  }

  probe() {
    this.probes++;
    this.expectReply('alive', () => this.probe());
    this.send(PROBE_MESSAGE);
  }

  // 部屋を作る・部屋へ戻る要求を送り、応答が無ければ切れたとみなす
  request(pending, message) {
    this.pending = pending;
    const wait = () => this.expectReply('request', wait);
    wait();
    this.send(message);
  }

  settleRequest() {
    this.pending = null;
    this.clearTimer('request');
  }

  receive(data, createRoom) {
    if (typeof data !== 'string' || data.length > MAX_MESSAGE_LENGTH) return;
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (!message || typeof message !== 'object') return;
    // 何か届けば、接続は生きている
    this.clearTimer('alive');

    // 認証の完了までは、ほかのメッセージを受け付けない
    if (message.type === 'authenticated') {
      if (!this.authenticated) this.accept(createRoom);
      return;
    }
    if (!this.authenticated) return;

    // 表示のオン／オフの通知は、保存してある設定が正なので使わない
    if (message.type === 'room') this.enterRoom(message);
    else if (message.type === 'reactions') {
      const counts = this.inRoom && this.reactionsEnabled && reactionCounts(message.counts);
      if (counts) this.onReactions(counts);
    } else if (message.type === 'roomClosed') {
      this.leaveRoom('公開 URL の受付が終了しました。続ける場合は、新しい公開 URL を作ってください。');
    } else if (message.type === 'error') {
      // 応答は送った順に届くため、先に送った生存確認の分から引く
      if (this.probes > 0 && PROBE_ERRORS.includes(message.code)) {
        this.probes--;
        return;
      }
      const joining = this.pending === 'join';
      this.settleRequest();
      if (message.code === 'room_not_found' && joining) this.leaveRoom('前の公開 URL は使えなくなりました。続ける場合は、新しい公開 URL を作ってください。');
      else this.update('connected', '中継サーバーが操作を受け付けませんでした。切断して、接続し直してください。');
    }
  }

  // 認証できたら、部屋へ戻るか、利用者の操作の接続なら部屋を作る
  accept(createRoom) {
    this.authenticated = true;
    this.clearTimer('attempt');
    this.clearTimer('limit');
    this.watchStability();
    this.scheduleProbe();
    if (this.roomId) {
      this.request('join', { type: 'joinRoom', roomId: this.roomId });
      this.update('connected', '中継サーバー 接続中');
    } else if (createRoom) {
      this.phase = 'connected';
      this.createRoom();
    } else this.update('connected', '接続しました。視聴者に案内する公開 URL を作ってください。');
  }

  createRoom() {
    if (!this.authenticated || this.inRoom || this.pending) return;
    this.request('create', { type: 'createRoom' });
    this.update('connected', '公開 URL を作っています…');
  }

  enterRoom({ roomId, viewerUrl, reactionsEnabled }) {
    if (!this.pending || typeof roomId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(roomId)) return;
    if (this.pending === 'join' && roomId !== this.roomId) return;
    this.settleRequest();
    this.inRoom = true;
    this.roomId = roomId;
    this.viewerUrl = validViewerUrl(viewerUrl, roomId) ? viewerUrl : '';
    // 保存してある設定を正として、中継サーバー側の値を合わせる
    if (reactionsEnabled !== this.reactionsEnabled) this.send({ type: 'setReactionsEnabled', enabled: this.reactionsEnabled });
    this.update('connected', this.viewerUrl ? '中継サーバー 接続中' : '公開 URL を受け取れませんでした。中継サーバーの設定を確認してください。');
  }

  leaveRoom(message) {
    this.roomId = null;
    this.inRoom = false;
    this.settleRequest();
    this.viewerUrl = '';
    this.update('connected', message);
  }

  setReactionsEnabled(enabled) {
    this.reactionsEnabled = enabled;
    if (this.inRoom) this.send({ type: 'setReactionsEnabled', enabled });
  }
}

module.exports = { RelayClient, reactionCounts, PROBE_MESSAGE };
