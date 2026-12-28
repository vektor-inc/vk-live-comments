// 視聴者本人のアクセストークンで、ブラウザから YouTube Data API を呼ぶ。
// トークンは Authorization ヘッダーにだけ載せ、URL・ログ・戻り値には含めない
(() => {
  const BASE_URL = 'https://www.googleapis.com/youtube/v3/';
  const TIMEOUT_MS = 15000;
  const AVATAR_HOSTS = ['ggpht.com', 'googleusercontent.com'];
  const MAX_AVATAR_URL = 2048;

  // 中継サーバーの chat-items.cjs と同じ基準で、Google の画像配信ドメインの https だけを通す
  function avatarUrl(value) {
    try {
      const url = new URL(value);
      const allowed = AVATAR_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
      if (url.protocol === 'https:' && allowed && !url.username && !url.password && !url.port && url.href.length <= MAX_AVATAR_URL) {
        return url.href;
      }
    } catch {
      // URL として読めない値は使わない
    }
    return '';
  }

  /**
   * @param {Object} options
   * @param {Function} options.fetch fetch。
   * @param {Object} options.clock setTimeout、clearTimeout。
   * @return {Object} channel、liveChatId、insert。どれも { ok: true, ... } か { ok: false, status, reason } を返し、例外を投げない。
   */
  window.createYouTubeClient = ({ fetch, clock }) => {
    async function request(token, path, params, body) {
      const controller = new AbortController();
      const timer = clock.setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const headers = { Authorization: `Bearer ${token}` };
        if (body) headers['Content-Type'] = 'application/json';
        const response = await fetch(`${BASE_URL}${path}?${new URLSearchParams(params)}`, {
          method: body ? 'POST' : 'GET',
          headers,
          body: body && JSON.stringify(body),
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          signal: controller.signal,
        });
        // 投稿は HTTP の状態だけで成功にする。本文を読めなくても、投稿は済んでいる
        if (response.ok) return body ? { ok: true } : { ok: true, data: await response.json() };
        // エラーの本文は理由の分類だけに使い、画面には出さない
        const error = await response.json().catch(() => null);
        const reason = error?.error?.errors?.[0]?.reason;
        return { ok: false, status: response.status, reason: typeof reason === 'string' ? reason : '' };
      } catch {
        // 通信の失敗と時間切れ。例外の内容は、記録も表示もしない
        return { ok: false, status: 0, reason: 'network' };
      } finally {
        clock.clearTimeout(timer);
      }
    }

    return {
      // 投稿先になるチャンネル。チャンネルが無い場合は channel が null
      async channel(token) {
        const result = await request(token, 'channels', { part: 'snippet', mine: 'true' });
        if (!result.ok) return result;
        const item = result.data?.items?.[0];
        if (!item) return { ok: true, channel: null };
        const { title, thumbnails } = item.snippet ?? {};
        if (typeof title !== 'string') return { ok: false, status: 200, reason: '' };
        return { ok: true, channel: { id: String(item.id), title, avatar: avatarUrl(thumbnails?.default?.url) } };
      },

      // 動画のライブチャット。配信中でない、またはチャットが無効の場合は空文字
      async liveChatId(token, videoId) {
        const result = await request(token, 'videos', { part: 'liveStreamingDetails', id: videoId });
        if (!result.ok) return result;
        const id = result.data?.items?.[0]?.liveStreamingDetails?.activeLiveChatId;
        return { ok: true, liveChatId: typeof id === 'string' ? id : '' };
      },

      async insert(token, liveChatId, text) {
        // status が 0（HTTP の応答が無い）と 5xx の失敗は、投稿できたかどうかが分からない
        return request(token, 'liveChat/messages', { part: 'snippet' }, {
          snippet: { liveChatId, type: 'textMessageEvent', textMessageDetails: { messageText: text } },
        });
      },
    };
  };
  window.youtubeAvatarUrl = avatarUrl;
})();
