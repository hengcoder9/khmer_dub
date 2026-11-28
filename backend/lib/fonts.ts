// Fonts for captions and text on the video: the app's bundled (OFL) Khmer fonts + fonts the user added.
// Both folders are copied next to the burn ASS at export (fontsdir), so libass finds them; Windows fonts work too.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fontsDir, userDataDir } from './paths'
import { fontInfo } from './fontinfo'

export const userFontsDir = join(userDataDir, 'fonts')

export interface FontEntry {
  family: string
  /** one file of the family (for the preview) */
  path: string
  source: 'app' | 'mine'
  khmer: boolean
}

const isFont = (f: string) => /\.(ttf|otf)$/i.test(f)

function scan(dir: string, source: FontEntry['source'], out: Map<string, FontEntry>) {
  if (!existsSync(dir)) return
  // regular before bold, so the preview loads the regular file
  for (const f of readdirSync(dir).filter(isFont).sort((a, b) => Number(/bold/i.test(a)) - Number(/bold/i.test(b)))) {
    const p = join(dir, f)
    const info = fontInfo(p)
    if (info && !out.has(info.family)) out.set(info.family, { family: info.family, path: p, source, khmer: info.khmer })
  }
}

export function listFonts(): FontEntry[] {
  const out = new Map<string, FontEntry>()
  scan(fontsDir, 'app', out)
  scan(userFontsDir, 'mine', out)
  return [...out.values()].sort((a, b) => Number(b.khmer) - Number(a.khmer) || a.family.localeCompare(b.family))
}

/** Add a .ttf / .otf the user picked (copied into the app, so projects keep working if the original moves). */
export function addFont(path: string): FontEntry {
  if (!isFont(path)) throw new Error('Choose a .ttf or .otf font file')
  const info = fontInfo(path)
  if (!info) throw new Error('This file is not a font the app can read')
  mkdirSync(userFontsDir, { recursive: true })
  const dest = join(userFontsDir, basename(path))
  copyFileSync(path, dest)
  return { family: info.family, path: dest, source: 'mine', khmer: info.khmer }
}

export function removeFont(family: string): void {
  if (!existsSync(userFontsDir)) return
  for (const f of readdirSync(userFontsDir).filter(isFont)) if (fontInfo(join(userFontsDir, f))?.family === family) rmSync(join(userFontsDir, f), { force: true })
}

/** Copy every font (app + user) into an export's work folder. */
export function copyFontsTo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  for (const src of [fontsDir, userFontsDir]) {
    if (!existsSync(src)) continue
    for (const f of readdirSync(src)) if (isFont(f)) copyFileSync(join(src, f), join(dir, f))
  }
}
