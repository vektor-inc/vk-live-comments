const assert = require('node:assert/strict');
const { once } = require('node:events');
const net = require('node:net');
const { WebSocket } = require('ws');
const { createRelayServer } = require('../src/server.cjs');

const ORIGIN = 'https://live.vektor-inc.co.jp';
// ほかの文字列と偶然一致しない、テスト専用のキー
const KEY = 'test-broadcaster-key-7f3a9c-0123456789';

// 配信者の接続要求に付けるヘッダー
const bearer = (key = KEY) => ({ Authorization: `Bearer ${key}` });

/**
 * advance() で進める時計。期限の来たタイマーを期限順に実行する。
 */
function createFakeClock() {
  let time = Date.parse('2026-01-01T00:00:00Z');
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => time,
    wallNow: () => time,
    // タイマーを実行せずに時刻だけを進める（混雑でタイマーが遅れた状況）
    stall(ms) {
      time += ms;
    },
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
        time = Math.max(time, next[1].at);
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

/**
 * 切断の手順に応えない相手。接続要求を送り、サーバーからの応答は received に溜める。
 *
 * @param {Object} t          node:test のテストコンテキスト。
 * @param {string} base       ホストとポート。
 * @param {string} path       接続先のパス。
 * @param {string[]} [headers] 追加するヘッダー行。
 * @param {string} [version]  Sec-WebSocket-Version。
 */
async function rawClient(t, base, path, headers = [], version = '13') {
  const [host, port] = base.split(':');
  const socket = net.connect({ port: Number(port), host, allowHalfOpen: true });
  const raw = { socket, received: '', ended: false };
  socket.on('data', (data) => { raw.received += data.toString('latin1'); });
  socket.on('end', () => { raw.ended = true; });
  socket.on('error', () => { raw.ended = true; });
  t.after(() => socket.destroy());
  socket.write([
    `GET ${path} HTTP/1.1`, `Host: ${base}`, 'Connection: Upgrade', 'Upgrade: websocket',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', `Sec-WebSocket-Version: ${version}`, `Origin: ${ORIGIN}`,
    ...headers, '', '',
  ].join('\r\n'));
  await until(() => raw.received.includes('\r\n\r\n'));
  // クライアントからのフレームはマスクが必須（鍵を0にすると内容はそのまま）
  raw.frame = (opcode, payload) => {
    const body = Buffer.from(payload);
    socket.write(Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | body.length, 0, 0, 0, 0]), body]));
  };
  return raw;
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
 * @param {Object} [limits] 上書きする上限。
 */
async function startServer(t, config = {}, limits = {}, fetchImpl) {
  const clock = createFakeClock();
  const logs = [];
  const logger = { info: (line) => logs.push(line), error: (line) => logs.push(line) };
  const server = createRelayServer({
    broadcasterKey: KEY, port: 0, host: '127.0.0.1', allowedOrigin: ORIGIN, trustFlyClientIp: false, ...config,
  }, { clock, logger, limits, fetchImpl });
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

  async function broadcaster(headers = {}) {
    const client = await connect('/ws/broadcaster', { headers: { ...bearer(config.broadcasterKey), ...headers } });
    assert.equal((await client.next()).type, 'authenticated');
    return client;
  }

  async function createRoom() {
    const client = await broadcaster();
    client.send({ type: 'createRoom' });
    const room = await client.next();
    return { client, room, roomId: room.roomId };
  }

  // 接続直後に届く受け付け状態・映像・チャットの状態まで受け取って返す
  async function viewer(roomId, headers = {}) {
    const client = await connect(`/ws/rooms/${roomId}`, { origin: ORIGIN, headers });
    client.state = await client.next();
    client.video = await client.next();
    client.chatStatus = await client.next();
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

/** 接続を断られた HTTP の状態コードを返す。 */
async function rejectedStatus(url, options) {
  const socket = new WebSocket(url, options);
  const [, response] = await once(socket, 'unexpected-response');
  return response.statusCode;
}

module.exports = { KEY, ORIGIN, bearer, createClient, createFakeClock, flushed, rawClient, rejectedStatus, startServer, until };
