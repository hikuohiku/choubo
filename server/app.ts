import { createHash, timingSafeEqual } from 'node:crypto'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { secureHeaders } from 'hono/secure-headers'
import { createApi } from './api.ts'
import { createMcp } from './mcp.ts'
import type { Service } from './service.ts'
import { UploadTickets } from './uploads.ts'

const digest = (s: string) => createHash('sha256').update(s).digest()

export function createApp(service: Service, mcpToken: string, publicUrl?: string) {
  const tickets = new UploadTickets()
  const mcp = createMcp(service, tickets, publicUrl)
  const expected = digest(`Bearer ${mcpToken}`)
  const app = new Hono()

  app.use(
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'blob:', 'data:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        frameAncestors: ["'none'"],
      },
    }),
  )
  app.get('/healthz', (c) => {
    service.db.prepare('SELECT 1').get()
    return c.text('ok')
  })
  app.all('/mcp', (c) => {
    if (!timingSafeEqual(digest(c.req.header('Authorization') ?? ''), expected)) {
      return c.json({ error: 'トークンが正しくありません' }, 401, { 'WWW-Authenticate': 'Bearer' })
    }
    return mcp.fetch(c.req.raw)
  })
  app.route('/api', createApi(service, tickets))
  app.all('/api/*', (c) => c.json({ error: 'この API はありません' }, 404))
  app.use('/assets/*', async (c, next) => {
    await next()
    if (c.res.ok) c.header('Cache-Control', 'public, max-age=31536000, immutable')
  })
  app.use(serveStatic({ root: './dist' }))
  return app
}
