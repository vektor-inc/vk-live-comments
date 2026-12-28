const { WebSocket } = require('ws');

// 1通は数百バイトなので、これを超えて溜まる相手は受信できていない
const MAX_BUFFERED_BYTES = 64 * 1024;
// サーバーが送るフレームに付くヘッダーの最大バイト数
const FRAME_HEADER_BYTES = 10;

// 今回の分を足して送信待ちが上限を超える場合は、送らずに切断する
function transmit(socket, bytes, write) {
  if (socket.readyState !== WebSocket.OPEN) {
    return false;
  }
  if (socket.bufferedAmount + bytes + FRAME_HEADER_BYTES > MAX_BUFFERED_BYTES) {
    socket.terminate();
    return false;
  }
  write();
  return true;
}

/**
 * 接続中の相手にだけ JSON を送る。受信が滞っている相手は切断する。
 *
 * @param {WebSocket} socket 送り先。
 * @param {Object} message 送る内容。
 * @return {boolean} 送信を始めたら true。
 */
function send(socket, message) {
  return sendData(socket, JSON.stringify(message));
}

/**
 * 組み立て済みの JSON を、send() と同じ上限で送る。
 *
 * @param {WebSocket} socket 送り先。
 * @param {string} data 送る内容。
 * @return {boolean} 送信を始めたら true。
 */
function sendData(socket, data) {
  return transmit(socket, Buffer.byteLength(data), () => socket.send(data));
}

/**
 * ping への応答を、send() と同じ上限で送る。
 *
 * @param {WebSocket} socket 送り先。
 * @param {Buffer} data ping に付いていた内容。
 * @return {boolean} 送信を始めたら true。
 */
function sendPong(socket, data) {
  return transmit(socket, data.length, () => socket.pong(data));
}

/**
 * 生存確認の ping を、send() と同じ上限で送る。
 *
 * @param {WebSocket} socket 送り先。
 * @return {boolean} 送信を始めたら true。
 */
function sendPing(socket) {
  return transmit(socket, 0, () => socket.ping());
}

module.exports = { FRAME_HEADER_BYTES, MAX_BUFFERED_BYTES, send, sendData, sendPing, sendPong };
