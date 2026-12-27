const net = require('node:net');

/**
 * 連打制限と接続数の上限に使う接続元の名前を決める。
 *
 * @param {import('node:http').IncomingMessage} request 接続要求。
 * @param {boolean} trustFlyClientIp Fly-Client-IP ヘッダーを信用するか。
 * @return {{address: string, fromHeader: boolean}} address は IPv4 ならアドレス、IPv6 なら上位64ビット。
 *                                               fromHeader は Fly-Client-IP を使ったかどうか。
 */
function resolveClientAddress(request, trustFlyClientIp) {
  // 同じヘッダーが複数あると "a, b" になって IP と判定されず、接続してきた相手のアドレスを使う
  const header = trustFlyClientIp ? request.headers['fly-client-ip'] : undefined;
  const fromHeader = Boolean(header && net.isIP(header));
  const address = fromHeader ? header : request.socket.remoteAddress || 'unknown';
  return { address: normalizeAddress(address), fromHeader };
}

/**
 * IPv6 は1人が下位64ビットを自由に変えられるため、上位64ビットにまとめる。
 *
 * @param {string} address IP アドレス。
 * @return {string} 接続元の名前。
 */
function normalizeAddress(address) {
  if (!net.isIPv6(address)) {
    return address;
  }
  const bare = address.split('%')[0].toLowerCase();
  const mapped = bare.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) {
    return mapped[1];
  }
  // :: を展開して先頭4組を取り出す
  const [head, tail] = bare.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? [] : Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0');
  const groups = [...headGroups, ...zeros, ...tailGroups].slice(0, 4);
  return `${groups.map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

module.exports = { normalizeAddress, resolveClientAddress };
