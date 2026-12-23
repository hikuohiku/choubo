import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { type Canvas, createCanvas, GlobalFonts, loadImage } from '@napi-rs/canvas'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { csvHeading, parseCsv, readText, type TextKind } from './text.ts'

const { resolve } = createRequire(import.meta.url)
const PDFJS = dirname(resolve('pdfjs-dist/package.json'))
// PDF に埋め込まれていないフォントの代わりに使う。ないと、その文字が黙って消える
for (const file of ['400Regular/BIZUDGothic_400Regular.ttf', '700Bold/BIZUDGothic_700Bold.ttf']) {
  for (const family of ['sans-serif', 'serif', 'monospace']) {
    GlobalFonts.registerFromPath(resolve(`@expo-google-fonts/biz-udgothic/${file}`), family)
  }
}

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

const IMAGES = ['image/jpeg', 'image/png', 'image/gif']

let rendering: Promise<unknown> = Promise.resolve()

/** 証憑の1ページを、長辺が maxSize 以下の JPEG にする。描画できない形式なら undefined を返す。 */
// 一覧のサムネイルが同時に来てもメモリが足りるように、1件ずつ描画する
// ponytail: PDF の描画中は他の応答も待つ。同時に使う人が増えたら worker_threads に移す
export function renderPage(...args: Parameters<typeof render>) {
  const result = rendering.then(() => render(...args))
  rendering = result.catch(() => {})
  return result
}

async function render(data: Uint8Array, mimeType: string, page: number, maxSize: number) {
  if (IMAGES.includes(mimeType)) {
    if (page > 1) return { pages: 1, jpeg: undefined }
    const image = await loadImage(data)
    const scale = Math.min(maxSize / Math.max(image.width, image.height), 1)
    const canvas = whiteCanvas(image.width * scale, image.height * scale)
    const context = canvas.getContext('2d')
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return { pages: 1, jpeg: await toJpeg(canvas) }
  }
  if (mimeType !== 'application/pdf') return undefined
  const task = getDocument({
    data: data.slice(), // pdf.js は渡した配列を空にする
    cMapUrl: `${PDFJS}/cmaps/`,
    standardFontDataUrl: `${PDFJS}/standard_fonts/`,
    wasmUrl: `${PDFJS}/wasm/`,
    iccUrl: `${PDFJS}/iccs/`,
    useSystemFonts: true,
    verbosity: 0,
  })
  try {
    const doc = await task.promise
    if (page > doc.numPages) return { pages: doc.numPages, jpeg: undefined }
    const p = await doc.getPage(page)
    const { width, height } = p.getViewport({ scale: 1 })
    const viewport = p.getViewport({ scale: maxSize / Math.max(width, height) })
    const canvas = whiteCanvas(viewport.width, viewport.height)
    await p.render({ canvas: canvas as never, viewport }).promise
    return { pages: doc.numPages, jpeg: await toJpeg(canvas) }
  } finally {
    await task.destroy()
  }
}

const THUMBNAIL = 400
const LINE = 34

/** CSV・テキスト・メールの先頭を、正方形の JPEG にする。CSV は見出しの行から、罫線付きで描く。 */
export async function renderTextThumbnail(data: Uint8Array<ArrayBuffer>, kind: TextKind) {
  const canvas = whiteCanvas(THUMBNAIL, THUMBNAIL)
  const context = canvas.getContext('2d')
  const text = await readText(data, kind)
  const count = Math.ceil(THUMBNAIL / LINE)
  const baseline = (row: number) => row * LINE + 25
  context.font = '22px sans-serif'
  context.fillStyle = '#16241d'
  if (kind !== 'csv') {
    const lines: string[] = []
    for (const paragraph of text.split(/[\r\n]+/)) {
      if (lines.length >= count) break
      if (!paragraph.trim()) continue
      lines.push('')
      for (const char of paragraph.slice(0, 1000)) {
        if (context.measureText(lines.at(-1) + char).width > THUMBNAIL - 24) lines.push('')
        lines[lines.length - 1] += char
      }
    }
    lines.slice(0, count).forEach((line, i) => context.fillText(line, 12, baseline(i)))
    return toJpeg(canvas)
  }
  const all = parseCsv(text)
  const rows = all.slice(Math.max(0, csvHeading(all))).slice(0, count)
  context.fillStyle = '#e1eee6'
  context.fillRect(0, 0, THUMBNAIL, LINE)
  for (let column = 0, x = 0; x < THUMBNAIL && column < (rows[0]?.length ?? 0); column++) {
    const width = Math.min(Math.max(...rows.map((row) => context.measureText(row[column] ?? '').width)), 200) + 20
    context.save()
    context.beginPath()
    context.rect(x, 0, width - 6, THUMBNAIL)
    context.clip()
    context.fillStyle = '#16241d'
    rows.forEach((row, i) => context.fillText(row[column] ?? '', x + 10, baseline(i)))
    context.restore()
    x += width
    context.fillStyle = '#c3d8cc'
    context.fillRect(x, 0, 2, THUMBNAIL)
  }
  context.fillStyle = '#c3d8cc'
  for (let y = LINE; y < THUMBNAIL; y += LINE) context.fillRect(0, y, THUMBNAIL, 2)
  return toJpeg(canvas)
}

function whiteCanvas(width: number, height: number): Canvas {
  const canvas = createCanvas(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)))
  const context = canvas.getContext('2d')
  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  return canvas
}

const toJpeg = async (canvas: Canvas) => new Uint8Array(await canvas.encode('jpeg', 85))
