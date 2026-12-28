// YouTube Data API の呼び出し。キー・URL・エラー本文は、戻り値にもログにも出さない
const BASE_URL = 'https://www.googleapis.com/youtube/v3/';
const TIMEOUT_MS = 15000;
// 200件の応答でも余る大きさ。超える応答は読み捨てる
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const QUOTA = ['quotaExceeded', 'dailyLimitExceeded', 'dailyLimitExceededUnreg'];
const RATE = ['rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED'];
// errors の reason と、ErrorInfo の reason のうち、キーやプロジェクトの設定を直す必要があるもの
const KEY = [
  'keyInvalid', 'keyExpired', 'accessNotConfigured', 'ipRefererBlocked',
  'API_KEY_INVALID', 'API_KEY_SERVICE_BLOCKED', 'API_KEY_HTTP_REFERRER_BLOCKED', 'API_KEY_IP_ADDRESS_BLOCKED',
  'API_KEY_ANDROID_APP_BLOCKED', 'API_KEY_IOS_APP_BLOCKED', 'SERVICE_DISABLED', 'BILLING_DISABLED',
  'CONSUMER_SUSPENDED', 'CONSUMER_INVALID', 'USER_PROJECT_DENIED', 'RESOURCE_PROJECT_INVALID', 'GCP_SUSPENDED',
];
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
  // ページトークンは、無効と分かる応答だけで捨てる。トークンを付けていなければ、チャットの ID が無効
  const badToken = has(TOKEN) || list(data?.error?.errors).some((entry) => entry?.location === 'pageToken');
  if (chat && badToken) return paged ? 'token' : 'chat';
  // 理由から分からない 400 は、トークンを保ったまま再試行する
  if (chat && paged && status === 400) return 'transient';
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
