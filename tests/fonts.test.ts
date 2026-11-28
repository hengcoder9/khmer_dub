import { afterAll, describe, expect, it } from 'vitest'
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fontInfo } from '../backend/lib/fontinfo'
import { addFont, copyFontsTo, listFonts, removeFont, userFontsDir } from '../backend/lib/fonts'
import { fontsDir } from '../backend/lib/paths'
import { textOverlayAss, withOverlayText, type TextOverlay } from '../shared/overlays'

const tmp = mkdtempSync(join(tmpdir(), 'kd-fonts-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

describe('fonts', () => {
  it('reads family names and Khmer support of the bundled fonts', () => {
    expect(fontInfo(join(fontsDir, 'Moul-Regular.ttf'))).toEqual({ family: 'Moul', khmer: true, latin: true })
    expect(fontInfo(join(fontsDir, 'KdamThmorPro-Regular.ttf'))?.family).toBe('Kdam Thmor Pro')
    expect(fontInfo(join(fontsDir, 'Moul-OFL.txt'))).toBeNull()
  })

  it('lists every bundled family once (Battambang regular + bold = one entry)', () => {
    const fams = listFonts().filter((f) => f.source === 'app').map((f) => f.family)
    for (const f of ['Kantumruy Pro', 'Hanuman', 'Moul', 'Koulen', 'Bokor', 'Battambang', 'Dangrek', 'Angkor', 'Fasthand', 'Freehand', 'Metal', 'Preahvihear', 'Kdam Thmor Pro']) expect(fams).toContain(f)
    expect(fams.filter((f) => f === 'Battambang')).toHaveLength(1)
    expect(listFonts().find((f) => f.family === 'Battambang')!.path).toMatch(/Regular/)
  })

  it('adds and removes a font of your own; exports get it too', () => {
    // a font under another family name: rename a bundled file's copy is not enough, so use one not in the list
    const mine = join(tmp, 'MyFont.ttf')
    copyFileSync(join(fontsDir, 'Koulen-Regular.ttf'), mine)
    const before = readdirSync(fontsDir).filter((f) => /\.(ttf|otf)$/i.test(f)).length
    try {
      const f = addFont(mine)
      expect(f).toMatchObject({ family: 'Koulen', source: 'mine', khmer: true })
      const out = join(tmp, 'work-fonts')
      copyFontsTo(out)
      expect(readdirSync(out)).toContain('MyFont.ttf')
      expect(readdirSync(out).filter((x) => /\.ttf$/i.test(x))).toHaveLength(before + 1)
      expect(() => addFont(join(fontsDir, 'Moul-OFL.txt'))).toThrow(/\.ttf or \.otf/)
    } finally {
      removeFont('Koulen')
    }
    expect(readdirSync(userFontsDir)).not.toContain('MyFont.ttf')
  })

  it('a text with its own font gets that font in the export (others keep the captions font)', () => {
    const base: Omit<TextOverlay, 'id'> = { kind: 'text', text: 'សួស្តី', style: 'classic', x: 0.5, y: 0.5, size: 0.1, start: 0, end: 2, anim: 'none', opacity: 1 }
    const r = textOverlayAss(
      [
        { ...base, id: 'a', font: 'Moul', windows: [{ start: 0, end: 2 }] },
        { ...base, id: 'b', windows: [{ start: 0, end: 2 }] }
      ],
      1280,
      720,
      'Kantumruy Pro'
    )
    expect(r.styles[0]).toMatch(/^Style: Ov0,Moul,/)
    expect(r.styles[1]).toMatch(/^Style: Ov1,Kantumruy Pro,/)
  })
})

describe('text styles land in the styles section', () => {
  const add = { styles: ['Style: Ov0,Moul,40,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,0,0,0,1'], events: ['Dialogue: 4,0:00:00.00,0:00:01.00,Ov0,,0,0,0,,x'] }
  const sections = (s: string) => {
    const lines = s.split('\n')
    return { style: lines.findIndex((l) => l.startsWith('Style: Ov0')), styles: lines.indexOf('[V4+ Styles]'), events: lines.indexOf('[Events]'), dialogue: lines.findIndex((l) => l.startsWith('Dialogue: 4')) }
  }
  it('captions file without any style yet (only the Format line)', () => {
    const ass = ['[Script Info]', '', '[V4+ Styles]', 'Format: Name, Fontname', '', '[Events]', 'Format: Layer, Start', ''].join('\n')
    const p = sections(withOverlayText(ass, add))
    expect(p.style).toBeGreaterThan(p.styles)
    expect(p.style).toBeLessThan(p.events)
    expect(p.dialogue).toBeGreaterThan(p.events)
  })
  it('no styles section at all', () => {
    const p = sections(withOverlayText(['[Script Info]', '', '[Events]', 'Format: Layer, Start', ''].join('\n'), add))
    expect(p.styles).toBeGreaterThan(-1)
    expect(p.style).toBeGreaterThan(p.styles)
    expect(p.style).toBeLessThan(p.events)
  })
})
