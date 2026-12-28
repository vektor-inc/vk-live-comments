// 視聴者ページのコメント投稿（YouTube の呼び出しと、連携・投稿の状態）の単体テスト。Google と YouTube は偽物にする
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createFakeClock } = require('./helpers.cjs');

const VIDEO = 'dQw4w9WgXcQ';
const OTHER = 'abcdefghijk';
const TOKEN = 'ya29.dummy-access-token';
const window = {};
const context = { window, URL, URLSearchParams, AbortController };
for (const file of ['youtube-post.js', 'composer.js', 'view-state.js']) {
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/viewer', file), 'utf8'), context);
}
const { createYouTubeClient, createComposer, youtubeAvatarUrl, streamTarget } = window;

const settle = () => new Promise((resolve) => setImmediate(resolve));
// vm の中の配列や結果は、外の型にそろえてから比べる
const plain = (value) => JSON.parse(JSON.stringify(value));
const text = (parts) => parts.join('');
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

const CHANNEL = { id: 'UC1', title: 'サンプルチャンネル', avatar: 'https://yt3.ggpht.com/a' };

function setup({ configured = true, stream = { target: 'ready', videoId: VIDEO }, youtube = {} } = {}) {
  const calls = { channel: [], liveChatId: [], insert: [], revoke: [], requests: [], sent: [] };
  const state = { stream: { ...stream }, load: null, now: 0 };
  const clock = createFakeClock();
  const fake = {
    channel: async () => ({ ok: true, channel: CHANNEL }),
    liveChatId: async (token, videoId) => ({ ok: true, liveChatId: `chat-${videoId}` }),
    insert: async () => ({ ok: true }),
    ...youtube,
  };
  const record = (name) => (...args) => {
    calls[name].push(args);
    return fake[name](...args);
  };
  const composer = createComposer({
    youtube: { channel: record('channel'), liveChatId: record('liveChatId'), insert: record('insert') },
    clock: { wallNow: () => clock.now() + state.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
    google: configured ? {
      load: (done) => { state.load = done; },
      request: (handlers) => calls.requests.push(handlers),
      revoke: (token, done) => calls.revoke.push({ token, done }),
    } : null,
    verify: () => ({ ...state.stream }),
    onSent: (value) => calls.sent.push(value),
  });
  const setStream = (next) => {
    state.stream = next;
    composer.setStream(next);
  };
  composer.start();
  composer.setStream(state.stream);
  state.load?.(true);
  const view = () => composer.view();
  const answer = (response = {}) => calls.requests.at(-1).response({ accessToken: TOKEN, expiresIn: 3600, granted: true, ...response });
  const link = async () => {
    composer.connect();
    answer();
    await settle();
  };
  return { composer, calls, state, clock, view, answer, link, setStream };
}

test('未連携では、説明と連携ボタンと YouTube へのリンクを出し、入力欄は出さない', () => {
  const { view } = setup();
  assert.equal(view().mode, 'unlinked');
  assert.equal(text(view().message), '視聴・チャットの閲覧・リアクションは、連携なしで使えます。');
  assert.equal(view().connect, 'Google で連携してコメントする');
  assert.equal(view().form, false);
  assert.equal(view().link, `https://www.youtube.com/watch?v=${VIDEO}`);
});

test('連携の設定が無い場合は、YouTube へのリンクだけを出し、映像が無ければ何も出さない', () => {
  const t = setup({ configured: false });
  assert.deepEqual([t.view().mode, t.view().connect, t.view().message.length, t.view().form], ['none', '', 0, false]);
  assert.equal(t.view().link, `https://www.youtube.com/watch?v=${VIDEO}`);
  t.setStream({ target: 'none', videoId: '' });
  assert.equal(t.view().link, '');
});

test('連携すると、投稿先のチャンネルを取得して入力欄を出す', async () => {
  const t = setup();
  t.composer.connect();
  assert.equal(t.calls.requests.length, 1);
  assert.equal(text(t.view().message), 'Google の画面で、連携を進めてください。');
  t.answer();
  assert.equal(t.view().mode, 'loading');
  assert.equal(t.view().form, false);
  await settle();
  assert.equal(t.view().mode, 'linked');
  assert.deepEqual(plain(t.view().channel), CHANNEL);
  assert.equal(t.view().canSend, true);
  assert.equal(t.view().link, '');
});

test('連携できなかった理由を出し、もう一度ボタンを押せる', async () => {
  const cases = [
    [(t) => t.calls.requests.at(-1).error('popup_closed'), /閉じられた/],
    [(t) => t.calls.requests.at(-1).error('popup_failed_to_open'), /ポップアップを許可/],
    [(t) => t.calls.requests.at(-1).error('unknown'), /連携できませんでした/],
    [(t) => t.calls.requests.at(-1).response({ error: 'access_denied' }), /許可しなかった/],
    [(t) => t.answer({ granted: false }), /チェックを入れてください/],
  ];
  for (const [fail, expected] of cases) {
    const t = setup();
    t.composer.connect();
    fail(t);
    await settle();
    assert.match(text(t.view().notice), expected);
    assert.equal(t.view().mode, 'unlinked');
    assert.equal(t.view().connect, 'Google で連携してコメントする');
    assert.equal(t.calls.channel.length, 0);
  }
});

test('ライブラリを読み込めない場合は連携を始めず、もう一度読み込める', () => {
  const t = setup();
  t.state.load(false);
  assert.match(text(t.view().notice), /読み込めませんでした/);
  assert.equal(t.view().retryLibrary, true);
  assert.equal(t.view().connectReady, false);
  t.composer.connect();
  assert.equal(t.calls.requests.length, 0);
  t.composer.retryLibrary();
  t.state.load(true);
  assert.deepEqual([t.view().retryLibrary, t.view().connectReady, t.view().notice.length], [false, true, 0]);
});

test('チャンネルが無いアカウントには作成の案内を出し、許可を取り消す', async () => {
  for (const response of [{ ok: true, channel: null }, { ok: false, status: 401, reason: 'youtubeSignupRequired' }]) {
    const t = setup({ youtube: { channel: async () => response } });
    await t.link();
    assert.equal(t.view().mode, 'nochannel');
    assert.match(text(t.view().message), /YouTube チャンネルがありません/);
    assert.equal(t.view().createChannel, true);
    assert.equal(t.view().form, false);
    assert.equal(t.calls.revoke.length, 1);
  }
});

test('送信は配信のチャットへ1回だけ行い、二重に送らない', async () => {
  const pending = deferred();
  const t = setup({ youtube: { insert: () => pending.promise } });
  await t.link();
  t.composer.send(' こんにちは ');
  t.composer.send('こんにちは');
  await settle();
  assert.equal(t.view().sending, true);
  assert.equal(t.view().canSend, false);
  assert.deepEqual(t.calls.insert.map((args) => args.slice(1)), [[`chat-${VIDEO}`, 'こんにちは']]);
  pending.resolve({ ok: true });
  await settle();
  assert.deepEqual(t.calls.sent, [' こんにちは ']);
  assert.equal(t.view().canSend, true);
  // 同じ映像では、チャットを調べ直さない
  t.composer.send('2回目');
  await settle();
  assert.equal(t.calls.liveChatId.length, 1);
  t.composer.send('   ');
  assert.equal(t.calls.insert.length, 2);
});

test('投稿に失敗した理由を出し、入力した文は消さない', async () => {
  const cases = [
    [{ status: 0, reason: 'network' }, /通信状況を確認して/],
    [{ status: 403, reason: 'liveChatEnded' }, /終了した/],
    [{ status: 403, reason: 'liveChatDisabled' }, /無効/],
    [{ status: 404, reason: 'liveChatNotFound' }, /利用できない/],
    [{ status: 403, reason: 'rateLimitExceeded' }, /回数の上限/],
    [{ status: 403, reason: 'quotaExceeded' }, /本日の投稿の上限/],
    [{ status: 400, reason: 'messageTextInvalid' }, /この内容は送信できません/],
    [{ status: 403, reason: 'forbidden' }, /このチャンネルでは/],
    [{ status: 500, reason: 'constructor' }, /通信状況を確認して/],
  ];
  for (const [failure, expected] of cases) {
    const t = setup({ youtube: { insert: async () => ({ ok: false, ...failure }) } });
    await t.link();
    await t.composer.send('こんにちは');
    assert.match(text(t.view().error), expected, failure.reason);
    assert.deepEqual([t.view().mode, t.view().canSend, t.calls.sent.length], ['linked', true, 0]);
    assert.equal(t.view().link, `https://www.youtube.com/watch?v=${VIDEO}`);
  }
});

test('配信中のチャットが無い映像には、投稿しない', async () => {
  const t = setup({ youtube: { liveChatId: async () => ({ ok: true, liveChatId: '' }) } });
  await t.link();
  await t.composer.send('こんにちは');
  assert.equal(t.calls.insert.length, 0);
  assert.match(text(t.view().error), /利用できない/);
});

test('有効期限が切れると再連携を案内し、連携し直すと投稿先を取り直す', async () => {
  const channels = [CHANNEL, { id: 'UC2', title: '別のチャンネル', avatar: '' }];
  const t = setup({ youtube: { channel: async () => ({ ok: true, channel: channels.shift() }) } });
  await t.link();
  t.clock.advance((3600 - 30) * 1000);
  assert.equal(t.view().mode, 'expired');
  assert.match(text(t.view().message), /有効期限が切れました。入力中のコメントは残っています。/);
  assert.equal(t.view().connect, 'Google でもう一度連携する');
  assert.equal(t.view().channel, null);
  // 閉じた場合は、期限切れの案内のまま
  t.composer.connect();
  t.calls.requests.at(-1).error('popup_closed');
  assert.equal(t.view().mode, 'expired');
  await t.link();
  assert.equal(t.view().channel.title, '別のチャンネル');
});

test('タイマーが遅れても、期限を過ぎていれば送らない', async () => {
  const t = setup();
  await t.link();
  t.state.now = 3600 * 1000;
  await t.composer.send('こんにちは');
  assert.equal(t.view().mode, 'expired');
  assert.equal(t.calls.liveChatId.length + t.calls.insert.length, 0);
});

test('送信の応答が 401 なら期限切れ、権限の不足なら連携し直しにする', async () => {
  const expired = setup({ youtube: { insert: async () => ({ ok: false, status: 401, reason: 'authError' }) } });
  await expired.link();
  await expired.composer.send('こんにちは');
  assert.equal(expired.view().mode, 'expired');

  const scope = setup({ youtube: { insert: async () => ({ ok: false, status: 403, reason: 'insufficientPermissions' }) } });
  await scope.link();
  await scope.composer.send('こんにちは');
  assert.equal(scope.view().mode, 'unlinked');
  assert.match(text(scope.view().notice), /許可されませんでした/);
});

test('連携を解除するとトークンを取り消し、未連携の表示に戻す', async () => {
  const t = setup();
  await t.link();
  t.composer.unlink();
  assert.deepEqual(t.calls.revoke.map(({ token }) => token), [TOKEN]);
  assert.deepEqual([t.view().mode, t.view().channel, t.view().form], ['unlinked', null, false]);
  await t.composer.send('こんにちは');
  assert.equal(t.calls.insert.length, 0);
  t.calls.revoke[0].done(false);
  assert.match(text(t.view().notice), /Google 側の解除を確認できなかった/);
  assert.equal(t.view().securityLink, true);
});

test('解除や別の連携の後に届いた、前の連携の応答は使わない', async () => {
  // チャンネルの取得中に解除はできないため、期限切れを挟んで連携し直す
  const slow = deferred();
  let first = true;
  const t = setup({ youtube: { channel: () => {
    if (!first) return Promise.resolve({ ok: true, channel: { id: 'UC2', title: '新しい', avatar: '' } });
    first = false;
    return slow.promise;
  } } });
  t.composer.connect();
  t.answer();
  t.clock.advance(3600 * 1000);
  await t.link();
  slow.resolve({ ok: true, channel: CHANNEL });
  await settle();
  assert.equal(t.view().channel.title, '新しい');

  const sending = deferred();
  const u = setup({ youtube: { insert: () => sending.promise } });
  await u.link();
  const done = u.composer.send('こんにちは');
  await settle();
  u.composer.unlink();
  await u.link();
  sending.resolve({ ok: false, status: 403, reason: 'forbidden' });
  await done;
  assert.equal(u.view().error.length, 0);
  assert.equal(u.view().canSend, true);
  // 解除の結果が、連携し直した後に届いた場合
  u.calls.revoke[0].done(false);
  assert.equal(u.view().notice.length, 0);

  // 前の操作の連携の画面からの通知
  const v = setup();
  v.composer.connect();
  const [old] = v.calls.requests;
  v.composer.connect();
  old.response({ accessToken: 'old', expiresIn: 3600, granted: true });
  old.error('popup_closed');
  assert.equal(v.calls.channel.length, 0);
  assert.equal(v.view().notice.length, 0);
});

test('映像が変わった間に調べたチャットへは、投稿しない', async () => {
  const found = deferred();
  const t = setup({ youtube: { liveChatId: () => found.promise } });
  await t.link();
  const done = t.composer.send('こんにちは');
  t.setStream({ target: 'ready', videoId: OTHER });
  found.resolve({ ok: true, liveChatId: 'old-chat' });
  await done;
  assert.equal(t.calls.insert.length, 0);
  assert.match(text(t.view().error), /映像が変わったため/);
  assert.equal(t.view().canSend, true);
});

test('映像が変われば、新しい映像のチャットを調べる', async () => {
  const t = setup();
  await t.link();
  await t.composer.send('1');
  t.setStream({ target: 'ready', videoId: OTHER });
  await t.composer.send('2');
  assert.deepEqual(t.calls.insert.map(([, chat]) => chat), [`chat-${VIDEO}`, `chat-${OTHER}`]);
});

test('接続が切れた間と映像が無い間は送らず、終了後は入力欄を出さない', async () => {
  const t = setup();
  await t.link();
  t.setStream({ target: 'offline', videoId: VIDEO });
  assert.match(text(t.view().hint), /接続が切れている間/);
  assert.equal(t.view().canSend, false);
  await t.composer.send('こんにちは');
  t.setStream({ target: 'none', videoId: '' });
  assert.match(text(t.view().hint), /映像が指定されると/);
  await t.composer.send('こんにちは');
  assert.equal(t.calls.insert.length, 0);

  t.setStream({ target: 'closed', videoId: VIDEO });
  // 終了後も、投稿先と解除は残す
  assert.deepEqual([t.view().mode, t.view().form, t.view().link, t.view().channel.title], ['linked', false, '', CHANNEL.title]);
  t.composer.unlink();
  assert.deepEqual([t.view().mode, t.view().connect, t.view().message.length, t.view().link], ['none', '', 0, '']);
});

test('接続の状態から、投稿先にできる映像を決める', () => {
  const base = { phase: 'connected', chatStatus: 'active', closeReason: '', videoId: VIDEO };
  const target = (change) => streamTarget({ ...base, ...change }).target;
  assert.equal(target({}), 'ready');
  // 中継サーバーがチャットを取得できない場合も、YouTube への投稿はできる
  assert.equal(target({ chatStatus: 'disabled' }), 'ready');
  assert.equal(target({ videoId: '' }), 'none');
  assert.equal(target({ videoId: null }), 'waiting');
  assert.equal(target({ phase: 'connecting' }), 'waiting');
  for (const phase of ['reconnecting', 'failed', 'incompatible']) assert.equal(target({ phase }), 'offline', phase);
  for (const change of [{ chatStatus: 'ended' }, { phase: 'closed' }, { phase: 'unavailable' }]) assert.equal(target(change), 'closed');
  assert.equal(streamTarget({ ...base, videoId: 'javascript:' }).videoId, '');
  // 再接続の直後で、映像の指定がまだ届いていない場合は、切断前の映像へ送らない
  assert.equal(streamTarget(base, false).target, 'waiting');
});

test('アイコンの URL は、Google の画像配信ドメインの https だけを使う', () => {
  assert.equal(youtubeAvatarUrl('https://yt3.ggpht.com/a'), 'https://yt3.ggpht.com/a');
  for (const url of ['http://yt3.ggpht.com/a', 'https://ggpht.com.example.test/a', 'https://user@yt3.ggpht.com/a', 'https://yt3.ggpht.com:8443/a', 'javascript:alert(1)', undefined]) {
    assert.equal(youtubeAvatarUrl(url), '', String(url));
  }
});

test('YouTube の呼び出しは、トークンをヘッダーにだけ載せ、失敗は理由だけを返す', async () => {
  const requests = [];
  const responses = [
    { ok: true, json: async () => ({ items: [{ id: 'UC1', snippet: { title: '<b>名前</b>', thumbnails: { default: { url: 'https://example.test/a' } } } }] }) },
    { ok: true, json: async () => ({ items: [{ liveStreamingDetails: { activeLiveChatId: 'chat1' } }] }) },
    { ok: true, json: async () => ({}) },
    { ok: false, status: 403, json: async () => ({ error: { message: TOKEN, errors: [{ reason: 'liveChatEnded' }] } }) },
    { ok: false, status: 502, json: async () => { throw new Error('html'); } },
  ];
  const client = createYouTubeClient({
    clock: createFakeClock(),
    fetch: async (url, options) => {
      requests.push({ url, options });
      const next = responses.shift();
      if (!next) throw new Error(`failed ${TOKEN}`);
      return next;
    },
  });
  assert.deepEqual(plain(await client.channel(TOKEN)), { ok: true, channel: { id: 'UC1', title: '<b>名前</b>', avatar: '' } });
  assert.deepEqual(plain(await client.liveChatId(TOKEN, VIDEO)), { ok: true, liveChatId: 'chat1' });
  assert.deepEqual(plain(await client.insert(TOKEN, 'chat1', 'やあ')), { ok: true });
  assert.deepEqual(plain(await client.insert(TOKEN, 'chat1', 'やあ')), { ok: false, status: 403, reason: 'liveChatEnded' });
  assert.deepEqual(plain(await client.insert(TOKEN, 'chat1', 'やあ')), { ok: false, status: 502, reason: '' });
  assert.deepEqual(plain(await client.insert(TOKEN, 'chat1', 'やあ')), { ok: false, status: 0, reason: 'network' });
  for (const { url, options } of requests) {
    assert.ok(url.startsWith('https://www.googleapis.com/youtube/v3/'), url);
    assert.equal(url.includes(TOKEN), false);
    assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(options.credentials, 'omit');
  }
  assert.deepEqual(JSON.parse(requests[2].options.body), { snippet: { liveChatId: 'chat1', type: 'textMessageEvent', textMessageDetails: { messageText: 'やあ' } } });
});

test('コメント投稿のスクリプトは、ブラウザの保存領域とログを使わない', () => {
  for (const file of ['youtube-post.js', 'composer.js', 'composer-view.js']) {
    const source = fs.readFileSync(path.join(__dirname, '../src/viewer', file), 'utf8');
    assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB|document\.cookie|console\.|innerHTML/, file);
  }
});
