// 中継サーバーから届いたチャットは信用せず、型と長さを確かめて、直接取得と同じ形にする
const STATUSES = ['none', 'waiting', 'active', 'quota', 'error', 'config', 'unavailable', 'ended'];
const MESSAGE_ID = /^[\x21-\x7e]{1,256}$/;
const AUTHOR_KEY = /^[\w-]{0,32}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const validVideo = value => typeof value === 'string' && VIDEO_ID.test(value);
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
 * @param {Object} message chat。
 * @return {Object[]} 一覧に追加するコメント。
 */
function relayComments({ videoId, items }) {
  if (!validVideo(videoId) || !Array.isArray(items)) return [];
  return items.flatMap(item => {
    if (typeof item?.id !== 'string' || !MESSAGE_ID.test(item.id) || typeof item.text !== 'string' || !item.text) return [];
    const timestamp = new Date(item.at);
    if (typeof item.at !== 'number' || Number.isNaN(timestamp.getTime())) return [];
    return [{
      id: `youtube:${item.id}`,
      videoId,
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
 * 受け付ける形は docs/spec.md の「ライブチャット」。
 *
 * @param {Object} message chatRemove。
 * @return {?Object} 消す対象。使わない通知は null。
 *                   { videoId, ids, authors, all }（all は、その動画のコメントすべて）か、{ scope: 'room' }（部屋で受け取った動画の全部）。
 */
function relayRemovals({ scope, videoId, ids, authors, all }) {
  if (scope !== undefined) {
    const alone = [videoId, ids, authors, all].every(value => value === undefined);
    return scope === 'room' && alone ? { scope } : null;
  }
  if (!validVideo(videoId) || !Array.isArray(ids) || !Array.isArray(authors) || !['undefined', 'boolean'].includes(typeof all)) return null;
  return {
    videoId,
    ids: ids.filter(id => typeof id === 'string' && MESSAGE_ID.test(id)),
    authors: authors.filter(a => typeof a?.by === 'string' && AUTHOR_KEY.test(a.by) && Number.isFinite(a.before)).map(({ by, before }) => ({ by, before })),
    all: all === true,
  };
}

module.exports = { STATUSES, avatarUrl, relayComments, relayRemovals, validVideo };
