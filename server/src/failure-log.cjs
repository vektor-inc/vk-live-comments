/**
 * 配信者の認証失敗を、件数にまとめて記録する。
 *
 * @param {Object} options
 * @param {Object} options.clock    setTimeout / clearTimeout を持つ時計。
 * @param {Object} options.logger   記録先。
 * @param {number} options.windowMs まとめる期間。
 * @return {Object} record / stop。
 */
function createFailureLog({ clock, logger, windowMs }) {
  let timer = null;
  let unlogged = 0;

  // 期間が終わったら、その間の件数を記録する
  function schedule() {
    timer = clock.setTimeout(() => {
      timer = null;
      if (unlogged) {
        logger.info(`配信者の認証に失敗しました: ほかに ${unlogged} 件`);
        unlogged = 0;
        schedule();
      }
    }, windowMs);
  }

  return {
    // 1件目はすぐに記録し、続く分は数える
    record() {
      if (timer === null) {
        logger.info('配信者の認証に失敗しました');
        schedule();
      } else {
        unlogged += 1;
      }
    },

    stop() {
      clock.clearTimeout(timer);
      timer = null;
      unlogged = 0;
    },
  };
}

module.exports = { createFailureLog };
