const { WebSocket } = require('ws');

/**
 * 切断の完了を待つ接続の数に上限を設ける。
 *
 * ws 自身が始める切断も close() を通るため、WebSocketServer の WebSocket オプションに返り値のクラスを渡す。
 *
 * @param {number} max 同時に待てる数。
 * @return {Object} WebSocket（接続のクラス）/ isFull / size。
 */
function createClosingLimit(max) {
  const closing = new Set();

  class LimitedWebSocket extends WebSocket {
    // 枠に空きがあれば切断の手順を始め、無ければすぐに打ち切る
    close(code, reason) {
      if (this.readyState === WebSocket.OPEN) {
        if (closing.size >= max) {
          this.terminate();
          return;
        }
        closing.add(this);
        this.once('close', () => closing.delete(this));
      }
      super.close(code, reason);
    }
  }

  return {
    WebSocket: LimitedWebSocket,
    isFull: () => closing.size >= max,
    size: () => closing.size,
  };
}

module.exports = { createClosingLimit };
