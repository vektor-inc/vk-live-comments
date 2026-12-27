// YouTube の応答は信用せず、型と長さを確かめてから使う
const { authorKey } = require('./author-key.cjs');

const MAX_ITEMS = 500;
const MAX_NAME = 60;
const MAX_TEXT = 500;
const MAX_URL = 512;
const MESSAGE_ID = /^[\x21-\x7e]{1,256}$/;
const AVATAR_HOSTS = ['ggpht.com', 'googleusercontent.com'];

// 文字数（コードポイント）で切り詰める。制御文字と壊れた文字は、送る量が膨らまないように置き換える
function clip(value, max) {
  if (typeof value !== 'string') return '';
  const clean = value.slice(0, max * 2).toWellFormed().replace(/[\u0000-\u001f\u007f]/g, ' ');
  return Array.from(clean).slice(0, max).join('');
}

// Google の画像配信ドメインの https だけを通す
function avatarUrl(value) {
  try {
    const url = new URL(value);
    const allowed = AVATAR_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
    if (url.protocol === 'https:' && allowed && !url.username && !url.password && !url.port && url.href.length <= MAX_URL) {
      return url.href;
    }
  } catch {
    // URL として読めない値は使わない
  }
  return '';
}

const validId = (value) => typeof value === 'string' && MESSAGE_ID.test(value);

// 1件を、追加・削除・追放・終了のどれかにする。扱わないものは null
function parseItem(item, now) {
  const snippet = item?.snippet;
  const published = Date.parse(snippet?.publishedAt);
  const at = Number.isFinite(published) ? published : now;
  switch (snippet?.type) {
    case 'textMessageEvent': {
      const text = clip(snippet.displayMessage || snippet.textMessageDetails?.messageText, MAX_TEXT);
      if (!validId(item.id) || !text || snippet.hasDisplayContent === false) return null;
      const author = item.authorDetails;
      return {
        kind: 'message',
        message: {
          id: item.id,
          name: clip(author?.displayName, MAX_NAME) || '視聴者',
          text,
          avatar: avatarUrl(author?.profileImageUrl),
          by: authorKey(snippet.authorChannelId || author?.channelId),
          at,
        },
      };
    }
    // 削除は、削除イベントと、元の ID に残る墓標（tombstone）の両方の形がある
    case 'messageDeletedEvent': {
      const id = snippet.messageDeletedDetails?.deletedMessageId;
      return validId(id) ? { kind: 'delete', id } : null;
    }
    case 'tombstone':
      return validId(item.id) ? { kind: 'delete', id: item.id } : null;
    // 永久の追放と一時的な追放を、同じく扱う
    case 'userBannedEvent': {
      const by = authorKey(snippet.userBannedDetails?.bannedUserDetails?.channelId);
      return by ? { kind: 'ban', by, before: at } : null;
    }
    case 'chatEndedEvent':
      return { kind: 'end' };
    default:
      return null;
  }
}

/**
 * @param {*} items 応答の items。
 * @param {number} now 日時が読めない場合に使う時刻。
 * @return {Object[]} 順に適用する操作。
 */
function parseItems(items, now) {
  if (!Array.isArray(items)) return [];
  const result = [];
  for (const item of items.slice(-MAX_ITEMS)) {
    try {
      const parsed = parseItem(item, now);
      if (parsed) result.push(parsed);
    } catch {
      // 1件の不正なデータで、ほかを止めない
    }
  }
  return result;
}

module.exports = { avatarUrl, clip, parseItems };
