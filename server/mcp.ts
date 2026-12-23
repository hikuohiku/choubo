// エージェント向けの MCP ツール。スキーマは schema.ts、処理は service.ts と reports.ts にある。
import { readFileSync } from 'node:fs'
import { z } from '@hono/zod-openapi'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import * as reports from './reports.ts'
import * as S from './schema.ts'
import type { Service } from './service.ts'
import type { UploadTickets } from './uploads.ts'

/** 接続したアプリに見せる名前とアイコン。Claude は URL と SVG のアイコンを使わないので、web/public/icon.svg を 128px の PNG にして埋め込む。 */
const SERVER_INFO = {
  name: 'choubo',
  title: '帳簿',
  version: '1.0.0',
  description: '証憑を見て記帳し、帳簿と決算書用の集計を確認する',
  icons: [
    {
      src: `data:image/png;base64,${readFileSync(new URL('./icon.png', import.meta.url), 'base64')}`,
      mimeType: 'image/png',
      sizes: ['128x128'],
    },
  ],
}

const INSTRUCTIONS = `
個人事業主1人分の帳簿です。人は証憑の登録と帳簿の確認だけを行い、記帳はエージェントが行います。

## 用語
- 証憑: 領収書・請求書などの元ファイル。登録すると未処理プール（status = unprocessed）に入り、取引にひも付けるか対象外にすると出る。
- 取引: 帳簿の1行で、1つの仕訳。借方と貸方に複数の科目を書ける。証憑は0件でも複数でもよい。
- source: 取引をどこから作ったか。同じ元データから取引を二重に作らないための照合にも使う。

## 進め方
1. list_evidences（status = unprocessed）で未処理プールを見る。view_evidence で中身を読み、update_evidence で日付・金額・相手を埋める。
2. list_transactions で同じ取引を探す（金額と、前後の日付）。あれば link_evidence、なければ create_transactions で作る。
3. 明細から記帳するときは、先に check_sources で未登録の行だけに絞ってから create_transactions を呼ぶ。
4. create_transactions が similar を返したら、同じ取引を二重に記帳していないか確かめる。

## 判断
- 私用か仕事か、按分の割合など、人にしか決められないことは推測しない。list_transactions で同じ相手の過去の取引を調べ、それでも決まらなければ、会話の中でまとめて人に聞く。
- 答えを得るまで記帳しない。証憑は未処理プールに、明細の行は check_sources の未登録に残るので、後から続けられる。
- 人が決めたこと（用途や按分の割合）は、次に同じ判断ができるように摘要か証憑の note に残す。
- 帳簿に載せないと決まった明細は、取引を作ってから update_transaction の void_reason で取り消す。source が残るので、次に同じ明細を読んでも未登録として出てこない。
- 按分は1つの取引の中で行う。例: 借方 通信費 3,000・事業主貸 7,000 / 貸方 普通預金 10,000。
- 帳簿をつけ始める前の残高は、前年12月31日付の取引1件で入れる（差額は元入金）。年をまたぐ繰り越しは自動で計算するので、振替の取引は作らない。
- 消費税の区分と税額は持たない。金額はすべて税込の円で書く。
`.trim()

/** publicUrl は、エージェントに返す URL の先頭。省略すると、接続に使われたホスト名から作る。 */
export function createMcp(service: Service, tickets: UploadTickets, publicUrl?: string) {
  const build = (baseUrl: string) => {
    const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS })

    const tool = <I extends z.ZodObject, O extends z.ZodObject>(
      name: string,
      title: string,
      description: string,
      inputSchema: I,
      outputSchema: O,
      run: (input: z.output<I>) => z.input<O>,
    ) => {
      const readOnlyHint = /^(list|get|check)_/.test(name)
      server.registerTool(
        name,
        { title, description, inputSchema: inputSchema as z.ZodObject, outputSchema: outputSchema as z.ZodObject, annotations: { readOnlyHint } },
        (input) => {
          const output = run(input as z.output<I>) as Record<string, unknown>
          return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output }
        },
      )
    }

    // ---- 証憑
    tool('list_evidences', '証憑を探す', '証憑を検索する。未処理プールは status = unprocessed。', S.ListEvidences, S.EvidenceList, (q) => service.listEvidences(q))
    tool('get_evidence', '証憑の詳細を見る', '証憑の情報と、ひも付いた取引・変更履歴を取得する。', S.IdParam, S.EvidenceDetail, ({ id }) => service.getEvidenceDetail(id))
    server.registerTool(
      'view_evidence',
      {
        title: '証憑の中身を見る',
        description: '証憑の中身を画像（テキスト形式ならテキスト）で見る。PDF は page でページを選ぶ。元ファイルのダウンロード URL も返す。',
        inputSchema: S.IdParam.extend({ page: z.number().int().min(1).default(1) }),
        annotations: { readOnlyHint: true },
      },
      async ({ id, page }) => {
        const { evidence, data, preview } = await service.previewEvidence(id, page, 1600)
        const file = `${evidence.filename}（${evidence.mime_type}）\n元ファイル: ${baseUrl}/api/evidences/${id}/file`
        const text = (s: string) => ({ type: 'text' as const, text: s })
        if (preview?.jpeg) {
          return {
            content: [
              text(`証憑 #${id} ${page} / ${preview.pages} ページ\n${file}`),
              { type: 'image', data: Buffer.from(preview.jpeg).toString('base64'), mimeType: 'image/jpeg' },
            ],
          }
        }
        if (preview) return { isError: true, content: [text(`証憑 #${id} は ${preview.pages} ページまでです`)] }
        if (evidence.mime_type === 'image/webp') {
          return { content: [text(`証憑 #${id}\n${file}`), { type: 'image', data: Buffer.from(data).toString('base64'), mimeType: 'image/webp' }] }
        }
        if (evidence.mime_type.startsWith('text/')) {
          return { content: [text(`証憑 #${id}\n${file}`), text(new TextDecoder().decode(data.subarray(0, 100_000)))] }
        }
        return { content: [text(`証憑 #${id} は画像にできない形式です。元ファイルをダウンロードして確認してください。\n${file}`)] }
      },
    )
    tool(
      'create_evidence_upload',
      '証憑のアップロード URL を発行する',
      '手元のファイルを証憑として登録するための、1回だけ使えるアップロード URL を発行する（15分有効）。返された command の FILE を書き換えて実行する。画面と同じネットワークから実行する必要がある。',
      S.EvidenceMeta,
      z.object({ upload_url: z.string(), command: z.string() }),
      (meta) => {
        const upload_url = `${baseUrl}/api/uploads/${tickets.issue(meta)}`
        return { upload_url, command: `curl -sS -F 'file=@FILE' '${upload_url}'` }
      },
    )
    tool(
      'register_evidence',
      '証憑を登録する',
      'メール本文などの小さなファイル（2 MB 以下）を、内容を直接渡して証憑として登録する。手元にファイルがあるときは create_evidence_upload を使う。その URL に接続できない大きなファイルは、画面から登録するよう人に頼む。',
      S.EvidenceMeta.extend({
        filename: z.string().min(1).max(200),
        mime_type: z.string().max(100),
        content: z.string().min(1).max(3_000_000),
        encoding: z.enum(['text', 'base64']).default('text'),
      }),
      S.RegisteredEvidence,
      ({ filename, mime_type, content, encoding, ...meta }) => {
        const data = new Uint8Array(Buffer.from(content, encoding === 'text' ? 'utf8' : 'base64'))
        return service.registerEvidence({ data, filename, mimeType: mime_type }, meta, 'agent')
      },
    )
    tool(
      'update_evidence',
      '証憑の情報を書き込む',
      '証憑の日付・金額・相手・メモを書き込む。帳簿に関係のない証憑は dismissed_reason を書いて未処理プールから外す。渡した項目だけを変える。',
      S.IdParam.extend(S.UpdateEvidence.shape),
      S.Evidence,
      ({ id, ...patch }) => service.updateEvidence(id, patch, 'agent'),
    )

    // ---- 取引
    tool('list_transactions', '取引を探す', '取引を検索する（日付順）。', S.ListTransactions, S.TransactionList, (q) => service.listTransactions(q))
    tool('get_transaction', '取引の詳細を見る', '取引と、ひも付いた証憑・変更履歴を取得する。', S.IdParam, S.TransactionDetail, ({ id }) => service.getTransactionDetail(id))
    tool('check_sources', '登録済みの明細を調べる', '元データの各行が登録済みかを調べる。何も書き込まない。', S.CheckSources, S.CheckSourcesResult, ({ sources }) => service.checkSources(sources))
    tool(
      'create_transactions',
      '取引を記帳する',
      '取引をまとめて作る。同じ元データの取引が登録済みなら作らずに existing を返すので、同じ入力で何度呼んでもよい。1件が error でも残りは作る。',
      S.CreateTransactions,
      S.CreateTransactionsResult,
      ({ transactions }) => service.createTransactions(transactions, 'agent'),
    )
    tool(
      'update_transaction',
      '取引を修正する',
      '取引を修正する。void_reason で取り消しと、その取り消しもできる。渡した項目だけを変える。',
      S.IdParam.extend(S.UpdateTransaction.shape),
      S.Transaction,
      ({ id, ...patch }) => service.updateTransaction(id, patch, 'agent'),
    )
    tool('link_evidence', '証憑を取引にひも付ける', '証憑を取引にひも付ける。', S.TransactionEvidence, S.Transaction, (i) => service.linkEvidence(i, 'agent'))
    tool('unlink_evidence', '証憑のひも付けを外す', '証憑と取引のひも付けを外す。', S.TransactionEvidence, S.Transaction, (i) => service.unlinkEvidence(i, 'agent'))
    tool(
      'add_source',
      '取引に元データを追加する',
      '既存の取引に元データを追加する。証憑から作った取引を後から明細で見つけたときに使うと、その明細から二重に記帳されなくなる。取り消した取引の source は移せる。',
      S.AddSource,
      S.Transaction,
      (i) => service.addSource(i, 'agent'),
    )
    tool('remove_source', '取引から元データを外す', '取引から元データを外す。', S.RemoveSource, S.Transaction, (i) => service.removeSource(i, 'agent'))

    // ---- 勘定科目と帳簿
    tool('list_accounts', '勘定科目を見る', '勘定科目の一覧を取得する。', z.object({}), S.AccountList, () => service.listAccounts())
    tool(
      'create_account',
      '勘定科目を追加する',
      '勘定科目を追加する。経費の科目は、青色申告決算書の空欄（6行）に収まる数に抑える。',
      S.CreateAccount,
      S.Account,
      (i) => service.createAccount(i, 'agent'),
    )
    tool('get_trial_balance', '試算表を見る', '試算表を取得する。', S.TrialBalanceQuery, S.TrialBalance, (q) => reports.trialBalance(service.db, q))
    tool('get_ledger', '総勘定元帳を見る', '総勘定元帳を1科目分取得する。', S.LedgerQuery, S.Ledger, (q) => reports.ledger(service.db, q))
    tool('get_statement', '決算書用の集計を見る', '青色申告決算書に写す科目別の集計を取得する。', S.StatementQuery, S.Statement, (q) => reports.statement(service.db, q))

    return server
  }

  return createMcpHandler((ctx) => {
    if (publicUrl) return build(publicUrl)
    const request = ctx.requestInfo!
    const url = new URL(request.url)
    const proto = request.headers.get('x-forwarded-proto') ?? url.protocol.replace(':', '')
    return build(`${proto}://${request.headers.get('host') ?? url.host}`)
  })
}
