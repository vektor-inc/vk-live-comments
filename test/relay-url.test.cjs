const { test } = require('node:test');
const assert = require('node:assert/strict');
const { relayUrlOptions, parseRelayUrl, validViewerUrl, validBroadcasterKey } = require('../src/relay-url.cjs');

test('https と wss の URL を、配信者の接続先にする', () => {
  assert.deepEqual(parseRelayUrl(' https://relay.example.com/ '), { url: 'https://relay.example.com', endpoint: 'wss://relay.example.com/ws/broadcaster', origin: 'https://relay.example.com' });
  assert.deepEqual(parseRelayUrl('wss://relay.example.com:8443'), { url: 'wss://relay.example.com:8443', endpoint: 'wss://relay.example.com:8443/ws/broadcaster', origin: 'https://relay.example.com:8443' });
});

test('平文・ユーザー情報・クエリ・ハッシュ・パス付きの URL を拒否する', () => {
  for (const bad of [
    'http://relay.example.com', 'ws://relay.example.com', 'ftp://relay.example.com', 'relay.example.com', 'https:relay.example.com', 'javascript:alert(1)',
    'https://user:pass@relay.example.com', 'https://user@relay.example.com', 'https://@relay.example.com',
    'https://relay.example.com?key=1', 'https://relay.example.com?', 'https://relay.example.com/#a', 'https://relay.example.com#',
    'https://relay.example.com/path', 'https://relay.example.com\\path', 'https://', '', null, 123,
  ]) assert.equal(parseRelayUrl(bad), null, String(bad));
});

test('通常の起動ではループバックの ws も拒否し、--smoke-test のときだけ許す', () => {
  const normal = relayUrlOptions(['electron', '.']);
  const smoke = relayUrlOptions(['electron', '.', '--smoke-test']);
  for (const url of ['ws://127.0.0.1:8080', 'ws://localhost:8080', 'ws://[::1]:8080']) {
    assert.equal(parseRelayUrl(url, normal), null);
    assert.equal(parseRelayUrl(url), null);
    assert.ok(parseRelayUrl(url, smoke));
  }
  for (const url of ['ws://192.168.0.2:8080', 'ws://127.0.0.1.example.com', 'http://127.0.0.1:8080']) assert.equal(parseRelayUrl(url, smoke), null);
});

test('視聴者向け URL は https の、その部屋の URL だけを受け付ける', () => {
  assert.equal(validViewerUrl('https://live.example.com/r/abc', 'abc'), true);
  for (const bad of ['http://live.example.com/r/abc', 'https://live.example.com/r/other', 'https://u@live.example.com/r/abc', 'https://live.example.com/r/abc?x=1', 'file:///r/abc', null]) {
    assert.equal(validViewerUrl(bad, 'abc'), false, String(bad));
  }
});

test('接続キーは空白を含まない ASCII の 32〜512 文字だけを受け付ける', () => {
  assert.equal(validBroadcasterKey('a'.repeat(32)), true);
  for (const bad of ['a'.repeat(31), 'a'.repeat(513), `${'a'.repeat(32)} b`, `${'a'.repeat(32)}\n`, 'あ'.repeat(32), null]) assert.equal(validBroadcasterKey(bad), false);
});
