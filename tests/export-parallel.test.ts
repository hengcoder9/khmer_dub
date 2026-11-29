import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runFfmpeg, probeMedia } from '../backend/lib/ffmpeg'
import { exportEpisode, type ExportPayload } from '../backend/pipeline/export'
import { clipsInWindow, outputDuration, renderWindows } from '../shared/ranges'
import { DEFAULT_CAPTIONS } from '../shared/captions'

const ctx = { id: 't', signal: new AbortController().signal, progress: () => {}, log: () => {}, throwIfCanceled: () => {} }

describe('parallel export windows', () => {
  it('windows: short videos stay one part; long ones 2–4 parts on frame boundaries', () => {
    expect(renderWindows(200, 30, 24)).toHaveLength(1)
    expect(renderWindows(3078, 30, 24)).toHaveLength(4)
    expect(renderWindows(300, 30, 24)).toHaveLength(2)
    expect(renderWindows(3078, 30, 2)).toHaveLength(1) // a 2-core PC: no point
    const w = renderWindows(1000, 30, 24)
    expect(w[0].start).toBe(0)
    expect(w[w.length - 1].end).toBe(1000)
    w.forEach((x, k) => k && expect(x.start).toBe(w[k - 1].end))
    w.forEach((x) => expect(Math.abs(x.start * 30 - Math.round(x.start * 30))).toBeLessThan(1e-6))
  })

  it('clips in a window: cut at the edges, speed kept, lengths add up', () => {
    const clips = [
      { id: 'a', start: 0, end: 150 },
      { id: 'b', start: 170, end: 290, speed: 1.5 },
      { id: 'c', start: 300, end: 400 }
    ]
    expect(outputDuration(clips)).toBeCloseTo(330, 3)
    const w1 = clipsInWindow(clips, 0, 165)
    const w2 = clipsInWindow(clips, 165, 330)
    expect(w1.map((c) => [c.start, c.end])).toEqual([[0, 150], [170, 192.5]])
    expect(w2.map((c) => [c.start, c.end])).toEqual([[192.5, 290], [300, 400]])
    expect(outputDuration(w1) + outputDuration(w2)).toBeCloseTo(330, 3)
  })

  it('a long edited export rendered in parallel = the same video as one render', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kd-par-'))
    try {
      const src = join(dir, 'src.mp4')
      // 400 s moving picture + tone (small, so the test stays quick)
      await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=f=300:r=44100', '-t', '400', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-c:a', 'aac', '-shortest', src])
      const clips = [
        { id: 'a', start: 0, end: 150 },
        { id: 'b', start: 170, end: 290, speed: 1.5 },
        { id: 'c', start: 300, end: 400 }
      ]
      const base: ExportPayload = {
        videoPath: src, epDir: join(dir, 'ep'), durationSec: 400, width: 320, height: 180, fps: 25,
        // a caption right across the window edge (output 165 s = source 192.5 s) must land the same
        cues: [{ start: 189, end: 196, text: 'EDGE caption' }, { start: 20, end: 25, text: 'early' }],
        captions: DEFAULT_CAPTIONS, captionLang: 'en', burn: true,
        edit: { clips, aspect: 'source', fitMode: 'crop', fadeIn: 1, fadeOut: 1 },
        outputs: { mp4: true, srt: false, vtt: false, ass: false }, encoder: 'cpu', outDir: join(dir, 'out'), baseName: 'x',
        watermark: { path: '', position: 'tr', size: 0.15, opacity: 0.9, margin: 0.03, text: 'KD', textColor: '#FFFFFF', textSize: 0.05, animation: 'none', every: 8 }
      }
      const par = (await exportEpisode({ ...base, baseName: 'par' }, ctx)).files[0]
      const one = (await exportEpisode({ ...base, baseName: 'one', parallel: false }, ctx)).files[0]
      const [ip, io] = [await probeMedia(par), await probeMedia(one)]
      expect(Math.abs(ip.durationSec - io.durationSec)).toBeLessThan(0.1)
      expect(Math.abs(ip.durationSec - 330)).toBeLessThan(0.1)
      // the sound: made once for the whole video
      expect((await probeMedia(par)).audio).toBeTruthy()
      // the same picture as one render, before / at / after the join (output 165 s) and in every clip.
      // Inside the 1.5x clip (150–230 s) every other output frame falls exactly between two source frames, so the
      // frames compared there land exactly on a source frame. (Before, one render also showed every frame after a
      // sped-up clip 40 ms late — both now use a steady frame rate on the real clock.)
      for (const t of [5, 120, 164.16, 165.04, 165.76, 200, 230.52, 250, 300, 328]) {
        expect(await framePsnr(par, one, t, dir), `frame at ${t}s`).toBeGreaterThan(35)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 300_000)
})

async function probeFrames(f: string): Promise<number> {
  const r = await runFfmpeg(['-v', 'error', '-i', f, '-map', '0:v', '-c', 'copy', '-f', 'null', '-', '-progress', 'pipe:1'], {})
  const m = [...(r.stdout ?? '').matchAll(/frame=(\d+)/g)].pop()
  return Number(m?.[1] ?? 0)
}

async function framePsnr(a: string, b: string, t: number, dir: string, lag = 0): Promise<number> {
  const grab = async (f: string, at: number, name: string) => {
    const out = join(dir, name)
    await runFfmpeg(['-y', '-ss', at.toFixed(3), '-i', f, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', out], {})
    return readFileSync(out)
  }
  const [x, y] = [await grab(a, t, 'fa.raw'), await grab(b, t + lag, 'fb.raw')]
  if (!x.length || x.length !== y.length) return 0
  let se = 0
  for (let i = 0; i < x.length; i++) se += (x[i] - y[i]) ** 2
  const mse = se / x.length
  return mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse)
}
