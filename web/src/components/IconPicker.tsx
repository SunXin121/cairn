import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { IconSearch } from './icons'
import { Button, cn, Segmented } from './ui'
import { useWindowed } from './useWindowed'

/*
 * Icon picker: Unicode emoji (Chinese names and keywords for search, by category) plus
 * Lucide vector icons.
 * - Emoji & icon grids are row-virtualized via `useWindowed` (~56 buttons mounted instead of 1,923).
 * - Icon names & categories come from lightweight `/icons/index.json` (~6 KB gz) and visible
 *   glyphs stream on demand via `/icons/lucide/{name}.svg` CSS masks — 0 B client download/parse
 *   of the 590 KB `lucide.json` SVG dictionary!
 */

interface SetInfo {
  prefix: string
  name: string
  license: string
  url: string
  total: number
  names?: string[]
  categories?: Record<string, string[]>
}
interface LegacySetData {
  prefix: string
  icons: Record<string, unknown>
  categories?: Record<string, string[]>
}
interface EmojiGroup {
  key: string
  name: string
  items: [emoji: string, keywords: string][]
}

type VirtualRow =
  | { kind: 'heading'; key: string; title: string }
  | { kind: 'recent'; key: string; items: string[] }
  | { kind: 'emoji'; key: string; items: [emoji: string, keywords: string][] }
  | { kind: 'icon'; key: string; names: string[] }

const ALLOWED_ICON_PREFIX = 'lucide'
const ROW_H = 38
const DEFAULT_COLS = 8

const cache = new Map<string, Promise<unknown>>()
function load<T>(path: string): Promise<T> {
  let p = cache.get(path)
  if (!p) {
    p = fetch(path).then((r) => {
      if (!r.ok) throw new Error('图标数据加载失败')
      return r.json()
    })
    p.catch(() => cache.delete(path))
    cache.set(path, p)
  }
  return p as Promise<T>
}

const RECENT_KEY = 'qingjian.recentIcons'
function isValidRecent(x: unknown): x is string {
  if (typeof x !== 'string' || !x) return false
  if (!x.includes(':')) return true
  return x.startsWith(`${ALLOWED_ICON_PREFIX}:`)
}
function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]')
    return Array.isArray(v) ? v.filter(isValidRecent).slice(0, 24) : []
  } catch {
    return []
  }
}
function pushRecent(value: string) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([value, ...readRecent().filter((v) => v !== value)].slice(0, 24)))
  } catch {
    /* storage unavailable */
  }
}

function MaskIcon({ prefix, name }: { prefix: string; name: string }) {
  return (
    <span
      aria-hidden
      className="block size-5 bg-current [mask:var(--icon)_center/contain_no-repeat]"
      style={{ '--icon': `url("/icons/${prefix}/${name}.svg")` } as CSSProperties}
    />
  )
}

const pickBtnBase =
  'grid h-9 min-w-0 cursor-pointer place-items-center rounded-lg border border-transparent bg-transparent p-0 text-ink-2 transition-colors hover:bg-active hover:text-ink disabled:cursor-wait disabled:opacity-50'

export default function IconPicker({ value, disabled, onSelect }: { value: string; disabled?: boolean; onSelect: (value: string) => void }) {
  const [tab, setTab] = useState<'emoji' | 'icon'>(() => (value.startsWith(`${ALLOWED_ICON_PREFIX}:`) ? 'icon' : 'emoji'))
  const [query, setQuery] = useState('')
  const [emoji, setEmoji] = useState<EmojiGroup[] | null>(null)
  const [sets, setSets] = useState<SetInfo[] | null>(null)
  const prefix = ALLOWED_ICON_PREFIX
  const [legacyIndex, setLegacyIndex] = useState<{ names: string[]; categories: Record<string, string[]> } | null>(null)
  const [category, setCategory] = useState('')
  const [error, setError] = useState('')
  const [recent, setRecent] = useState(readRecent)
  const [cols, setCols] = useState(DEFAULT_COLS)
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (tab === 'emoji' && !emoji) load<EmojiGroup[]>('/icons/emoji.json').then(setEmoji, (e) => setError(e.message))
    if (tab === 'icon' && !sets) load<SetInfo[]>('/icons/index.json').then(setSets, (e) => setError(e.message))
  }, [tab, emoji, sets])

  const info = sets?.find((s) => s.prefix === prefix)

  // Only fall back to `/icons/lucide.json` if an older `index.json` lacks embedded `names`
  useEffect(() => {
    if (tab !== 'icon' || !info || info.names || legacyIndex) return
    let live = true
    load<LegacySetData>(`/icons/${prefix}.json`).then(
      (d) => {
        if (!live) return
        setLegacyIndex({
          names: Object.keys(d.icons),
          categories: d.categories ?? {},
        })
      },
      (e) => live && setError(e.message),
    )
    return () => {
      live = false
    }
  }, [tab, info, prefix, legacyIndex])

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const updateCols = () => {
      const innerW = el.clientWidth - 16 // px-2 = 16px
      if (innerW > 0) {
        const next = Math.max(6, Math.floor((innerW + 2) / 38))
        setCols((prev) => (prev === next ? prev : next))
      }
    }
    updateCols()
    const ro = new ResizeObserver(updateCols)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // a new filter starts at the top
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 })
  }, [tab, query, category])

  const q = query.trim().toLowerCase()
  const emojiHits = useMemo(() => {
    if (!emoji || !q) return null
    const words = q.split(/\s+/)
    return emoji.flatMap((g) => g.items).filter(([e, k]) => e === q || words.every((w) => k.toLowerCase().includes(w)))
  }, [emoji, q])

  const allIconNames = info?.names ?? legacyIndex?.names ?? null
  const iconCategoriesMap = info?.categories ?? legacyIndex?.categories ?? null
  const categories = useMemo(() => (iconCategoriesMap ? Object.keys(iconCategoriesMap) : []), [iconCategoriesMap])

  const iconNames = useMemo(() => {
    if (!allIconNames) return []
    let names = category && iconCategoriesMap ? iconCategoriesMap[category] ?? [] : allIconNames
    if (q) {
      const words = q.split(/[\s-]+/).filter(Boolean)
      names = names.filter((n) => words.every((w) => n.includes(w)))
    }
    return names
  }, [allIconNames, iconCategoriesMap, category, q])

  const pick = (v: string) => {
    pushRecent(v)
    setRecent(readRecent())
    onSelect(v)
  }

  const random = () => {
    if (tab === 'emoji' && emoji) {
      const all = emojiHits ?? emoji.flatMap((g) => g.items)
      if (all.length) pick(all[Math.floor(Math.random() * all.length)][0])
    } else if (tab === 'icon' && iconNames.length) {
      pick(`${prefix}:${iconNames[Math.floor(Math.random() * iconNames.length)]}`)
    }
  }

  const { rows, groupRowIndex } = useMemo(() => {
    const out: VirtualRow[] = []
    const groupIdx = new Map<string, number>()

    const pushRecentSection = () => {
      if (q || recent.length === 0) return false
      out.push({ kind: 'heading', key: 'h:recent', title: '最近使用' })
      for (let i = 0; i < recent.length; i += cols) {
        out.push({ kind: 'recent', key: `recent:${i}`, items: recent.slice(i, i + cols) })
      }
      return true
    }

    if (tab === 'emoji') {
      if (!emoji) return { rows: out, groupRowIndex: groupIdx }
      if (emojiHits) {
        for (let i = 0; i < emojiHits.length; i += cols) {
          out.push({ kind: 'emoji', key: `ehit:${i}`, items: emojiHits.slice(i, i + cols) })
        }
        return { rows: out, groupRowIndex: groupIdx }
      }
      pushRecentSection()
      for (const g of emoji) {
        groupIdx.set(g.key, out.length)
        out.push({ kind: 'heading', key: `h:${g.key}`, title: g.name })
        for (let i = 0; i < g.items.length; i += cols) {
          out.push({ kind: 'emoji', key: `e:${g.key}:${i}`, items: g.items.slice(i, i + cols) })
        }
      }
      return { rows: out, groupRowIndex: groupIdx }
    }

    if (!allIconNames) return { rows: out, groupRowIndex: groupIdx }
    const hadRecent = pushRecentSection()
    if (iconNames.length > 0) {
      if (!q && hadRecent) {
        out.push({ kind: 'heading', key: 'h:icons', title: category || info?.name || '图标' })
      }
      for (let i = 0; i < iconNames.length; i += cols) {
        out.push({ kind: 'icon', key: `icon:${i}`, names: iconNames.slice(i, i + cols) })
      }
    }
    return { rows: out, groupRowIndex: groupIdx }
  }, [tab, emoji, emojiHits, allIconNames, iconNames, recent, q, cols, category, info?.name])

  const win = useWindowed<HTMLDivElement>(rows.length, ROW_H, 4)

  const emojiButton = (e: string, label?: string) => (
    <button
      key={e}
      type="button"
      className={cn(pickBtnBase, 'text-[21px] leading-none', value === e && 'border-accent bg-accent-soft text-ink')}
      title={label?.split(' ')[0]}
      aria-label={label?.split(' ')[0] ?? e}
      aria-pressed={value === e}
      disabled={disabled}
      onClick={() => pick(e)}
    >
      {e}
    </button>
  )

  const rowGridStyle: CSSProperties = { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }

  const jump = (key: string) => {
    const idx = groupRowIndex.get(key)
    if (idx !== undefined) scroller.current?.scrollTo({ top: idx * ROW_H })
  }

  const isLoading = tab === 'emoji' ? !emoji : !allIconNames
  const isEmptyResult = !isLoading && (tab === 'emoji' ? Boolean(emojiHits && emojiHits.length === 0) : iconNames.length === 0)

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-editor">
      <div className="flex items-center gap-1.5 border-b border-line p-2">
        <Segmented
          size="sm"
          label="图标类型"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'emoji', label: '表情' },
            { value: 'icon', label: '图标' },
          ]}
        />
        <label className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 text-ink-3 transition-[border-color,box-shadow] focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-softer)]">
          <IconSearch width={14} height={14} className="shrink-0" />
          <input
            value={query}
            placeholder={tab === 'emoji' ? '搜索表情，如：书、星星' : '搜索 Lucide 图标，如 book'}
            className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-4"
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={random} title="随机选一个">
          随机
        </Button>
      </div>

      {tab === 'icon' && categories.length > 0 && (
        <div className="flex items-center justify-end border-b border-line px-2 py-1.5">
          <select
            value={category}
            aria-label="分类"
            className="h-6.5 max-w-[45%] rounded-md border border-line bg-editor px-1.5 text-[12px] text-ink-2"
            onChange={(e) => setCategory(e.target.value)}
          >
            <option value="">全部分类</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
      )}

      {tab === 'emoji' && emoji && !q && (
        <div className="flex items-center justify-between border-b border-line px-1.5 py-0.5" role="group" aria-label="表情分类">
          {emoji.map((g) => (
            <button
              key={g.key}
              type="button"
              className="grid h-7.5 min-w-0 flex-1 cursor-pointer place-items-center rounded-md text-[17px] leading-none hover:bg-active"
              title={g.name}
              aria-label={g.name}
              onClick={() => jump(g.key)}
            >
              {g.items[0]?.[0]}
            </button>
          ))}
        </div>
      )}

      <div className="relative h-[236px] overflow-y-auto overscroll-contain px-2 pt-1 pb-2" ref={scroller}>
        {error ? (
          <div className="py-10 text-center text-[13px] text-danger">{error}</div>
        ) : isLoading ? (
          <div className="py-10 text-center text-[13px] text-ink-3">加载中…</div>
        ) : isEmptyResult ? (
          <div className="py-10 text-center text-[13px] text-ink-3">{tab === 'emoji' ? '没有匹配的表情' : '没有匹配的图标'}</div>
        ) : (
          <div ref={win.listRef}>
            <div style={{ height: win.before }} />
            {rows.slice(win.start, win.end).map((row) => {
              if (row.kind === 'heading') {
                return (
                  <h4 key={row.key} data-row className="m-0 flex h-[38px] items-end px-0.5 pb-1 text-[12px] font-medium text-ink-3">
                    {row.title}
                  </h4>
                )
              }
              if (row.kind === 'recent') {
                return (
                  <div key={row.key} data-row className="grid h-[38px] items-center gap-0.5" style={rowGridStyle}>
                    {row.items.map((v) => {
                      const [p, n] = v.split(':')
                      if (n === undefined) return emojiButton(v)
                      return (
                        <button
                          key={v}
                          type="button"
                          className={cn(pickBtnBase, value === v && 'border-accent bg-accent-soft text-ink')}
                          title={n}
                          aria-label={n}
                          aria-pressed={value === v}
                          disabled={disabled}
                          onClick={() => pick(v)}
                        >
                          <MaskIcon prefix={p} name={n} />
                        </button>
                      )
                    })}
                  </div>
                )
              }
              if (row.kind === 'emoji') {
                return (
                  <div key={row.key} data-row className="grid h-[38px] items-center gap-0.5" style={rowGridStyle}>
                    {row.items.map(([e, k]) => emojiButton(e, k))}
                  </div>
                )
              }
              return (
                <div key={row.key} data-row className="grid h-[38px] items-center gap-0.5" style={rowGridStyle}>
                  {row.names.map((n) => {
                    const v = `${prefix}:${n}`
                    return (
                      <button
                        key={n}
                        type="button"
                        className={cn(pickBtnBase, value === v && 'border-accent bg-accent-soft text-ink')}
                        title={n}
                        aria-label={n}
                        aria-pressed={value === v}
                        disabled={disabled}
                        onClick={() => pick(v)}
                      >
                        <MaskIcon prefix={prefix} name={n} />
                      </button>
                    )
                  })}
                </div>
              )
            })}
            <div style={{ height: win.after }} />
          </div>
        )}
      </div>
      {tab === 'icon' && info && (
        <div className="border-t border-line px-2.5 py-1.5 text-[11px] text-ink-3">
          {iconNames.length} 个图标 ·{' '}
          <a href={info.url} target="_blank" rel="noreferrer" className="hover:underline">
            {info.name}
          </a>{' '}
          · {info.license}
        </div>
      )}
    </div>
  )
}
