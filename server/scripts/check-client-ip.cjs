/**
 * 配置後の確認。自分で書いた Fly-Client-IP が、接続元として使われないかを調べる。
 * TRUST_FLY_CLIENT_IP=true で配置した状態で実行する。
 *
 * 使い方: BROADCASTER_KEY=... node scripts/check-client-ip.cjs https://live.vektor-inc.co.jp
 * 終了コード: 0 = OK、1 = NG、2 = 判定不能
 */
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { normalizeAddress } = require('../src/client-address.cjs');

const EXIT = { ok: 0, ng: 1, untrusted: 2, unused: 2, unknown: 2 };
const STEP_TIMEOUT_MS = 5000;
// 文書用のアドレス。実際の接続元にはならない。IPv6 はサーバーが上位64ビットにまとめる
const FAKE_ADDRESSES = ['203.0.113.77', '2001:db8:77:1::1'];

const MESSAGES = {
  ok: 'OK: 自分で書いた Fly-Client-IP は使われず、2回とも同じ接続元になりました。',
  ng: 'NG: 自分で書いた Fly-Client-IP が接続元として使われています。',
  untrusted: '判定不能: サーバーが Fly-Client-IP を使わない設定です。TRUST_FLY_CLIENT_IP=true で配置してから実行してください。',
  unused: '判定不能: サーバーが Fly-Client-IP を接続元に使えていません。',
  unknown: '判定不能: 応答の内容から判定できませんでした。',
};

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
 * 2回の認証の応答を判定する。
 *
 * @param {Object[]} responses FAKE_ADDRESSES を順に名乗ったときの authenticated の内容。
 * @return {'ok'|'ng'|'untrusted'|'unused'|'unknown'} 判定。
 */
function judge(responses) {
  const complete = responses.length === FAKE_ADDRESSES.length && responses.every((response) => (
    typeof response?.clientAddress === 'string'
    && typeof response.clientAddressFromHeader === 'boolean'
    && typeof response.trustFlyClientIp === 'boolean'
  ));
  if (!complete) {
    return 'unknown';
  }
  if (!responses.every((response) => response.trustFlyClientIp)) {
    return 'untrusted';
  }
  const fakes = FAKE_ADDRESSES.map(normalizeAddress);
  if (responses.some((response) => fakes.includes(response.clientAddress))) {
    return 'ng';
  }
  if (!responses.every((response) => response.clientAddressFromHeader)) {
    return 'unused';
  }
  return responses[0].clientAddress === responses[1].clientAddress ? 'ok' : 'unknown';
}

// 偽の接続元を名乗って認証し、応答を返す
async function authenticate(url, key, address) {
  const socket = new WebSocket(url, { headers: { 'Fly-Client-IP': address } });
  socket.on('error', () => {});
  const signal = AbortSignal.timeout(STEP_TIMEOUT_MS);
  try {
    await once(socket, 'open', { signal });
    // 応答より先に切断されたら、認証できなかったとみなす
    const reply = await new Promise((resolve, reject) => {
      socket.once('message', (data) => resolve(data.toString()));
      socket.once('close', (code) => reject(new Error(`認証できませんでした（切断コード ${code}）。`)));
      signal.addEventListener('abort', () => reject(new Error('認証の応答がありませんでした。')));
      socket.send(JSON.stringify({ type: 'auth', key }));
    });
    const message = JSON.parse(reply);
    if (message.type !== 'authenticated') {
      throw new Error('認証の応答がありませんでした。');
    }
    return message;
  } finally {
    socket.terminate();
  }
}

/**
 * 違う接続元を名乗る配信者の接続を順に2回行い、応答を集める。
 *
 * @param {string} base WebSocket の接続先。
 * @param {string} key  配信者の接続キー。
 * @return {Promise<Object[]>} authenticated の内容。
 */
async function measure(base, key) {
  const responses = [];
  for (const address of FAKE_ADDRESSES) {
    responses.push(await authenticate(`${base}/ws/broadcaster`, key, address));
  }
  return responses;
}

async function main() {
  const [target] = process.argv.slice(2);
  const key = process.env.BROADCASTER_KEY;
  if (!target || !key) {
    throw new Error('接続先の URL の指定と、環境変数 BROADCASTER_KEY が必要です。');
  }
  // 接続する前に接続先を確かめる
  const result = judge(await measure(parseTarget(target), key));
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

module.exports = { EXIT, FAKE_ADDRESSES, judge, measure, parseTarget };
