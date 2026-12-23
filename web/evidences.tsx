import { type ChangeEvent, type FormEvent, useEffect, useRef, useState } from 'react'
import type { Evidence } from '../server/schema.ts'
import { api, dateTime, messageOf, monthDay, parseResponse, setParams, useLoad, useRoute, yen } from './lib.ts'
import { evidenceStatus, Failure, History, Page, Preview, Section, Thumbnail, TransactionItem } from './ui.tsx'

type Upload = { key: number; file: File; url?: string; state: 'sending' | 'failed'; message?: string }
let nextKey = 0

/**
 * 選んだファイルを1つずつ送る。
 * 撮った写真は端末に残らないので、送れなかったものはページを閉じるまで持っておき、再送できるようにする。
 * 帳簿を見ている間も失わないように、画面全体で1つだけ使う。
 */
export function useUploads() {
  const [items, setItems] = useState<Upload[]>([])
  const [sent, setSent] = useState(0)
  const [duplicate, setDuplicate] = useState<Evidence>()
  const chain = useRef(Promise.resolve())
  const send = (upload: Upload) => {
    const { key, file } = upload
    setItems((all) => all.map((u) => (u.key === key ? { ...u, state: 'sending' } : u)))
    chain.current = chain.current.then(async () => {
      try {
        const result = await parseResponse(api.evidences.$post({ form: { file } }))
        setItems((all) => all.filter((u) => u.key !== key))
        if (upload.url) URL.revokeObjectURL(upload.url)
        setDuplicate(result.duplicate ? result.evidence : undefined)
        setSent((n) => n + 1)
      } catch (e) {
        const message = messageOf(e, '送信できませんでした。写真は画面に残っています。Tailscaleの接続を確かめて再送してください。')
        setItems((all) => all.map((u) => (u.key === key ? { ...u, state: 'failed', message } : u)))
      }
    })
  }
  const add = (e: ChangeEvent<HTMLInputElement>) => {
    const added = [...(e.target.files ?? [])].map((file): Upload => ({
      key: nextKey++, file, url: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined, state: 'sending',
    }))
    e.target.value = ''
    setItems((all) => [...all, ...added])
    added.forEach(send)
  }
  const unsent = items.length > 0
  useEffect(() => {
    if (!unsent) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    addEventListener('beforeunload', warn)
    return () => removeEventListener('beforeunload', warn)
  }, [unsent])
  return { items, sent, duplicate, add, send }
}

type Uploads = ReturnType<typeof useUploads>

function UploadStatus({ items, duplicate, send }: Uploads) {
  const sending = items.filter((u) => u.state === 'sending').length
  return (
    <div className="upload-status" aria-live="polite">
      {items.filter((u) => u.state === 'failed').map((u) => (
        <div key={u.key} className="failure">
          {u.url ? <img src={u.url} alt="" /> : <span>{u.file.name}</span>}
          <p>{u.message}</p>
          <button onClick={() => send(u)}>再送</button>
        </div>
      ))}
      {sending > 0 && <p>{sending}件を送信中</p>}
      {duplicate && <p>同じファイルが<a href={`#/evidences/${duplicate.id}`}>証憑 #{duplicate.id}</a> として登録済みです。</p>}
    </div>
  )
}

const PAGE = 60
const TABS = [...(['unprocessed', 'linked', 'dismissed'] as const).map((s) => [s, evidenceStatus[s]] as const), ['all', 'すべて'] as const]
const FILTERS = ['text', 'date_from', 'date_to', 'amount_min', 'amount_max'] as const

export function Evidences({ uploads }: { uploads: Uploads }) {
  const { params } = useRoute()
  const status = TABS.find(([s]) => s === params.get('status'))?.[0] ?? 'unprocessed'
  const query = Object.fromEntries(FILTERS.flatMap((k) => (params.get(k) ? [[k, params.get(k)!]] : [])))
  const filtered = Object.keys(query).length > 0
  const [searching, setSearching] = useState(filtered)
  const [limit, setLimit] = useState(PAGE)
  const { data, error } = useLoad(
    () => parseResponse(api.evidences.$get({ query: { status, limit: String(limit), ...query } })),
    [status, limit, JSON.stringify(query), uploads.sent],
  )
  const search = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setParams(Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>)
  }
  const toggle = () => {
    if (searching) setParams(Object.fromEntries(FILTERS.map((k) => [k, ''])))
    setSearching(!searching)
  }

  return (
    <>
      <Page
        title="証憑"
        scrollKey={`evidences?${params}`}
        ready={!!data}
        controls={
          <button className="icon" aria-label="証憑を検索" aria-expanded={searching} onClick={toggle}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5" /><path d="M15.5 15.5 21 21" /></svg>
          </button>
        }
      >
        <div className="segments" role="group" aria-label="証憑の状態">
          {TABS.map(([s, label]) => <button key={s} aria-pressed={s === status} onClick={() => setParams({ status: s })}>{label}</button>)}
        </div>
        {searching && (
          <form className="filters" onSubmit={search}>
            <label className="field full"><span>相手・メモ・ファイル名</span><input name="text" type="search" autoFocus defaultValue={query.text} /></label>
            <label className="field"><span>日付（から）</span><input name="date_from" type="date" defaultValue={query.date_from} /></label>
            <label className="field"><span>日付（まで）</span><input name="date_to" type="date" defaultValue={query.date_to} /></label>
            <label className="field"><span>金額（以上）</span><input name="amount_min" type="number" inputMode="numeric" defaultValue={query.amount_min} /></label>
            <label className="field"><span>金額（以下）</span><input name="amount_max" type="number" inputMode="numeric" defaultValue={query.amount_max} /></label>
            <button className="full">検索</button>
          </form>
        )}
        <UploadStatus {...uploads} />
        <Failure message={error} />
        {data && (
          <>
            {data.total === 0
              ? <p className="empty">{status === 'unprocessed' && !filtered ? '未処理の証憑はありません。' : '条件に合う証憑はありません。'}</p>
              : <p className="sub">{status === 'unprocessed' && !filtered ? `未処理が${data.total}件あります。エージェントが順に処理します。` : `${data.total}件`}</p>}
            <ul className="photos">
              {data.items.map((e) => (
                <li key={e.id}>
                  <a href={`#/evidences/${e.id}`}>
                    <Thumbnail evidence={e} />
                    {e.counterparty && <strong>{e.counterparty}</strong>}
                    {e.amount !== null && <span className="num">{yen(e.amount)}</span>}
                    <span className="sub">{e.date ? monthDay(e.date) : dateTime(e.created_at)}</span>
                  </a>
                </li>
              ))}
            </ul>
            {data.total > data.items.length && limit < 500 && <button onClick={() => setLimit(Math.min(limit * 2, 500))}>さらに表示</button>}
          </>
        )}
      </Page>
      <div className="uploader">
        <label className="button primary camera">
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 8h4l2-3h6l2 3h4v11H3z" /><circle cx="12" cy="13" r="3.5" /></svg>
          撮影する
          <input type="file" accept="image/*" capture="environment" onChange={uploads.add} />
        </label>
        <label className="button">
          ファイル選択
          <input type="file" accept="image/*,application/pdf,.csv,.eml" multiple onChange={uploads.add} />
        </label>
      </div>
    </>
  )
}

export function EvidenceDetail({ id }: { id: number }) {
  const { data, error, reload } = useLoad(() => parseResponse(api.evidences[':id'].$get({ param: { id: String(id) } })), [id])
  const [result, setResult] = useState<{ ok?: string; error?: string }>({})
  const title = (
    <>
      <a className="icon" href="#/evidences" aria-label="証憑の一覧に戻る" onClick={(e) => { if (history.length > 1) { e.preventDefault(); history.back() } }}>
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M15 5 8 12l7 7" /></svg>
      </a>
      証憑の詳細
    </>
  )
  if (!data) return <Page title={title}><Failure message={error} /></Page>
  const { evidence: e } = data
  const readByAgent = data.history.some((h) => h.actor === 'agent' && ['date', 'amount', 'counterparty'].some((k) => (h.after as Record<string, unknown> | null)?.[k] != null))

  const patch = async (json: Parameters<(typeof api.evidences)[':id']['$patch']>[0]['json'], ok: string) => {
    try {
      await parseResponse(api.evidences[':id'].$patch({ param: { id: String(id) }, json }))
      setResult({ ok })
      reload()
    } catch (err) {
      setResult({ error: messageOf(err) })
    }
  }
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const f = Object.fromEntries(new FormData(event.currentTarget)) as Record<string, string>
    void patch({ date: f.date || null, amount: f.amount ? Number(f.amount) : null, counterparty: f.counterparty?.trim() || null, note: f.note?.trim() || null }, '保存しました。')
  }

  return (
    <Page title={title} controls={<span className={`tag ${e.status}`}>{evidenceStatus[e.status]}</span>}>
      <div className="split">
        <Preview evidence={e} />
        <div>
          {readByAgent && <p className="sub">日付・金額・相手はエージェントが読み取りました。</p>}
          <form className="filters" onSubmit={save} key={JSON.stringify([e.date, e.amount, e.counterparty, e.note])}>
            <label className="field"><span>日付</span><input name="date" type="date" defaultValue={e.date ?? ''} /></label>
            <label className="field"><span>金額（税込）</span><input name="amount" type="number" min={0} inputMode="numeric" defaultValue={e.amount ?? ''} /></label>
            <label className="field full"><span>相手</span><input name="counterparty" maxLength={200} defaultValue={e.counterparty ?? ''} /></label>
            <label className="field full"><span>エージェントへのメモ</span><textarea name="note" rows={2} maxLength={1000} defaultValue={e.note ?? ''} /></label>
            <button className="primary full">保存</button>
            {e.status === 'unprocessed' && <button type="button" className="full" onClick={() => patch({ dismissed_reason: '画面から対象外にした' }, '対象外にしました。')}>対象外にする</button>}
            {e.status === 'dismissed' && <button type="button" className="full" onClick={() => patch({ dismissed_reason: null }, '未処理に戻しました。')}>未処理に戻す</button>}
          </form>
          <p role="status" className="sub">{result.ok}</p>
          <Failure message={result.error} />
          {e.dismissed_reason && <Section title="対象外の理由"><p>{e.dismissed_reason}</p></Section>}
          {data.transactions.length > 0 && <Section title="ひも付いた取引">{data.transactions.map((t) => <TransactionItem key={t.id} transaction={t} />)}</Section>}
          <Section title="変更履歴"><History entries={data.history} /></Section>
          <Section title="ファイル">
            <p className="file">{e.filename}<br /><span className="sub">SHA-256 {e.sha256}</span></p>
          </Section>
        </div>
      </div>
    </Page>
  )
}
