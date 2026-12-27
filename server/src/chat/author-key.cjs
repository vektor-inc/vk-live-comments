const crypto = require('node:crypto');

/**
 * 投稿者のチャンネル ID を、追放の反映に使う短い目印にする。チャンネル ID そのものは配らない。
 * Mac アプリの直接取得と同じ値にすること（src/author-key.cjs と一致させる）。
 *
 * @param {*} channelId チャンネル ID。
 * @return {string} 目印。ID が無ければ空文字。
 */
function authorKey(channelId) {
  if (typeof channelId !== 'string' || !channelId) return '';
  return crypto.createHash('sha256').update(`vk-live-comments:${channelId}`).digest('base64url').slice(0, 16);
}

module.exports = { authorKey };
