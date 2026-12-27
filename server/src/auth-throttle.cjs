/**
 * 配信者の認証失敗を接続元ごとに数え、ログはまとめて出す。
 *
 * @param {Object} options
 * @param {Object} options.clock  now / setTimeout / clearTimeout を持つ時計。
 * @param {Object} options.logger 記録先。
 * @param {Object} options.limits authFailures / authFailureWindowMs / maxAuthFailureSources。
 * @return {Object} isBlocked / fail / size / stop。
 */
function createAuthThrottle({ clock, logger, limits }) {
  const sources = new Map();
  let sweepTimer = null;
  let logTimer = null;
  let unlogged = 0;

  // 期間内の失敗時刻だけを返す
  function recent(source) {
    const oldest = clock.now() - limits.authFailureWindowMs;
    return (sources.get(source) || []).filter((at) => at > oldest);
  }

  // 期限の切れた接続元を消す
  function scheduleSweep() {
    if (sweepTimer !== null || sources.size === 0) {
      return;
    }
    sweepTimer = clock.setTimeout(() => {
      sweepTimer = null;
      for (const source of sources.keys()) {
        if (!recent(source).length) {
          sources.delete(source);
        }
      }
      scheduleSweep();
    }, limits.authFailureWindowMs);
  }

  // 1件目はすぐに記録し、続く分は期間ごとの件数にまとめる
  function scheduleLog() {
    logTimer = clock.setTimeout(() => {
      logTimer = null;
      if (unlogged) {
        logger.info(`配信者の認証に失敗しました: ほかに ${unlogged} 件`);
        unlogged = 0;
        scheduleLog();
      }
    }, limits.authFailureWindowMs);
  }

  return {
    isBlocked: (source) => recent(source).length >= limits.authFailures,

    /**
     * 失敗を1件数える。
     *
     * @param {string|null} source 接続元。区別できない場合は null（ログだけ数える）。
     */
    fail(source) {
      if (logTimer === null) {
        logger.info('配信者の認証に失敗しました');
        scheduleLog();
      } else {
        unlogged += 1;
      }
      if (source === null) {
        return;
      }
      // 覚える数を超える場合は、最も古くに加えた接続元を忘れる
      if (!sources.has(source) && sources.size >= limits.maxAuthFailureSources) {
        sources.delete(sources.keys().next().value);
      }
      sources.set(source, [...recent(source), clock.now()].slice(-limits.authFailures));
      scheduleSweep();
    },

    size: () => sources.size,

    stop() {
      clock.clearTimeout(sweepTimer);
      clock.clearTimeout(logTimer);
      sweepTimer = null;
      logTimer = null;
      sources.clear();
    },
  };
}

module.exports = { createAuthThrottle };
