// テスト用の平文接続を許すホスト
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

/**
 * 平文の ws を許すかどうかを起動引数から決める。
 *
 * @param {string[]} argv 起動引数。
 * @return {{allowLoopback: boolean}} parseRelayUrl に渡す指定。
 */
function relayUrlOptions(argv) {
  return { allowLoopback: argv.includes('--smoke-test') };
}

/**
 * 中継サーバーの URL を検証して、保存する値と接続先にする。
 *
 * @param {string} value 入力された URL。
 * @param {{allowLoopback?: boolean}} [options] true の場合だけループバックの ws を許す。
 * @return {{url: string, endpoint: string, origin: string}|null} 使えない URL は null。origin は接続キーを紐づける単位。
 */
function parseRelayUrl(value, { allowLoopback = false } = {}) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  // 空のクエリやユーザー情報は解析結果に残らないため、文字の有無で弾く
  if (text.length > 2048 || !/^(https|wss|ws):\/\//i.test(text) || /[?#@\\\s]/.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  const secure = url.protocol === 'https:' || url.protocol === 'wss:';
  const testOnly = allowLoopback && url.protocol === 'ws:' && LOOPBACK_HOSTS.includes(url.hostname);
  if ((!secure && !testOnly) || !url.hostname || url.pathname !== '/') return null;
  const scheme = url.protocol === 'https:' ? 'wss:' : url.protocol;
  // https と wss は同じ中継サーバーとして扱い、ポートは区別する
  const origin = `${secure ? 'https:' : url.protocol}//${url.host}`;
  return { url: `${url.protocol}//${url.host}`, endpoint: `${scheme}//${url.host}/ws/broadcaster`, origin };
}

/**
 * 中継サーバーから届いた視聴者向け URL を検証する。
 *
 * @param {*} value 届いた値。
 * @param {string} roomId 同じメッセージの部屋 ID。
 * @return {boolean} https の、その部屋の URL なら true。
 */
function validViewerUrl(value, roomId) {
  if (typeof value !== 'string' || value.length > 2048 || /[?#@\\\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.href === value && url.pathname === `/r/${roomId}`;
  } catch { return false; }
}

/**
 * 接続キーが中継サーバーの受け付ける形かを判定する。
 *
 * @param {*} key 判定する値。
 * @return {boolean} 空白を含まない印字可能な ASCII で 32〜512 文字なら true。
 */
function validBroadcasterKey(key) {
  return typeof key === 'string' && /^[\x21-\x7e]{32,512}$/.test(key);
}

module.exports = { relayUrlOptions, parseRelayUrl, validViewerUrl, validBroadcasterKey };
