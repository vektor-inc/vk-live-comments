// 受け付けの上限。値を変えるときは docs/spec.md の表もそろえる
const DEFAULT_LIMITS = {
  // 視聴者の接続（全体／接続元ごと）。会場の Wi-Fi から100人規模でつないでも余る値にする
  maxViewers: 1000,
  maxViewersPerSource: 300,
  // 切断の完了を待つ接続の数（認証済みの配信者は数えない）。超える分はすぐに打ち切る
  maxClosing: 200,
  // 視聴者の接続ごとの受信通数（一度に受ける数と、1秒ごとの回復数）
  messageBurst: 40,
  messagesPerSecond: 5,
  // 視聴者へ送る直近の一覧（履歴）を、250ms の期間ごとに送り始める量（全体／ルームごと）
  historyBytesPerWindow: 256 * 1024,
  historyRoomBytesPerWindow: 64 * 1024,
  // 1通を分割して受け取る数
  maxFragments: 8,
  // 認証失敗のログをまとめる期間
  authFailureLogWindowMs: 60 * 1000,
  // HTTP 要求を受け取り終えるまでと、切断の完了を待つ時間
  requestTimeoutMs: 10 * 1000,
  closeTimeoutMs: 5 * 1000,
  // WebSocket になる前を含む TCP 接続の数。視聴者と切断待ちの上限を引いた残りが、配信者（切断待ちを含む）と受付の余裕になる
  // 値を変えるときは fly.toml の http_service.concurrency もそろえる
  maxTcpConnections: 1500,
};

module.exports = { DEFAULT_LIMITS };
