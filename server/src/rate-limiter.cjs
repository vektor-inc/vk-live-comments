const LIMIT = 10;
const WINDOW_MS = 5000;

/**
 * 接続ごと・接続元ごとのリアクション回数を、直近5秒間で制限する。
 *
 * @param {Object} clock now / setTimeout / clearTimeout を持つ時計。
 * @return {Object} take / size / stop。
 */
function createRateLimiter(clock) {
  const sources = new Map();
  let sweepTimer = null;

  // 直近の期間内の記録だけを返す
  function recent(hits) {
    const oldest = clock.now() - WINDOW_MS;
    // 回数が 0 の記録は、取り消された分
    return hits.filter((hit) => hit.at > oldest && hit.count > 0);
  }

  function total(hits) {
    return hits.reduce((sum, hit) => sum + hit.count, 0);
  }

  // 使われなくなった接続元を消す。記録が無くなればタイマーも止まる
  function scheduleSweep() {
    if (sweepTimer !== null || sources.size === 0) {
      return;
    }
    sweepTimer = clock.setTimeout(() => {
      sweepTimer = null;
      for (const [source, hits] of sources) {
        const rest = recent(hits);
        if (rest.length) {
          sources.set(source, rest);
        } else {
          sources.delete(source);
        }
      }
      scheduleSweep();
    }, WINDOW_MS);
  }

  return {
    /**
     * 受け付ける回数を決めて記録する。
     * 返した記録の count を 0 にすると、接続と接続元の両方の数から外れる。
     *
     * @param {{hits: Array}} connection 接続ごとの記録先。
     * @param {string} source 接続元。
     * @param {number} requested 送られてきた回数。
     * @return {{at: number, count: number}|null} 記録。受け付けない場合は null。
     */
    take(connection, source, requested) {
      connection.hits = recent(connection.hits);
      const sourceHits = recent(sources.get(source) || []);
      const accepted = Math.max(0, Math.min(requested, LIMIT - total(connection.hits), LIMIT - total(sourceHits)));
      if (accepted === 0) {
        return null;
      }
      const hit = { at: clock.now(), count: accepted };
      connection.hits.push(hit);
      sourceHits.push(hit);
      sources.set(source, sourceHits);
      scheduleSweep();
      return hit;
    },

    size: () => sources.size,

    stop() {
      clock.clearTimeout(sweepTimer);
      sweepTimer = null;
      sources.clear();
    },
  };
}

module.exports = { createRateLimiter };
