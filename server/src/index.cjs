const { loadConfig } = require('./config.cjs');
const { createRelayServer } = require('./server.cjs');

async function main() {
  // 設定を読んで待ち受ける
  const config = loadConfig(process.env);
  const server = createRelayServer(config);
  const address = await server.listen();
  console.log(`中継サーバーを起動しました: port=${address.port} origin=${config.allowedOrigin} trustFlyClientIp=${config.trustFlyClientIp}`);

  // 停止の合図を受けたら接続を閉じて終了する
  let stopping = false;
  const stop = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    console.log('中継サーバーを停止します');
    server.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((error) => {
  // 設定の誤りの文は値を含まない。ほかの例外は種類だけ出す
  console.error(`起動に失敗しました: ${error.name === 'ConfigError' ? error.message : error.code || error.name}`);
  process.exit(1);
});
