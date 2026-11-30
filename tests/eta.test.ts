import { describe, expect, it } from 'vitest'
import { timeLeft } from '../shared/eta'

describe('time left', () => {
  it('waits for enough lines before guessing', () => {
    expect(timeLeft(10_000, 2, 100)).toBe('')
    expect(timeLeft(60_000, 10, 0)).toBe('')
  })
  it('scales with the speed so far', () => {
    expect(timeLeft(60_000, 10, 600)).toBe('about 1 h 0 min left')
    expect(timeLeft(60_000, 10, 120)).toBe('about 12 min left')
    expect(timeLeft(60_000, 10, 2)).toBe('under a minute left')
  })
})
