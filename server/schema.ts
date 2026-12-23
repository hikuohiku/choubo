// 画面向け API と MCP ツールが共有する入出力の定義。
import { z } from '@hono/zod-openapi'
import { ACCOUNT_TYPES } from './accounts.ts'

const id = z.number().int().positive()
const date = z.iso.date().describe('YYYY-MM-DD')
const yen = z.number().int().min(0).max(1e12)
const text = (max = 1000) => z.string().trim().min(1).max(max)

// クエリ文字列でも MCP の JSON でも受け取れる数値
const queryInt = z.coerce.number<number | string>().int()
const paging = {
  limit: queryInt.min(1).max(500).default(100),
  offset: queryInt.min(0).default(0),
}
const amountRange = {
  amount_min: queryInt.optional().describe('金額の下限（円）'),
  amount_max: queryInt.optional().describe('金額の上限（円）'),
}
const dateRange = {
  date_from: date.optional().describe('この日以降'),
  date_to: date.optional().describe('この日以前'),
}

export const IdParam = z.object({ id: queryInt.positive() })

export const Actor = z.enum(['human', 'agent'])
export type Actor = z.infer<typeof Actor>

export const HistoryEntry = z
  .object({
    id,
    at: z.string(),
    actor: Actor.describe('human = 人、agent = エージェント'),
    entity: z.string(),
    entity_id: z.string(),
    action: z.string(),
    before: z.unknown(),
    after: z.unknown(),
  })
  .openapi('HistoryEntry')
export type HistoryEntry = z.infer<typeof HistoryEntry>

export const HistoryQuery = z.object(paging)
export const HistoryList = z.object({ items: z.array(HistoryEntry), total: z.number() })

// ---- 勘定科目

export const Account = z
  .object({
    name: text(50),
    type: z.enum(ACCOUNT_TYPES).describe('asset = 資産、liability = 負債、equity = 事業主勘定、revenue = 収入、expense = 経費'),
    statement_line: z.string().describe('青色申告決算書で集計する行'),
  })
  .openapi('Account')
export type Account = z.infer<typeof Account>
export const AccountList = z.object({ items: z.array(Account) })
export const CreateAccount = z.object({
  name: text(50),
  type: z.enum(['asset', 'liability', 'revenue', 'expense']),
  statement_line: text(50)
    .optional()
    .describe('青色申告決算書で集計する行。経費・資産・負債は省略すると科目名のまま空欄の行に、収入は売上（収入）金額に集計する'),
})

// ---- 証憑

const evidenceFields = {
  date: date.nullable().describe('証憑に書かれた取引日。登録するときに入れる。複数の取引が載った明細は、期間の末日'),
  amount: yen.nullable().describe('証憑に書かれた税込合計（円）。登録するときに入れる。複数の取引が載った明細は、帳簿にひも付ける行の合計額。外貨の証憑は円換算額を入れ、外貨額は note に書く'),
  counterparty: text(200).nullable().describe('証憑の発行者（取引の相手）。登録するときに入れる'),
  note: text().nullable().describe('人が決めた理由（用途、按分、同席者など）と外貨額を書く欄。取引番号や作業メモは書かない'),
}

export const Evidence = z
  .object({
    id,
    filename: z.string(),
    mime_type: z.string(),
    size: z.number(),
    sha256: z.string(),
    ...evidenceFields,
    status: z
      .enum(['unprocessed', 'linked', 'dismissed'])
      .describe('unprocessed = 未処理プール、linked = 取引にひも付け済み、dismissed = 帳簿の対象外'),
    dismissed_reason: z.string().nullable(),
    transaction_ids: z.array(id),
    registered_by: Actor,
    created_at: z.string(),
  })
  .openapi('Evidence')
export type Evidence = z.infer<typeof Evidence>

export const ListEvidences = z.object({
  status: z.enum(['unprocessed', 'linked', 'dismissed', 'all']).default('all').describe('未処理プールだけを見るときは unprocessed'),
  ...dateRange,
  ...amountRange,
  counterparty: z.string().optional().describe('相手（部分一致）'),
  text: z.string().optional().describe('相手・メモ・ファイル名（部分一致）'),
  ...paging,
})
export const EvidenceList = z.object({ items: z.array(Evidence), total: z.number() })

export const EvidenceMeta = z.object(evidenceFields).partial()
export type EvidenceMeta = z.infer<typeof EvidenceMeta>
export const UpdateEvidence = EvidenceMeta.extend({
  dismissed_reason: text(200).nullable().optional().describe('帳簿の対象外にする理由。null で未処理プールに戻す'),
})
export const UploadEvidence = z.object({
  file: z.instanceof(File).openapi({ type: 'string', format: 'binary' }),
})
export const RegisteredEvidence = z.object({
  evidence: Evidence,
  duplicate: z.boolean().describe('同じ内容のファイルが登録済みで、その証憑を返したとき true'),
})

// ---- 取引

export const Leg = z.object({ account: z.string().describe('勘定科目名'), amount: yen.min(1) }).openapi('Leg')
export type Leg = z.infer<typeof Leg>
const legs = z.array(Leg).min(1).max(50)

const sourceFields = {
  kind: z
    .string()
    .regex(/^[a-z0-9_-]{1,50}$/)
    .describe('元データの種類。マネーフォワードの明細は moneyforward、決算整理や開始残高のように元データがないものは manual。ほかは英小文字の識別子を決め、同じ種類には必ず同じ値を使う'),
  external_id: text(200).optional().describe('元データ側の ID。あれば必ず渡す'),
  date: date.optional().describe('元データの日付'),
  amount: z.number().int().optional().describe('元データの金額（円）。元データの表記どおり、支出は負、収入は正'),
  description: text().optional().describe('元データの内容。加工せずそのまま'),
  occurrence: z.number().int().min(1).default(1).describe('日付・金額・内容がすべて同じ行が複数あるとき、その何番目か'),
  detail: z.record(z.string(), z.unknown()).optional().describe('保有金融機関など、残しておきたい元データの項目'),
}
export const SourceInput = z
  .object(sourceFields)
  .refine((s) => s.external_id !== undefined || (s.date !== undefined && s.amount !== undefined && s.description !== undefined), {
    message: 'external_id か、date・amount・description の3つが必要です',
  })
export type SourceInput = z.infer<typeof SourceInput>
export const Source = z.object({ id, ...sourceFields, occurrence: z.number() }).openapi('Source')
export type Source = z.infer<typeof Source>

const transactionFields = {
  date: date.describe('取引日 YYYY-MM-DD'),
  description: text().describe('摘要。何に払ったか（何で受け取ったか）だけを短く書く。例: クラウドサーバー 月額'),
  counterparty: text(200).nullable().describe('取引の相手'),
  note: text().nullable().describe('メモ。按分の割合と根拠、値引きの内訳、経由した決済サービスなど、摘要に書かない補足'),
  debit: legs.describe('借方。貸方と合計が一致すること'),
  credit: legs.describe('貸方。借方と合計が一致すること'),
}

export const Transaction = z
  .object({
    id,
    ...transactionFields,
    amount: z.number().describe('借方合計（＝貸方合計）'),
    void_reason: z.string().nullable().describe('取り消した理由。取り消した取引は集計に入らない'),
    evidence_ids: z.array(id),
    sources: z.array(Source),
    created_by: Actor,
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi('Transaction')
export type Transaction = z.infer<typeof Transaction>

export const ListTransactions = z.object({
  status: z.enum(['active', 'voided', 'all']).default('active').describe('active = 有効、voided = 取り消し済み'),
  evidence: z.enum(['with', 'without', 'any']).default('any').describe('証憑の有無'),
  ...dateRange,
  ...amountRange,
  counterparty: z.string().optional().describe('相手（部分一致）'),
  account: z.string().optional().describe('勘定科目名'),
  text: z.string().optional().describe('摘要・相手・メモ（部分一致）'),
  ...paging,
})
export const TransactionList = z.object({ items: z.array(Transaction), total: z.number() })

export const CreateTransaction = z.object({
  ...transactionFields,
  counterparty: transactionFields.counterparty.optional(),
  note: transactionFields.note.optional(),
  evidence_ids: z.array(id).max(50).default([]).describe('ひも付ける証憑'),
  sources: z
    .array(SourceInput)
    .max(10)
    .default([])
    .describe('どこから作ったか。カード引き落としのように、1つの取引が複数の明細行に現れるときは全部渡す。証憑だけから作るときは省略する'),
})
export type CreateTransaction = z.infer<typeof CreateTransaction>
export const CreateTransactions = z.object({ transactions: z.array(CreateTransaction).min(1).max(100) })
export const CreateTransactionsResult = z.object({
  results: z
    .array(
      z.object({
        status: z.enum(['created', 'existing', 'error']).describe('existing = 同じ元データの取引が登録済みで、何も作らなかった'),
        transaction: Transaction.optional(),
        similar: z
          .array(z.object({ id, date, description: z.string(), counterparty: z.string().nullable() }))
          .optional()
          .describe('同額で日付が前後7日以内の別の取引。同じ取引なら片方を取り消し、残した方に source と証憑を移す'),
        error: z.string().optional(),
      }),
    )
    .describe('入力と同じ順'),
})
export type CreateTransactionsResult = z.infer<typeof CreateTransactionsResult>

export const UpdateTransaction = z
  .object(transactionFields)
  .partial()
  .extend({
    void_reason: text(200).nullable().optional().describe('取引を取り消す理由（私用だった、重複など）。null で取り消しを戻す'),
  })

export const TransactionEvidence = z.object({ transaction_id: id, evidence_id: id })
export const AddSource = z.object({ transaction_id: id, source: SourceInput })
export const RemoveSource = z.object({ transaction_id: id, source_id: id })

export const CheckSources = z.object({ sources: z.array(SourceInput).min(1).max(500) })
export const CheckSourcesResult = z.object({
  results: z
    .array(z.object({ transaction_id: id.nullable().describe('null なら未登録'), voided: z.boolean() }))
    .describe('入力と同じ順'),
  known_kinds: z.array(z.string()).describe('これまでに使われた kind'),
})

// ---- 詳細

export const EvidenceDetail = z.object({
  evidence: Evidence,
  transactions: z.array(Transaction),
  history: z.array(HistoryEntry),
})
export const TransactionDetail = z.object({
  transaction: Transaction,
  evidences: z.array(Evidence),
  history: z.array(HistoryEntry),
})

// ---- 帳簿

const period = { date_from: date.describe('期間の初日'), date_to: date.describe('期間の末日。date_from と同じ年') }
const signed = z.number().describe('円。借方残がプラス、貸方残がマイナス')

export const TrialBalanceQuery = z.object(period)
export const TrialBalance = z
  .object({
    ...period,
    rows: z.array(
      z.object({
        account: z.string(),
        type: z.enum(ACCOUNT_TYPES),
        opening: signed,
        debit: z.number(),
        credit: z.number(),
        closing: signed,
      }),
    ),
    total_debit: z.number(),
    total_credit: z.number(),
  })
  .openapi('TrialBalance')
export type TrialBalance = z.infer<typeof TrialBalance>

export const LedgerQuery = z.object({ account: z.string().describe('勘定科目名'), ...period })
export const Ledger = z
  .object({
    account: z.string(),
    type: z.enum(ACCOUNT_TYPES),
    ...period,
    opening: signed,
    rows: z.array(
      z.object({
        transaction_id: id,
        date,
        description: z.string(),
        counterparty: z.string().nullable(),
        counter_account: z.string().describe('相手勘定科目。複数あるときは諸口'),
        debit: z.number(),
        credit: z.number(),
        balance: signed,
      }),
    ),
    closing: signed,
  })
  .openapi('Ledger')
export type Ledger = z.infer<typeof Ledger>

export const StatementQuery = z.object({ year: queryInt.min(2000).max(2100) })
const balanceRow = z.object({ label: z.string(), opening: z.number().nullable(), closing: z.number().nullable() })
export const Statement = z
  .object({
    year: z.number(),
    income: z
      .array(
        z.object({
          no: z.number().nullable().describe('損益計算書の行番号。null は空欄の行に収まらなかった科目'),
          label: z.string(),
          amount: z.number(),
        }),
      )
      .describe('損益計算書。青色申告特別控除額（44）と所得金額（45）は確定申告書等作成コーナーで計算する'),
    monthly: z.array(z.object({ month: z.number(), sales: z.number(), purchases: z.number() })),
    household: z.number().describe('家事消費等'),
    misc_income: z.number().describe('雑収入'),
    assets: z.array(balanceRow),
    liabilities: z.array(balanceRow).describe('負債・資本の部'),
    unprocessed_evidence_count: z.number(),
  })
  .openapi('Statement')
export type Statement = z.infer<typeof Statement>

// ---- 年の固定

export const YearLock = z
  .object({ locked_through_year: z.number().int().min(2000).max(2100).nullable().describe('この年以前の取引を変更できない。null は固定なし') })
  .openapi('YearLock')

export const ErrorBody = z.object({ error: z.string() }).openapi('Error')
