// 受け付けの上限。値を変えるときは docs/spec.md の表もそろえる
const DEFAULT_LIMITS = {
  // 視聴者の接続（全体／接続元ごと）。会場の Wi-Fi から100人規模でつないでも余る値にする
  maxViewers: 1000,
  maxViewersPerSource: 300,
  // 認証待ちの配信者の接続（全体／接続元ごと）
  maxPendingAuth: 50,
  maxPendingAuthPerSource: 5,
  // 認証済みの配信者を除く、接続ごとの受信通数（一度に受ける数と、1秒ごとの回復数）
  messageBurst: 40,
  messagesPerSecond: 5,
  // 認証待ちの枠が埋まったとき、入れ替えの対象にするまでの時間
  pendingAuthGraceMs: 1000,
  // 1通を分割して受け取る数
  maxFragments: 8,
  // 認証失敗のログをまとめる期間
  authFailureLogWindowMs: 60 * 1000,
  // HTTP 要求を受け取り終えるまでと、切断を始めてから打ち切るまでの時間
  requestTimeoutMs: 10 * 1000,
  closeTimeoutMs: 5 * 1000,
  // WebSocket になる前を含む TCP 接続の数
  maxTcpConnections: 1500,
};

module.exports = { DEFAULT_LIMITS };
