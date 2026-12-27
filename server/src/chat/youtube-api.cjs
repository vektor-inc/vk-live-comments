// YouTube Data API の呼び出し。キー・URL・エラー本文は、戻り値にもログにも出さない
const BASE_URL = 'https://www.googleapis.com/youtube/v3/';
const TIMEOUT_MS = 15000;
// 200件の応答でも余る大きさ。超える応答は読み捨てる
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const QUOTA = ['quotaExceeded', 'dailyLimitExceeded', 'dailyLimitExceededUnreg'];
const RATE = ['rateLimitExceeded', 'userRateLimitExceeded'];
const KEY = ['API_KEY_INVALID', 'keyInvalid', 'keyExpired', 'accessNotConfigured', 'ipRefererBlocked'];
const CHAT = ['liveChatDisabled', 'liveChatNotFound', 'forbidden'];
const TOKEN = ['pageTokenInvalid', 'invalidPageToken'];

/**
 * エラー応答を、次の動きを決める種類に分ける。
 *
 * @param {number} status   HTTP の状態コード。
 * @param {*} data          応答の本文。
 * @param {string} resource 呼び出した API。
 * @param {boolean} paged   ページトークンを付けて呼んだか。
 * @return {string} quota / rate / ended / chat / token / key / transient。
 */
function classify(status, data, resource, paged) {
  const list = (value) => (Array.isArray(value) ? value : []);
  const reasons = [...list(data?.error?.details), ...list(data?.error?.errors)].map((entry) => entry?.reason);
  const has = (known) => reasons.some((reason) => known.includes(reason));
  const chat = resource === 'liveChat/messages';
  if (has(QUOTA)) return 'quota';
  if (has(RATE) || status === 429) return 'rate';
  if (has(KEY)) return 'key';
  if (chat && has(['liveChatEnded'])) return 'ended';
  if (chat && (has(CHAT) || status === 404)) return 'chat';
  if (chat && paged && (has(TOKEN) || status === 400)) return 'token';
  if ([400, 401, 403].includes(status)) return 'key';
  return 'transient';
}

// 上限を超えない大きさの本文だけを JSON として読む
async function readJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return data && typeof data === 'object' ? data : null;
}

/**
 * @param {Object} options
 * @param {string} options.apiKey        API キー。
 * @param {Function} [options.fetchImpl] fetch。
 * @return {Function} request(resource, params, signal)。{ data } か { failure } を返し、例外を投げない。
 */
function createYouTubeApi({ apiKey, fetchImpl = fetch }) {
  return async function request(resource, params, signal) {
    try {
      const response = await fetchImpl(new URL(`${BASE_URL}${resource}?${new URLSearchParams(params)}`), {
        // キーを URL に載せない。転送先へキーを送らない
        headers: { 'x-goog-api-key': apiKey },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      const data = await readJson(response).catch(() => null);
      if (!response.ok) return { failure: classify(response.status, data, resource, Boolean(params.pageToken)) };
      return data ? { data } : { failure: 'transient' };
    } catch {
      // 例外の文には要求の内容が入りうるため、使わない
      return { failure: 'transient' };
    }
  };
}

module.exports = { classify, createYouTubeApi };
