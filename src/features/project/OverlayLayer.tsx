import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, Pencil, SlidersHorizontal, Trash2 } from 'lucide-react'
import type { Overlay } from '@shared/overlays'
import { TEXT_STYLES, TEXT_STYLE_IDS, isVideo, textCss, type TextStyleId } from '@shared/overlays'
import { uid } from '@shared/defaults'
import { mediaUrl, post } from '@/lib/api'
import { updateEpisode, useProject } from '@/store/project'
import { FontPicker } from '@/components/FontPicker'
import { fontStack, loadFonts } from '@/lib/fonts'
import { useUi } from '@/store/ui'
import { cn, isTyping } from '@/lib/utils'

function useFileUrl(path?: string) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    if (!path) return setUrl(null)
    void post('/media/allow', { path })
      .catch(() => {})
      .then(() => mediaUrl(path))
      .then((u) => alive && setUrl(u))
    return () => {
      alive = false
    }
  }, [path])
  return url
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))

/**
 * Stickers and text over the video at the current time (same place and size as the export).
 * Click to select: drag to move, pull the corner to resize, and a small bar offers Edit / Style / Copy / Delete.
 * Double-click a text (or press Enter) to type in it; Delete removes the selected item.
 * Positions are fractions of this box (= the output frame).
 */
export function OverlayLayer({ epId, overlays, time }: { epId: string; overlays: Overlay[]; time: number }) {
  const { t } = useTranslation()
  const box = useRef<HTMLDivElement>(null)
  const [h, setH] = useState(0)
  const [sel, setSel] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [drag, setDrag] = useState<{ id: string; x: number; y: number; w?: number; size?: number } | null>(null)
  const capFont = useProject((s) => s.project?.settings.captions?.font)
  const active = overlays.filter((o) => time >= o.start && time < o.end)
  const selected = active.find((o) => o.id === sel) ?? null

  const save = (id: string, patch: Partial<Overlay>) =>
    updateEpisode(epId, (e) => ({ ...e, overlays: (e.overlays ?? []).map((o) => (o.id === id ? ({ ...o, ...patch } as Overlay) : o)) }))
  const remove = (id: string) => {
    updateEpisode(epId, (e) => ({ ...e, overlays: (e.overlays ?? []).filter((o) => o.id !== id) }))
    setSel(null)
    setEditing(null)
  }
  const duplicate = (o: Overlay) => {
    const copy = { ...o, id: uid(), x: clamp(o.x + 0.04, 0, 1), y: clamp(o.y + 0.06, 0, 1) } as Overlay
    updateEpisode(epId, (e) => ({ ...e, overlays: [...(e.overlays ?? []), copy] }))
    setSel(copy.id)
  }

  // the app's / user's fonts, so the preview shows the chosen font
  useEffect(() => {
    void loadFonts()
  }, [])

  useEffect(() => {
    if (!box.current) return
    const ro = new ResizeObserver(([e]) => setH(e.contentRect.height))
    ro.observe(box.current)
    return () => ro.disconnect()
  }, [])

  // click anywhere else = deselect
  useEffect(() => {
    if (!sel) return
    const down = (e: PointerEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.('[data-ov]')) {
        setSel(null)
        setEditing(null)
      }
    }
    window.addEventListener('pointerdown', down)
    return () => window.removeEventListener('pointerdown', down)
  }, [sel])

  // keys for the selected item (before the line grid, which also uses Delete)
  useEffect(() => {
    if (!selected || editing) return
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target) || document.querySelector('[role="dialog"]')) return
      const k = e.key
      if (k === 'Delete' || k === 'Backspace') remove(selected.id)
      else if (k === 'Escape') setSel(null)
      else if ((k === 'Enter' || k === 'F2') && selected.kind === 'text') setEditing(selected.id)
      else if (k.toLowerCase() === 'd' && e.ctrlKey) duplicate(selected)
      else if (k.startsWith('Arrow')) {
        const step = e.shiftKey ? 0.02 : 0.005
        const dx = k === 'ArrowLeft' ? -step : k === 'ArrowRight' ? step : 0
        const dy = k === 'ArrowUp' ? -step : k === 'ArrowDown' ? step : 0
        save(selected.id, { x: clamp(selected.x + dx, 0, 1), y: clamp(selected.y + dy, 0, 1) })
      } else return
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    window.addEventListener('keydown', onKey, { capture: true })
    return () => window.removeEventListener('keydown', onKey, { capture: true })
  }, [selected, editing])

  if (!active.length) return <div ref={box} className="pointer-events-none absolute inset-0" />

  const startMove = (o: Overlay, ev: React.PointerEvent) => {
    if (editing === o.id) return
    ev.stopPropagation()
    ev.preventDefault()
    setSel(o.id)
    const r = box.current!.getBoundingClientRect()
    const ox = ev.clientX
    const oy = ev.clientY
    let cur = { id: o.id, x: o.x, y: o.y }
    const move = (e: PointerEvent) => {
      cur = { id: o.id, x: clamp(o.x + (e.clientX - ox) / r.width, 0, 1), y: clamp(o.y + (e.clientY - oy) / r.height, 0, 1) }
      setDrag(cur)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setDrag(null)
      if (cur.x !== o.x || cur.y !== o.y) save(o.id, { x: cur.x, y: cur.y })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const startResize = (o: Overlay, ev: React.PointerEvent) => {
    ev.stopPropagation()
    ev.preventDefault()
    const r = box.current!.getBoundingClientRect()
    const ox = ev.clientX
    let cur: { id: string; x: number; y: number; w?: number; size?: number } = { id: o.id, x: o.x, y: o.y }
    const move = (e: PointerEvent) => {
      const d = (e.clientX - ox) / r.width
      cur = o.kind === 'sticker' ? { ...cur, w: clamp(o.w + d * 2, 0.03, 1) } : { ...cur, size: clamp(o.size + d * 0.5, 0.02, 0.4) }
      setDrag(cur)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setDrag(null)
      if (o.kind === 'sticker' && cur.w) save(o.id, { w: cur.w })
      if (o.kind === 'text' && cur.size) save(o.id, { size: cur.size })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  return (
    <div ref={box} className="absolute inset-0 overflow-hidden" style={{ pointerEvents: 'none', containerType: 'size' }}>
      {active.map((o) => {
        const live = drag?.id === o.id ? { ...o, ...drag } : o
        const isSel = sel === o.id
        return (
          <div
            key={o.id}
            data-ov
            className={cn('group absolute select-none', editing === o.id ? 'cursor-text' : 'cursor-move', isSel && 'outline outline-2 outline-offset-2 outline-primary')}
            style={{ left: `${live.x * 100}%`, top: `${live.y * 100}%`, transform: 'translate(-50%, -50%)', opacity: o.opacity, pointerEvents: 'auto' }}
            onPointerDown={(e) => startMove(o, e)}
            onDoubleClick={(e) => {
              e.stopPropagation()
              if (o.kind === 'text') setEditing(o.id)
            }}
            title={o.kind === 'text' && !isSel ? t('ov.hintText', 'Click to select · double-click to edit the text') : undefined}
          >
            {o.kind === 'sticker' ? (
              <StickerView path={o.path} widthPct={(live as typeof o).w} />
            ) : editing === o.id ? (
              <TextEditor
                text={o.text}
                style={{ ...(textCss(TEXT_STYLES[o.style] ?? TEXT_STYLES.classic, Math.max(6, h * (live as typeof o).size)) as React.CSSProperties), fontFamily: fontStack(o.font || capFont) }}
                onDone={(v) => {
                  setEditing(null)
                  if (v === null) return
                  if (!v.trim()) remove(o.id)
                  else if (v !== o.text) save(o.id, { text: v })
                }}
              />
            ) : (
              <span className="whitespace-pre" style={{ ...(textCss(TEXT_STYLES[o.style] ?? TEXT_STYLES.classic, Math.max(6, h * (live as typeof o).size)) as React.CSSProperties), fontFamily: fontStack(o.font || capFont) }}>
                {o.text}
              </span>
            )}
            {editing !== o.id && (
              <span
                className="absolute -bottom-2 -right-2 hidden size-3.5 cursor-nwse-resize rounded-sm border-2 border-white bg-primary group-hover:block"
                style={isSel ? { display: 'block' } : undefined}
                onPointerDown={(e) => startResize(o, e)}
              />
            )}
            {isSel && !drag && editing !== o.id && (
              <ItemBar
                o={o}
                onEdit={() => setEditing(o.id)}
                onStyle={(style) => save(o.id, { style })}
                onFont={(font) => save(o.id, { font: font || undefined })}
                onCopy={() => duplicate(o)}
                onDelete={() => remove(o.id)}
                below={live.y < 0.18}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

/** The small bar over the selected sticker / text. */
function ItemBar({ o, onEdit, onStyle, onFont, onCopy, onDelete, below }: { o: Overlay; onEdit: () => void; onStyle: (s: TextStyleId) => void; onFont: (f: string) => void; onCopy: () => void; onDelete: () => void; below: boolean }) {
  const { t } = useTranslation()
  const btn = 'grid size-7 place-items-center rounded-md text-white/90 hover:bg-white/15 hover:text-white'
  const stop = (e: React.PointerEvent | React.MouseEvent) => e.stopPropagation()
  return (
    <div
      className={cn('absolute left-1/2 z-10 flex -translate-x-1/2 items-center gap-0.5 whitespace-nowrap rounded-lg border border-white/10 bg-neutral-900/95 p-0.5 shadow-lg backdrop-blur', below ? 'top-full mt-3' : 'bottom-full mb-3')}
      onPointerDown={stop}
      onDoubleClick={stop}
    >
      {o.kind === 'text' && (
        <>
          <button className={btn} title={t('ov.editText', 'Edit text (double-click / Enter)')} onClick={onEdit}>
            <Pencil className="size-3.5" />
          </button>
          <select
            className="h-7 max-w-[110px] rounded-md bg-transparent px-1 text-[11px] text-white/90 outline-none hover:bg-white/15 [&>option]:text-black"
            value={o.style}
            title={t('ov.style', 'Style')}
            onChange={(e) => onStyle(e.target.value as TextStyleId)}
          >
            {TEXT_STYLE_IDS.map((id) => (
              <option key={id} value={id}>
                {t(`ov.s.${id}`, TEXT_STYLES[id].name)}
              </option>
            ))}
          </select>
          <FontPicker compact value={o.font} onChange={onFont} placeholder={t('font.default', 'Default')} />
        </>
      )}
      <button className={btn} title={t('ov.duplicate', 'Duplicate (Ctrl+D)')} onClick={onCopy}>
        <Copy className="size-3.5" />
      </button>
      <button className={btn} title={t('ov.more', 'Timing, animation, opacity…')} onClick={() => useUi.getState().set({ dialog: 'overlays', overlayTab: 'list' })}>
        <SlidersHorizontal className="size-3.5" />
      </button>
      <span className="mx-0.5 h-4 w-px bg-white/15" />
      <button className={cn(btn, 'hover:bg-red-500/80')} title={t('ov.delete', 'Delete (Del)')} onClick={onDelete}>
        <Trash2 className="size-3.5" />
      </button>
    </div>
  )
}

/** Type right on the video, in the text's own style. Enter = done, Shift+Enter = new line, Esc = cancel. */
function TextEditor({ text, style, onDone }: { text: string; style: React.CSSProperties; onDone: (v: string | null) => void }) {
  const ref = useRef<HTMLSpanElement>(null)
  const done = useRef(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.innerText = text
    el.focus()
    const r = document.createRange()
    r.selectNodeContents(el)
    const s = window.getSelection()
    s?.removeAllRanges()
    s?.addRange(r)
  }, [])
  const finish = (v: string | null) => {
    if (done.current) return
    done.current = true
    onDone(v)
  }
  return (
    <span
      ref={ref}
      contentEditable
      suppressContentEditableWarning
      spellCheck={false}
      className="block min-w-[1ch] whitespace-pre rounded outline-none ring-2 ring-primary/70 ring-offset-2 ring-offset-transparent"
      style={{ ...style, cursor: 'text', userSelect: 'text' }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault()
          finish(ref.current?.innerText.replace(/\n+$/, '') ?? '')
        } else if (e.key === 'Escape') {
          e.preventDefault()
          finish(null)
        }
      }}
      onBlur={() => finish(ref.current?.innerText.replace(/\n+$/, '') ?? '')}
    />
  )
}

function StickerView({ path, widthPct }: { path: string; widthPct: number }) {
  const url = useFileUrl(path)
  // the sticker's width is a share of the frame width: size it from the parent box via container units
  const style = { width: `calc(${(widthPct * 100).toFixed(2)}cqw)`, display: 'block' } as React.CSSProperties
  if (!url) return null
  return isVideo(path) ? <video src={url} style={style} autoPlay loop muted playsInline draggable={false} /> : <img src={url} style={style} draggable={false} />
}
