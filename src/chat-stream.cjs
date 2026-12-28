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
 * 配信に出すストリームを、呼ぶたびに選ぶ。playback.held の間は、直前に出したコメントと、
 * 待つ間に手動で選んで表示中のコメントだけから選ぶ。一度外れたものは、待ち終わるまで自動では戻らない。
 *
 * @param {Object} playback CommentPlayback。
 * @return {Function} (comments, settings, now) を受け取り、出すコメントを返す。
 */
function createStream(playback) {
  // 直前に出したコメント
  let shown = new Set();
  // 待ち始める前から表示中のコメント。待つ間に別の選択を挟むまでは、手動の選択と扱わない
  let selectedBefore = null;
  return (comments, settings, now = Date.now()) => {
    const key = playback.selected?.key ?? null;
    if (!playback.held) selectedBefore = key;
    else if (key !== selectedBefore) selectedBefore = null;
    const candidates = playback.held
      ? comments.filter(comment => shown.has(comment.key) || (selectedBefore === null && comment.key === key))
      : comments;
    const selected = selectStreamComments(candidates, settings, playback.delayMs, now);
    shown = new Set(selected.map(comment => comment.key));
    return selected;
  };
}

module.exports = { defaultStream, validStream, selectStreamComments, createStream };
