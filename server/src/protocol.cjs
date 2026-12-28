const REACTIONS = ['heart', 'clap', 'surprised', 'cracker', 'hundred'];
// 受け付ける絵文字は、視聴者ページのパネルに並べるものだけ
const EMOJIS = new Set(require('./viewer/emoji.js').flatMap(([, items]) => items.map(([emoji]) => emoji)));
// 1通の受信サイズの上限
const MAX_PAYLOAD_BYTES = 1024;
// 1通の中の、1種類あたりの回数の上限
const MAX_COUNT_PER_MESSAGE = 100;
// YouTube の動画 ID。空文字は映像の指定の解除
const VIDEO_ID = /^(?:[A-Za-z0-9_-]{11})?$/;

// 配信者が送れるメッセージと、type 以外の項目の型
const BROADCASTER_MESSAGES = {
  createRoom: {},
  joinRoom: { roomId: 'string' },
  endRoom: {},
  setReactionsEnabled: { enabled: 'boolean' },
  setVideo: { videoId: 'string' },
  subscribeChat: {},
};
// 省略できる項目。joinRoom の表示のオン／オフは、旧版の Mac アプリは送らない
const OPTIONAL_FIELDS = {
  joinRoom: { reactionsEnabled: 'boolean' },
};

/**
 * 受信した内容を JSON のオブジェクトとして読む。
 *
 * @param {Buffer} data 受信したテキストメッセージ。
 * @return {Object|null} 読めない場合とオブジェクト以外は null。
 */
function parseObject(data) {
  try {
    const value = JSON.parse(data.toString('utf8'));
    return isPlainObject(value) ? value : null;
  } catch {
    // 例外の文には受信内容が入るため、記録しない
    return null;
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 項目が過不足なく指定の名前だけかを判定する。
 *
 * @param {Object} value 判定するオブジェクト。
 * @param {string[]} keys 必要な項目名。
 * @return {boolean} 一致すれば true。
 */
function hasExactKeys(value, keys) {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

/**
 * 配信者のメッセージを検証する。
 *
 * @param {Buffer} data 受信したテキストメッセージ。
 * @return {Object|null} 不正な場合は null。
 */
function parseBroadcasterMessage(data) {
  const message = parseObject(data);
  // type は文字列だけを受け付ける
  if (!message || typeof message.type !== 'string' || !Object.hasOwn(BROADCASTER_MESSAGES, message.type)) {
    return null;
  }
  const fields = BROADCASTER_MESSAGES[message.type];
  const optional = Object.entries(OPTIONAL_FIELDS[message.type] ?? {}).filter(([name]) => Object.hasOwn(message, name));
  const expected = [...Object.entries(fields), ...optional];
  const valid = hasExactKeys(message, ['type', ...expected.map(([name]) => name)])
    && expected.every(([name, type]) => typeof message[name] === type)
    && (message.type !== 'setVideo' || VIDEO_ID.test(message.videoId));
  return valid ? message : null;
}

/**
 * 視聴者のリアクションを検証する。
 *
 * @param {Buffer} data 受信したテキストメッセージ。
 * @return {Object|null} 受け付ける種類ごとの回数（無ければ空）。形か回数が不正な場合は null。
 */
function parseReactionMessage(data) {
  const message = parseObject(data);
  if (!message || !hasExactKeys(message, ['type', 'counts']) || message.type !== 'reaction') {
    return null;
  }
  const { counts } = message;
  if (!isPlainObject(counts)) {
    return null;
  }
  const entries = Object.entries(counts);
  const valid = entries.length > 0 && entries.every(([, count]) => (
    Number.isInteger(count) && count >= 1 && count <= MAX_COUNT_PER_MESSAGE
  ));
  if (!valid) {
    return null;
  }
  // 知らない名前はその項目だけを捨てる。一覧を変えた後に開いたままのページで、ほかの分まで失わないため
  return Object.fromEntries(entries.filter(([name]) => REACTIONS.includes(name) || EMOJIS.has(name)));
}

module.exports = { EMOJIS, MAX_PAYLOAD_BYTES, REACTIONS, parseBroadcasterMessage, parseReactionMessage };
