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
| `BROADCASTER_KEY` | 必須 | なし | 配信者の接続キー。未設定・空なら起動に失敗します。前後に空白の無い 512 文字以内 |
| `PORT` | 任意 | `8080` | 待ち受けるポート番号 |
| `HOST` | 任意 | `0.0.0.0` | 待ち受けるアドレス |
| `ALLOWED_ORIGIN` | 任意 | `https://live.vektor-inc.co.jp` | 視聴者の接続を許可するオリジン（完全一致）。視聴者向け URL の先頭にも使います。末尾の `/` は付けません |
| `TRUST_FLY_CLIENT_IP` | 任意 | `false` | `true` にすると、Fly.io が付ける `Fly-Client-IP` ヘッダーを接続元として使います。Fly.io の外では `true` にしないでください |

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

3. 配置します。`--ha=false` を付けないと、最初の配置でマシンが 2 台作られます。

   ```sh
   fly deploy --ha=false
   ```

4. 台数を 1 台にして、確かめます。

   ```sh
   fly scale count 1
   fly status
   ```

### 台数を 1 台に保つ

`fly.toml` には、台数の上限を固定する設定がありません。次を守ってください。

- 配置のあとは `fly status` で、マシンが 1 台だけかを確かめる
- 2 台以上あれば `fly scale count 1` を実行する
- `fly scale count` で 2 以上を指定しない。ほかの地域へマシンを追加しない
- マシンを 0 台にしたあとに配置するときは、もう一度 `--ha=false` を付ける

配置の方式は `immediate`（今あるマシンをその場で入れ替える）にしています。新旧が同時に動かない代わりに、配置の間は接続が切れ、ルームも消えます。**配信中は配置しないでください。** また、稼働確認の成功を待たずに配置が完了するため、配置後に `/healthz` を確かめてください。

### 独自ドメインの設定

1. ドメインをアプリに登録します。

   ```sh
   fly certs add live.vektor-inc.co.jp
   ```

2. 表示された内容に従って、DNS に `A` と `AAAA` のレコード、または `CNAME` のレコードを登録します。必要な値は次のコマンドでも確認できます。アドレスが割り当てられていない場合は `fly ips allocate` を実行します。

   ```sh
   fly certs setup live.vektor-inc.co.jp
   ```

3. 証明書が発行されたことを確かめます。

   ```sh
   fly certs check live.vektor-inc.co.jp
   curl https://live.vektor-inc.co.jp/healthz
   ```

### 配置後の確認（接続元の偽装）

Fly.io の公式ドキュメントは `Fly-Client-IP` を「Fly の中継役から見た接続元の IP アドレス」と説明していますが、視聴者が自分で書いた同名のヘッダーを必ず上書きするとは明記していません。配信していない時間に、次のコマンドで確かめてください。

```sh
read -rs BROADCASTER_KEY && export BROADCASTER_KEY
node scripts/check-client-ip.cjs https://live.vektor-inc.co.jp
unset BROADCASTER_KEY
```

`NG` と表示された場合は、`fly.toml` の `TRUST_FLY_CLIENT_IP` を `false` にして配置し直してください。ただしその場合は、多くの視聴者が同じ接続元として数えられ、全体で 5 秒に 10 回までになります。司（開発担当）に相談してください。

### 接続キーの変更

手順 2 のコマンドから `--stage` を外して実行します。マシンが再起動し、開いているルームは消えます。
