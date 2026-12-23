import '@fontsource/biz-udpgothic/400.css'
import '@fontsource/biz-udpgothic/700.css'
import './style.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HistoryPage, Journal, Ledger, TrialBalance } from './books.tsx'
import { EvidenceDetail, Evidences, useUploads } from './evidences.tsx'
import { api, parseResponse, useLoad, useRoute, useStored } from './lib.ts'
import { StatementPage } from './statement.tsx'
import { YearSelect } from './ui.tsx'

const BOOKS = [
  ['journal', '仕訳帳'],
  ['ledger', '総勘定元帳'],
  ['trial-balance', '試算表'],
  ['statement', '決算書'],
  ['history', '変更履歴'],
] as const

function App() {
  const route = useRoute()
  const { id } = route
  // 取引は、仕訳帳の上に重ねて開く
  const page = route.page === 'transactions' ? 'journal' : route.page
  const [year, setYear] = useStored('year', new Date().getFullYear())
  const uploads = useUploads()
  const unprocessed = useLoad(
    async () => (await parseResponse(api.evidences.$get({ query: { status: 'unprocessed', limit: '1' } }))).total,
    [route.page, id, uploads.sent],
  )
  const inBooks = page !== 'evidences'
  const current = (active: boolean) => (active ? 'page' : undefined)
  const badge = unprocessed.data ? <span className="badge" aria-label={`未処理 ${unprocessed.data}件`}>{unprocessed.data}</span> : null
  const books = BOOKS.map(([path, label]) => <a key={path} href={`#/${path}`} aria-current={current(page === path)}>{label}</a>)
  const props = { year, setYear }

  return (
    <>
      <nav className="tabs" aria-label="メニュー">
        <a href="#/evidences" aria-current={current(!inBooks)}>証憑</a>
        <a href="#/journal" aria-current={current(inBooks)}>帳簿</a>
      </nav>
      <nav className="rail" aria-label="メニュー">
        <YearSelect {...props} />
        <a href="#/evidences" aria-current={current(!inBooks)}>証憑{badge}</a>
        <h2>帳簿</h2>
        {books}
      </nav>
      <div className="content">
        {inBooks && <nav className="segments" aria-label="帳簿の種類">{books}</nav>}
        {page === 'evidences' && (id ? <EvidenceDetail key={id} id={id} /> : <Evidences uploads={uploads} />)}
        {page === 'journal' && <Journal {...props} selected={id} />}
        {page === 'ledger' && <Ledger {...props} />}
        {page === 'trial-balance' && <TrialBalance {...props} />}
        {page === 'statement' && <StatementPage {...props} />}
        {page === 'history' && <HistoryPage />}
      </div>
    </>
  )
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
