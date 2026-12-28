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
  // 接続中は、チャットを受け取れているかに合わせる
  const CHAT_PILLS = {
    quota: { text: '取得停止', tone: 'warning' },
    unavailable: { text: '取得停止', tone: 'warning' },
    error: { text: '再試行中', tone: 'warning' },
    disabled: { text: '接続中', tone: 'idle' },
    none: { text: '配信待ち', tone: 'idle' },
    waiting: { text: '配信待ち', tone: 'idle' },
  };
  // このページにコメントを出せず、YouTube で読んでもらう状態
  const LINK_STATUSES = ['disabled', 'quota', 'unavailable'];
  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

  // 一覧にコメントが無い間の文
  const EMPTY = {
    disabled: ['このページでは、', 'チャットを表示できません。', 'コメントは YouTube で', '確認してください。'],
    none: ['配信の映像が指定されると、', 'チャットが表示されます。'],
    waiting: ['配信が始まると、', 'コメントが表示されます。'],
    active: ['まだコメントはありません。'],
    quota: ['本日の取得の上限に達したため、', 'チャットを表示できません。', 'コメントは YouTube で', '確認してください。'],
    error: ['チャットを取得できません。', '自動でもう一度試しています。'],
    unavailable: ['この配信のチャットは', '表示できません。', 'コメントは YouTube で', '確認してください。'],
  };
  // コメントが出ている間に、新しい分が届かなくなった理由
  const STALLED = {
    disabled: ['新しいコメントは表示されません。', 'YouTube で確認してください。'],
    quota: ['本日の取得の上限に達したため、', '新しいコメントは表示されません。', 'YouTube で確認してください。'],
    error: ['新しいコメントを取得できません。', '自動でもう一度試しています。'],
    unavailable: ['新しいコメントは表示されません。', 'YouTube で確認してください。'],
  };
  const ENDED = ['配信は終了しました。', 'コメントとリアクションの', '受付も終了しています。'];
  // 配信者が部屋を終えた場合のほかは、配信が続いている可能性がある
  const CLOSED = ['このページでのコメントと', 'リアクションの受付は', '終了しました。', '配信が続いている場合は、', 'YouTube で視聴できます。'];

  const streamEnded = ({ phase, chatStatus, closeReason }) => chatStatus === 'ended' && ['connected', 'closed'].includes(phase)
    || phase === 'closed' && closeReason === 'ended';

  function band(connection, hasMessages) {
    const { phase, everConnected, chatStatus } = connection;
    if (streamEnded(connection)) return { text: ENDED };
    if (phase === 'reconnecting') {
      return everConnected
        ? { text: ['接続が切れました。', '自動で再接続しています。'], delayed: true }
        : { text: ['接続できていません。', '自動でもう一度試しています。'], delayed: true };
    }
    if (phase === 'failed') {
      return everConnected
        ? { text: ['接続が切れました。', 'コメントを表示できず、', 'リアクションも送れません。'], retry: true }
        : { text: ['接続できませんでした。'], retry: true };
    }
    if (phase === 'incompatible') {
      return { text: ['接続できませんでした。', '再読み込みしても直らない場合は、', '配信者にお知らせください。'], retry: true, reload: true };
    }
    if (phase === 'closed') return { text: CLOSED };
    return { text: (phase === 'connected' && hasMessages && STALLED[chatStatus]) || [] };
  }

  function emptyChat({ phase, chatStatus }, hasMessages) {
    if (hasMessages) return [];
    if (phase === 'connecting' || phase === 'connected' && !chatStatus) return ['チャットを確認しています…'];
    return (phase === 'connected' && EMPTY[chatStatus]) || [];
  }

  function pillFor(connection, ended) {
    const { phase, chatStatus } = connection;
    if (ended) return PILLS.closed;
    if (phase === 'closed') return { text: '受付終了', tone: 'idle' };
    return (phase === 'connected' && CHAT_PILLS[chatStatus]) || PILLS[phase];
  }

  // YouTube へのリンクを出す場所。帯に文があれば帯の中、無ければ一覧が空の間の文の下
  function linkFor({ phase, chatStatus, videoId }, ended, bandShown) {
    if (ended || !VIDEO_ID.test(videoId ?? '')) return null;
    if (phase !== 'closed' && !(phase === 'connected' && LINK_STATUSES.includes(chatStatus))) return null;
    return { place: bandShown ? 'band' : 'empty', url: `https://www.youtube.com/watch?v=${videoId}` };
  }

  // 待っていても送れる状態に戻らない接続の状態
  const GONE = ['failed', 'incompatible', 'closed', 'unavailable'];

  /**
   * コメントの投稿先になる配信の状態。古い映像へ投稿しないよう、接続中の映像だけを送り先にする。
   *
   * @param {{phase: string, chatStatus: ?string, closeReason: string, videoId: ?string}} connection 接続の状態。
   * @param {boolean} [confirmed] 今の接続で映像の指定を受け取ったか。
   * @return {{target: string, videoId: string}} target は ready / none（映像の指定が無い）/ waiting（確認中）/
   *   offline（接続が切れている）/ closed（配信や受け付けが終了）。videoId は分かっている場合だけ。
   */
  window.streamTarget = (connection, confirmed = true) => {
    const { phase } = connection;
    const videoId = VIDEO_ID.test(connection.videoId ?? '') ? connection.videoId : '';
    let target = videoId ? 'ready' : 'none';
    if (streamEnded(connection) || ['closed', 'unavailable'].includes(phase)) target = 'closed';
    else if (phase === 'connecting' || phase === 'connected' && (!confirmed || connection.videoId === null)) target = 'waiting';
    else if (phase !== 'connected') target = 'offline';
    // chat は、一覧に新しいコメントが届く状態か
    return { target, videoId, chat: phase === 'connected' && connection.chatStatus === 'active' };
  };

  /**
   * @param {{phase: string, everConnected: boolean, enabled: boolean, chatStatus: ?string, closeReason: string, videoId: ?string}} connection 接続の状態。
   * @param {{limited: boolean, notice: boolean}} sender 送信の状態。
   * @param {boolean} [hasMessages] 一覧にコメントがあるか。
   * @return {Object} pill、band、buttons（ready / off / limited）、line、noticeShown（送信の案内を出しているか）、empty（一覧が空の間の文）、link（YouTube へのリンク）、
   *   picker（絵文字のパネル。dismiss は閉じる状態、status はパネル内に出す文、fromBand は帯の文を出すか）。
   */
  window.viewerState = (connection, { limited, notice }, hasMessages = false) => {
    const { phase, enabled } = connection;
    const ended = streamEnded(connection);
    let buttons = 'off';
    let line = [];
    let noticeShown = false;
    // 下の1行は、接続中だけ。上ほど優先する
    if (phase === 'connected' && !ended) {
      if (!enabled) line = ['いまはリアクションを', '受け付けていません。'];
      else if (limited) line = ['いまは送れません。', '数秒待つと、また送れます。'];
      else if (notice) {
        line = ['送信しました。', '映像には少し遅れて表示されます。'];
        noticeShown = true;
      }
      if (enabled) buttons = limited ? 'limited' : 'ready';
    }
    const shown = band(connection, hasMessages);
    const link = linkFor(connection, ended, shown.text.length > 0);
    const picker = { dismiss: ended || GONE.includes(phase), status: buttons === 'ready' ? [] : line, fromBand: phase === 'reconnecting' };
    return { pill: pillFor(connection, ended), band: shown, buttons, line, noticeShown, empty: emptyChat(connection, hasMessages), link, picker };
  };
})();
