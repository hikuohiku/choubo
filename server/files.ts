import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as mupdf from 'mupdf'

export const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

const pathOf = (dataDir: string, hash: string) => join(dataDir, 'evidences', hash.slice(0, 2), hash)

/** 元ファイルを SHA-256 の名前で保存する。同じ内容のファイルがあれば何もしない。 */
export function saveFile(dataDir: string, data: Uint8Array): string {
  const hash = sha256(data)
  const path = pathOf(dataDir, hash)
  if (existsSync(path)) return hash
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${randomUUID()}.tmp`
  const fd = openSync(tmp, 'wx', 0o444)
  try {
    for (let written = 0; written < data.length; ) written += writeSync(fd, data, written)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, path)
  return hash
}

/** 元ファイルを読み、登録時のハッシュと一致することを確かめる。 */
export function readFile(dataDir: string, hash: string): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(readFileSync(pathOf(dataDir, hash)))
  if (sha256(data) !== hash) throw new Error(`証憑ファイルが登録時の内容と一致しません: ${hash}`)
  return data
}

/** 先頭のバイト列から形式を判定する。判定できなければ undefined を返す。 */
export function sniffMimeType(data: Uint8Array): string | undefined {
  const head = Buffer.from(data.subarray(0, 16)).toString('latin1')
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (head.startsWith('GIF8')) return 'image/gif'
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp'
  if (/^....ftyp(heic|heix|hevc|mif1|msf1)/s.test(head)) return 'image/heic'
  if (head.startsWith('%PDF-')) return 'application/pdf'
}

// mupdf が描画できる形式
const RENDERABLE = ['image/jpeg', 'image/png', 'image/gif', 'application/pdf']

/** 証憑の1ページを、長辺が maxSize 以下の JPEG にする。描画できない形式なら undefined を返す。 */
// ponytail: 同期処理なので描画中（数百 ms）は他の応答が待つ。同時に使う人が増えたら worker_threads に移す
export function renderPage(data: Uint8Array, mimeType: string, page: number, maxSize: number) {
  if (!RENDERABLE.includes(mimeType)) return undefined
  const doc = mupdf.Document.openDocument(data, mimeType)
  try {
    const pages = doc.countPages()
    if (page > pages) return { pages, jpeg: undefined }
    const p = doc.loadPage(page - 1)
    const [x0, y0, x1, y1] = p.getBounds()
    const fit = maxSize / Math.max(x1 - x0, y1 - y0)
    const scale = mimeType === 'application/pdf' ? fit : Math.min(fit, 1)
    const pixmap = p.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true)
    const jpeg = new Uint8Array(pixmap.asJPEG(85, false))
    pixmap.destroy()
    p.destroy()
    return { pages, jpeg }
  } finally {
    doc.destroy()
  }
}
