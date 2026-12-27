// 視聴者ページに映す映像の欄の状態。画面への反映は renderer.js が行う
window.viewerVideoForm = {
  messages: {
    offline: '接続すると、この映像を視聴者ページに反映します。',
    roomless: '公開 URL を作ると、この映像を視聴者ページに反映します。',
    sending: '視聴者ページに反映しています…',
    failed: '反映できたか確認できませんでした。「映像を反映」をもう一度押してください。',
    unspecified: '映像が未指定です。視聴者ページには映像が出ません。',
    pending: 'まだ反映していません。「映像を反映」を押してください。',
    applied: '視聴者ページに反映しました。',
    cleared: '視聴者ページの映像を消しました。',
    format: 'YouTube の配信 URL として読み取れません。https://www.youtube.com/watch?v=… か https://youtu.be/… の形の URL、または11文字の動画 ID を入力してください。YouTube Studio の URL は使えません。',
    unsupported: '中継サーバーが映像の指定に対応していません。中継サーバーを更新してください。',
  },

  create() {
    const { messages } = window.viewerVideoForm;
    let edited = false;
    // ルームの外で入力を変えた場合は、戻ったときに送る
    let changedOutside = false;
    let applied = null;
    let invalid = false;
    // 中継サーバーの返事を待っている指定の数
    let waiting = 0;
    let failed = false;
    let inRoomBefore = false;
    let roomUrl = '';

    return {
      // 欄を編集した時
      edited(inRoom) {
        edited = true;
        invalid = false;
        failed = false;
        if (!inRoom) changedOutside = true;
      },
      // YouTube の配信 URL を写した時。部屋の外で写した値も、戻ったときに送る
      prefilled(inRoom) {
        if (!inRoom) changedOutside = true;
      },
      // YouTube の配信 URL を写せるのは、欄が空で未編集の場合だけ
      canPrefill(value) {
        return !edited && !value;
      },
      /**
       * 接続の状態を受け取り、ルームに入った時点で欄の値を送るかを返す。
       * 新しいルームには欄の値を送る。同じルームへ戻った場合は中継サーバーの値を正とし、外で変えた場合だけ送る。
       *
       * @param {{inRoom: boolean, videoId: string|null, viewerUrl: string}} relay 接続の状態。
       * @param {string} value 欄の値。
       * @return {boolean} 送る場合は true。
       */
      entered({ inRoom, videoId, viewerUrl }, value) {
        const entering = inRoom && !inRoomBefore;
        inRoomBefore = inRoom;
        if (!entering) return false;
        const newRoom = viewerUrl !== roomUrl;
        roomUrl = viewerUrl;
        if (newRoom) applied = null;
        failed = false;
        const send = videoId !== null && (newRoom ? value.trim() !== '' : changedOutside);
        changedOutside = false;
        return send;
      },
      // 映像の指定を送る時
      sending() {
        waiting++;
        invalid = false;
        failed = false;
      },
      // 中継サーバーが反映を返した時
      applied(value, videoId) {
        waiting = Math.max(0, waiting - 1);
        applied = { value: value.trim(), videoId };
        changedOutside = false;
        invalid = false;
        failed = false;
      },
      invalid() {
        waiting = Math.max(0, waiting - 1);
        invalid = true;
      },
      // 反映を確認できなかった時。同じ部屋へ戻ったら、もう一度送る
      failed() {
        waiting = Math.max(0, waiting - 1);
        failed = true;
        changedOutside = true;
      },
      /**
       * 欄の下に出す文。上ほど優先する。
       * 部屋の外、サーバー未対応、入力の形式、返事待ち、反映の失敗、入力と反映済みの値の順。
       */
      status({ inRoom, videoId, canCreateRoom }, value) {
        if (!inRoom) return { message: canCreateRoom ? messages.roomless : messages.offline, error: false };
        if (videoId === null) return { message: messages.unsupported, error: true };
        if (invalid) return { message: messages.format, error: true };
        if (waiting > 0) return { message: messages.sending, error: false };
        if (failed) return { message: messages.failed, error: true };
        const input = value.trim();
        if (applied && applied.videoId === videoId && applied.value === input) {
          return { message: videoId ? messages.applied : messages.cleared, error: false };
        }
        return { message: !input && !videoId ? messages.unspecified : messages.pending, error: false };
      },
    };
  },
};
