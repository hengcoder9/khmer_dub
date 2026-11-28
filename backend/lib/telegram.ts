// The user's own Telegram account (MTProto via GramJS): log in with a QR code or phone number, list chats, post videos.
// The session string is the login: it is handed to electron main (stored encrypted with Windows DPAPI) and never
// leaves this PC. api_id / api_hash identify the app (from the account server, set by the admin).
import { statSync } from 'node:fs'
import { basename } from 'node:path'
import { Api, TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions'
import { CustomFile } from 'telegram/client/uploads'
import { LogLevel } from 'telegram/extensions/Logger'
import { CanceledError } from '../queue'

export interface TgApp {
  apiId: number
  apiHash: string
}

export type TgLoginState =
  | { status: 'idle' }
  | { status: 'qr'; url: string; expires: number }
  | { status: 'code'; viaApp: boolean }
  | { status: 'password'; hint: string }
  | { status: 'done'; me: TgMe }
  | { status: 'error'; error: string }

export interface TgMe {
  id: string
  name: string
  username?: string
  phone?: string
}

export interface TgChat {
  id: string
  title: string
  kind: 'channel' | 'group' | 'user' | 'saved'
  username?: string
}

let app: TgApp | null = null
let session = ''
let client: TelegramClient | null = null
let me: TgMe | null = null
let onSession: (s: string | null) => void = () => {}

/** api_id / api_hash the current session belongs to (saved with it) */
export const telegramApp = (): TgApp | null => app

/** electron main: where a new / removed session is saved */
export function onTelegramSession(cb: (s: string | null) => void) {
  onSession = cb
}

/** From electron main at start-up (the saved, decrypted session). */
export function setTelegramSession(s: { session?: string; apiId?: number; apiHash?: string } | null) {
  session = s?.session ?? ''
  if (s?.apiId && s.apiHash) app = { apiId: s.apiId, apiHash: s.apiHash }
  void client?.disconnect().catch(() => {})
  client = null
  me = null
}

function newClient(a: TgApp, s = ''): TelegramClient {
  const c = new TelegramClient(new StringSession(s), a.apiId, a.apiHash, { connectionRetries: 3 })
  c.setLogLevel(LogLevel.NONE)
  return c
}

const meOf = (u: Api.TypeUser): TgMe => {
  const x = u as Api.User
  return { id: String(x.id), name: [x.firstName, x.lastName].filter(Boolean).join(' ') || x.username || 'Telegram', username: x.username ?? undefined, phone: x.phone ?? undefined }
}

/** Connected client for the saved session (or null when not logged in). */
async function ready(): Promise<TelegramClient | null> {
  if (!session || !app) return null
  if (client?.connected) return client
  client = newClient(app, session)
  await client.connect()
  if (!(await client.checkAuthorization())) {
    // logged out from another device (Settings → Devices): forget it
    await logoutLocal()
    return null
  }
  if (!me) me = meOf(await client.getMe())
  return client
}

export async function telegramStatus(): Promise<{ connected: boolean; me: TgMe | null }> {
  try {
    const c = await ready()
    return { connected: !!c, me: c ? me : null }
  } catch {
    // offline: still logged in, just not reachable right now
    return { connected: !!session, me }
  }
}

async function logoutLocal() {
  session = ''
  me = null
  await client?.disconnect().catch(() => {})
  client = null
  onSession(null)
}

export async function telegramLogout() {
  try {
    const c = await ready()
    await c?.invoke(new Api.auth.LogOut())
  } catch {
    /* already gone */
  }
  await logoutLocal()
}

// ───────── login (one at a time; the UI polls loginState) ─────────

let login: { client: TelegramClient; state: TgLoginState; answer?: (v: string) => void; canceled: boolean } | null = null

export const telegramLoginState = (): TgLoginState => login?.state ?? { status: 'idle' }

function waitAnswer(): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!login || login.canceled) return reject(new CanceledError())
    login.answer = resolve
  })
}

export async function telegramLoginCancel() {
  if (!login) return
  login.canceled = true
  login.answer?.('')
  await login.client.disconnect().catch(() => {})
  login = null
}

/** Start logging in: by QR code (scan in the Telegram app on the phone) or by phone number + code. */
export async function telegramLoginStart(a: TgApp, by: { qr: true } | { phone: string }): Promise<TgLoginState> {
  await telegramLoginCancel()
  app = a
  const c = newClient(a)
  const L = (login = { client: c, state: { status: 'idle' } as TgLoginState, canceled: false })
  const set = (st: TgLoginState) => {
    if (login === L) L.state = st
  }
  const finish = (u: Api.TypeUser) => {
    session = (c.session as StringSession).save()
    client = c
    me = meOf(u)
    onSession(session)
    set({ status: 'done', me })
  }
  const onError = async (err: Error) => {
    if (L.canceled) return true
    const m = err.message || String(err)
    // wrong code / password: ask again instead of stopping
    if (/PHONE_CODE_INVALID/.test(m)) return set({ status: 'code', viaApp: true }), false
    if (/PASSWORD_HASH_INVALID/.test(m)) return set({ status: 'password', hint: 'Wrong password — try again' }), false
    set({ status: 'error', error: friendly(m) })
    return true
  }
  const ask = (st: TgLoginState) => {
    set(st)
    return waitAnswer()
  }
  await c.connect()
  const params = {
    password: (hint?: string) => ask({ status: 'password', hint: hint ?? '' }),
    onError
  }
  const run =
    'qr' in by
      ? c.signInUserWithQrCode(a, {
          ...params,
          qrCode: async (q) => set({ status: 'qr', url: `tg://login?token=${q.token.toString('base64url')}`, expires: q.expires })
        })
      : c.signInUser(a, { ...params, phoneNumber: by.phone, phoneCode: (viaApp) => ask({ status: 'code', viaApp: !!viaApp }) })
  run.then(finish, (e: Error) => !L.canceled && set({ status: 'error', error: friendly(e.message) }))
  // give the first step (QR token / code sent) a moment so the UI gets something to show
  for (let i = 0; i < 40 && L.state.status === 'idle'; i++) await new Promise((r) => setTimeout(r, 100))
  return L.state
}

/** The code from Telegram, or the 2-step password, for the running login. */
export function telegramLoginAnswer(v: string) {
  if (!login?.answer) throw new Error('No sign-in is waiting for this')
  const a = login.answer
  login.answer = undefined
  a(v.trim())
}

function friendly(m: string): string {
  if (/PHONE_NUMBER_INVALID/.test(m)) return 'That phone number is not valid — use the international format, e.g. +855 12 345 678.'
  if (/PHONE_NUMBER_BANNED/.test(m)) return 'Telegram has banned this phone number.'
  if (/PHONE_CODE_EXPIRED/.test(m)) return 'The code expired — start again.'
  if (/FLOOD_WAIT|A wait of (\d+)/.test(m)) return `Telegram asks to wait before trying again (${/(\d+)/.exec(m)?.[1] ?? 'some'} seconds).`
  if (/API_ID_INVALID/.test(m)) return 'The app’s Telegram api_id / api_hash is wrong — the admin must check Admin → Settings → Sharing.'
  if (/AUTH_TOKEN_EXPIRED/.test(m)) return 'The QR code expired — start again.'
  if (/SESSION_PASSWORD_NEEDED/.test(m)) return 'This account has a 2-step verification password.'
  return m
}

// ───────── chats + posting ─────────

export async function telegramChats(): Promise<TgChat[]> {
  const c = await ready()
  if (!c) throw new Error('Telegram is not connected')
  const out: TgChat[] = [{ id: 'me', title: 'Saved Messages', kind: 'saved' }]
  for (const d of await c.getDialogs({ limit: 300 })) {
    const e = d.entity
    if (!e) continue
    if (e instanceof Api.Channel) {
      // a broadcast channel only takes posts from its creator / admins who may post
      if (e.broadcast && !e.creator && !e.adminRights?.postMessages) continue
      if (!e.broadcast && e.defaultBannedRights?.sendMedia && !e.creator && !e.adminRights) continue
      out.push({ id: String(d.id), title: e.title, kind: e.broadcast ? 'channel' : 'group', username: e.username ?? undefined })
    } else if (e instanceof Api.Chat) {
      if (e.left || e.deactivated) continue
      out.push({ id: String(d.id), title: e.title, kind: 'group' })
    } else if (e instanceof Api.User) {
      if (e.self || e.bot || e.deleted) continue
      out.push({ id: String(d.id), title: [e.firstName, e.lastName].filter(Boolean).join(' ') || e.username || 'User', kind: 'user', username: e.username ?? undefined })
    }
  }
  // channels first (that is where videos go), then groups, people
  const rank = { saved: 0, channel: 1, group: 2, user: 3 }
  return out.sort((a, b) => rank[a.kind] - rank[b.kind])
}

export interface TgVideo {
  chatId: string
  file: string
  caption: string
  durationSec: number
  width: number
  height: number
  /** small JPEG (≤320 px) */
  thumb?: string
}

/** Post a video (up to 2 GB; 4 GB with Premium). Returns a link to the message when the chat has one. */
export async function telegramSendVideo(v: TgVideo, signal: AbortSignal, onProgress: (frac: number) => void): Promise<{ link?: string }> {
  const c = await ready()
  if (!c) throw new Error('Telegram is not connected — connect it in the Share window')
  const size = statSync(v.file).size
  const progress = Object.assign((p: number) => onProgress(Number(p)), { isCanceled: false })
  const stop = () => (progress.isCanceled = true)
  signal.addEventListener('abort', stop)
  try {
    const entity = v.chatId === 'me' ? 'me' : await c.getEntity(v.chatId)
    const msg = await c.sendFile(entity, {
      file: new CustomFile(basename(v.file), size, v.file),
      caption: v.caption,
      supportsStreaming: true,
      workers: 4,
      thumb: v.thumb,
      attributes: [new Api.DocumentAttributeVideo({ duration: Math.round(v.durationSec), w: v.width, h: v.height, supportsStreaming: true })],
      progressCallback: progress
    })
    const ch = entity !== 'me' && entity instanceof Api.Channel ? entity : null
    const link = ch?.username ? `https://t.me/${ch.username}/${msg.id}` : ch ? `https://t.me/c/${String(ch.id)}/${msg.id}` : undefined
    return { link }
  } catch (e) {
    if (signal.aborted || /USER_CANCELED/.test((e as Error).message)) throw new CanceledError()
    throw new Error(friendly((e as Error).message))
  } finally {
    signal.removeEventListener('abort', stop)
  }
}
