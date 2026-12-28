// コメント欄で、出す行・読み上げ・表示位置の移動がそろっているかの単体テスト。DOM と YouTube は偽物にする
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createFakeClock } = require('./helpers.cjs');

const A = 'dQw4w9WgXcQ';
const B = 'abcdefghijk';
const UNKNOWN = 'コメントを送信できたか、確認できませんでした。送り直す前に、YouTube のチャットに出ていないか確認してください。';
const PREVIOUS = '前のコメントは、送り直す前に YouTube のチャットで確認してください。';
const NETWORK = 'コメントを送信できませんでした。通信状況を確認して、もう一度「送信」を押してください。';
const FORBIDDEN = 'このチャンネルでは、この配信のチャットに投稿できません。';
const TOO_LONG = '200文字以内にしてください（現在 201 文字）';
const OFFLINE = '接続が切れている間は、コメントを送信できません。';
const NO_VIDEO = '配信の映像が指定されると、コメントを送信できます。';
const SENT = 'コメントを送信しました。';
const EXPIRED = 'Google 連携の有効期限が切れました。入力中のコメントは残っています。';

const OK = { ok: true };
const REJECT = { ok: false, status: 403, reason: 'forbidden' };
const LOST = { ok: false, status: 0, reason: 'network' };
const UNAUTHORIZED = { ok: false, status: 401, reason: 'authError' };

const settle = () => new Promise((resolve) => setImmediate(resolve));
const stream = (target, videoId = A) => ({ target, videoId, chat: false });

// コメント欄の要素だけを持つ画面。読み上げた文と、見える位置へ動かした要素を記録する
function createDocument(log) {
  const elements = new Map();
  const document = { activeElement: null };
  const element = (id) => {
    const listeners = {};
    let text = '';
    const self = {
      id, hidden: false, value: '', readOnly: false, open: false, dataset: {}, attributes: {}, children: [],
      classList: { toggle() {} },
      get textContent() { return text; },
      set textContent(value) {
        text = value;
        if (id === 'comment-announce' && value) log.announced.push(value);
      },
      replaceChildren() {},
      setAttribute(name, value) { self.attributes[name] = value; },
      getAttribute: (name) => self.attributes[name],
      removeAttribute(name) { delete self.attributes[name]; },
      addEventListener(type, listener) { listeners[type] = listener; },
      dispatch(type, target = self) { listeners[type]?.({ type, preventDefault() {}, target }); },
      contains: (other) => Boolean(other) && other !== document.body,
      closest: () => (self.hidden ? self : null),
      focus() { document.activeElement = self; },
      scrollIntoView() { log.scrolled.push(id.replace('comment-', '')); },
      showModal() {},
      close() {},
      remove() {},
    };
    return self;
  };
  document.body = element('body');
  document.activeElement = document.body;
  document.getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id);
  };
  document.querySelector = () => ({ content: 'client' });
  document.createElement = () => element('created');
  // 入力欄は、フォームごと隠れる
  const form = document.getElementById('comment-form');
  document.getElementById('comment-input').closest = () => (form.hidden ? form : null);
  return document;
}

// 中継サーバーとの接続の代わり
function createSockets() {
  const sockets = [];
  class FakeSocket extends EventTarget {
    constructor() {
      super();
      this.readyState = 0;
      sockets.push(this);
    }
    send() {}
    close() { this.readyState = 3; }
    deliver(message) {
      this.readyState = 1;
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) }));
    }
    drop() {
      this.readyState = 3;
      this.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }));
    }
  }
  return { sockets, FakeSocket };
}

// page を指定すると、main.js と接続を本物にして、配信の状態を接続から作る
async function setup({ page = false } = {}) {
  const log = { announced: [], scrolled: [], posts: [] };
  const clock = createFakeClock();
  const document = createDocument(log);
  // verify は、queue があれば順に返し、無ければ今の接続の状態を返す
  const connection = { current: stream('ready'), queue: [] };
  const lookup = { result: null, wait: null };
  let elapsed = 0;
  let handlers;
  const window = {
    fetch: () => {},
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    createChatAvatar: () => ({}),
    google: { accounts: { oauth2: {
      initTokenClient: (options) => ({ requestAccessToken: () => { handlers = options; } }),
      hasGrantedAllScopes: () => true,
      revoke: (token, done) => done({ successful: true }),
    } } },
    createYouTubeClient: () => ({
      channel: async () => ({ ok: true, channel: { id: 'UC1', title: 'ch', avatar: '' } }),
      liveChatId: async () => {
        if (lookup.wait) await lookup.wait;
        return lookup.result ?? { ok: true, liveChatId: 'chat' };
      },
      insert: () => new Promise((resolve) => log.posts.push(resolve)),
    }),
  };
  const context = {
    window, document, URL, URLSearchParams, AbortController,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    Date: { now: () => clock.now() + elapsed },
  };
  const { sockets, FakeSocket } = createSockets();
  if (page) {
    Object.assign(window, {
      WebSocket: FakeSocket,
      addEventListener() {},
      createViewerView: () => ({ render() {}, announce() {}, retract() {}, renderVideo() {}, showUnavailable() {}, pressed() {}, focusBand() {} }),
      createChatList: () => ({ size: 0, reset() {}, add() {}, remove() {} }),
      createEmojiPicker: () => ({ render() {} }),
    });
    const listeners = {};
    document.hidden = false;
    document.addEventListener = (type, listener) => { listeners[type] = listener; };
    document.dispatch = (type) => listeners[type]?.();
    Object.assign(context, {
      navigator: { onLine: true },
      location: { pathname: '/r/x', protocol: 'https:', host: 'relay.example.test' },
      performance: { now: clock.now },
    });
  }
  const files = ['composer.js', 'composer-view.js', ...page ? ['connection.js', 'sender.js', 'view-state.js', 'main.js'] : []];
  vm.createContext(context);
  // main.js がコメント欄を作るため、先に読み込んでおく
  for (const file of files) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/viewer', file), 'utf8'), context);
  }
  const panel = page ? null : window.createCommentPanel({ verify: () => ({ ...(connection.queue.shift() ?? connection.current) }) });
  const $ = document.getElementById;
  const input = $('comment-input');

  const t = {
    log, lookup, connection, clock, document, sockets,
    // 配信の状態が、操作していない間に変わる
    move(next) {
      connection.current = next;
      panel.setStream(next);
    },
    async link() {
      $('comment-connect').dispatch('click');
      $('consent-accept').dispatch('click');
      handlers.callback({ access_token: 'dummy', expires_in: 3600 });
      await settle();
    },
    expire() { elapsed += 3600 * 1000; },
    // 期限切れのタイマーや、画面へ戻った時の確認
    timeout() {
      t.expire();
      panel.checkExpiry();
    },
    async relink() {
      t.timeout();
      await t.link();
    },
    unlink: () => $('comment-unlink').dispatch('click'),
    type(value) {
      input.value = value;
      input.dispatch('input');
    },
    // focus が false の場合は、押してもボタンにフォーカスが移らないブラウザ
    async press({ value = input.value || 'こんにちは', focus = true } = {}) {
      input.value = value;
      document.activeElement = focus ? input : document.body;
      // 入力欄が隠れている間は、送れない
      if (!$('comment-form').hidden) $('comment-form').dispatch('submit');
      await settle();
    },
    async arrive(index, result) {
      log.posts[index](result);
      await settle();
    },
    async post(result) {
      await t.press();
      await t.arrive(log.posts.length - 1, result);
    },
    lines: () => ['error', 'unconfirmed', 'hint'].map((id) => ($(`comment-${id}`).hidden ? '' : $(`comment-${id}`).dataset.key)),
    // ここから先の読み上げと移動だけを見る
    watch() {
      log.announced.length = 0;
      log.scrolled.length = 0;
    },
    told: () => ({ announced: [...log.announced], scrolled: [...log.scrolled] }),
    focused: () => document.activeElement.id,
  };
  if (page) {
    t.open = () => {
      sockets.at(-1).deliver({ type: 'reactionsEnabled', enabled: true });
      sockets.at(-1).deliver({ type: 'video', videoId: A });
    };
    t.react = (count) => {
      const button = { dataset: { type: 'heart' }, getAttribute: () => 'false' };
      for (let i = 0; i < count; i++) $('buttons').dispatch('click', { closest: () => button });
    };
    t.open();
  } else panel.setStream(connection.current);
  await t.link();
  return t;
}

// コメント欄の、切断の間に保つ表示
const offlineView = (t) => ({
  lines: t.lines(),
  link: !t.document.getElementById('comment-link').hidden,
  disabled: t.document.getElementById('comment-send').getAttribute('aria-disabled'),
});

const quiet = { announced: [], scrolled: [] };
const tell = (announced, ...scrolled) => ({ announced: announced ? [announced] : [], scrolled });

// 送信を押す前から出ているもの。lines は [今回の理由, 前の投稿の案内, その下の1行]
const BEFORE = {
  なし: { make: async () => {}, lines: ['', '', ''] },
  前回のエラー: { make: (t) => t.post(REJECT), lines: [FORBIDDEN, '', ''] },
  結果不明の案内: { make: (t) => t.post(LOST), lines: ['', UNKNOWN, ''], warned: true },
  両方: {
    make: async (t) => {
      await t.post(LOST);
      await t.relink();
      t.lookup.result = { ok: false, status: 500, reason: '' };
      await t.press();
      t.lookup.result = null;
    },
    lines: [NETWORK, PREVIOUS, ''],
    warned: true,
  },
  送信しました: { make: (t) => t.post(OK), lines: ['', '', SENT] },
};

// 接続の状態で止まる場合。理由を出し直し、読み上げて、見える位置へ動かす
const stopped = (reason) => (warned) => ({
  lines: ['', warned ? UNKNOWN : '', reason],
  told: tell(`${reason}${warned ? UNKNOWN : ''}`, ...warned ? ['unconfirmed', 'hint'] : ['hint']),
});

const PRESSED = {
  切断中: { arrange: (t) => t.move(stream('offline')), expect: stopped(OFFLINE) },
  閉じかけの接続: { arrange: (t) => { t.connection.current = stream('offline'); }, expect: stopped(OFFLINE) },
  チャットの確認の後の切断: {
    arrange: (t) => { t.connection.queue = [stream('ready'), stream('offline')]; },
    expect: stopped(OFFLINE),
    once: true,
  },
  // 結果不明の案内は映像ごとのため、映像が無い間は出ない
  映像の指定が無い: {
    arrange: (t) => t.move(stream('none', '')),
    expect: () => ({ lines: ['', '', NO_VIDEO], told: tell(NO_VIDEO, 'hint') }),
  },
  // 出す理由の文が無い状態。前の理由は消す
  接続の確認中: {
    arrange: (t) => t.move(stream('waiting')),
    expect: (warned) => ({ lines: ['', warned ? UNKNOWN : '', ''], told: quiet }),
  },
  // 入力欄が隠れていて、押せない
  配信終了: { arrange: (t) => t.move(stream('closed')), expect: () => ({ lines: ['', '', ''], told: quiet }) },
  // 押した時の確認で初めて終了が分かった場合は、配信の終了の帯が伝える
  確認で分かる配信終了: {
    arrange: (t) => { t.connection.current = stream('closed'); },
    expect: () => ({ lines: ['', '', ''], told: quiet }),
  },
};

test('送れない状態で送信を押すと、前に出ているものによらず今の理由を伝える', async () => {
  for (const [stateName, state] of Object.entries(PRESSED)) {
    for (const [beforeName, before] of Object.entries(BEFORE)) {
      const name = `${stateName} × ${beforeName}`;
      const t = await setup();
      await before.make(t);
      assert.deepEqual(t.lines(), before.lines, `${name} 準備`);
      await state.arrange(t);
      const expected = state.expect(Boolean(before.warned));
      const posts = t.log.posts.length;
      t.watch();
      await t.press();
      assert.deepEqual(t.lines(), expected.lines, name);
      assert.deepEqual(t.told(), expected.told, name);
      // 同じ理由でも、押すたびに伝え直す
      if (!state.once) {
        t.watch();
        await t.press();
        assert.deepEqual(t.told(), expected.told, `${name} 2回目`);
      }
      assert.equal(t.log.posts.length, posts, name);
    }
  }
});

test('文字数超過で送信を押すと、前に出ているものによらず文字数を伝える', async () => {
  for (const [beforeName, before] of Object.entries(BEFORE)) {
    const t = await setup();
    await before.make(t);
    t.type('あ'.repeat(201));
    for (let count = 0; count < 2; count++) {
      t.watch();
      await t.press();
      assert.deepEqual(t.lines(), [TOO_LONG, before.warned ? UNKNOWN : '', ''], beforeName);
      assert.deepEqual(t.told(), tell(TOO_LONG, ...before.warned ? ['unconfirmed', 'error'] : ['error']), beforeName);
    }
  }
});

test('空文字と送信中の連打は、何も変えず伝えない', async () => {
  for (const [beforeName, before] of Object.entries(BEFORE)) {
    const t = await setup();
    await before.make(t);
    t.watch();
    await t.press({ value: '  ' });
    assert.deepEqual([t.lines(), t.told()], [before.lines, quiet], `空文字 ${beforeName}`);
    await t.press({ value: 'こんにちは' });
    const [lines, posts] = [t.lines(), t.log.posts.length];
    t.watch();
    await t.press();
    assert.deepEqual([t.lines(), t.told(), t.log.posts.length], [lines, quiet, posts], `送信中 ${beforeName}`);
  }
});

test('送信を押して有効期限切れが分かった場合は、一度だけ読み上げて案内まで動かす', async () => {
  for (const [beforeName, before] of Object.entries(BEFORE)) {
    for (const focus of [true, false]) {
      const name = `${beforeName} ${focus}`;
      const t = await setup();
      await before.make(t);
      t.expire();
      t.watch();
      await t.press({ focus });
      const warning = before.warned ? UNKNOWN : '';
      assert.deepEqual(t.lines(), ['', warning, ''], name);
      // フォーカスが案内へ移る場合は、そこで読まれるため重ねない
      const announced = focus ? '' : `${EXPIRED}${warning}`;
      assert.deepEqual(t.told(), tell(announced, ...before.warned ? ['unconfirmed', 'message'] : ['message']), name);
      assert.equal(t.focused() === 'comment-message', focus, name);
    }
  }
});

test('送信の途中で連携が切れた場合は、理由を読み上げて案内まで動かす', async () => {
  const cases = {
    'チャットの確認が 401': async (t) => { t.lookup.result = UNAUTHORIZED; await t.press({ focus: false }); },
    '投稿が 401': async (t) => { await t.press({ focus: false }); await t.arrive(0, UNAUTHORIZED); },
    確認中に期限のタイマー: async (t) => {
      let release;
      t.lookup.wait = new Promise((resolve) => { release = resolve; });
      await t.press({ focus: false });
      t.timeout();
      release();
      await settle();
    },
  };
  for (const [name, act] of Object.entries(cases)) {
    const t = await setup();
    t.watch();
    await act(t);
    assert.deepEqual(t.told(), tell(EXPIRED, 'message'), name);
  }
  // チャンネルが無い、権限が足りないという結果
  for (const [reason, text, scrolled] of [
    ['youtubeSignupRequired', /チャンネルがありません/, 'message'],
    ['insufficientPermissions', /チェックを入れてください/, 'notice'],
  ]) {
    const t = await setup();
    await t.press({ focus: false });
    t.watch();
    await t.arrive(0, { ok: false, status: 403, reason });
    assert.equal(t.log.announced.length, 1, reason);
    assert.match(t.log.announced[0], text);
    assert.deepEqual(t.log.scrolled, [scrolled]);
  }
});

// 1件目の結果を待たせた状態
async function waiting() {
  const t = await setup();
  await t.press();
  return t;
}
// 連携し直して2件目を送り、result があれば結果を届ける
const second = async (t, result) => {
  await t.relink();
  await t.press();
  if (result) await t.arrive(1, result);
};
const toB = async (t) => t.move(stream('ready', B));

// [名前, 1件目の結果, 届く前の出来事, 届いた後の行, 届いた時の読み上げと移動]
const ARRIVED = [
  ['成功 × 何も無い', OK, async () => {}, ['', '', SENT], tell(SENT, 'hint')],
  ['成功 × 送信しました', OK, (t) => second(t, OK), ['', '', SENT], tell(SENT, 'hint')],
  // 失敗の理由や切断の表示がある間は、読み上げだけにする
  ['成功 × 拒否の表示', OK, (t) => second(t, REJECT), [FORBIDDEN, '', ''], tell(SENT)],
  ['成功 × 切断中', OK, async (t) => t.move(stream('offline')), ['', '', OFFLINE], tell(SENT)],
  ['成功 × 結果不明の案内', OK, (t) => second(t, LOST), ['', UNKNOWN, SENT], tell(SENT, 'hint')],
  ['成功 × 別の映像', OK, toB, ['', '', SENT], tell(SENT, 'hint')],
  ['成功 × 未連携', OK, async (t) => t.unlink(), ['', '', SENT], tell(SENT, 'hint')],
  ['拒否 × 何も無い', REJECT, async () => {}, [FORBIDDEN, '', ''], tell(FORBIDDEN, 'error')],
  // 前の連携の拒否は、今の画面に出さない
  ['拒否 × 拒否の表示', REJECT, (t) => second(t, REJECT), [FORBIDDEN, '', ''], quiet],
  ['拒否 × 送信しました', REJECT, (t) => second(t, OK), ['', '', SENT], quiet],
  ['拒否 × 未連携', REJECT, async (t) => t.unlink(), ['', '', ''], quiet],
  ['拒否 × 切断中', REJECT, async (t) => t.move(stream('offline')), [FORBIDDEN, '', ''], tell(FORBIDDEN, 'error')],
  // 送れなかった理由は、投稿した映像を映している間だけ出す
  ['拒否 × 別の映像', REJECT, toB, ['', '', ''], quiet],
  ['結果不明 × 何も無い', LOST, async () => {}, ['', UNKNOWN, ''], tell(UNKNOWN, 'unconfirmed')],
  ['結果不明 × 結果不明の案内', LOST, (t) => second(t, LOST), ['', UNKNOWN, ''], tell(UNKNOWN, 'unconfirmed')],
  ['結果不明 × 拒否の表示', LOST, (t) => second(t, REJECT), [FORBIDDEN, PREVIOUS, ''], tell(PREVIOUS, 'unconfirmed')],
  ['結果不明 × 送信しました', LOST, (t) => second(t, OK), ['', UNKNOWN, SENT], tell(UNKNOWN, 'unconfirmed')],
  ['結果不明 × 切断中', LOST, async (t) => t.move(stream('offline')), ['', UNKNOWN, OFFLINE], tell(UNKNOWN, 'unconfirmed')],
  ['結果不明 × 別の映像', LOST, toB, ['', '', ''], quiet],
  ['結果不明 × 未連携', LOST, async (t) => t.unlink(), ['', UNKNOWN, ''], tell(UNKNOWN, 'unconfirmed')],
];

test('届いた結果と、その時の画面の組み合わせで、出す行と伝え方を決める', async () => {
  for (const [name, result, arrange, lines, told] of ARRIVED) {
    const t = await waiting();
    await arrange(t);
    t.watch();
    await t.arrive(0, result);
    assert.deepEqual(t.lines(), lines, name);
    assert.deepEqual(t.told(), told, name);
  }
});

test('前の投稿の結果不明の案内がある所へ拒否が届くと、両方を読み上げて理由まで動かす', async () => {
  const t = await waiting();
  await second(t);
  await t.arrive(0, LOST);
  t.watch();
  await t.arrive(1, REJECT);
  assert.deepEqual(t.lines(), [FORBIDDEN, PREVIOUS, '']);
  assert.deepEqual(t.told(), tell(`${FORBIDDEN}${PREVIOUS}`, 'unconfirmed', 'error'));
});

test('未連携と期限切れでは入力欄が隠れ、送信を押せない', async () => {
  for (const leave of [(t) => t.unlink(), (t) => t.timeout()]) {
    const t = await setup();
    leave(t);
    const lines = t.lines();
    t.watch();
    await t.press();
    assert.deepEqual([t.lines(), t.told(), t.log.posts.length], [lines, quiet, 0]);
  }
});

test('2件がともに結果不明の場合は、応答の順によらず2件目も伝える', async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const t = await waiting();
    await second(t);
    for (const index of order) {
      t.watch();
      await t.arrive(index, LOST);
      assert.deepEqual(t.told(), tell(UNKNOWN, 'unconfirmed'), `${order} ${index}`);
    }
  }
});

test('案内のある映像どうしを切り替えると、切り替え先の案内を伝える', async () => {
  const t = await setup();
  await t.post(LOST);
  t.move(stream('ready', B));
  await t.post(LOST);
  for (const videoId of [A, B]) {
    t.watch();
    t.move(stream('ready', videoId));
    assert.deepEqual(t.told(), tell(UNKNOWN, 'unconfirmed'), videoId);
  }
});

test('同じ記録の言い回しが変わっただけでは、案内を伝え直さない', async () => {
  const t = await setup();
  await t.post(LOST);
  for (const change of [() => t.type('あ'.repeat(201)), () => t.type('短い'), () => t.move(stream('offline')), () => t.move(stream('ready'))]) {
    t.watch();
    change();
    assert.ok(!t.log.announced.includes(UNKNOWN));
    // エラーへ移動する場合は、先に案内まで動かす
    if (!t.log.scrolled.includes('error')) assert.ok(!t.log.scrolled.includes('unconfirmed'));
  }
});

test('別の映像を映している間に届いた拒否と結果不明は、戻った時に伝える', async () => {
  for (const [result, told] of [[REJECT, tell(FORBIDDEN, 'error')], [LOST, tell(UNKNOWN, 'unconfirmed')]]) {
    const t = await waiting();
    t.move(stream('ready', B));
    await t.arrive(0, result);
    t.watch();
    t.move(stream('ready'));
    assert.deepEqual(t.told(), told);
  }
});

// 切断の通知が届く前に、画面を描き直すきっかけ。arrange は接続が閉じかける前の操作
const REDRAWS = {
  タブの表示の変化: { arrange: () => {}, redraw: (t) => t.document.dispatch('visibilitychange') },
  リアクションの送信案内の期限: { arrange: (t) => { t.react(1); t.clock.advance(500); }, redraw: (t) => t.clock.advance(5000) },
  リアクションの連打制限の解除: { arrange: (t) => { t.react(10); t.clock.advance(500); }, redraw: (t) => t.clock.advance(5500) },
};
// 送信を押してから、切断が分かるまで
const DETECTIONS = {
  送信を押した直後: async (t) => {
    t.sockets.at(-1).readyState = 2;
    await t.press();
  },
  チャットの確認の後: async (t) => {
    let release;
    t.lookup.wait = new Promise((resolve) => { release = resolve; });
    await t.press();
    t.sockets.at(-1).readyState = 2;
    release();
    await settle();
  },
};

test('閉じかけの接続で送信が止まった後は、描き直しても切断の表示を保つ', async () => {
  const offline = { lines: ['', '', OFFLINE], link: true, disabled: 'true' };
  for (const [redrawName, { arrange, redraw }] of Object.entries(REDRAWS)) {
    for (const [detectionName, detect] of Object.entries(DETECTIONS)) {
      const name = `${redrawName} × ${detectionName}`;
      const t = await setup({ page: true });
      arrange(t);
      t.watch();
      await detect(t);
      assert.deepEqual(offlineView(t), offline, name);
      assert.deepEqual(t.told(), tell(OFFLINE, 'hint'), name);

      // 描き直しでは、表示を保ち、読み上げと移動を繰り返さない
      t.watch();
      redraw(t);
      assert.deepEqual(offlineView(t), offline, `${name} 描き直し`);
      t.sockets.at(-1).drop();
      assert.deepEqual(offlineView(t), offline, `${name} close`);
      assert.deepEqual(t.told(), quiet, name);

      // 再接続すると理由が消えて、送れる
      t.clock.advance(2000);
      t.open();
      assert.deepEqual(offlineView(t), { lines: ['', '', ''], link: false, disabled: 'false' }, `${name} 再接続`);
      const posts = t.log.posts.length;
      await t.press();
      assert.equal(t.log.posts.length, posts + 1, name);
    }
  }
});
