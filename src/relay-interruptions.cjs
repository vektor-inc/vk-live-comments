const ONLINE_CHECK_MS = 3000;

/**
 * スリープとオフラインを、それぞれ接続へ伝える。
 *
 * @param {Object} options
 * @param {Object} options.powerMonitor suspend と resume を通知する。
 * @param {Object} options.net isOnline() を持つ。
 * @param {Object} options.client suspend(理由) と resume(理由) を持つ。
 * @param {Object} [options.timers] setInterval と clearInterval。
 * @return {{check: Function, stop: Function}} 回線の状態を今すぐ確かめて伝え、つながっていれば true を返す関数（監視をやめた後は
 *   false）と、監視をやめる関数。回線の状態を読むのはここだけで、どこで確かめた変化も接続へ伝わる。
 */
function watchRelayInterruptions({ powerMonitor, net, client, timers = { setInterval, clearInterval } }) {
  let online = true;
  let stopped = false;
  const checkOnline = () => {
    if (stopped) return false;
    const observed = net.isOnline();
    if (observed !== online) {
      // 通知の中から呼び直されても二重に伝えないように、先に覚える
      online = observed;
      if (observed) client.resume('offline');
      else client.suspend('offline');
    }
    return observed;
  };
  powerMonitor.on('suspend', () => client.suspend('sleeping'));
  powerMonitor.on('resume', () => {
    // 復帰した時点の回線の状態を先に伝え、オフラインのままなら接続し直さない
    checkOnline();
    client.resume('sleeping');
  });
  checkOnline();
  const timer = timers.setInterval(checkOnline, ONLINE_CHECK_MS);
  return { check: checkOnline, stop: () => { stopped = true; timers.clearInterval(timer); } };
}

module.exports = { watchRelayInterruptions };
