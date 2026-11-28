import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { captionFor, clip, parseHashtags, parseUploadText } from '../shared/share'
import { fbUseReel, share, tiktokChunks, ytTags } from '../backend/pipeline/share'
import { runFfmpeg } from '../backend/lib/ffmpeg'
import { telegramStatus, telegramLoginState } from '../backend/lib/telegram'

const MB = 1024 * 1024
const ctx = () => {
  const ac = new AbortController()
  return { id: 't', signal: ac.signal, progress: vi.fn(), log: () => {}, throwIfCanceled: () => {}, ac }
}
const text = { title: 'ក្មេងស្រីជួយមហាសេដ្ឋី EP01', description: 'រឿងល្អណាស់។\nមើលបន្ត!', hashtags: ['#drama', '#khmer', '#រឿង'] }

describe('captions', () => {
  it('each platform gets the right text', () => {
    expect(captionFor('youtube', text)).toBe('រឿងល្អណាស់។\nមើលបន្ត!\n\n#drama #khmer #រឿង')
    expect(captionFor('facebook', text)).toBe(`${text.title}\n\nរឿងល្អណាស់។\nមើលបន្ត!\n\n#drama #khmer #រឿង`)
    expect(captionFor('tiktok', text)).toBe(`${text.title} #drama #khmer #រឿង`)
  })

  it('Telegram: 1024 characters at most, title and hashtags kept', () => {
    const long = { ...text, description: 'ពាក្យ '.repeat(600) }
    const c = captionFor('telegram', long)
    expect(c.length).toBeLessThanOrEqual(1024)
    expect(c.startsWith(text.title)).toBe(true)
    expect(c.endsWith('#drama #khmer #រឿង')).toBe(true)
    expect(c).toContain('…')
  })

  it('reads the export .txt back', () => {
    const txt = `${text.title}\r\n\r\nរឿងល្អណាស់។\r\nមើលបន្ត!\r\n\r\n#drama #khmer #រឿង\r\n`
    expect(parseUploadText(txt)).toEqual(text)
    expect(parseUploadText('Only a title')).toEqual({ title: 'Only a title', description: '', hashtags: [] })
  })

  it('hashtags typed any way', () => {
    expect(parseHashtags('drama, #khmer  ##new #drama')).toEqual(['#drama', '#khmer', '#new'])
    expect(clip('one two three', 9)).toBe('one two…')
  })

  it('YouTube tags: no "#", no duplicates, 500 characters at most', () => {
    expect(ytTags(['#a', 'b', '#a', '#<x>'])).toEqual(['a', 'b', 'x'])
    const many = Array.from({ length: 200 }, (_, i) => `#tag${i}`)
    expect(ytTags(many).join(',').length).toBeLessThanOrEqual(500)
  })
})

describe('platform rules', () => {
  it('TikTok chunks: 5–64 MB, the rest goes into the last one', () => {
    expect(tiktokChunks(3 * MB)).toEqual({ chunkSize: 3 * MB, count: 1 })
    expect(tiktokChunks(25 * MB)).toEqual({ chunkSize: 10 * MB, count: 2 }) // 10 + 15
    expect(tiktokChunks(10 * MB)).toEqual({ chunkSize: 10 * MB, count: 1 })
  })

  it('Facebook: Reel only for vertical clips of 3–90 s (auto)', () => {
    expect(fbUseReel('auto', 1080, 1920, 60)).toBe(true)
    expect(fbUseReel('auto', 1080, 1920, 300)).toBe(false)
    expect(fbUseReel('auto', 1920, 1080, 60)).toBe(false)
    expect(fbUseReel('reel', 1920, 1080, 300)).toBe(true)
  })
})

/** fake platform: records every request; `reply` decides the answer */
function fakeFetch(reply: (url: string, init: RequestInit & { bodyBytes?: Buffer }) => Response | Promise<Response>) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; bytes: number; form?: Record<string, string> }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const headers = Object.fromEntries(Object.entries((init.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
      let bytes = 0
      let form: Record<string, string> | undefined
      if (Buffer.isBuffer(init.body) || init.body instanceof Uint8Array) bytes = (init.body as Uint8Array).length
      if (init.body instanceof FormData) {
        form = {}
        for (const [k, v] of init.body.entries()) {
          if (typeof v === 'string') form[k] = v
          else bytes = (v as Blob).size
        }
      }
      calls.push({ url, method: init.method ?? 'GET', headers, bytes, form })
      return reply(url, init)
    })
  )
  return calls
}

describe('uploads (fake platforms)', () => {
  let dir = ''
  const video = (bytes: number) => {
    dir = mkdtempSync(join(tmpdir(), 'kd-share-'))
    const f = join(dir, 'ep.mp4')
    writeFileSync(f, Buffer.alloc(bytes, 7))
    return f
  }
  afterEach(() => {
    vi.unstubAllGlobals()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('YouTube: resumable upload in 8 MiB chunks, resumes after a dropped chunk', async () => {
    const size = 20 * MB + 123
    const file = video(size)
    let have = 0
    let dropped = false
    const calls = fakeFetch((url, init) => {
      if (init.method === 'POST') return new Response('{}', { status: 200, headers: { location: 'https://upload.example/session1' } })
      const range = (init.headers as Record<string, string>)['content-range']
      if (range === `bytes */${size}`) return new Response(null, { status: 308, headers: { range: `bytes=0-${have - 1}` } })
      const [, a, b] = /bytes (\d+)-(\d+)\//.exec(range)!.map(Number)
      if (a === 8 * MB && !dropped) {
        dropped = true
        return new Response('busy', { status: 503 })
      }
      expect(a).toBe(have)
      have = b + 1
      if (have < size) return new Response(null, { status: 308, headers: { range: `bytes=0-${have - 1}` } })
      return Response.json({ id: 'abc123', status: { uploadStatus: 'uploaded', privacyStatus: 'public' } })
    })
    const c = ctx()
    const r = await share({ platform: 'youtube', file, ...text, token: 'T', privacy: 'public' }, c)
    expect(r.url).toBe('https://youtu.be/abc123')
    expect(have).toBe(size)
    const init = calls[0]
    expect(init.headers.authorization).toBe('Bearer T')
    expect(init.headers['x-upload-content-length']).toBe(String(size))
    // every byte sent once successfully: chunks are 8 MiB except the last
    const puts = calls.filter((x) => x.method === 'PUT' && x.bytes)
    expect(puts.map((x) => x.bytes)).toEqual([8 * MB, 8 * MB, 8 * MB, size - 16 * MB])
  }, 30_000)

  it('YouTube: an unaudited app gets a "made Private" note', async () => {
    const file = video(1000)
    fakeFetch((_u, init) =>
      init.method === 'POST'
        ? new Response('{}', { headers: { location: 'https://upload.example/s' } })
        : Response.json({ id: 'v1', status: { uploadStatus: 'uploaded', privacyStatus: 'private' } })
    )
    const r = await share({ platform: 'youtube', file, ...text, token: 'T', privacy: 'public' }, ctx())
    expect(r.note).toMatch(/Private/)
  })

  it('TikTok: inbox upload, chunks cover the file exactly', async () => {
    const size = 25 * MB
    const file = video(size)
    const ranges: string[] = []
    const calls = fakeFetch((url, init) => {
      if (url.includes('/inbox/video/init/')) return Response.json({ data: { publish_id: 'p1', upload_url: 'https://up.tiktok.example/x' }, error: { code: 'ok' } })
      if (url.includes('/status/fetch/')) return Response.json({ data: { status: 'SEND_TO_USER_INBOX' } })
      ranges.push((init.headers as Record<string, string>)['content-range'])
      return new Response(null, { status: 201 })
    })
    const r = await share({ platform: 'tiktok', file, ...text, token: 'T' }, ctx())
    expect(r.note).toMatch(/inbox/)
    expect(JSON.parse(String((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body)).source_info).toEqual({ source: 'FILE_UPLOAD', video_size: size, chunk_size: 10 * MB, total_chunk_count: 2 })
    expect(ranges).toEqual([`bytes 0-${10 * MB - 1}/${size}`, `bytes ${10 * MB}-${size - 1}/${size}`])
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.bytes)).toEqual([10 * MB, 15 * MB])
  })

  it('TikTok: a full inbox gives a clear message', async () => {
    const file = video(1000)
    fakeFetch(() => Response.json({ error: { code: 'spam_risk_too_many_pending_share', message: 'x' } }, { status: 403 }))
    await expect(share({ platform: 'tiktok', file, ...text, token: 'T' }, ctx())).rejects.toThrow(/inbox/)
  })

  it('Facebook Page: start / transfer chunks / finish with the caption', async () => {
    dir = mkdtempSync(join(tmpdir(), 'kd-share-'))
    const file = join(dir, 'wide.mp4')
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', file])
    const { statSync } = await import('node:fs')
    const size = statSync(file).size
    const half = Math.ceil(size / 2)
    const calls = fakeFetch((_url, init) => {
      const f = Object.fromEntries((init.body as FormData).entries())
      if (f.upload_phase === 'start') return Response.json({ upload_session_id: 's1', video_id: 'v9', start_offset: '0', end_offset: String(half) })
      if (f.upload_phase === 'transfer') {
        const a = Number(f.start_offset)
        return Response.json(a === 0 ? { start_offset: String(half), end_offset: String(size) } : { start_offset: String(size), end_offset: String(size) })
      }
      return Response.json({ success: true })
    })
    const r = await share({ platform: 'facebook', file, ...text, token: 'PAGE', pageId: '42', fbFormat: 'auto' }, ctx())
    expect(r.url).toBe('https://www.facebook.com/42/videos/v9')
    expect(calls.every((c) => c.url === 'https://graph-video.facebook.com/v24.0/42/videos')).toBe(true)
    expect(calls.map((c) => c.form?.upload_phase)).toEqual(['start', 'transfer', 'transfer', 'finish'])
    expect(calls.filter((c) => c.form?.upload_phase === 'transfer').reduce((n, c) => n + c.bytes, 0)).toBe(size)
    const fin = calls[3].form!
    expect(fin.description).toContain('#drama')
    expect(fin.access_token).toBe('PAGE')
  }, 60_000)

  it('Telegram (GramJS) loads; not logged in = not connected', async () => {
    expect(await telegramStatus()).toEqual({ connected: false, me: null })
    expect(telegramLoginState()).toEqual({ status: 'idle' })
  })

  it('needs a token for YouTube / Facebook / TikTok', async () => {
    const file = video(10)
    await expect(share({ platform: 'youtube', file, ...text }, ctx())).rejects.toThrow(/Not connected/)
  })
})
