const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { defaultStream, validStream } = require('./chat-stream.cjs');
const { defaultLayout, validLayout } = require('./comment-layout.cjs');

function validDelay(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 300;
}

const effects = ['none', 'fade', 'slide-up', 'slide-left'];
const writes = new Map();
const { defaultColor, validColor } = require('./color-theme.js');

function loadPreferences(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { outputMode: value.outputMode === 'obs' ? 'obs' : 'desktop', accentColor: validColor(value.accentColor) ? value.accentColor.toLowerCase() : defaultColor, reviewSeconds: validDelay(value.reviewSeconds) ? value.reviewSeconds : 10, entranceEffect: effects.includes(value.entranceEffect) ? value.entranceEffect : 'none', chatStream: validStream(value.chatStream) ? value.chatStream : { ...defaultStream }, commentLayout: validLayout(value.commentLayout) ? value.commentLayout : { ...defaultLayout }, reactionsEnabled: value.reactionsEnabled !== false };
  } catch { return { outputMode: 'desktop', accentColor: defaultColor, reviewSeconds: 10, entranceEffect: 'none', chatStream: { ...defaultStream }, commentLayout: { ...defaultLayout }, reactionsEnabled: true }; }
}

function loadOutputMode(file) { return loadPreferences(file).outputMode; }
async function saveOutputMode(file, mode) {
  if (!['desktop', 'obs'].includes(mode)) throw new Error('表示方法を選び直してください。');
  await savePreferences(file, { outputMode: mode });
}

function loadColor(file) { return loadPreferences(file).accentColor; }
async function saveColor(file, color) {
  if (!validColor(color)) throw new Error('色は # と6桁のカラーコードで指定してください。');
  await savePreferences(file, { accentColor: color.toLowerCase() });
}

function loadDelay(file) { return loadPreferences(file).reviewSeconds; }
function loadEffect(file) { return loadPreferences(file).entranceEffect; }
function loadStream(file) { return loadPreferences(file).chatStream; }
function loadLayout(file) { return loadPreferences(file).commentLayout; }
function loadReactionsEnabled(file) { return loadPreferences(file).reactionsEnabled; }

async function writePreferences(file, patch) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fsp.writeFile(temporary, JSON.stringify({ ...loadPreferences(file), ...patch }), { mode: 0o600, flag: 'wx' });
    await fsp.rename(temporary, file);
  } catch { throw new Error('表示設定を保存できませんでした。もう一度お試しください。'); }
  finally { await fsp.rm(temporary, { force: true }); }
}

function savePreferences(file, patch) {
  // 待ち時間とエフェクトを同時に変えても、もう一方の設定を上書きしない。
  const job = (writes.get(file) || Promise.resolve()).catch(() => {}).then(() => writePreferences(file, patch));
  writes.set(file, job);
  return job.finally(() => { if (writes.get(file) === job) writes.delete(file); });
}

async function saveDelay(file, seconds) {
  if (!validDelay(seconds)) throw new Error('待ち時間は0〜300秒の整数で入力してください。');
  await savePreferences(file, { reviewSeconds: seconds });
}

async function saveEffect(file, effect) {
  if (!effects.includes(effect)) throw new Error('表示エフェクトを選び直してください。');
  await savePreferences(file, { entranceEffect: effect });
}

async function saveStream(file, settings) {
  if (!validStream(settings)) throw new Error('ストリームの件数・位置・文字サイズを確認してください。');
  const { enabled, count, position, fontSize } = settings;
  await savePreferences(file, { chatStream: { enabled, count, position, fontSize } });
}

async function saveLayout(file, layout) {
  if (!validLayout(layout)) throw new Error('コメントが画面内に収まる位置と幅に調整してください。');
  const { left, bottom, width } = layout;
  await savePreferences(file, { commentLayout: { left, bottom, width } });
}

async function saveReactionsEnabled(file, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('リアクションの表示を選び直してください。');
  await savePreferences(file, { reactionsEnabled: enabled });
}

module.exports = { loadReactionsEnabled, saveReactionsEnabled, loadOutputMode, saveOutputMode, loadColor, saveColor, validDelay, loadDelay, saveDelay, loadEffect, saveEffect, loadStream, saveStream, loadLayout, saveLayout };
