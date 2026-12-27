const crypto = require('node:crypto');
const http = require('node:http');
const { WebSocket, WebSocketServer } = require('ws');
const { createAuthThrottle } = require('./auth-throttle.cjs');
const { resolveClientAddress } = require('./client-address.cjs');
const { DEFAULT_LIMITS } = require('./limits.cjs');
const { MAX_PAYLOAD_BYTES, parseBroadcasterMessage, parseReactionMessage } = require('./protocol.cjs');
const { createRateLimiter } = require('./rate-limiter.cjs');
const { createRoomStore } = require('./room-store.cjs');
const { send } = require('./send.cjs');

const AUTH_TIMEOUT_MS = 5000;
const HEARTBEAT_INTERVAL_MS = 30 * 1000;
const SHUTDOWN_GRACE_MS = 1000;
const FLOOD_CLOSE_GRACE_MS = 1000;
const REQUEST_TIMEOUT_MS = 10 * 1000;

const BROADCASTER_PATH = '/ws/broadcaster';
const VIEWER_PATH = /^\/ws\/rooms\/([^/?#]+)$/;

const CLOSE = {
  goingAway: 1001,
  internalError: 1011,
  invalidMessage: 4400,
  unauthorized: 4401,
  roomNotFound: 4404,
  authTimeout: 4408,
  replaced: 4409,
  tooMany: 4429,
};

// now は期限の判定に使うため、時刻合わせの影響を受けない値にする
const systemClock = {
  now: () => performance.now(),
  wallNow: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};

/**
 * 中継サーバーを組み立てる。待ち受けは listen() で始める。
 *
 * @param {Object} config           loadConfig() の結果。
 * @param {Object} [options]
 * @param {Object} [options.clock]  テストで差し替える時計。
 * @param {Object} [options.logger] info / error を持つ記録先。
 * @param {Object} [options.limits] テストで差し替える上限（limits.cjs）。
 * @return {Object} listen / close / stats。
 */
function createRelayServer(config, { clock = systemClock, logger = console, limits: overrides } = {}) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const keyDigest = digest(config.broadcasterKey);
  const rooms = createRoomStore({ clock, logger });
  const limiter = createRateLimiter(clock);
  const throttle = createAuthThrottle({ clock, logger, limits });
  const webSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES, perMessageDeflate: false });
  let heartbeatTimer = null;

  // 長さに関係なく一定の手順で比べる
  function isBroadcasterKey(key) {
    return crypto.timingSafeEqual(digest(key), keyDigest);
  }

  // 1件の例外でサーバー全体を止めない。例外の文は受信内容を含みうるので種類だけ記録する
  function guard(socket, handler) {
    return (...args) => {
      try {
        handler(...args);
      } catch (error) {
        logger.error(`処理中にエラーが発生しました: ${error?.name || 'Error'}`);
        socket?.close(CLOSE.internalError);
      }
    };
  }

  // 接続に結び付いた状態を片付ける（何度呼んでもよい）
  function release(socket) {
    clock.clearTimeout(socket.authTimer);
    clock.clearTimeout(socket.floodTimer);
    if (!socket.room) {
      return;
    }
    if (socket.isBroadcaster) {
      rooms.detach(socket.room, socket);
    } else {
      socket.room.viewers.delete(socket);
      socket.room = null;
    }
  }

  // 切断の完了を待たずに、先に状態を片付けて閉じる
  function drop(socket, code) {
    release(socket);
    socket.close(code);
  }

  function sendRoom(socket, room) {
    send(socket, {
      type: 'room',
      roomId: room.id,
      viewerUrl: `${config.allowedOrigin}/r/${room.id}`,
      reactionsEnabled: room.reactionsEnabled,
      expiresAt: new Date(room.expiresAt).toISOString(),
    });
  }

  function sendError(socket, code) {
    send(socket, { type: 'error', code });
  }

  // 認証前の失敗を数えて切断する。接続元を区別できない設定では接続元を記録せず、締め出さない
  function failAuth(socket, code) {
    throttle.fail(config.trustFlyClientIp ? socket.source : null);
    drop(socket, code);
  }

  // 認証前の接続。正しい認証メッセージ以外は切断する
  function authenticate(socket, message) {
    if (clock.now() >= socket.authDeadline) {
      drop(socket, CLOSE.authTimeout);
    } else if (throttle.isBlocked(socket.source)) {
      drop(socket, CLOSE.tooMany);
    } else if (!message) {
      failAuth(socket, CLOSE.invalidMessage);
    } else if (message.type !== 'auth' || !isBroadcasterKey(message.key)) {
      failAuth(socket, CLOSE.unauthorized);
    } else {
      clock.clearTimeout(socket.authTimer);
      socket.authenticated = true;
      send(socket, { type: 'authenticated' });
    }
  }

  // 新しいルームを作るか、既存のルームへ戻る（1接続で扱うルームは1つ）
  function enterRoom(socket, message) {
    const joining = message.type === 'joinRoom';
    if (socket.room && !(joining && socket.room.id === message.roomId)) {
      sendError(socket, 'already_in_room');
      return;
    }
    const room = joining ? rooms.get(message.roomId) : rooms.create();
    if (!room) {
      sendError(socket, 'room_not_found');
      return;
    }
    // 同じルームの以前の接続は、後から来た接続に置き換える
    const previous = rooms.attach(room, socket);
    if (previous) {
      drop(previous, CLOSE.replaced);
    }
    sendRoom(socket, room);
  }

  function handleBroadcasterMessage(socket, data) {
    const message = parseBroadcasterMessage(data);
    if (!socket.authenticated) {
      authenticate(socket, message);
      return;
    }
    if (!message || message.type === 'auth') {
      drop(socket, CLOSE.invalidMessage);
      return;
    }
    // 期限を過ぎたルームは、操作を受ける前に破棄する
    if (socket.room) {
      rooms.get(socket.room.id);
    }
    if (message.type === 'createRoom' || message.type === 'joinRoom') {
      enterRoom(socket, message);
      return;
    }

    // ここから先はルームが必要な操作
    if (!socket.room) {
      sendError(socket, 'no_room');
    } else if (message.type === 'endRoom') {
      rooms.destroy(socket.room, 'ended');
    } else if (message.type === 'setReactionsEnabled') {
      rooms.setReactionsEnabled(socket.room, message.enabled);
    }
  }

  function handleViewerMessage(socket, data) {
    const counts = parseReactionMessage(data);
    if (!counts) {
      drop(socket, CLOSE.invalidMessage);
      return;
    }
    // 配信者が受け取れない間の分は、連打制限に数えずに捨てる
    const room = socket.room && rooms.get(socket.room.id);
    if (!room || !rooms.isAccepting(room)) {
      return;
    }
    const requested = Object.values(counts).reduce((sum, count) => sum + count, 0);
    const hit = limiter.take(socket, socket.source, requested);
    if (hit) {
      rooms.addReactions(room, counts, hit);
    }
  }

  // 認証済みの配信者以外は、受信した通数を数える
  function allowFrame(socket) {
    if (socket.authenticated) {
      return true;
    }
    const now = clock.now();
    const refill = ((now - socket.tokensAt) / 1000) * limits.messagesPerSecond;
    socket.tokens = Math.min(limits.messageBurst, socket.tokens + refill);
    socket.tokensAt = now;
    if (socket.tokens < 1) {
      return false;
    }
    socket.tokens -= 1;
    return true;
  }

  // 送りすぎる相手は読み取りを止め、応答を待たずに打ち切る
  function cutOff(socket) {
    drop(socket, CLOSE.tooMany);
    socket.pause();
    socket.floodTimer = clock.setTimeout(guard(socket, () => socket.terminate()), FLOOD_CLOSE_GRACE_MS);
  }

  // 配信者と視聴者に共通する接続の処理
  function setUp(socket, handleMessage) {
    socket.isAlive = true;
    socket.room = null;
    socket.tokens = limits.messageBurst;
    socket.tokensAt = clock.now();

    // 切断を始めた後に届いた分は扱わない。メッセージも ping / pong も通数に数える
    const onFrame = (event, handler) => {
      socket.on(event, guard(socket, (...args) => {
        if (socket.readyState !== WebSocket.OPEN) {
          return;
        }
        if (!allowFrame(socket)) {
          cutOff(socket);
          return;
        }
        handler(...args);
      }));
    };
    onFrame('ping', () => {});
    onFrame('pong', () => {
      socket.isAlive = true;
    });
    onFrame('message', (data, isBinary) => {
      if (!isBinary) {
        handleMessage(socket, data);
      } else if (socket.isBroadcaster && !socket.authenticated) {
        failAuth(socket, CLOSE.invalidMessage);
      } else {
        drop(socket, CLOSE.invalidMessage);
      }
    });
    // 大きすぎるメッセージなどは ws が閉じる
    socket.on('error', guard(socket, () => release(socket)));
    socket.on('close', guard(socket, () => release(socket)));
  }

  function acceptBroadcaster(socket, source) {
    socket.isBroadcaster = true;
    socket.authenticated = false;
    socket.source = source;
    socket.authDeadline = clock.now() + AUTH_TIMEOUT_MS;
    setUp(socket, handleBroadcasterMessage);
    socket.authTimer = clock.setTimeout(guard(socket, () => drop(socket, CLOSE.authTimeout)), AUTH_TIMEOUT_MS);
  }

  function acceptViewer(socket, roomId, source) {
    socket.isBroadcaster = false;
    socket.authenticated = false;
    socket.source = source;
    socket.hits = [];
    setUp(socket, handleViewerMessage);

    // ルームに加えて、現在のオン／オフを伝える
    const room = rooms.get(roomId);
    if (!room) {
      socket.close(CLOSE.roomNotFound, 'room_not_found');
      return;
    }
    socket.room = room;
    room.viewers.add(socket);
    send(socket, { type: 'reactionsEnabled', enabled: room.reactionsEnabled });
  }

  // 応答の無い接続を切る
  function heartbeat() {
    heartbeatTimer = clock.setTimeout(guard(null, heartbeat), HEARTBEAT_INTERVAL_MS);
    for (const socket of webSockets.clients) {
      if (!socket.isAlive) {
        release(socket);
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      if (socket.readyState === WebSocket.OPEN) {
        socket.ping();
      }
    }
  }

  // 画面は持たず、稼働確認だけに応える
  const httpServer = http.createServer((request, response) => {
    const healthy = request.method === 'GET' && request.url === '/healthz';
    response.writeHead(healthy ? 200 : 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(healthy ? 'ok' : 'not found');
  });

  // 条件に合う接続を、つないだ順に返す
  function socketsWhere(condition) {
    return [...webSockets.clients].filter(condition);
  }

  // 同じ接続元の数が上限に達しているか。接続元を区別できない設定では数えない
  function isSourceFull(sockets, source, limit) {
    return config.trustFlyClientIp && sockets.filter((socket) => socket.source === source).length >= limit;
  }

  function upgradeBroadcaster(request, socket, head, source) {
    const pending = socketsWhere((client) => client.isBroadcaster && !client.authenticated && !client.evicted);
    if (throttle.isBlocked(source) || isSourceFull(pending, source, limits.maxPendingAuthPerSource)) {
      reject(socket, '503 Service Unavailable');
      return;
    }
    // 全体が埋まっていても正しい配信者が入れるように、最も古い認証待ちを打ち切る
    if (pending.length >= limits.maxPendingAuth) {
      pending[0].evicted = true;
      release(pending[0]);
      pending[0].terminate();
    }
    webSockets.handleUpgrade(request, socket, head, guard(null, (client) => acceptBroadcaster(client, source)));
  }

  function upgradeViewer(request, socket, head, roomId, source) {
    const viewers = socketsWhere((client) => !client.isBroadcaster);
    if (viewers.length >= limits.maxViewers || isSourceFull(viewers, source, limits.maxViewersPerSource)) {
      reject(socket, '503 Service Unavailable');
      return;
    }
    webSockets.handleUpgrade(request, socket, head, guard(null, (client) => acceptViewer(client, roomId, source)));
  }

  // WebSocket の接続要求を、パスと Origin と上限で振り分ける
  httpServer.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    try {
      const source = resolveClientAddress(request, config.trustFlyClientIp);
      if (request.url === BROADCASTER_PATH) {
        upgradeBroadcaster(request, socket, head, source);
        return;
      }
      const roomId = request.url.match(VIEWER_PATH)?.[1];
      if (!roomId) {
        reject(socket, '404 Not Found');
      } else if (request.headers.origin !== config.allowedOrigin) {
        reject(socket, '403 Forbidden');
      } else {
        upgradeViewer(request, socket, head, roomId, source);
      }
    } catch (error) {
      logger.error(`接続の受け付けに失敗しました: ${error?.name || 'Error'}`);
      socket.destroy();
    }
  });

  // WebSocket になる前の接続も、数と時間を限る
  httpServer.maxConnections = limits.maxTcpConnections;
  httpServer.headersTimeout = REQUEST_TIMEOUT_MS;
  httpServer.requestTimeout = REQUEST_TIMEOUT_MS;

  return {
    listen() {
      return new Promise((resolve, rejectListen) => {
        httpServer.once('error', rejectListen);
        httpServer.listen(config.port, config.host, () => {
          httpServer.off('error', rejectListen);
          httpServer.on('error', (error) => logger.error(`サーバーのエラー: ${error.code || error.name}`));
          heartbeatTimer = clock.setTimeout(guard(null, heartbeat), HEARTBEAT_INTERVAL_MS);
          resolve(httpServer.address());
        });
      });
    },

    // 全ルームを破棄して、接続と待ち受けを閉じる
    close() {
      return new Promise((resolve) => {
        clock.clearTimeout(heartbeatTimer);
        rooms.destroyAll('server_shutdown');
        limiter.stop();
        for (const socket of webSockets.clients) {
          drop(socket, CLOSE.goingAway);
        }
        throttle.stop();
        // 閉じる応答を返さない相手は打ち切る
        const force = setTimeout(() => {
          for (const socket of webSockets.clients) {
            socket.terminate();
          }
          httpServer.closeAllConnections();
        }, SHUTDOWN_GRACE_MS);
        httpServer.close(() => {
          clearTimeout(force);
          resolve();
        });
        httpServer.closeIdleConnections();
      });
    },

    stats: () => ({ rooms: rooms.size(), sources: limiter.size(), connections: webSockets.clients.size }),
  };
}

function digest(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function reject(socket, status) {
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

module.exports = { createRelayServer };
