// 画面と MCP で使う、テキスト形式の証憑の読み取り。

/** テキストとして表示できる証憑の種類。Windows は CSV を Excel の形式として送ることがあるので、拡張子も見る。 */
export function textKind({ mime_type, filename }: { mime_type: string; filename: string }): 'csv' | 'text' | undefined {
  if (mime_type === 'text/csv' || /\.csv$/i.test(filename)) return 'csv'
  if (mime_type.startsWith('text/')) return 'text'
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
