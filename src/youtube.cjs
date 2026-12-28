const { authorKey } = require('./author-key.cjs');

function videoIdFrom(value) {
  const input = String(value || '').trim();
  if (/^[\w-]{11}$/.test(input)) return input;
  try {
    const url = new URL(input);
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error();
    if (url.hostname === 'youtu.be') {
      const id = url.pathname.split('/')[1];
      if (/^[\w-]{11}$/.test(id)) return id;
    }
    if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) {
      const id = url.searchParams.get('v') || url.pathname.match(/^\/(?:live|shorts)\/([\w-]{11})(?:\/|$)/)?.[1];
      if (/^[\w-]{11}$/.test(id || '')) return id;
    }
  } catch {}
  throw new Error('YouTubeの配信URL、または11文字の動画IDを入力してください。');
}

class YouTubeChat {
  constructor({ onComment, onStatus, onRemove = () => {}, fetchImpl = fetch, schedule = setTimeout, cancel = clearTimeout }) {
    Object.assign(this, { onComment, onStatus, onRemove, fetchImpl, schedule, cancel });
    this.status = { phase: 'idle', message: 'YouTube 未接続' };
    this.generation = 0;
  }

  update(phase, message) { this.status = { phase, message }; this.onStatus(); }

  disconnect() {
    this.generation++;
    this.cancel(this.timer);
    this.abort?.abort();
    this.key = null;
    this.token = null;
    this.chatId = null;
    this.update('idle', 'YouTube 未接続');
  }

  async request(resource, params) {
    const url = new URL(`https://www.googleapis.com/youtube/v3/${resource}`);
    url.search = new URLSearchParams(params).toString();
    let response;
    try {
      // YouTube への要求で転送を受け付けない
      response = await this.fetchImpl(url, { headers: { 'x-goog-api-key': this.key }, redirect: 'error', signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(15000)]) });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error('YouTubeに接続できません。ネットワークを確認して、再接続してください。');
    }
    const data = await response.json();
    if (!response.ok) {
      const reason = data.error?.errors?.[0]?.reason;
      const messages = {
        quotaExceeded: 'YouTube APIの本日の利用上限に達しました。',
        dailyLimitExceeded: 'YouTube APIの本日の利用上限に達しました。',
        liveChatEnded: 'ライブ配信が終了しました。',
        liveChatDisabled: 'この配信のチャットは無効です。',
        liveChatNotFound: 'ライブチャットが見つかりません。',
        keyInvalid: 'APIキーを確認してください。',
        accessNotConfigured: 'Google CloudでYouTube Data API v3を有効にしてください。',
        forbidden: '取得が許可されていません。APIキーの制限と配信の公開設定を確認してください。',
        rateLimitExceeded: '取得頻度の制限に達しました。時間を置いて再接続してください。',
      };
      throw new Error(messages[reason] || `YouTubeから取得できませんでした（HTTP ${response.status}）。APIキーと配信設定を確認してください。`);
    }
    return data;
  }

  async connect({ url, key }) {
    const videoId = videoIdFrom(url);
    if (typeof key !== 'string' || !key.trim()) throw new Error('APIキーを入力してください。');
    // ヘッダーで送れない文字があると fetch が送信前に失敗し、ネットワークの案内になるため、先に確かめる
    if (!/^[\x21-\x7e]+$/.test(key.trim())) throw new Error('APIキーを確認してください。');
    this.disconnect();
    this.videoId = videoId;
    const generation = this.generation;
    this.abort = new AbortController();
    this.key = key.trim();
    this.update('connecting', 'YouTubeに接続しています…');
    try {
      const video = await this.request('videos', { part: 'liveStreamingDetails', id: videoId });
      if (generation !== this.generation) return;
      this.chatId = video.items?.[0]?.liveStreamingDetails?.activeLiveChatId;
      if (!this.chatId) throw new Error('公開中のライブチャットが見つかりません。配信が開始済みか確認してください。');
      await this.poll(generation, true);
    } catch (error) {
      if (generation !== this.generation) return;
      this.key = null;
      this.update('error', error.message);
      throw error;
    }
  }

  // 応答の中の削除と追放を、まとめて通知する。
  // 返すのは、配信の終了が含まれるか（ended）と、本文がこの応答の削除と追放に当たるか（removes）
  moderate(items) {
    const ids = new Set();
    const banned = new Map();
    const channelKey = item => authorKey(item.snippet.authorChannelId || item.authorDetails?.channelId);
    let ended = false;
    for (const item of items) {
      const snippet = item?.snippet;
      if (snippet?.type === 'messageDeletedEvent') ids.add(snippet.messageDeletedDetails?.deletedMessageId);
      else if (snippet?.type === 'tombstone') ids.add(item.id);
      else if (snippet?.type === 'userBannedEvent') {
        const by = authorKey(snippet.userBannedDetails?.bannedUserDetails?.channelId);
        if (by) banned.set(by, Math.max(Date.parse(snippet.publishedAt) || Date.now(), banned.get(by) ?? 0));
      } else if (snippet?.type === 'chatEndedEvent') ended = true;
    }
    const valid = [...ids].filter(id => typeof id === 'string' && id);
    const authors = [...banned].map(([by, before]) => ({ by, before }));
    if (valid.length || authors.length) this.onRemove({ videoId: this.videoId, ids: valid, authors });
    const removes = item => ids.has(item.id) || Date.parse(item.snippet.publishedAt) <= banned.get(channelKey(item));
    return { ended, removes };
  }

  async poll(generation, initial = false) {
    try {
      const data = await this.request('liveChat/messages', { liveChatId: this.chatId, part: 'snippet,authorDetails', maxResults: '200', ...(this.token ? { pageToken: this.token } : {}) });
      if (generation !== this.generation) return;
      this.token = data.nextPageToken;
      const items = data.items || [];
      // 同じ応答の削除と追放を、本文より先に反映する
      const { ended, removes } = this.moderate(items);
      for (const item of items) {
        const snippet = item?.snippet;
        if (['messageDeletedEvent', 'tombstone', 'userBannedEvent', 'chatEndedEvent'].includes(snippet?.type)) continue;
        if (snippet?.hasDisplayContent && snippet.displayMessage && !removes(item)) {
          this.onComment({ id: `youtube:${item.id}`, videoId: this.videoId, author: item.authorDetails?.displayName || '視聴者', avatarUrl: item.authorDetails?.profileImageUrl || '', text: snippet.displayMessage, timestamp: snippet.publishedAt, source: 'youtube', authorKey: authorKey(snippet.authorChannelId || item.authorDetails?.channelId) });
        }
      }
      if (data.offlineAt || ended) { this.key = null; this.update('idle', 'ライブ配信が終了しました。'); return; }
      this.update('connected', 'YouTube 接続中');
      // YouTubeが指定した間隔を守り、過剰な取得を防ぐ。
      this.timer = this.schedule(() => this.poll(generation), Math.max(5000, Number(data.pollingIntervalMillis) || 5000));
    } catch (error) {
      if (generation !== this.generation) return;
      this.key = null;
      this.update('error', error.message);
      if (initial) throw error;
    }
  }
}
module.exports = { YouTubeChat, videoIdFrom };
