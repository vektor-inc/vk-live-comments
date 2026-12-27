const { WebSocket } = require('ws');

/**
 * 接続中の相手にだけ JSON を送る。
 *
 * @param {WebSocket} socket 送り先。
 * @param {Object} message 送る内容。
 */
function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

module.exports = { send };
