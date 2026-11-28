import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, Plus, Search, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/controls'
import { addFontFile, fontStack, loadFonts, removeFontFamily, useFonts, type FontEntry } from '@/lib/fonts'
import { notify } from '@/lib/pipeline'
import { cn } from '@/lib/utils'

/**
 * Font menu: every font shown in its own face with a Khmer + Latin sample.
 * `compact` = a small "Aa" trigger (for the bar over a selected text on the video).
 */
export function FontPicker({ value, onChange, compact, className, placeholder }: { value?: string; onChange: (family: string) => void; compact?: boolean; className?: string; placeholder?: string }) {
  const { t } = useTranslation()
  const fonts = useFonts((s) => s.fonts)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  useEffect(() => {
    void loadFonts()
  }, [])

  const groups = useMemo(() => {
    const match = (f: FontEntry) => !q || f.family.toLowerCase().includes(q.toLowerCase())
    return [
      { id: 'khmer', label: t('font.khmer', 'Khmer fonts'), list: fonts.filter((f) => f.khmer && f.source !== 'mine' && match(f)) },
      { id: 'mine', label: t('font.mine', 'My fonts'), list: fonts.filter((f) => f.source === 'mine' && match(f)) },
      { id: 'latin', label: t('font.latin', 'Latin / English'), list: fonts.filter((f) => !f.khmer && f.source !== 'mine' && match(f)) }
    ].filter((g) => g.list.length || g.id === 'mine')
  }, [fonts, q])

  const add = async () => {
    try {
      const f = await addFontFile()
      if (f) {
        onChange(f.family)
        toast.success(t('font.added', 'Font added: {{f}}', { f: f.family }))
      }
    } catch (e) {
      notify(e)
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {compact ? (
          <button className={cn('flex h-7 items-center gap-1 rounded-md px-1.5 text-[11px] text-white/90 hover:bg-white/15', className)} title={t('font.font', 'Font')}>
            <span className="max-w-[90px] truncate" style={{ fontFamily: fontStack(value) }}>
              {value || t('font.default', 'Default')}
            </span>
            <ChevronDown className="size-3 opacity-70" />
          </button>
        ) : (
          <button className={cn('flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-3 text-sm', className)}>
            <span className="truncate" style={{ fontFamily: fontStack(value) }}>
              {value || placeholder || t('font.default', 'Default')}
            </span>
            <ChevronDown className="size-4 opacity-60" />
          </button>
        )}
      </PopoverTrigger>
      {/* data-ov: clicks in here keep the text on the video selected */}
      <PopoverContent data-ov="" className="w-[300px] p-0" onPointerDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b px-3 py-2">
          <Search className="size-3.5 text-muted-foreground" />
          <input autoFocus className="h-7 flex-1 bg-transparent text-sm outline-none" placeholder={t('font.search', 'Search fonts')} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="max-h-[340px] overflow-y-auto p-1">
          {placeholder !== undefined && !q && (
            <Item label={placeholder} family={undefined} on={!value} onPick={() => (onChange(''), setOpen(false))} />
          )}
          {groups.map((g) => (
            <div key={g.id} className="pb-1">
              <div className="px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{g.label}</div>
              {g.list.map((f) => (
                <Item
                  key={f.family}
                  label={f.family}
                  family={f.family}
                  khmer={f.khmer}
                  on={value === f.family}
                  onPick={() => (onChange(f.family), setOpen(false))}
                  onRemove={
                    f.source === 'mine'
                      ? () => {
                          if (confirm(t('font.removeQ', 'Remove the font "{{f}}" from the app? Text that uses it falls back to the default font.', { f: f.family }))) removeFontFamily(f.family).catch(notify)
                        }
                      : undefined
                  }
                />
              ))}
              {g.id === 'mine' && (
                <button className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-primary hover:bg-accent" onClick={add}>
                  <Plus className="size-3.5" /> {t('font.add', 'Add a font file (.ttf / .otf)…')}
                </button>
              )}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function Item({ label, family, khmer, on, onPick, onRemove }: { label: string; family?: string; khmer?: boolean; on: boolean; onPick: () => void; onRemove?: () => void }) {
  return (
    <div className={cn('group flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent', on && 'bg-primary/10')}>
      <button className="flex min-w-0 flex-1 flex-col items-start text-left" onClick={onPick}>
        <span className="w-full truncate text-[15px] leading-snug" style={{ fontFamily: fontStack(family) }}>
          {khmer ? 'អក្សរខ្មែរ Abc' : 'Abc Text 123'}
        </span>
        <span className="text-[10px] text-muted-foreground">{label}</span>
      </button>
      {on && <Check className="size-3.5 text-primary" />}
      {onRemove && (
        <button className="hidden rounded p-1 text-muted-foreground hover:text-destructive group-hover:block" onClick={onRemove}>
          <Trash2 className="size-3.5" />
        </button>
      )}
    </div>
  )
}
