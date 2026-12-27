const { MAX_PAYLOAD_BYTES } = require('./protocol.cjs');

const DEFAULT_ORIGIN = 'https://live.vektor-inc.co.jp';
// 推測されにくいキーにするための下限
const MIN_KEY_LENGTH = 32;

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
 * @return {{broadcasterKey: string, port: number, host: string, allowedOrigin: string, trustFlyClientIp: boolean}} 設定。
 */
function loadConfig(env) {
  // 配信者の接続キー
  const broadcasterKey = env.BROADCASTER_KEY || '';
  if (!broadcasterKey.trim()) {
    throw new ConfigError('環境変数 BROADCASTER_KEY が未設定か空です。');
  }
  if (broadcasterKey !== broadcasterKey.trim() || broadcasterKey.length < MIN_KEY_LENGTH) {
    throw new ConfigError(`BROADCASTER_KEY は前後に空白の無い ${MIN_KEY_LENGTH} 文字以上にしてください。`);
  }
  // 認証メッセージ全体が受信サイズの上限を超えると、正しいキーでも認証できない
  if (Buffer.byteLength(JSON.stringify({ type: 'auth', key: broadcasterKey })) > MAX_PAYLOAD_BYTES) {
    throw new ConfigError(`BROADCASTER_KEY が長すぎます。認証メッセージ全体が ${MAX_PAYLOAD_BYTES} バイト以内になる長さにしてください。`);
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

  return {
    broadcasterKey,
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
