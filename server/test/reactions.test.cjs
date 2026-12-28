const assert = require('node:assert/strict');
const test = require('node:test');
const { WebSocket } = require('ws');
const { createFakeClock, flushed, startServer } = require('./helpers.cjs');
const { createRateLimiter } = require('../src/rate-limiter.cjs');
const { createRoomStore } = require('../src/room-store.cjs');
const { EMOJIS } = require('../src/protocol.cjs');

test('0.25秒ごとに種類別の回数へまとめ、0件なら送らない', async (t) => {
  const context = await startServer(t, { trustFlyClientIp: true });
  const { client, roomId } = await context.createRoom();
  const first = await context.viewer(roomId, { 'Fly-Client-IP': '192.0.2.1' });
  const second = await context.viewer(roomId, { 'Fly-Client-IP': '192.0.2.2' });

  await first.react({ heart: 2, clap: 1, surprised: 1 });
  await second.react({ heart: 1, cracker: 2, hundred: 3 });
  context.clock.advance(249);
  await client.sync();
  assert.equal(client.inbox.length, 0);
  context.clock.advance(1);
  await client.sync();
  assert.deepEqual(client.inbox.shift(), {
    type: 'reactions', counts: { heart: 3, clap: 1, surprised: 1, cracker: 2, hundred: 3 },
  });
  assert.equal(await flushed(context, client), null);
});

test('1つの接続は5秒10回までで、超過分だけ捨てて切断しない', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);

  await viewer.react({ heart: 7, surprised: 6 });
  assert.deepEqual((await flushed(context, client)).counts, { heart: 7, surprised: 3 });
  await viewer.react({ clap: 1 });
  assert.equal(await flushed(context, client), null);
  assert.equal(viewer.socket.readyState, WebSocket.OPEN);
});

test('接続元が違っても、接続ごとの上限は数える', () => {
  const limiter = createRateLimiter(createFakeClock());
  const connection = { hits: [] };
  assert.equal(limiter.take(connection, 'a', 10).count, 10);
  assert.equal(limiter.take(connection, 'b', 1), null);
});

test('接続元ごとの上限は、同じ接続元の別の接続にもかかる', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const first = await context.viewer(roomId);
  const second = await context.viewer(roomId);

  await first.react({ heart: 8 });
  await second.react({ clap: 8 });
  assert.deepEqual((await flushed(context, client)).counts, { heart: 8, clap: 2 });

  // つなぎ直しても回復しない
  await context.disconnect(first);
  await context.disconnect(second);
  await (await context.viewer(roomId)).react({ heart: 1 });
  assert.equal(await flushed(context, client), null);
});

test('5秒が過ぎた分だけ回復し、使わなくなった接続元の記録を消す', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);

  // 0秒の時点で4回、3秒の時点で6回
  await viewer.react({ heart: 4 });
  context.clock.advance(3000);
  await viewer.react({ heart: 6 });
  context.clock.advance(1999);
  await client.sync();
  client.inbox.length = 0;
  await viewer.react({ clap: 1 });
  assert.equal(await flushed(context, client), null);
  // 最初の4回だけが期限切れになる
  await viewer.react({ clap: 9 });
  assert.deepEqual((await flushed(context, client)).counts, { clap: 4 });

  assert.equal(context.server.stats().sources, 1);
  context.clock.advance(10000);
  assert.equal(context.server.stats().sources, 0);
});

test('Fly-Client-IP は信用する設定のときだけ接続元にする', async (t) => {
  for (const [trustFlyClientIp, expected] of [[false, 10], [true, 16]]) {
    const context = await startServer(t, { trustFlyClientIp });
    const { client, roomId } = await context.createRoom();
    for (const address of ['192.0.2.1', '192.0.2.2']) {
      await (await context.viewer(roomId, { 'Fly-Client-IP': address })).react({ heart: 8 });
    }
    assert.equal((await flushed(context, client)).counts.heart, expected, String(trustFlyClientIp));
  }
});

test('配信者が未接続の間に届いた分は、戻っても届かない', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  await context.disconnect(client);
  await viewer.react({ heart: 3 });

  const back = await context.broadcaster();
  back.send({ type: 'joinRoom', roomId });
  await back.next();
  assert.equal(await flushed(context, back), null);
  // 捨てた分は連打制限に数えない
  await viewer.react({ clap: 10 });
  assert.deepEqual((await flushed(context, back)).counts, { clap: 10 });
});

test('切断の時点で未送信の分は、戻っても届かない', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  await viewer.react({ heart: 3 });
  await context.disconnect(client);

  const back = await context.broadcaster();
  back.send({ type: 'joinRoom', roomId });
  await back.next();
  assert.equal(await flushed(context, back), null);
  await viewer.react({ clap: 1 });
  assert.deepEqual((await flushed(context, back)).counts, { clap: 1 });
});

test('オフの間に届いた分と、オフにした時点の未送信分は捨てる', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  const toggle = async (enabled) => {
    client.send({ type: 'setReactionsEnabled', enabled });
    assert.deepEqual(await client.next(), { type: 'reactionsEnabled', enabled });
    assert.deepEqual(await viewer.next(), { type: 'reactionsEnabled', enabled });
  };

  await viewer.react({ heart: 2 });
  await toggle(false);
  await viewer.react({ clap: 3 });
  assert.equal(await flushed(context, client), null);
  await toggle(true);
  assert.equal(await flushed(context, client), null);
  await viewer.react({ hundred: 1 });
  assert.deepEqual((await flushed(context, client)).counts, { hundred: 1 });
});

// 上限の10回を送り、まとめて送られる前に捨てさせる
const discards = {
  オフ: async ({ client, viewer }) => {
    for (const enabled of [false, true]) {
      client.send({ type: 'setReactionsEnabled', enabled });
      await client.next();
      await viewer.next();
    }
    return { broadcaster: client, viewer };
  },
  再接続: async ({ context, client, roomId, viewer }) => {
    await context.disconnect(client);
    const broadcaster = await context.broadcaster();
    broadcaster.send({ type: 'joinRoom', roomId });
    await broadcaster.next();
    return { broadcaster, viewer };
  },
  置き換え: async ({ context, roomId, viewer }) => {
    const broadcaster = await context.broadcaster();
    broadcaster.send({ type: 'joinRoom', roomId });
    await broadcaster.next();
    return { broadcaster, viewer };
  },
  別のルームへ移動: async ({ context, client }) => {
    client.send({ type: 'endRoom' });
    await client.next();
    client.send({ type: 'createRoom' });
    const { roomId } = await client.next();
    return { broadcaster: client, viewer: await context.viewer(roomId) };
  },
};

for (const [name, discard] of Object.entries(discards)) {
  test(`未送信のまま捨てた分は、接続と接続元の連打制限に数えない（${name}）`, async (t) => {
    const context = await startServer(t);
    const { client, roomId } = await context.createRoom();
    const viewer = await context.viewer(roomId);
    await viewer.react({ heart: 10 });
    const next = await discard({ context, client, roomId, viewer });

    await next.viewer.react({ clap: 10 });
    assert.deepEqual((await flushed(context, next.broadcaster)).counts, { clap: 10 });
    // 別の接続でも、接続元の数は10回に達している
    const other = await context.viewer(next.viewer.socket.url.split('/').pop());
    await other.react({ hundred: 1 });
    assert.equal(await flushed(context, next.broadcaster), null);
  });
}

test('配信者へ送った分は、オフにしても連打制限に数えたままにする', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  await viewer.react({ heart: 10 });
  assert.deepEqual((await flushed(context, client)).counts, { heart: 10 });
  for (const enabled of [false, true]) {
    client.send({ type: 'setReactionsEnabled', enabled });
    await client.next();
    await viewer.next();
  }
  await viewer.react({ clap: 1 });
  assert.equal(await flushed(context, client), null);
});

test('不正なメッセージを送った視聴者は切断し、配信者へ届けない', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const reaction = (counts) => `{"type":"reaction","counts":${counts}}`;
  const invalid = [
    'not json', '{', 'null', '[]', '"reaction"', '{}', '{"type":"reaction"}',
    '{"type":"other","counts":{"heart":1}}',
    '{"type":"reaction","counts":{"heart":1},"extra":true}',
    '{"type":"reaction","counts":{"heart":1},"__proto__":{}}',
    reaction('{}'), reaction('[]'), reaction('[1]'), reaction('null'), reaction('1'),
    reaction('{"heart":0}'), reaction('{"heart":-1}'), reaction('{"heart":1.5}'), reaction('{"heart":"1"}'),
    reaction('{"heart":101}'), reaction('{"heart":1e308}'), reaction('{"heart":1e999}'),
    // 受け付けない名前は項目だけを捨てるが、回数の誤りは名前にかかわらず不正
    reaction('{"like":0}'), reaction('{"heart":1,"🔥":101}'),
    Buffer.from(reaction('{"heart":1}')),
  ];
  for (const data of invalid) {
    // 直後の正しいメッセージも扱わないことまで確かめる
    const viewer = await context.viewer(roomId);
    viewer.socket.send(data);
    viewer.socket.send(reaction('{"heart":1}'));
    assert.equal((await viewer.closed).code, 4400, String(data));
  }
  assert.equal(await flushed(context, client), null);
});

test('一覧の絵文字は回数のまま届き、それ以外の名前は項目だけを捨てて切断しない', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  // __proto__ も名前として送るため、JSON の文字列を直接送る
  const send = (counts) => {
    viewer.socket.send(`{"type":"reaction","counts":${counts}}`);
    return viewer.sync();
  };

  // 文字、一覧に無い絵文字、肌の色違い、2文字、異体字セレクタ付き、オブジェクトの持つ名前
  await send('{"like":1,"💩":1,"👍🏽":1,"🔥🔥":1,"⭐️":1,"__proto__":1,"constructor":1,"toString":1,"hasOwnProperty":1,"🔥":2,"heart":1,"☕":1}');
  assert.deepEqual(await flushed(context, client), { type: 'reactions', counts: { heart: 1, '🔥': 2, '☕': 1 } });
  // 残りが無ければ何も届けず、連打制限にも数えない
  await send('{"like":100,"__proto__":100,"💩":100}');
  assert.equal(await flushed(context, client), null);
  await send('{"clap":6}');
  assert.deepEqual((await flushed(context, client)).counts, { clap: 6 });
  assert.equal(viewer.socket.readyState, WebSocket.OPEN);
});

test('1回にまとめる絵文字は24種類までで、5種類は必ず届き、捨てた分は連打制限に数えない', async (t) => {
  const context = await startServer(t, { trustFlyClientIp: true });
  const { client, roomId } = await context.createRoom();
  const emojis = [...EMOJIS];
  assert.equal(emojis.length, 64);
  let address = 0;
  const viewer = () => context.viewer(roomId, { 'Fly-Client-IP': `192.0.2.${++address}` });
  // 3人が10種類ずつ送る
  for (let i = 0; i < 2; i++) await (await viewer()).react(Object.fromEntries(emojis.slice(i * 10, i * 10 + 10).map((emoji) => [emoji, 1])));
  const last = await viewer();
  // 25種類目以降は捨てる。届いている種類への追加と5種類は受け付ける
  await last.react(Object.fromEntries(emojis.slice(20, 30).map((emoji) => [emoji, 1])));
  const late = await viewer();
  await late.react({ [emojis[30]]: 4, [emojis[0]]: 2, heart: 8 });
  const { counts } = await flushed(context, client);
  assert.deepEqual(Object.keys(counts).filter((name) => EMOJIS.has(name)), emojis.slice(0, 24));
  assert.equal(counts.heart, 8);
  assert.equal(counts[emojis[0]], 3);
  // 24種類を超えて捨てた分は、次の回の上限に数えない（last は4種類、late は 8+2 回だけを数える）
  await last.react({ clap: 10 });
  assert.deepEqual((await flushed(context, client)).counts, { clap: 6 });
});

test('多くの視聴者が別々の絵文字を送っても、配信者への1通は受信サイズの上限に収まる', async (t) => {
  const context = await startServer(t, { trustFlyClientIp: true });
  const { client, roomId } = await context.createRoom();
  const emojis = [...EMOJIS];
  for (let i = 0; i < 30; i++) {
    const viewer = await context.viewer(roomId, { 'Fly-Client-IP': `192.0.2.${i + 1}` });
    await viewer.react(Object.fromEntries(Array.from({ length: 10 }, (_, n) => [emojis[(i * 10 + n) % emojis.length], 1])));
  }
  const message = await flushed(context, client);
  assert.equal(Object.keys(message.counts).length, 24);
  assert.ok(Buffer.byteLength(JSON.stringify(message)) < 4096);
});

test('大きすぎるメッセージは切断し、サーバーは動き続ける', async (t) => {
  const context = await startServer(t);
  const { client, roomId } = await context.createRoom();
  const viewer = await context.viewer(roomId);
  viewer.socket.send(`{"type":"reaction","counts":{"heart":1}}${' '.repeat(2000)}`);
  assert.equal((await viewer.closed).code, 1009);

  await (await context.viewer(roomId)).react({ heart: 1 });
  assert.deepEqual((await flushed(context, client)).counts, { heart: 1 });
});

test('採用した件数が0の記録は、予約に残さない', () => {
  const store = createRoomStore({ clock: createFakeClock(), logger: { info() {}, error() {} } });
  // 絵文字の種類が上限まで埋まった、まとめ中のルーム
  const [known, unknown] = [[...EMOJIS].slice(0, 24), [...EMOJIS][24]];
  const room = { pending: Object.fromEntries(known.map((name) => [name, 1])), reservations: [], flushTimer: 1 };
  const dropped = { count: 2 };
  store.addReactions(room, { [unknown]: 2 }, dropped);
  assert.equal(dropped.count, 0);
  assert.deepEqual(room.reservations, []);
  // 一部だけ採用した記録は残す
  const partial = { count: 3 };
  store.addReactions(room, { [unknown]: 2, heart: 1 }, partial);
  assert.equal(partial.count, 1);
  assert.deepEqual(room.reservations, [partial]);
});
