// 中継サーバーから届いたチャットは信用せず、型と長さを確かめて、直接取得と同じ形にする
const STATUSES = ['none', 'waiting', 'active', 'quota', 'error', 'config', 'unavailable', 'ended'];
const MESSAGE_ID = /^[\x21-\x7e]{1,256}$/;
const AUTHOR_KEY = /^[\w-]{0,32}$/;
const AVATAR_HOSTS = ['ggpht.com', 'googleusercontent.com'];

const clip = (value, max) => Array.from(value.slice(0, max * 2)).slice(0, max).join('');

// Google の画像配信ドメインの https だけを通す
function avatarUrl(value) {
  try {
    const url = new URL(value);
    const allowed = AVATAR_HOSTS.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
    if (url.protocol === 'https:' && allowed && !url.username && !url.password && !url.port) return url.href;
  } catch {}
  return '';
}

/**
 * @param {*} items 届いた items。
 * @return {Object[]} 一覧に追加するコメント。
 */
function relayComments(items) {
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    if (typeof item?.id !== 'string' || !MESSAGE_ID.test(item.id) || typeof item.text !== 'string' || !item.text) return [];
    const timestamp = new Date(item.at);
    if (typeof item.at !== 'number' || Number.isNaN(timestamp.getTime())) return [];
    return [{
      id: `youtube:${item.id}`,
      author: typeof item.name === 'string' && item.name ? clip(item.name, 60) : '視聴者',
      avatarUrl: avatarUrl(item.avatar),
      text: clip(item.text, 500),
      timestamp: timestamp.toISOString(),
      source: 'youtube',
      authorKey: typeof item.by === 'string' && AUTHOR_KEY.test(item.by) ? item.by : '',
    }];
  });
}

/**
 * @param {Object} message chatRemove。
 * @return {{ids: string[], authors: Object[]}} 消す対象。
 */
function relayRemovals({ ids, authors }) {
  return {
    ids: Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && MESSAGE_ID.test(id)) : [],
    authors: Array.isArray(authors)
      ? authors.filter(a => typeof a?.by === 'string' && AUTHOR_KEY.test(a.by) && Number.isFinite(a.before)).map(({ by, before }) => ({ by, before }))
      : [],
  };
}

module.exports = { STATUSES, avatarUrl, relayComments, relayRemovals };
