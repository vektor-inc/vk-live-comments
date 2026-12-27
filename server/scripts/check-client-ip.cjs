/**
 * 配置後の確認。視聴者が自分で書いた Fly-Client-IP で連打制限をすり抜けられないかを調べる。
 * 使い方: BROADCASTER_KEY=... node scripts/check-client-ip.cjs https://live.vektor-inc.co.jp [許可しているオリジン]
 */
const { once } = require('node:events');
const { WebSocket } = require('ws');

const WAIT_MS = 1500;

async function open(url, options) {
  const socket = new WebSocket(url, options);
  socket.messages = [];
  socket.on('message', (data) => socket.messages.push(JSON.parse(data.toString())));
  await once(socket, 'open');
  return socket;
}

const wait = () => new Promise((resolve) => setTimeout(resolve, WAIT_MS));

async function main() {
  const [target, origin = target] = process.argv.slice(2);
  const key = process.env.BROADCASTER_KEY;
  if (!target || !key) {
    throw new Error('接続先の URL の指定と、環境変数 BROADCASTER_KEY が必要です。');
  }
  const base = target.replace(/^http/, 'ws').replace(/\/$/, '');

  // 確認用のルームを作る
  const broadcaster = await open(`${base}/ws/broadcaster`);
  broadcaster.send(JSON.stringify({ type: 'auth', key }));
  broadcaster.send(JSON.stringify({ type: 'createRoom' }));
  await wait();
  const room = broadcaster.messages.find((message) => message.type === 'room');
  if (!room) {
    throw new Error('ルームを作れませんでした。接続キーを確認してください。');
  }

  // 違う接続元を名乗る2つの接続から、上限の10回ずつ送る
  for (const address of ['192.0.2.1', '192.0.2.2']) {
    const viewer = await open(`${base}/ws/rooms/${room.roomId}`, { origin, headers: { 'Fly-Client-IP': address } });
    viewer.send(JSON.stringify({ type: 'reaction', counts: { heart: 10 } }));
  }
  await wait();

  // 届いた回数で判定する
  const total = broadcaster.messages
    .filter((message) => message.type === 'reactions')
    .reduce((sum, message) => sum + (message.counts.heart || 0), 0);
  broadcaster.send(JSON.stringify({ type: 'endRoom' }));
  await wait();
  broadcaster.close();

  if (total !== 10) {
    throw new Error(total > 10
      ? `NG: ${total} 回届きました。書き換えた Fly-Client-IP が使われています。TRUST_FLY_CLIENT_IP を false にしてください。`
      : `判定できません: ${total} 回しか届きませんでした。5秒以上あけて実行し直してください。`);
  }
  console.log('OK: 10 回だけ届きました。自分で書いた Fly-Client-IP は使われていません。');
}

main().then(() => process.exit(0), (error) => {
  console.error(error.message);
  process.exit(1);
});
