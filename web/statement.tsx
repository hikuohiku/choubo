import { useState } from 'react'
import type { Statement } from '../server/schema.ts'
import { api, messageOf, parseResponse, useLoad, yen } from './lib.ts'
import { Failure, Page, YearSelect, type YearProps } from './ui.tsx'

const circled = (n: number) => String.fromCodePoint(n <= 20 ? 0x2460 + n - 1 : n <= 35 ? 0x3251 + n - 21 : 0x32b1 + n - 36)
const SUBTOTALS = [1, 7, 32, 33, 43]

/** 押すと、確定申告書等作成コーナーに貼り付けられる数字だけの形でコピーする金額。 */
function Copyable({ value }: { value: number | null }) {
  const [copied, setCopied] = useState(false)
  if (!value) return <td className="num zero">{value === null ? null : 0}</td>
  const copy = async () => {
    await navigator.clipboard.writeText(String(value))
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  // クリップボードは HTTPS か localhost でしか使えない
  return <td className="num">{navigator.clipboard ? <button className="copy" onClick={copy} aria-label={`${yen(value)}をコピー`}>{copied ? <span role="status">コピー済み</span> : yen(value)}</button> : yen(value)}</td>
}

const Income = ({ rows }: { rows: Statement['income'] }) => (
  <table className="ledger income">
    <thead><tr><th>行</th><th>科目</th><th className="num">金額</th></tr></thead>
    <tbody>
      {rows.map((r, i) => (
        <tr key={i} className={SUBTOTALS.includes(r.no ?? 0) ? 'subtotal' : r.amount ? '' : 'unused'}>
          <td>{r.no === null ? '—' : circled(r.no)}</td><td>{r.label}</td><Copyable value={r.label ? r.amount : null} />
        </tr>
      ))}
    </tbody>
  </table>
)

function BalanceSheet({ title, rows }: { title: string; rows: Statement['assets'] }) {
  const row = (r: Statement['assets'][number]) => (
    <tr key={r.label} className={r.opening || r.closing ? '' : 'unused'}><td>{r.label}</td><Copyable value={r.opening} /><Copyable value={r.closing} /></tr>
  )
  return (
    <table className="ledger">
      <thead><tr><th>{title}</th><th className="num">期首</th><th className="num">期末</th></tr></thead>
      <tbody>{rows.slice(0, -1).map(row)}</tbody>
      <tfoot>{rows.slice(-1).map(row)}</tfoot>
    </table>
  )
}

function YearLock({ year }: { year: number }) {
  const { data, error, reload } = useLoad(() => parseResponse(api['year-lock'].$get()), [])
  const [failure, setFailure] = useState<string>()
  if (!data) return <Failure message={error} />
  const lockedThrough = data.locked_through_year
  const locked = lockedThrough !== null && year <= lockedThrough
  const set = async (locked_through_year: number | null) => {
    try {
      await parseResponse(api['year-lock'].$put({ json: { locked_through_year } }))
      setFailure(undefined)
    } catch (e) {
      setFailure(messageOf(e))
    }
    reload()
  }
  return (
    <section className="lock">
      <div>
        <h2>{locked ? `${lockedThrough}年以前の取引は固定済み` : `${year}年以前の取引を固定`}</h2>
        <p className="sub">
          {locked
            ? `${lockedThrough}年以前の取引は変更できません。証憑のひも付けはできます。`
            : `申告後に${year}年以前の取引を変更できなくします。固定しても証憑のひも付けはでき、いつでも解除できます。`}
        </p>
      </div>
      <button onClick={() => set(locked ? null : year)}>{locked ? '固定を解除する' : '取引を固定する'}</button>
      <Failure message={failure} />
    </section>
  )
}

export function StatementPage({ year, setYear }: YearProps) {
  const { data: s, error } = useLoad(() => parseResponse(api.statement.$get({ query: { year: String(year) } })), [year])
  // 様式の3列と同じ区切り。使っていない空欄の行も番号だけ出し、様式と見比べられるようにする
  const column = (from: number, to: number) => {
    const numbered = Array.from({ length: to - from + 1 }, (_, i) => s!.income.find((r) => r.no === from + i) ?? { no: from + i, label: '', amount: 0 })
    return from === 17 ? numbered.toSpliced(14, 0, ...s!.income.filter((r) => r.no === null)) : numbered
  }
  return (
    <Page title="決算書用の集計" controls={<YearSelect year={year} setYear={setYear} />}>
      <Failure message={error} />
      {s && (
        <>
          {s.unprocessed_evidence_count > 0 && <p className="failure"><a href="#/evidences">未処理の証憑が{s.unprocessed_evidence_count}件</a>あるため、金額が変わる可能性があります。</p>}
          {s.income.some((r) => r.no === null) && <p className="failure">経費の科目が空欄の行に収まりません。「—」の科目を雑費などにまとめるよう、エージェントに頼んでください。</p>}
          <p className="sub">国税庁の青色申告決算書（一般用・令和8年分以降用）と同じ並びです。丸数字は行番号を示します。金額を押すとコピーできます。</p>
          <h2>損益計算書</h2>
          <div className="columns three">
            <Income rows={column(1, 16)} />
            <Income rows={column(17, 33)} />
            <Income rows={column(34, 43)} />
          </div>
          <p className="sub">青色申告特別控除額と所得金額は、確定申告書等作成コーナーで計算してください。</p>
          <h2>貸借対照表</h2>
          <div className="columns">
            <BalanceSheet title="資産の部" rows={s.assets} />
            <BalanceSheet title="負債・資本の部" rows={s.liabilities} />
          </div>
          <h2>月別売上（収入）金額及び仕入金額</h2>
          <div className="columns">
            <table className="ledger monthly">
              <thead><tr><th>月</th><th className="num">売上（収入）金額</th><th className="num">仕入金額</th></tr></thead>
              <tbody>
                {s.monthly.map((m) => <tr key={m.month}><td>{m.month}</td><Copyable value={m.sales} /><Copyable value={m.purchases} /></tr>)}
                <tr><td>家事消費等</td><Copyable value={s.household} /><Copyable value={null} /></tr>
                <tr><td>雑収入</td><Copyable value={s.misc_income} /><Copyable value={null} /></tr>
              </tbody>
              <tfoot><tr><td>計</td><Copyable value={s.income[0]!.amount} /><Copyable value={s.monthly.reduce((total, m) => total + m.purchases, 0)} /></tr></tfoot>
            </table>
            <YearLock year={year} />
          </div>
        </>
      )}
    </Page>
  )
}
