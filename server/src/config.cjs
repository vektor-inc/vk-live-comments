const DEFAULT_ORIGIN = 'https://live.vektor-inc.co.jp';
// 推測されにくいキーにするための下限と、HTTP ヘッダーの大きさの制限に収める上限
const MIN_KEY_LENGTH = 32;
const MAX_KEY_LENGTH = 512;

/** 起動時の設定の誤り。メッセージには環境変数の値を含めない。 */
class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * 環境変数からサーバーの設定を組み立てる。
 *
 * @param {Object} env 環境変数。
 * @return {{broadcasterKey: string, port: number, host: string, allowedOrigin: string, trustFlyClientIp: boolean,
 *   youtubeApiKey: string, googleClientId: string}} 設定。
 */
function loadConfig(env) {
  // 配信者の接続キー
  const broadcasterKey = env.BROADCASTER_KEY || '';
  if (!broadcasterKey.trim()) {
    throw new ConfigError('環境変数 BROADCASTER_KEY が未設定か空です。');
  }
  // HTTP ヘッダーにそのまま載る、空白を含まない印字可能な ASCII だけを受け付ける
  if (!/^[\x21-\x7e]+$/.test(broadcasterKey)
    || broadcasterKey.length < MIN_KEY_LENGTH || broadcasterKey.length > MAX_KEY_LENGTH) {
    throw new ConfigError(`BROADCASTER_KEY は空白を含まない半角の英数字と記号で、${MIN_KEY_LENGTH}〜${MAX_KEY_LENGTH} 文字にしてください。`);
  }

  // 待ち受け先
  const portText = env.PORT || '8080';
  if (!/^\d+$/.test(portText) || Number(portText) > 65535) {
    throw new ConfigError('PORT は 0〜65535 の整数にしてください。');
  }

  // 視聴者ページのオリジン（視聴者向け URL の組み立てにも使う）
  const allowedOrigin = env.ALLOWED_ORIGIN || DEFAULT_ORIGIN;
  if (!isOrigin(allowedOrigin)) {
    throw new ConfigError('ALLOWED_ORIGIN は https://example.com の形（末尾の / やパスなし）にしてください。');
  }

  // 接続元ヘッダーを信用するか
  const trust = env.TRUST_FLY_CLIENT_IP || 'false';
  if (trust !== 'true' && trust !== 'false') {
    throw new ConfigError('TRUST_FLY_CLIENT_IP は true か false にしてください。');
  }

  // YouTube の API キー（省略可）。省略した場合はチャットを取得しない
  const youtubeApiKey = env.YOUTUBE_API_KEY || '';
  if (youtubeApiKey && !/^[A-Za-z0-9_-]{10,200}$/.test(youtubeApiKey)) {
    throw new ConfigError('YOUTUBE_API_KEY の形式が違います。空白や引用符を含めずに指定してください。');
  }

  // 視聴者ページの Google 連携で使う OAuth クライアント ID（省略可）。公開される値で、ページに埋め込む
  const googleClientId = env.GOOGLE_OAUTH_CLIENT_ID || '';
  if (googleClientId && !/^[0-9]{1,30}(-[a-z0-9]{1,100})?\.apps\.googleusercontent\.com$/.test(googleClientId)) {
    throw new ConfigError('GOOGLE_OAUTH_CLIENT_ID の形式が違います。.apps.googleusercontent.com で終わるクライアント ID を、空白や引用符を含めずに指定してください。');
  }

  return {
    broadcasterKey,
    googleClientId,
    youtubeApiKey,
    port: Number(portText),
    host: env.HOST || '0.0.0.0',
    allowedOrigin,
    trustFlyClientIp: trust === 'true',
  };
}

/**
 * ブラウザが送る Origin ヘッダーと同じ形かを判定する。
 *
 * @param {string} value 判定する文字列。
 * @return {boolean} http / https のオリジンなら true。
 */
function isOrigin(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.origin === value;
  } catch {
    // URL として読めない値はオリジンではない
    return false;
  }
}

module.exports = { ConfigError, loadConfig };
