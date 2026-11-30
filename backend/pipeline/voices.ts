import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CloneVoice, Gender, Voice } from '../../shared/types'
import { withVariants } from '../../shared/cast'
import { uid } from '../../shared/defaults'
import { cacheDir, pythonPath, voicesDir } from '../lib/paths'
import { listEdgeVoices } from '../lib/edgeTts'
import { aiWorker } from '../lib/python'
import { runFfmpeg } from '../lib/ffmpeg'
import { ffFail } from './extract'

const EDGE_FALLBACK: Array<[string, Gender]> = [
  ['km-KH-PisethNeural', 'male'],
  ['km-KH-SreymomNeural', 'female'],
  ['en-US-GuyNeural', 'male'],
  ['en-US-JennyNeural', 'female'],
  ['th-TH-NiwatNeural', 'male'],
  ['th-TH-PremwadeeNeural', 'female'],
  ['vi-VN-NamMinhNeural', 'male'],
  ['vi-VN-HoaiMyNeural', 'female'],
  ['zh-CN-YunxiNeural', 'male'],
  ['zh-CN-XiaoxiaoNeural', 'female'],
  ['ko-KR-InJoonNeural', 'male'],
  ['ko-KR-SunHiNeural', 'female']
]

const edgeVoice = (short: string, gender: Gender): Voice => ({
  id: `edge:${short}`,
  engine: 'edge',
  name: short.replace(/^[a-z]{2,3}-[A-Z]{2}-/, '').replace(/Neural$/, '') + ` (${short.slice(0, 5)})`,
  gender,
  locale: short.slice(0, 5)
})

const EDGE_CACHE = join(cacheDir, 'edge-voices.json')

export async function edgeVoices(refresh = false): Promise<Voice[]> {
  if (!refresh && existsSync(EDGE_CACHE)) {
    try {
      return JSON.parse(readFileSync(EDGE_CACHE, 'utf8')) as Voice[]
    } catch {
      /* re-fetch */
    }
  }
  try {
    const list = (await listEdgeVoices()).map((v) => edgeVoice(v.ShortName, v.Gender?.toLowerCase() === 'female' ? 'female' : 'male'))
    if (list.length) {
      writeFileSync(EDGE_CACHE, JSON.stringify(list))
      return list
    }
  } catch {
    /* offline — fall back */
  }
  return EDGE_FALLBACK.map(([s, g]) => edgeVoice(s, g))
}

export function cloneVoices(): CloneVoice[] {
  if (!existsSync(voicesDir)) return []
  const out: CloneVoice[] = []
  for (const d of readdirSync(voicesDir)) {
    try {
      out.push(JSON.parse(readFileSync(join(voicesDir, d, 'meta.json'), 'utf8')) as CloneVoice)
    } catch {
      /* skip broken */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export async function allVoices(): Promise<Voice[]> {
  const clones: Voice[] = cloneVoices().map((c) => ({ id: `clone:${c.id}`, engine: 'clone', name: `${c.name} (clone)`, gender: c.gender, locale: '' }))
  return [
    { id: 'default:male', engine: 'edge', name: 'Default Male', gender: 'male', locale: '' },
    { id: 'default:female', engine: 'edge', name: 'Default Female', gender: 'female', locale: '' },
    ...clones,
    // Khmer has only two Edge voices: add pitch/speed character variants so a cast doesn't all sound the same
    ...(await edgeVoices()).flatMap((v) => (v.locale.toLowerCase().startsWith('km') ? withVariants(v) : [v]))
  ]
}

/** Store a reference clip (5–15 s) + transcript as a clone voice. */
export async function createCloneVoice(p: { name: string; gender: Gender; refPath: string; refText: string; start?: number; duration?: number }): Promise<CloneVoice> {
  const id = uid('v')
  const dir = join(voicesDir, id)
  mkdirSync(dir, { recursive: true })
  const ref = join(dir, 'ref.wav')
  const r = await runFfmpeg([
    '-y', ...(p.start ? ['-ss', String(p.start)] : []), '-i', p.refPath, '-t', String(Math.min(15, p.duration ?? 15)), '-vn', '-ac', '1', '-ar', '24000',
    '-af', 'silenceremove=start_periods=1:start_threshold=-45dB,loudnorm=I=-18:TP=-2', '-c:a', 'pcm_s16le', ref
  ])
  if (r.code !== 0) {
    rmSync(dir, { recursive: true, force: true })
    throw ffFail('Reference audio conversion', r.stderr)
  }
  const voice: CloneVoice = { id, name: p.name.trim() || 'Voice', gender: p.gender, refAudio: ref, refText: p.refText.trim() }
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(voice, null, 2))
  return voice
}

/** Rename a cloned voice, change its gender or fix its transcript (the reference clip stays). */
export function updateCloneVoice(id: string, patch: { name?: string; gender?: Gender; refText?: string }): CloneVoice {
  if (!/^[\w-]+$/.test(id)) throw new Error('bad id')
  const file = join(voicesDir, id, 'meta.json')
  const v = JSON.parse(readFileSync(file, 'utf8')) as CloneVoice
  const refText = patch.refText?.trim() || v.refText
  const next: CloneVoice = {
    ...v,
    name: patch.name?.trim() || v.name,
    gender: patch.gender === 'male' || patch.gender === 'female' ? patch.gender : v.gender,
    refText,
    rev: refText === v.refText ? v.rev : (v.rev ?? 0) + 1
  }
  writeFileSync(file, JSON.stringify(next, null, 2))
  return next
}

export function deleteCloneVoice(id: string) {
  if (!/^[\w-]+$/.test(id)) throw new Error('bad id')
  rmSync(join(voicesDir, id), { recursive: true, force: true })
}

export const getCloneVoice = (id: string) => cloneVoices().find((v) => v.id === id)
