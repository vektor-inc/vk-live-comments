/**
 * 配置後の確認。視聴者が自分で書いた Fly-Client-IP で連打制限をすり抜けられないかを調べる。
 * TRUST_FLY_CLIENT_IP=true で配置した状態で実行する。
 *
 * 使い方: BROADCASTER_KEY=... node scripts/check-client-ip.cjs https://live.vektor-inc.co.jp [許可しているオリジン]
 * 終了コード: 0 = OK、1 = NG、2 = 判定不能
 */
const { once } = require('node:events');
const { WebSocket } = require('ws');

const EXIT = { ok: 0, ng: 1, unknown: 2 };
const STEP_TIMEOUT_MS = 5000;
// まとめた回数が配信者へ届くまで待つ時間
const FLUSH_WAIT_MS = 1000;
// 2つの接続の処理が、連打制限の5秒に収まったとみなせる長さ
const MAX_ELAPSED_MS = 4500;
// 1つの接続から送る回数（接続元ごとの上限と同じ）
const SENT_PER_VIEWER = 10;

/**
 * 接続キーを送ってよい接続先かを確かめて、WebSocket の接続先にする。
 *
 * @param {string} value https の URL。
 * @return {string} wss の接続先（オリジンのみ）。
 */
function parseTarget(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error('接続先は、ユーザー名・クエリ・フラグメントの無い https:// の URL を指定してください。');
  }
  return `wss://${url.host}`;
}

/**
 * 計測の結果を判定する。
 *
 * @param {{total: number, elapsedMs: number}} result 届いた回数と、2つの接続の処理にかかった時間。
 * @return {'ok'|'ng'|'unknown'} 判定。
 */
function judge({ total, elapsedMs }) {
  if (total === SENT_PER_VIEWER * 2) {
    return 'ng';
  }
  return total === SENT_PER_VIEWER && elapsedMs <= MAX_ELAPSED_MS ? 'ok' : 'unknown';
}

// 接続して、受け取ったメッセージを溜める
async function open(sockets, url, options) {
  const socket = new WebSocket(url, options);
  sockets.push(socket);
  socket.messages = [];
  socket.on('error', () => {});
  socket.on('message', (data) => socket.messages.push(JSON.parse(data.toString())));
  await once(socket, 'open', { signal: AbortSignal.timeout(STEP_TIMEOUT_MS) });
  return socket;
}

// 指定の種類のメッセージが届くまで待つ
async function receive(socket, type) {
  const signal = AbortSignal.timeout(STEP_TIMEOUT_MS);
  for (;;) {
    const message = socket.messages.find((item) => item.type === type);
    if (message) {
      return message;
    }
    await once(socket, 'message', { signal });
  }
}

// ping の応答を待ち、それまでに送った分がサーバーで処理されたことを確かめる
async function processed(socket) {
  const pong = once(socket, 'pong', { signal: AbortSignal.timeout(STEP_TIMEOUT_MS) });
  socket.ping();
  await pong;
}

/**
 * 違う接続元を名乗る2つの接続から上限の回数を送り、配信者へ届いた回数を測る。
 * 応答が足りない場合は例外にする。
 *
 * @param {string} base   WebSocket の接続先。
 * @param {string} origin 視聴者として名乗るオリジン。
 * @param {string} key    配信者の接続キー。
 * @return {Promise<{total: number, elapsedMs: number}>} 計測結果。
 */
async function measure(base, origin, key) {
  const sockets = [];
  try {
    // 確認用のルームを作る
    const broadcaster = await open(sockets, `${base}/ws/broadcaster`);
    broadcaster.send(JSON.stringify({ type: 'auth', key }));
    await receive(broadcaster, 'authenticated');
    broadcaster.send(JSON.stringify({ type: 'createRoom' }));
    const room = await receive(broadcaster, 'room');

    // 2つの接続がルームに入ってから送る
    const viewers = [];
    for (const address of ['192.0.2.1', '192.0.2.2']) {
      const viewer = await open(sockets, `${base}/ws/rooms/${room.roomId}`, { origin, headers: { 'Fly-Client-IP': address } });
      await receive(viewer, 'reactionsEnabled');
      viewers.push(viewer);
    }
    const startedAt = performance.now();
    for (const viewer of viewers) {
      viewer.send(JSON.stringify({ type: 'reaction', counts: { heart: SENT_PER_VIEWER } }));
      await processed(viewer);
    }
    const elapsedMs = performance.now() - startedAt;

    // 届いた回数を合計する
    await new Promise((resolve) => setTimeout(resolve, FLUSH_WAIT_MS));
    await processed(broadcaster);
    const total = broadcaster.messages
      .filter((message) => message.type === 'reactions')
      .reduce((sum, message) => sum + (message.counts.heart || 0), 0);
    broadcaster.send(JSON.stringify({ type: 'endRoom' }));
    await receive(broadcaster, 'roomClosed');
    return { total, elapsedMs };
  } finally {
    sockets.forEach((socket) => socket.terminate());
  }
}

const MESSAGES = {
  ok: 'OK: 10 回だけ届きました。自分で書いた Fly-Client-IP は使われていません。',
  ng: 'NG: 20 回届きました。自分で書いた Fly-Client-IP が使われています。',
  unknown: '判定不能: 応答が足りないか、時間がかかりすぎました。10秒以上あけて実行し直してください。',
};

async function main() {
  const [target, origin = target] = process.argv.slice(2);
  const key = process.env.BROADCASTER_KEY;
  if (!target || !key) {
    throw new Error('接続先の URL の指定と、環境変数 BROADCASTER_KEY が必要です。');
  }
  // 接続する前に接続先を確かめる
  const base = parseTarget(target);
  const result = judge(await measure(base, origin, key));
  console.log(MESSAGES[result]);
  return EXIT[result];
}

if (require.main === module) {
  main().then((code) => process.exit(code), (error) => {
    // 中断（時間切れ）も含めて、結果が出ない場合は判定不能にする
    console.error(`判定不能: ${error.message}`);
    process.exit(EXIT.unknown);
  });
}

module.exports = { judge, measure, parseTarget };
