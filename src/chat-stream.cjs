const positions = ['top-left', 'bottom-left', 'top-right', 'bottom-right'];
const defaultStream = { enabled: false, count: 5, position: 'top-left', fontSize: 24 };

function validStream(value) {
  return value && typeof value.enabled === 'boolean'
    && Number.isInteger(value.count) && value.count >= 1 && value.count <= 10
    && positions.includes(value.position)
    && Number.isInteger(value.fontSize) && value.fontSize >= 12 && value.fontSize <= 48;
}

function selectStreamComments(comments, settings, delayMs, now = Date.now()) {
  if (!settings.enabled) return [];
  return comments.filter(comment => !comment.blocked && (comment.hasBeenDisplayed
    || Number.isFinite(comment.reviewStartedAt) && comment.reviewStartedAt + delayMs <= now))
    .sort((a, b) => a.receivedOrder - b.receivedOrder)
    .slice(-settings.count);
}

/**
 * 配信に出すストリームを、呼ぶたびに選ぶ。playback.held の間は、待ち始める前に出していたコメントと、
 * 表示中として選んだコメントだけから選ぶ。「配信に出さない」にしたコメントは、待ち終わるまで戻さない。
 *
 * @param {Object} playback CommentPlayback。
 * @return {Function} (comments, settings, now) を受け取り、出すコメントを返す。
 */
function createStream(playback) {
  let shown = new Set();
  // 待ち始める前から表示中のコメント。待つ間に別の選択を挟まない限り、足さない
  let selectedBefore = null;
  return (comments, settings, now = Date.now()) => {
    if (playback.held) {
      for (const comment of comments) if (comment.blocked) shown.delete(comment.key);
      // 待つ間の表示中の変化は手動の選択だけのため、選んだコメントは出す
      const key = playback.selected?.key ?? null;
      if (key !== selectedBefore) {
        selectedBefore = null;
        if (key !== null) shown.add(key);
      }
    }
    const candidates = playback.held ? comments.filter(comment => shown.has(comment.key)) : comments;
    const selected = selectStreamComments(candidates, settings, playback.delayMs, now);
    if (!playback.held) {
      shown = new Set(selected.map(comment => comment.key));
      selectedBefore = playback.selected?.key ?? null;
    }
    return selected;
  };
}

module.exports = { defaultStream, validStream, selectStreamComments, createStream };
