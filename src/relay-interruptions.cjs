const ONLINE_CHECK_MS = 3000;

/**
 * スリープとオフラインを、それぞれ接続へ伝える。
 *
 * @param {Object} options
 * @param {Object} options.powerMonitor suspend と resume を通知する。
 * @param {Object} options.net isOnline() を持つ。
 * @param {Object} options.client suspend(理由) と resume(理由) を持つ。
 * @param {Object} [options.timers] setInterval と clearInterval。
 * @return {{check: Function, stop: Function}} 回線の状態を今すぐ伝える関数と、監視をやめる関数。
 */
function watchRelayInterruptions({ powerMonitor, net, client, timers = { setInterval, clearInterval } }) {
  let online = true;
  const checkOnline = () => {
    if (net.isOnline() === online) return;
    online = !online;
    if (online) client.resume('offline');
    else client.suspend('offline');
  };
  powerMonitor.on('suspend', () => client.suspend('sleeping'));
  powerMonitor.on('resume', () => {
    // 復帰した時点の回線の状態を先に伝え、オフラインのままなら接続し直さない
    checkOnline();
    client.resume('sleeping');
  });
  checkOnline();
  const timer = timers.setInterval(checkOnline, ONLINE_CHECK_MS);
  return { check: checkOnline, stop: () => timers.clearInterval(timer) };
}

module.exports = { watchRelayInterruptions };
