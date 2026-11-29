import { describe, expect, it } from 'vitest'
import { planCloneLanes } from '../shared/lanes'

describe('voice-clone lanes fit the PC', () => {
  it('RTX 4060 8 GB + 32 GB RAM: one VoxCPM2 lane (3 asked filled VRAM and RAM)', () => {
    expect(planCloneLanes(3, 'voxcpm2', 8188, 31.8)).toEqual({ requested: 3, used: 1, limit: 1, reason: 'vram' })
  })
  it('F5-TTS is smaller: two lanes on 8 GB', () => {
    expect(planCloneLanes(4, 'f5', 8188, 31.8)).toMatchObject({ used: 2, limit: 2, reason: 'vram' })
  })
  it('24 GB card: three VoxCPM2 lanes if the RAM allows', () => {
    expect(planCloneLanes(3, 'voxcpm2', 24564, 64)).toEqual({ requested: 3, used: 3, limit: 3 })
    expect(planCloneLanes(3, 'voxcpm2', 24564, 32)).toMatchObject({ used: 2, reason: 'ram' })
  })
  it('no NVIDIA card: one lane on the CPU', () => {
    expect(planCloneLanes(2, 'voxcpm2', 0, 32)).toMatchObject({ used: 1, reason: 'cpu' })
  })
  it('asking for what fits changes nothing', () => {
    expect(planCloneLanes(1, 'voxcpm2', 8188, 32)).toEqual({ requested: 1, used: 1, limit: 1 })
  })
})
