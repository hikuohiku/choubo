import { type FormEvent, Fragment, useEffect, useState } from 'react'
import type { Transaction } from '../server/schema.ts'
import { api, monthDay, parseResponse, setParams, useLoad, useRoute, useWide, yen } from './lib.ts'
import { accounts, Amount, Balance, byMonth, Failure, History, Months, Page, Preview, Section, YearSelect, type YearProps } from './ui.tsx'

const NO_EVIDENCE = <span className="tag none">証憑なし</span>

/** 1仕訳。借方と貸方の行をそろえるため、科目ごとに行を分ける。 */
function JournalRows({ transaction: t, selected, href }: { transaction: Transaction; selected: boolean; href: string }) {
  const lines = Math.max(t.debit.length, t.credit.length)
  return (
    <tbody aria-current={selected || undefined} onClick={() => { location.hash = href }}>
      {Array.from({ length: lines }, (_, i) => (
        <tr key={i}>
          {i === 0 && (
            <>
              <td rowSpan={lines}>{monthDay(t.date)}</td>
              <td rowSpan={lines}>
                <a href={href}>{t.description}</a> {t.evidence_ids.length === 0 && NO_EVIDENCE}
                {t.counterparty && <span className="sub">{t.counterparty}</span>}
              </td>
            </>
          )}
          {[t.debit[i], t.credit[i]].map((leg, side) => (
            <Fragment key={side}><td>{leg?.account}</td><Amount value={leg?.amount ?? null} /></Fragment>
          ))}
        </tr>
      ))}
    </tbody>
  )
}

/** スマホの1行。href があれば取引を開く。 */
function Line({ date, title, sub, amount, note, href, selected }: {
  date: string; title: string; sub?: React.ReactNode; amount?: React.ReactNode; note?: React.ReactNode; href: string; selected?: boolean
}) {
  return (
    <a className="line" href={href} aria-current={selected || undefined}>
      <span className="day">{Number(date.slice(8))}</span>
      <span><strong>{title}</strong><span className="sub">{sub}</span></span>
      <span className="num">{amount}{note && <span className="sub">{note}</span>}</span>
    </a>
  )
}

/** 1回に取得できる上限を超える年も、最後まで読む。 */
async function loadJournal(query: { date_from: string; date_to: string; text: string; evidence: 'any' | 'without' }) {
  const items: Transaction[] = []
  for (;;) {
    const page = await parseResponse(api.transactions.$get({ query: { ...query, limit: '500', offset: String(items.length) } }))
    items.push(...page.items)
    if (items.length >= page.total || page.items.length === 0) return items
  }
}

export function Journal({ year, setYear, selected }: YearProps & { selected?: number }) {
  const wide = useWide()
  const { params } = useRoute()
  const text = params.get('text') ?? ''
  const evidence = params.get('evidence') === 'without' ? 'without' : 'any'
  const key = `journal ${year} ${evidence} ${text}`
  const { data, error } = useLoad(
    async () => ({ key, items: await loadJournal({ date_from: `${year}-01-01`, date_to: `${year}-12-31`, text, evidence }) }),
    [key],
  )
  const search = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setParams({ text: String(new FormData(e.currentTarget).get('text')) })
  }
  const href = (id: number) => `#/transactions/${id}?${params}`
  const section = (items: Transaction[]) =>
    wide ? (
      <table className="ledger journal">
        <thead><tr><th>月日</th><th>摘要</th><th>借方科目</th><th className="num">金額</th><th>貸方科目</th><th className="num">金額</th></tr></thead>
        {items.map((t) => <JournalRows key={t.id} transaction={t} selected={t.id === selected} href={href(t.id)} />)}
      </table>
    ) : (
      items.map((t) => (
        <Line key={t.id} href={href(t.id)} selected={t.id === selected} date={t.date} title={t.description} amount={yen(t.amount)}
          sub={<>{accounts(t.debit)} ／ {accounts(t.credit)}{t.evidence_ids.length === 0 && <><br />{NO_EVIDENCE}</>}</>} />
      ))
    )
  return (
    <>
      <Page
        title="仕訳帳"
        fill
        controls={
          <form onSubmit={search}>
            <YearSelect year={year} setYear={setYear} />
            <label className="field">
              <span>証憑</span>
              <select value={evidence} onChange={(e) => setParams({ evidence: e.target.value })}>
                <option value="">すべて</option>
                <option value="without">証憑なし</option>
              </select>
            </label>
            <label className="field search"><span>摘要・相手・メモで検索</span><input name="text" type="search" key={text} defaultValue={text} enterKeyHint="search" /></label>
          </form>
        }
      >
        <Failure message={error} />
        {data && (data.items.length === 0
          ? <p className="empty">{text || evidence !== 'any' ? '条件に合う取引はありません。' : `${year}年の取引はありません。`}</p>
          : (
            <Months key={`${data.key} ${wide}`} scrollKey={`${data.key} ${wide}`}
              groups={new Map([...byMonth(data.items)].map(([month, items]) => [month, section(items)]))} />
          ))}
      </Page>
      {selected && <TransactionPanel key={selected} id={selected} setYear={setYear} close={`#/journal?${params}`} />}
    </>
  )
}

const SOURCE_KINDS: Record<string, string> = { moneyforward: 'マネーフォワード明細', manual: '元データなし' }

function TransactionPanel({ id, setYear, close }: { id: number; setYear: YearProps['setYear']; close: string }) {
  const { data, error } = useLoad(() => parseResponse(api.transactions[':id'].$get({ param: { id: String(id) } })), [id])
  const year = data && Number(data.transaction.date.slice(0, 4))
  // 証憑や変更履歴から開いた取引の年に、後ろの仕訳帳も合わせる
  useEffect(() => { if (year) setYear(year) }, [year])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') location.hash = close }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [close])
  const t = data?.transaction
  return (
    <aside className="panel" aria-label={`取引 #${id}`}>
      <header>
        <h2>取引 #{id}</h2>
        <a className="icon" href={close} aria-label="閉じる"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18" /></svg></a>
      </header>
      <Failure message={error} />
      {t && (
        <>
          {t.void_reason && <p className="failure">この取引は取り消し済みで、集計に入りません。理由: {t.void_reason}</p>}
          <div>
            <p><strong>{t.description}</strong></p>
            <p className="sub">{t.date.replaceAll('-', '/')}　{t.counterparty}</p>
            <table className="legs">
              <tbody>
                {([['借方', t.debit], ['貸方', t.credit]] as const).flatMap(([side, legs]) =>
                  legs.map((l, i) => <tr key={side + i}><td>{i === 0 && side}</td><td>{l.account}</td><Amount value={l.amount} /></tr>))}
              </tbody>
            </table>
          </div>
          {t.note && <Section title="メモ"><p>{t.note}</p></Section>}
          <Section title="証憑">
            {data.evidences.length === 0 ? <p>証憑はありません。</p> : data.evidences.map((e) => (
              <div key={e.id}><Preview evidence={e} /><a href={`#/evidences/${e.id}`}>証憑 #{e.id} の詳細</a></div>
            ))}
          </Section>
          {t.sources.length > 0 && (
            <Section title="元データ">
              {t.sources.map((s) => (
                <div key={s.id}>
                  <strong>{SOURCE_KINDS[s.kind] ?? s.kind}</strong>
                  <p>
                    {[s.date?.replaceAll('-', '/'), s.description, s.amount !== undefined && `${s.amount.toLocaleString('ja-JP')}円`].filter(Boolean).join(' ')}
                    {Object.entries(s.detail ?? {}).map(([k, v]) => <span key={k} className="sub"><br />{k}: {typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>)}
                  </p>
                </div>
              ))}
            </Section>
          )}
          <Section title="変更履歴"><History entries={data.history} /></Section>
        </>
      )}
    </aside>
  )
}

export function Ledger({ year, setYear }: YearProps) {
  const wide = useWide()
  const { params } = useRoute()
  const list = useLoad(() => parseResponse(api.accounts.$get()), [])
  const account = params.get('account') ?? '普通預金'
  const { data, error } = useLoad(
    async () => ({ year, ...(await parseResponse(api.ledger.$get({ query: { account, date_from: `${year}-01-01`, date_to: `${year}-12-31` } }))) }),
    [account, year],
  )
  const sum = (side: 'debit' | 'credit') => data!.rows.reduce((total, r) => total + r[side], 0)
  const side = (n: number) => (n === 0 ? '0' : `${n > 0 ? '借' : '貸'} ${yen(Math.abs(n))}`)
  const groups = () => {
    const months = byMonth(data!.rows)
    if (!months.size) months.set(1, [])
    const [first, last] = [Math.min(...months.keys()), Math.max(...months.keys())]
    return new Map([...months].map(([month, rows]) => [month, wide ? (
      <table className="ledger account">
        <thead><tr><th>月日</th><th>摘要</th><th>相手科目</th><th className="num">借方</th><th className="num">貸方</th><th className="num">残高</th></tr></thead>
        <tbody>
          {month === first && <tr><td>01/01</td><td className="sub">前期繰越</td><td /><Amount value={null} /><Amount value={null} /><Balance value={data!.opening} /></tr>}
          {rows.map((r, i) => (
            <tr key={i}>
              <td>{monthDay(r.date)}</td><td><a href={`#/transactions/${r.transaction_id}`}>{r.description}</a></td><td>{r.counter_account}</td>
              <Amount value={r.debit || null} /><Amount value={r.credit || null} /><Balance value={r.balance} />
            </tr>
          ))}
        </tbody>
        {month === last && <tfoot><tr><td /><td>合計</td><td /><Amount value={sum('debit')} /><Amount value={sum('credit')} /><Balance value={data!.closing} /></tr></tfoot>}
      </table>
    ) : (
      <>
        {month === first && <p className="line"><span className="day">1</span><span>前期繰越</span><span className="num">{side(data!.opening)}</span></p>}
        {rows.map((r, i) => (
          <Line key={i} href={`#/transactions/${r.transaction_id}`} date={r.date} title={r.description} sub={r.counter_account}
            amount={side(r.debit - r.credit)} note={`残高 ${side(r.balance)}`} />
        ))}
      </>
    )]))
  }
  const key = data && `ledger ${data.year} ${data.account} ${wide}`
  return (
    <Page
      title="総勘定元帳"
      fill
      controls={
        <form>
          <YearSelect year={year} setYear={setYear} />
          <label className="field search">
            <span>勘定科目</span>
            <select value={account} onChange={(e) => setParams({ account: e.target.value })}>
              {(list.data?.items ?? [{ name: account }]).map((a) => <option key={a.name}>{a.name}</option>)}
            </select>
          </label>
        </form>
      }
    >
      <Failure message={error} />
      {data && (data.rows.length === 0 && data.opening === 0
        ? <p className="empty">{data.year}年の「{data.account}」の取引はありません。</p>
        : <Months key={key} scrollKey={key!} groups={groups()} />)}
    </Page>
  )
}

export function TrialBalance({ year, setYear }: YearProps) {
  const { data, error } = useLoad(
    () => parseResponse(api['trial-balance'].$get({ query: { date_from: `${year}-01-01`, date_to: `${year}-12-31` } })),
    [year],
  )
  return (
    <Page title="試算表" controls={<YearSelect year={year} setYear={setYear} />}>
      <Failure message={error} />
      {data && (data.rows.length === 0 ? <p className="empty">{year}年の取引はありません。</p> : (
        <>
          {data.total_debit === data.total_credit
            ? <p className="balanced"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 12.5 9.5 18 20 6.5" /></svg>借方と貸方の合計は一致しています。</p>
            : <Failure message="借方と貸方の合計が一致していません。" />}
          <div className="scroll">
            <table className="ledger trial">
              <thead><tr><th>勘定科目</th><th className="num">前期繰越</th><th className="num">借方合計</th><th className="num">貸方合計</th><th className="num">残高</th></tr></thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.account}>
                    <th scope="row"><a href={`#/ledger?account=${encodeURIComponent(r.account)}`}>{r.account}</a></th>
                    {r.opening ? <Balance value={r.opening} /> : <Amount value={null} />}<Amount value={r.debit || null} /><Amount value={r.credit || null} /><Balance value={r.closing} />
                  </tr>
                ))}
              </tbody>
              <tfoot><tr><td>合計</td><Amount value={null} /><Amount value={data.total_debit} /><Amount value={data.total_credit} /><Amount value={null} /></tr></tfoot>
            </table>
          </div>
        </>
      ))}
    </Page>
  )
}

export function HistoryPage() {
  const [limit, setLimit] = useState(100)
  const { data, error } = useLoad(() => parseResponse(api.history.$get({ query: { limit: String(limit) } })), [limit])
  return (
    <Page title="変更履歴" scrollKey="history" ready={!!data}>
      <Failure message={error} />
      {data?.total === 0 && <p className="empty">変更履歴はまだありません。</p>}
      {data && <History entries={data.items} linked />}
      {data && data.total > data.items.length && limit < 500 && <button onClick={() => setLimit(500)}>さらに表示</button>}
    </Page>
  )
}
