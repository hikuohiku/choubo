// 画面向け API。スキーマは schema.ts、処理は service.ts と reports.ts にある。
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'
import { csrf } from 'hono/csrf'
import { bodyLimit } from 'hono/body-limit'
import { createMiddleware } from 'hono/factory'
import * as reports from './reports.ts'
import * as S from './schema.ts'
import { AppError, type Service } from './service.ts'
import { MAX_TICKET_UPLOAD_BYTES, typeByExtension, type UploadTickets } from './uploads.ts'

export const MAX_UPLOAD_BYTES = 30 * 1024 * 1024

const ok = <T extends z.ZodType>(schema: T) => ({
  200: { description: 'OK', content: { 'application/json': { schema } } },
})
const body = <T extends z.ZodType>(schema: T) => ({
  body: { required: true, content: { 'application/json': { schema } } },
})
const form = <T extends z.ZodType>(schema: T) => ({
  body: { required: true, content: { 'multipart/form-data': { schema } } },
})

export async function readUpload(file: File) {
  return { data: new Uint8Array(await file.arrayBuffer()), filename: file.name.normalize('NFC'), mimeType: file.type }
}

// ブラウザで直接開いてもスクリプトが動かない形式。ほかはダウンロードさせる
const INLINE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'application/pdf']

export function createApi(service: Service, tickets: UploadTickets) {
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) return c.json({ error: z.prettifyError(result.error) }, 400)
    },
  })
  app.onError((e, c) => {
    if (e instanceof AppError) return c.json({ error: e.message }, e.status)
    if ('getResponse' in e) return (e as { getResponse(): Response }).getResponse()
    console.error(e)
    return c.json({ error: 'サーバーで問題が発生しました' }, 500)
  })

  // エージェント用のアップロード先。create_evidence_upload が発行した URL だけを受け付ける。
  // インターネットに公開するので、URL が有効だと確かめるまで本文を読まない
  app.post(
    '/uploads/:ticket',
    createMiddleware<{ Variables: { meta: S.EvidenceMeta } }>(async (c, next) => {
      const meta = tickets.take(c.req.param('ticket')!)
      if (!meta) return c.json({ error: 'アップロード URL が無効か、使用済みか、期限切れです' }, 404)
      c.set('meta', meta)
      await next()
    }),
    bodyLimit({
      maxSize: MAX_TICKET_UPLOAD_BYTES,
      onError: (c) => c.json({ error: 'ファイルが大きすぎます（上限 20 MB）。画面から登録するよう人に頼んでください' }, 413),
    }),
    async (c) => {
      const { file } = await c.req.parseBody()
      if (!(file instanceof File)) return c.json({ error: 'file という名前でファイルを送ってください' }, 400)
      const upload = await readUpload(file)
      const mimeType = typeByExtension(upload.filename) ?? upload.mimeType
      return c.json(service.registerEvidence({ ...upload, mimeType }, c.get('meta'), 'agent'))
    },
  )

  app.use(bodyLimit({ maxSize: MAX_UPLOAD_BYTES, onError: (c) => c.json({ error: 'ファイルが大きすぎます（上限 30 MB）' }, 413) }))
  app.use(csrf())

  const routes = app
    .openapi(
      createRoute({ method: 'get', path: '/evidences', request: { query: S.ListEvidences }, responses: ok(S.EvidenceList) }),
      (c) => c.json(service.listEvidences(c.req.valid('query')), 200),
    )
    .openapi(
      createRoute({ method: 'post', path: '/evidences', request: form(S.UploadEvidence), responses: ok(S.RegisteredEvidence) }),
      async (c) => c.json(service.registerEvidence(await readUpload(c.req.valid('form').file), {}, 'human'), 200),
    )
    .openapi(
      createRoute({ method: 'get', path: '/evidences/{id}', request: { params: S.IdParam }, responses: ok(S.EvidenceDetail) }),
      (c) => c.json(service.getEvidenceDetail(c.req.valid('param').id), 200),
    )
    .openapi(
      createRoute({
        method: 'patch',
        path: '/evidences/{id}',
        request: { params: S.IdParam, ...body(S.UpdateEvidence) },
        responses: ok(S.Evidence),
      }),
      (c) => c.json(service.updateEvidence(c.req.valid('param').id, c.req.valid('json'), 'human'), 200),
    )
    .openapi(
      createRoute({
        method: 'get',
        path: '/evidences/{id}/file',
        request: { params: S.IdParam },
        responses: { 200: { description: '元ファイル', content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } } } },
      }),
      (c) => {
        const { evidence, data } = service.readEvidenceFile(c.req.valid('param').id)
        const inline = INLINE_TYPES.includes(evidence.mime_type)
        return new Response(data, {
          headers: {
            'Content-Type': inline ? evidence.mime_type : 'application/octet-stream',
            'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(evidence.filename)}`,
            'Cache-Control': 'private, max-age=31536000, immutable',
          },
        }) as never
      },
    )
    .openapi(
      createRoute({
        method: 'get',
        path: '/evidences/{id}/preview',
        request: {
          params: S.IdParam,
          query: z.object({ page: z.coerce.number<string>().int().min(1).default(1), size: z.enum(['thumbnail', 'full']).default('full') }),
        },
        responses: {
          200: { description: '1ページ分の画像', content: { 'image/jpeg': { schema: z.string().openapi({ format: 'binary' }) } } },
          404: { description: '画像にできない形式、またはページがない', content: { 'application/json': { schema: S.ErrorBody } } },
        },
      }),
      async (c) => {
        const { page, size } = c.req.valid('query')
        const { id } = c.req.valid('param')
        const preview = size === 'thumbnail' ? await service.thumbnailOf(id) : (await service.previewEvidence(id, page, 1600)).preview
        if (!preview?.jpeg) return c.json({ error: 'プレビューを表示できません' }, 404)
        return new Response(preview.jpeg, {
          headers: {
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'private, max-age=31536000, immutable',
            'X-Page-Count': String(preview.pages),
          },
        }) as never
      },
    )
    .openapi(
      createRoute({ method: 'get', path: '/transactions', request: { query: S.ListTransactions }, responses: ok(S.TransactionList) }),
      (c) => c.json(service.listTransactions(c.req.valid('query')), 200),
    )
    .openapi(
      createRoute({ method: 'get', path: '/transactions/{id}', request: { params: S.IdParam }, responses: ok(S.TransactionDetail) }),
      (c) => c.json(service.getTransactionDetail(c.req.valid('param').id), 200),
    )
    .openapi(createRoute({ method: 'get', path: '/accounts', responses: ok(S.AccountList) }), (c) =>
      c.json(service.listAccounts(), 200),
    )
    .openapi(
      createRoute({ method: 'get', path: '/trial-balance', request: { query: S.TrialBalanceQuery }, responses: ok(S.TrialBalance) }),
      (c) => c.json(reports.trialBalance(service.db, c.req.valid('query')), 200),
    )
    .openapi(
      createRoute({ method: 'get', path: '/ledger', request: { query: S.LedgerQuery }, responses: ok(S.Ledger) }),
      (c) => c.json(reports.ledger(service.db, c.req.valid('query')), 200),
    )
    .openapi(
      createRoute({ method: 'get', path: '/statement', request: { query: S.StatementQuery }, responses: ok(S.Statement) }),
      (c) => c.json(reports.statement(service.db, c.req.valid('query')), 200),
    )
    .openapi(createRoute({ method: 'get', path: '/year-lock', responses: ok(S.YearLock) }), (c) =>
      c.json(service.getYearLock(), 200),
    )
    .openapi(
      createRoute({ method: 'put', path: '/year-lock', request: body(S.YearLock), responses: ok(S.YearLock) }),
      (c) => c.json(service.setYearLock(c.req.valid('json'), 'human'), 200),
    )
    .openapi(
      createRoute({ method: 'get', path: '/history', request: { query: S.HistoryQuery }, responses: ok(S.HistoryList) }),
      (c) => c.json(service.listHistory(c.req.valid('query')), 200),
    )

  app.doc31('/openapi.json', { openapi: '3.1.0', info: { title: 'choubo', version: '1' }, servers: [{ url: '/api' }] })
  return routes
}

export type Api = ReturnType<typeof createApi>
