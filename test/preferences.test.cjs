const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { loadOutputMode, saveOutputMode, loadColor, saveColor, loadDelay, saveDelay, loadEffect, saveEffect, loadStream, saveStream, loadLayout, saveLayout } = require('../src/preferences.cjs');

test('待ち時間を保存・復元し、破損した設定では初期値を使う', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-preferences-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'preferences.json');
  assert.equal(loadDelay(file), 10);
  await saveDelay(file, 30);
  assert.equal(loadDelay(file), 30);
  await assert.rejects(saveDelay(file, -1), /0〜300/);
  assert.equal(loadDelay(file), 30);
  await fs.writeFile(file, 'broken');
  assert.equal(loadDelay(file), 10);
});

test('待ち時間とエフェクトを同時保存しても両方を復元できる', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-preferences-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'preferences.json');
  const stream = { enabled: true, count: 3, position: 'bottom-right', fontSize: 28 };
  const layout = { left: 30, bottom: 8, width: 60 };
  await Promise.all([saveDelay(file, 30), saveEffect(file, 'slide-left'), saveStream(file, stream), saveLayout(file, layout), saveColor(file, '#9040DF'), saveOutputMode(file, 'obs')]);
  assert.equal(loadDelay(file), 30);
  assert.equal(loadEffect(file), 'slide-left');
  assert.equal(loadColor(file), '#9040df');
  assert.equal(loadOutputMode(file), 'obs');
  assert.deepEqual(loadStream(file), stream);
  assert.deepEqual(loadLayout(file), layout);
  await saveDelay(file, 15);
  assert.equal(loadEffect(file), 'slide-left');
  assert.equal(loadColor(file), '#9040df');
  assert.equal(loadOutputMode(file), 'obs');
  assert.deepEqual(loadStream(file), stream);
  assert.deepEqual(loadLayout(file), layout);
  await assert.rejects(saveEffect(file, 'invalid'), /選び直し/);
  assert.equal(loadEffect(file), 'slide-left');
  assert.equal(loadColor(file), '#9040df');
  assert.equal(loadOutputMode(file), 'obs');
});

 test('基本色は検証して保存し、未設定・破損値は初期色に戻す', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-color-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'preferences.json');
  assert.equal(loadColor(file), '#96e7c5');
  await saveColor(file, '#4080ef');
  for (const value of ['red', '#abc', '#ffffff;background:red', null, 123]) await assert.rejects(saveColor(file, value));
  assert.equal(loadColor(file), '#4080ef');
  await fs.writeFile(file, JSON.stringify({ accentColor: '#xyzxyz' }));
  assert.equal(loadColor(file), '#96e7c5');
});

test('表示方法は未設定で画面共有用となり、不正な値を保存しない', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-output-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'preferences.json');
  assert.equal(loadOutputMode(file), 'desktop');
  await saveOutputMode(file, 'obs');
  await assert.rejects(saveOutputMode(file, 'unknown'));
  assert.equal(loadOutputMode(file), 'obs');
  await fs.writeFile(file, JSON.stringify({ outputMode: 'unknown' }));
  assert.equal(loadOutputMode(file), 'desktop');
});
