// Registers every pipeline step as a queued job type.

import { registerJob } from './queue'
import { ensureAudio, detectSilences } from './pipeline/extract'
import { separate, type SeparatePayload } from './pipeline/separate'
import { transcribe, type TranscribePayload } from './pipeline/transcribe'
import { diarize, type DiarizePayload } from './pipeline/diarize'
import { translate, type TranslatePayload } from './pipeline/translate'
import { tts, type TtsPayload } from './pipeline/tts'
import { mix, type MixPayload } from './pipeline/mix'
import { exportEpisode, type ExportPayload } from './pipeline/export'
import { readScreen, findSubtitleArea, type OcrPayload, type OcrAreaPayload } from './pipeline/ocr'
import { installEngines } from './pipeline/pysetup'
import { download, type DownloadPayload } from './pipeline/download'
import { polish, type PolishPayload } from './pipeline/polish'
import { genVideo, type GenVideoPayload } from './pipeline/genvideo'
import { makeThumbnails, type ThumbPayload } from './pipeline/thumbnail'
import { detectCastVoices, type CastVoicePayload } from './pipeline/castvoice'
import { listenForMusic, type CopyrightPayload } from './pipeline/copyright'
import { renderStory, type StoryPayload } from './pipeline/story'
import { getPeaks } from './lib/peaks'
import { share, type SharePayload } from './pipeline/share'

export function registerAllJobs() {
  registerJob<{ videoPath: string; epDir: string; durationSec: number }>('extract', {
    lane: 'cpu',
    label: () => 'Extract audio',
    run: (p, ctx) => ensureAudio(p.videoPath, p.epDir, p.durationSec, ctx)
  })
  registerJob<SeparatePayload>('separate', { lane: 'gpu', label: () => 'Remove BGM (separate vocals)', run: separate })
  registerJob<TranscribePayload>('transcribe', {
    lane: 'gpu',
    label: (p) => `Transcribe (${p.engine})`,
    run: transcribe
  })
  registerJob<DiarizePayload>('diarize', { lane: 'gpu', label: () => 'Detect speakers', run: diarize })
  registerJob<TranslatePayload>('translate', {
    lane: 'net',
    label: (p) => `Translate ${p.items.length} lines (${p.provider})`,
    run: translate
  })
  registerJob<TtsPayload>('tts', { lane: 'gpu', label: (p) => `Generate ${p.items.length} voice lines`, run: tts })
  registerJob<MixPayload>('mix', { lane: 'cpu', label: () => 'Mix dub track', run: mix })
  registerJob<ExportPayload>('export', { lane: 'cpu', label: (p) => `Export ${p.baseName}`, run: exportEpisode })
  registerJob<DownloadPayload>('download', { lane: 'net', label: () => 'Download video from link', run: download })
  registerJob<PolishPayload>('polish', { lane: 'net', label: (p) => `Polish ${p.items.length} lines for voice (${p.provider})`, run: polish })
  registerJob<GenVideoPayload>('genvideo', { lane: 'net', label: (p) => `AI Video from prompt (${p.seconds}s ${p.aspect})`, run: genVideo })
  registerJob<CopyrightPayload>('copyright', { lane: 'net', label: () => 'Copyright check: listening for songs and soundtracks', run: listenForMusic })
  registerJob<CastVoicePayload>('castvoice', { lane: 'net', label: (p) => `Who is speaking? (${p.actors.length} voices: man / woman / boy / girl / old)`, run: detectCastVoices })
  registerJob<ThumbPayload>('thumbnail', { lane: 'net', label: (p) => `AI Thumbnail (${p.mode === 'ai' ? 'Gemini' : 'video frame'}, ${p.aspect})`, run: makeThumbnails })
  registerJob<StoryPayload>('story', { lane: 'cpu', label: (p) => `Claude Video: ${p.plan.scenes.length} scenes`, run: renderStory })
  registerJob<OcrPayload>('ocr', { lane: 'net', label: () => 'Read screen subtitles', run: readScreen })
  registerJob<OcrAreaPayload>('ocrarea', { lane: 'net', label: () => 'Find subtitle area', run: async (p, ctx) => ({ area: await findSubtitleArea(p, ctx) }) })
  registerJob<{ groups: string[]; force?: boolean }>('engines.install', {
    lane: 'cpu',
    label: (p) => `Install engines: ${p.groups.join(', ')}`,
    run: installEngines
  })
  registerJob<{ path: string; durationSec: number; noiseDb?: number; minDur?: number }>('silences', {
    lane: 'cpu',
    label: () => 'Detect silences',
    run: async (p, ctx) => ({
      silences: await detectSilences(p.path, { noiseDb: p.noiseDb, minDur: p.minDur, durationSec: p.durationSec, signal: ctx.signal })
    })
  })
  registerJob<SharePayload>('share', {
    lane: 'net',
    label: (p) => `Post to ${{ youtube: 'YouTube', facebook: 'Facebook', tiktok: 'TikTok', telegram: 'Telegram' }[p.platform]}`,
    run: share
  })
  registerJob<{ path: string }>('peaks', { lane: 'cpu', label: () => 'Waveform', run: (p) => getPeaks(p.path) })
}
