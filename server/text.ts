// 画面と MCP で使う、テキスト形式の証憑の読み取り。
import PostalMime from 'postal-mime'

export type TextKind = 'csv' | 'text' | 'mail'

/** テキストとして表示できる証憑の種類。MIME タイプが環境によって変わるので、拡張子も見る。Windows は CSV を Excel の形式として送ることがある。 */
export function textKind({ mime_type, filename }: { mime_type: string; filename: string }): TextKind | undefined {
  if (mime_type === 'text/csv' || /\.csv$/i.test(filename)) return 'csv'
  if (mime_type === 'message/rfc822' || /\.eml$/i.test(filename)) return 'mail'
  if (mime_type.startsWith('text/')) return 'text'
}

/** 証憑を、人が読めるテキストにする。 */
export const readText = async (data: Uint8Array<ArrayBuffer>, kind: TextKind) => (kind === 'mail' ? mailText(data) : decodeText(data))

/** メール（.eml）の差出人・日時・件名と本文。日時は日本時間にする。 */
async function mailText(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const { from, date, subject, text, html } = await PostalMime.parse(data)
  const sent = new Date(date ?? '')
  return [
    `差出人: ${from?.name ?? ''} <${from?.address ?? ''}>`,
    `日時: ${Number.isNaN(sent.getTime()) ? (date ?? '') : sent.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}`,
    `件名: ${subject ?? ''}`,
    '',
    (text?.trim() ? text : htmlText(html ?? '')).replace(/[^\S\n]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim(),
  ].join('\n')
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", yen: '¥', copy: '©', reg: '®', trade: '™', ndash: '–', mdash: '—', zwnj: '' }

// ponytail: 主なタグと文字参照だけを扱う。読めないメールが出たら html-to-text に替える
function htmlText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->|<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/<\/?(?:br|p|div|tr|table|li|ul|ol|h[1-6]|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, dec, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? all
      const code = hex ? parseInt(hex, 16) : Number(dec)
      return code <= 0x10ffff ? String.fromCodePoint(code) : all
    })
    .replace(/[\u200b-\u200f\u034f\u00ad\ufeff]/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/^ /gm, '')
}

/** UTF-8 か Shift_JIS のテキストを読む。先頭の BOM は除く。 */
export function decodeText(data: Uint8Array<ArrayBuffer>): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return new TextDecoder('shift_jis').decode(data)
  }
}

/** CSV を行ごとの値に分ける。引用符の中のカンマと改行は値に含める。空行は除く。 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [[]]
  for (const [, quoted, plain, end] of text.matchAll(/(?:"((?:[^"]|"")*)"|([^,\r\n]*))(,|\r\n|\r|\n|$)/g)) {
    rows.at(-1)!.push(quoted?.replaceAll('""', '"') ?? plain!)
    if (end === '') break
    if (end !== ',') rows.push([])
  }
  return rows.filter((row) => row.some((value) => value !== ''))
}

/** 列がそろった最初の行を見出しとみなし、その位置を返す。その前には、会員情報などの行が付くことがある。 */
export function csvHeading(rows: string[][]): number {
  const columns = Math.max(...rows.map((row) => row.length))
  return rows.findIndex((row) => row.length === columns)
}
