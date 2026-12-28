// Google 連携とコメント投稿の状態。画面には触れず、出す内容を view() で返す。
// アクセストークンはこの中の変数だけに持ち、保存しない。中継サーバーへも送らない
(() => {
  // 期限の直前に送って失敗しないよう、少し早く期限切れにする
  const EXPIRY_MARGIN_MS = 30000;
  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
  const MAX_LENGTH = 200;
  // 投稿できたことを出しておく時間
  const SENT_MS = 5000;
  // 取り消しの結果が返らない場合に、確認できなかった扱いにするまでの時間
  const REVOKE_TIMEOUT_MS = 15000;

  const LEAD = ['視聴・チャットの閲覧・', 'リアクションは、', '連携なしで使えます。'];
  const CONNECT = ['Google で連携して', 'コメントする'];
  const RECONNECT = ['Google で', 'もう一度連携する'];
  const SENT = ['コメントを送信しました。'];
  const SENT_LISTED = [...SENT, '一覧には少し遅れて', '表示されます。'];
  const REVOKE_UNCONFIRMED = ['このページの連携は', '解除しました。', 'Google 側の解除を', '確認できなかったため、', 'Google アカウントの', '設定で確認してください。'];
  // YouTube が文字数を数える単位は確かめていないため、コードポイントで数える
  const countCharacters = (value) => [...value].length;
  // 連携できなかった理由と、待つのをやめた後の案内。文は折り返せる区切りごとの配列にする
  const NOTICES = {
    denied: ['連携を許可しなかったため、', 'コメントを投稿できません。'],
    scope: ['コメントの投稿に', '必要な項目が', '許可されませんでした。', 'もう一度連携して、', '許可の画面の項目に', 'チェックを入れてください。'],
    closed: ['連携の画面が', '閉じられたため、', '連携できませんでした。'],
    blocked: ['連携の画面を', '開けませんでした。', 'このサイトの', 'ポップアップを許可して、', 'もう一度', 'ボタンを押してください。'],
    failed: ['連携できませんでした。', 'もう一度', 'ボタンを押してください。'],
    cancelled: ['Google の画面が', '開いたままの場合は、', '閉じてください。', '許可した場合は、', 'Google アカウントの', '設定で取り消せます。'],
    library: ['Google の連携の機能を', '読み込めませんでした。'],
    channel: ['チャンネルの情報を', '取得できませんでした。', '通信状況を確認して、', 'もう一度連携してください。'],
    quota: ['本日の利用の上限に', '達したため、', '連携できませんでした。'],
  };
  const MESSAGES = {
    linking: ['Google の画面で、', '連携を進めてください。'],
    loading: ['投稿先のチャンネルを', '確認しています…'],
    expired: ['Google 連携の', '有効期限が切れました。', '入力中のコメントは', '残っています。'],
    nochannel: ['この Google アカウントには', 'YouTube チャンネルが', 'ありません。', 'YouTube で', 'チャンネルを作成してから、', 'もう一度連携してください。'],
  };
  // 今回の送信の理由と並べて出す、前の投稿の案内
  const PREVIOUS_UNCONFIRMED = ['前のコメントは、', '送り直す前に YouTube の', 'チャットで', '確認してください。'];
  const POST_ERRORS = {
    unknown: ['コメントを送信できたか、', '確認できませんでした。', '送り直す前に、', 'YouTube のチャットに', '出ていないか', '確認してください。'],
    network: ['コメントを', '送信できませんでした。', '通信状況を確認して、', 'もう一度「送信」を', '押してください。'],
    noChat: ['この配信の', 'ライブチャットは、', 'いま利用できないため、', '送信できませんでした。'],
    ended: ['この配信の', 'ライブチャットは', '終了したため、', '送信できませんでした。'],
    disabled: ['この配信では', 'ライブチャットが', '無効のため、', '送信できませんでした。'],
    rate: ['短い時間に送れる', '回数の上限に達しました。', '少し待ってから、', 'もう一度「送信」を', '押してください。'],
    quota: ['本日の投稿の上限に', '達したため、', '送信できませんでした。'],
    invalid: ['この内容は', '送信できませんでした。', '長すぎる文、URL、', '使えない記号や絵文字、', '同じ言葉の繰り返しが', 'ないかを確認してください。'],
    forbidden: ['このチャンネルでは、', 'この配信のチャットに', '投稿できません。'],
    videoChanged: ['映像が変わったため、', '送信しませんでした。', '内容を確認して、', 'もう一度「送信」を', '押してください。'],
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
   *   revoke(token, done) は連携を取り消し、Google 側の取り消しを確認できた場合だけ done へ true を渡す。load(done) はライブラリを読み込み、成否を done へ渡す。
   * @param {Function} options.verify 接続を確かめて、今の配信の状態 { target, videoId } を返す。
   * @param {Function} [options.onChange] 表示が変わるときに呼ぶ。
   * @param {Function} [options.onSent] 投稿できたときに、送った文、知らせる文（区切りの配列）、入力欄がその送信の下書きのままか（最後の送信で、
   *   送った後に書き換えていないか）を渡して呼ぶ。
   * @return {Object} 操作と view()。
   */
  window.createComposer = ({ youtube, clock, google, verify, onChange = () => {}, onSent = () => {} }) => {
    // unlinked / loading / linked / expired / nochannel
    let auth = 'unlinked';
    let library = 'loading';
    let linking = false;
    let revoking = false;
    // Google 側の解除を確認できなかったことは、ページを閉じるまで覚えておく
    let revokeUnconfirmed = false;
    let notice = '';
    // 送れなかった理由。{ kind, videoId } で持ち、同じ映像を映している間だけ出す
    let postError = null;
    // 結果が分からない投稿。映像ごとに記録の番号を持ち、その映像へ送り直すまで残す
    const unconfirmed = new Map();
    let unconfirmedCount = 0;
    // 下書きを書き換えるごと、送信を始めるごとに進める。成功した投稿が、今の下書きのものかを見分ける
    let draft = 0;
    let submission = 0;
    // 送信を押したのに投稿せずに止まり、エラー文の変化だけでは伝わらない回数。画面側は、増えるたびに今の理由を伝え直す
    let refused = 0;
    // 投稿できたことの表示。{ videoId, id }
    let sent = null;
    let sentCount = 0;
    let sentTimer = null;
    // 入力中の文字数
    let length = 0;
    let sending = false;
    let channel = null;
    let token = '';
    let deadline = 0;
    let expiryTimer = null;
    // 連携の操作ごと、トークンの持ち主が変わるごと、映像が変わるごとに進める。古い通信の応答を見分ける
    let attempt = 0;
    let session = 0;
    let revision = 0;
    let stream = { target: 'waiting', videoId: '', chat: false };
    let chat = { videoId: '', id: '' };

    function forget() {
      if (expiryTimer !== null) clock.clearTimeout(expiryTimer);
      expiryTimer = null;
      token = '';
      channel = null;
      chat = { videoId: '', id: '' };
      sending = false;
      postError = null;
    }

    // 持っているトークンと投稿先を捨てて、指定の状態にする
    function drop(next, reason = '') {
      session++;
      forget();
      auth = next;
      notice = reason;
      onChange();
    }

    // 期限切れでは session を進めない
    function expire() {
      // 送信の途中で切れた場合も、押した結果として伝える
      if (sending) refused++;
      forget();
      auth = 'expired';
      notice = '';
      onChange();
    }

    const expired = () => Boolean(token) && clock.wallNow() >= deadline;

    // Google 側の許可を取り消す。終わるまでは、次の連携を始めない
    function revoke(previous) {
      let settled = false;
      let timer = null;
      const finish = (successful) => {
        if (settled) return;
        settled = true;
        clock.clearTimeout(timer);
        revoking = false;
        if (successful !== true) revokeUnconfirmed = true;
        onChange();
      };
      revoking = true;
      timer = clock.setTimeout(() => finish(false), REVOKE_TIMEOUT_MS);
      onChange();
      google.revoke(previous, finish);
    }

    function noChannel() {
      const previous = token;
      drop('nochannel');
      // 投稿できないアカウントの許可は、残さない
      revoke(previous);
    }

    // トークンや権限が原因の失敗。映像に関係なく、連携の状態を変える
    const affectsAuth = (result) => !result.ok
      && (result.status === 401 || ['youtubeSignupRequired', 'insufficientPermissions'].includes(result.reason));

    // 認証の失敗を連携の状態に反映する。該当しない場合は false
    function failAuth(result) {
      if (!affectsAuth(result)) return false;
      if (result.reason === 'youtubeSignupRequired') noChannel();
      else if (result.reason === 'insufficientPermissions') drop('unlinked', 'scope');
      else expire();
      return true;
    }

    async function loadChannel() {
      const mine = session;
      const result = await youtube.channel(token);
      if (mine !== session || auth !== 'loading') return;
      if (result.ok && result.channel) {
        // 調べている間に期限を過ぎた場合
        if (expired()) {
          expire();
          return;
        }
        channel = result.channel;
        auth = 'linked';
        onChange();
      } else if (result.ok) noChannel();
      else if (!failAuth(result)) drop('unlinked', result.reason === 'quotaExceeded' ? 'quota' : 'channel');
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

    function fail(result, videoId) {
      sending = false;
      // 理由はエラー文ではなく連携の状態として出るため、数えて伝える
      if (affectsAuth(result)) refused++;
      if (failAuth(result)) return;
      // 別のチャットへ切り替わっている可能性があるため、調べ直す
      if (['liveChatEnded', 'liveChatNotFound', 'liveChatDisabled'].includes(result.reason)) chat = { videoId: '', id: '' };
      postError = { kind: Object.hasOwn(REASONS, result.reason) ? REASONS[result.reason] : 'network', videoId };
      onChange();
    }

    function hideSent() {
      if (sentTimer !== null) clock.clearTimeout(sentTimer);
      sentTimer = null;
      sent = null;
    }

    // 別の映像の一覧には出ないため、映像が同じ場合だけ一覧のことを伝える
    const sentMessage = (videoId) => (stream.chat && videoId === stream.videoId ? SENT_LISTED : SENT);

    function showSent(videoId) {
      hideSent();
      sent = { videoId, id: ++sentCount };
      sentTimer = clock.setTimeout(() => {
        hideSent();
        onChange();
      }, SENT_MS);
    }

    // 接続の状態で送れなかった場合。前の理由を消し、今の状態を映して理由を出し直す
    function block(current) {
      sending = false;
      postError = null;
      hideSent();
      refused++;
      setStream(current);
      onChange();
    }

    /** @param {{target: string, videoId: string, chat: boolean}} next 今の配信の状態（window.streamTarget の戻り値）。 */
    function setStream(next) {
      if (next.target === stream.target && next.videoId === stream.videoId && next.chat === stream.chat) return;
      if (next.videoId !== stream.videoId) {
        revision++;
        // 離れる映像についての表示は、残さない
        if (postError?.videoId === stream.videoId) postError = null;
        if (sent?.videoId === stream.videoId) hideSent();
      }
      stream = { target: next.target, videoId: next.videoId, chat: next.chat };
      onChange();
    }

    async function send(input) {
      const text = input.trim();
      length = countCharacters(text);
      if (auth !== 'linked' || sending || !text) return;
      if (length > MAX_LENGTH) {
        refused++;
        onChange();
        return;
      }
      if (expired()) {
        refused++;
        // 前の成功の表示は、今回の結果と取り違えないように消す
        hideSent();
        expire();
        return;
      }
      const current = verify();
      if (auth !== 'linked' || sending) return;
      if (current.target !== 'ready') {
        block(current);
        return;
      }
      const { videoId } = current;
      const mine = session;
      const startedAt = revision;
      const mySubmission = ++submission;
      const myDraft = draft;
      // 押した時点で出していた、結果が分からない投稿の記録
      const seen = unconfirmed.get(videoId);
      const stale = () => mine !== session || auth !== 'linked';
      sending = true;
      postError = null;
      hideSent();
      onChange();
      if (chat.videoId !== videoId) {
        const found = await youtube.liveChatId(token, videoId);
        if (stale()) return;
        // 映像が変わった後の結果は、認証の失敗のほかは使わない
        if (revision === startedAt || affectsAuth(found)) {
          if (!found.ok) {
            fail(found, videoId);
            return;
          }
          if (!found.liveChatId) {
            sending = false;
            postError = { kind: 'noChat', videoId };
            onChange();
            return;
          }
          chat = { videoId, id: found.liveChatId };
        }
      }
      // 調べている間に映像や接続が変わった場合は、古い動画のチャットへ送らない
      const now = verify();
      if (stale()) return;
      const changed = revision !== startedAt || now.videoId !== videoId;
      if (changed) {
        sending = false;
        postError = { kind: 'videoChanged', videoId: now.videoId };
        onChange();
        return;
      }
      if (now.target !== 'ready') {
        block(now);
        return;
      }
      if (expired()) {
        expire();
        return;
      }
      // 実際に送り直す時点で、案内を消す。押した後に届いた別の投稿の記録は残す
      if (seen !== undefined && unconfirmed.get(videoId) === seen) {
        unconfirmed.delete(videoId);
        onChange();
      }
      const result = await youtube.insert(token, chat.id, text);
      const sameSession = mine === session;
      // 送れた場合と結果が分からない場合は、連携の状態が変わった後でも伝える（二重の投稿を防ぐ）
      if (result.ok) {
        if (sameSession) sending = false;
        showSent(videoId);
        onSent(input, sentMessage(videoId), mySubmission === submission && myDraft === draft);
        onChange();
      } else if (result.status === 0 || result.status >= 500) {
        if (sameSession) sending = false;
        unconfirmed.set(videoId, ++unconfirmedCount);
        onChange();
      } else if (sameSession && auth === 'linked') fail(result, videoId);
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
        if (!google || library !== 'ready' || linking || revoking || !['unlinked', 'expired', 'nochannel'].includes(auth)) return;
        const mine = ++attempt;
        // 1回の要求で受け付ける結果は1つだけ
        const pending = () => mine === attempt && linking;
        linking = true;
        notice = '';
        onChange();
        google.request({
          response: (response) => { if (pending()) receive(response); },
          error: (type) => {
            if (!pending()) return;
            linking = false;
            if (type === 'popup_failed_to_open') notice = 'blocked';
            else notice = type === 'popup_closed' ? 'closed' : 'failed';
            onChange();
          },
        });
      },

      // 連携の画面からの通知が届かない場合に、待つのをやめる
      cancelConnect() {
        if (!linking) return;
        attempt++;
        linking = false;
        notice = 'cancelled';
        onChange();
      },

      unlink() {
        if (auth !== 'linked') return;
        const previous = token;
        attempt++;
        hideSent();
        drop('unlinked');
        revoke(previous);
      },

      // タイマーが遅れた場合（スリープなど）は、ここで期限を確かめる
      checkExpiry() {
        if (expired()) expire();
      },

      /** @param {string} value 入力欄の今の内容。 */
      edit(value) {
        draft++;
        length = countCharacters(value.trim());
        hideSent();
        onChange();
      },

      send,

      setStream,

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
        let connect = [];
        // 読み込みに失敗した間は、押せないボタンを出さない
        if (waiting && auth !== 'loading' && library !== 'failed') connect = auth === 'unlinked' ? CONNECT : RECONNECT;
        const overLimit = linked && !closed && length > MAX_LENGTH;
        const doubtful = !closed && unconfirmed.has(videoId);
        const rejected = !closed && linked && postError?.videoId === videoId;
        const failed = doubtful || rejected;
        let error = [];
        if (overLimit) error = [`${MAX_LENGTH}文字以内にしてください`, `（現在 ${length} 文字）`];
        else if (rejected) error = POST_ERRORS[postError.kind];
        // 前の投稿の結果が分からない案内は、今回の理由と別の行に出し、どちらも隠さない
        let unconfirmedWarning = [];
        if (doubtful) unconfirmedWarning = rejected && !overLimit ? PREVIOUS_UNCONFIRMED : POST_ERRORS.unknown;
        const unsendable = linked && HINTS[target];
        const showsSent = !closed && !error.length && !unsendable && Boolean(sent);
        let hint = [];
        if (showsSent) hint = sentMessage(sent.videoId);
        else if (!closed && !error.length && unsendable) hint = unsendable;
        const revokeWarning = configured && revokeUnconfirmed && !linked && auth !== 'loading';
        // 連携の画面で許可した可能性があるため、配信の終了後も出す
        const cancelled = configured && !linking && notice === 'cancelled';
        // YouTube へのリンクは、このページから投稿できない可能性がある間に出す
        const needsLink = !closed && (!linked || failed || target === 'offline') && auth !== 'nochannel' && VIDEO_ID.test(videoId);
        return {
          mode,
          message,
          connect,
          connectReady: library === 'ready' && !linking && !revoking,
          cancelConnect: waiting && linking,
          retryLibrary: waiting && library === 'failed',
          notice: cancelled || !closed && !linking && notice ? NOTICES[notice] : [],
          revokeWarning: revokeWarning ? REVOKE_UNCONFIRMED : [],
          // Google アカウントの設定へのリンクは、どちらの案内でも1つだけ出す
          security: Boolean(revokeWarning || cancelled),
          createChannel: waiting && auth === 'nochannel',
          channel: linked ? { ...channel } : null,
          form: linked && !closed,
          canSend: linked && target === 'ready' && !sending && length <= MAX_LENGTH,
          sending,
          hint,
          // 投稿できたことの表示と、結果が分からない投稿の記録の番号。出していなければ null
          sentId: showsSent ? sent.id : null,
          unconfirmedId: doubtful ? unconfirmed.get(videoId) : null,
          error,
          overLimit,
          refused,
          unconfirmedWarning,
          link: needsLink ? `https://www.youtube.com/watch?v=${videoId}` : '',
          closed,
        };
      },
    };
  };
})();
