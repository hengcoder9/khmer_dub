import { create } from 'zustand'
import type { SharePlatform } from '@shared/share'
import { api } from '@/lib/api'
import { acct, useAccount } from './account'

export interface ShareAccount {
  id: string
  name: string
  avatar?: string | null
  /** Facebook: the Pages the user allowed */
  pages?: Array<{ id: string; name: string; picture?: string | null }>
}

export interface ShareStatus {
  youtube: { configured: boolean; account: ShareAccount | null }
  facebook: { configured: boolean; account: ShareAccount | null }
  tiktok: { configured: boolean; account: ShareAccount | null }
  telegram: { configured: boolean; apiId: number; apiHash: string }
}

export interface TgMe {
  id: string
  name: string
  username?: string
  phone?: string
}

export type TgLogin =
  | { status: 'idle' }
  | { status: 'qr'; url: string; expires: number }
  | { status: 'code'; viaApp: boolean }
  | { status: 'password'; hint: string }
  | { status: 'done'; me: TgMe }
  | { status: 'error'; error: string }

export interface TgChat {
  id: string
  title: string
  kind: 'channel' | 'group' | 'user' | 'saved'
  username?: string
}

interface ShareStore {
  status: ShareStatus | null
  tg: { connected: boolean; me: TgMe | null }
  error: string | null
}

export const useShare = create<ShareStore>()(() => ({ status: null, tg: { connected: false, me: null }, error: null }))

/** Connected accounts (account server) + this PC's Telegram login. */
export async function loadShare(): Promise<void> {
  const [st, tg] = await Promise.allSettled([
    useAccount.getState().signedIn ? acct<ShareStatus>('share/status') : Promise.reject(new Error('Sign in to connect your accounts')),
    api<ShareStore['tg']>('/share/telegram/status')
  ])
  useShare.setState({
    status: st.status === 'fulfilled' ? st.value : useShare.getState().status,
    error: st.status === 'rejected' ? (st.reason as Error).message : null,
    tg: tg.status === 'fulfilled' ? tg.value : useShare.getState().tg
  })
}

/** YouTube / Facebook / TikTok: consent in the browser, the server keeps the login; the app waits for it. */
export async function connectPlatform(p: Exclude<SharePlatform, 'telegram'>, signal: AbortSignal, onLink?: (reopen: () => void) => void): Promise<void> {
  const { state, url, expiresIn } = await acct<{ state: string; url: string; expiresIn: number }>('share/connect/start', { platform: p })
  const open = () => window.api.account.openPayUrl(url)
  open()
  onLink?.(open)
  const until = Date.now() + (expiresIn || 600) * 1000
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000))
    if (signal.aborted) throw new Error('Canceled')
    let r: { pending?: boolean; status?: ShareStatus }
    try {
      r = await acct('share/connect/poll', { state })
    } catch (e) {
      if (useAccount.getState().offline) continue
      throw e
    }
    if (!r.pending) {
      if (r.status) useShare.setState({ status: r.status })
      return
    }
  }
  throw new Error('Connecting timed out — try again')
}

export async function disconnectPlatform(p: SharePlatform): Promise<void> {
  if (p === 'telegram') {
    await api('/share/telegram/logout', { method: 'POST', body: '{}' })
    useShare.setState({ tg: { connected: false, me: null } })
    return
  }
  const r = await acct<{ status: ShareStatus }>('share/disconnect', { platform: p })
  useShare.setState({ status: r.status })
}

/** A fresh upload token for one post (never stored in the app). */
export const shareToken = (p: Exclude<SharePlatform, 'telegram'>, pageId?: string) =>
  acct<{ accessToken: string; pageId?: string }>('share/token', { platform: p, pageId: pageId ?? '' })

// ───────── Telegram login (runs in the backend) ─────────

const post = <T>(path: string, body: unknown) => api<T>(path, { method: 'POST', body: JSON.stringify(body) })

export function tgLoginStart(phone?: string): Promise<TgLogin> {
  const t = useShare.getState().status?.telegram
  if (!t?.configured) return Promise.reject(new Error('Telegram posting is not set up yet — the admin adds it in Admin → Settings → Sharing.'))
  return post<TgLogin>('/share/telegram/login', { apiId: t.apiId, apiHash: t.apiHash, ...(phone !== undefined ? { phone } : {}) })
}
export const tgLoginState = () => api<TgLogin>('/share/telegram/login')
export const tgLoginAnswer = (value: string) => post<TgLogin>('/share/telegram/login/answer', { value })
export const tgLoginCancel = () => post('/share/telegram/login/cancel', {}).catch(() => {})
export const tgChats = () => api<{ chats: TgChat[] }>('/share/telegram/chats').then((r) => r.chats)
