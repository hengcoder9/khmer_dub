import { describe, expect, it } from 'vitest'
import { affordableTokens, OPENROUTER_MAX_TOKENS } from '../backend/lib/llm'

describe('openrouter token limit', () => {
  it('reads what a low balance can still afford', () => {
    expect(affordableTokens('You requested up to 65535 tokens, but can only afford 16000. To increase, visit')).toBe(16000)
    expect(affordableTokens('can only afford 4,200')).toBe(4200)
    expect(affordableTokens('Insufficient credits')).toBeNull()
  })
  it('asks for far less than the 65,535 default', () => {
    expect(OPENROUTER_MAX_TOKENS).toBeLessThanOrEqual(16000)
  })
})
