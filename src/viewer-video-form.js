// 視聴者ページに映す映像の欄の状態。画面への反映は renderer.js が行う
window.viewerVideoForm = {
  messages: {
    offline: '接続すると、この映像を視聴者ページに反映します。',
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
    let error = '';
    let inRoomBefore = false;
    let roomUrl = '';

    return {
      // 欄を編集した時
      edited(inRoom) {
        edited = true;
        error = '';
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
        const send = videoId !== null && (newRoom ? value.trim() !== '' : changedOutside);
        changedOutside = false;
        return send;
      },
      applied(value, videoId) {
        applied = { value: value.trim(), videoId };
        error = '';
      },
      invalid() {
        error = messages.format;
      },
      status({ inRoom, videoId }, value) {
        if (error) return { message: error, error: true };
        if (!inRoom) return { message: messages.offline, error: false };
        if (videoId === null) return { message: messages.unsupported, error: true };
        const input = value.trim();
        if (applied && applied.videoId === videoId && applied.value === input) {
          return { message: videoId ? messages.applied : messages.cleared, error: false };
        }
        return { message: !input && !videoId ? messages.unspecified : messages.pending, error: false };
      },
    };
  },
};
