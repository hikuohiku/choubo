# choubo

個人事業主1人用の会計管理システム。人は証憑の登録と帳簿の確認だけを行い、記帳はエージェントが行う。税金の計算はせず、青色申告決算書（一般用）に写す金額を集計する。

## 構成

| 面 | 使う人 | 入口 |
|---|---|---|
| 画面 | 人（スマホ・パソコン） | `/` |
| 画面向け API | 画面 | `/api`（OpenAPI 仕様は `/api/openapi.json`） |
| MCP サーバー | エージェント | `/mcp`（Streamable HTTP、Bearer トークン） |

画面と画面向け API には認証がない。Tailscale / WireGuard の内側だけに公開すること。インターネットに公開してよいのは、トークンで認証する `/mcp` と、1回だけ使える URL で証憑を受け取る `/api/uploads/` だけ。

API と MCP は、同じスキーマ（`server/schema.ts`）と処理（`server/service.ts`、`server/reports.ts`）を使う。

## 動かす

Node.js 24 が必要。

```sh
npm ci
cp .env.example .env   # MCP_TOKEN に openssl rand -hex 32 の値を入れる
npm run build          # 画面
npm run dev            # http://localhost:8080
```

画面を編集するときは、別の端末で `npm run dev:web` も動かし、表示された URL を開く。

```sh
npm run check   # 型検査
npm test
```

## エージェントをつなぐ

```sh
claude mcp add --transport http choubo https://choubo.<tailnet>.ts.net/mcp \
  --header "Authorization: Bearer $MCP_TOKEN"
```

記帳の進め方と判断の基準は、MCP サーバーが接続時に渡す（`server/mcp.ts` の `INSTRUCTIONS`）。

## データ

`DATA_DIR` に全部ある。

- `db.sqlite3`: 証憑の情報、取引、変更履歴
- `evidences/`: 証憑の元ファイル。ファイル名は内容の SHA-256 で、読み出すたびに照合する

証憑・取引・変更履歴は削除できない（DB のトリガーで禁止）。不要な証憑は対象外にし、誤った取引は取り消す。

復元するときはコンテナを止め、`db.sqlite3-wal` と `db.sqlite3-shm` を消してから、バックアップの `db.sqlite3` と `evidences/` を置く。

## 帳簿の決まり

- 金額は税込の円。消費税の区分と税額は持たない。
- つけ始める前の残高は、前年12月31日付の取引で入れる。年をまたぐ繰り越しと元入金への振り替えは集計時に計算するので、振替の取引は作らない。
- 年を固定すると、その年以前の取引を変更できなくなる。証憑のひも付けはできる。固定と解除は画面だけで行う。
- 決算書の行は令和8年分以降用の[様式](https://www.nta.go.jp/taxes/shiraberu/shinkoku/yoshiki/01/shinkokusho/pdf/r08/10.pdf)に合わせている。様式が変わったら `server/accounts.ts` を直す。

## 配備

`v` で始まるタグを push すると、CI が `ghcr.io/hikuohiku/choubo` にイメージを公開する。

- ポートは 8080、データの置き場は `/data`（永続ボリューム）。
- SQLite を1プロセスで使うので、同時に2つ以上動かさない。
- `MCP_TOKEN` を環境変数で渡す。
- Claude のコネクタのようにインターネットから接続するエージェントを使うときは、`/mcp` と `/api/uploads` だけを別のホスト名で公開し、画面の URL（例: `https://choubo.<tailnet>.ts.net`）を `PUBLIC_URL` で渡す。エージェントに返す元ファイルの URL に使う。アップロード URL は、エージェントが接続に使ったホスト名で作る。
- 画面の撮影と金額のコピーは、HTTPS で開いたときに使える。

## ライセンス

MIT。
