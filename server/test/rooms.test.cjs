const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const { WebSocket } = require('ws');
const { KEY, bearer, ORIGIN, flushed, rawClient, startServer, until } = require('./helpers.cjs');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

test('ルーム ID は128ビットで毎回異なり、視聴者向け URL になる', async (t) => {
  const context = await startServer(t);
  const first = await context.createRoom();
  const second = await context.createRoom();
  assert.equal(Buffer.from(first.roomId, 'base64url').length, 16);
  assert.notEqual(first.roomId, second.roomId);
  assert.equal(first.room.viewerUrl, `${ORIGIN}/r/${first.roomId}`);
  assert.equal(first.room.reactionsEnabled, true);
});

test('リアクションとオン／オフと終了は同じルームだけに届く', async (t) => {
  const context = await startServer(t);
  const a = await context.createRoom();
  const b = await context.createRoom();
  const viewerA = await context.viewer(a.roomId);
  const viewerB = await context.viewer(b.roomId);

  await viewerA.react({ heart: 2 });
  assert.deepEqual(await flushed(context, a.client), { type: 'reactions', counts: { heart: 2 } });
  await b.client.sync();
  assert.equal(b.client.inbox.length, 0);

  a.client.send({ type: 'setReactionsEnabled', enabled: false });
  assert.deepEqual(await viewerA.next(), { type: 'reactionsEnabled', enabled: false });
  await viewerB.sync();
  assert.equal(viewerB.inbox.length, 0);

  a.client.send({ type: 'endRoom' });
  assert.equal((await viewerA.closed).code, 4000);
  await viewerB.sync();
  assert.equal(viewerB.socket.readyState, WebSocket.OPEN);
  assert.equal(context.server.stats().rooms, 1);
});

test('接続直後の視聴者には現在のオン／オフを伝える', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  assert.deepEqual((await context.viewer(roomId)).state, { type: 'reactionsEnabled', enabled: true });
  client.send({ type: 'setReactionsEnabled', enabled: false });
  await client.sync();
  assert.deepEqual((await context.viewer(roomId)).state, { type: 'reactionsEnabled', enabled: false });
});

test('キーが無い・違う・形式が違う接続は、4401 で切断してルームを作れない', async (t) => {
  const context = await startServer(t);
  for (const authorization of [
    undefined, '', 'Bearer', 'Bearer ', KEY, `Basic ${KEY}`, `bearer ${KEY}`, `Bearer  ${KEY}`, `Bearer ${KEY} x`,
    `Bearer ${KEY.slice(0, -1)}`, `Bearer ${KEY}x`, `Bearer ${KEY}, Bearer ${KEY}`,
  ]) {
    const headers = authorization === undefined ? {} : { Authorization: authorization };
    const client = await context.connect('/ws/broadcaster', { headers });
    client.send({ type: 'createRoom' });
    assert.equal((await client.closed).code, 4401, String(authorization));
    assert.equal(client.inbox.length, 0);
  }
  assert.equal(context.server.stats().rooms, 0);
  assert.equal(context.logs.filter((line) => line === '配信者の認証に失敗しました').length, 1);
});

test('認証のメッセージ、バイナリ、壊れた JSON は 4400 で切断する', async (t) => {
  const context = await startServer(t);
  for (const data of [JSON.stringify({ type: 'auth', key: KEY }), Buffer.from('{"type":"createRoom"}'), 'not json']) {
    const client = await context.broadcaster();
    client.socket.send(data);
    assert.equal((await client.closed).code, 4400, String(data));
  }
  assert.equal(context.server.stats().rooms, 0);
});

test('キーを URL のクエリで渡す接続は受け付けない', async (t) => {
  const context = await startServer(t);
  const socket = new WebSocket(`ws://${context.base}/ws/broadcaster?key=${KEY}`);
  const [, response] = await once(socket, 'unexpected-response');
  assert.equal(response.statusCode, 404);
});

test('視聴者は作成・終了・オン／オフを実行できず切断される', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const commands = [
    { type: 'auth', key: KEY },
    { type: 'createRoom' },
    { type: 'joinRoom', roomId },
    { type: 'endRoom' },
    { type: 'setReactionsEnabled', enabled: false },
  ];
  for (const command of commands) {
    const viewer = await context.viewer(roomId);
    viewer.send(command);
    assert.equal((await viewer.closed).code, 4400, command.type);
  }
  await client.sync();
  assert.equal(client.inbox.length, 0);
  assert.equal(context.server.stats().rooms, 1);
  assert.equal((await context.viewer(roomId)).state.enabled, true);
});

test('配信者の操作の誤りはエラーを返して接続を保つ', async (t) => {
  const context = await startServer(t);
  const client = await context.broadcaster();
  for (const [message, code] of [
    [{ type: 'endRoom' }, 'no_room'],
    [{ type: 'setReactionsEnabled', enabled: true }, 'no_room'],
    [{ type: 'joinRoom', roomId: 'missing' }, 'room_not_found'],
  ]) {
    client.send(message);
    assert.deepEqual(await client.next(), { type: 'error', code });
  }
  client.send({ type: 'createRoom' });
  const { roomId } = await client.next();
  client.send({ type: 'createRoom' });
  assert.deepEqual(await client.next(), { type: 'error', code: 'already_in_room' });
  client.send({ type: 'joinRoom', roomId });
  assert.equal((await client.next()).type, 'room');
  assert.equal(context.server.stats().rooms, 1);
});

test('配信者の不正なメッセージは切断する', async (t) => {
  const context = await startServer(t);
  for (const data of ['not json', '{"type":"unknown"}', '{"type":"__proto__"}', '{"type":"createRoom","x":1}',
    '{"type":"setReactionsEnabled","enabled":"false"}']) {
    const client = await context.broadcaster();
    client.socket.send(data);
    assert.equal((await client.closed).code, 4400, data);
  }
});

test('type が文字列でないメッセージは、表示の状態を変えずに切断する', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  client.send({ type: ['endRoom'] });
  assert.equal((await client.closed).code, 4400);
  assert.deepEqual(await viewer.next(), { type: 'reactionsEnabled', enabled: false });
  await viewer.sync();
  assert.equal(viewer.inbox.length, 0);
  // 配信者が戻れば、表示の設定はオンのまま
  const back = await context.broadcaster();
  back.send({ type: 'joinRoom', roomId });
  assert.equal((await back.next()).reactionsEnabled, true);
});

test('30分を過ぎていれば、タイマーより先に戻っても受け付けない', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  await context.disconnect(client);
  assert.deepEqual(await viewer.next(), { type: 'reactionsEnabled', enabled: false });
  const back = await context.broadcaster();
  context.clock.stall(30 * MINUTE);
  back.send({ type: 'joinRoom', roomId });
  assert.deepEqual(await back.next(), { type: 'error', code: 'room_not_found' });
  assert.deepEqual(await viewer.next(), { type: 'roomClosed', reason: 'broadcaster_timeout' });
});

test('12時間を過ぎていれば、タイマーより先に届いた操作と接続を受け付けない', async (t) => {
  const context = await startServer(t);
  const operations = [
    async ({ client }) => client.send({ type: 'setReactionsEnabled', enabled: false }),
    async ({ client }) => client.send({ type: 'endRoom' }),
    async ({ viewer }) => viewer.send({ type: 'reaction', counts: { heart: 1 } }),
    async ({ roomId }) => {
      const late = await context.connect(`/ws/rooms/${roomId}`, { origin: ORIGIN });
      assert.equal((await late.closed).code, 4404);
    },
  ];
  for (const operate of operations) {
    const room = await context.createRoom();
    room.viewer = await context.viewer(room.roomId);
    context.clock.stall(12 * HOUR);
    await operate(room);
    assert.deepEqual(await room.client.next(), { type: 'roomClosed', reason: 'max_lifetime' });
    assert.deepEqual(await room.viewer.next(), { type: 'roomClosed', reason: 'max_lifetime' });
    assert.equal(context.server.stats().rooms, 0);
  }
});

test('期限を過ぎた後に送信のタイマーが動いても、まとめた回数を送らない', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  await (await context.viewer(roomId)).react({ heart: 1 });
  context.clock.stall(12 * HOUR);
  context.clock.advance(0);
  assert.deepEqual(await client.next(), { type: 'roomClosed', reason: 'max_lifetime' });
});

test('配信者が終了すると視聴者へ知らせて切断し、タイマーを残さない', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  client.send({ type: 'endRoom' });
  assert.deepEqual(await viewer.next(), { type: 'roomClosed', reason: 'ended' });
  assert.deepEqual(await viewer.closed, { code: 4000, reason: 'ended' });
  assert.deepEqual(await client.next(), { type: 'roomClosed', reason: 'ended' });
  assert.equal(context.server.stats().rooms, 0);
  // 残るのは生存確認のタイマーだけ
  assert.equal(context.clock.pending(), 1);
  const late = await context.connect(`/ws/rooms/${roomId}`, { origin: ORIGIN });
  assert.equal((await late.closed).code, 4404);
});

test('配信者の切断から30分で破棄する', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  await context.disconnect(client);
  assert.deepEqual(await viewer.next(), { type: 'reactionsEnabled', enabled: false });

  await context.elapse(30 * MINUTE - 1);
  assert.equal(context.server.stats().rooms, 1);
  await context.elapse(1);
  assert.deepEqual(await viewer.next(), { type: 'roomClosed', reason: 'broadcaster_timeout' });
  assert.equal((await viewer.closed).code, 4000);
  assert.equal(context.server.stats().rooms, 0);
  assert.equal(context.clock.pending(), 1);
});

test('30分以内に戻ると破棄のタイマーが止まる', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  client.send({ type: 'setReactionsEnabled', enabled: false });
  await client.next();
  await context.disconnect(client);
  await context.elapse(29 * MINUTE);

  const back = await context.broadcaster();
  back.send({ type: 'joinRoom', roomId });
  const room = await back.next();
  assert.equal(room.roomId, roomId);
  assert.equal(room.reactionsEnabled, false);
  await context.elapse(31 * MINUTE);
  assert.equal(context.server.stats().rooms, 1);

  // 次の切断からは、改めて30分を数える
  await context.disconnect(back);
  await context.elapse(29 * MINUTE);
  assert.equal(context.server.stats().rooms, 1);
  await context.elapse(MINUTE);
  assert.equal(context.server.stats().rooms, 0);
});

test('配信者がつないだままでも作成から12時間で破棄する', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);

  await context.elapse(12 * HOUR - 1);
  assert.equal(context.server.stats().rooms, 1);
  await context.elapse(1);
  assert.deepEqual(await viewer.next(), { type: 'roomClosed', reason: 'max_lifetime' });
  assert.deepEqual(await client.next(), { type: 'roomClosed', reason: 'max_lifetime' });
  assert.equal(context.server.stats().rooms, 0);
  assert.equal(context.clock.pending(), 1);
});

test('同じルームへの2本目の接続は、後から来た方に置き換える', async (t) => {
  const context = await startServer(t);
  const { client: first, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  const second = await context.broadcaster();
  second.send({ type: 'joinRoom', roomId });
  assert.equal((await second.next()).type, 'room');
  assert.equal((await first.closed).code, 4409);

  await viewer.react({ clap: 1 });
  assert.deepEqual(await flushed(context, second), { type: 'reactions', counts: { clap: 1 } });
  // 古い接続の切断で、破棄のタイマーが動き出さない
  await context.elapse(31 * MINUTE);
  assert.equal(context.server.stats().rooms, 1);
});

test('切断待ちの枠が埋まっていても、置き換えられた接続は 4409 を受け取る', async (t) => {
  const context = await startServer(t, {}, { maxClosing: 1 });
  const { client: first, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  // 切断の手順に応えない視聴者で、枠を埋める
  await rawClient(t, context.base, '/ws/rooms/missing');
  assert.equal(context.server.stats().closing, 1);

  const second = await context.broadcaster();
  second.send({ type: 'joinRoom', roomId });
  assert.equal((await second.next()).type, 'room');
  assert.equal((await first.closed).code, 4409);

  await viewer.react({ clap: 1 });
  assert.deepEqual(await flushed(context, second), { type: 'reactions', counts: { clap: 1 } });
  assert.deepEqual(first.inbox, []);
});

test('応答の無い配信者を切断して、30分の計測を始める', async (t) => {
  const context = await startServer(t);
  const silent = await context.connect('/ws/broadcaster', { autoPong: false, headers: bearer() });
  await silent.next();
  silent.send({ type: 'createRoom' });
  await silent.next();

  context.clock.advance(30 * 1000);
  await silent.sync();
  assert.equal(context.server.stats().connections, 1);
  context.clock.advance(30 * 1000);
  await until(() => context.server.stats().connections === 0);
  await context.elapse(30 * MINUTE);
  assert.equal(context.server.stats().rooms, 0);
});

test('停止するとルームの破棄を視聴者へ知らせて切断する', async (t) => {
  const context = await startServer(t);
  const { roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  await context.server.close();
  assert.deepEqual(await viewer.next(), { type: 'roomClosed', reason: 'server_shutdown' });
  assert.equal((await viewer.closed).code, 1001);
  assert.equal(context.clock.pending(), 0);
});
