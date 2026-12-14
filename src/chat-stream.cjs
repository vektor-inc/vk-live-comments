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

module.exports = { defaultStream, validStream, selectStreamComments };
