const { WebSocket } = require('ws');

// 1通は数百バイトなので、これを超えて溜まる相手は受信できていない
const MAX_BUFFERED_BYTES = 64 * 1024;

/**
 * 接続中の相手にだけ JSON を送る。受信が滞っている相手は切断する。
 *
 * @param {WebSocket} socket 送り先。
 * @param {Object} message 送る内容。
 * @return {boolean} 送信を始めたら true。
 */
function send(socket, message) {
  if (socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    socket.terminate();
    return false;
  }
  socket.send(JSON.stringify(message));
  return true;
}

module.exports = { MAX_BUFFERED_BYTES, send };
