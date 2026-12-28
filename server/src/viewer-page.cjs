const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { REACTIONS } = require('./protocol.cjs');

// SNS などが付けるクエリは読み捨てる（中身は使わず、記録もしない）
const ROOM_PAGE = /^\/r\/[A-Za-z0-9_-]{22}(?:\?|$)/;
const DIRECTORY = path.join(__dirname, 'viewer');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};
// 前の版のページが、版の無い URL で読むスクリプト
const PREVIOUS_SCRIPTS = ['connection.js', 'sender.js', 'view-state.js', 'view.js', 'main.js'];
// 配信する資産はこの一覧だけ
const ASSETS = [
  'viewer.css',
  'connection.js',
  'sender.js',
  'view-state.js',
  'view.js',
  'chat-list.js',
  'emoji.js',
  'picker.js',
  'main.js',
  ...REACTIONS.map((name) => `reactions/${name}.svg`),
];

/**
 * 視聴者ページと資産を、起動時に読み込んだ固定の一覧から返す。リクエストのパスからファイルは探さない。
 *
 * @param {string} allowedOrigin 視聴者ページのオリジン。
 * @return {{handle: Function}} handle は、視聴者ページの要求に応えた場合だけ true を返す。
 */
function createViewerPage(allowedOrigin) {
  // 'self' で WebSocket を許可しないブラウザがあるため、同じオリジンの ws / wss も書く
  const socketOrigin = allowedOrigin.replace(/^http/, 'ws');
  const headers = {
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' https://ggpht.com https://*.ggpht.com https://googleusercontent.com https://*.googleusercontent.com",
      `connect-src 'self' ${socketOrigin}`,
      'frame-src https://www.youtube-nocookie.com',
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    // YouTube の埋め込みは Referer が必要。ルーム ID を含むパスは外部へ渡さない
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Robots-Tag': 'noindex',
    Connection: 'close',
  };

  function load(body, file, cacheControl) {
    return { body, headers: { ...headers, 'Content-Type': TYPES[path.extname(file)], 'Cache-Control': cacheControl } };
  }
  const read = (file) => fs.readFileSync(path.join(DIRECTORY, file));

  // 資産の URL には内容から作る版を入れ、更新後のページが、ブラウザに残った前の版の資産を読まないようにする
  const files = ASSETS.map((file) => [file, read(file)]);
  const digest = crypto.createHash('sha256');
  for (const [file, body] of files) digest.update(`${file}\0${body.length}\0`).update(body);
  const prefix = `/assets/${digest.digest('hex').slice(0, 16)}/`;

  // 版の合わない資産を読もうとしたページを扱うスクリプトだけは、版の無い固定の URL にする
  const guard = '/assets/guard.js';
  const html = read('index.html').toString('utf8').replaceAll('"/assets/', `"${prefix}`).replace(`"${prefix}guard.js"`, `"${guard}"`);
  const page = load(Buffer.from(html), 'index.html', 'no-store');
  const assets = new Map(files.map(([file, body]) => [`${prefix}${file}`, load(body, file, 'public, max-age=300')]));
  assets.set(guard, load(read('guard.js'), 'guard.js', 'no-store'));
  // 版の無い URL を読む前の版のページには、読み込み直すスクリプトを返す。どれか1つを取得すれば読み直せる
  const reload = load(read('reload.js'), 'reload.js', 'no-store');
  for (const file of PREVIOUS_SCRIPTS) assets.set(`/assets/${file}`, reload);

  return {
    handle(request, response) {
      if (request.method !== 'GET') {
        return false;
      }
      const found = ROOM_PAGE.test(request.url) ? page : assets.get(request.url);
      if (!found) {
        return false;
      }
      response.writeHead(200, { ...found.headers, 'Content-Length': found.body.length });
      response.end(found.body);
      return true;
    },
  };
}

module.exports = { createViewerPage };
