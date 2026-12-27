const assert = require('node:assert/strict');
const test = require('node:test');
const { parseBroadcasterMessage, parseReactionMessage } = require('../src/protocol.cjs');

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
