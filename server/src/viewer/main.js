// 接続・送信・表示をつなぐ
(() => {
  const clock = {
    now: () => performance.now(),
    wallNow: () => Date.now(),
    setTimeout: (callback, ms) => window.setTimeout(callback, ms),
    clearTimeout: (timer) => window.clearTimeout(timer),
  };
  const roomId = location.pathname.slice('/r/'.length);
  const view = window.createViewerView();
  let previous = { phase: 'connecting', everConnected: false };
  let wasLimited = false;

  const connection = new window.ViewerConnection({
    url: `${location.protocol === 'http:' ? 'ws:' : 'wss:'}//${location.host}/ws/rooms/${roomId}`,
    WebSocketImpl: window.WebSocket,
    clock,
    isOnline: () => navigator.onLine,
    onChange: (state) => {
      // 送れない状態になった時点で、未送信分を捨てる
      if (state.phase !== 'connected' || !state.enabled) sender.discard();
      if (state.phase === 'connected' && previous.phase !== 'connected' && previous.everConnected) {
        view.announce('band-announce', '接続しました。');
      }
      previous = state;
      render();
    },
  });
  const sender = new window.ReactionSender({
    clock,
    send: (counts) => connection.send({ type: 'reaction', counts }),
    onChange: () => render(),
  });

  function render() {
    const { state } = connection;
    const screen = window.viewerState(state, sender);
    view.render(screen);
    // 裏のタブでは読めないため、表示時間を数えない
    sender.noticeShown(screen.noticeShown && !document.hidden);
    view.renderVideo(state.videoId, state.phase);
    view.showUnavailable(state.phase === 'unavailable');
    if (wasLimited && !sender.limited && state.phase === 'connected' && state.enabled) view.announce('line-announce', 'また送れます。');
    wasLimited = sender.limited;
  }

  // 押せないボタンはフォーカスを保つため disabled にせず、ここで無視する
  document.getElementById('buttons').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || button.getAttribute('aria-disabled') === 'true') return;
    if (!connection.canSendReaction()) return;
    if (sender.press(button.dataset.type)) view.pressed(button);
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
    if (!document.hidden) connection.tick();
    render();
  });

  connection.start({ online: navigator.onLine });
  render();
})();
