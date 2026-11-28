// Post an exported video straight from this PC to YouTube / a Facebook Page / TikTok (inbox) / Telegram.
// The access token comes from the account server (which keeps the platform login); Telegram uses the user's own
// session (backend/lib/telegram.ts).
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runFfmpeg, probeMedia } from '../lib/ffmpeg'
import { cacheDir } from '../lib/paths'
import { telegramSendVideo } from '../lib/telegram'
import { CanceledError, type JobCtx } from '../queue'
import { captionFor, type SharePlatform } from '../../shared/share'

export interface SharePayload {
  platform: SharePlatform
  file: string
  title: string
  description: string
  hashtags: string[]
  /** image for YouTube's custom thumbnail / Telegram's preview */
  thumb?: string
  /** from the account server (not for Telegram) */
  token?: string
  /** YouTube */
  privacy?: 'public' | 'unlisted' | 'private'
  /** YouTube: "altered or synthetic content" (AI voices) */
  aiDisclosure?: boolean
  madeForKids?: boolean
  /** Facebook */
  pageId?: string
  fbFormat?: 'auto' | 'video' | 'reel'
  /** Telegram */
  chatId?: string
}

export interface ShareResult {
  platform: SharePlatform
  url?: string
  /** something the user should know (e.g. "uploaded as Private") */
  note?: string
}

const MB = 1024 * 1024

function readPart(file: string, start: number, end: number): Buffer {
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(end - start)
    let got = 0
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got)
      if (!n) break
      got += n
    }
    return buf.subarray(0, got)
  } finally {
    closeSync(fd)
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => (clearTimeout(t), reject(new CanceledError())), { once: true })
  })

async function body(r: Response): Promise<any> {
  const txt = await r.text()
  try {
    return JSON.parse(txt)
  } catch {
    return { raw: txt.slice(0, 300) }
  }
}

/** A JPEG within limits (YouTube ≤ 2 MB 1280 wide; Telegram ≤ 320 px), from the chosen image or a frame of the video. */
async function jpeg(src: string | undefined, video: string, maxSide: number, atSec: number, signal: AbortSignal): Promise<string | undefined> {
  const dir = join(cacheDir, 'share')
  mkdirSync(dir, { recursive: true })
  const out = join(dir, `thumb-${Date.now()}-${maxSide}.jpg`)
  const scale = `scale='if(gte(iw,ih),min(${maxSide},iw),-2)':'if(gte(iw,ih),-2,min(${maxSide},ih))'`
  const args = src && existsSync(src) ? ['-y', '-i', src, '-vf', scale, '-q:v', '4', '-frames:v', '1', out] : ['-y', '-ss', String(atSec), '-i', video, '-vf', scale, '-q:v', '5', '-frames:v', '1', out]
  const r = await runFfmpeg(args, { signal })
  return r.code === 0 && existsSync(out) ? out : undefined
}

// ───────── YouTube (resumable upload, 8 MiB chunks) ─────────

const YT_CHUNK = 8 * MB // multiple of 256 KiB

function ytError(status: number, b: any): Error {
  const reason = b?.error?.errors?.[0]?.reason ?? ''
  const msg = b?.error?.message ?? b?.raw ?? `HTTP ${status}`
  if (reason === 'quotaExceeded') return new Error('YouTube: the app’s daily upload quota is used up — try again tomorrow.')
  if (reason === 'uploadLimitExceeded') return new Error('YouTube: your channel reached its daily upload limit — try again tomorrow.')
  if (reason === 'youtubeSignupRequired') return new Error('YouTube: this Google account has no channel yet — create one on youtube.com.')
  if (status === 401) return new Error('YouTube sign-in expired — connect YouTube again.')
  if (status === 403 && /has not been used|disabled/i.test(msg)) return new Error('YouTube: the admin still has to enable "YouTube Data API v3" in Google Cloud.')
  return new Error(`YouTube: ${msg}`)
}

async function youtube(p: SharePayload, ctx: JobCtx): Promise<ShareResult> {
  const size = statSync(p.file).size
  const auth = { Authorization: `Bearer ${p.token}` }
  const meta = {
    snippet: {
      title: ytText(p.title, 100) || 'Video',
      description: ytText(captionFor('youtube', p), 4900),
      tags: ytTags(p.hashtags),
      categoryId: '24' // Entertainment
    },
    status: { privacyStatus: p.privacy ?? 'public', selfDeclaredMadeForKids: !!p.madeForKids, containsSyntheticMedia: p.aiDisclosure ?? true }
  }
  ctx.progress(1, 'Starting the YouTube upload')
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(size), 'x-upload-content-type': 'video/mp4' },
    body: JSON.stringify(meta),
    signal: ctx.signal
  })
  if (!init.ok) throw ytError(init.status, await body(init))
  const url = init.headers.get('location')
  if (!url) throw new Error('YouTube did not start the upload')

  let offset = 0
  let video: any = null
  let fails = 0
  while (!video) {
    ctx.throwIfCanceled()
    const end = Math.min(size, offset + YT_CHUNK)
    let r: Response
    try {
      r = await fetch(url, {
        method: 'PUT',
        headers: { ...auth, 'content-range': size ? `bytes ${offset}-${end - 1}/${size}` : 'bytes */0' },
        body: readPart(p.file, offset, end),
        signal: ctx.signal
      })
    } catch (e) {
      if (ctx.signal.aborted) throw new CanceledError()
      r = new Response(null, { status: 599 })
      void e
    }
    if (r.status === 200 || r.status === 201) video = await body(r)
    else if (r.status === 308) {
      const range = r.headers.get('range')
      offset = range ? Number(/-(\d+)$/.exec(range)?.[1] ?? -1) + 1 : 0
      fails = 0
    } else if (r.status >= 500 || r.status === 429) {
      // network / server hiccup: wait, ask YouTube how much it has, carry on from there
      if (++fails > 6) throw ytError(r.status, await body(r))
      await sleep(2000 * fails, ctx.signal)
      const q = await fetch(url, { method: 'PUT', headers: { ...auth, 'content-range': `bytes */${size}` }, signal: ctx.signal }).catch(() => null)
      if (q?.status === 308) {
        const range = q.headers.get('range')
        offset = range ? Number(/-(\d+)$/.exec(range)?.[1] ?? -1) + 1 : 0
      } else if (q && (q.status === 200 || q.status === 201)) video = await body(q)
    } else throw ytError(r.status, await body(r))
    ctx.progress(2 + (90 * offset) / Math.max(1, size), `YouTube ${Math.round((100 * offset) / Math.max(1, size))}%`)
  }
  const id = video.id as string
  let note: string | undefined
  if (video.status?.uploadStatus === 'rejected') throw new Error(`YouTube rejected the video: ${video.status.rejectionReason ?? ''}`)
  if ((p.privacy ?? 'public') !== 'private' && video.status?.privacyStatus === 'private')
    note = 'YouTube made it Private (the app is not audited by Google yet) — make it Public in YouTube Studio.'

  // custom thumbnail (needs a phone-verified channel; not fatal)
  if (p.thumb) {
    ctx.progress(94, 'Setting the thumbnail')
    const jpg = await jpeg(p.thumb, p.file, 1280, 1, ctx.signal)
    if (jpg) {
      const t = await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${id}&uploadType=media`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'image/jpeg' },
        body: readFileSync(jpg),
        signal: ctx.signal
      }).catch(() => null)
      if (t && !t.ok) {
        const b = await body(t)
        ctx.log(`thumbnail: ${b?.error?.message ?? t.status}`)
        note = [note, 'Thumbnail not set — YouTube allows custom thumbnails after you verify your channel with a phone number (youtube.com/verify).'].filter(Boolean).join(' ')
      }
    }
  }
  return { platform: 'youtube', url: `https://youtu.be/${id}`, note }
}

/** YouTube refuses < and > in titles / descriptions. */
const ytText = (s: string, max: number) => s.replace(/[<>]/g, '').trim().slice(0, max)

/** Tags without "#", at most 500 characters in total. */
export function ytTags(hashtags: string[]): string[] {
  const out: string[] = []
  let len = 0
  for (const h of hashtags) {
    const t = h.replace(/^#/, '').replace(/[<>,]/g, '').trim()
    if (!t || out.includes(t)) continue
    const add = t.length + (t.includes(' ') ? 2 : 0) + (out.length ? 1 : 0)
    if (len + add > 500) break
    out.push(t)
    len += add
  }
  return out
}

// ───────── Facebook Page (video: chunked start/transfer/finish; reel: rupload) ─────────

const FB = 'https://graph.facebook.com/v24.0'
const FB_VIDEO = 'https://graph-video.facebook.com/v24.0'

function fbError(b: any, status: number): Error {
  const e = b?.error
  const msg = e?.error_user_msg || e?.message || b?.raw || `HTTP ${status}`
  if (e?.code === 190) return new Error('Facebook sign-in expired — connect Facebook again.')
  if (e?.code === 200 || e?.code === 10) return new Error(`Facebook did not allow posting to this Page: ${msg} (the app may still need Meta's App Review).`)
  return new Error(`Facebook: ${msg}`)
}

async function fbPost(url: string, form: Record<string, string | Blob>, signal: AbortSignal): Promise<any> {
  const fd = new FormData()
  for (const [k, v] of Object.entries(form)) fd.append(k, v)
  for (let attempt = 0; ; attempt++) {
    let r: Response
    try {
      r = await fetch(url, { method: 'POST', body: fd, signal })
    } catch (e) {
      if (signal.aborted) throw new CanceledError()
      if (attempt >= 4) throw e
      await sleep(2000 * (attempt + 1), signal)
      continue
    }
    const b = await body(r)
    if (r.ok && !b.error) return b
    // transient errors (code 1/2, 390 / 6000 upload hiccups): retry the same step
    if (attempt < 4 && (r.status >= 500 || b?.error?.is_transient || [1, 2, 390, 6000].includes(b?.error?.code))) {
      await sleep(2000 * (attempt + 1), signal)
      continue
    }
    throw fbError(b, r.status)
  }
}

export function fbUseReel(fmt: SharePayload['fbFormat'], w: number, h: number, dur: number): boolean {
  if (fmt === 'reel') return true
  if (fmt === 'video') return false
  return h > w && dur >= 3 && dur <= 90
}

async function facebook(p: SharePayload, ctx: JobCtx): Promise<ShareResult> {
  const size = statSync(p.file).size
  const info = await probeMedia(p.file)
  const token = p.token!
  const page = p.pageId!
  const caption = captionFor('facebook', p)
  if (fbUseReel(p.fbFormat, info.video?.width ?? 0, info.video?.height ?? 0, info.durationSec)) {
    ctx.progress(1, 'Starting the Facebook Reel')
    const start = await fbPost(`${FB}/${page}/video_reels`, { upload_phase: 'start', access_token: token }, ctx.signal)
    const vid = String(start.video_id)
    const up = await fetch(start.upload_url ?? `https://rupload.facebook.com/video-upload/v24.0/${vid}`, {
      method: 'POST',
      headers: { authorization: `OAuth ${token}`, offset: '0', file_size: String(size) },
      body: readFileSync(p.file),
      signal: ctx.signal
    })
    if (!up.ok) throw fbError(await body(up), up.status)
    ctx.progress(85, 'Publishing the Reel')
    await fbPost(`${FB}/${page}/video_reels`, { upload_phase: 'finish', video_id: vid, video_state: 'PUBLISHED', description: caption, access_token: token }, ctx.signal)
    return { platform: 'facebook', url: `https://www.facebook.com/reel/${vid}`, note: 'Facebook finishes processing the Reel in a few minutes.' }
  }

  ctx.progress(1, 'Starting the Facebook upload')
  const url = `${FB_VIDEO}/${page}/videos`
  const start = await fbPost(url, { upload_phase: 'start', file_size: String(size), access_token: token }, ctx.signal)
  const session = String(start.upload_session_id)
  const vid = String(start.video_id)
  let a = Number(start.start_offset)
  let b = Number(start.end_offset)
  while (a < b) {
    ctx.throwIfCanceled()
    const chunk = readPart(p.file, a, b)
    const r = await fbPost(url, { upload_phase: 'transfer', upload_session_id: session, start_offset: String(a), video_file_chunk: new Blob([chunk]), access_token: token }, ctx.signal)
    a = Number(r.start_offset)
    b = Number(r.end_offset)
    ctx.progress(2 + (90 * a) / Math.max(1, size), `Facebook ${Math.round((100 * a) / Math.max(1, size))}%`)
  }
  ctx.progress(94, 'Publishing on the Page')
  await fbPost(url, { upload_phase: 'finish', upload_session_id: session, title: p.title.slice(0, 250), description: caption, published: 'true', access_token: token }, ctx.signal)
  return { platform: 'facebook', url: `https://www.facebook.com/${page}/videos/${vid}`, note: 'Facebook finishes processing the video in a few minutes.' }
}

// ───────── TikTok (Content Posting API: upload to the user's inbox / drafts) ─────────

/** TikTok chunk rules: 5–64 MB each, the last may be up to 128 MB; under 5 MB = one chunk. */
export function tiktokChunks(size: number, want = 10 * MB): { chunkSize: number; count: number } {
  if (size < 5 * MB) return { chunkSize: size, count: 1 }
  const chunkSize = Math.min(64 * MB, Math.max(5 * MB, want))
  return { chunkSize, count: Math.max(1, Math.floor(size / chunkSize)) }
}

function ttError(b: any, status: number): Error {
  const code = b?.error?.code
  const msg = b?.error?.message || b?.raw || `HTTP ${status}`
  if (code === 'access_token_invalid' || status === 401) return new Error('TikTok sign-in expired — connect TikTok again.')
  if (code === 'spam_risk_too_many_pending_share') return new Error('TikTok: too many videos are waiting in your inbox — post or delete some in the TikTok app first.')
  if (code === 'scope_not_authorized') return new Error('TikTok: the app may not upload yet (video.upload is not approved) — the admin must check the TikTok developer app.')
  return new Error(`TikTok: ${msg}`)
}

async function tiktok(p: SharePayload, ctx: JobCtx): Promise<ShareResult> {
  const size = statSync(p.file).size
  const { chunkSize, count } = tiktokChunks(size)
  const auth = { authorization: `Bearer ${p.token}` }
  ctx.progress(1, 'Starting the TikTok upload')
  const init = await fetch('https://open.tiktokapis.com/v2/post/publish/inbox/video/init/', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: chunkSize, total_chunk_count: count } }),
    signal: ctx.signal
  })
  const ib = await body(init)
  if (!init.ok || (ib?.error?.code && ib.error.code !== 'ok')) throw ttError(ib, init.status)
  const { upload_url: uploadUrl, publish_id: publishId } = ib.data
  for (let i = 0; i < count; i++) {
    ctx.throwIfCanceled()
    const a = i * chunkSize
    const b = i === count - 1 ? size : a + chunkSize
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'video/mp4', 'content-range': `bytes ${a}-${b - 1}/${size}` },
        body: readPart(p.file, a, b),
        signal: ctx.signal
      }).catch((e) => {
        if (ctx.signal.aborted) throw new CanceledError()
        return new Response(String(e), { status: 599 })
      })
      if (r.ok) break
      if (attempt >= 4 || (r.status < 500 && r.status !== 429)) throw ttError(await body(r), r.status)
      await sleep(2000 * (attempt + 1), ctx.signal)
    }
    ctx.progress(2 + (88 * b) / size, `TikTok ${Math.round((100 * b) / size)}%`)
  }
  // wait until TikTok has put it in the inbox (or says why not)
  ctx.progress(92, 'TikTok is processing the video')
  for (let i = 0; i < 40; i++) {
    const r = await fetch('https://open.tiktokapis.com/v2/post/publish/status/fetch/', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ publish_id: publishId }),
      signal: ctx.signal
    })
    const s = (await body(r))?.data
    if (s?.status === 'SEND_TO_USER_INBOX' || s?.status === 'PUBLISH_COMPLETE') break
    if (s?.status === 'FAILED') throw new Error(`TikTok could not take the video: ${s.fail_reason ?? 'unknown reason'}`)
    await sleep(3000, ctx.signal)
  }
  return { platform: 'tiktok', note: 'Sent to your TikTok inbox: open TikTok → notifications (inbox) → finish the post. The caption is copied — paste it there.' }
}

// ───────── Telegram ─────────

async function telegram(p: SharePayload, ctx: JobCtx): Promise<ShareResult> {
  const info = await probeMedia(p.file)
  ctx.progress(1, 'Preparing the Telegram post')
  const thumb = await jpeg(p.thumb, p.file, 320, Math.min(1, info.durationSec / 2), ctx.signal).catch(() => undefined)
  const r = await telegramSendVideo(
    {
      chatId: p.chatId ?? 'me',
      file: p.file,
      caption: captionFor('telegram', p),
      durationSec: info.durationSec,
      width: info.video?.width ?? 0,
      height: info.video?.height ?? 0,
      thumb
    },
    ctx.signal,
    (f) => ctx.progress(2 + 96 * f, `Telegram ${Math.round(100 * f)}%`)
  )
  return { platform: 'telegram', url: r.link }
}

export async function share(p: SharePayload, ctx: JobCtx): Promise<ShareResult> {
  if (!existsSync(p.file)) throw new Error(`Video not found: ${p.file}`)
  if (p.platform !== 'telegram' && !p.token) throw new Error('Not connected')
  if (p.platform === 'youtube') return youtube(p, ctx)
  if (p.platform === 'facebook') return facebook(p, ctx)
  if (p.platform === 'tiktok') return tiktok(p, ctx)
  return telegram(p, ctx)
}
