import { hc, parseResponse, type DetailedError } from 'hono/client'
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { Api } from '../server/api.ts'

export const api = hc<Api>('/api')
export { parseResponse }

/** サーバーが返した理由を取り出す。応答がなければ接続の失敗として offline を返す。 */
export function messageOf(e: unknown, offline = 'サーバーに接続できません。Tailscaleの接続を確かめてください。'): string {
  const data = (e as DetailedError).detail?.data as { error?: unknown } | undefined
  if (typeof data?.error === 'string') return data.error
  return offline
}

/** データを読み込む。読み直しの間は前の内容を表示し続ける。 */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ data?: T; error?: string }>({})
  const [version, setVersion] = useState(0)
  useEffect(() => {
    let current = true
    load().then(
      (data) => current && setState({ data }),
      (e) => current && setState((s) => ({ ...s, error: messageOf(e) })),
    )
    return () => {
      current = false
    }
  }, [...deps, version])
  return { ...state, reload: useCallback(() => setVersion((v) => v + 1), []) }
}

// ---- 画面の切り替え（#/path?key=value）

const subscribe = (fn: () => void) => {
  addEventListener('hashchange', fn)
  return () => removeEventListener('hashchange', fn)
}

export function useRoute() {
  const hash = useSyncExternalStore(subscribe, () => location.hash)
  const [path = '', search = ''] = hash.replace(/^#\/?/, '').split('?')
  const [page = '', id] = path.split('/')
  return { page: page || 'evidences', id: id ? Number(id) : undefined, params: new URLSearchParams(search) }
}

/** 検索条件を URL に反映する。戻るボタンで一覧に戻ったときに同じ条件で開ける。 */
export function setParams(values: Record<string, string>) {
  const [path, search] = location.hash.split('?')
  const params = new URLSearchParams(search)
  for (const [key, value] of Object.entries(values)) value ? params.set(key, value) : params.delete(key)
  location.replace(`${path || '#/evidences'}?${params}`)
}

/** 画面をまたいで使う値を端末に保存する。 */
export function useStored<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      return JSON.parse(localStorage.getItem(key)!) ?? initial
    } catch {
      return initial
    }
  })
  useEffect(() => localStorage.setItem(key, JSON.stringify(value)), [key, value])
  return [value, setValue] as const
}

/** 画面の幅が、左にメニューを置いて表を並べられるほど広いか。style.css の幅と合わせる。 */
const wide = matchMedia('(min-width: 64rem)')
export const useWide = () =>
  useSyncExternalStore((fn) => (wide.addEventListener('change', fn), () => wide.removeEventListener('change', fn)), () => wide.matches)

// ---- 表示

/** 金額。負の数は帳簿の慣習に従って △ を付ける。 */
export const yen = (n: number) => (n < 0 ? '△' : '') + Math.abs(n).toLocaleString('ja-JP')

const inTokyo = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', ...options })
const time = inTokyo({ hour: 'numeric', minute: '2-digit' })
const day = inTokyo({ month: 'numeric', day: 'numeric' })
const fullDay = inTokyo({ year: 'numeric', month: 'numeric', day: 'numeric' })

/** 登録や変更の日時。今日と昨日はそう書き、今年でなければ年も付ける。 */
export function dateTime(iso: string) {
  const at = new Date(iso)
  const now = Date.now()
  const date = fullDay.format(at)
  const label = date === fullDay.format(now) ? '今日' : date === fullDay.format(now - 86_400_000) ? '昨日'
    : date.split('/')[0] === fullDay.format(now).split('/')[0] ? day.format(at) : date
  return `${label} ${time.format(at)}`
}

/** 2026-12-05 → 12/05 */
export const monthDay = (date: string) => date.slice(5).replace('-', '/')
