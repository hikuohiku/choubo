import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { openDatabase } from './db.ts'
import { Service } from './service.ts'

const { MCP_TOKEN, DATA_DIR = './data', PORT = '8080', PUBLIC_URL } = process.env
if (!MCP_TOKEN || MCP_TOKEN.length < 32) {
  console.error('MCP_TOKEN に32文字以上のトークンを設定してください（例: openssl rand -hex 32）')
  process.exit(1)
}

const db = openDatabase(DATA_DIR)
const server = serve({ fetch: createApp(new Service(db, DATA_DIR), MCP_TOKEN, PUBLIC_URL).fetch, port: Number(PORT) }, ({ port }) =>
  console.log(`http://localhost:${port}`),
)

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => server.close(() => {
    db.close()
    process.exit(0)
  }))
}
