// 視聴者ページに映す映像の欄の状態。画面への反映は renderer.js が行う
window.viewerVideoForm = {
  messages: {
    offline: '接続すると、この映像を視聴者ページに反映します。',
    returning: '接続したあと「映像を反映」を押すと、視聴者ページに反映します。',
    roomless: '公開 URL を作ると、この映像を視聴者ページに反映します。',
    sending: '視聴者ページに反映しています…',
    failed: '反映できたか確認できませんでした。「映像を反映」をもう一度押してください。',
    unspecified: '映像が未指定です。視聴者ページには映像が出ません。',
    pending: 'まだ反映していません。「映像を反映」を押してください。',
    applied: '視聴者ページに反映しました。',
    cleared: '視聴者ページの映像を消しました。',
    removed: '前の映像のコメントは、一覧と配信画面から外しました。',
    replaced: '受け取り済みのコメントは、中継サーバーから届く直近のコメントに入れ替えます。固定表示は戻りません。',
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
    let failed = false;
    let inRoomBefore = false;
    let roomUrl = '';
    // 部屋の映像。部屋を出た後も、最後に受け取った値を残す
    let roomVideoId = null;
    // 欄の値を変えた回数。指定を送った後の変更を見分ける
    let revision = 0;
    // 最後に送った指定、返事を待っている指定、反映を確かめられず送り直す指定
    let latest = null;
    let waiting = null;
    let resend = null;

    const sameDraft = request => request.revision === revision && request.roomUrl === roomUrl;
    // 戻ったときに欄の値を送るか。部屋に入る処理と、部屋の外の案内で使う
    const sends = (newRoom, value) => (newRoom
      ? value.trim() !== ''
      : changedOutside || (resend !== null && resend.value === value.trim()));
    // 欄の値が反映済みか、欄が空で映像も未指定か。部屋の中の文と、部屋の外の案内で使う
    const reflected = (input, videoId) => applied !== null && applied.videoId === videoId && applied.value === input;
    const unspecified = (input, videoId) => !input && !videoId;
    const changed = inRoom => {
      revision++;
      invalid = false;
      failed = false;
      if (!inRoom) changedOutside = true;
    };

    return {
      // 欄を編集した時
      edited(inRoom) {
        edited = true;
        changed(inRoom);
      },
      // YouTube の配信 URL を写した時。部屋の外で写した値も、戻ったときに送る
      prefilled(inRoom) {
        changed(inRoom);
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
        if (inRoom) roomVideoId = videoId;
        if (!entering) return false;
        const newRoom = viewerUrl !== roomUrl;
        roomUrl = viewerUrl;
        if (newRoom) {
          applied = null;
          resend = null;
        }
        const send = videoId !== null && sends(newRoom, value);
        changedOutside = false;
        resend = null;
        failed = false;
        return send;
      },
      // 映像の指定を送る時。返した値を、結果の通知に渡す
      sending(value) {
        latest = { roomUrl, value: value.trim(), revision };
        waiting = latest;
        invalid = false;
        failed = false;
        return latest;
      },
      // 中継サーバーが反映を返した時
      applied(request, videoId, { removed = false, replaced = false } = {}) {
        if (waiting === request) waiting = null;
        if (request.roomUrl !== roomUrl) return;
        applied = { value: request.value, videoId, removed, replaced };
        if (request !== latest || !sameDraft(request)) return;
        changedOutside = false;
        resend = null;
        failed = false;
      },
      invalid(request) {
        if (waiting === request) waiting = null;
        if (request === latest && sameDraft(request)) invalid = true;
      },
      // 反映を確認できなかった時。欄がその指定のままなら、同じ部屋へ戻ったときに送り直す
      failed(request) {
        if (waiting === request) waiting = null;
        if (request !== latest || !sameDraft(request)) return;
        failed = true;
        resend = request;
      },
      /**
       * 欄の下に出す文。上ほど優先する。
       * 部屋の外、サーバー未対応、入力の形式、返事待ち、反映の失敗、入力と反映済みの値の順。
       */
      status({ phase, inRoom, videoId, canCreateRoom, returnsToRoom }, value, urlReturnsToRoom) {
        const input = value.trim();
        if (!inRoom) {
          if (canCreateRoom) return { message: messages.roomless, error: false };
          // 切断中は次に接続先の欄の URL へ、接続中と自動の再接続中は今の接続先へつなぐ
          const returns = phase === 'idle' || phase === 'error' ? urlReturnsToRoom : returnsToRoom;
          // 押す必要があるのは、戻っても自動では送らず、欄の値が部屋の映像に反映されていないときだけ
          const manual = returns &&roomUrl !== '' && !sends(false, value)
            && !reflected(input, roomVideoId) && !unspecified(input, roomVideoId);
          return { message: manual ? messages.returning : messages.offline, error: false };
        }
        if (videoId === null) return { message: messages.unsupported, error: true };
        if (invalid) return { message: messages.format, error: true };
        if (waiting && sameDraft(waiting)) return { message: messages.sending, error: false };
        if (failed) return { message: messages.failed, error: true };
        if (reflected(input, videoId)) {
          const result = videoId ? messages.applied : messages.cleared;
          const notes = `${applied.removed ? messages.removed : ''}${applied.replaced ? messages.replaced : ''}`;
          return { message: `${result}${notes}`, error: false };
        }
        return { message: unspecified(input, videoId) ? messages.unspecified : messages.pending, error: false };
      },
    };
  },
};
