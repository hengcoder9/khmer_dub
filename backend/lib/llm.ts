// Gemini (REST), OpenRouter (OpenAI-compatible) and Claude (Anthropic SDK) clients with key rotation and 429 cooldown.

import Anthropic from '@anthropic-ai/sdk'
import { keyPool, type Provider } from './keys'
import { extractJson } from '../../shared/translate'

export type Part = { text: string } | { inlineData: { mimeType: string; data: string } }

export interface LlmOptions {
  provider: Provider
  model: string
  system?: string
  parts: Part[]
  /** Gemini responseSchema (OpenAPI subset); forces JSON output */
  schema?: unknown
  json?: boolean
  temperature?: number
  signal?: AbortSignal
  /** telemetry tag: "app" (default) or "gateway" */
  source?: string
}

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta'
const OPENROUTER = 'https://openrouter.ai/api/v1'

/** OpenAI-compatible gateway "CodeCraft": the user pastes its base URL (…/v1) in Settings → API Keys. */
let codecraftBase = ''
/** Claude: an organisation-level key (not scoped to a workspace) must name the workspace in a header. */
let claudeWorkspace = ''
export function setLlmConfig(c: { codecraftBaseUrl?: string; claudeWorkspaceId?: string }) {
  if (c.codecraftBaseUrl !== undefined) codecraftBase = normalizeBaseUrl(c.codecraftBaseUrl)
  if (c.claudeWorkspaceId !== undefined) claudeWorkspace = c.claudeWorkspaceId.trim()
}
const claudeClient = (key: string, timeout: number) =>
  new Anthropic({ apiKey: key, maxRetries: 0, timeout, ...(claudeWorkspace ? { defaultHeaders: { 'anthropic-workspace-id': claudeWorkspace } } : {}) })
/** Plain-language hint for Claude's "key not scoped to a workspace" error. */
/** '400 {"type":"error","error":{"message":"…"}}' (SDK errors) → '400: …' */
export function plainApiError(msg: string): string {
  const m = /^([\s\S]*?)(\d{3})\s+(\{[\s\S]*\})\s*$/.exec(msg.trim())
  if (!m) return msg
  try {
    const j = JSON.parse(m[3])
    const inner = j.error?.message ?? j.message
    // "Claude 400: 400 {…}" → "Claude 400: …"
    return inner ? (m[1].includes(m[2]) ? `${m[1]}${inner}` : `${m[1]}${m[2]}: ${inner}`) : msg
  } catch {
    return msg
  }
}

/** What to do about a Claude error — the fix first (the health list shows one line). */
export function claudeHint(raw: string): string {
  const msg = plainApiError(raw)
  if (/not scoped to a workspace|anthropic-workspace-id/i.test(msg))
    return `Claude key belongs to the whole organisation — paste a Workspace ID in Settings → API Keys → Claude, or create the key inside a workspace in the Claude Console. (${msg})`
  if (/invalid x-api-key|authentication_error|401/i.test(msg)) return `Claude key is wrong or was deleted — remove it and paste a new key from the Claude Console. (${msg})`
  if (/credit balance|billing|purchase credits/i.test(msg)) return `Claude account has no credit — add credit in the Claude Console → Billing. (${msg})`
  if (/disabled|revoked|no longer/i.test(msg)) return `Claude key is disabled — make a new key in the Claude Console. (${msg})`
  return msg
}
/** "https://x.com/v1/" or ".../v1/chat/completions" → "https://x.com/v1" (we append /chat/completions ourselves). */
export function normalizeBaseUrl(u: string): string {
  return u.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/+$/, '')
}
function codecraftUrl(): string {
  // a setup problem, not a network hiccup: fail at once instead of retrying
  if (!codecraftBase) throw new FatalLlmError('Set the CodeCraft base URL in Settings → API Keys (it is shown in your CodeCraft dashboard, e.g. https://…/v1).')
  return codecraftBase
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(Object.assign(new Error('Canceled'), { name: 'AbortError' }))
    })
  })

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

async function readError(res: Response): Promise<string> {
  const txt = await res.text().catch(() => '')
  try {
    const j = JSON.parse(txt)
    return j.error?.message ?? j.message ?? txt.slice(0, 300)
  } catch {
    return txt.slice(0, 300) || res.statusText
  }
}

/** Retired model → replacement Google named in its 404 ("...no longer available... use models/X"). */
const geminiReplacements = new Map<string, string>()
export const retiredGeminiModels = () => Object.fromEntries(geminiReplacements)

async function callGemini(key: string, o: LlmOptions): Promise<string> {
  const model = geminiReplacements.get(o.model) ?? o.model
  try {
    return await callGeminiOnce(key, { ...o, model })
  } catch (e) {
    const m = e instanceof HttpError && e.status === 404 && /no longer available|deprecated|not found/i.test(e.message)
      ? /use (?:models\/)?(gemini-[\w.-]+)/i.exec(e.message)
      : null
    if (!m || m[1] === model) throw e
    geminiReplacements.set(o.model, m[1])
    return callGeminiOnce(key, { ...o, model: m[1] })
  }
}

async function callGeminiOnce(key: string, o: LlmOptions): Promise<string> {
  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts: o.parts }],
    generationConfig: {
      temperature: o.temperature ?? 0.3,
      ...(o.schema || o.json ? { responseMimeType: 'application/json' } : {}),
      ...(o.schema ? { responseSchema: o.schema } : {})
    }
  }
  if (o.system) body.systemInstruction = { parts: [{ text: o.system }] }
  const res = await fetch(`${GEMINI}/models/${encodeURIComponent(o.model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
    signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000)
  })
  if (!res.ok) throw new HttpError(res.status, `Gemini ${res.status}: ${await readError(res)}`)
  const j = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>
    promptFeedback?: { blockReason?: string }
  }
  if (j.promptFeedback?.blockReason) throw new Error(`Gemini blocked the request: ${j.promptFeedback.blockReason}`)
  const c = j.candidates?.[0]
  const text = c?.content?.parts?.map((p) => p.text ?? '').join('') ?? ''
  if (!text) throw new Error(`Gemini returned no text (finishReason: ${c?.finishReason ?? 'unknown'})`)
  return text
}

/**
 * Most output one OpenRouter request may use. Without a limit OpenRouter assumes the model's maximum (65,535) and
 * refuses accounts whose credit can't cover that, even though a 60-line batch needs far less.
 */
export const OPENROUTER_MAX_TOKENS = 12_000
const MIN_AFFORDABLE_TOKENS = 1000

/** "…but can only afford 16000" → 16000 */
export function affordableTokens(msg: string): number | null {
  const m = msg.match(/can only afford\s+([\d,]+)/i)
  return m ? Number(m[1].replace(/,/g, '')) : null
}

async function callOpenAICompat(base: string, label: string, key: string, o: LlmOptions, jsonMode = true, maxTokens = base === OPENROUTER ? OPENROUTER_MAX_TOKENS : 0): Promise<string> {
  const content = o.parts.map((p) =>
    'text' in p ? { type: 'text', text: p.text } : { type: 'image_url', image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` } }
  )
  const messages = [
    ...(o.system ? [{ role: 'system', content: o.system }] : []),
    { role: 'user', content: content.length === 1 && 'text' in o.parts[0] ? (o.parts[0] as { text: string }).text : content }
  ]
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      'X-Title': 'KhmerDub Studio'
    },
    body: JSON.stringify({
      model: o.model,
      messages,
      temperature: o.temperature ?? 0.3,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      ...((o.schema || o.json) && jsonMode ? { response_format: { type: 'json_object' } } : {})
    }),
    signal: o.signal ? AbortSignal.any([o.signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000)
  })
  if (!res.ok) {
    const msg = await readError(res)
    // some gateways don't support JSON mode: ask again without it (the prompt already asks for JSON)
    if (res.status === 400 && jsonMode && (o.schema || o.json) && /response_format|json_object|json mode/i.test(msg)) return callOpenAICompat(base, label, key, o, false, maxTokens)
    if (res.status === 402) {
      // low balance: ask again for what the account can still pay for, else stop (retrying can't help)
      const can = affordableTokens(msg)
      const fit = can === null ? 0 : Math.floor(can * 0.9)
      if (fit >= MIN_AFFORDABLE_TOKENS && fit < maxTokens) return callOpenAICompat(base, label, key, o, jsonMode, fit)
      throw new FatalLlmError(`${label} 402: ${msg}\nAdd credit to your ${label} account, or pick a different translator.`)
    }
    throw new HttpError(res.status, `${label} ${res.status}: ${msg}`)
  }
  const j = (await res.json()) as { choices?: Array<{ message?: { content?: string }; finish_reason?: string }>; error?: { message?: string } }
  if (j.error) throw new Error(`${label}: ${j.error.message}`)
  const text = j.choices?.[0]?.message?.content ?? ''
  if (!text) throw new Error(`${label} returned no text`)
  // a cut-off JSON answer would only fail later with a confusing parse error
  if ((o.schema || o.json) && j.choices?.[0]?.finish_reason === 'length') throw new Error(`${label}: the answer was cut off at ${maxTokens || 'the model'} tokens`)
  return text
}

/** Models that accept server-side refusal fallbacks (`fallbacks: "default"`). */
const CLAUDE_FALLBACK_OK = /^claude-(opus-5-5|opus-5|sonnet-5-5|fable-5-[12]|mythos-5-[12])$/
/** Older models reject output_config.effort. */
const CLAUDE_NO_EFFORT = /^claude-(haiku-4|sonnet-4-5|opus-4-[01]|3)/

type ClaudeImageType = Anthropic.Beta.BetaBase64ImageSource['media_type']

async function callClaude(key: string, o: LlmOptions): Promise<string> {
  // the app rotates keys itself (llmText), so no SDK-level retries
  const client = claudeClient(key, 300_000)
  const content: Anthropic.Beta.BetaContentBlockParam[] = o.parts.map((p) =>
    'text' in p
      ? { type: 'text', text: p.text }
      : { type: 'image', source: { type: 'base64', media_type: p.inlineData.mimeType as ClaudeImageType, data: p.inlineData.data } }
  )
  // Claude has no Gemini-style responseSchema here; callers parse with extractJson, so ask for bare JSON
  const system = [o.system, o.schema || o.json ? 'Reply with only valid JSON: no prose and no code fences.' : '']
    .filter(Boolean)
    .join('\n\n')
  try {
    // streaming avoids HTTP timeouts on long translation batches
    const msg = await client.beta.messages
      .stream(
        {
          model: o.model,
          max_tokens: 64000,
          ...(system ? { system } : {}),
          ...(CLAUDE_NO_EFFORT.test(o.model) ? {} : { output_config: { effort: 'medium' as const } }),
          // if Claude declines (safety classifier), the API retries on a fallback model inside the same call
          ...(CLAUDE_FALLBACK_OK.test(o.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
          messages: [{ role: 'user', content }]
        },
        { signal: o.signal }
      )
      .finalMessage()
    if (msg.stop_reason === 'refusal') {
      const cat = msg.stop_details?.category
      throw new Error(`Claude declined this request${cat ? ` (${cat})` : ''}. Try Gemini for this text.`)
    }
    const text = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
    if (!text) throw new Error(`Claude returned no text (stop_reason: ${msg.stop_reason})`)
    return text
  } catch (e) {
    if (e instanceof Anthropic.APIUserAbortError) throw Object.assign(new Error('Canceled'), { name: 'AbortError' })
    if (e instanceof Anthropic.APIError && typeof e.status === 'number') throw new HttpError(e.status, claudeHint(`Claude ${e.status}: ${e.message}`))
    throw e
  }
}

/** A key/quota problem that no retry can fix — callers must not retry it. */
export class FatalLlmError extends Error {}

/** How long a 429 says to wait ("Please retry in 21h44m31.7s" or "retryDelay": "78271s"), or null. */
export function retryAfterMs(msg: string): number | null {
  const m = msg.match(/retry in\s+(?:(\d+)h)?\s*(?:(\d+)m(?!s))?\s*(?:([\d.]+)s)?/i)
  if (m && (m[1] || m[2] || m[3])) return Math.round(((Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0)) * 1000)
  const d = msg.match(/"?retryDelay"?\s*:\s*"([\d.]+)s"/)
  return d ? Math.round(Number(d[1]) * 1000) : null
}

/** Text completion with key rotation: 429 → cool key (60 s, or as long as the API says) and try the next; invalid key → cool 10 min. */
export async function llmText(o: LlmOptions): Promise<string> {
  const keys = keyPool.all(o.provider).length
  const maxAttempts = Math.max(3, keys * 2 + 2)
  let lastErr: Error | null = null
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { key, waitMs } = keyPool.next(o.provider)
    if (waitMs > 0) await sleep(Math.min(waitMs, 65_000), o.signal)
    const end = keyPool.begin(key.id, o.provider, o.model, o.source)
    try {
      const out = await (o.provider === 'gemini'
        ? await callGemini(key.key, o)
        : o.provider === 'claude'
          ? await callClaude(key.key, o)
          : o.provider === 'codecraft'
            ? await callOpenAICompat(codecraftUrl(), 'CodeCraft', key.key, o)
            : callOpenAICompat(OPENROUTER, 'OpenRouter', key.key, o))
      end(true)
      return out
    } catch (e) {
      const err = e as Error
      end(false, err.message)
      if (err.name === 'AbortError' && o.signal?.aborted) throw err
      if (err instanceof FatalLlmError) throw err
      lastErr = err
      if (err instanceof HttpError) {
        const badKey = err.status === 401 || err.status === 403 || (err.status === 400 && /api key/i.test(err.message))
        if (err.status === 429) {
          // daily quota: Google says "retry in 21h44m31s" — cool the key that long instead of 60 s
          keyPool.cool(key.id, Math.max(60_000, retryAfterMs(err.message) ?? 0))
          // every key out of quota for minutes or more → fail now instead of waiting it out
          if (keyPool.stats(o.provider).ready === 0 && keyPool.next(o.provider).waitMs > 120_000) {
            throw new FatalLlmError(`${err.message}\nAll your ${o.provider} keys are out of quota. Add another key in Settings → API Keys, or pick a different translator.`)
          }
        } else if (badKey) {
          keyPool.cool(key.id, 600_000)
          // every key of this provider rejected → fail now instead of waiting out the 10-min cooldown
          if (keyPool.stats(o.provider).ready === 0) throw new FatalLlmError(`${err.message}\nCheck the key in Settings → API Keys.`)
        } else if (err.status >= 500) await sleep(1500 * (attempt + 1), o.signal)
        else throw err // other 4xx: request problem, retrying won't help
      } else {
        await sleep(1000 * (attempt + 1), o.signal)
      }
    }
  }
  throw lastErr ?? new Error('LLM request failed')
}

export async function llmJson<T = unknown>(o: LlmOptions): Promise<T> {
  const text = await llmText({ ...o, json: true })
  return extractJson<T>(text)
}

/** Validate a key by listing models. Returns model ids on success. */
export async function testKey(provider: Provider, key: string): Promise<{ ok: boolean; detail: string; models?: string[] }> {
  try {
    if (provider === 'gemini') {
      const res = await fetch(`${GEMINI}/models?pageSize=200`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(15_000) })
      if (!res.ok) return { ok: false, detail: await readError(res) }
      const j = (await res.json()) as { models?: Array<{ name: string; supportedGenerationMethods?: string[] }> }
      const models = (j.models ?? [])
        .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
        .map((m) => m.name.replace(/^models\//, ''))
      return { ok: true, detail: `${models.length} models`, models }
    }
    if (provider === 'claude') {
      const client = claudeClient(key, 15_000)
      const models: string[] = []
      for await (const m of client.models.list()) models.push(m.id)
      return { ok: true, detail: `${models.length} models`, models }
    }
    if (provider === 'codecraft') {
      const res = await fetch(`${codecraftUrl()}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) })
      if (!res.ok) return { ok: false, detail: await readError(res) }
      const j = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: string }> }
      const models = (j.data ?? []).map((m) => m.id).filter((m): m is string => !!m)
      return { ok: true, detail: models.length ? `${models.length} models` : 'Key valid', models }
    }
    const res = await fetch(`${OPENROUTER}/key`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) return { ok: false, detail: await readError(res) }
    return { ok: true, detail: 'Key valid' }
  } catch (e) {
    return { ok: false, detail: claudeHint((e as Error).message) }
  }
}
