const assert = require('node:assert/strict');
const test = require('node:test');
const { EMOJIS, parseBroadcasterMessage, parseReactionMessage } =require('../src/protocol.cjs');

const accepted = (parse, text) => parse(Buffer.from(text)) !== null;

test('配信者のメッセージは、型と項目が一致する形だけを受理する', () => {
  for (const [text, expected] of [
    ['{"type":"auth","key":""}', false],
    ['{"type":"createRoom"}', true],
    ['{"type":"joinRoom","roomId":"x"}', true],
    ['{"type":"joinRoom","roomId":"x","reactionsEnabled":false}', true],
    ['{"type":"joinRoom","roomId":"x","reactionsEnabled":"false"}', false],
    ['{"type":"joinRoom","roomId":"x","enabled":false}', false],
    ['{"type":"createRoom","reactionsEnabled":false}', false],
    ['{"type":"endRoom"}', true],
    ['{"type":"setReactionsEnabled","enabled":false}', true],
    [' {"type":"endRoom"}\n', true],
    ['{"type":["endRoom"]}', false],
    ['{"type":["setReactionsEnabled"]}', false],
    ['{"type":{"toString":"endRoom"}}', false],
    ['{"type":1}', false],
    ['{"type":null}', false],
    ['{"type":true}', false],
    ['{}', false],
    ['{"type":"constructor"}', false],
    ['{"type":"__proto__"}', false],
    ['{"type":"EndRoom"}', false],
    ['{"type":"endRoom","enabled":true}', false],
    ['{"type":"joinRoom","roomId":["x"]}', false],
    ['{"type":"joinRoom"}', false],
    ['{"type":"setReactionsEnabled","enabled":"false"}', false],
    ['{"type":"setReactionsEnabled","enabled":0}', false],
    ['{"type":"setReactionsEnabled","enabled":null}', false],
    ['{"type":"setReactionsEnabled"}', false],
    ['["endRoom"]', false],
    ['[{"type":"endRoom"}]', false],
    ['"endRoom"', false],
    ['null', false],
    ['\ufeff{"type":"endRoom"}', false],
    ['{"type":"endRoom"}{}', false],
  ]) {
    assert.equal(accepted(parseBroadcasterMessage, text), expected, text);
  }
});

test('視聴者のメッセージは、型・種類・回数が正しい形だけを受理する', () => {
  for (const [text, expected] of [
    ['{"type":"reaction","counts":{"heart":1}}', true],
    ['{"type":"reaction","counts":{"heart":100,"clap":100}}', true],
    ['{"type":"reaction","counts":{"heart":1.0}}', true],
    ['{"type":["reaction"],"counts":{"heart":1}}', false],
    ['{"type":"reaction","counts":[["heart",1]]}', false],
    ['{"type":"reaction","counts":{"heart":[1]}}', false],
    ['{"type":"reaction","counts":{"heart":true}}', false],
    ['{"type":"reaction","counts":{"heart":null}}', false],
    ['{"type":"reaction","counts":"heart"}', false],
  ]) {
    assert.equal(accepted(parseReactionMessage, text), expected, text);
  }
});

test('視聴者のメッセージの知らない名前は、その項目だけを捨てる', () => {
  for (const [counts, expected] of [
    ['{"heart":1,"🔥":2,"like":3}', { heart: 1, '🔥': 2 }],
    ['{"__proto__":1,"constructor":1}', {}],
  ]) {
    assert.deepEqual(parseReactionMessage(Buffer.from(`{"type":"reaction","counts":${counts}}`)), expected, counts);
  }
});

test('受け付ける絵文字は、重複の無い絵文字1文字だけで、Mac アプリでも通る', () => {
  const groups = require('../src/viewer/emoji.js');
  const emojis = groups.flatMap(([, items]) => items.map(([emoji]) => emoji));
  assert.equal(groups.length, 7);
  assert.equal(emojis.length, 64);
  assert.equal(EMOJIS.size, 64);
  for (const emoji of emojis) assert.match(emoji, /^\p{RGI_Emoji}$/v);
});
