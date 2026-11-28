import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import QRCode from 'qrcode'
import { AlertTriangle, CheckCircle2, Copy, ExternalLink, FolderOpen, Image as ImageIcon, Loader2, LogOut, RefreshCw, Send, Share2, Sparkles, Square } from 'lucide-react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Field, Input, Progress, Select, Switch } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { api } from '@/lib/api'
import { episodeMeta, notify } from '@/lib/pipeline'
import { cancelJob, runJob, useJobs } from '@/store/jobs'
import { useAccount } from '@/store/account'
import { useUi } from '@/store/ui'
import { projectsRoot, useActiveEpisode, useProject } from '@/store/project'
import {
  connectPlatform,
  disconnectPlatform,
  loadShare,
  shareToken,
  tgChats,
  tgLoginAnswer,
  tgLoginCancel,
  tgLoginStart,
  tgLoginState,
  useShare,
  type TgChat,
  type TgLogin
} from '@/store/share'
import { captionFor, parseHashtags, SHARE_PLATFORMS, type SharePlatform, type UploadText } from '@shared/share'
import { PLATFORM_NAME, PlatformMark } from './marks'

type Run = { status: 'idle' | 'running' | 'done' | 'error'; jobId?: string; url?: string; note?: string; error?: string }

interface Prefs {
  on: Record<SharePlatform, boolean>
  privacy: 'public' | 'unlisted' | 'private'
  ai: boolean
  page: string
  fbFormat: 'auto' | 'video' | 'reel'
  chat: string
}

const PREFS_KEY = 'kd.share.prefs'
const DEFAULT_PREFS: Prefs = { on: { youtube: true, facebook: true, tiktok: true, telegram: true }, privacy: 'public', ai: true, page: '', fbFormat: 'auto', chat: '' }
function loadPrefs(): Prefs {
  try {
    return { ...DEFAULT_PREFS, ...(JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>) }
  } catch {
    return DEFAULT_PREFS
  }
}

/** where to post by hand when a platform is not set up (or not connected) */
const UPLOAD_PAGE: Record<SharePlatform, string> = {
  youtube: 'https://www.youtube.com/upload',
  facebook: 'https://www.facebook.com/',
  tiktok: 'https://www.tiktok.com/tiktokstudio/upload',
  telegram: 'https://web.telegram.org/'
}

const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p

export function ShareDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const ep = useActiveEpisode()
  const given = useUi((s) => s.shareFiles)
  const dir = useProject((s) => s.dir)
  const [offered, setOffered] = useState<string[]>(() => given.filter((f) => /\.mp4$/i.test(f)))
  const status = useShare((s) => s.status)
  const tg = useShare((s) => s.tg)
  const shareErr = useShare((s) => s.error)
  const signedIn = useAccount((s) => s.signedIn)
  const jobs = useJobs((s) => s.jobs)

  const [file, setFile] = useState(offered[0] ?? '')
  const [text, setText] = useState<UploadText>({ title: '', description: '', hashtags: [] })
  const [tagsRaw, setTagsRaw] = useState('')
  const [fromTxt, setFromTxt] = useState(false)
  const [thumb, setThumb] = useState('')
  const [aiBusy, setAiBusy] = useState(false)
  const [prefs, setPrefsState] = useState<Prefs>(loadPrefs)
  const [runs, setRuns] = useState<Partial<Record<SharePlatform, Run>>>({})
  const [chats, setChats] = useState<TgChat[] | null>(null)
  const posting = Object.values(runs).some((r) => r?.status === 'running')

  const setPrefs = (p: Partial<Prefs>) =>
    setPrefsState((x) => {
      const n = { ...x, ...p }
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(n))
      } catch {
        /* private mode: fine */
      }
      return n
    })

  useEffect(() => {
    loadShare().catch(() => {})
  }, [signedIn])

  // opened from the ribbon: the videos already exported for this episode
  useEffect(() => {
    if (offered.length || !ep) return
    ;(async () => {
      const root = dir ? dir : await projectsRoot()
      const r = await api<{ files: string[] }>('/media/scan-dir', { method: 'POST', body: JSON.stringify({ dir: `${root}\\exports\\${ep.label}` }) })
      const mp4 = r.files.filter((f) => /\.mp4$/i.test(f))
      setOffered(mp4)
      if (mp4[0]) setFile((f) => f || mp4[0])
    })().catch(() => {})
  }, [ep?.id])

  // the AI upload text next to the video ("<video>.txt")
  useEffect(() => {
    if (!file) return
    api<{ found: boolean } & Partial<UploadText>>('/share/text', { method: 'POST', body: JSON.stringify({ video: file }) })
      .then((r) => {
        setFromTxt(r.found)
        if (r.found) {
          setText({ title: r.title ?? '', description: r.description ?? '', hashtags: r.hashtags ?? [] })
          setTagsRaw((r.hashtags ?? []).join(' '))
        } else if (!text.title) setText((x) => ({ ...x, title: fileName(file).replace(/\.mp4$/i, '') }))
      })
      .catch(() => {})
    setRuns({})
  }, [file])

  // Telegram chats, once logged in
  useEffect(() => {
    if (tg.connected && !chats) tgChats().then(setChats).catch(() => setChats([]))
  }, [tg.connected])

  const fullText: UploadText = { ...text, hashtags: parseHashtags(tagsRaw) }
  const pages = status?.facebook.account?.pages ?? []
  const page = pages.find((p) => p.id === prefs.page) ?? pages[0]
  const chat = chats?.find((c) => c.id === prefs.chat) ?? chats?.[0]

  const ready = (p: SharePlatform): boolean => {
    if (!status) return false
    if (p === 'telegram') return status.telegram.configured && tg.connected && !!chat
    if (!status[p].configured || !status[p].account) return false
    return p !== 'facebook' || !!page
  }
  const chosen = SHARE_PLATFORMS.filter((p) => prefs.on[p] && ready(p))

  const pickFile = async () => {
    const f = await window.api.openFile({ title: t('share.pickVideo', 'Video to share'), filters: [{ name: 'MP4', extensions: ['mp4'] }] })
    if (f) setFile(f)
  }
  const pickThumb = async () => {
    const f = await window.api.openFile({ title: t('share.pickThumb', 'Thumbnail image'), filters: [{ name: 'Image', extensions: ['jpg', 'jpeg', 'png', 'webp'] }] })
    if (f) setThumb(f)
  }
  const writeWithAi = async () => {
    if (!ep) return
    setAiBusy(true)
    try {
      const m = await episodeMeta(ep.id)
      setText(m)
      setTagsRaw(m.hashtags.join(' '))
    } catch (e) {
      notify(e)
    } finally {
      setAiBusy(false)
    }
  }

  const post = async () => {
    if (!file || !chosen.length) return
    if (!fullText.title.trim()) return toast.error(t('share.needTitle', 'Write a title first'))
    const one = async (p: SharePlatform) => {
      setRuns((r) => ({ ...r, [p]: { status: 'running' } }))
      try {
        const auth = p === 'telegram' ? {} : await shareToken(p, p === 'facebook' ? page?.id : undefined)
        const res = await runJob<{ url?: string; note?: string }>(
          'share',
          {
            platform: p,
            file,
            ...fullText,
            thumb: thumb || undefined,
            token: 'accessToken' in auth ? auth.accessToken : undefined,
            privacy: prefs.privacy,
            aiDisclosure: prefs.ai,
            pageId: page?.id,
            fbFormat: prefs.fbFormat,
            chatId: chat?.id
          },
          undefined,
          (jobId) => setRuns((r) => ({ ...r, [p]: { status: 'running', jobId } }))
        )
        if (p === 'tiktok') await navigator.clipboard.writeText(captionFor('tiktok', fullText)).catch(() => {})
        setRuns((r) => ({ ...r, [p]: { status: 'done', url: res.url, note: res.note } }))
      } catch (e) {
        const msg = (e as Error).message
        setRuns((r) => ({ ...r, [p]: msg === 'Canceled' ? { status: 'idle' } : { status: 'error', error: msg } }))
        // an expired / removed login shows "Connect" again
        if (/connect .* again|not connected/i.test(msg)) loadShare().catch(() => {})
      }
    }
    await Promise.all(chosen.map(one))
  }

  const doneCount = Object.values(runs).filter((r) => r?.status === 'done').length

  return (
    <Dialog open onOpenChange={(v) => !v && !posting && onClose()}>
      <DialogContent className="max-h-[92vh] w-[940px] max-w-[96vw] overflow-y-auto p-0">
        <div className="flex items-start gap-3 border-b bg-gradient-to-r from-primary/10 via-transparent to-transparent p-5">
          <div className="grid size-10 place-items-center rounded-xl bg-brand text-primary-foreground shadow-sm shadow-primary/30">
            <Share2 className="size-5" />
          </div>
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-lg">{t('share.title', 'Share your video')}</DialogTitle>
            <DialogDescription className="text-sm text-muted-foreground">
              {t('share.sub', 'Post straight to your channels. The video goes from this PC to each platform.')}
            </DialogDescription>
          </div>
        </div>

        <div className="grid gap-5 p-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
          {/* left: what to post */}
          <div className="flex flex-col gap-3">
            <Field label={t('share.video', 'Video')}>
              <div className="flex gap-2">
                {offered.length > 1 ? (
                  <Select className="min-w-0 flex-1" value={file} onChange={setFile} options={offered.map((f) => ({ value: f, label: fileName(f) }))} />
                ) : (
                  <div className="flex h-9 min-w-0 flex-1 items-center truncate rounded-md border bg-muted/40 px-3 text-sm" title={file}>
                    {file ? fileName(file) : <span className="text-muted-foreground">{t('share.noVideo', 'Choose a video…')}</span>}
                  </div>
                )}
                <Button variant="outline" size="icon" className="size-9" onClick={pickFile} title={t('share.browse', 'Browse')}>
                  <FolderOpen />
                </Button>
              </div>
            </Field>
            <Field
              label={
                <span className="flex items-center gap-2">
                  {t('share.titleField', 'Title')}
                  {fromTxt && <span className="rounded-full bg-success/10 px-2 py-0.5 text-[10px] font-medium text-success">{t('share.fromAi', 'from the AI .txt')}</span>}
                </span>
              }
            >
              <Input value={text.title} maxLength={100} onChange={(e) => setText({ ...text, title: e.target.value })} />
            </Field>
            <Field label={t('share.desc', 'Description')}>
              <textarea
                className="min-h-[110px] w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                value={text.description}
                onChange={(e) => setText({ ...text, description: e.target.value })}
              />
            </Field>
            <Field label={t('share.tags', 'Hashtags')}>
              <Input value={tagsRaw} placeholder="#drama #khmer" onChange={(e) => setTagsRaw(e.target.value)} />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              {ep && (
                <Button variant="soft" size="sm" onClick={writeWithAi} disabled={aiBusy}>
                  {aiBusy ? <Loader2 className="animate-spin" /> : <Sparkles />} {t('share.ai', 'Write with AI')}
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={pickThumb}>
                <ImageIcon /> {thumb ? fileName(thumb) : t('share.thumb', 'Thumbnail (optional)')}
              </Button>
              {thumb && (
                <button className="text-xs text-muted-foreground hover:underline" onClick={() => setThumb('')}>
                  {t('common.remove', 'Remove')}
                </button>
              )}
            </div>
          </div>

          {/* right: where to post */}
          <div className="flex flex-col gap-2.5">
            {!signedIn && <Notice>{t('share.signIn', 'Sign in to connect YouTube, Facebook and TikTok.')}</Notice>}
            {signedIn && shareErr && <Notice>{shareErr}</Notice>}
            {SHARE_PLATFORMS.map((p) => (
              <PlatformCard
                key={p}
                p={p}
                on={prefs.on[p]}
                onToggle={(v) => setPrefs({ on: { ...prefs.on, [p]: v } })}
                ready={ready(p)}
                run={runs[p]}
                progress={runs[p]?.jobId ? jobs[runs[p]!.jobId!] : undefined}
                caption={captionFor(p, fullText)}
                file={file}
              >
                {p === 'youtube' && (
                  <div className="grid grid-cols-2 gap-2">
                    <Select
                      value={prefs.privacy}
                      onChange={(v) => setPrefs({ privacy: v as Prefs['privacy'] })}
                      options={[
                        { value: 'public', label: t('share.public', 'Public') },
                        { value: 'unlisted', label: t('share.unlisted', 'Unlisted') },
                        { value: 'private', label: t('share.private', 'Private') }
                      ]}
                    />
                    <Switch checked={prefs.ai} onChange={(v) => setPrefs({ ai: v })} label={<span className="text-xs">{t('share.aiLabel', 'Label: AI voices')}</span>} title={t('share.aiHint', 'Tells YouTube the video uses AI-made voices (required for realistic AI content).')} />
                  </div>
                )}
                {p === 'facebook' && pages.length > 0 && (
                  <div className="grid grid-cols-2 gap-2">
                    <Select value={page?.id ?? ''} onChange={(v) => setPrefs({ page: v })} options={pages.map((x) => ({ value: x.id, label: x.name }))} />
                    <Select
                      value={prefs.fbFormat}
                      onChange={(v) => setPrefs({ fbFormat: v as Prefs['fbFormat'] })}
                      options={[
                        { value: 'auto', label: t('share.fbAuto', 'Auto (Reel if vertical ≤ 90 s)') },
                        { value: 'video', label: t('share.fbVideo', 'Video') },
                        { value: 'reel', label: t('share.fbReel', 'Reel') }
                      ]}
                    />
                  </div>
                )}
                {p === 'tiktok' && <p className="text-xs text-muted-foreground">{t('share.ttNote', 'Goes to your TikTok inbox — finish the post in the TikTok app (the caption is copied for you).')}</p>}
                {p === 'telegram' && tg.connected && (
                  <div className="flex gap-2">
                    <Select
                      className="min-w-0 flex-1"
                      value={chat?.id ?? ''}
                      onChange={(v) => setPrefs({ chat: v })}
                      options={(chats ?? []).map((c) => ({ value: c.id, label: `${c.kind === 'channel' ? '📢 ' : c.kind === 'group' ? '👥 ' : c.kind === 'saved' ? '🔖 ' : '👤 '}${c.title}` }))}
                    />
                    <Button variant="outline" size="icon" className="size-9" title={t('share.reload', 'Reload chats')} onClick={() => tgChats().then(setChats).catch(notify)}>
                      <RefreshCw />
                    </Button>
                  </div>
                )}
              </PlatformCard>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 border-t bg-muted/30 px-5 py-3">
          <span className="mr-auto text-xs text-muted-foreground">
            {doneCount > 0 ? t('share.posted', 'Posted to {{n}} of {{m}}', { n: doneCount, m: Object.keys(runs).length }) : t('share.howMany', '{{n}} selected', { n: chosen.length })}
          </span>
          <Button variant="ghost" onClick={onClose} disabled={posting}>
            {t('common.close', 'Close')}
          </Button>
          <Button onClick={post} disabled={posting || !file || !chosen.length}>
            {posting ? <Loader2 className="animate-spin" /> : <Send />}
            {chosen.length ? t('share.post', 'Post to {{list}}', { list: chosen.map((p) => PLATFORM_NAME[p]).join(', ') }) : t('share.postNone', 'Connect a platform to post')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-2.5 text-xs text-amber-600 dark:text-amber-400">
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> <span>{children}</span>
    </div>
  )
}

function PlatformCard({
  p,
  on,
  onToggle,
  ready,
  run,
  progress,
  caption,
  file,
  children
}: {
  p: SharePlatform
  on: boolean
  onToggle: (v: boolean) => void
  ready: boolean
  run?: Run
  progress?: { progress: number; message?: string }
  caption: string
  file: string
  children?: React.ReactNode
}) {
  const { t } = useTranslation()
  const status = useShare((s) => s.status)
  const tg = useShare((s) => s.tg)
  const signedIn = useAccount((s) => s.signedIn)
  const [connecting, setConnecting] = useState<null | { reopen?: () => void; abort: AbortController }>(null)

  const configured = !status ? false : p === 'telegram' ? status.telegram.configured : status[p].configured
  const account = !status ? null : p === 'telegram' ? (tg.connected ? { name: tg.me?.name ?? 'Telegram', avatar: null } : null) : status[p].account

  const connect = async () => {
    if (p === 'telegram') return setConnecting({ abort: new AbortController() })
    const abort = new AbortController()
    setConnecting({ abort })
    try {
      await connectPlatform(p, abort.signal, (reopen) => setConnecting({ abort, reopen }))
      toast.success(t('share.connected', '{{p}} connected', { p: PLATFORM_NAME[p] }))
    } catch (e) {
      if ((e as Error).message !== 'Canceled') notify(e)
    } finally {
      setConnecting(null)
    }
  }
  const disconnect = async () => {
    if (!confirm(t('share.disconnectQ', 'Disconnect {{p}}? You can connect it again any time.', { p: PLATFORM_NAME[p] }))) return
    await disconnectPlatform(p).catch(notify)
  }
  const copy = () => navigator.clipboard.writeText(caption).then(() => toast.success(t('share.copied', 'Caption copied')))

  return (
    <div className={cn('rounded-xl border bg-card p-3 transition-colors', on && ready && 'border-primary/40 bg-primary/[0.03]')}>
      <div className="flex items-center gap-3">
        <PlatformMark p={p} className="size-8 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">{PLATFORM_NAME[p]}</div>
          <div className="truncate text-xs text-muted-foreground">
            {account ? (
              <span className="inline-flex items-center gap-1.5">
                {account.avatar && <img src={account.avatar} className="size-4 rounded-full" alt="" referrerPolicy="no-referrer" />}
                {account.name}
              </span>
            ) : !configured ? (
              t('share.notSetUp', 'Not turned on yet — post it yourself below')
            ) : (
              t('share.notConnected', 'Not connected')
            )}
          </div>
        </div>
        {account ? (
          <>
            <button className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground" title={t('share.disconnect', 'Disconnect')} onClick={disconnect}>
              <LogOut className="size-3.5" />
            </button>
            <Switch checked={on} onChange={onToggle} />
          </>
        ) : configured ? (
          <Button size="sm" variant="soft" onClick={connect} disabled={!!connecting || (p !== 'telegram' && !signedIn)}>
            {connecting && p !== 'telegram' ? <Loader2 className="animate-spin" /> : null} {t('share.connect', 'Connect')}
          </Button>
        ) : (
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={copy} title={t('share.copyCaption', 'Copy caption')}>
              <Copy />
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (file) window.api.showInFolder(file)
                window.api.account.openPayUrl(UPLOAD_PAGE[p])
              }}
            >
              <ExternalLink /> {t('share.openSite', 'Open')}
            </Button>
          </div>
        )}
      </div>

      {connecting && p !== 'telegram' && (
        <div className="mt-2 flex items-center gap-2 rounded-lg bg-muted/50 p-2 text-xs">
          <Loader2 className="size-3.5 animate-spin" />
          <span className="flex-1">{t('share.waiting', 'Finish in your browser, then come back here.')}</span>
          {connecting.reopen && (
            <button className="text-primary hover:underline" onClick={connecting.reopen}>
              {t('share.reopen', 'Open again')}
            </button>
          )}
          <button className="text-muted-foreground hover:underline" onClick={() => connecting.abort.abort()}>
            {t('common.cancel', 'Cancel')}
          </button>
        </div>
      )}
      {connecting && p === 'telegram' && <TelegramLogin onDone={() => setConnecting(null)} />}

      {account && on && children && <div className="mt-2.5">{children}</div>}

      {run && run.status !== 'idle' && (
        <div className="mt-2.5 text-xs">
          {run.status === 'running' && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-muted-foreground">
                <span>{progress?.message ?? t('share.starting', 'Starting…')}</span>
                <span className="flex items-center gap-2">
                  <span className="font-mono">{Math.round(progress?.progress ?? 0)}%</span>
                  {run.jobId && (
                    <button title={t('common.cancel', 'Cancel')} onClick={() => cancelJob(run.jobId!)} className="hover:text-destructive">
                      <Square className="size-3" />
                    </button>
                  )}
                </span>
              </div>
              <Progress value={progress?.progress ?? 0} />
            </div>
          )}
          {run.status === 'done' && (
            <div className="flex flex-col gap-1 rounded-lg bg-success/10 p-2 text-success">
              <div className="flex items-center gap-2 font-medium">
                <CheckCircle2 className="size-3.5" /> {t('share.done', 'Posted')}
                {run.url && (
                  <button className="ml-auto inline-flex items-center gap-1 hover:underline" onClick={() => window.api.account.openPayUrl(run.url!)}>
                    {t('share.view', 'View')} <ExternalLink className="size-3" />
                  </button>
                )}
              </div>
              {run.note && <span className="text-foreground/70">{run.note}</span>}
            </div>
          )}
          {run.status === 'error' && <div className="rounded-lg bg-destructive/10 p-2 text-destructive">{run.error}</div>}
        </div>
      )}
    </div>
  )
}

/** Log in to the user's own Telegram: QR code (scan on the phone) or phone number + code (+ 2-step password). */
function TelegramLogin({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation()
  const [st, setSt] = useState<TgLogin>({ status: 'idle' })
  const [qr, setQr] = useState('')
  const [phoneMode, setPhoneMode] = useState(false)
  const [phone, setPhone] = useState('')
  const [answer, setAnswer] = useState('')
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)

  const start = async (ph?: string) => {
    setBusy(true)
    try {
      setSt(await tgLoginStart(ph))
    } catch (e) {
      setSt({ status: 'error', error: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    alive.current = true
    void start()
    return () => {
      alive.current = false
    }
  }, [])
  // follow the login (new QR every ~30 s, accepted on the phone, password needed…)
  useEffect(() => {
    if (st.status === 'done') {
      void loadShare().then(onDone)
      return
    }
    if (st.status === 'error') return
    const id = setInterval(() => tgLoginState().then((s) => alive.current && setSt(s)).catch(() => {}), 1500)
    return () => clearInterval(id)
  }, [st.status])
  useEffect(() => {
    if (st.status === 'qr') QRCode.toDataURL(st.url, { margin: 1, width: 200 }).then(setQr).catch(() => setQr(''))
  }, [st.status === 'qr' ? st.url : ''])

  const send = async () => {
    setBusy(true)
    try {
      setSt(await tgLoginAnswer(answer))
      setAnswer('')
    } catch (e) {
      notify(e)
    } finally {
      setBusy(false)
    }
  }
  const cancel = async () => {
    await tgLoginCancel()
    onDone()
  }

  const body = useMemo(() => {
    if (st.status === 'error')
      return (
        <div className="flex flex-col gap-2">
          <span className="text-destructive">{st.error}</span>
          <Button size="sm" variant="outline" onClick={() => start(phoneMode ? phone : undefined)}>
            {t('share.tryAgain', 'Try again')}
          </Button>
        </div>
      )
    if (st.status === 'code' || st.status === 'password')
      return (
        <div className="flex flex-col gap-2">
          <span>
            {st.status === 'code'
              ? st.viaApp
                ? t('share.tgCodeApp', 'Telegram sent a login code to your Telegram app. Type it here:')
                : t('share.tgCodeSms', 'Telegram sent a login code by SMS. Type it here:')
              : t('share.tgPassword', 'Your account has a 2-step verification password.') + (st.hint ? ` (${st.hint})` : '')}
          </span>
          <div className="flex gap-2">
            <Input autoFocus type={st.status === 'password' ? 'password' : 'text'} value={answer} onChange={(e) => setAnswer(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && answer && send()} />
            <Button size="sm" className="h-9" onClick={send} disabled={!answer || busy}>
              {busy ? <Loader2 className="animate-spin" /> : t('share.next', 'Next')}
            </Button>
          </div>
        </div>
      )
    if (phoneMode)
      return (
        <div className="flex flex-col gap-2">
          <span>{t('share.tgPhone', 'Your phone number with the country code:')}</span>
          <div className="flex gap-2">
            <Input autoFocus placeholder="+855 12 345 678" value={phone} onChange={(e) => setPhone(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && phone && start(phone)} />
            <Button size="sm" className="h-9" onClick={() => start(phone)} disabled={!phone || busy}>
              {busy ? <Loader2 className="animate-spin" /> : t('share.sendCode', 'Send code')}
            </Button>
          </div>
        </div>
      )
    return (
      <div className="flex items-center gap-3">
        <div className="grid size-[120px] shrink-0 place-items-center overflow-hidden rounded-lg bg-white">
          {st.status === 'qr' && qr ? <img src={qr} alt="Telegram QR" className="size-full" /> : <Loader2 className="size-5 animate-spin text-slate-400" />}
        </div>
        <ol className="list-decimal space-y-1 pl-4">
          <li>{t('share.tgQr1', 'Open Telegram on your phone')}</li>
          <li>{t('share.tgQr2', 'Settings → Devices → Link Desktop Device')}</li>
          <li>{t('share.tgQr3', 'Scan this code')}</li>
        </ol>
      </div>
    )
  }, [st, qr, phoneMode, phone, answer, busy])

  return (
    <div className="mt-2 flex flex-col gap-2 rounded-lg bg-muted/50 p-2.5 text-xs">
      {body}
      <div className="flex gap-3">
        {st.status !== 'code' && st.status !== 'password' && (
          <button
            className="text-primary hover:underline"
            onClick={async () => {
              await tgLoginCancel()
              if (phoneMode) {
                setPhoneMode(false)
                void start()
              } else {
                setPhoneMode(true)
                setSt({ status: 'idle' })
              }
            }}
          >
            {phoneMode ? t('share.useQr', 'Use a QR code instead') : t('share.usePhone', 'Use phone number instead')}
          </button>
        )}
        <button className="ml-auto text-muted-foreground hover:underline" onClick={cancel}>
          {t('common.cancel', 'Cancel')}
        </button>
      </div>
      <span className="text-[10px] text-muted-foreground">{t('share.tgPrivacy', 'Your Telegram login stays on this PC (encrypted). KhmerDub only posts the videos you choose.')}</span>
    </div>
  )
}
