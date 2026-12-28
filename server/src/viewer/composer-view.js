// コメント欄の表示と、Google Identity Services の読み込み。外部の値は textContent と検証済みの URL だけで入れる
(() => {
  const LIBRARY_URL = 'https://accounts.google.com/gsi/client';
  const LOAD_TIMEOUT_MS = 10000;
  const ANNOUNCE_MS = 5000;
  const SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

  const $ = (id) => document.getElementById(id);
  const phrases = (parts) => parts.map((part) => {
    const span = document.createElement('span');
    span.textContent = part;
    return span;
  });

  // GIS のトークンモデル。https://developers.google.com/identity/oauth2/web/guides/use-token-model
  function createGoogleAuth(clientId) {
    const library = () => window.google?.accounts?.oauth2;
    let script = null;
    let timer;

    return {
      load(done) {
        clearTimeout(timer);
        script?.remove();
        script = null;
        if (library()) {
          done(true);
          return;
        }
        const element = document.createElement('script');
        element.src = LIBRARY_URL;
        element.async = true;
        const finish = () => {
          if (script !== element) return;
          clearTimeout(timer);
          done(Boolean(library()));
        };
        // 時間切れの後に読み込めた場合も、使えるようにする
        element.addEventListener('load', finish);
        element.addEventListener('error', finish);
        script = element;
        timer = setTimeout(() => done(false), LOAD_TIMEOUT_MS);
        document.head.append(element);
      },

      // ポップアップを開くため、押した操作の中で同期的に呼ぶ
      request({ response, error }) {
        try {
          library().initTokenClient({
            client_id: clientId,
            scope: SCOPE,
            // 以前に許可した別の権限を、トークンに含めない
            include_granted_scopes: false,
            callback: (result) => response({
              error: result.error,
              accessToken: result.access_token,
              expiresIn: Number(result.expires_in) || 3600,
              // 許可の画面でチェックを外された場合を見分ける
              granted: !result.error && library().hasGrantedAllScopes(result, SCOPE),
            }),
            error_callback: (failure) => error(failure?.type),
          }).requestAccessToken();
        } catch {
          // ライブラリの例外は、内容を記録も表示もしない
          error('unknown');
        }
      },

      revoke(token, done) {
        try {
          library().revoke(token, (result) => done(result?.successful === true));
        } catch {
          done(false);
        }
      },
    };
  }

  window.createGoogleAuth = createGoogleAuth;

  /**
   * @param {Object} options
   * @param {Function} options.verify 接続を確かめて、今の配信の状態 { target, videoId } を返す。
   * @return {{setStream: Function, checkExpiry: Function}}
   */
  window.createCommentPanel = ({ verify }) => {
    // 中継サーバーがページに埋め込む OAuth クライアント ID（公開される値）。空なら連携を出さない
    const clientId = document.querySelector('meta[name="google-client-id"]').content;
    const section = $('comment');
    const input = $('comment-input');
    const dialog = $('consent');
    let shown = { mode: 'none', message: '', notice: '', error: '', unconfirmedId: null, refused: 0, revoke: '', sentId: null };
    let announceTimer;
    let avatarKey = '';

    function announce(text) {
      clearTimeout(announceTimer);
      $('comment-announce').textContent = text;
      announceTimer = setTimeout(() => { $('comment-announce').textContent = ''; }, ANNOUNCE_MS);
    }

    const composer = window.createComposer({
      youtube: window.createYouTubeClient({ fetch: window.fetch.bind(window), clock: window }),
      clock: {
        wallNow: () => Date.now(),
        setTimeout: (callback, ms) => window.setTimeout(callback, ms),
        clearTimeout: (timer) => window.clearTimeout(timer),
      },
      google: clientId ? createGoogleAuth(clientId) : null,
      verify,
      onChange: () => render(),
      onSent: (_, message, sameDraft) => {
        // 別の送信をした後や、書き換えた後の下書きは残す
        if (sameDraft) input.value = '';
        announce(message.join(''));
      },
    });

    // 同じ内容は書き直さない
    function write(element, parts) {
      const key = parts.join('');
      element.hidden = !key;
      if (element.dataset.key === key) return;
      element.dataset.key = key;
      element.replaceChildren(...phrases(parts));
    }

    function renderChannel(channel) {
      $('comment-destination').hidden = !channel;
      const key = channel ? `${channel.id}\n${channel.title}\n${channel.avatar}` : '';
      if (key === avatarKey) return;
      avatarKey = key;
      $('comment-channel').textContent = channel?.title ?? '';
      $('comment-avatar').replaceChildren(...channel ? [window.createChatAvatar({ name: channel.title, avatar: channel.avatar, by: channel.id })] : []);
    }

    // 状態が変わって、フォーカスのあった要素が消えた場合の移り先
    function restoreFocus(view) {
      const active = document.activeElement;
      if (active !== document.body && !active.closest('[hidden]')) return;
      let target = section;
      if (view.form) target = input;
      else if (view.mode === 'unlinked' && view.connect.length) target = $('comment-connect');
      // 期限切れの直後の入力やスペースキーで、意図せず連携の画面を開かないよう、文へ移す
      else if (view.message.length) target = $('comment-message');
      else if (view.channel) target = $('comment-unlink');
      else if (view.link) target = $('comment-link');
      target.focus({ preventScroll: true });
    }

    // 何が起きたら読み上げて、見える位置へ動かすかは、ここで決める
    function announceChange(view) {
      const next = {
        mode: view.mode,
        message: view.message.join(''),
        notice: view.notice.join(''),
        // 文字数の超過は、入力するたびに読み上げない
        error: view.overLimit ? 'overLimit' : view.error.join(''),
        hint: view.hint.join(''),
        unconfirmedId: view.unconfirmedId,
        refused: view.refused,
        revoke: view.revokeWarning.join(''),
        sentId: view.sentId,
      };
      const unconfirmed = view.unconfirmedWarning.join('');
      // 文字数の超過は、前の投稿の案内を続けて読み上げない
      const following = view.overLimit ? '' : unconfirmed;
      // 送信を押して止まった場合は、文が同じでも今の理由をもう一度伝える
      const stopped = next.refused !== shown.refused;
      const reason = stopped ? ['error', 'notice', 'message', 'hint'].find((key) => next[key]) : undefined;
      // 前の投稿の案内は今回の状態で言い回しが変わるため、記録が変わった時だけ伝える
      const warned = next.unconfirmedId !== null && next.unconfirmedId !== shown.unconfirmedId;
      if (reason) {
        // フォーカスを移した文は、そこで読まれるため重ねない
        if (reason !== 'message' || document.activeElement !== $('comment-message')) announce(`${view[reason].join('')}${following}`);
      } else if (next.error && next.error !== shown.error) announce(`${view.error.join('')}${following}`);
      else if (warned) announce(unconfirmed);
      else if (next.revoke && next.revoke !== shown.revoke) announce(next.revoke);
      else if (next.notice && next.notice !== shown.notice) announce(next.notice);
      else if (next.mode === 'linked' && shown.mode !== 'linked') announce(`投稿先は ${view.channel.title} です。`);
      // ページを開いた時の説明は、読み上げない
      else if (next.message !== shown.message && shown.message) announce(next.message);
      // 操作の結果と連携の失敗の理由は、固定したリアクションの欄の裏に出ても読めるように、見える位置へ動かす
      let appeared = ['error', 'notice', 'revoke'].find((key) => next[key] && next[key] !== shown[key]);
      if (warned && appeared !== 'error') appeared = 'unconfirmed';
      if (reason) appeared = reason;
      if (next.sentId !== null && next.sentId !== shown.sentId) appeared = 'hint';
      shown = next;
      // 前の投稿の案内が下にある場合は先にそこまで動かし、今回の理由が隠れない位置で止める
      if ((appeared === 'error' || reason) && unconfirmed) $('comment-unconfirmed').scrollIntoView({ block: 'nearest' });
      if (appeared) $(`comment-${appeared}`).scrollIntoView({ block: 'nearest' });
    }

    function render() {
      const view = composer.view();
      const hadFocus = section.contains(document.activeElement) || dialog.contains(document.activeElement);
      write($('comment-message'), view.message);
      renderChannel(view.channel);
      $('comment-form').hidden = !view.form;
      input.readOnly = view.sending;
      $('comment-send').setAttribute('aria-disabled', String(!view.canSend));
      $('comment-form').setAttribute('aria-busy', String(view.sending));
      write($('comment-error'), view.error);
      write($('comment-unconfirmed'), view.unconfirmedWarning);
      write($('comment-hint'), view.hint);
      const connect = $('comment-connect');
      write(connect, view.connect);
      connect.setAttribute('aria-disabled', String(!view.connectReady));
      write($('comment-notice'), view.notice);
      $('comment-cancel').hidden = !view.cancelConnect;
      $('comment-retry').hidden = !view.retryLibrary;
      write($('comment-revoke'), view.revokeWarning);
      $('comment-security').hidden = !view.security;
      $('comment-create').hidden = !view.createChannel;
      const link = $('comment-link');
      link.hidden = !view.link;
      if (view.link) link.href = view.link;
      else link.removeAttribute('href');
      // 出すものが無い間は、空の欄にする
      const empty = [...section.children].every((child) => child.hidden || child.id === 'comment-announce');
      section.classList.toggle('is-empty', empty);
      if (view.mode !== 'unlinked' && dialog.open) dialog.close();
      if (hadFocus) restoreFocus(view);
      announceChange(view);
    }

    $('comment-connect').addEventListener('click', () => {
      if ($('comment-connect').getAttribute('aria-disabled') === 'true') return;
      // 最初の連携の前には、公開される名前とアイコンを伝える
      if (composer.view().mode === 'unlinked') dialog.showModal();
      else composer.connect();
    });
    $('consent-accept').addEventListener('click', () => {
      // 先に呼ぶ。後から開くポップアップは、ブラウザに止められる
      composer.connect();
      dialog.close();
      $('comment-connect').focus({ preventScroll: true });
    });
    const cancel = () => {
      dialog.close();
      $('comment-connect').focus({ preventScroll: true });
    };
    $('consent-cancel').addEventListener('click', cancel);
    // 背景を押した場合も閉じる
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) cancel();
    });
    $('comment-cancel').addEventListener('click', () => composer.cancelConnect());
    $('comment-retry').addEventListener('click', () => composer.retryLibrary());
    input.addEventListener('input', () => composer.edit(input.value));
    $('comment-unlink').addEventListener('click', () => composer.unlink());
    // 日本語変換を確定する Enter では送信しない（Safari は isComposing が false で keyCode が 229 になる）
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229)) event.preventDefault();
    });
    $('comment-form').addEventListener('submit', (event) => {
      event.preventDefault();
      if (!input.value.trim()) {
        input.focus();
        return;
      }
      composer.send(input.value);
    });

    composer.start();
    return {
      setStream: (stream) => composer.setStream(stream),
      checkExpiry: () => composer.checkExpiry(),
    };
  };
})();
