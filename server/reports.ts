// 帳簿の集計。残高は借方残をプラス、貸方残をマイナスで持つ。
import type { DatabaseSync } from 'node:sqlite'
import type { z } from '@hono/zod-openapi'
import * as A from './accounts.ts'
import type * as S from './schema.ts'
import { AppError } from './service.ts'

type Period = { date_from: string; date_to: string }
type AccountSum = S.Account & { debit: number; credit: number }

function requireSameYear({ date_from, date_to }: Period) {
  if (date_from.slice(0, 4) !== date_to.slice(0, 4)) throw new AppError(400, '期間は同じ年の中で指定してください')
  if (date_from > date_to) throw new AppError(400, '期間の初日が末日より後になっています')
}

/** 有効な取引を、期間 [from, to) の科目ごとに合計する。 */
function sums(db: DatabaseSync, from: string, to: string): AccountSum[] {
  return db
    .prepare(
      `SELECT a.name, a.type, a.statement_line,
         coalesce(sum(l.amount) FILTER (WHERE l.side = 'debit'), 0) AS debit,
         coalesce(sum(l.amount) FILTER (WHERE l.side = 'credit'), 0) AS credit
       FROM accounts a
       LEFT JOIN (SELECT legs.* FROM legs JOIN transactions t ON t.id = legs.transaction_id
                  WHERE t.void_reason IS NULL AND t.date >= ? AND t.date < ?) l ON l.account = a.name
       GROUP BY a.name ORDER BY a.sort`,
    )
    .all(from, to) as AccountSum[]
}

/**
 * date の前日時点の残高。
 * 個人事業では年が変わると、収入・経費・事業主貸・事業主借が元入金に振り替わって0から始まる。
 * その振替は取引として記帳せず、ここで計算する。
 */
function openingBalances(db: DatabaseSync, date: string): Map<string, number> {
  const yearStart = `${date.slice(0, 4)}-01-01`
  const balances = new Map<string, number>()
  let carriedToCapital = 0
  for (const a of sums(db, '0000', yearStart)) {
    if (a.type === 'asset' || a.type === 'liability') balances.set(a.name, a.debit - a.credit)
    else carriedToCapital += a.debit - a.credit
  }
  balances.set(A.CAPITAL, carriedToCapital)
  for (const a of sums(db, yearStart, date)) balances.set(a.name, (balances.get(a.name) ?? 0) + a.debit - a.credit)
  return balances
}

const dayAfter = (date: string) => new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10)

export function trialBalance(db: DatabaseSync, period: Period): S.TrialBalance {
  requireSameYear(period)
  const opening = openingBalances(db, period.date_from)
  const rows = sums(db, period.date_from, dayAfter(period.date_to))
    .map((a) => {
      const open = opening.get(a.name) ?? 0
      return { account: a.name, type: a.type, opening: open, debit: a.debit, credit: a.credit, closing: open + a.debit - a.credit }
    })
    .filter((r) => r.opening || r.debit || r.credit)
  return {
    ...period,
    rows,
    total_debit: rows.reduce((t, r) => t + r.debit, 0),
    total_credit: rows.reduce((t, r) => t + r.credit, 0),
  }
}

export function ledger(db: DatabaseSync, { account, ...period }: Period & { account: string }): S.Ledger {
  requireSameYear(period)
  const found = db.prepare('SELECT type FROM accounts WHERE name = ?').get(account) as { type: A.AccountType } | undefined
  if (!found) throw new AppError(404, `勘定科目「${account}」はありません`)
  const opening = openingBalances(db, period.date_from).get(account) ?? 0
  const legs = db
    .prepare(
      `SELECT t.id AS transaction_id, t.date, t.description, t.counterparty,
         (SELECT CASE count(DISTINCT o.account) WHEN 1 THEN min(o.account) ELSE '諸口' END
          FROM legs o WHERE o.transaction_id = t.id AND o.side <> l.side) AS counter_account,
         CASE l.side WHEN 'debit' THEN l.amount ELSE 0 END AS debit,
         CASE l.side WHEN 'credit' THEN l.amount ELSE 0 END AS credit
       FROM legs l JOIN transactions t ON t.id = l.transaction_id
       WHERE l.account = ? AND t.void_reason IS NULL AND t.date BETWEEN ? AND ?
       ORDER BY t.date, t.id, l.side DESC, l.position`,
    )
    .all(account, period.date_from, period.date_to) as Omit<S.Ledger['rows'][number], 'balance'>[]
  let balance = opening
  const rows = legs.map((l) => ({ ...l, balance: (balance += l.debit - l.credit) }))
  return { account, type: found.type, ...period, opening, rows, closing: balance }
}

/** 青色申告決算書（一般用）の損益計算書・月別の売上と仕入・貸借対照表に写す金額を集計する。 */
export function statement(db: DatabaseSync, { year }: z.output<typeof S.StatementQuery>): S.Statement {
  const start = `${year}-01-01`
  const end = `${year + 1}-01-01`
  const yearSums = sums(db, start, end)
  const net = (a: AccountSum) => (a.type === 'revenue' ? a.credit - a.debit : a.debit - a.credit)
  const lineOf = (rows: AccountSum[], ...lines: string[]) =>
    rows.filter((a) => lines.includes(a.statement_line)).reduce((t, a) => t + net(a), 0)

  // 損益計算書
  const line = (label: string) => lineOf(yearSums, label)
  const sales = lineOf(yearSums, ...A.REVENUE_LINES)
  const openingStock = line(A.OPENING_STOCK)
  const purchases = line(A.PURCHASES)
  const closingStock = -line(A.CLOSING_STOCK)
  const cost = openingStock + purchases - closingStock
  const printed = new Set<string>([
    A.OPENING_STOCK, A.PURCHASES, A.CLOSING_STOCK, A.FAMILY_SALARY, A.ALLOWANCE_PROVISION,
    ...A.EXPENSE_LINES.map(([, label]) => label),
  ])
  const custom = [...new Set(yearSums.filter((a) => a.type === 'expense' && !printed.has(a.statement_line)).map((a) => a.statement_line))]
    .map((label) => ({ label, amount: line(label) }))
    .filter((r) => r.amount)
    .map((r, i) => ({ no: A.BLANK_EXPENSE_LINES[i] ?? null, ...r }))
  const expenses = [...A.EXPENSE_LINES.map(([no, label]) => ({ no, label, amount: line(label) })), ...custom]
    .sort((a, b) => (a.no ?? 30.5) - (b.no ?? 30.5))
  const expenseTotal = expenses.reduce((t, r) => t + r.amount, 0)
  const reversal = line(A.ALLOWANCE_REVERSAL)
  const familySalary = line(A.FAMILY_SALARY)
  const provision = line(A.ALLOWANCE_PROVISION)
  const income = sales - cost - expenseTotal + reversal - familySalary - provision

  // 月別売上（収入）金額及び仕入金額
  const monthly = Array.from({ length: 12 }, (_, i) => {
    const first = (m: number) => (m > 12 ? end : `${year}-${String(m).padStart(2, '0')}-01`)
    const rows = sums(db, first(i + 1), first(i + 2))
    return { month: i + 1, sales: lineOf(rows, A.SALES), purchases: lineOf(rows, A.PURCHASES) }
  })

  // 貸借対照表
  const opening = openingBalances(db, start)
  const balanceRows = (type: A.AccountType, printedLines: string[], sign: 1 | -1) => {
    const accounts = yearSums.filter((a) => a.type === type)
    return [...new Set([...printedLines, ...accounts.map((a) => a.statement_line)])]
      .map((label) => {
        const own = accounts.filter((a) => a.statement_line === label)
        const open = own.reduce((t, a) => t + sign * (opening.get(a.name) ?? 0), 0)
        return { label, opening: open, closing: open + own.reduce((t, a) => t + sign * (a.debit - a.credit), 0) }
      })
      .filter((r) => printedLines.includes(r.label) || r.opening || r.closing)
  }
  const movement = (name: string) => {
    const a = yearSums.find((r) => r.name === name)!
    return a.debit - a.credit
  }
  const capital = -opening.get(A.CAPITAL)!
  const withTotal = (rows: S.Statement['assets']) => [
    ...rows,
    {
      label: '合計',
      opening: rows.reduce((t, r) => t + (r.opening ?? 0), 0),
      closing: rows.reduce((t, r) => t + (r.closing ?? 0), 0),
    },
  ]
  const count = (sql: string) => Number(db.prepare(sql).get()!.n)

  return {
    year,
    income: [
      { no: 1, label: '売上（収入）金額（雑収入を含む）', amount: sales },
      { no: 2, label: A.OPENING_STOCK, amount: openingStock },
      { no: 3, label: A.PURCHASES, amount: purchases },
      { no: 4, label: '小計（②＋③）', amount: openingStock + purchases },
      { no: 5, label: A.CLOSING_STOCK, amount: closingStock },
      { no: 6, label: '差引原価（④－⑤）', amount: cost },
      { no: 7, label: '差引金額（①－⑥）', amount: sales - cost },
      ...expenses,
      { no: 32, label: '経費 計', amount: expenseTotal },
      { no: 33, label: '差引金額（⑦－㉜）', amount: sales - cost - expenseTotal },
      { no: 34, label: A.ALLOWANCE_REVERSAL, amount: reversal },
      { no: 37, label: '繰戻額等 計', amount: reversal },
      { no: 38, label: A.FAMILY_SALARY, amount: familySalary },
      { no: 39, label: A.ALLOWANCE_PROVISION, amount: provision },
      { no: 42, label: '繰入額等 計', amount: familySalary + provision },
      { no: 43, label: '青色申告特別控除前の所得金額（㉝＋㊲－㊷）', amount: income },
    ],
    monthly,
    household: line(A.HOUSEHOLD),
    misc_income: line(A.MISC_INCOME),
    assets: withTotal([
      ...balanceRows('asset', A.ASSET_LINES, 1),
      { label: A.OWNER_DRAWINGS, opening: null, closing: movement(A.OWNER_DRAWINGS) },
    ]),
    liabilities: withTotal([
      ...balanceRows('liability', A.LIABILITY_LINES, -1),
      { label: A.OWNER_CONTRIBUTIONS, opening: null, closing: -movement(A.OWNER_CONTRIBUTIONS) },
      { label: A.CAPITAL, opening: capital, closing: capital - movement(A.CAPITAL) },
      { label: '青色申告特別控除前の所得金額', opening: null, closing: income },
    ]),
    unprocessed_evidence_count: count(
      `SELECT count(*) AS n FROM evidences e WHERE dismissed_reason IS NULL AND NOT EXISTS (
         SELECT 1 FROM evidence_links l JOIN transactions t ON t.id = l.transaction_id
         WHERE l.evidence_id = e.id AND t.void_reason IS NULL)`,
    ),
  }
}
