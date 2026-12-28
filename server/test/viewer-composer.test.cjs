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
  const calls = { channel: [], liveChatId: [], insert: [], revoke: [], requests: [], sent: [], cleared: [] };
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
    onSent: (value, message, sameDraft) => {
      calls.sent.push(value);
      calls.cleared.push(sameDraft);
    },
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
  assert.equal(text(view().connect), 'Google で連携してコメントする');
  assert.equal(view().form, false);
  assert.equal(view().link, `https://www.youtube.com/watch?v=${VIDEO}`);
});

test('連携の設定が無い場合は、YouTube へのリンクだけを出し、映像が無ければ何も出さない', () => {
  const t = setup({ configured: false });
  assert.deepEqual([t.view().mode, t.view().connect.length, t.view().message.length, t.view().form], ['none', 0, 0, false]);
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
    assert.equal(text(t.view().connect), 'Google で連携してコメントする');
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
        [{ status: 403, reason: 'liveChatEnded' }, /終了した/],
    [{ status: 403, reason: 'liveChatDisabled' }, /無効/],
    [{ status: 404, reason: 'liveChatNotFound' }, /利用できない/],
    [{ status: 403, reason: 'rateLimitExceeded' }, /回数の上限/],
    [{ status: 403, reason: 'quotaExceeded' }, /本日の投稿の上限/],
    [{ status: 400, reason: 'messageTextInvalid' }, /この内容は送信できません/],
    [{ status: 403, reason: 'forbidden' }, /このチャンネルでは/],
    [{ status: 400, reason: 'constructor' }, /通信状況を確認して/],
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
  assert.equal(text(t.view().connect), 'Google でもう一度連携する');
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
  assert.match(text(t.view().revokeWarning), /Google 側の解除を確認できなかった/);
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
  u.calls.revoke[0].done(true);
  await u.link();
  sending.resolve({ ok: false, status: 403, reason: 'forbidden' });
  await done;
  assert.equal(u.view().error.length, 0);
  assert.equal(u.view().canSend, true);
  // 前の操作の連携の画面からの通知
  const v = setup();
  v.composer.connect();
  const [old] = v.calls.requests;
  v.composer.cancelConnect();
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
  assert.deepEqual([t.view().mode, t.view().connect.length, t.view().message.length, t.view().link], ['none', 0, 0, '']);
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
    { ok: true, status: 200, json: async () => { throw new Error('aborted'); } },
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
  // 投稿は、本文を読めなくても HTTP の状態で成功にする
  assert.deepEqual(plain(await client.insert(TOKEN, 'chat1', 'やあ')), { ok: true });
  assert.deepEqual(plain(await client.insert(TOKEN, 'chat1', 'やあ')), { ok: false, status: 0, reason: 'network' });
  for (const { url, options } of requests) {
    assert.ok(url.startsWith('https://www.googleapis.com/youtube/v3/'), url);
    assert.equal(url.includes(TOKEN), false);
    assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(options.credentials, 'omit');
  }
  assert.deepEqual(JSON.parse(requests[2].options.body), { snippet: { liveChatId: 'chat1', type: 'textMessageEvent', textMessageDetails: { messageText: 'やあ' } } });
});

const A = { target: 'ready', videoId: VIDEO };
const B = { target: 'ready', videoId: OTHER };

test('送信中に映像が切り替わって戻った場合も、投稿しない', async () => {
  const found = deferred();
  const t = setup({ youtube: { liveChatId: () => found.promise } });
  await t.link();
  const done = t.composer.send('こんにちは');
  t.setStream(B);
  t.setStream(A);
  found.resolve({ ok: true, liveChatId: 'chat' });
  await done;
  assert.equal(t.calls.insert.length, 0);
  assert.match(text(t.view().error), /映像が変わったため/);
  assert.equal(t.view().canSend, true);
});

test('切り替え前の映像の失敗は、切り替え後の映像に出さない', async () => {
  for (const failure of [{ ok: false, status: 403, reason: 'liveChatEnded' }, { ok: false, status: 0, reason: 'network' }, { ok: true, liveChatId: '' }]) {
    const found = deferred();
    const t = setup({ youtube: { liveChatId: () => found.promise } });
    await t.link();
    const done = t.composer.send('こんにちは');
    t.setStream(B);
    found.resolve(failure);
    await done;
    assert.match(text(t.view().error), /映像が変わったため/);
  }
  const posted = deferred();
  const t = setup({ youtube: { insert: () => posted.promise } });
  await t.link();
  const done = t.composer.send('こんにちは');
  await settle();
  t.setStream(B);
  posted.resolve({ ok: false, status: 403, reason: 'liveChatEnded' });
  await done;
  assert.equal(t.view().error.length, 0);
  assert.equal(t.view().canSend, true);
});

test('投稿の 5xx は結果が分からない扱いにし、取得の 5xx は通信の案内のままにする', async () => {
  for (const status of [500, 502, 503]) {
    const failure = { ok: false, status, reason: 'backendError' };
    const t = setup({ youtube: { insert: async () => failure } });
    await t.link();
    await t.composer.send('こんにちは');
    assert.match(text(t.view().unconfirmedWarning), /送り直す前に、YouTube のチャットに出ていないか確認してください。/, String(status));
    assert.equal(t.calls.sent.length, 0);

    const u = setup({ youtube: { liveChatId: async () => failure } });
    await u.link();
    await u.composer.send('こんにちは');
    assert.match(text(u.view().error), /通信状況を確認して/, String(status));
    assert.equal(u.calls.insert.length, 0);
  }
});

test('結果が分からない投稿は、その映像へ戻ると案内する', async () => {
  const posted = deferred();
  const t = setup({ youtube: { insert: () => posted.promise } });
  await t.link();
  const done = t.composer.send('こんにちは');
  await settle();
  t.setStream(B);
  posted.resolve({ ok: false, status: 0, reason: 'network' });
  await done;
  assert.equal(t.view().error.length, 0);
  t.setStream(A);
  assert.match(text(t.view().unconfirmedWarning), /送り直す前に、YouTube のチャットに出ていないか確認してください。/);
});

test('連携の状態が変わった後に届いた投稿の結果も、成功と結果不明は伝える', async () => {
  for (const change of [(t) => t.clock.advance(3600 * 1000), (t) => t.composer.unlink()]) {
    for (const result of [{ ok: true }, { ok: false, status: 0, reason: 'network' }]) {
      const posted = deferred();
      const t = setup({ youtube: { insert: () => posted.promise } });
      await t.link();
      const done = t.composer.send('こんにちは');
      await settle();
      change(t);
      posted.resolve(result);
      await done;
      if (result.ok) assert.deepEqual(t.calls.sent, ['こんにちは']);
      else assert.match(text(t.view().unconfirmedWarning), /YouTube のチャットに出ていないか確認してください/);
    }
  }
});

test('接続が切れている間は、連携済みでも YouTube へのリンクを出す', async () => {
  const t = setup();
  await t.link();
  t.setStream({ target: 'offline', videoId: VIDEO });
  assert.equal(t.view().link, `https://www.youtube.com/watch?v=${VIDEO}`);
  t.setStream(A);
  assert.equal(t.view().link, '');
});

test('連携の結果を待つ間は次の要求を始めず、待つのをやめると始められる', async () => {
  const t = setup();
  t.composer.connect();
  t.composer.connect();
  assert.equal(t.calls.requests.length, 1);
  assert.deepEqual([t.view().connectReady, t.view().cancelConnect], [false, true]);
  t.composer.cancelConnect();
  assert.deepEqual([t.view().connectReady, t.view().cancelConnect], [true, false]);
  await t.link();
  assert.equal(t.calls.requests.length, 2);
  assert.equal(t.view().mode, 'linked');

  // 結果を受け取った要求の、後からの通知は使わない
  const u = setup();
  u.composer.connect();
  u.calls.requests[0].error('popup_closed');
  u.answer();
  await settle();
  assert.equal(u.calls.channel.length, 0);
});

test('通信の応答を受けた後と投稿の直前にも、有効期限を確かめる', async () => {
  const past = 3600 * 1000;
  const channel = deferred();
  const t = setup({ youtube: { channel: () => channel.promise } });
  t.composer.connect();
  t.answer();
  t.state.now = past;
  channel.resolve({ ok: true, channel: CHANNEL });
  await settle();
  assert.equal(t.view().mode, 'expired');

  const found = deferred();
  const u = setup({ youtube: { liveChatId: () => found.promise } });
  await u.link();
  const done = u.composer.send('こんにちは');
  u.state.now = past;
  found.resolve({ ok: true, liveChatId: 'chat' });
  await done;
  assert.equal(u.calls.insert.length, 0);
  assert.equal(u.view().mode, 'expired');

  const v = setup({ youtube: { channel: async () => ({ ok: false, status: 401, reason: 'authError' }) } });
  await v.link();
  assert.equal(v.view().mode, 'expired');
});

test('Google 側の解除を確認できない場合は、配信の終了や連携のやめ直しの後も知らせる', async () => {
  const t = setup();
  await t.link();
  t.setStream({ target: 'closed', videoId: VIDEO });
  t.composer.unlink();
  t.calls.revoke[0].done(false);
  assert.match(text(t.view().revokeWarning), /Google 側の解除を確認できなかった/);

  const u = setup();
  await u.link();
  u.composer.unlink();
  // 解除の結果を待つ間は、次の連携を始めない
  assert.equal(u.view().connectReady, false);
  u.composer.connect();
  assert.equal(u.calls.requests.length, 1);
  u.calls.revoke[0].done(false);
  u.composer.connect();
  assert.ok(u.view().revokeWarning.length);
  u.composer.cancelConnect();
  assert.ok(u.view().revokeWarning.length);

  const v = setup({ youtube: { channel: async () => ({ ok: true, channel: null }) } });
  await v.link();
  v.calls.revoke[0].done(false);
  assert.ok(v.view().revokeWarning.length);

  const w = setup();
  await w.link();
  w.composer.unlink();
  w.calls.revoke[0].done(true);
  assert.deepEqual([w.view().revokeWarning.length, w.view().connectReady], [0, true]);
});

test('解除の結果が返らない場合は、確認できなかったことにして連携を再開できる', async () => {
  const t = setup();
  await t.link();
  t.composer.unlink();
  t.clock.advance(15000);
  assert.ok(t.view().revokeWarning.length);
  assert.equal(t.view().connectReady, true);
});

test('Google のライブラリには必要な権限だけを要求し、解除は成功の応答だけを確認済みにする', () => {
  let config;
  let response;
  const google = { accounts: { oauth2: {
    initTokenClient: (value) => { config = value; return { requestAccessToken: () => {} }; },
    revoke: (token, done) => done(response),
  } } };
  const page = { google };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/viewer/composer-view.js'), 'utf8'), { window: page });
  const auth = page.createGoogleAuth('client');
  auth.request({ response: () => {}, error: () => {} });
  assert.equal(config.include_granted_scopes, false);
  for (const [value, expected] of [
    [{ successful: true }, true], [{ successful: false, error: 'invalid_token' }, false],
    [{ error: 'invalid_token' }, false], [{}, false], [undefined, false],
  ]) {
    response = value;
    auth.revoke(TOKEN, (result) => assert.equal(result, expected, JSON.stringify(value)));
  }
});

test('投稿できたことを数秒だけ出し、次の入力で消す', async () => {
  const t = setup({ stream: { target: 'ready', videoId: VIDEO, chat: true } });
  await t.link();
  await t.composer.send('こんにちは');
  assert.equal(text(t.view().hint), 'コメントを送信しました。一覧には少し遅れて表示されます。');
  t.clock.advance(5000);
  assert.equal(t.view().hint.length, 0);
  t.setStream(A);
  await t.composer.send('こんにちは');
  assert.equal(text(t.view().hint), 'コメントを送信しました。');
  t.composer.edit('次');
  assert.equal(t.view().hint.length, 0);
});

test('200文字を超える間は文字数を出して送らない', async () => {
  const t = setup();
  await t.link();
  // 前後の空白は数えず、絵文字は1文字と数える
  t.composer.edit(` ${'😀'.repeat(200)} `);
  assert.deepEqual([t.view().error.length, t.view().canSend], [0, true]);
  const long = 'あ'.repeat(250);
  t.composer.edit(long);
  assert.equal(text(t.view().error), '200文字以内にしてください（現在 250 文字）');
  assert.equal(t.view().canSend, false);
  await t.composer.send(long);
  assert.equal(t.calls.insert.length, 0);
  t.composer.edit('短い');
  assert.deepEqual([t.view().error.length, t.view().canSend], [0, true]);
});

test('ライブラリを読み込めない間は、連携ボタンを出さない', () => {
  const t = setup();
  t.state.load(false);
  assert.equal(t.view().connect.length, 0);
  assert.equal(t.view().link, `https://www.youtube.com/watch?v=${VIDEO}`);
});

const UNKNOWN = 'コメントを送信できたか、確認できませんでした。送り直す前に、YouTube のチャットに出ていないか確認してください。';
const REJECTED = /このチャンネルでは/;

// 1件目の投稿の応答を待たせ、2件目からは second を返す
async function pendingPost(second = { ok: true }) {
  const first = deferred();
  let count = 0;
  const t = setup({ youtube: { insert: () => (count++ ? Promise.resolve(second) : first.promise) } });
  await t.link();
  t.composer.edit('こんにちは');
  const done = t.composer.send('こんにちは');
  await settle();
  return { ...t, resolve: async (result) => { first.resolve(result); await done; } };
}

const relink = async (t) => {
  t.clock.advance(3600 * 1000);
  await t.link();
};

// 送信した結果が届くまでの出来事と、結果ごとの表示（映像 A に戻って見る）と下書きの扱い
const RESULTS = {
  成功: { ok: true },
  拒否: { ok: false, status: 403, reason: 'forbidden' },
  結果不明: { ok: false, status: 0, reason: 'network' },
  期限切れ: { ok: false, status: 401, reason: 'authError' },
};
// stale は連携し直しや解除で、前の連携の応答になる場合
const EVENTS = {
  何もなし: { run: async () => {} },
  映像の切り替え: { run: async (t) => t.setStream(B), back: true },
  映像を切り替えて戻る: { run: async (t) => { t.setStream(B); t.setStream(A); } },
  再連携: { run: relink, stale: true },
  再連携して別の映像へ送信: { run: async (t) => { await relink(t); t.setStream(B); await t.composer.send('こんにちは'); }, stale: true, back: true, newer: true },
  再連携して下書きの編集: { run: async (t) => { await relink(t); t.composer.edit('書き直し'); }, stale: true, edited: true },
  連携の解除: { run: async (t) => t.composer.unlink(), stale: true },
};

test('送信の結果と、届くまでの出来事の組み合わせで、案内と下書きを決める', async () => {
  for (const [eventName, event] of Object.entries(EVENTS)) {
    for (const [resultName, result] of Object.entries(RESULTS)) {
      const name = `${resultName} × ${eventName}`;
      const t = await pendingPost();
      await event.run(t);
      const before = t.calls.cleared.length;
      await t.resolve(result);
      const cleared = t.calls.cleared.slice(before);
      assert.deepEqual(cleared, resultName === '成功' ? [!event.newer && !event.edited] : [], name);
      if (event.back) {
        assert.equal(t.view().error.length + t.view().unconfirmedWarning.length, 0, name);
        t.setStream(A);
      }
      const error = text(t.view().error);
      assert.equal(text(t.view().unconfirmedWarning), resultName === '結果不明' ? UNKNOWN : '', name);
      // 切り替えている間に届いた拒否は、戻ると出る。前の連携の拒否は出さない
      if (resultName === '拒否' && !event.stale) assert.match(error, REJECTED, name);
      else assert.equal(error, '', name);
      if (resultName === '期限切れ' && !event.stale) assert.equal(t.view().mode, 'expired', name);
      else if (eventName !== '連携の解除') assert.equal(t.view().mode, 'linked', name);
    }
  }
});

test('結果が分からない案内は、同じ映像へ送り直すまで残る', async () => {
  const t = await pendingPost();
  await t.resolve(RESULTS.結果不明);
  t.setStream(B);
  await t.composer.send('別の映像へ');
  assert.equal(t.view().error.length, 0);
  t.setStream(A);
  assert.equal(text(t.view().unconfirmedWarning), UNKNOWN);
  await relink(t);
  t.composer.edit('書き直し');
  assert.equal(text(t.view().unconfirmedWarning), UNKNOWN);
  await t.composer.send('こんにちは');
  assert.equal(t.view().error.length, 0);
  t.setStream(B);
  t.setStream(A);
  assert.equal(t.view().error.length, 0);
});

test('投稿の要求を出せなかった送り直しでは、結果が分からない案内を残す', async () => {
  let lookupFails = false;
  const t = setup({ youtube: {
    insert: async () => RESULTS.結果不明,
    liveChatId: async () => (lookupFails ? { ok: false, status: 500, reason: '' } : { ok: true, liveChatId: 'chat' }),
  } });
  await t.link();
  await t.composer.send('こんにちは');
  // 接続が切れている間
  t.setStream({ target: 'offline', videoId: VIDEO });
  await t.composer.send('こんにちは');
  t.setStream(A);
  assert.equal(text(t.view().unconfirmedWarning), UNKNOWN);
  // 再連携の後、チャットの確認に失敗する
  lookupFails = true;
  await relink(t);
  await t.composer.send('こんにちは');
  assert.equal(t.calls.insert.length, 1);
  assert.match(text(t.view().error), /通信状況を確認して/);
  assert.equal(text(t.view().unconfirmedWarning), '前のコメントは、送り直す前に YouTube のチャットで確認してください。');
});

test('後から届いた別の映像の結果不明は、今の映像の失敗の理由を上書きしない', async () => {
  const t = await pendingPost(RESULTS.拒否);
  await relink(t);
  t.setStream(B);
  await t.composer.send('こんにちは');
  await t.resolve(RESULTS.結果不明);
  assert.match(text(t.view().error), REJECTED);
  t.setStream(A);
  assert.equal(text(t.view().unconfirmedWarning), UNKNOWN);
});

test('送り直しの途中で届いた、前の投稿の結果不明は消さない', async () => {
  const posts = [deferred(), deferred()];
  let count = 0;
  const t = setup({ youtube: { insert: () => posts[count++].promise } });
  await t.link();
  const first = t.composer.send('こんにちは');
  await settle();
  await relink(t);
  const second = t.composer.send('こんにちは');
  await settle();
  posts[0].resolve(RESULTS.結果不明);
  await first;
  posts[1].resolve({ ok: true });
  await second;
  assert.equal(text(t.view().unconfirmedWarning), UNKNOWN);
  assert.equal(text(t.view().hint), 'コメントを送信しました。');
});

test('別の送信の後に届いた前の成功では、下書きを消さない', async () => {
  const t = await pendingPost(RESULTS.拒否);
  await relink(t);
  await t.composer.send('こんにちは');
  await t.resolve({ ok: true });
  assert.deepEqual(t.calls.cleared, [false]);
  assert.match(text(t.view().error), REJECTED);
});

test('連携を待つのをやめた後は、次に連携を始めるまで案内と設定へのリンクを出す', async () => {
  const GUIDE = 'Google の画面が開いたままの場合は、閉じてください。許可した場合は、Google アカウントの設定で取り消せます。';
  const t = setup();
  t.composer.connect();
  t.composer.cancelConnect();
  assert.deepEqual([text(t.view().notice), t.view().security], [GUIDE, true]);
  t.setStream({ target: 'closed', videoId: VIDEO });
  assert.deepEqual([text(t.view().notice), t.view().security], [GUIDE, true]);
  t.setStream(A);
  t.composer.connect();
  assert.deepEqual([t.view().notice.length, t.view().security], [0, false]);

  // 解除を確認できなかった案内と同時でも、リンクの指定は1つ
  const u = setup();
  await u.link();
  u.composer.unlink();
  u.calls.revoke[0].done(false);
  u.composer.connect();
  u.composer.cancelConnect();
  assert.equal(text(u.view().notice), GUIDE);
  assert.ok(u.view().revokeWarning.length);
  assert.equal(u.view().security, true);
  u.composer.connect();
  assert.deepEqual([u.view().notice.length, u.view().security], [0, true]);
});

const PREVIOUS = '前のコメントは、送り直す前に YouTube のチャットで確認してください。';
const NETWORK = 'コメントを送信できませんでした。通信状況を確認して、もう一度「送信」を押してください。';
const FORBIDDEN = 'このチャンネルでは、この配信のチャットに投稿できません。';
const TOO_LONG = '200文字以内にしてください（現在 201 文字）';
const OFFLINE = '接続が切れている間は、コメントを送信できません。';
const SENT_TEXT = 'コメントを送信しました。';

/**
 * 連携済みで映像 A を映した状態を作る。warned は、前の投稿の結果が分からない案内がある状態。
 * late は、次の投稿の応答を待つ間に、前の投稿の結果不明が届く状態にする（投稿の要求を出すと案内が消えるため）。
 */
async function composed({ warned, late = false }) {
  const posts = [];
  const lookup = { fails: false };
  const t = setup({ youtube: {
    insert: () => { const post = deferred(); posts.push(post); return post.promise; },
    liveChatId: async () => (lookup.fails ? { ok: false, status: 500, reason: '' } : { ok: true, liveChatId: 'chat' }),
  } });
  await t.link();
  let previous;
  if (warned) {
    previous = t.composer.send('前の文');
    await settle();
    if (late) await relink(t);
    else {
      posts[0].resolve(RESULTS.結果不明);
      await previous;
    }
  }
  const arrive = async () => { posts[0].resolve(RESULTS.結果不明); await previous; };
  const post = async (result, order = () => {}) => {
    const done = t.composer.send('こんにちは');
    await settle();
    await order(() => posts.at(-1).resolve(result));
    await done;
  };
  return { ...t, lookup, arrive, post };
}

const shownLines = (t) => [text(t.view().error), text(t.view().unconfirmedWarning), text(t.view().hint)];

// 今回の状態ごとの、[今回の理由, 前の投稿の案内, その下の1行]
const ROWS = {
  なし: { act: async () => {}, without: ['', '', ''], with: ['', UNKNOWN, ''] },
  投稿の前の失敗: {
    act: async (t) => { await relink(t); t.lookup.fails = true; await t.composer.send('こんにちは'); },
    without: [NETWORK, '', ''], with: [NETWORK, PREVIOUS, ''],
  },
  文字数超過: { act: async (t) => t.composer.edit('あ'.repeat(201)), without: [TOO_LONG, '', ''], with: [TOO_LONG, UNKNOWN, ''] },
  切断: { act: async (t) => t.setStream({ target: 'offline', videoId: VIDEO }), without: ['', '', OFFLINE], with: ['', UNKNOWN, OFFLINE] },
  配信終了: { act: async (t) => t.setStream({ target: 'closed', videoId: VIDEO }), without: ['', '', ''], with: ['', '', ''] },
  未連携: { act: async (t) => t.composer.unlink(), without: ['', '', ''], with: ['', UNKNOWN, ''] },
};

test('前の投稿の案内の有無と今回の状態ごとに、出す行を決める', async () => {
  for (const [name, row] of Object.entries(ROWS)) {
    for (const warned of [false, true]) {
      const t = await composed({ warned });
      await row.act(t);
      assert.deepEqual(shownLines(t), warned ? row.with : row.without, `${name} ${warned}`);
    }
  }
});

test('投稿の拒否と成功は、前の投稿の結果不明と届く順によらず両方を出す', async () => {
  for (const [result, error, warning, hint] of [[RESULTS.拒否, FORBIDDEN, PREVIOUS, ''], [{ ok: true }, '', UNKNOWN, SENT_TEXT]]) {
    const alone = await composed({ warned: false });
    await alone.post(result, (answer) => answer());
    assert.deepEqual(shownLines(alone), [error, '', hint]);
    // 前の案内を出した状態で送り直すと、投稿の要求を出す時点で案内が消える
    const resent = await composed({ warned: true });
    await resent.post(result, (answer) => answer());
    assert.deepEqual(shownLines(resent), [error, '', hint]);
    for (const previousFirst of [true, false]) {
      const t = await composed({ warned: true, late: true });
      await t.post(result, async (answer) => {
        if (previousFirst) await t.arrive();
        answer();
        await settle();
        if (!previousFirst) await t.arrive();
      });
      assert.deepEqual(shownLines(t), [error, warning, hint], `${previousFirst}`);
    }
  }
});

test('文字数を超えたまま送信を押すたびに、押した結果を数える', async () => {
  const t = await composed({ warned: false });
  const long = 'あ'.repeat(201);
  t.composer.edit(long);
  assert.equal(t.view().refused, 0);
  await t.composer.send(long);
  await t.composer.send(long);
  assert.equal(t.view().refused, 2);
});

test('コメント投稿のスクリプトは、ブラウザの保存領域とログを使わない', () => {
  for (const file of ['youtube-post.js', 'composer.js', 'composer-view.js']) {
    const source = fs.readFileSync(path.join(__dirname, '../src/viewer', file), 'utf8');
    assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB|document\.cookie|console\.|innerHTML/, file);
  }
});
