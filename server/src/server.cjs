const crypto = require('node:crypto');
const http = require('node:http');
const { WebSocket, WebSocketServer } = require('ws');
const { createFailureLog } = require('./failure-log.cjs');
const { resolveClientAddress } = require('./client-address.cjs');
const { createChatHub } = require('./chat/chat-hub.cjs');
const { createClosingLimit } = require('./closing-limit.cjs');
const { DEFAULT_LIMITS } = require('./limits.cjs');
const { MAX_PAYLOAD_BYTES, parseBroadcasterMessage, parseReactionMessage } = require('./protocol.cjs');
const { createRateLimiter } = require('./rate-limiter.cjs');
const { createRoomStore } = require('./room-store.cjs');
const { send, sendPing, sendPong } = require('./send.cjs');
const { createViewerPage } = require('./viewer-page.cjs');

const HEARTBEAT_INTERVAL_MS = 30 * 1000;
const SHUTDOWN_GRACE_MS = 1000;
const FLOOD_CLOSE_GRACE_MS = 1000;
// HTTP の受信の期限を過ぎた接続を調べる間隔
const HTTP_CHECK_INTERVAL_MS = 1000;

const BROADCASTER_PATH = '/ws/broadcaster';
const VIEWER_PATH = /^\/ws\/rooms\/([^/?#]+)$/;

const CLOSE = {
  goingAway: 1001,
  internalError: 1011,
  invalidMessage: 4400,
  unauthorized: 4401,
  roomNotFound: 4404,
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
 * @param {Function} [options.fetchImpl] テストで差し替える YouTube への通信。
 * @return {Object} listen / close / stats。
 */
function createRelayServer(config, { clock = systemClock, logger = console, limits: overrides, fetchImpl } = {}) {
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  const keyDigest = digest(config.broadcasterKey);
  const rooms = createRoomStore({ clock, logger, onDestroy: (room, afterRemovals) => chat.sync(room, true, afterRemovals) });
  const chat = createChatHub({
    apiKey: config.youtubeApiKey,
    clock,
    logger,
    fetchImpl,
    onEnded: (room, ended) => rooms.setChatEnded(room, ended),
    historyBytesPerWindow: limits.historyBytesPerWindow,
    historyRoomBytesPerWindow: limits.historyRoomBytesPerWindow,
  });
  const limiter = createRateLimiter(clock);
  const failures = createFailureLog({ clock, logger, windowMs: limits.authFailureLogWindowMs });
  const closing = createClosingLimit(limits.maxClosing);
  const viewerPage = createViewerPage(config.allowedOrigin, config.googleClientId);
  // pong は送信待ちの上限を確かめてから送るため、ws の自動応答は使わない
  const webSockets = new WebSocketServer({
    noServer: true,
    WebSocket: closing.WebSocket,
    maxPayload: MAX_PAYLOAD_BYTES,
    maxFragments: limits.maxFragments,
    closeTimeout: limits.closeTimeoutMs,
    autoPong: false,
    perMessageDeflate: false,
  });
  // 上限を数える、参加中の視聴者
  const viewers = new Set();
  let heartbeatTimer = null;

  // Authorization ヘッダーのキーを、長さに関係なく一定の手順で比べる。ヘッダーの値は記録しない
  function hasBroadcasterKey(request) {
    const key = request.headers.authorization?.match(/^Bearer ([\x21-\x7e]+)$/)?.[1];
    return key !== undefined && crypto.timingSafeEqual(digest(key), keyDigest);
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
    clock.clearTimeout(socket.floodTimer);
    viewers.delete(socket);
    chat.leave(socket);
    const { room } = socket;
    if (!room) {
      return;
    }
    if (socket.isBroadcaster) {
      rooms.detach(room, socket);
    } else {
      room.viewers.delete(socket);
      socket.room = null;
    }
    chat.sync(room);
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
      videoId: room.videoId,
      expiresAt: new Date(room.expiresAt).toISOString(),
    });
  }

  function sendError(socket, code) {
    send(socket, { type: 'error', code });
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
    // 終えたルームの残りを送る途中なら、次のルームを知らせる前に終える。
    // 生存確認の joinRoom（無いルームへの要求）は、ここまで来ない
    chat.finishClosing(socket);
    // 同じルームの以前の接続は、後から来た接続に置き換える
    const previous = rooms.attach(room, socket, message.reactionsEnabled);
    if (previous) {
      drop(previous, CLOSE.replaced);
    }
    sendRoom(socket, room);
    if (socket.wantsChat) {
      chat.join(socket, room);
    }
    chat.sync(room);
  }

  // チャットは、受け取りを希望した配信者だけに送る（旧版の Mac アプリには送らない）
  function subscribeChat(socket) {
    if (socket.wantsChat || !chat.enabled) {
      return;
    }
    socket.wantsChat = true;
    if (socket.room) {
      chat.join(socket, socket.room);
      chat.sync(socket.room);
    }
  }

  function handleBroadcasterMessage(socket, data) {
    const message = parseBroadcasterMessage(data);
    if (!message) {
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
    if (message.type === 'subscribeChat') {
      subscribeChat(socket);
      return;
    }

    // ここから先はルームが必要な操作
    if (!socket.room) {
      sendError(socket, 'no_room');
    } else if (message.type === 'endRoom') {
      rooms.destroy(socket.room, 'ended');
    } else if (message.type === 'setReactionsEnabled') {
      rooms.setReactionsEnabled(socket.room, message.enabled);
    } else if (message.type === 'setVideo') {
      rooms.setVideo(socket.room, message.videoId);
      // 値が同じ場合も、確定した指定を返す
      send(socket, { type: 'video', videoId: socket.room.videoId });
      chat.sync(socket.room);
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
    // 受け付けない名前だけだった場合は 0 回になり、何も届けず連打制限にも数えない
    const requested = Object.values(counts).reduce((sum, count) => sum + count, 0);
    const hit = limiter.take(socket, socket.source, requested);
    if (hit) {
      rooms.addReactions(room, counts, hit);
    }
  }

  // 視聴者は、受信した通数を数える
  function allowFrame(socket) {
    if (socket.isBroadcaster) {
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
    onFrame('ping', (data) => sendPong(socket, data));
    onFrame('pong', () => {
      socket.isAlive = true;
    });
    onFrame('message', (data, isBinary) => {
      if (!isBinary) {
        handleMessage(socket, data);
      } else {
        drop(socket, CLOSE.invalidMessage);
      }
    });
    // 大きすぎるメッセージなどは ws が閉じる
    socket.on('error', guard(socket, () => release(socket)));
    socket.on('close', guard(socket, () => release(socket)));
  }

  function acceptBroadcaster(socket, client) {
    socket.isBroadcaster = true;
    setUp(socket, handleBroadcasterMessage);
    // 接続元は、配置後の確認（scripts/check-client-ip.cjs）が使う
    send(socket, {
      type: 'authenticated',
      clientAddress: client.address,
      clientAddressFromHeader: client.fromHeader,
      trustFlyClientIp: config.trustFlyClientIp,
      // joinRoom に表示のオン／オフを添えられることを伝える
      joinReactionsEnabled: true,
      // API キーがある場合だけ、チャットを受け取れる
      chat: chat.enabled,
    });
  }

  function acceptViewer(socket, room, source) {
    socket.isBroadcaster = false;
    socket.source = source;
    socket.hits = [];
    setUp(socket, handleViewerMessage);

    // ルームに加えて、現在の受け付け状態と映像を伝える
    socket.room = room;
    room.viewers.add(socket);
    viewers.add(socket);
    send(socket, { type: 'reactionsEnabled', enabled: rooms.isAccepting(room) });
    send(socket, { type: 'video', videoId: room.videoId });
    chat.join(socket, room);
    chat.sync(room);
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
      sendPing(socket);
    }
  }

  // 視聴者ページと稼働確認に応える。応答後は接続を閉じる
  const httpOptions = {
    headersTimeout: limits.requestTimeoutMs,
    requestTimeout: limits.requestTimeoutMs,
    connectionsCheckingInterval: HTTP_CHECK_INTERVAL_MS,
  };
  const httpServer = http.createServer(httpOptions, (request, response) => {
    if (viewerPage.handle(request, response)) {
      return;
    }
    const healthy = request.method === 'GET' && request.url === '/healthz';
    response.writeHead(healthy ? 200 : 404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    response.end(healthy ? 'ok' : 'not found');
  });

  // 切断を始めた接続を枠から外して、参加中の視聴者を返す
  function joinedViewers() {
    for (const socket of viewers) {
      if (socket.readyState !== WebSocket.OPEN) {
        viewers.delete(socket);
      }
    }
    return [...viewers];
  }

  // WebSocket で理由を伝えて閉じる。切断待ちの枠が埋まっていれば、成立させずに HTTP で断る
  function refuse(request, socket, head, { status, code, reason }) {
    if (closing.isFull()) {
      reject(socket, status);
      return;
    }
    webSockets.handleUpgrade(request, socket, head, guard(null, (webSocket) => {
      webSocket.on('error', () => {});
      webSocket.close(code, reason);
    }));
  }

  // 正しいキーの配信者は、ほかの接続の数を理由に断らない
  function upgradeBroadcaster(request, socket, head, client) {
    if (!hasBroadcasterKey(request)) {
      failures.record();
      refuse(request, socket, head, { status: '401 Unauthorized', code: CLOSE.unauthorized });
      return;
    }
    webSockets.handleUpgrade(request, socket, head, guard(null, (webSocket) => acceptBroadcaster(webSocket, client)));
  }

  function upgradeViewer(request, socket, head, roomId, source) {
    const room = rooms.get(roomId);
    if (!room) {
      refuse(request, socket, head, { status: '404 Not Found', code: CLOSE.roomNotFound, reason: 'room_not_found' });
      return;
    }
    const joined = joinedViewers();
    const sameSource = config.trustFlyClientIp ? joined.filter((viewer) => viewer.source === source) : [];
    if (joined.length >= limits.maxViewers || sameSource.length >= limits.maxViewersPerSource) {
      reject(socket, '503 Service Unavailable');
      return;
    }
    webSockets.handleUpgrade(request, socket, head, guard(null, (webSocket) => acceptViewer(webSocket, room, source)));
  }

  // WebSocket の接続要求を、パスと Origin と上限で振り分ける
  httpServer.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    try {
      const client = resolveClientAddress(request, config.trustFlyClientIp);
      if (request.url === BROADCASTER_PATH) {
        upgradeBroadcaster(request, socket, head, client);
        return;
      }
      const roomId = request.url.match(VIEWER_PATH)?.[1];
      if (!roomId) {
        reject(socket, '404 Not Found');
      } else if (request.headers.origin !== config.allowedOrigin) {
        reject(socket, '403 Forbidden');
      } else {
        upgradeViewer(request, socket, head, roomId, client.address);
      }
    } catch (error) {
      logger.error(`接続の受け付けに失敗しました: ${error?.name || 'Error'}`);
      socket.destroy();
    }
  });

  // WebSocket になる前や切断待ちを含めた、接続全体の数を限る
  httpServer.maxConnections = limits.maxTcpConnections;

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
        chat.stop();
        limiter.stop();
        for (const socket of webSockets.clients) {
          drop(socket, CLOSE.goingAway);
        }
        failures.stop();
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

    stats: () => ({
      rooms: rooms.size(),
      sources: limiter.size(),
      connections: webSockets.clients.size,
      closing: closing.size(),
      viewers: viewers.size,
    }),
  };
}

function digest(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

// 応答を書いたら、相手を待たずに破棄する
function reject(socket, status) {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

module.exports = { createRelayServer };
