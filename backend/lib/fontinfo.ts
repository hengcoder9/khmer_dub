// Read a TrueType / OpenType font's family name and whether it has Khmer letters (no dependencies).
// libass looks fonts up by family name, so the name in the file is what an ASS style must use.
import { readFileSync } from 'node:fs'

export interface FontInfo {
  family: string
  /** has the Khmer block (ក U+1780) */
  khmer: boolean
  /** has Latin letters (A) */
  latin: boolean
}

function tables(b: Buffer): Map<string, { off: number; len: number }> {
  const out = new Map<string, { off: number; len: number }>()
  const tag = b.toString('latin1', 0, 4)
  // a collection (.ttc): read the first font
  const base = tag === 'ttcf' ? b.readUInt32BE(12) : 0
  const n = b.readUInt16BE(base + 4)
  for (let i = 0; i < n; i++) {
    const r = base + 12 + i * 16
    out.set(b.toString('latin1', r, r + 4), { off: b.readUInt32BE(r + 8), len: b.readUInt32BE(r + 12) })
  }
  return out
}

function familyName(b: Buffer, t: { off: number }): string {
  const count = b.readUInt16BE(t.off + 2)
  const strings = t.off + b.readUInt16BE(t.off + 4)
  const found: Record<string, string> = {}
  for (let i = 0; i < count; i++) {
    const r = t.off + 6 + i * 12
    const platform = b.readUInt16BE(r)
    const lang = b.readUInt16BE(r + 4)
    const id = b.readUInt16BE(r + 6)
    if (id !== 1 && id !== 16) continue
    const len = b.readUInt16BE(r + 8)
    const at = strings + b.readUInt16BE(r + 10)
    let s = ''
    if (platform === 3 || platform === 0) {
      for (let k = 0; k + 1 < len; k += 2) s += String.fromCharCode(b.readUInt16BE(at + k))
    } else if (platform === 1) s = b.toString('latin1', at, at + len)
    if (!s) continue
    // English (Windows 0x409 / Mac 0) wins over other languages
    const key = `${id}:${platform === 3 && lang === 0x409 ? 'en' : platform === 1 && lang === 0 ? 'en' : 'x'}`
    found[key] ??= s
  }
  // Windows GDI / libass match the legacy family name (id 1); the "typographic" one (16) is the fallback
  return (found['1:en'] ?? found['1:x'] ?? found['16:en'] ?? found['16:x'] ?? '').trim()
}

/** Does the cmap map this code point? (formats 4 and 12) */
function hasChar(b: Buffer, t: { off: number }, cp: number): boolean {
  const n = b.readUInt16BE(t.off + 2)
  for (let i = 0; i < n; i++) {
    const r = t.off + 4 + i * 8
    const platform = b.readUInt16BE(r)
    const enc = b.readUInt16BE(r + 2)
    if (!((platform === 3 && (enc === 1 || enc === 10)) || platform === 0)) continue
    const st = t.off + b.readUInt32BE(r + 4)
    const format = b.readUInt16BE(st)
    if (format === 4) {
      const segX2 = b.readUInt16BE(st + 6)
      const ends = st + 14
      const starts = ends + segX2 + 2
      for (let s = 0; s < segX2; s += 2) {
        const end = b.readUInt16BE(ends + s)
        if (cp <= end) return cp >= b.readUInt16BE(starts + s)
      }
    } else if (format === 12) {
      const groups = b.readUInt32BE(st + 12)
      for (let g = 0; g < groups; g++) {
        const at = st + 16 + g * 12
        if (cp >= b.readUInt32BE(at) && cp <= b.readUInt32BE(at + 4)) return true
      }
    }
  }
  return false
}

export function fontInfo(path: string): FontInfo | null {
  try {
    const b = readFileSync(path)
    const t = tables(b)
    const name = t.get('name')
    const cmap = t.get('cmap')
    if (!name) return null
    const family = familyName(b, name)
    if (!family) return null
    return { family, khmer: cmap ? hasChar(b, cmap, 0x1780) : false, latin: cmap ? hasChar(b, cmap, 0x41) : false }
  } catch {
    return null
  }
}
