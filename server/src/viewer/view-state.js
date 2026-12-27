// 接続と送信の状態から、画面に出す内容を決める。文は折り返せる区切りごとの配列にする
(() => {
  const PILLS = {
    connecting: { text: '接続しています…', tone: 'idle' },
    connected: { text: '受信中', tone: 'active' },
    reconnecting: { text: '再接続中', tone: 'warning' },
    failed: { text: '切断', tone: 'warning' },
    incompatible: { text: '切断', tone: 'warning' },
    closed: { text: '配信終了', tone: 'idle' },
    // 画面全体を案内に差し替えるため、表示はされない
    unavailable: { text: '切断', tone: 'idle' },
  };

  function band({ phase, everConnected }) {
    if (phase === 'reconnecting') {
      return everConnected
        ? { text: ['接続が切れました。', '自動で再接続しています。'], delayed: true }
        : { text: ['接続できていません。', '自動でもう一度試しています。'], delayed: true };
    }
    if (phase === 'failed') {
      return everConnected
        ? { text: ['接続が切れました。', 'リアクションは送れません。'], retry: true }
        : { text: ['接続できませんでした。'], retry: true };
    }
    if (phase === 'incompatible') {
      return { text: ['接続できませんでした。', '再読み込みしても直らない場合は、', '配信者にお知らせください。'], retry: true, reload: true };
    }
    if (phase === 'closed') return { text: ['このページでのリアクションの', '受付は終了しました。'] };
    return { text: [] };
  }

  /**
   * @param {{phase: string, everConnected: boolean, enabled: boolean}} connection 接続の状態。
   * @param {{limited: boolean, notice: boolean}} sender 送信の状態。
   * @return {Object} pill、band、buttons（ready / off / limited）、line、noticeShown（送信の案内を出しているか）。
   */
  window.viewerState = ({ phase, everConnected, enabled }, { limited, notice }) => {
    let buttons = 'off';
    let line = [];
    let noticeShown = false;
    // 下の1行は、接続中だけ。上ほど優先する
    if (phase === 'connected') {
      if (!enabled) line = ['いまはリアクションを', '受け付けていません。'];
      else if (limited) line = ['いまは送れません。', '数秒待つと、また送れます。'];
      else if (notice) {
        line = ['送信しました。', '映像には少し遅れて表示されます。'];
        noticeShown = true;
      }
      if (enabled) buttons = limited ? 'limited' : 'ready';
    }
    return { pill: PILLS[phase], band: band({ phase, everConnected }), buttons, line, noticeShown };
  };
})();
