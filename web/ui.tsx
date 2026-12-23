import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Evidence, HistoryEntry, Leg, Transaction } from '../server/schema.ts'
import { decodeText, parseCsv } from '../server/text.ts'
import { api, dateTime, parseResponse, useLoad, yen } from './lib.ts'

export const Failure = ({ message }: { message?: string }) => (message ? <p className="failure" role="alert">{message}</p> : null)

export const Amount = ({ value }: { value: number | null }) => <td className={`num ${value === 0 ? 'zero' : ''}`}>{value === null ? null : yen(value)}</td>

/** 借方残と貸方残を区別した残高。 */
export const Balance = ({ value }: { value: number }) => (
  <td className={`num ${value === 0 ? 'zero' : ''}`}>
    <span className="sided"><span className="side">{value > 0 ? '借' : value < 0 ? '貸' : ''}</span>{yen(Math.abs(value))}</span>
  </td>
)

export type YearProps = { year: number; setYear: (year: number) => void }

export function YearSelect({ year, setYear }: YearProps) {
  const latest = Math.max(new Date().getFullYear(), year)
  return (
    <label className="field year">
      <span>対象年</span>
      <select value={year} onChange={(e) => setYear(Number(e.target.value))}>
        {Array.from({ length: 10 }, (_, i) => latest - i).map((y) => <option key={y} value={y}>{y}年</option>)}
      </select>
    </label>
  )
}

// ---- スクロール

/** 一覧ごとのスクロール位置。詳細を開いて戻ったときに、同じ場所から見られるようにする。 */
const kept = new Map<string, number>()

/** 1画面分の枠。scrollKey を渡すと、children がそろった時点でスクロール位置を戻す。 */
export function Page({ title, controls, scrollKey, ready = true, fill, children }: {
  title: ReactNode
  controls?: ReactNode
  scrollKey?: string
  ready?: boolean
  fill?: boolean
  children: ReactNode
}) {
  const main = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (scrollKey && ready) main.current!.scrollTop = kept.get(scrollKey) ?? 0
  }, [scrollKey, ready])
  return (
    <main ref={main} className={fill ? 'page fill' : 'page'} onScroll={(e) => scrollKey && ready && e.target === main.current && kept.set(scrollKey, main.current.scrollTop)}>
      <header className="heading"><h1>{title}</h1>{controls && <div className="controls">{controls}</div>}</header>
      {children}
    </main>
  )
}

/**
 * 1年分を月ごとの見出しで区切って続けて並べ、月のボタンで移動する。
 * 最初は最後の月を見せる。内容が変わるときは key も scrollKey に合わせて変える。
 */
export function Months({ scrollKey, groups }: { scrollKey: string; groups: Map<number, ReactNode> }) {
  const box = useRef<HTMLDivElement>(null)
  const jumped = useRef<number>(null)
  const last = Math.max(...groups.keys())
  const [current, setCurrent] = useState(last)
  const top = (month: number) => box.current!.querySelector<HTMLElement>(`[data-month="${month}"]`)!.offsetTop
  const go = (month: number) => {
    box.current!.scrollTop = top(month)
    jumped.current = box.current!.scrollTop
    setCurrent(month)
  }
  const onScroll = () => {
    const { scrollTop, clientHeight, scrollHeight } = box.current!
    kept.set(scrollKey, scrollTop)
    // 末尾の短い月は上端まで動かせないので、押した月を選んだままにする
    if (scrollTop === jumped.current) return
    jumped.current = null
    setCurrent(scrollTop + clientHeight >= scrollHeight - 1 ? last : [...groups.keys()].findLast((m) => top(m) <= scrollTop + clientHeight / 3) ?? last)
  }
  useLayoutEffect(() => {
    const at = kept.get(scrollKey)
    if (at === undefined) go(last)
    else box.current!.scrollTop = at
    box.current!.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [])
  return (
    <div className="months">
      <nav aria-label="月へ移動">
        {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
          <button key={m} disabled={!groups.has(m)} aria-current={m === current ? 'true' : undefined} onClick={() => go(m)}>{m}月</button>
        ))}
      </nav>
      <div className="months-body" ref={box} onScroll={onScroll} tabIndex={0} role="region" aria-label="帳簿の内容">
        {[...groups].map(([month, content]) => <section key={month} data-month={month}><h2>{month}月</h2>{content}</section>)}
      </div>
    </div>
  )
}

/** date の月ごとに分ける。items は日付順に並んでいること。 */
export const byMonth = <T extends { date: string }>(items: T[]) => Map.groupBy(items, (x) => Number(x.date.slice(5, 7)))

// ---- 証憑と取引

export const evidenceStatus = { unprocessed: '未処理', linked: 'ひも付き済', dismissed: '対象外' }

export function Thumbnail({ evidence }: { evidence: Evidence }) {
  const [failed, setFailed] = useState(false)
  if (failed) return <span className="thumbnail">{evidence.filename.split('.').pop()?.slice(0, 5)}</span>
  return <img className="thumbnail" loading="lazy" alt="" src={`/api/evidences/${evidence.id}/preview?size=thumbnail`} onError={() => setFailed(true)} />
}

export function Preview({ evidence }: { evidence: Evidence }) {
  const csv = evidence.mime_type === 'text/csv' || /\.csv$/i.test(evidence.filename)
  return csv || evidence.mime_type.startsWith('text/') ? <TextPreview id={evidence.id} csv={csv} /> : <ImagePreview id={evidence.id} />
}

const FileLink = ({ id }: { id: number }) => <a href={`/api/evidences/${id}/file`} target="_blank" rel="noreferrer">元ファイルを開く</a>

function TextPreview({ id, csv }: { id: number; csv: boolean }) {
  const { data, error } = useLoad(async () => {
    const res = await api.evidences[':id'].file.$get({ param: { id: String(id) } })
    if (!res.ok) await parseResponse(res)
    return decodeText(new Uint8Array(await res.arrayBuffer()))
  }, [id])
  return (
    <figure className="preview">
      <Failure message={error} />
      {data !== undefined && (
        <div className="text" tabIndex={0} role="region" aria-label="証憑の内容">{csv ? <CsvTable rows={parseCsv(data)} /> : <pre>{data}</pre>}</div>
      )}
      <figcaption><FileLink id={id} /></figcaption>
    </figure>
  )
}

/** 列がそろった最初の行を見出しにする。その前に会員情報などの行があれば、そのまま並べる。 */
function CsvTable({ rows }: { rows: string[][] }) {
  const columns = Math.max(...rows.map((row) => row.length))
  const heading = rows.findIndex((row) => row.length === columns)
  return (
    <table className="ledger">
      <tbody>
        {rows.map((row, i) => (
          <tr key={i}>
            {row.map((value, j) => {
              const Cell = i === heading ? 'th' : 'td'
              return <Cell key={j} colSpan={j === row.length - 1 ? columns - j : undefined}>{value}</Cell>
            })}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function ImagePreview({ id }: { id: number }) {
  const [page, setPage] = useState(1)
  const { data } = useLoad(async () => {
    const res = await api.evidences[':id'].preview.$get({ param: { id: String(id) }, query: { page: String(page) } })
    return res.ok ? { pages: Number(res.headers.get('X-Page-Count')), url: URL.createObjectURL(await res.blob()) } : { pages: 0, url: '' }
  }, [id, page])
  useEffect(() => () => { if (data?.url) URL.revokeObjectURL(data.url) }, [data])
  return (
    <figure className="preview">
      {data?.url && <img src={data.url} alt={`証憑 ${page}ページ目`} />}
      {data && !data.url && <p className="empty">この形式は、ここに表示できません。元ファイルを開いてください。</p>}
      <figcaption>
        {data && data.pages > 1 && (
          <span>
            <button disabled={page === 1} onClick={() => setPage(page - 1)}>前へ</button>
            {page} / {data.pages}ページ
            <button disabled={page === data.pages} onClick={() => setPage(page + 1)}>次へ</button>
          </span>
        )}
        <FileLink id={id} />
      </figcaption>
    </figure>
  )
}

export const accounts = (legs: Leg[]) => legs.map((l) => l.account).join('・')

export const TransactionItem = ({ transaction: t }: { transaction: Transaction }) => (
  <a className="card" href={`#/transactions/${t.id}`}>
    <span>
      <strong>{t.description}</strong>
      <span className="sub">{t.date.replaceAll('-', '/')}　{accounts(t.debit)} ／ {accounts(t.credit)}</span>
      {t.void_reason && <span className="tag attention">取り消し済み</span>}
    </span>
    <span className="amount">{yen(t.amount)}</span>
  </a>
)

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section><h2>{title}</h2>{children}</section>
}

// ---- 変更履歴

const ENTITIES: Record<string, string> = { evidence: '証憑', transaction: '取引', account: '勘定科目', year_lock: '年の固定' }
const FIELDS: Record<string, string> = {
  date: '日付', amount: '金額', counterparty: '相手', note: 'メモ', dismissed_reason: '対象外の理由', description: '摘要', debit: '借方',
  credit: '貸方', void_reason: '取り消しの理由', locked_through_year: '固定した年',
}
const show = (value: unknown): string => {
  if (value === null || value === undefined) return 'なし'
  if (Array.isArray(value)) return (value as Leg[]).map((l) => `${l.account} ${yen(l.amount)}`).join('・')
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) ? value.replaceAll('-', '/') : String(value)
}

function action(h: HistoryEntry, fields: string[]) {
  const after = (h.after ?? {}) as Record<string, unknown>
  const before = (h.before ?? {}) as Record<string, unknown>
  switch (h.action) {
    case 'register': return '証憑を登録'
    case 'create': return `${ENTITIES[h.entity]}を作成`
    case 'link_evidence': return `証憑 #${after.evidence_id} をひも付け`
    case 'unlink_evidence': return `証憑 #${before.evidence_id} のひも付けを解除`
    case 'add_source': return '元データを追加'
    case 'remove_source': return '元データを削除'
    default:
      if (after.void_reason) return '取引を取り消し'
      if (before.void_reason && after.void_reason === null) return '取引の取り消しを解除'
      if (after.dismissed_reason) return '証憑を対象外に変更'
      if (before.dismissed_reason && after.dismissed_reason === null) return '証憑を未処理に戻した'
      return `${fields.map((k) => FIELDS[k]).join('・')}を変更`
  }
}

export function History({ entries, linked }: { entries: HistoryEntry[]; linked?: boolean }) {
  return (
    <ol className="history">
      {entries.map((h) => {
        const before = (h.before ?? {}) as Record<string, unknown>
        const after = (h.after ?? {}) as Record<string, unknown>
        const fields = h.action === 'update' ? Object.keys(after).filter((k) => FIELDS[k]) : []
        const href = { evidence: `#/evidences/${h.entity_id}`, transaction: `#/transactions/${h.entity_id}` }[h.entity]
        return (
          <li key={h.id}>
            <time dateTime={h.at}>{dateTime(h.at)}</time>{' '}
            {linked && href && <><a href={href}>{ENTITIES[h.entity]} #{h.entity_id}</a>{' '}</>}
            {h.actor === 'human' ? '人' : 'エージェント'}が{action(h, fields)}
            {fields.length > 0 && <ul>{fields.map((k) => <li key={k}>{FIELDS[k]}: {show(before[k])} → {show(after[k])}</li>)}</ul>}
          </li>
        )
      })}
    </ol>
  )
}

