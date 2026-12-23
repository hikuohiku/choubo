import { randomBytes } from 'node:crypto'
import type { EvidenceMeta } from './schema.ts'

const TTL_MS = 15 * 60 * 1000

export const MAX_TICKET_UPLOAD_BYTES = 20 * 1024 * 1024

// curl はこれらの形式を送らないので、拡張子から決める
const TYPES: Record<string, string> = { csv: 'text/csv', eml: 'message/rfc822' }
export const typeByExtension = (filename: string) => TYPES[filename.split('.').at(-1)!.toLowerCase()]

/** 1回だけ使えるアップロード URL と、その証憑に付ける情報を預かる。 */
export class UploadTickets {
  private readonly tickets = new Map<string, { meta: EvidenceMeta; expires: number }>()

  issue(meta: EvidenceMeta): string {
    for (const [ticket, { expires }] of this.tickets) if (expires < Date.now()) this.tickets.delete(ticket)
    const ticket = randomBytes(24).toString('base64url')
    this.tickets.set(ticket, { meta, expires: Date.now() + TTL_MS })
    return ticket
  }

  take(ticket: string): EvidenceMeta | undefined {
    const found = this.tickets.get(ticket)
    this.tickets.delete(ticket)
    return found && found.expires >= Date.now() ? found.meta : undefined
  }
}
