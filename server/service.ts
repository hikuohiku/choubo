import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { z } from '@hono/zod-openapi'
import { SALES } from './accounts.ts'
import { norm } from './db.ts'
import { readFile, renderPage, renderTextThumbnail, saveFile, sniffMimeType } from './files.ts'
import type * as S from './schema.ts'
import { textKind } from './text.ts'

/** 利用者（人・エージェント）に理由を伝えるエラー。 */
export class AppError extends Error {
  readonly status: 400 | 404 | 409
  constructor(status: 400 | 404 | 409, message: string) {
    super(message)
    this.status = status
  }
}

type Row = Record<string, SQLInputValue>
type Out<T extends z.ZodType> = z.output<T>

const EVIDENCES = `(
  SELECT e.*,
    CASE
      WHEN EXISTS (SELECT 1 FROM evidence_links l JOIN transactions t ON t.id = l.transaction_id
                   WHERE l.evidence_id = e.id AND t.void_reason IS NULL) THEN 'linked'
      WHEN e.dismissed_reason IS NOT NULL THEN 'dismissed'
      ELSE 'unprocessed'
    END AS status,
    (SELECT json_group_array(l.transaction_id) FROM evidence_links l JOIN transactions t ON t.id = l.transaction_id
     WHERE l.evidence_id = e.id AND t.void_reason IS NULL) AS transaction_ids
  FROM evidences e
)`

const TRANSACTIONS = `(
  SELECT t.*,
    (SELECT sum(amount) FROM legs WHERE transaction_id = t.id AND side = 'debit') AS amount,
    (SELECT json_group_array(json_object('side', side, 'account', account, 'amount', amount) ORDER BY position)
     FROM legs WHERE transaction_id = t.id) AS legs,
    (SELECT json_group_array(evidence_id) FROM evidence_links WHERE transaction_id = t.id) AS evidence_ids
  FROM transactions t
)`

/** 指定された条件だけを AND でつなぐ。 */
class Where {
  private parts: string[] = []
  private params: SQLInputValue[] = []
  add(sql: string, ...values: (SQLInputValue | undefined)[]) {
    if (values.some((v) => v === undefined || v === '')) return this
    this.parts.push(sql)
    this.params.push(...(values as SQLInputValue[]))
    return this
  }
  contains(columns: string[], value: string | undefined) {
    if (!value) return this
    return this.add(`(${columns.map((c) => `instr(norm(${c}), norm(?)) > 0`).join(' OR ')})`, ...columns.map(() => value))
  }
  select(db: DatabaseSync, from: string, order: string, page: { limit: number; offset: number }) {
    const where = this.parts.length ? `WHERE ${this.parts.join(' AND ')}` : ''
    const { total } = db.prepare(`SELECT count(*) AS total FROM ${from} ${where}`).get(...this.params) as { total: number }
    const rows = db
      .prepare(`SELECT * FROM ${from} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...this.params, page.limit, page.offset) as Row[]
    return { rows, total }
  }
}

const json = <T>(value: unknown): T => JSON.parse(value as string) as T
const now = () => new Date().toISOString()

/** undefined でなく、現在の値と異なる項目だけを取り出す。 */
function changes(current: object, patch: object) {
  const before: Row = {}
  const after: Row = {}
  for (const [key, value] of Object.entries(patch)) {
    const old = (current as Row)[key]
    if (value === undefined || JSON.stringify(old) === JSON.stringify(value)) continue
    before[key] = old ?? null
    after[key] = value
  }
  return Object.keys(after).length ? { before, after } : undefined
}

export class Service {
  readonly db: DatabaseSync
  private readonly dataDir: string

  constructor(db: DatabaseSync, dataDir: string) {
    this.db = db
    this.dataDir = dataDir
  }

  // ---- 共通

  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  private run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params)
  }

  private update(table: 'evidences' | 'transactions', id: number, values: Row) {
    const keys = Object.keys(values)
    if (!keys.length) return
    this.run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...Object.values(values), id)
  }

  private record(actor: S.Actor, entity: string, entityId: number | string, action: string, before: unknown, after: unknown) {
    this.run(
      'INSERT INTO history (at, actor, entity, entity_id, action, before, after) VALUES (?, ?, ?, ?, ?, ?, ?)',
      now(),
      actor,
      entity,
      String(entityId),
      action,
      before === null ? null : JSON.stringify(before),
      after === null ? null : JSON.stringify(after),
    )
  }

  private toHistory = (r: Row) =>
    ({ ...r, before: r.before ? json(r.before) : null, after: r.after ? json(r.after) : null }) as unknown as S.HistoryEntry

  listHistory(q: Out<typeof S.HistoryQuery>) {
    const { rows, total } = new Where().select(this.db, 'history', 'id DESC', q)
    return { items: rows.map(this.toHistory), total }
  }

  private historyOf(entity: string, id: number) {
    const rows = this.db.prepare('SELECT * FROM history WHERE entity = ? AND entity_id = ? ORDER BY id DESC').all(entity, String(id))
    return (rows as Row[]).map(this.toHistory)
  }

  // ---- 勘定科目

  listAccounts() {
    const items = this.db.prepare('SELECT name, type, statement_line FROM accounts ORDER BY sort').all()
    return { items: items.map((r) => ({ ...r })) as S.Account[] }
  }

  createAccount(input: Out<typeof S.CreateAccount>, actor: S.Actor): S.Account {
    const account = { ...input, statement_line: input.statement_line ?? (input.type === 'revenue' ? SALES : input.name) }
    return this.atomic(() => {
      const lines = this.db.prepare('SELECT DISTINCT statement_line FROM accounts WHERE type = ?').all(input.type)
      if (input.type === 'revenue' && !lines.some((l) => l.statement_line === account.statement_line)) {
        throw new AppError(400, `収入の statement_line は次のどれかにしてください: ${lines.map((l) => l.statement_line).join('、')}`)
      }
      if (this.db.prepare('SELECT 1 FROM accounts WHERE statement_line = ? AND type <> ?').get(account.statement_line, account.type)) {
        throw new AppError(400, `「${account.statement_line}」は別の区分の行です`)
      }
      if (this.db.prepare('SELECT 1 FROM accounts WHERE norm(name) = norm(?)').get(account.name)) {
        throw new AppError(409, `勘定科目「${account.name}」は登録済みです`)
      }
      this.run(
        'INSERT INTO accounts (name, type, statement_line, sort) SELECT ?, ?, ?, max(sort) + 1 FROM accounts',
        account.name,
        account.type,
        account.statement_line,
      )
      this.record(actor, 'account', account.name, 'create', null, account)
      return account
    })
  }

  // ---- 証憑

  private toEvidence = (r: Row) => ({ ...r, transaction_ids: json(r.transaction_ids) }) as unknown as S.Evidence

  getEvidence(id: number): S.Evidence {
    const row = this.db.prepare(`SELECT * FROM ${EVIDENCES} WHERE id = ?`).get(id) as Row | undefined
    if (!row) throw new AppError(404, `証憑 #${id} はありません`)
    return this.toEvidence(row)
  }

  getEvidenceDetail(id: number): Out<typeof S.EvidenceDetail> {
    const evidence = this.getEvidence(id)
    return {
      evidence,
      transactions: evidence.transaction_ids.map((t) => this.getTransaction(t)),
      history: this.historyOf('evidence', id),
    }
  }

  listEvidences(q: Out<typeof S.ListEvidences>) {
    const { rows, total } = new Where()
      .add('status = ?', q.status === 'all' ? undefined : q.status)
      .add('date >= ?', q.date_from)
      .add('date <= ?', q.date_to)
      .add('amount >= ?', q.amount_min)
      .add('amount <= ?', q.amount_max)
      .contains(['counterparty'], q.counterparty)
      .contains(['counterparty', 'note', 'filename'], q.text)
      .select(this.db, EVIDENCES, 'id DESC', q)
    return { items: rows.map(this.toEvidence), total }
  }

  /** 証憑を未処理プールに入れる。同じ内容のファイルが登録済みなら、その証憑を返す。 */
  registerEvidence(file: { data: Uint8Array; filename: string; mimeType: string }, meta: S.EvidenceMeta, actor: S.Actor) {
    if (!file.data.length) throw new AppError(400, 'ファイルが空です')
    const hash = saveFile(this.dataDir, file.data)
    return this.atomic(() => {
      const existing = this.db.prepare('SELECT id FROM evidences WHERE sha256 = ?').get(hash) as { id: number } | undefined
      if (existing) return { evidence: this.getEvidence(existing.id), duplicate: true }
      const values = {
        sha256: hash,
        filename: file.filename || '名称なし',
        mime_type: sniffMimeType(file.data) ?? (file.mimeType || 'application/octet-stream'),
        size: file.data.length,
        date: meta.date ?? null,
        amount: meta.amount ?? null,
        counterparty: meta.counterparty ?? null,
        note: meta.note ?? null,
      }
      const { lastInsertRowid } = this.run(
        `INSERT INTO evidences (${Object.keys(values).join(', ')}, registered_by, created_at)
         VALUES (${Object.keys(values).map(() => '?').join(', ')}, ?, ?)`,
        ...Object.values(values),
        actor,
        now(),
      )
      this.record(actor, 'evidence', Number(lastInsertRowid), 'register', null, values)
      return { evidence: this.getEvidence(Number(lastInsertRowid)), duplicate: false }
    })
  }

  updateEvidence(id: number, patch: Out<typeof S.UpdateEvidence>, actor: S.Actor): S.Evidence {
    return this.atomic(() => {
      const current = this.getEvidence(id)
      if (patch.dismissed_reason && current.status === 'linked') {
        throw new AppError(409, `証憑 #${id} は取引 #${current.transaction_ids.join('、#')} にひも付いているため、対象外にできません`)
      }
      const diff = changes(current, patch)
      if (diff) {
        this.update('evidences', id, diff.after)
        this.record(actor, 'evidence', id, 'update', diff.before, diff.after)
      }
      return this.getEvidence(id)
    })
  }

  readEvidenceFile(id: number) {
    const evidence = this.getEvidence(id)
    return { evidence, data: readFile(this.dataDir, evidence.sha256) }
  }

  async previewEvidence(id: number, page: number, maxSize: number) {
    const { evidence, data } = this.readEvidenceFile(id)
    let preview: Awaited<ReturnType<typeof renderPage>>
    try {
      preview = await renderPage(data, evidence.mime_type, page, maxSize)
    } catch {
      // 壊れたファイルやパスワード付き PDF も、描画できない形式と同じ扱いにする
    }
    return { evidence, data, preview }
  }

  /** 一覧に出す画像。描画できない形式なら undefined を返す。 */
  async thumbnailOf(id: number) {
    const { evidence, data } = this.readEvidenceFile(id)
    const kind = textKind(evidence)
    if (kind) return { pages: 1, jpeg: await renderTextThumbnail(data, kind) }
    return (await this.previewEvidence(id, 1, 400)).preview
  }

  // ---- 取引

  private toTransaction = (r: Row): S.Transaction => {
    const { legs, ...rest } = r
    const all = json<{ side: string; account: string; amount: number }[]>(legs)
    const side = (s: string) => all.filter((l) => l.side === s).map(({ account, amount }) => ({ account, amount }))
    const sources = this.db.prepare('SELECT * FROM sources WHERE transaction_id = ? ORDER BY id').all(r.id as number) as Row[]
    return {
      ...rest,
      debit: side('debit'),
      credit: side('credit'),
      evidence_ids: json(r.evidence_ids),
      sources: sources.map(({ id, kind, external_id, date, amount, description, occurrence, detail }) => ({
        id,
        kind,
        occurrence,
        ...Object.fromEntries(Object.entries({ external_id, date, amount, description }).filter(([, v]) => v !== null)),
        ...(detail ? { detail: json(detail) } : {}),
      })),
    } as unknown as S.Transaction
  }

  getTransaction(id: number): S.Transaction {
    const row = this.db.prepare(`SELECT * FROM ${TRANSACTIONS} WHERE id = ?`).get(id) as Row | undefined
    if (!row) throw new AppError(404, `取引 #${id} はありません`)
    return this.toTransaction(row)
  }

  getTransactionDetail(id: number): Out<typeof S.TransactionDetail> {
    const transaction = this.getTransaction(id)
    return {
      transaction,
      evidences: transaction.evidence_ids.map((e) => this.getEvidence(e)),
      history: this.historyOf('transaction', id),
    }
  }

  listTransactions(q: Out<typeof S.ListTransactions>) {
    const where = new Where()
      .add('date >= ?', q.date_from)
      .add('date <= ?', q.date_to)
      .add('amount >= ?', q.amount_min)
      .add('amount <= ?', q.amount_max)
      .add('id IN (SELECT transaction_id FROM legs WHERE account = ?)', q.account)
      .contains(['counterparty'], q.counterparty)
      .contains(['description', 'counterparty', 'note'], q.text)
    if (q.status !== 'all') where.add(`void_reason IS ${q.status === 'active' ? '' : 'NOT'} NULL`)
    if (q.evidence !== 'any') where.add(`evidence_ids ${q.evidence === 'with' ? '<>' : '='} '[]'`)
    const { rows, total } = where.select(this.db, TRANSACTIONS, 'date, id', q)
    return { items: rows.map(this.toTransaction), total }
  }

  private requireUnlocked(...dates: string[]) {
    const { locked_through_year } = this.getYearLock()
    const locked = dates.find((d) => locked_through_year !== null && Number(d.slice(0, 4)) <= locked_through_year)
    if (locked) throw new AppError(409, `${locked_through_year}年以前の帳簿は固定されているため、${locked} の取引は変更できません`)
  }

  private replaceLegs(id: number, debit: S.Leg[], credit: S.Leg[]) {
    const sum = (legs: S.Leg[]) => legs.reduce((total, l) => total + l.amount, 0)
    if (sum(debit) !== sum(credit)) {
      throw new AppError(400, `借方合計 ${sum(debit)} 円と貸方合計 ${sum(credit)} 円が一致しません`)
    }
    this.run('DELETE FROM legs WHERE transaction_id = ?', id)
    for (const [side, legs] of [['debit', debit], ['credit', credit]] as const) {
      legs.forEach((leg, position) => {
        if (!this.db.prepare('SELECT 1 FROM accounts WHERE name = ?').get(leg.account)) {
          throw new AppError(400, `勘定科目「${leg.account}」はありません。list_accounts で確認するか、create_account で追加してください`)
        }
        this.run('INSERT INTO legs VALUES (?, ?, ?, ?, ?)', id, side, position, leg.account, leg.amount)
      })
    }
  }

  private keysOf(s: S.SourceInput) {
    const row = s.date !== undefined && s.amount !== undefined && s.description !== undefined
    return {
      id_key: s.external_id === undefined ? null : JSON.stringify([s.kind, s.external_id, s.occurrence]),
      row_key: row ? JSON.stringify([s.kind, s.date, s.amount, norm(s.description!), s.occurrence]) : null,
    }
  }

  /**
   * 同じ元データから作った取引を探す。
   * 片方だけに ID があるときは日付・金額・内容で照合し、両方に別の ID があれば別の元データとみなす。
   */
  private findSource(s: S.SourceInput) {
    const { id_key, row_key } = this.keysOf(s)
    return this.db
      .prepare(
        `SELECT s.id, s.transaction_id, t.void_reason FROM sources s JOIN transactions t ON t.id = s.transaction_id
         WHERE s.id_key = ?1 OR (s.row_key = ?2 AND (?1 IS NULL OR s.id_key IS NULL))
         ORDER BY s.id_key IS ?1 DESC LIMIT 1`,
      )
      .get(id_key, row_key) as { id: number; transaction_id: number; void_reason: string | null } | undefined
  }

  private insertSource(transactionId: number, s: S.SourceInput) {
    const { id_key, row_key } = this.keysOf(s)
    this.run(
      `INSERT INTO sources (transaction_id, kind, external_id, date, amount, description, occurrence, detail, id_key, row_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      transactionId,
      s.kind,
      s.external_id ?? null,
      s.date ?? null,
      s.amount ?? null,
      s.description ?? null,
      s.occurrence,
      s.detail ? JSON.stringify(s.detail) : null,
      id_key,
      row_key,
    )
  }

  checkSources(sources: S.SourceInput[]): Out<typeof S.CheckSourcesResult> {
    return {
      results: sources.map((s) => {
        const found = this.findSource(s)
        return { transaction_id: found?.transaction_id ?? null, voided: Boolean(found?.void_reason) }
      }),
      known_kinds: this.db.prepare('SELECT DISTINCT kind FROM sources ORDER BY kind').all().map((r) => String(r.kind)),
    }
  }

  /** 取引を1件ずつ作る。1件が失敗しても残りは続け、同じ元データの取引があれば作らずにそれを返す。 */
  createTransactions(inputs: S.CreateTransaction[], actor: S.Actor): S.CreateTransactionsResult {
    return {
      results: inputs.map((input) => {
        try {
          return this.atomic(() => this.createTransaction(input, actor))
        } catch (e) {
          if (!(e instanceof AppError)) throw e
          return { status: 'error' as const, error: e.message }
        }
      }),
    }
  }

  private createTransaction(input: S.CreateTransaction, actor: S.Actor) {
    const evidences = input.evidence_ids.map((id) => this.getEvidence(id))
    if (!input.sources.length && !evidences.length) throw new AppError(400, 'sources か evidence_ids のどちらかが必要です')

    // sources がなければ証憑そのものを元データとみなす
    const existing = input.sources.length
      ? input.sources.map((s) => this.findSource(s)?.transaction_id).find((id) => id !== undefined)
      : evidences.flatMap((e) => e.transaction_ids)[0]
    if (existing !== undefined) return { status: 'existing' as const, transaction: this.getTransaction(existing) }

    this.requireUnlocked(input.date)
    const at = now()
    const { lastInsertRowid } = this.run(
      'INSERT INTO transactions (date, description, counterparty, note, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      input.date,
      input.description,
      input.counterparty ?? null,
      input.note ?? null,
      actor,
      at,
      at,
    )
    const id = Number(lastInsertRowid)
    this.replaceLegs(id, input.debit, input.credit)
    for (const source of input.sources) if (!this.findSource(source)) this.insertSource(id, source)
    this.record(actor, 'transaction', id, 'create', null, input)
    for (const evidenceId of new Set(input.evidence_ids)) this.link(id, evidenceId, actor)

    const transaction = this.getTransaction(id)
    const similar = this.db
      .prepare(
        `SELECT id, date, description, counterparty FROM ${TRANSACTIONS}
         WHERE date BETWEEN date(?1, '-7 days') AND date(?1, '+7 days') AND amount = ?2 AND id <> ?3 AND void_reason IS NULL
         LIMIT 5`,
      )
      .all(input.date, transaction.amount, id)
      .map((r) => ({ ...r })) as NonNullable<S.CreateTransactionsResult['results'][number]['similar']>
    return { status: 'created' as const, transaction, ...(similar.length ? { similar } : {}) }
  }

  updateTransaction(id: number, patch: Out<typeof S.UpdateTransaction>, actor: S.Actor): S.Transaction {
    return this.atomic(() => {
      const current = this.getTransaction(id)
      const diff = changes(current, patch)
      if (!diff) return current
      this.requireUnlocked(current.date, patch.date ?? current.date)
      const { debit, credit, ...columns } = diff.after as Row & { debit?: unknown; credit?: unknown }
      if (debit || credit) this.replaceLegs(id, patch.debit ?? current.debit, patch.credit ?? current.credit)
      this.update('transactions', id, { ...columns, updated_at: now() })
      this.record(actor, 'transaction', id, 'update', diff.before, diff.after)
      return this.getTransaction(id)
    })
  }

  private link(transactionId: number, evidenceId: number, actor: S.Actor) {
    const { changes } = this.run('INSERT OR IGNORE INTO evidence_links VALUES (?, ?)', transactionId, evidenceId)
    if (!changes) return
    const { dismissed_reason } = this.getEvidence(evidenceId)
    if (dismissed_reason) {
      this.run('UPDATE evidences SET dismissed_reason = NULL WHERE id = ?', evidenceId)
      this.record(actor, 'evidence', evidenceId, 'update', { dismissed_reason }, { dismissed_reason: null })
    }
    this.record(actor, 'transaction', transactionId, 'link_evidence', null, { evidence_id: evidenceId })
  }

  linkEvidence(input: Out<typeof S.TransactionEvidence>, actor: S.Actor) {
    return this.atomic(() => {
      this.getEvidence(input.evidence_id)
      if (this.getTransaction(input.transaction_id).void_reason) {
        throw new AppError(409, `取引 #${input.transaction_id} は取り消されているため、証憑をひも付けられません`)
      }
      this.link(input.transaction_id, input.evidence_id, actor)
      return this.getTransaction(input.transaction_id)
    })
  }

  unlinkEvidence(input: Out<typeof S.TransactionEvidence>, actor: S.Actor) {
    return this.atomic(() => {
      const { changes } = this.run(
        'DELETE FROM evidence_links WHERE transaction_id = ? AND evidence_id = ?',
        input.transaction_id,
        input.evidence_id,
      )
      if (changes) {
        this.record(actor, 'transaction', input.transaction_id, 'unlink_evidence', { evidence_id: input.evidence_id }, null)
      }
      return this.getTransaction(input.transaction_id)
    })
  }

  addSource(input: Out<typeof S.AddSource>, actor: S.Actor) {
    return this.atomic(() => {
      this.getTransaction(input.transaction_id)
      const found = this.findSource(input.source)
      if (found?.transaction_id === input.transaction_id) return this.getTransaction(input.transaction_id)
      if (found) {
        if (!found.void_reason) throw new AppError(409, `この元データは取引 #${found.transaction_id} に登録済みです`)
        // 取り消した取引が持つ元データは、残す取引へ移せる
        this.deleteSource(found.transaction_id, found.id, actor)
      }
      this.insertSource(input.transaction_id, input.source)
      this.record(actor, 'transaction', input.transaction_id, 'add_source', null, input.source)
      return this.getTransaction(input.transaction_id)
    })
  }

  private deleteSource(transactionId: number, sourceId: number, actor: S.Actor) {
    const source = this.getTransaction(transactionId).sources.find((s) => s.id === sourceId)
    if (!source) throw new AppError(404, `取引 #${transactionId} に source #${sourceId} はありません`)
    this.run('DELETE FROM sources WHERE id = ?', sourceId)
    this.record(actor, 'transaction', transactionId, 'remove_source', source, null)
  }

  removeSource(input: Out<typeof S.RemoveSource>, actor: S.Actor) {
    return this.atomic(() => {
      this.deleteSource(input.transaction_id, input.source_id, actor)
      return this.getTransaction(input.transaction_id)
    })
  }

  // ---- 年の固定

  getYearLock() {
    return this.db.prepare('SELECT locked_through_year FROM year_lock').get() as Out<typeof S.YearLock>
  }

  setYearLock(input: Out<typeof S.YearLock>, actor: S.Actor) {
    return this.atomic(() => {
      const diff = changes(this.getYearLock(), input)
      if (diff) {
        this.run('UPDATE year_lock SET locked_through_year = ?', input.locked_through_year)
        this.record(actor, 'year_lock', 1, 'update', diff.before, diff.after)
      }
      return { ...this.getYearLock() }
    })
  }
}
