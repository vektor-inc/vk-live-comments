const { validViewerUrl } = require('./relay-url.cjs');
const { STATUSES: CHAT_STATUSES, relayComments, relayRemovals, validVideo } = require('./relay-chat.cjs');

const REACTION_TYPES = ['heart', 'clap', 'surprised', 'cracker', 'hundred'];
const MAX_REACTIONS = 24;
const CONNECT_TIMEOUT_MS = 10000;
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
const MAX_RETRY_DELAY_MS = 30000;
const RETRY_LIMIT_MS = 30 * 60 * 1000;
const STABLE_MS = 60000;
const MAX_MESSAGE_LENGTH = 4096;
// 分けて届く削除と追放を、そろうまで持つ上限。中継サーバーが動画ごとに持つ記録の上限の2倍
const MAX_PENDING_IDS = 4000;
const MAX_PENDING_AUTHORS = 400;
const VIDEO_ID = /^(?:[A-Za-z0-9_-]{11})?$/;
const OPEN = 1;
const PROBE_INTERVAL_MS = 30000;
const REPLY_TIMEOUT_MS = 10000;
// 生存確認に使う、どの部屋でもない ID。部屋にいれば already_in_room、いなければ room_not_found が返るだけで何も変わらない
const PROBE_MESSAGE = Object.freeze({ type: 'joinRoom', roomId: 'relay-alive-probe-0000' });
const PROBE_ERRORS = ['already_in_room', 'room_not_found'];
// 切断の応答を待つ時間。過ぎたら下位の接続を閉じる
const CLOSE_TIMEOUT_MS = 3000;

// コメントを外した場合に、状態の文へ足す
const REMOVED_NOTE = '受け取ったコメントは、一覧と配信画面から外しました。';
const PREVIOUS_VIDEO_NOTE = '前の映像のコメントは、一覧と配信画面から外しました。';
const REPLACED_NOTE = '受け取り済みのコメントは、中継サーバーから届く直近のコメントに入れ替えます。固定表示は戻りません。';
const REPLACED_ALL_NOTE = '削除されたコメントが多いため、この映像のコメントを直近の分に入れ替えました。固定表示は戻りません。';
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
   * @param {Function} options.WebSocketImpl ws の WebSocket。
   * @param {Object} options.clock now（スリープ中も進み、時刻の変更に影響されない経過時間）、setTimeout、clearTimeout。
   * @param {Function} [options.random] 0 以上 1 未満の乱数。
   * @param {Function} [options.onStatus] 状態が変わったときに呼ぶ。
   * @param {Function} [options.onReactions] 種類ごとの回数を受け取る。
   * @param {Function} [options.onChat] 追加するコメントを受け取る。
   * @param {Function} [options.onChatRemove] 消す対象を受け取る。{ videoId, ids, authors, all } か、
   *   { videoIds }（削除と追放を受け取れなくなった動画の全部）。
   *   コメントを外した場合は true を返す。videoIds の場合は、コメントを外した動画の ID を返す。
   * @param {Function} [options.onChatHold] 分けて届く削除と追放がそろうまで、次のコメントの自動表示を
   *   待ってもらう場合は true、再開してもらう場合は false を受け取る。
   * @param {Function} [options.checkOnline] 回線の監視に今の状態を確かめさせ、つながっていれば true を返す。
   *   変化があれば、戻る前に suspend('offline') か resume('offline') が呼ばれる。
   * @param {boolean} [options.reactionsEnabled] 保存してある表示の設定。
   * @param {number} [options.probeIntervalMs] 生存確認を送る間隔。
   * @param {number} [options.replyTimeoutMs] 応答を待つ時間。
   */
  constructor({ WebSocketImpl, clock, random = Math.random, onStatus = () => {}, onReactions = () => {}, onChat = () => {}, onChatRemove = () => {}, onChatHold = () => {}, checkOnline = () => true, reactionsEnabled = true, probeIntervalMs = PROBE_INTERVAL_MS, replyTimeoutMs = REPLY_TIMEOUT_MS }) {
    Object.assign(this, { WebSocketImpl, clock, random, onStatus, onReactions, onChat, onChatRemove, onChatHold, checkOnline, reactionsEnabled, probeIntervalMs, replyTimeoutMs });
    this.generation = 0;
    this.socket = null;
    // 利用者の操作で始めた最初の試行の接続のうち、始めた後に中断していないもの
    this.manualSocket = null;
    // 直近の中断を伝えられた時点の接続。中断の間に届くリアクションは、後から表示しない
    this.interruptedSocket = null;
    // 切断の応答を待っている接続
    this.closing = null;
    this.endpoint = null;
    this.key = null;
    // 戻る先の部屋（公開 URL を確認できた部屋）と、その接続先。入室しているかは inRoom で持つ
    this.room = null;
    this.switchNote = '';
    // 削除と追放をまだ受け取り終えていない部屋と、その部屋で受け取った動画
    this.roomVideos = new Map();
    // 部屋へ戻った時に前の映像のコメントを外した場合の、部屋と映像。次の指定の結果で伝える
    this.switchedVideo = null;
    // 続きを待っている削除と追放（1つの動画の分）
    this.pendingRemoval = null;
    this.sleeping = false;
    this.offline = false;
    this.sleeps = 0;
    this.settleConnect = null;
    this.timers = {};
    // 返事を待っている映像の指定（送った順）
    this.videoRequests = [];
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
      inRoom: this.inRoom,
      // 次に認証できた時、作った部屋へ戻る要求を送るか
      returnsToRoom: this.returnsTo(this.endpoint),
      videoId: this.videoId,
      chatSupported: this.chatSupported,
      chatKeyMissing: this.chatKeyMissing,
      chatStatus: this.chatStatus,
      canCreateRoom: this.phase === 'connected' && !this.inRoom && !this.pending,
    };
  }

  get roomId() {
    return this.room?.roomId ?? null;
  }

  // その接続先で認証した時に、作った部屋へ戻る要求を送るか
  returnsTo(endpoint) {
    return this.room !== null && this.room.endpoint === endpoint;
  }

  // 部屋に割り当てた動画と、部屋で受け取った動画を覚える。チャットを受け取らない接続では覚えない
  rememberVideo(videoId) {
    if (!this.chatSubscribed || !validVideo(videoId)) return;
    if (!this.roomVideos.has(this.enteredRoomId)) this.roomVideos.set(this.enteredRoomId, new Set());
    this.roomVideos.get(this.enteredRoomId).add(videoId);
  }

  // 部屋の映像が確定した。チャットを受け取る接続で映像が変わった場合は、前の映像と切り替え先の映像のコメントを
  // まとめて外してもらう。前の映像は削除と追放が届かなくなり、切り替え先は届き直す直近の一覧から戻る。
  // removed は前の映像の、replaced は切り替え先の映像の、手元のコメントを外した場合に true
  assignVideo(videoId) {
    // 映像の指定が無かった部屋に指定した場合も、変わったと扱う
    const changed = this.assigned?.roomId === this.enteredRoomId && this.assigned.videoId !== videoId;
    if (this.chatSubscribed) this.assigned = { roomId: this.enteredRoomId, videoId };
    const previous = [...this.roomVideos.get(this.enteredRoomId) ?? []].filter(id => id !== videoId);
    this.roomVideos.delete(this.enteredRoomId);
    this.rememberVideo(videoId);
    const videoIds = videoId ? [...previous, videoId] : previous;
    const replacing = this.chatSubscribed && (changed || previous.length > 0) && videoIds.length > 0;
    const gone = (replacing && this.onChatRemove({ videoIds })) || [];
    // 映像が変わると、中継サーバーは前の映像の残りを送らない。前の映像のコメントは外したため、受けかけは捨てる
    if (changed) this.dropRemoval();
    return { removed: previous.some(id => gone.includes(id)), replaced: gone.includes(videoId) };
  }

  // keep 以外の部屋は、残りの削除と追放を受け取れないため、その部屋の動画のコメントを外してもらう。外した場合は true
  forgetRooms(keep = null) {
    let removed = false;
    for (const [roomId, videoIds] of this.roomVideos) {
      if (roomId === keep) continue;
      this.roomVideos.delete(roomId);
      if (this.onChatRemove({ videoIds: [...videoIds] })?.length) removed = true;
    }
    return removed;
  }

  // 削除と追放の通知を受け取る。分けて届く場合は、最後の1通まで持ち、まとめて反映する
  collectRemoval({ videoId, ids, authors, all, more }) {
    if (this.pendingRemoval && this.pendingRemoval.videoId !== videoId) this.applyRemoval();
    const pending = this.pendingRemoval ??= { videoId, ids: [], authors: [], all: false };
    pending.ids.push(...ids);
    pending.authors.push(...authors);
    pending.all ||= all;
    // 持てる量を超えた場合は、個別の分を捨てて、その動画のコメントをすべて外す
    const overflow = pending.ids.length > MAX_PENDING_IDS || pending.authors.length > MAX_PENDING_AUTHORS;
    if (overflow) Object.assign(pending, { ids: [], authors: [], all: true });
    if (more && !overflow) this.onChatHold(true);
    else this.applyRemoval();
  }

  // 持っている削除と追放を一度に反映してから、次のコメントの自動表示を再開する
  applyRemoval() {
    const pending = this.pendingRemoval;
    if (!pending) return;
    this.pendingRemoval = null;
    const { all, ...change } = pending;
    const removed = this.onChatRemove({ ...change, all }) === true;
    this.onChatHold(false);
    if (all && removed) this.update('connected', `中継サーバー 接続中。${REPLACED_ALL_NOTE}`);
  }

  // 受けかけの削除と追放を捨てる。接続し直した場合は、最初から届き直す
  dropRemoval() {
    if (!this.pendingRemoval) return;
    this.pendingRemoval = null;
    this.onChatHold(false);
  }

  // その接続先の試行で戻る部屋
  returningRoom(endpoint) {
    return this.returnsTo(endpoint) ? this.roomId : null;
  }

  resetRecord() {
    this.retryStartedAt = null;
    this.retries = 0;
  }

  resetSession() {
    this.failVideoRequests();
    this.authenticated = false;
    // joinRoom に表示のオン／オフを添えられる中継サーバーか
    this.joinSettings = false;
    // チャットを配れる中継サーバーか
    this.chatSupported = false;
    // チャットに対応しているが、API キーが設定されていない中継サーバーか
    this.chatKeyMissing = false;
    // この接続で、チャットの受け取りを希望できたか
    this.chatSubscribed = false;
    this.chatStatus = null;
    // 入っている部屋の ID
    this.enteredRoomId = null;
    this.inRoom = false;
    this.pending = null;
    // 応答を待っている生存確認の送信時刻（送った順）
    this.probes = [];
    this.viewerUrl = '';
    // 視聴者ページに映している動画。null は、ルームの外か、中継サーバーが未対応
    this.videoId = null;
  }

  // 返事を待っている映像の指定を、未反映として終える
  failVideoRequests() {
    this.clearTimer('video');
    for (const { resolve } of this.videoRequests.splice(0)) resolve(false);
  }

  update(phase, message) {
    this.phase = phase;
    this.message = message;
    this.onStatus(this.status);
  }

  // スリープ中に期限が来た場合は処理せず、復帰の処理に任せる
  setTimer(name, ms, action) {
    this.clearTimer(name);
    this.timers[name] = this.clock.setTimeout(() => {
      if (this.sleeping) this.setTimer(name, ms, action);
      else action();
    }, ms);
  }

  clearTimer(name) {
    if (this.timers[name] !== undefined) this.clock.clearTimeout(this.timers[name]);
    delete this.timers[name];
  }

  // 今の接続と待機を捨てる。世代を進めるので、捨てた接続からの通知は無視される
  // graceful は利用者の切断など。切断を伝えてから閉じ、応答が無ければ通信部品が期限後に閉じる
  discard({ graceful = false } = {}) {
    this.generation++;
    for (const name of Object.keys(this.timers)) this.clearTimer(name);
    this.closing?.terminate();
    this.closing = null;
    const socket = this.socket;
    this.socket = null;
    this.manualSocket = null;
    if (!socket) return;
    if (graceful) {
      this.closing = socket;
      socket.close(1000);
    } else socket.terminate();
  }

  // connect() を待っている呼び出し元へ、認証できたかを伝える
  finishConnect(authenticated) {
    this.settleConnect?.(authenticated);
    this.settleConnect = null;
  }

  /**
   * 利用者の操作で始める接続。記録を消してすぐに接続する。
   *
   * @param {{endpoint: string, key: string}} target 接続先と接続キー。
   * @return {Promise<boolean>} この操作の接続（自動の再接続を含む）が認証できたら true。切断・中止・次の操作で false。
   */
  connect({ endpoint, key }) {
    this.finishConnect(false);
    this.discard();
    // 別の接続先へ移るために外した場合は、接続の結果まで伝える
    this.switchNote = this.forgetRooms(this.returningRoom(endpoint)) ? REMOVED_NOTE : '';
    this.dropRemoval();
    this.endpoint = endpoint;
    this.key = key;
    this.resetRecord();
    this.resetSession();
    const result = new Promise(resolve => { this.settleConnect = resolve; });
    this.update('connecting', `中継サーバーに接続しています…${this.switchNote}`);
    this.open({ createRoom: true });
    return result;
  }

  // 再接続をやめる。roomId は残すので、次の接続で同じ部屋へ戻れる。
  // removedMessage は、コメントを外した場合に出す文
  stop(phase, message, removedMessage = `${message}${REMOVED_NOTE}`) {
    this.finishConnect(false);
    this.discard({ graceful: true });
    this.key = null;
    this.resetSession();
    let shown = this.switchNote ? `${message}${this.switchNote}` : message;
    if (this.forgetRooms()) shown = removedMessage;
    this.dropRemoval();
    this.switchNote = '';
    this.switchedVideo = null;
    this.update(phase, shown);
  }

  disconnect() {
    this.stop('idle', '切断しました。30分以内に接続し直すと、同じ公開 URL を使えます。',
      '切断しました。中継サーバー経由のコメントは、一覧と配信画面から外しました。30分以内に接続し直すと、同じ公開 URL を使えて、直近のコメントも戻ります。');
  }

  // 1回の試行。createRoom は利用者の操作で始めた最初の試行だけ true
  open({ createRoom = false } = {}) {
    const generation = this.generation;
    const current = () => generation === this.generation;
    let socket;
    try {
      socket = new this.WebSocketImpl(this.endpoint, {
        headers: { Authorization: `Bearer ${this.key}` },
        // 受信サイズは組み立てる段階で制限する
        maxPayload: MAX_MESSAGE_LENGTH,
        perMessageDeflate: false,
        followRedirects: false,
        closeTimeout: CLOSE_TIMEOUT_MS,
      });
    } catch {
      // 例外の文には接続キーが入りうるため、使わない
      this.lost();
      return;
    }
    this.socket = socket;
    if (createRoom) this.manualSocket = socket;
    this.attemptDeadline = this.clock.now() + CONNECT_TIMEOUT_MS;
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
    this.stop('error', '中継サーバーに接続できませんでした。通信状況と URL を確認して、再接続してください。',
      '中継サーバーに接続できないため、受け取ったコメントを一覧と配信画面から外しました。通信状況と URL を確認して、再接続してください。');
  }

  // 切れた、または試行に失敗した。上限内なら次の試行を予約する
  lost({ immediately = false } = {}) {
    this.discard();
    const removed = this.forgetRooms(this.returningRoom(this.endpoint));
    this.dropRemoval();
    const { viewerUrl } = this;
    this.resetSession();
    // 再接続で同じ部屋へ戻るまで、案内済みの URL を表示し続ける
    this.viewerUrl = viewerUrl;
    if (this.retryStartedAt === null) this.retryStartedAt = this.clock.now();
    if (this.expired()) { this.giveUp(); return; }
    this.setTimer('limit', RETRY_LIMIT_MS - (this.clock.now() - this.retryStartedAt), () => this.giveUp());
    this.update('reconnecting', `中継サーバーとの通信が切れています。自動で接続し直します。${removed ? REMOVED_NOTE : ''}`);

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

  /**
   * スリープやオフラインに入ったことを受け取る。
   *
   * @param {'sleeping'|'offline'} reason 中断の理由。
   */
  suspend(reason) {
    this[reason] = true;
    if (reason === 'sleeping') this.sleeps++;
    this.manualSocket = null;
    this.interruptedSocket = this.socket;
  }

  // 両方の中断が解消したら一度だけ、今の接続や試行、待機を捨てて待たずに接続し直す
  resume(reason) {
    if (!this[reason]) return;
    this[reason] = false;
    // オフラインのままでも、眠っている間に上限を過ぎた再接続はここでやめる
    if (this.key && !this.authenticated && this.expired()) { this.giveUp(); return; }
    if (this.sleeping || this.offline) return;
    // 中断の後に利用者が始めた最初の接続だけは、そのままにする。その後の自動の再試行は待たせない
    if (this.key && !this.manualSocket) this.lost({ immediately: true });
  }

  // 認証から60秒以後に送った生存確認へ応答が届いた時点で、再試行の記録を消す。時間の経過や、先に送られていた受信では、
  // 無言の通信断と区別できない。回線の監視には間隔があるため、今の状態も確かめる
  confirmStability(sentAt) {
    if (sentAt < this.stableAt) return;
    const { generation } = this;
    // ここで見つけた回線の変化も、監視を通して中断や復帰になる。復帰で接続を作り直した場合は、古い接続の応答を使わない
    if (!this.checkOnline() || generation !== this.generation || this.sleeping || this.offline) return;
    this.resetRecord();
  }

  // 切断を始めた接続などで送れない場合は false
  send(message) {
    if (this.socket?.readyState !== OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  // 期限までに応答が無ければ切れたとみなす。待つ間にスリープを挟んだ場合は待ち直す
  expectReply(name, retry) {
    const { sleeps } = this;
    this.setTimer(name, this.replyTimeoutMs, () => {
      if (sleeps !== this.sleeps) retry();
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
    this.probes.push(this.clock.now());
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
      if (!this.authenticated) this.accept(createRoom, message.joinReactionsEnabled === true, message.chat);
      return;
    }
    if (!this.authenticated) return;

    // チャットは、受け取りを希望した接続で、入っている部屋がある間だけ受け付ける
    if (['chat', 'chatRemove', 'chatStatus'].includes(message.type) && !(this.chatSubscribed && this.inRoom)) return;

    // 表示のオン／オフの通知は、保存してある設定が正なので使わない
    if (message.type === 'room') this.enterRoom(message);
    else if (message.type === 'video') this.confirmVideo(message.videoId);
    else if (message.type === 'chat') {
      // 中継サーバーは、削除と追放を送り終えてからコメントを送る
      this.applyRemoval();
      this.rememberVideo(message.videoId);
      const comments = relayComments(message);
      if (comments.length) this.onChat(comments);
    } else if (message.type === 'chatRemove') {
      const change = relayRemovals(message);
      if (change) {
        this.rememberVideo(change.videoId);
        this.collectRemoval(change);
      }
    }
    else if (message.type === 'chatStatus') {
      if (!CHAT_STATUSES.includes(message.status)) return;
      this.chatStatus = message.status;
      this.onStatus(this.status);
    }
    else if (message.type === 'reactions') {
      // 中断より前からの接続で、復帰の処理より先に届いた分は捨てる。中断の後に始めた接続の分は表示する
      const past = (this.sleeping || this.offline) && this.socket === this.interruptedSocket;
      const counts = !past && this.inRoom && this.reactionsEnabled && reactionCounts(message.counts);
      if (counts) this.onReactions(counts);
    } else if (message.type === 'roomClosed') {
      // roomClosed より前に、この部屋の削除と追放はすべて届いている
      this.applyRemoval();
      this.roomVideos.delete(this.enteredRoomId ?? this.roomId);
      this.leaveRoom('公開 URL の受付が終了しました。続ける場合は、新しい公開 URL を作ってください。');
    } else if (message.type === 'error') {
      // 応答は送った順に届くため、先に送った生存確認の分から引く
      if (this.probes.length > 0 && PROBE_ERRORS.includes(message.code)) {
        this.confirmStability(this.probes.shift());
        return;
      }
      // no_room は表示の設定などへの応答で、部屋の作成や復帰の応答ではない。部屋の終了は先に roomClosed で届く
      if (message.code === 'no_room') {
        this.failVideoRequests();
        return;
      }
      const joining = this.pending === 'join';
      this.settleRequest();
      // 戻れない部屋の削除と追放は、もう受け取れない
      const note = joining && this.forgetRooms() ? REMOVED_NOTE : '';
      if (message.code === 'room_not_found' && joining) this.leaveRoom(`前の公開 URL は使えなくなりました。続ける場合は、新しい公開 URL を作ってください。${note}`);
      else this.update('connected', `中継サーバーが操作を受け付けませんでした。切断して、接続し直してください。${note}`);
    }
  }

  // 認証できたら、部屋へ戻るか、利用者の操作の接続なら部屋を作る
  accept(createRoom, joinSettings, chat) {
    // 期限を過ぎてから届いた認証は、タイマーより先に処理する場合でも受け付けない
    if (this.expired()) { this.giveUp(); return; }
    if (this.clock.now() >= this.attemptDeadline) { this.lost(); return; }
    this.authenticated = true;
    this.joinSettings = joinSettings;
    this.chatSupported = chat === true;
    this.chatKeyMissing = chat === false;
    // 対応していない中継サーバーは知らないメッセージで切断するため、対応を伝えられた場合だけ希望する
    this.chatSubscribed = this.chatSupported && this.send({ type: 'subscribeChat' });
    this.finishConnect(true);
    this.clearTimer('attempt');
    this.clearTimer('limit');
    this.stableAt = this.clock.now() + STABLE_MS;
    this.scheduleProbe();
    // 部屋は、作った中継サーバーでだけ戻る。別の接続先の試行では記録を消さない
    if (this.returnsTo(this.endpoint)) {
      // 対応する中継サーバーには今の表示の設定を添え、受け付けを再開する前に合わせてもらう
      const settings = this.joinSettings ? { reactionsEnabled: this.reactionsEnabled } : {};
      this.request('join', { type: 'joinRoom', roomId: this.roomId, ...settings });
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

  enterRoom({ roomId, viewerUrl, reactionsEnabled, videoId }) {
    if (!this.pending || typeof roomId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(roomId)) return;
    if (this.pending === 'join' && roomId !== this.roomId) return;
    this.settleRequest();
    this.inRoom = true;
    this.enteredRoomId = roomId;
    // 別の部屋に入った後は、前の部屋へ戻らない
    let note = this.forgetRooms(roomId) ? REMOVED_NOTE : this.switchNote;
    this.switchNote = '';
    this.viewerUrl = validViewerUrl(viewerUrl, roomId) ? viewerUrl : '';
    this.videoId = typeof videoId === 'string' && VIDEO_ID.test(videoId) ? videoId : null;
    // 指定の返事を受け取る前に切れた場合は、戻った時の映像で前の映像のコメントを外す
    if (this.videoId !== null) {
      const result = this.assignVideo(this.videoId);
      note += `${result.removed ? PREVIOUS_VIDEO_NOTE : ''}${result.replaced ? REPLACED_NOTE : ''}`;
      if (result.removed || result.replaced) this.switchedVideo = { roomId, videoId: this.videoId, ...result };
    }
    // 公開 URL を使えない応答では、覚えている部屋を置き換えない
    if (this.viewerUrl) this.room = { endpoint: this.endpoint, roomId };
    // 保存してある設定を正として、中継サーバー側の値を合わせる
    if (reactionsEnabled !== this.reactionsEnabled) this.send({ type: 'setReactionsEnabled', enabled: this.reactionsEnabled });
    const connected = note ? `中継サーバー 接続中。${note}` : '中継サーバー 接続中';
    this.update('connected', this.viewerUrl ? connected : `公開 URL を受け取れませんでした。中継サーバーの設定を確認してください。${note}`);
  }

  leaveRoom(message) {
    if (this.returnsTo(this.endpoint)) this.room = null;
    this.inRoom = false;
    this.failVideoRequests();
    this.settleRequest();
    this.viewerUrl = '';
    this.videoId = null;
    // 取得先の部屋が無くなったため、終了前の取得の状態は残さない
    this.chatStatus = null;
    this.update('connected', message);
  }

  /**
   * 視聴者ページに映す動画を指定する。未対応の中継サーバーは知らないメッセージで切断するため、送らない。
   * 中継サーバーが確定した指定を返すまで、videoId は変えない。
   *
   * @param {string} videoId 動画 ID。空文字は指定の解除。
   * @param {Function} [onRemoved] この指定でコメントを外した場合に、結果を返す前に { removed, replaced } を渡す。
   *   removed は前の映像、replaced は切り替え先の映像の手元のコメント。
   * @return {Promise<boolean>} 反映を確認できたら true。送れない・切れた・部屋が無い場合は false。
   */
  setVideo(videoId, onRemoved = () => {}) {
    if (!this.inRoom || this.videoId === null || !VIDEO_ID.test(videoId)) return Promise.resolve(false);
    if (!this.send({ type: 'setVideo', videoId })) return Promise.resolve(false);
    const result = new Promise(resolve => this.videoRequests.push({ videoId, ...this.videoWait(), onRemoved, resolve }));
    this.expectVideo();
    return result;
  }

  // 映像の指定1件の、待ち始めの記録
  videoWait() {
    return { deadline: this.clock.now() + this.replyTimeoutMs, sleeps: this.sleeps };
  }

  // 期限切れは、期限を過ぎ、待つ間にスリープを挟んでいない場合だけ。タイマーと返事のどちらが先でも、ここで決める
  videoExpired({ deadline, sleeps }) {
    return sleeps === this.sleeps && this.clock.now() >= deadline;
  }

  // 待っている指定のうち、最も早い期限まで返事を待つ。期限切れは切れたとみなして接続し直し、未反映にする
  expectVideo() {
    // 待つ間にスリープを挟んだ指定は、ここから待ち直す
    for (const request of this.videoRequests) {
      if (request.sleeps !== this.sleeps) Object.assign(request, this.videoWait());
    }
    const earliest = this.videoRequests.reduce((found, request) => (request.deadline < found.deadline ? request : found));
    this.setTimer('video', Math.max(0, earliest.deadline - this.clock.now()), () => {
      if (this.videoExpired(earliest)) this.lost();
      else this.expectVideo();
    });
  }

  // 返事は送った順に届く
  confirmVideo(videoId) {
    const request = this.videoRequests[0];
    if (!request || videoId !== request.videoId) return;
    // タイマーより先に処理した場合も、期限切れの返事は受け付けない
    if (this.videoExpired(request)) { this.lost(); return; }
    this.videoRequests.shift();
    this.clearTimer('video');
    if (this.videoRequests.length > 0) this.expectVideo();
    this.videoId = videoId;
    // ルームへ戻った時点で外した分は、この指定の結果でも伝える
    const switched = this.switchedVideo?.roomId === this.enteredRoomId && this.switchedVideo.videoId === videoId
      ? this.switchedVideo : null;
    this.switchedVideo = null;
    const result = this.assignVideo(videoId);
    const removed = result.removed || Boolean(switched?.removed);
    const replaced = result.replaced || Boolean(switched?.replaced);
    if (removed || replaced) request.onRemoved({ removed, replaced });
    this.onStatus(this.status);
    request.resolve(true);
  }

  setReactionsEnabled(enabled) {
    this.reactionsEnabled = enabled;
    // 部屋へ戻る応答を待つ間の変更も、続けて送る
    if (this.inRoom || this.pending === 'join') this.send({ type: 'setReactionsEnabled', enabled });
  }
}

module.exports = { RelayClient, reactionCounts, PROBE_MESSAGE };
