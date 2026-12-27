const { test } = require('node:test');
const assert = require('node:assert/strict');
const { videoIdFrom, YouTubeChat } = require('../src/youtube.cjs');

test('配信URLを識別し、YouTube以外のURLを拒否する', () => {
  for (const url of ['abcdefghijk', 'https://youtu.be/abcdefghijk?t=1', 'https://www.youtube.com/watch?v=abcdefghijk', 'https://youtube.com/live/abcdefghijk']) assert.equal(videoIdFrom(url), 'abcdefghijk');
  for (const url of ['https://youtube.com.evil.example/watch?v=abcdefghijk', 'https://example.com/abcdefghijk', 'bad']) assert.throws(() => videoIdFrom(url));
});

test('チャットを取得し、指定された取得間隔を守る。切断でキーを破棄する', async () => {
  const received = [];
  let interval;
  let cancelled;
  const chat = new YouTubeChat({
    onComment: c => received.push(c), onStatus() {},
    schedule: (_fn, delay) => { interval = delay; return 7; }, cancel: id => { cancelled = id; },
    fetchImpl: async url => ({ ok: true, json: async () => url.pathname.endsWith('/videos')
      ? { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] }
      : { nextPageToken: 'page2', pollingIntervalMillis: 12000, items: [{ id: 'one', snippet: { hasDisplayContent: true, displayMessage: '<img src=x onerror=alert(1)>', publishedAt: '2026-12-14T09:00:00Z' }, authorDetails: { displayName: '視聴者', profileImageUrl: 'https://yt3.ggpht.com/test-avatar=s88' } }] } }),
  });
  await chat.connect({ url: 'abcdefghijk', key: 'test-key' });
  assert.equal(chat.status.phase, 'connected');
  assert.equal(interval, 12000);
  assert.equal(received[0].text, '<img src=x onerror=alert(1)>');
  assert.equal(received[0].avatarUrl, 'https://yt3.ggpht.com/test-avatar=s88');
  chat.disconnect();
  assert.equal(chat.key, null);
  assert.equal(cancelled, 7);
});

test('動画とチャットの取得で、APIキーをヘッダーで送る', async () => {
  const requests = [];
  const chat = new YouTubeChat({
    onComment() {}, onStatus() {}, schedule: () => 1, cancel() {},
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => url.pathname.endsWith('/videos')
        ? { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] }
        : { nextPageToken: 'page2', items: [] } };
    },
  });
  await chat.connect({ url: 'abcdefghijk', key: 'dummy-api-key' });
  assert.deepEqual(requests.map(({ url }) => url.pathname), ['/youtube/v3/videos', '/youtube/v3/liveChat/messages']);
  for (const { url, options } of requests) {
    assert.equal(url.href.includes('dummy-api-key'), false);
    assert.equal(url.searchParams.has('key'), false);
    assert.equal(options.headers['x-goog-api-key'], 'dummy-api-key');
    // YouTube への要求で転送を受け付けない
    assert.equal(options.redirect, 'error');
  }
  chat.disconnect();
});

test('接続待ちの間に切断しても、遅れてコメントを取得しない', async () => {
  let resolve;
  let calls = 0;
  const chat = new YouTubeChat({ onComment() { assert.fail('切断後の受信'); }, onStatus() {}, fetchImpl: () => { calls++; return new Promise(r => { resolve = r; }); } });
  const pending = chat.connect({ url: 'abcdefghijk', key: 'test-key' });
  chat.disconnect();
  resolve({ ok: true, json: async () => ({ items: [{ liveStreamingDetails: { activeLiveChatId: 'late' } }] }) });
  await pending;
  assert.equal(chat.status.phase, 'idle');
  assert.equal(calls, 1);
  assert.equal(chat.key, null);
});

test('利用上限エラーでは取得を止め、APIキーをエラーへ出さない', async () => {
  const chat = new YouTubeChat({ onComment() {}, onStatus() {}, schedule() { assert.fail('エラー後の再取得'); }, fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ error: { message: 'SECRET', errors: [{ reason: 'quotaExceeded' }] } }) }) });
  await assert.rejects(chat.connect({ url: 'abcdefghijk', key: 'SECRET' }), /本日の利用上限/);
  assert.equal(chat.status.phase, 'error');
  assert.equal(chat.key, null);
  assert.doesNotMatch(chat.status.message, /SECRET/);
});

test('ヘッダーで送れない文字を含むAPIキーは、要求を送らずにキーの確認を案内する', async () => {
  let statusChanges = 0;
  const chat = new YouTubeChat({ onComment() {}, onStatus() { statusChanges++; }, fetchImpl: () => assert.fail('要求の送信') });
  // ゼロ幅スペース、全角文字、途中の改行
  for (const key of ['dummy\u200b-api-key', 'dummy-ａｐｉ-key', 'dummy-api\nkey']) {
    await assert.rejects(chat.connect({ url: 'abcdefghijk', key }), { message: 'APIキーを確認してください。' });
  }
  // 空のキーの場合と同じく、接続の状態は変えない
  assert.equal(statusChanges, 0);
  assert.equal(chat.status.phase, 'idle');
});

test('前後に空白や改行があるAPIキーは、除いて送る', async () => {
  const sent = [];
  const chat = new YouTubeChat({
    onComment() {}, onStatus() {}, schedule: () => 1, cancel() {},
    fetchImpl: async (url, options) => {
      sent.push(options.headers['x-goog-api-key']);
      return { ok: true, json: async () => url.pathname.endsWith('/videos')
        ? { items: [{ liveStreamingDetails: { activeLiveChatId: 'chat' } }] }
        : { items: [] } };
    },
  });
  await chat.connect({ url: 'abcdefghijk', key: ' \u3000dummy-api-key\r\n' });
  assert.deepEqual(sent, ['dummy-api-key', 'dummy-api-key']);
  chat.disconnect();
});
