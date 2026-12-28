// Google 連携とコメント投稿の状態。画面には触れず、出す内容を view() で返す。
// アクセストークンはこの中の変数だけに持ち、保存しない。中継サーバーへも送らない
(() => {
  // 期限の直前に送って失敗しないよう、少し早く期限切れにする
  const EXPIRY_MARGIN_MS = 30000;
  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

  const LEAD = ['視聴・チャットの閲覧・リアクションは、', '連携なしで使えます。'];
  // 連携できなかった理由。文は折り返せる区切りごとの配列にする
  const NOTICES = {
    denied: ['連携を許可しなかったため、', 'コメントを投稿できません。'],
    scope: ['コメントの投稿に必要な項目が', '許可されませんでした。', 'もう一度連携して、', '許可の画面の項目にチェックを入れてください。'],
    closed: ['連携の画面が閉じられたため、', '連携できませんでした。'],
    blocked: ['連携の画面を開けませんでした。', 'このサイトのポップアップを許可して、', 'もう一度ボタンを押してください。'],
    failed: ['連携できませんでした。', 'もう一度ボタンを押してください。'],
    library: ['Google の連携の機能を', '読み込めませんでした。'],
    channel: ['チャンネルの情報を取得できませんでした。', '通信状況を確認して、', 'もう一度連携してください。'],
    quota: ['本日の利用の上限に達したため、', '連携できませんでした。'],
    revoke: ['このページの連携は解除しました。', 'Google 側の解除を確認できなかったため、', 'Google アカウントの設定で確認してください。'],
  };
  const MESSAGES = {
    linking: ['Google の画面で、', '連携を進めてください。'],
    loading: ['投稿先のチャンネルを', '確認しています…'],
    expired: ['Google 連携の有効期限が切れました。', '入力中のコメントは残っています。'],
    nochannel: ['この Google アカウントには', 'YouTube チャンネルがありません。', 'YouTube でチャンネルを作成してから、', 'もう一度連携してください。'],
  };
  const POST_ERRORS = {
    network: ['コメントを送信できませんでした。', '通信状況を確認して、', 'もう一度「送信」を押してください。'],
    noChat: ['この配信のライブチャットは、', 'いま利用できないため、', '送信できませんでした。'],
    ended: ['この配信のライブチャットは終了したため、', '送信できませんでした。'],
    disabled: ['この配信ではライブチャットが無効のため、', '送信できませんでした。'],
    rate: ['短い時間に送れる回数の上限に達しました。', '少し待ってから、', 'もう一度「送信」を押してください。'],
    quota: ['本日の投稿の上限に達したため、', '送信できませんでした。'],
    invalid: ['この内容は送信できませんでした。', '長すぎる文、URL、使えない記号や絵文字、', '同じ言葉の繰り返しがないかを確認してください。'],
    forbidden: ['このチャンネルでは、', 'この配信のチャットに投稿できません。'],
    videoChanged: ['映像が変わったため、', '送信しませんでした。', '内容を確認して、', 'もう一度「送信」を押してください。'],
  };
  // API のエラー理由と、出す文の対応。載っていない理由は network の文にする
  const REASONS = {
    liveChatEnded: 'ended',
    liveChatNotFound: 'noChat',
    liveChatDisabled: 'disabled',
    rateLimitExceeded: 'rate',
    userRequestsExceedRateLimit: 'rate',
    quotaExceeded: 'quota',
    messageTextInvalid: 'invalid',
    INVALID_REQUEST_METADATA: 'invalid',
    invalid: 'invalid',
    forbidden: 'forbidden',
    channelClosed: 'forbidden',
    channelSuspended: 'forbidden',
    authenticatedUserAccountClosed: 'forbidden',
    authenticatedUserAccountSuspended: 'forbidden',
    unsupportedSupervisedAccount: 'forbidden',
  };
  // 映像の指定や接続の状態で、送れない理由
  const HINTS = {
    none: ['配信の映像が指定されると、', 'コメントを送信できます。'],
    offline: ['接続が切れている間は、', 'コメントを送信できません。'],
  };

  /**
   * @param {Object} options
   * @param {Object} options.youtube createYouTubeClient の戻り値。
   * @param {Object} options.clock wallNow、setTimeout、clearTimeout。
   * @param {?Object} options.google 連携の設定が無ければ null。request(handlers) は連携の画面を開き（押した操作の中で同期的に呼ぶ）、
   *   revoke(token, done) は連携を取り消す。load(done) はライブラリを読み込み、成否を done へ渡す。
   * @param {Function} options.verify 接続を確かめて、今の配信の状態 { target, videoId } を返す。
   * @param {Function} [options.onChange] 表示が変わるときに呼ぶ。
   * @param {Function} [options.onSent] 投稿できたときに、送った文を渡して呼ぶ。
   * @return {Object} 操作と view()。
   */
  window.createComposer = ({ youtube, clock, google, verify, onChange = () => {}, onSent = () => {} }) => {
    // unlinked / loading / linked / expired / nochannel
    let auth = 'unlinked';
    let library = 'loading';
    let linking = false;
    let notice = '';
    let postError = '';
    let sending = false;
    let channel = null;
    let token = '';
    let deadline = 0;
    let expiryTimer = null;
    // 連携の操作ごとと、トークンの持ち主が変わるごとに進める。古い通信の応答を捨てるために使う
    let attempt = 0;
    let session = 0;
    let stream = { target: 'waiting', videoId: '' };
    let chat = { videoId: '', id: '' };

    function forget() {
      if (expiryTimer !== null) clock.clearTimeout(expiryTimer);
      expiryTimer = null;
      token = '';
      channel = null;
      chat = { videoId: '', id: '' };
      sending = false;
      postError = '';
    }

    // 持っているトークンと投稿先を捨てて、指定の状態にする
    function drop(next, reason = '') {
      session++;
      forget();
      auth = next;
      notice = reason;
      onChange();
    }

    // 期限切れでは session を進めない。期限の直前に送った投稿の成功は、受け取って入力欄を空にする
    function expire() {
      forget();
      auth = 'expired';
      notice = '';
      onChange();
    }

    const expired = () => Boolean(token) && clock.wallNow() >= deadline;

    function noChannel() {
      // 投稿できないアカウントの許可は、残さない
      google.revoke(token, () => {});
      drop('nochannel');
    }

    async function loadChannel() {
      const mine = session;
      const result = await youtube.channel(token);
      if (mine !== session || auth !== 'loading') return;
      if (result.ok && result.channel) {
        channel = result.channel;
        auth = 'linked';
        onChange();
      } else if (result.ok || result.reason === 'youtubeSignupRequired') noChannel();
      else if (result.reason === 'insufficientPermissions') drop('unlinked', 'scope');
      else drop('unlinked', result.reason === 'quotaExceeded' ? 'quota' : 'channel');
    }

    function receive(response) {
      linking = false;
      if (response.error || !response.accessToken) {
        notice = response.error === 'access_denied' ? 'denied' : 'failed';
      } else if (!response.granted) {
        notice = 'scope';
      } else {
        drop('loading');
        token = response.accessToken;
        const lifetime = Math.max(0, response.expiresIn * 1000 - EXPIRY_MARGIN_MS);
        deadline = clock.wallNow() + lifetime;
        expiryTimer = clock.setTimeout(expire, lifetime);
        loadChannel();
        return;
      }
      onChange();
    }

    function loadLibrary() {
      library = 'loading';
      if (notice === 'library') notice = '';
      google.load((loaded) => {
        library = loaded ? 'ready' : 'failed';
        if (!loaded) notice = 'library';
        else if (notice === 'library') notice = '';
        onChange();
      });
      onChange();
    }

    function fail(result) {
      sending = false;
      if (result.reason === 'youtubeSignupRequired') {
        noChannel();
        return;
      }
      if (result.reason === 'insufficientPermissions') {
        drop('unlinked', 'scope');
        return;
      }
      if (result.status === 401) {
        expire();
        return;
      }
      // 別のチャットへ切り替わっている可能性があるため、調べ直す
      if (['liveChatEnded', 'liveChatNotFound', 'liveChatDisabled'].includes(result.reason)) chat = { videoId: '', id: '' };
      postError = Object.hasOwn(REASONS, result.reason) ? REASONS[result.reason] : 'network';
      onChange();
    }

    async function send(input) {
      const text = input.trim();
      if (auth !== 'linked' || sending || !text) return;
      if (expired()) {
        expire();
        return;
      }
      const { target, videoId } = verify();
      // 確かめる間に状態が変わった場合は、次の表示で理由が出る
      if (target !== 'ready' || auth !== 'linked' || sending) return;
      const mine = session;
      const stale = () => mine !== session || auth !== 'linked';
      sending = true;
      postError = '';
      onChange();
      if (chat.videoId !== videoId) {
        const found = await youtube.liveChatId(token, videoId);
        if (stale()) return;
        if (!found.ok) {
          fail(found);
          return;
        }
        if (!found.liveChatId) {
          sending = false;
          postError = 'noChat';
          onChange();
          return;
        }
        chat = { videoId, id: found.liveChatId };
      }
      // 調べている間に映像や接続が変わった場合は、古い動画のチャットへ送らない
      const now = verify();
      if (stale()) return;
      if (now.target !== 'ready' || now.videoId !== videoId) {
        sending = false;
        postError = now.videoId !== videoId ? 'videoChanged' : '';
        onChange();
        return;
      }
      const result = await youtube.insert(token, chat.id, text);
      // 期限切れになった後でも、送れた分は入力欄から消す
      if (mine !== session) return;
      if (result.ok) {
        sending = false;
        onSent(input);
        onChange();
      } else if (auth === 'linked') fail(result);
    }

    return {
      start() {
        if (google) loadLibrary();
        else onChange();
      },

      retryLibrary() {
        if (google && library === 'failed') loadLibrary();
      },

      // 連携の画面はポップアップのため、押した操作の中で同期的に呼ぶ
      connect() {
        if (!google || library !== 'ready' || !['unlinked', 'expired', 'nochannel'].includes(auth)) return;
        const mine = ++attempt;
        linking = true;
        notice = '';
        onChange();
        google.request({
          response: (response) => { if (mine === attempt) receive(response); },
          error: (type) => {
            // 応答を受け取った後の通知は使わない
            if (mine !== attempt || !linking) return;
            linking = false;
            if (type === 'popup_failed_to_open') notice = 'blocked';
            else notice = type === 'popup_closed' ? 'closed' : 'failed';
            onChange();
          },
        });
      },

      unlink() {
        if (auth !== 'linked') return;
        const previous = token;
        attempt++;
        drop('unlinked');
        const mine = session;
        google.revoke(previous, (successful) => {
          // 後から連携し直した場合は、前の連携の結果を出さない
          if (successful || mine !== session || auth !== 'unlinked' || linking) return;
          notice = 'revoke';
          onChange();
        });
      },

      // タイマーが遅れた場合（スリープなど）は、ここで期限を確かめる
      checkExpiry() {
        if (expired()) expire();
      },

      send,

      /** @param {{target: string, videoId: string}} next 今の配信の状態（window.streamTarget の戻り値）。 */
      setStream(next) {
        if (next.target === stream.target && next.videoId === stream.videoId) return;
        // 前の映像への投稿の失敗は、残さない
        if (next.videoId !== stream.videoId) postError = '';
        stream = { target: next.target, videoId: next.videoId };
        onChange();
      },

      view() {
        const { target, videoId } = stream;
        const closed = target === 'closed';
        const configured = Boolean(google);
        const linked = configured && auth === 'linked';
        const waiting = configured && !linked && !closed;
        let mode = 'none';
        if (linked) mode = 'linked';
        else if (waiting) mode = auth;
        let message = [];
        if (waiting) {
          if (linking) message = MESSAGES.linking;
          else if (auth === 'unlinked') message = LEAD;
          else message = MESSAGES[auth];
        }
        let connect = '';
        if (waiting && auth !== 'loading') connect = auth === 'unlinked' ? 'Google で連携してコメントする' : 'Google でもう一度連携する';
        // YouTube へのリンクは、このページから投稿できない可能性がある間に出す
        const needsLink = !closed && (!linked || Boolean(postError)) && auth !== 'nochannel' && VIDEO_ID.test(videoId);
        return {
          mode,
          message,
          connect,
          connectReady: library === 'ready',
          retryLibrary: waiting && library === 'failed',
          notice: !closed && !linking && notice ? NOTICES[notice] : [],
          securityLink: !closed && notice === 'revoke',
          createChannel: waiting && auth === 'nochannel',
          channel: linked ? { ...channel } : null,
          form: linked && !closed,
          canSend: linked && target === 'ready' && !sending,
          sending,
          hint: linked && !postError ? HINTS[target] ?? [] : [],
          error: linked && !closed && postError ? POST_ERRORS[postError] : [],
          link: needsLink ? `https://www.youtube.com/watch?v=${videoId}` : '',
          closed,
        };
      },
    };
  };
})();
