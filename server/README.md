# 中継サーバー

視聴者ページで押されたリアクションを、配信ごとに分けて Mac アプリ（VK Live Comments）へ届けるサーバーです。通信の取り決めと仕様は [../docs/spec.md](../docs/spec.md) にあります。視聴者ページの画面と Mac アプリからの接続は、別の issue で対応します。

状態はメモリだけに持ちます。**必ず 1 台で動かしてください。** 再起動すると、すべてのルームが消えます。

## 起動

Node.js 22 以上が必要です。以下はこの `server/` フォルダで実行します。

```sh
npm ci
# 接続キーを作って、この端末の環境変数にする
export BROADCASTER_KEY="$(openssl rand -hex 32)"
npm start
```

起動すると `http://localhost:8080/healthz` が `ok` を返します。

## 環境変数

| 名前 | 必須 | 既定値 | 意味 |
|---|---|---|---|
| `BROADCASTER_KEY` | 必須 | なし | 配信者の接続キー。空白を含まない半角の英数字と記号で、32〜512 文字。満たさないと起動に失敗します。`openssl rand -hex 32` で作ることをおすすめします |
| `PORT` | 任意 | `8080` | 待ち受けるポート番号 |
| `HOST` | 任意 | `0.0.0.0` | 待ち受けるアドレス |
| `ALLOWED_ORIGIN` | 任意 | `https://live.vektor-inc.co.jp` | 視聴者の接続を許可するオリジン（完全一致）。視聴者向け URL の先頭にも使います。末尾の `/` は付けません |
| `TRUST_FLY_CLIENT_IP` | 任意 | `false` | `true` にすると、Fly.io が付ける `Fly-Client-IP` ヘッダーを接続元として使います。Fly.io の外では `true` にしないでください |

### `TRUST_FLY_CLIENT_IP` が `false` のときの影響

サーバーは接続してきた相手のアドレスを接続元とみなします。Fly.io では中継役のアドレスになり、視聴者と配信者を区別できません。

- **全視聴者が、5 秒に 10 回の連打制限を共有します。** 実際の配信には向きません
- 接続元ごとの接続数の上限はかけません。全体の接続数の上限と、接続キーの 32 文字以上という条件は有効です

接続数などの上限値は [../docs/spec.md](../docs/spec.md) にあります。

## テスト

```sh
npm ci
npm test
```

実際に WebSocket をつないで確かめます。30 分・12 時間などは、時計を差し替えて進めます。

## Fly.io への配置

Fly.io のアカウント作成と `flyctl`（Fly.io のコマンド）の導入を済ませ、この `server/` フォルダで実行します。**この手順は、まだ実際の Fly.io で実行して確かめていません。**

1. ログインして、アプリを作ります。名前が使われていた場合は別の名前にして、`fly.toml` の `app` も同じ名前に直します。

   ```sh
   fly auth login
   fly apps create vk-live-comments-relay
   ```

2. 接続キーを登録します。`openssl rand -hex 32` で作った値を、パスワード管理ツールに控えてから入力します（Mac アプリにも同じ値を設定します）。コマンドの履歴に残らないよう、入力は画面に表示されない形で受け取ります。

   ```sh
   read -rs RELAY_KEY
   printf 'BROADCASTER_KEY=%s\n' "$RELAY_KEY" | fly secrets import --stage
   unset RELAY_KEY
   ```

3. 下の「配置のたびに行う手順」で配置します。

### 公開する入口（運用の条件）

- 外部へ公開する入口は、`fly.toml` の `[http_service]` だけにします。Node.js のポート（`PORT`）を、直接インターネットへ公開しないでください（`fly.toml` に `[[services]]` などの入口を足さないでください）。
- Fly.io 以外のサーバーへ置く場合も、HTTPS の中継役（リバースプロキシ）の後ろに置き、Node.js のポートは中継役からだけ届くようにしてください。

通信の暗号化と接続の受け付けを中継役に任せる前提の作りのためです。

### 配置のたびに行う手順

配置の方式は `immediate`（今あるマシンをその場で入れ替える）です。新旧が同時に動かない代わりに、配置の間は接続が切れ、ルームも消えます。**配信していない時間に行ってください。**

1. 配置の前に、台数を確かめます。最初の配置は 0 台、2 回目以降は 1 台であることを確認します。

   ```sh
   fly status
   ```

2. 2 台以上あった場合は、1 台に戻して、もう一度確かめます。

   ```sh
   fly scale count 1
   fly status
   ```

3. 配置します。`--ha=false` を付けないと、マシンが 0 台からの配置で 2 台作られます。

   ```sh
   fly deploy --ha=false
   ```

4. 配置の後に、台数が 1 台であることと、稼働していることを確かめます。配置は稼働確認の成功を待たずに完了します。

   ```sh
   fly status
   curl https://vk-live-comments-relay.fly.dev/healthz
   ```

`fly.toml` には台数の上限を固定する設定が無いため、`fly scale count` で 2 以上を指定したり、ほかの地域へマシンを追加したりしないでください。

### 独自ドメインの設定

1. ドメインをアプリに登録します。

   ```sh
   fly certs add live.vektor-inc.co.jp
   ```

2. アプリに割り当てられている IP アドレスを確かめます。

   ```sh
   fly ips list
   ```

3. 次のどちらかの方法で、DNS にレコードを登録します。登録する値は `fly certs setup live.vektor-inc.co.jp` でも確認できます。

   - **`A` と `AAAA` を使う場合**: `fly ips list` に IPv4 が無ければ `fly ips allocate-v4 --shared`、IPv6 が無ければ `fly ips allocate-v6` を実行します。表示された IPv4 を `A` レコードに、IPv6 を `AAAA` レコードに登録します。
   - **`CNAME` を使う場合**: `fly certs setup` が表示する、アプリ固有の `.fly.dev` のホスト名を登録します。同じ名前の `A` / `AAAA` レコードは登録しません。

4. 証明書が発行されたことを確かめます。

   ```sh
   fly certs check live.vektor-inc.co.jp
   curl https://live.vektor-inc.co.jp/healthz
   ```

### 接続元の確認（公開前に必ず行う）

Fly.io の公式ドキュメントは `Fly-Client-IP` を「Fly の中継役から見た接続元の IP アドレス」と説明していますが、視聴者が自分で書いた同名のヘッダーを必ず上書きするとは明記していません。そのため `fly.toml` は `false` にしてあります。次の確認で `OK` が出た場合だけ `true` で使います。

1. `fly.toml` の `TRUST_FLY_CLIENT_IP` を `"true"` に直して、「配置のたびに行う手順」で配置します。
2. 配信していない時間に、次を実行します。接続先は `https://` だけを受け付けます。

   ```sh
   read -rs BROADCASTER_KEY && export BROADCASTER_KEY
   node scripts/check-client-ip.cjs https://live.vektor-inc.co.jp
   echo "終了コード: $?"
   unset BROADCASTER_KEY
   ```

   このスクリプトは、配信者の接続を 2 回行い、それぞれ違う偽の `Fly-Client-IP`（文書用のアドレス）を付けます。サーバーが認証の応答で伝える接続元を見て判定します。ルームは作りません。

3. 結果に応じて次を行います。
   - `OK`（終了コード 0）: `true` のまま使います。
   - `NG`（終了コード 1）: `false` に戻して配置し直します。
   - `判定不能`（終了コード 2）: 表示された理由を確かめます。`TRUST_FLY_CLIENT_IP=true` で配置していない場合は、手順 1 からやり直します。それ以外は実行し直し、`OK` にならなければ `false` に戻して配置し直します。

`false` のままでは全視聴者が 5 秒に 10 回を共有するため、実際の配信には使えません。`NG` や `判定不能` が続く場合は公開を見合わせてください。内容を公開の issue に書かず、リポジトリの管理者へ非公開で伝えてください（接続キーは送らないでください）。サーバー側で接続元を取る方法の変更が必要です。

この確認は 1 台の端末から行うため、視聴者ごとに接続元が分かれて数えられることまでは確かめません。公開前に、別々の回線の 2 台から連打して、それぞれ届くことも確かめてください。

### 接続キーの変更

手順 2 のコマンドから `--stage` を外して実行します。マシンが再起動し、開いているルームは消えます。
