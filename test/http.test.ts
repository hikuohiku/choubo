import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createApp } from '../server/app.ts'
import { openDatabase } from '../server/db.ts'
import { renderPage, sha256 } from '../server/files.ts'
import { Service } from '../server/service.ts'

const TOKEN = 'x'.repeat(32)
const ORIGIN = 'http://choubo.test'

function setup(publicUrl?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'choubo-'))
  const app = createApp(new Service(openDatabase(dir), dir), TOKEN, publicUrl)
  const request = (path: string, init?: RequestInit) => app.fetch(new Request(ORIGIN + path, init))
  const connect = async (token = TOKEN) => {
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
        fetch: async (url, init) => app.fetch(new Request(url, init as RequestInit)),
      }),
    )
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args })
      return result as { isError?: boolean; structuredContent: any; content: { type: string; text: string; data: string }[] }
    }
    return { client, call }
  }
  return { dir, request, connect }
}

// 日本語フォントを埋め込んでいない PDF
function pdf(pages: number, text = '') {
  const hex = Buffer.from(text, 'utf16le').swap16().toString('hex')
  const content = `BT /F 40 Tf 20 200 Td <${hex}> Tj ET`
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    `<</Type/Pages/Count ${pages}/Kids[${Array.from({ length: pages }, (_, i) => `${i + 7} 0 R`).join(' ')}]>>`,
    '<</Type/Font/Subtype/Type0/BaseFont/MS-Gothic/Encoding/UniJIS-UTF16-H/DescendantFonts[4 0 R]>>',
    '<</Type/Font/Subtype/CIDFontType2/BaseFont/MS-Gothic/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 2>>/FontDescriptor 6 0 R>>',
    `<</Length ${content.length}>>stream\n${content}\nendstream`,
    '<</Type/FontDescriptor/FontName/MS-Gothic/Flags 4/FontBBox[0 -200 1000 900]/ItalicAngle 0/Ascent 859/Descent -141/CapHeight 700/StemV 80>>',
    ...Array<string>(pages).fill('<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 300]/Resources<</Font<</F 3 0 R>>>>/Contents 5 0 R>>'),
  ]
  return new Uint8Array(Buffer.from(`%PDF-1.7\n${objects.map((o, i) => `${i + 1} 0 obj${o}endobj\n`).join('')}trailer<</Root 1 0 R>>\n%%EOF`))
}
const META = { date: '2026-07-01', amount: 500, counterparty: '文具店' }
const form = (data: Uint8Array<ArrayBuffer>, name: string) => {
  const body = new FormData()
  body.set('file', new File([data], name, { type: 'application/pdf' }))
  return body
}

test('人が登録した証憑を、エージェントが見て記帳し、取り消すと未処理に戻る', async () => {
  const { request, connect } = setup()
  const { client, call } = await connect()
  const data = pdf(2)

  const uploaded = await request('/api/evidences', { method: 'POST', body: form(data, '領収書.pdf'), headers: { Origin: ORIGIN } })
  assert.equal(uploaded.status, 200)
  const { evidence } = (await uploaded.json()) as { evidence: { id: number; registered_by: string; mime_type: string } }
  assert.deepEqual([evidence.registered_by, evidence.mime_type], ['human', 'application/pdf'])

  const pool = await call('list_evidences', { status: 'unprocessed' })
  assert.deepEqual(pool.structuredContent.items.map((e: any) => e.id), [evidence.id])
  assert.deepEqual(JSON.parse(pool.content[0]!.text), pool.structuredContent)

  const view = await call('view_evidence', { id: evidence.id, page: 2 })
  assert.equal(view.content[1]!.type, 'image')
  assert.equal(Buffer.from(view.content[1]!.data, 'base64').subarray(0, 2).toString('hex'), 'ffd8')
  assert.equal((await call('view_evidence', { id: evidence.id, page: 3 })).isError, true)

  await call('update_evidence', { id: evidence.id, date: '2026-07-01', amount: 1100, counterparty: '文具店' })
  const created = await call('create_transactions', {
    transactions: [{
      date: '2026-07-01', description: '文具', counterparty: '文具店', evidence_ids: [evidence.id],
      debit: [{ account: '消耗品費', amount: 1100 }], credit: [{ account: '現金', amount: 1100 }],
    }],
  })
  const { transaction } = created.structuredContent.results[0]
  await call('update_transaction', { id: transaction.id, void_reason: '私用' })

  const statement = await (await request('/api/statement?year=2026')).json()
  assert.deepEqual(statement, (await call('get_statement', { year: 2026 })).structuredContent, 'API と MCP の結果が一致する')
  assert.equal((statement as any).unprocessed_evidence_count, 1)
  await client.close()
})

test('フォントを埋め込んでいない PDF でも、日本語の文字が画像に出る', async () => {
  const size = async (text: string) => (await renderPage(pdf(1, text), 'application/pdf', 1, 400))!.jpeg!.length
  // 描けない文字は、何も出ないか、どれも同じ形になる
  const [blank, a, b] = [await size(''), await size('領収書'), await size('髙㈱ｶ')]
  assert.ok(a > blank * 1.2 && b > blank * 1.2 && a !== b, `${blank}, ${a}, ${b}`)
})

test('エージェントは発行された URL へ1回だけファイルを送れる', async () => {
  const { request, connect } = setup()
  const { client, call } = await connect()
  const data = pdf(1)
  const { upload_url } = (await call('create_evidence_upload', META)).structuredContent
  const send = () => request(new URL(upload_url).pathname, { method: 'POST', body: form(data, 'a.pdf') })
  const { evidence } = (await (await send()).json()) as any
  assert.deepEqual([evidence.registered_by, evidence.amount, evidence.sha256], ['agent', 500, sha256(data)])
  assert.equal((await send()).status, 404)

  const file = await request(`/api/evidences/${evidence.id}/file`)
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), data)
  await client.close()
})

test('MCP はトークンがなければ使えず、入力の誤りはエラーとして返す', async () => {
  const { request, connect } = setup()
  assert.equal((await request('/mcp', { method: 'POST', body: '{}' })).status, 401)
  await assert.rejects(connect('wrong'))
  const { client, call } = await connect()
  assert.equal((await call('get_transaction', { id: 999 })).isError, true)
  assert.equal((await call('link_evidence', {})).isError, true)
  const { tools } = await client.listTools()
  assert.ok(tools.every((t) => t.title && t.description))
  const info = client.getServerVersion()!
  assert.equal(info.title, '帳簿')
  assert.match(info.icons![0]!.src, /^data:image\/png;base64,iVBOR/)
  assert.equal(tools.find((t) => t.name === 'list_evidences')!.annotations!.readOnlyHint, true)
  assert.ok(!tools.some((t) => /lock/.test(t.name)), '年の固定は人だけが行う')
  await client.close()
})

test('アップロード URL は接続に使ったホスト名で、元ファイルの URL は PUBLIC_URL で作る', async () => {
  const { client, call } = await setup('https://choubo.example').connect()
  const { upload_url } = (await call('create_evidence_upload', META)).structuredContent
  assert.ok(upload_url.startsWith(`${ORIGIN}/api/uploads/`))
  const { evidence } = (await call('register_evidence', { ...META, filename: 'a.csv', mime_type: 'text/csv', content: 'a' })).structuredContent
  assert.match((await call('view_evidence', { id: evidence.id })).content[0]!.text, /https:\/\/choubo\.example\/api\/evidences\//)
  await client.close()
})

test('アップロード URL は、有効でなければ本文を読まず、大きすぎるファイルを断る', async () => {
  const { request, connect } = setup()
  const { client, call } = await connect()
  const issue = async () => new URL((await call('create_evidence_upload', META)).structuredContent.upload_url).pathname
  const upload = async (data: string | Uint8Array<ArrayBuffer>, name: string) => {
    const body = new FormData()
    body.set('file', new File([data], name))
    return request(await issue(), { method: 'POST', body })
  }

  let read = 0
  const endless = new ReadableStream({ pull: (c) => (read++, c.enqueue(new Uint8Array(1024 * 1024))) }, { highWaterMark: 0 })
  const stream = (path: string) => request(path, { method: 'POST', body: endless, duplex: 'half' } as RequestInit)
  assert.equal((await stream('/api/uploads/unknown')).status, 404)
  assert.equal(read, 0)
  assert.equal((await stream(await issue())).status, 413)
  assert.ok(read <= 22, `${read} MB`)

  const huge = new Uint8Array(21 * 1024 * 1024)
  huge.set(pdf(1))
  assert.equal((await upload(huge, 'a.pdf')).status, 413)
  assert.equal((await call('list_evidences')).structuredContent.total, 0)

  for (const [name, type] of [['明細.CSV', 'text/csv'], ['a.eml', 'message/rfc822']] as const) {
    const res = await upload(`From: ${name}`, name)
    assert.equal(((await res.json()) as any).evidence.mime_type, type)
  }
  await client.close()
})

test('他のサイトからの書き込みと、HTML の証憑の実行を防ぐ', async () => {
  const { request, connect, dir } = setup()
  const crossSite = await request('/api/evidences', { method: 'POST', body: form(pdf(1), 'a.pdf'), headers: { Origin: 'https://evil.example' } })
  assert.equal(crossSite.status, 403)

  const { client, call } = await connect()
  const html = '<script>alert(1)</script>'
  const { evidence } = (await call('register_evidence', { ...META, filename: 'mail.html', mime_type: 'text/html', content: html })).structuredContent
  const file = await request(`/api/evidences/${evidence.id}/file`)
  assert.equal(file.headers.get('Content-Type'), 'application/octet-stream')
  assert.match(file.headers.get('Content-Disposition')!, /^attachment/)
  assert.equal(file.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.equal((await call('view_evidence', { id: evidence.id })).content[1]!.text, html)

  // 保存済みのファイルが書き換えられていたら返さない
  const stored = join(dir, 'evidences', evidence.sha256.slice(0, 2), evidence.sha256)
  await import('node:fs').then((fs) => fs.chmodSync(stored, 0o644))
  writeFileSync(stored, 'tampered')
  assert.equal((await request(`/api/evidences/${evidence.id}/file`)).status, 500)
  await client.close()
})

test('CSV とテキストの証憑も、一覧に出す画像ができる', async () => {
  const { request, connect } = setup()
  const { client, call } = await connect()
  const sizes = []
  for (const [filename, content] of [['a.csv', '会員,1\n日付,金額,店\n7/1,500,文具店'], ['a.txt', '合計 500円\n'.repeat(50)], ['b.csv', ' '], ['b.txt', '\n']] as const) {
    const { evidence } = (await call('register_evidence', { ...META, filename, mime_type: filename.endsWith('csv') ? 'text/csv' : 'text/plain', content })).structuredContent
    const res = await request(`/api/evidences/${evidence.id}/preview?size=thumbnail`)
    const image = new Uint8Array(await res.arrayBuffer())
    assert.deepEqual([res.status, image[0], image[1]], [200, 0xff, 0xd8], filename)
    sizes.push(image.length)
  }
  assert.ok(sizes[0]! > sizes[2]! && sizes[1]! > sizes[3]!, String(sizes))
  await client.close()
})

test('OpenAPI 仕様に全エンドポイントが載る', async () => {
  const { request } = setup()
  const spec = (await (await request('/api/openapi.json')).json()) as any
  assert.deepEqual(Object.keys(spec.paths).sort(), [
    '/accounts', '/evidences', '/evidences/{id}', '/evidences/{id}/file', '/evidences/{id}/preview', '/history', '/ledger',
    '/statement', '/transactions', '/transactions/{id}', '/trial-balance', '/year-lock',
  ])
  assert.ok(spec.components.schemas.Transaction)
  assert.equal((await request('/api/statement?year=abc')).status, 400)
})
