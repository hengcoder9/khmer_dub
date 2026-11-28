// Fonts the user can pick for captions and text on the video: the app's Khmer fonts, the user's own files, and
// common Windows fonts that are installed here. The export (libass) finds all three.
import { create } from 'zustand'
import { mediaUrl, post, api } from './api'

export interface FontEntry {
  family: string
  path?: string
  source: 'app' | 'mine' | 'system'
  khmer: boolean
}

/** Windows fonts worth offering (shown only when installed). */
const SYSTEM: Array<{ family: string; khmer: boolean }> = [
  { family: 'Khmer UI', khmer: true },
  { family: 'Leelawadee UI', khmer: true },
  { family: 'DaunPenh', khmer: true },
  { family: 'MoolBoran', khmer: true },
  { family: 'Khmer OS', khmer: true },
  { family: 'Khmer OS Muol Light', khmer: true },
  { family: 'Khmer OS Siemreap', khmer: true },
  { family: 'Khmer OS Battambang', khmer: true },
  { family: 'Arial', khmer: false },
  { family: 'Arial Black', khmer: false },
  { family: 'Impact', khmer: false },
  { family: 'Segoe UI', khmer: false },
  { family: 'Tahoma', khmer: false },
  { family: 'Verdana', khmer: false },
  { family: 'Trebuchet MS', khmer: false },
  { family: 'Georgia', khmer: false },
  { family: 'Times New Roman', khmer: false },
  { family: 'Comic Sans MS', khmer: false },
  { family: 'Bahnschrift', khmer: false }
]

/** Is a local font installed? (its text measures differently from the fallback fonts) */
function installed(family: string): boolean {
  const c = document.createElement('canvas').getContext('2d')
  if (!c) return false
  const sample = 'mmmwwwlli ក ខ 0123'
  return ['monospace', 'serif', 'sans-serif'].some((fb) => {
    c.font = `40px ${fb}`
    const a = c.measureText(sample).width
    c.font = `40px "${family}", ${fb}`
    return c.measureText(sample).width !== a
  })
}

interface FontStore {
  fonts: FontEntry[]
  loaded: boolean
}

export const useFonts = create<FontStore>()(() => ({ fonts: [], loaded: false }))

const registered = new Set<string>()
async function register(f: FontEntry) {
  if (!f.path || registered.has(f.family)) return
  registered.add(f.family)
  try {
    const face = new FontFace(f.family, `url("${await mediaUrl(f.path)}")`)
    document.fonts.add(await face.load())
  } catch {
    registered.delete(f.family)
  }
}

let loading: Promise<void> | null = null
export function loadFonts(force = false): Promise<void> {
  if (loading && !force) return loading
  loading = (async () => {
    const r = await api<{ fonts: FontEntry[] }>('/fonts').catch(() => ({ fonts: [] as FontEntry[] }))
    const own = new Set(r.fonts.map((f) => f.family))
    const sys = SYSTEM.filter((s) => !own.has(s.family) && installed(s.family)).map((s) => ({ ...s, source: 'system' as const }))
    useFonts.setState({ fonts: [...r.fonts, ...sys], loaded: true })
    await Promise.all(r.fonts.map(register))
  })()
  return loading
}

export async function addFontFile(): Promise<FontEntry | null> {
  const path = await window.api.openFile({ title: 'Font file', filters: [{ name: 'Font', extensions: ['ttf', 'otf'] }] })
  if (!path) return null
  const f = await post<FontEntry>('/fonts/add', { path })
  await loadFonts(true)
  return f
}

export async function removeFontFamily(family: string) {
  await post('/fonts/remove', { family })
  registered.delete(family)
  await loadFonts(true)
}

/** CSS font-family with a Khmer fallback. */
export const fontStack = (family?: string) => `${family ? `"${family}", ` : ''}"Kantumruy Pro", "Khmer UI", sans-serif`
