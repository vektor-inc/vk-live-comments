const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createRelayServer } = require('../src/server.cjs');

const ORIGIN = 'https://live.vektor-inc.co.jp';
// ほかの文字列と偶然一致しない、テスト専用のキー
const KEY = 'test-broadcaster-key-7f3a9c';

/**
 * advance() で進める時計。期限の来たタイマーを期限順に実行する。
 */
function createFakeClock() {
  let time = Date.parse('2026-01-01T00:00:00Z');
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout(callback, ms) {
      sequence += 1;
      timers.set(sequence, { at: time + ms, callback });
      return sequence;
    },
    clearTimeout: (id) => timers.delete(id),
    pending: () => timers.size,
    advance(ms) {
      const end = time + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) {
          break;
        }
        timers.delete(next[0]);
        time = next[1].at;
        next[1].callback();
      }
      time = end;
    },
  };
}

/** 受信を順に取り出せるクライアント。 */
function createClient(url, options) {
  const socket = new WebSocket(url, options);
  const inbox = [];
  const waiting = [];
  socket.on('message', (data) => {
    const message = JSON.parse(data.toString());
    const resolve = waiting.shift();
    if (resolve) {
      resolve(message);
    } else {
      inbox.push(message);
    }
  });
  // 切断の理由は closed で確かめる
  socket.on('error', () => {});
  const closed = new Promise((resolve) => {
    socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });

  const client = {
    socket,
    inbox,
    closed,
    send: (message) => socket.send(JSON.stringify(message)),
    next: () => (inbox.length ? Promise.resolve(inbox.shift()) : new Promise((resolve) => waiting.push(resolve))),
    // サーバーがここまでの送信を処理し、先に送られた分が届くまで待つ
    async sync() {
      if (socket.readyState !== WebSocket.OPEN) {
        await closed;
        return;
      }
      const pong = once(socket, 'pong');
      socket.ping();
      await Promise.race([pong, closed]);
    },
    react(counts) {
      client.send({ type: 'reaction', counts });
      return client.sync();
    },
  };
  return client;
}

/** 条件が満たされるまで実時間で短く待つ。 */
async function until(condition) {
  for (let i = 0; i < 2000; i += 1) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  throw new Error('条件が満たされませんでした');
}

/**
 * サーバーを起動して、テストの終了時に閉じる。
 *
 * @param {Object} t        node:test のテストコンテキスト。
 * @param {Object} [config] 上書きする設定。
 */
async function startServer(t, config = {}) {
  const clock = createFakeClock();
  const logs = [];
  const logger = { info: (line) => logs.push(line), error: (line) => logs.push(line) };
  const server = createRelayServer({
    broadcasterKey: KEY, port: 0, host: '127.0.0.1', allowedOrigin: ORIGIN, trustFlyClientIp: false, ...config,
  }, { clock, logger });
  const { port } = await server.listen();
  const clients = [];
  t.after(async () => {
    clients.forEach((client) => client.socket.terminate());
    await server.close();
  });

  const base = `127.0.0.1:${port}`;
  async function connect(path, options) {
    const client = createClient(`ws://${base}${path}`, options);
    clients.push(client);
    await once(client.socket, 'open');
    return client;
  }

  async function broadcaster() {
    const client = await connect('/ws/broadcaster');
    client.send({ type: 'auth', key: KEY });
    await client.next();
    return client;
  }

  async function createRoom() {
    const client = await broadcaster();
    client.send({ type: 'createRoom' });
    const room = await client.next();
    return { client, room, roomId: room.roomId };
  }

  // 接続直後に届くオン／オフの状態まで受け取って返す
  async function viewer(roomId, headers = {}) {
    const client = await connect(`/ws/rooms/${roomId}`, { origin: ORIGIN, headers });
    client.state = await client.next();
    return client;
  }

  // 接続を閉じて、サーバー側の片付けが終わるまで待つ
  async function disconnect(client) {
    const expected = server.stats().connections - 1;
    client.socket.close();
    await until(() => server.stats().connections <= expected);
  }

  // 生存確認の間隔ずつ時計を進め、接続を保ったまま時間を経過させる
  async function elapse(ms) {
    for (let rest = ms; rest > 0; rest -= 30000) {
      clock.advance(Math.min(rest, 30000));
      // 2往復で、生存確認への応答もサーバーに届く
      const open = clients.filter((client) => client.socket.readyState === WebSocket.OPEN);
      await Promise.all(open.map(async (client) => {
        await client.sync();
        await client.sync();
      }));
    }
  }

  return { server, clock, logs, base, connect, broadcaster, createRoom, viewer, disconnect, elapse };
}

/** 250ms 進めて、配信者に届いた分を返す（無ければ null）。 */
async function flushed(context, broadcaster) {
  context.clock.advance(250);
  await broadcaster.sync();
  return broadcaster.inbox.shift() || null;
}

module.exports = { KEY, ORIGIN, createClient, createFakeClock, flushed, startServer, until };
