import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openDatabase } from '../server/db.ts'
import { ledger, statement, trialBalance } from '../server/reports.ts'
import { CreateTransactions, ListEvidences, ListTransactions, SourceInput } from '../server/schema.ts'
import { Service } from '../server/service.ts'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'choubo-'))
  return new Service(openDatabase(dir), dir)
}
type Input = (typeof CreateTransactions)['_input']['transactions'][number]
const create = (s: Service, ...transactions: Input[]) =>
  s.createTransactions(CreateTransactions.parse({ transactions }).transactions, 'agent').results
const simple = (date: string, debit: string, credit: string, amount: number, extra: Partial<Input> = {}): Input => ({
  date,
  description: `${debit}/${credit}`,
  debit: [{ account: debit, amount }],
  credit: [{ account: credit, amount }],
  sources: [{ kind: 'manual', date, amount, description: `${debit}/${credit}` }],
  ...extra,
})
const upload = (s: Service, content: string) =>
  s.registerEvidence({ data: new TextEncoder().encode(content), filename: 'a.txt', mimeType: 'text/plain' }, {}, 'human')
const pool = (s: Service) => s.listEvidences(ListEvidences.parse({ status: 'unprocessed' })).items.map((e) => e.id)

test('貸借が一致しない取引と、存在しない科目の取引は作らない', () => {
  const s = setup()
  const [unbalanced, unknown, good] = create(
    s,
    { ...simple('2026-01-05', '通信費', '普通預金', 100), credit: [{ account: '普通預金', amount: 99 }] },
    simple('2026-01-05', '存在しない科目', '普通預金', 100),
    simple('2026-01-05', '通信費', '普通預金', 100),
  )
  assert.match(unbalanced!.error!, /一致しません/)
  assert.match(unknown!.error!, /存在しない科目/)
  assert.equal(good!.status, 'created')
  assert.equal(good!.transaction!.id, s.listTransactions({ status: 'all', evidence: 'any', limit: 10, offset: 0 }).items[0]!.id)
})

test('同じ元データからは取引を一度しか作らない', () => {
  const s = setup()
  const row = { kind: 'moneyforward', date: '2026-01-05', amount: -3980, description: 'ＡＭＡＺＯＮ  CO JP' }
  const tx = (...sources: Input['sources'][]) => simple('2026-01-05', '消耗品費', '未払金', 3980, { sources: sources.flat() as never })
  const [first, again, spelledDifferently] = create(s, tx([row]), tx([row]), tx([{ ...row, description: 'amazon co jp' }]))
  assert.deepEqual([first, again, spelledDifferently].map((r) => r!.status), ['created', 'existing', 'existing'])

  // 1回目は ID なし、2回目は ID ありで読んだ場合
  assert.equal(create(s, tx([{ ...row, external_id: 'mf-1' }]))[0]!.status, 'existing')
  // 日付・金額・内容が同じ別の行
  const [second] = create(s, tx([{ ...row, occurrence: 2 }]))
  assert.equal(second!.status, 'created')
  assert.deepEqual(second!.similar!.map((t) => t.id), [first!.transaction!.id])

  // ID が違えば、内容が同じでも別の行
  const byId = (external_id: string) => tx([{ ...row, date: '2026-02-01', external_id }])
  assert.deepEqual(create(s, byId('a'), byId('b'), byId('a')).map((r) => r.status), ['created', 'created', 'existing'])
  // 1回目は ID あり、2回目は ID なしで読んだ場合
  assert.equal(create(s, tx([{ ...row, date: '2026-02-01' }]))[0]!.status, 'existing')

  // 取り消した取引も作り直さない
  s.updateTransaction(first!.transaction!.id, { void_reason: '私用' }, 'agent')
  const [reread] = create(s, tx([row]))
  assert.equal(reread!.status, 'existing')
  assert.equal(reread!.transaction!.void_reason, '私用')
})

test('証憑から作った取引に明細を足すと、その明細からは作られない', () => {
  const s = setup()
  const { evidence } = upload(s, 'receipt')
  const [r] = create(s, simple('2026-03-01', '新聞', '未払金', 1, { sources: [] }))
  assert.equal(r!.status, 'error', '元データも証憑もない取引は作れない')

  const input = simple('2026-03-01', '消耗品費', '未払金', 500, { evidence_ids: [evidence.id], sources: [] })
  const [created, again] = create(s, input, input)
  assert.deepEqual([created!.status, again!.status], ['created', 'existing'])

  const row = { kind: 'moneyforward', date: '2026-03-03', amount: -500, description: 'SHOP' }
  const id = created!.transaction!.id
  s.addSource({ transaction_id: id, source: SourceInput.parse(row) }, 'agent')
  assert.equal(create(s, simple('2026-03-03', '消耗品費', '未払金', 500, { sources: [row] }))[0]!.transaction!.id, id)
  assert.deepEqual(s.checkSources([SourceInput.parse(row)]), {
    results: [{ transaction_id: id, voided: false }],
    known_kinds: ['moneyforward'],
  })

  // 別の有効な取引には付けられないが、取り消した取引からは移せる
  const other = create(s, simple('2026-03-03', '消耗品費', '現金', 500))[0]!.transaction!.id
  assert.throws(() => s.addSource({ transaction_id: other, source: SourceInput.parse(row) }, 'agent'), /登録済み/)
  s.updateTransaction(id, { void_reason: '重複' }, 'agent')
  assert.equal(s.addSource({ transaction_id: other, source: SourceInput.parse(row) }, 'agent').sources.length, 2)
})

test('証憑は取引にひも付くか対象外になるまで未処理プールに残る', () => {
  const s = setup()
  const { evidence } = upload(s, 'a')
  assert.equal(upload(s, 'a').duplicate, true, '同じファイルは二重に登録されない')
  assert.deepEqual(pool(s), [evidence.id])

  const id = create(s, simple('2026-04-01', '通信費', '現金', 10, { evidence_ids: [evidence.id] }))[0]!.transaction!.id
  assert.deepEqual(pool(s), [])
  assert.throws(() => s.updateEvidence(evidence.id, { dismissed_reason: '不要' }, 'agent'), /ひも付いている/)

  s.updateTransaction(id, { void_reason: '誤り' }, 'agent')
  assert.deepEqual(pool(s), [evidence.id], '取引を取り消すとプールに戻る')
  s.updateTransaction(id, { void_reason: null }, 'agent')
  assert.deepEqual(pool(s), [])
  s.unlinkEvidence({ transaction_id: id, evidence_id: evidence.id }, 'agent')
  s.updateEvidence(evidence.id, { dismissed_reason: '私用' }, 'agent')
  assert.deepEqual(pool(s), [])
  s.linkEvidence({ transaction_id: id, evidence_id: evidence.id }, 'agent')
  assert.equal(s.getEvidence(evidence.id).dismissed_reason, null)
})

test('証憑を日付・金額・相手で検索できる', () => {
  const s = setup()
  const { evidence } = upload(s, 'a')
  upload(s, 'b')
  s.updateEvidence(evidence.id, { date: '2026-05-10', amount: 1200, counterparty: 'ｱﾏｿﾞﾝ ジャパン' }, 'agent')
  const find = (q: object) => s.listEvidences(ListEvidences.parse(q)).items.map((e) => e.id)
  assert.deepEqual(find({ date_from: '2026-05-01', date_to: '2026-05-31', amount_min: '1000', amount_max: '1200', counterparty: 'アマゾン' }), [evidence.id])
  assert.deepEqual(find({ amount_max: '1199' }), [])
  assert.deepEqual(find({ counterparty: '%' }), [])
})

test('取引のメモは、作成と修正で書けて検索でも見つかる', () => {
  const s = setup()
  const [a, b] = create(s, { ...simple('2026-01-05', '通信費', '普通預金', 100), note: '事業割合50%' }, simple('2026-01-06', '通信費', '普通預金', 200))
  assert.deepEqual([a!.transaction!.note, b!.transaction!.note], ['事業割合50%', null])
  s.updateTransaction(b!.transaction!.id, { note: '定価300円' }, 'agent')
  const find = (text: string) => s.listTransactions(ListTransactions.parse({ text })).items.map((t) => t.amount)
  assert.deepEqual([find('５０％'), find('定価')], [[100], [200]])
})

test('変更履歴に誰が何を変えたかが残り、履歴と元ファイルは書き換えられない', () => {
  const s = setup()
  const id = create(s, simple('2026-01-05', '通信費', '普通預金', 100))[0]!.transaction!.id
  s.updateTransaction(id, { description: '回線', debit: [{ account: '通信費', amount: 100 }] }, 'agent')
  s.updateTransaction(id, { description: '回線' }, 'agent')
  const { history } = s.getTransactionDetail(id)
  assert.deepEqual(history.map((h) => [h.actor, h.action]), [['agent', 'update'], ['agent', 'create']])
  assert.deepEqual([history[0]!.before, history[0]!.after], [{ description: '通信費/普通預金' }, { description: '回線' }])

  upload(s, 'a')
  for (const sql of [
    'DELETE FROM history',
    "UPDATE history SET actor = 'human'",
    "UPDATE evidences SET sha256 = 'x'",
    'DELETE FROM evidences',
    'DELETE FROM transactions',
  ]) assert.throws(() => s.db.exec(sql), /できません|書き換えられません/, sql)
})

test('固定した年の帳簿は変更できない', () => {
  const s = setup()
  const id = create(s, simple('2026-12-31', '通信費', '普通預金', 100))[0]!.transaction!.id
  const next = create(s, simple('2027-01-01', '通信費', '普通預金', 100))[0]!.transaction!.id
  s.setYearLock({ locked_through_year: 2026 }, 'human')
  assert.match(create(s, simple('2026-06-01', '通信費', '現金', 1))[0]!.error!, /固定/)
  assert.throws(() => s.updateTransaction(id, { date: '2027-01-02' }, 'agent'), /固定/)
  assert.throws(() => s.updateTransaction(id, { void_reason: '誤り' }, 'agent'), /固定/)
  assert.throws(() => s.updateTransaction(next, { date: '2026-12-31' }, 'agent'), /固定/)
  s.setYearLock({ locked_through_year: null }, 'human')
  assert.equal(s.updateTransaction(id, { description: 'x' }, 'agent').description, 'x')
})

test('決算書の集計と、年をまたぐ繰り越し', () => {
  const s = setup()
  const account = s.createAccount({ name: '支払手数料', type: 'expense' }, 'agent')
  assert.equal(account.statement_line, '支払手数料')
  create(
    s,
    // 開始残高
    { ...simple('2025-12-31', '普通預金', '元入金', 1), debit: [{ account: '普通預金', amount: 1000 }], credit: [{ account: '未払金', amount: 300 }, { account: '元入金', amount: 700 }] },
    simple('2026-02-01', '売掛金', '売上高', 5000),
    // 源泉徴収された入金
    { ...simple('2026-03-01', '普通預金', '売掛金', 2), debit: [{ account: '普通預金', amount: 4500 }, { account: '事業主貸', amount: 500 }], credit: [{ account: '売掛金', amount: 5000 }] },
    simple('2026-03-02', '普通預金', '雑収入', 20),
    // 按分
    { ...simple('2026-04-01', '通信費', '普通預金', 3), debit: [{ account: '通信費', amount: 300 }, { account: '事業主貸', amount: 700 }], credit: [{ account: '普通預金', amount: 1000 }] },
    simple('2026-05-01', '支払手数料', '事業主借', 40),
    simple('2026-06-01', '仕入高', '現金', 60),
    simple('2026-12-31', '棚卸資産', '期末商品棚卸高', 10),
    simple('2027-01-10', '通信費', '普通預金', 5),
  )
  const st = statement(s.db, { year: 2026 })
  const amount = (no: number) => st.income.find((r) => r.no === no)!.amount
  assert.deepEqual([1, 3, 5, 6, 7, 12, 32, 43].map(amount), [5020, 60, 10, 50, 4970, 300, 340, 4630])
  assert.deepEqual(st.income.find((r) => r.no === 25), { no: 25, label: '支払手数料', amount: 40 })
  assert.deepEqual([st.monthly[1]!.sales, st.monthly[5]!.purchases, st.misc_income], [5000, 60, 20])
  const total = (rows: typeof st.assets) => rows.at(-1)!
  assert.deepEqual(total(st.assets), { label: '合計', opening: 1000, closing: 5670 })
  assert.deepEqual(total(st.liabilities), total(st.assets), '貸借対照表の左右が一致する')
  assert.deepEqual(st.liabilities.find((r) => r.label === '元入金'), { label: '元入金', opening: 700, closing: 700 })

  // 翌年の元入金 = 元入金 + 所得 + 事業主借 − 事業主貸
  const next = statement(s.db, { year: 2027 })
  assert.equal(next.liabilities.find((r) => r.label === '元入金')!.opening, 700 + 4630 + 40 - 1200)
  assert.deepEqual(total(next.liabilities), total(next.assets))

  const tb = trialBalance(s.db, { date_from: '2026-04-01', date_to: '2026-12-31' })
  assert.equal(tb.total_debit, tb.total_credit)
  assert.equal(tb.rows.reduce((t, r) => t + r.opening, 0), 0)
  assert.equal(tb.rows.reduce((t, r) => t + r.closing, 0), 0)
  const l = ledger(s.db, { account: '普通預金', date_from: '2026-04-01', date_to: '2026-12-31' })
  assert.deepEqual([l.opening, l.rows[0]!.counter_account, l.rows[0]!.balance, l.closing], [5520, '諸口', 4520, 4520])
  assert.equal(ledger(s.db, { account: '事業主貸', date_from: '2027-01-01', date_to: '2027-12-31' }).opening, 0)
})
