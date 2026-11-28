// Share after export: platforms, captions per platform, and reading the AI upload text (.txt) back.

export type SharePlatform = 'youtube' | 'facebook' | 'tiktok' | 'telegram'

export const SHARE_PLATFORMS: SharePlatform[] = ['youtube', 'facebook', 'tiktok', 'telegram']

export interface UploadText {
  title: string
  description: string
  hashtags: string[]
}

/** Caption limits (characters). */
export const CAPTION_MAX: Record<SharePlatform, number> = { youtube: 4900, facebook: 60000, tiktok: 2200, telegram: 1024 }

const tags = (h: string[]) => h.map((t) => (t.startsWith('#') ? t : `#${t}`)).join(' ')

/** Cut text to `max` characters at a word / line end, with "…". */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s
  const cut = s.slice(0, max - 1)
  const at = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '))
  return (at > max * 0.6 ? cut.slice(0, at) : cut).trimEnd() + '…'
}

/**
 * The text each platform gets:
 *  YouTube: description + hashtags (the title is its own field; the first 3 hashtags show above the title)
 *  Facebook / Telegram: title, description, hashtags
 *  TikTok: title + hashtags (short; the inbox upload has no caption field, so this goes to the clipboard)
 * Telegram allows 1024 characters: the description is shortened, the title and hashtags are kept.
 */
export function captionFor(p: SharePlatform, t: UploadText): string {
  const title = t.title.trim()
  const desc = t.description.trim()
  const h = tags(t.hashtags)
  const join = (...parts: string[]) => parts.filter(Boolean).join('\n\n')
  if (p === 'youtube') return clip(join(desc, h), CAPTION_MAX.youtube)
  if (p === 'tiktok') return clip([title, h].filter(Boolean).join(' '), CAPTION_MAX.tiktok)
  if (p === 'facebook') return join(title, desc, h)
  const fixed = join(title, h).length + 4
  return join(title, clip(desc, Math.max(0, CAPTION_MAX.telegram - fixed)), h).slice(0, CAPTION_MAX.telegram)
}

/** Read "<video>.txt" as written by the export (title, blank line, description, blank line, hashtags). */
export function parseUploadText(txt: string): UploadText {
  const lines = txt.replace(/\r\n/g, '\n').trim().split('\n')
  if (!lines[0]) return { title: '', description: '', hashtags: [] }
  const title = lines.shift()!.trim()
  let hashtags: string[] = []
  const last = lines[lines.length - 1]?.trim() ?? ''
  if (last && last.split(/\s+/).every((w) => w.startsWith('#'))) {
    hashtags = last.split(/\s+/)
    lines.pop()
  }
  return { title, description: lines.join('\n').trim(), hashtags }
}

/** "#a #b, c" → ["#a", "#b", "#c"] */
export function parseHashtags(s: string): string[] {
  const out: string[] = []
  for (const w of s.split(/[\s,]+/)) {
    const t = w.trim().replace(/^#+/, '')
    if (t && !out.includes(`#${t}`)) out.push(`#${t}`)
  }
  return out
}
