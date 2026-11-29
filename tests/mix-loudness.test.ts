import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runFfmpeg } from '../backend/lib/ffmpeg'
import { loudnessGain, mix } from '../backend/pipeline/mix'

const ctx = { id: 't', signal: new AbortController().signal, progress: () => {}, log: () => {}, throwIfCanceled: () => {} }

describe('mix loudness (measure + gain + limiter instead of loudnorm)', () => {
  it('reads the integrated loudness from the ebur128 summary', () => {
    const log = '[Parsed_ebur128_0 @ 0] Summary:\n\n  Integrated loudness:\n    I:         -19.5 LUFS\n    Threshold: -29.6 LUFS\n'
    expect(loudnessGain(log)).toBeCloseTo(5.5, 5)
    expect(loudnessGain('  Integrated loudness:\n    I:         -70.0 LUFS')).toBe(0) // silence
    expect(loudnessGain('no summary')).toBe(0)
    expect(loudnessGain('  Integrated loudness:\n    I:         -50.0 LUFS')).toBe(20) // capped
  })

  it('a quiet dub + background comes out at -14 LUFS with safe peaks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kd-mix-'))
    try {
      const ep = join(dir, 'ep')
      mkdirSync(ep)
      const video = join(dir, 'v.mp4')
      // 40 s "drama": quiet noise background with a tone in it
      await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=10', '-f', 'lavfi', '-i', 'anoisesrc=a=0.15:c=pink:r=44100,highpass=f=80', '-t', '40', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', video])
      // dub lines: quiet speech-like tones, 44.1 kHz mono 16-bit as the TTS step makes them
      const clips: Array<{ path: string; start: number; gain: number }> = []
      for (let k = 0; k < 8; k++) {
        const c = join(dir, `l${k}.wav`)
        await runFfmpeg(['-y', '-f', 'lavfi', '-i', `sine=f=${220 + k * 30}:r=44100,volume=0.35,tremolo=f=5:d=0.7`, '-t', '3', '-ac', '1', '-c:a', 'pcm_s16le', c])
        clips.push({ path: c, start: 2 + k * 4.5, gain: 1 })
      }
      const t0 = Date.now()
      const r = await mix({ videoPath: video, epDir: ep, durationSec: 40, clips, ducking: true, duckLevelDb: -12, keepOriginal: false, origVolume: 0.3, muteOriginal: false, reverb: false }, ctx)
      const ms = Date.now() - t0
      const m = await runFfmpeg(['-hide_banner', '-nostats', '-i', r.mix, '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'])
      const i = Number(/Integrated loudness:\s*\n\s*I:\s*(-?[\d.]+)/.exec(m.stderr)?.[1])
      const peak = Number(/True peak:\s*\n\s*Peak:\s*(-?[\d.]+)/.exec(m.stderr)?.[1])
      expect(Math.abs(i + 14)).toBeLessThan(1.5)
      expect(peak).toBeLessThan(-0.5)
      expect(ms).toBeLessThan(30_000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)
})
