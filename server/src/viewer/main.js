// 接続・送信・表示をつなぐ
(() => {
  const RECONNECTED = '接続しました。';
  const SENDABLE = 'また送れます。';
  const UNAVAILABLE = 'この URL は現在使えません。URL が正しいか、配信者の案内を確認してください。';
  const clock = {
    now: () => performance.now(),
    wallNow: () => Date.now(),
    setTimeout: (callback, ms) => window.setTimeout(callback, ms),
    clearTimeout: (timer) => window.clearTimeout(timer),
  };
  const roomId = location.pathname.slice('/r/'.length);
  const view = window.createViewerView();
  const chat = window.createChatList({
    scroller: document.getElementById('chat-scroll'),
    list: document.getElementById('chat-list'),
    button: document.getElementById('chat-new'),
    announcer: document.getElementById('chat-announce'),
  });
  // 最後に接続に成功した後（まだ無ければページを開いた後）に、接続できない状態を通ったか
  let troubled = false;
  let wasLimited = false;

  const connection = new window.ViewerConnection({
    url: `${location.protocol === 'http:' ? 'ws:' : 'wss:'}//${location.host}/ws/rooms/${roomId}`,
    WebSocketImpl: window.WebSocket,
    clock,
    isOnline: () => navigator.onLine,
    onChat: (change) => {
      if (change.type === 'chatRemove') chat.remove(change);
      else {
        if (change.reset) chat.reset(connection.chatVideoId);
        chat.add(change.items);
      }
      render();
    },
    onChange: (state) => {
      if (state.phase === 'reconnecting' || state.phase === 'failed') troubled = true;
      const reconnected = state.phase === 'connected' && troubled;
      // 下の接続の確認で通知が入れ子になるため、先に戻す。確認で接続し直した場合は、その通知で目印がまた立ち、次の成功で読み上げる
      if (reconnected) troubled = false;
      // 送れない状態になった時点で、未送信分を捨てる
      if (state.phase !== 'connected' || !state.enabled) sender.discard();
      // スリープや回線の切断は通知より先に起きるため、伝える直前に確かめる
      if (reconnected && connection.checkConnection()) view.announce('band-announce', RECONNECTED);
      render();
      // 使えない URL の案内は読み上げの対象ではないため、接続できない状態の後に差し替わった場合はここで伝える
      if (state.phase === 'unavailable' && troubled) view.announce('page-announce', UNAVAILABLE);
    },
  });
  const sender = new window.ReactionSender({
    clock,
    send: (counts) => connection.send({ type: 'reaction', counts }),
    onChange: () => render(),
  });

  // コメントの投稿先。閉じかけの接続は、切断の通知が届く前でも使わない（送信時と描き直しで判定をそろえる）
  function commentStream(connected = connection.socketOpen) {
    const stream = window.streamTarget(connection.state, connection.videoConfirmed);
    return !connected && stream.target === 'ready' ? { ...stream, target: 'offline' } : stream;
  }

  const comments = window.createCommentPanel({
    // 投稿の直前にも、スリープや回線の切断を確かめる
    verify: () => commentStream(connection.checkConnection()),
  });

  // 5種類のボタンと絵文字のボタンで共通の送信
  function press(button) {
    if (button.getAttribute('aria-disabled') === 'true') return;
    if (!connection.canSendReaction()) return;
    if (sender.press(button.dataset.type)) view.pressed(button);
  }
  const picker = window.createEmojiPicker({ onSelect: press });

  function render() {
    // 下の確認で描き直しが入れ子になるため、読み上げが重ならないよう先に記録する
    const released = wasLimited && !sender.limited;
    wasLimited = sender.limited;
    // 切れた通知の処理中に確かめると接続し直しが重なるため、接続中で受け付けている場合だけ確かめる
    const sendable = released && connection.phase === 'connected' && connection.enabled && connection.canSendReaction();
    // 確認で接続し直すことがあるため、状態はこの後に読む
    const { state } = connection;
    const screen = window.viewerState(state, sender, chat.size > 0);
    view.render(screen);
    picker.render(screen);
    // 裏のタブでは読めないため、表示時間を数えない
    sender.noticeShown(screen.noticeShown && !document.hidden);
    view.renderVideo(state.videoId, state.phase);
    view.showUnavailable(state.phase === 'unavailable');
    comments.setStream(commentStream());
    // お知らせの内容と違う状態になったら消す
    if (screen.buttons !== 'ready') view.retract('line-announce', SENDABLE);
    if (state.phase !== 'connected') view.retract('band-announce', RECONNECTED);
    if (sendable) view.announce('line-announce', SENDABLE);
  }

  // 押せないボタンはフォーカスを保つため disabled にせず、ここで無視する
  document.getElementById('buttons').addEventListener('click', (event) => {
    // 絵文字のパネルを開くボタンは、送信に含めない
    const button = event.target.closest('button[data-type]');
    if (button) press(button);
  });
  document.getElementById('retry').addEventListener('click', () => {
    if (connection.phase === 'incompatible') {
      location.reload();
      return;
    }
    view.focusBand();
    connection.reconnect();
  });

  // 回線の切断と復帰、画面へ戻った時のスリープの確認
  window.addEventListener('offline', () => connection.setOffline());
  window.addEventListener('online', () => connection.setOnline());
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      connection.tick();
      comments.checkExpiry();
    }
    render();
  });

  connection.start({ online: navigator.onLine });
  render();
  // スクリプトが動いたため、読み込み直しの案内は要らない
  document.getElementById('boot-note')?.remove();
})();
