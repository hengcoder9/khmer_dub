import { describe, expect, it } from 'vitest'
import { outputSize, usefulResolution } from '../shared/ranges'

describe('export resolution: never a pointless upscale', () => {
  it('480×854 source "4K" → 720p (was 2160×3840: 8× slower, 5× bigger, no sharper)', () => {
    expect(usefulResolution(2160, 480, 854)).toBe(720)
    expect(outputSize('9:16', 480, 854, 2160)).toEqual({ w: 720, h: 1280 })
    expect(outputSize('source', 480, 854, 1080)).toEqual({ w: 720, h: 1282 }) // 854 × 1.5, even
  })
  it('1080p → 4K is still allowed (2× — the YouTube quality trick)', () => {
    expect(usefulResolution(2160, 1920, 1080)).toBe(2160)
    expect(outputSize('source', 1920, 1080, 2160)).toEqual({ w: 3840, h: 2160 })
  })
  it('720p source: up to 1440p', () => {
    expect(usefulResolution(2160, 1280, 720)).toBe(1440)
  })
  it('smaller than the source, or "original": unchanged', () => {
    expect(usefulResolution(720, 1920, 1080)).toBe(720)
    expect(usefulResolution(undefined, 480, 854)).toBeUndefined()
    expect(usefulResolution(1080, 0, 0)).toBe(1080)
  })
})
