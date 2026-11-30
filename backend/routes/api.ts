import type { FastifyInstance } from 'fastify'
import websocket from '@fastify/websocket'
import { join } from 'node:path'
import type { Gender } from '../../shared/types'
import { cancelJob, createJob, listJobs, setGpuLanes } from '../queue'
import { subscribe } from '../lib/events'
import { keyPool, type Provider, type RouteMode } from '../lib/keys'
import { configureGateway, gatewayState, type GatewayConfig } from '../lib/gateway'
import { setLlmConfig, testKey } from '../lib/llm'
import { cloneLanePlan, setCloneLanes, nextCloneLane } from '../lib/python'
import { queryGpu } from './health'
import { totalmem } from 'node:os'
import { cacheDir } from '../lib/paths'
import { allowFile } from '../lib/allow'
import { fxClip, sfxWav } from '../lib/fxrender'
import type { VoiceFx } from '../../shared/fx'
import { shortenLine } from '../pipeline/translate'
import { planEdit, type AiEditRequest } from '../pipeline/aiedit'
import { planCreate, thumbPlan, videoPrompt, writeMeta, type CreatorRequest } from '../pipeline/aicreate'
import { planStory } from '../pipeline/story'
import { allVoices, createCloneVoice, deleteCloneVoice, edgeVoices, getCloneVoice, updateCloneVoice } from '../pipeline/voices'
import { previewVoice } from '../pipeline/tts'
import { cudaInfo, engineStatus, hasNvidia } from '../pipeline/pysetup'
import { addFont, listFonts, removeFont } from '../lib/fonts'

export async function apiRoutes(app: FastifyInstance) {
  await app.register(websocket)

  app.get('/ws', { websocket: true }, (socket) => {
    socket.send(JSON.stringify({ type: 'keys', ...keyPool.stats('gemini') }))
    const off = subscribe((ev) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(ev))
    })
    socket.on('close', off)
  })

  // jobs
  app.post<{ Body: { type: string; payload: unknown; episodeId?: string } }>('/jobs', async (req) =>
    createJob(req.body.type, req.body.payload, req.body.episodeId)
  )
  app.get('/jobs', async () => listJobs())
  app.post<{ Params: { id: string } }>('/jobs/:id/cancel', async (req) => ({ ok: cancelJob(req.params.id) }))

  // keys (values come from electron main; renderer only sees ids/stats)
  app.get('/keys/stats', async () => ({ gemini: keyPool.stats('gemini'), openrouter: keyPool.stats('openrouter'), claude: keyPool.stats('claude'), codecraft: keyPool.stats('codecraft') }))
  app.post<{ Body: { provider: Provider } }>('/keys/test', async (req) => {
    const results = await Promise.all(keyPool.all(req.body.provider).map(async (k) => ({ id: k.id, ...(await testKey(k.provider, k.key)) })))
    return { results }
  })

  // AI gateway: key routing, telemetry, local /v1 server
  app.get('/gateway/state', async () => ({ mode: keyPool.mode, keys: keyPool.snapshot(), telemetry: keyPool.telemetry(150), gateway: gatewayState() }))
  app.post<{ Body: { mode: RouteMode } }>('/gateway/mode', async (req) => {
    if (['spread', 'rotate', 'adaptive'].includes(req.body?.mode)) keyPool.mode = req.body.mode
    return { mode: keyPool.mode }
  })
  app.post<{ Body: Partial<GatewayConfig> }>('/gateway/config', async (req) => {
    const b = req.body ?? {}
    const port = b.port === undefined ? undefined : Math.round(Number(b.port))
    if (port !== undefined && !(port >= 1024 && port <= 65535)) throw Object.assign(new Error('Port must be 1024–65535'), { statusCode: 400 })
    return configureGateway({ ...b, port })
  })
  app.post<{ Body: { id: string } }>('/gateway/uncool', async (req) => ({ ok: keyPool.uncool(req.body?.id) }))
  app.post('/gateway/probe', async () => {
    const providers: Provider[] = ['gemini', 'claude', 'openrouter', 'codecraft']
    const all = providers.flatMap((p) => keyPool.all(p))
    const results = await Promise.all(
      all.map(async (k) => {
        const t0 = Date.now()
        const r = await testKey(k.provider, k.key)
        return { id: k.id, ok: r.ok, detail: r.detail, ms: Date.now() - t0 }
      })
    )
    return { results }
  })

  // AI helpers
  // OpenAI-compatible gateways (CodeCraft): base URL from Settings → API Keys
  app.post<{ Body: { codecraftBaseUrl?: string; claudeWorkspaceId?: string } }>('/llm/config', async (req) => {
    setLlmConfig(req.body ?? {})
    return { ok: true }
  })
  app.post<{ Body: Parameters<typeof shortenLine>[0] }>('/ai/shorten', async (req) => ({ text: await shortenLine(req.body) }))
  app.post<{ Body: AiEditRequest }>('/ai/edit', async (req) => planEdit(req.body))
  app.post<{ Body: CreatorRequest }>('/ai/create', async (req) => planCreate(req.body))
  app.post<{ Body: Parameters<typeof writeMeta>[0] }>('/ai/meta', async (req) => writeMeta(req.body))
  app.post<{ Body: Parameters<typeof videoPrompt>[0] }>('/ai/video-prompt', async (req) => videoPrompt(req.body))
  app.post<{ Body: Parameters<typeof thumbPlan>[0] }>('/ai/thumb-plan', async (req) => thumbPlan(req.body))
  app.post<{ Body: Parameters<typeof planStory>[0] }>('/ai/story', async (req) => planStory(req.body))

  // voices
  app.get<{ Querystring: { refresh?: string } }>('/voices', async (req) => {
    if (req.query.refresh) await edgeVoices(true)
    return allVoices()
  })
  app.post<{ Body: { name: string; gender: Gender; refPath: string; refText: string; start?: number; duration?: number } }>('/voices/clone', async (req) =>
    createCloneVoice(req.body)
  )
  app.get<{ Params: { id: string } }>('/voices/clone/:id', async (req, reply) => getCloneVoice(req.params.id) ?? reply.code(404).send({ error: 'Voice not found' }))
  app.patch<{ Params: { id: string }; Body: { name?: string; gender?: Gender; refText?: string } }>('/voices/clone/:id', async (req) => updateCloneVoice(req.params.id, req.body))
  app.delete<{ Params: { id: string } }>('/voices/clone/:id', async (req) => {
    deleteCloneVoice(req.params.id)
    return { ok: true }
  })
  // Effects dialog: hear a sound effect, or a voice clip with an effect
  app.post<{ Body: { sfx?: string; path?: string; fx?: VoiceFx } }>('/fx/preview', async (req, reply) => {
    try {
      const out = req.body.sfx ? await sfxWav(req.body.sfx) : req.body.path && req.body.fx ? await fxClip(req.body.path, req.body.fx) : null
      if (!out) return reply.code(400).send({ error: 'sfx, or path + fx, required' })
      allowFile(out)
      return { path: out }
    } catch (e) {
      return reply.code(422).send({ error: (e as Error).message })
    }
  })
  app.post<{ Body: { voiceId: string; text: string; defaultMale: string; defaultFemale: string } }>('/voices/preview', async (req) => {
    const path = await previewVoice({ ...req.body, outDir: join(cacheDir, 'preview') })
    allowFile(path)
    return { path }
  })

  // fonts (captions + text on the video): bundled Khmer fonts + the user's own
  app.get('/fonts', async () => ({ fonts: listFonts().map((f) => (allowFile(f.path), f)) }))
  app.post<{ Body: { path: string } }>('/fonts/add', async (req, reply) => {
    try {
      const f = addFont(String(req.body?.path ?? ''))
      allowFile(f.path)
      return f
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message })
    }
  })
  app.post<{ Body: { family: string } }>('/fonts/remove', async (req) => {
    removeFont(String(req.body?.family ?? ''))
    return { ok: true }
  })

  // engines
  app.get('/engines/status', async () => ({ groups: await engineStatus(), nvidia: await hasNvidia() }))
  app.get('/engines/cuda', async () => cudaInfo())
  app.post<{ Body: { gpuLanes?: number; cloneLanes?: number; clone?: { model?: string; ckptFile?: string; vocabFile?: string } } }>(
    '/engines/config',
    async (req) => {
      if (req.body.gpuLanes) setGpuLanes(req.body.gpuLanes)
      if (req.body.cloneLanes || req.body.clone) {
        const gpu = await queryGpu().catch(() => null)
        setCloneLanes(req.body.cloneLanes ?? 1, req.body.clone, { vramMiB: gpu?.memTotal ?? 0, ramGB: totalmem() / 1024 ** 3 })
      }
      return { ok: true, clone: cloneLanePlan() }
    }
  )
  app.get('/engines/clone/plan', async () => cloneLanePlan())
  app.get('/engines/clone/health', async () => nextCloneLane().call('/health', undefined, 120_000))
  // first load of VoxCPM2 downloads the model (~5 GB): allow a long time
  app.post('/engines/clone/warmup', async () => nextCloneLane().call('/warmup', {}, 3_600_000))
}
