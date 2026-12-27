import {
  Clock,
  Code2,
  Compass,
  Dices,
  FileText,
  Film,
  Flag,
  Hand,
  Hash,
  Layers,
  LayoutGrid,
  Leaf,
  Lightbulb,
  PawPrint,
  Shapes,
  ShieldCheck,
  Smile,
  Sparkles,
  Trophy,
  Utensils,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { IconClose, IconSearch } from './icons'
import { cn, IconButton, Segmented } from './ui'
import { useWindowed } from './useWindowed'

/*
 * Icon picker: Unicode emoji (Chinese names & keywords) + Lucide vector icons.
 * - Row-virtualized via `useWindowed` for instant 60fps scrolling.
 * - Vector glyphs stream on demand via `/icons/lucide/{name}.svg` CSS masks.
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
const ROW_H = 40
const DEFAULT_COLS = 7

const EMOJI_GROUP_ICONS: Record<string, ReactNode> = {
  'smileys-emotion': <Smile width={14} height={14} />,
  'people-body': <Hand width={14} height={14} />,
  'animals-nature': <PawPrint width={14} height={14} />,
  'food-drink': <Utensils width={14} height={14} />,
  'travel-places': <Compass width={14} height={14} />,
  activities: <Trophy width={14} height={14} />,
  objects: <Lightbulb width={14} height={14} />,
  symbols: <Hash width={14} height={14} />,
  flags: <Flag width={14} height={14} />,
}

interface CuratedIconCategory {
  id: string
  label: string
  icon: ReactNode
  match?: RegExp
}

const ICON_CATEGORIES: CuratedIconCategory[] = [
  { id: '', label: '全部图标', icon: <LayoutGrid width={14} height={14} /> },
  {
    id: 'docs',
    label: '文档与知识',
    icon: <FileText width={14} height={14} />,
    match: /file|book|notebook|folder|clipboard|newspaper|scroll|bookmark|pen|highlighter|list|quote|heading|text|table|sheet|library|archive/,
  },
  {
    id: 'code',
    label: '开发与数据',
    icon: <Code2 width={14} height={14} />,
    match: /code|terminal|database|cpu|server|git|bug|braces|binary|cloud|hard-drive|webhook|bot|workflow|network|chart|bar-chart|pie-chart/,
  },
  {
    id: 'ui',
    label: '界面与工作区',
    icon: <Layers width={14} height={14} />,
    match: /layout|panel|columns|grid|layers|square|box|frame|kanban|sliders|settings|wrench|filter|tag|hash|sparkles|wand/,
  },
  {
    id: 'media',
    label: '媒体与设计',
    icon: <Film width={14} height={14} />,
    match: /image|camera|video|film|music|mic|volume|play|palette|brush|shapes|eye|headphones|radio/,
  },
  {
    id: 'collab',
    label: '协作与安全',
    icon: <ShieldCheck width={14} height={14} />,
    match: /user|shield|lock|key|fingerprint|globe|share|send|mail|message|bell|heart|star|trophy|award|flag/,
  },
  {
    id: 'time',
    label: '时间与导航',
    icon: <Clock width={14} height={14} />,
    match: /clock|calendar|timer|hourglass|alarm|history|compass|map|navigation|plane|car|rocket|home|building/,
  },
  {
    id: 'nature',
    label: '自然与灵感',
    icon: <Leaf width={14} height={14} />,
    match: /sun|moon|flame|droplet|leaf|flower|tree|mountain|paw|coffee|utensils|apple|gift|lightbulb|zap/,
  },
]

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

/*
 * Fast cached canvas glyph-support filter: hides newer Unicode 14+/15+/16+/17+ emojis that the
 * host OS font lacks (which would otherwise render as a missing `.notdef` tofu box `▯` or
 * unligated multi-glyph ZWJ fallback).
 */
const UNSUPPORTED_CACHE_KEY = 'qingjian.unsupportedEmoji.v1'
const SKIN_TONE_RE = /[\u{1F3FB}-\u{1F3FF}]/u
const NEW_ZWJ_PART_RE =
  /[\u2194\u2195\u27A1\u2B1B\u{1F4A5}\u{1F525}\u{1F7E9}\u{1F7EB}\u{1F9D2}\u{1FA70}-\u{1FAFF}]/u
const TOFU_PROBES = ['\uFFFD', '\uFFFE', '\uFFFF', '\u{1FAFF}', '\u{1FBFF}', '\u{1FFFE}', '\u{10FFFF}']

let unsupportedSetCache: Set<string> | null = null
let filteredEmojiGroupsPromise: Promise<EmojiGroup[]> | null = null

function needsEmojiGlyphProbe(s: string): boolean {
  if (s.includes('\u200D')) return NEW_ZWJ_PART_RE.test(s)
  const cp = s.codePointAt(0) ?? 0
  return (
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x1f6d8 && cp <= 0x1f6df) ||
    cp === 0x1f7f0 ||
    cp === 0x1f979 ||
    cp === 0x1f9cc
  )
}

function detectUnsupportedEmojis(groups: EmojiGroup[]): Set<string> {
  if (unsupportedSetCache) return unsupportedSetCache
  if (typeof document === 'undefined') return new Set()

  const total = groups.reduce((acc, g) => acc + g.items.length, 0)
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''

  try {
    const raw = localStorage.getItem(UNSUPPORTED_CACHE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { ua?: string; total?: number; list?: unknown }
      if (parsed.ua === ua && parsed.total === total && Array.isArray(parsed.list)) {
        unsupportedSetCache = new Set(parsed.list.filter((x): x is string => typeof x === 'string'))
        return unsupportedSetCache
      }
    }
  } catch {
    /* storage unavailable */
  }

  const bad = new Set<string>()
  const canvas = document.createElement('canvas')
  canvas.width = 24
  canvas.height = 20
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) {
    unsupportedSetCache = bad
    return bad
  }

  const font = '16px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"'
  ctx.font = font
  ctx.textBaseline = 'top'
  ctx.fillStyle = '#000'
  const baseW = ctx.measureText('\u{1F600}').width

  // 1D quantized RGBA scan over the 24x20 glyph buffer to fingerprint `.notdef` tofu boxes (`▯`)
  const glyphSig = (text: string): string => {
    ctx.clearRect(0, 0, 24, 20)
    ctx.font = font
    ctx.fillStyle = '#000'
    ctx.fillText(text, 1, 2)
    const data = ctx.getImageData(0, 0, 24, 20).data
    let opaque = 0
    let h1 = 2166136261 >>> 0
    let h2 = 5381 >>> 0
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3]
      if (a > 16) {
        opaque++
        const v = ((data[i] >> 4) << 12) | ((data[i + 1] >> 4) << 8) | ((data[i + 2] >> 4) << 4) | (a >> 4)
        h1 = Math.imul(h1 ^ (v + i), 16777619) >>> 0
        h2 = (Math.imul(h2, 33) + v + i) >>> 0
      }
    }
    return opaque === 0 ? '' : `${opaque}:${h1}:${h2}`
  }

  let tofuSigs: Set<string> | null = null
  const getTofuSigs = () => {
    if (!tofuSigs) tofuSigs = new Set(TOFU_PROBES.map(glyphSig).filter(Boolean))
    return tofuSigs
  }

  const checked = new Map<string, boolean>()
  for (const g of groups) {
    for (const [emoji] of g.items) {
      if (!needsEmojiGlyphProbe(emoji)) continue
      let ok = checked.get(emoji)
      if (ok === undefined) {
        const w = ctx.measureText(emoji).width
        if ((emoji.includes('\u200D') || SKIN_TONE_RE.test(emoji)) && baseW > 0 && w > baseW * 1.25) {
          ok = false
        } else if (baseW > 0 && Math.abs(w - baseW) <= 0.5) {
          ok = true
        } else {
          const sig = glyphSig(emoji)
          ok = Boolean(sig && !getTofuSigs().has(sig))
        }
        checked.set(emoji, ok)
      }
      if (!ok) bad.add(emoji)
    }
  }

  unsupportedSetCache = bad
  try {
    localStorage.setItem(UNSUPPORTED_CACHE_KEY, JSON.stringify({ ua, total, list: [...bad] }))
  } catch {
    /* storage unavailable */
  }
  return bad
}

function loadSupportedEmojiGroups(): Promise<EmojiGroup[]> {
  if (!filteredEmojiGroupsPromise) {
    filteredEmojiGroupsPromise = load<EmojiGroup[]>('/icons/emoji.json')
      .then((groups) => {
        const bad = detectUnsupportedEmojis(groups)
        if (bad.size === 0) return groups
        return groups
          .map((g) => ({ ...g, items: g.items.filter(([e]) => !bad.has(e)) }))
          .filter((g) => g.items.length > 0)
      })
      .catch((err) => {
        filteredEmojiGroupsPromise = null
        throw err
      })
  }
  return filteredEmojiGroupsPromise
}

const RECENT_KEY = 'qingjian.recentIcons'
function isValidRecent(x: unknown): x is string {
  if (typeof x !== 'string' || !x) return false
  if (!x.includes(':')) return !unsupportedSetCache?.has(x)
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
      className="block size-[19px] bg-current [mask:var(--icon)_center/contain_no-repeat]"
      style={{ '--icon': `url("/icons/${prefix}/${name}.svg")` } as CSSProperties}
    />
  )
}

const pickBtnBase = cn(
  'grid size-9 min-w-0 cursor-pointer place-items-center rounded-lg border border-transparent bg-transparent p-0 text-ink-2',
  'transition-[transform,background-color,color,border-color,box-shadow] duration-150 ease-spring',
  'hover:z-10 hover:scale-110 hover:bg-hover hover:text-ink active:scale-95',
  'disabled:pointer-events-none disabled:opacity-45',
)

export default function IconPicker({
  value,
  disabled,
  onSelect,
}: {
  value: string
  disabled?: boolean
  onSelect: (value: string) => void
}) {
  const [tab, setTab] = useState<'emoji' | 'icon'>(() => (value.startsWith(`${ALLOWED_ICON_PREFIX}:`) ? 'icon' : 'emoji'))
  const [query, setQuery] = useState('')
  const [emoji, setEmoji] = useState<EmojiGroup[] | null>(null)
  const [sets, setSets] = useState<SetInfo[] | null>(null)
  const prefix = ALLOWED_ICON_PREFIX
  const [legacyIndex, setLegacyIndex] = useState<{ names: string[]; categories: Record<string, string[]> } | null>(null)
  const [category, setCategory] = useState('')
  const [activeEmojiGroup, setActiveEmojiGroup] = useState('recent')
  const [error, setError] = useState('')
  const [recent, setRecent] = useState(readRecent)
  const [cols, setCols] = useState(DEFAULT_COLS)
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (tab === 'emoji' && !emoji) {
      loadSupportedEmojiGroups().then(
        (groups) => {
          setEmoji(groups)
          setRecent(readRecent())
        },
        (e) => setError(e.message),
      )
    }
    if (tab === 'icon' && !sets) load<SetInfo[]>('/icons/index.json').then(setSets, (e) => setError(e.message))
  }, [tab, emoji, sets])

  const info = sets?.find((s) => s.prefix === prefix)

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
      const innerW = el.clientWidth - 20 // px-2.5 = 20px
      if (innerW > 0) {
        const next = Math.max(6, Math.floor((innerW + 4) / 40))
        setCols((prev) => (prev === next ? prev : next))
      }
    }
    updateCols()
    const ro = new ResizeObserver(updateCols)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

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

  const iconNames = useMemo(() => {
    if (!allIconNames) return []
    let names = allIconNames
    if (category) {
      if (iconCategoriesMap && iconCategoriesMap[category]) {
        names = iconCategoriesMap[category]
      } else {
        const curated = ICON_CATEGORIES.find((c) => c.id === category)
        if (curated?.match) {
          const re = curated.match
          names = names.filter((n) => re.test(n))
        }
      }
    }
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

  const activeCatLabel = useMemo(
    () => ICON_CATEGORIES.find((c) => c.id === category)?.label ?? (category || '全部图标'),
    [category],
  )

  const { rows, groupRowIndex, groupOrder } = useMemo(() => {
    const out: VirtualRow[] = []
    const groupIdx = new Map<string, number>()
    const order: { key: string; row: number }[] = []

    const pushRecentSection = () => {
      if (q || recent.length === 0) return false
      groupIdx.set('recent', out.length)
      order.push({ key: 'recent', row: out.length })
      out.push({ kind: 'heading', key: 'h:recent', title: '最近使用' })
      for (let i = 0; i < recent.length; i += cols) {
        out.push({ kind: 'recent', key: `recent:${i}`, items: recent.slice(i, i + cols) })
      }
      return true
    }

    if (tab === 'emoji') {
      if (!emoji) return { rows: out, groupRowIndex: groupIdx, groupOrder: order }
      if (emojiHits) {
        for (let i = 0; i < emojiHits.length; i += cols) {
          out.push({ kind: 'emoji', key: `ehit:${i}`, items: emojiHits.slice(i, i + cols) })
        }
        return { rows: out, groupRowIndex: groupIdx, groupOrder: order }
      }
      pushRecentSection()
      for (const g of emoji) {
        groupIdx.set(g.key, out.length)
        order.push({ key: g.key, row: out.length })
        out.push({ kind: 'heading', key: `h:${g.key}`, title: g.name })
        for (let i = 0; i < g.items.length; i += cols) {
          out.push({ kind: 'emoji', key: `e:${g.key}:${i}`, items: g.items.slice(i, i + cols) })
        }
      }
      return { rows: out, groupRowIndex: groupIdx, groupOrder: order }
    }

    if (!allIconNames) return { rows: out, groupRowIndex: groupIdx, groupOrder: order }
    const hadRecent = !category && pushRecentSection()
    if (iconNames.length > 0) {
      if (!q && (hadRecent || category)) {
        out.push({ kind: 'heading', key: 'h:icons', title: activeCatLabel })
      }
      for (let i = 0; i < iconNames.length; i += cols) {
        out.push({ kind: 'icon', key: `icon:${i}`, names: iconNames.slice(i, i + cols) })
      }
    }
    return { rows: out, groupRowIndex: groupIdx, groupOrder: order }
  }, [tab, emoji, emojiHits, allIconNames, iconNames, recent, q, cols, category, activeCatLabel])

  useEffect(() => {
    if (tab === 'emoji' && groupOrder.length > 0 && !groupOrder.some((g) => g.key === activeEmojiGroup)) {
      setActiveEmojiGroup(groupOrder[0].key)
    }
  }, [tab, groupOrder, activeEmojiGroup])

  const handleScroll = () => {
    if (tab !== 'emoji' || q || !scroller.current || groupOrder.length === 0) return
    const currentRow = Math.floor((scroller.current.scrollTop + 24) / ROW_H)
    let active = groupOrder[0].key
    for (const g of groupOrder) {
      if (g.row <= currentRow) active = g.key
      else break
    }
    if (active !== activeEmojiGroup) setActiveEmojiGroup(active)
  }

  const win = useWindowed<HTMLDivElement>(rows.length, ROW_H, 4)

  const emojiButton = (e: string, label?: string) => {
    const selected = value === e
    const cleanLabel = label?.split(' ')[0]
    return (
      <button
        key={e}
        type="button"
        className={cn(
          pickBtnBase,
          'text-[20px] leading-none',
          selected && 'border-accent/40 bg-accent-soft text-ink shadow-2xs',
        )}
        title={cleanLabel}
        aria-label={cleanLabel ?? e}
        aria-pressed={selected}
        disabled={disabled}
        onClick={() => pick(e)}
      >
        {e}
      </button>
    )
  }

  const rowGridStyle: CSSProperties = { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }

  const jump = (key: string) => {
    const idx = groupRowIndex.get(key)
    if (idx !== undefined) {
      setActiveEmojiGroup(key)
      scroller.current?.scrollTo({ top: idx * ROW_H, behavior: 'smooth' })
    }
  }

  const isLoading = tab === 'emoji' ? !emoji : !allIconNames
  const isEmptyResult = !isLoading && (tab === 'emoji' ? Boolean(emojiHits && emojiHits.length === 0) : iconNames.length === 0)

  return (
    <div className="overflow-hidden rounded-xl border border-line-subtle bg-surface/80 shadow-2xs">
      {/* Top Mode + Search + Random Controls */}
      <div className="flex items-center gap-1.5 border-b border-line-subtle p-2">
        <Segmented
          size="sm"
          label="图标类型"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'emoji', icon: <Smile width={13.5} height={13.5} />, title: '表情 Emoji' },
            { value: 'icon', icon: <Shapes width={13.5} height={13.5} />, title: '矢量图标' },
          ]}
        />
        <label className="flex h-7.5 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-line-subtle bg-inset/65 px-2.5 text-ink-3 transition-[border-color,background-color,box-shadow] duration-(--dur-fast) focus-within:border-accent focus-within:bg-surface focus-within:shadow-[0_0_0_3px_var(--accent-softer)]">
          <IconSearch width={13.5} height={13.5} className="shrink-0 text-ink-4" />
          <input
            value={query}
            placeholder={tab === 'emoji' ? '搜索表情…' : '搜索图标…'}
            aria-label={tab === 'emoji' ? '搜索表情' : '搜索图标'}
            className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-4"
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setQuery('')}
              className="grid size-4 shrink-0 place-items-center rounded-full text-ink-4 transition-colors hover:bg-active hover:text-ink"
            >
              <IconClose width={11} height={11} />
            </button>
          )}
        </label>
        <IconButton size="sm" label="随机挑选" disabled={disabled} onClick={random}>
          <Dices width={14.5} height={14.5} />
        </IconButton>
      </div>

      {/* Fluid Icon-Only Category Pill Bar (Emoji Groups) */}
      {tab === 'emoji' && emoji && !q && (
        <div
          className="no-scrollbar flex items-center justify-between gap-0.5 overflow-x-auto border-b border-line-subtle bg-inset/35 px-1.5 py-1"
          role="tablist"
          aria-label="表情分类"
        >
          {recent.length > 0 && (
            <IconButton
              size="sm"
              label="最近使用"
              active={activeEmojiGroup === 'recent'}
              onClick={() => jump('recent')}
              className="size-7 rounded-md md:size-6.5"
            >
              <Clock width={13.5} height={13.5} />
            </IconButton>
          )}
          {emoji.map((g) => (
            <IconButton
              key={g.key}
              size="sm"
              label={g.name}
              active={activeEmojiGroup === g.key}
              onClick={() => jump(g.key)}
              className="size-7 rounded-md md:size-6.5"
            >
              {EMOJI_GROUP_ICONS[g.key] ?? <Sparkles width={13.5} height={13.5} />}
            </IconButton>
          ))}
        </div>
      )}

      {/* Fluid Icon-Only Category Pill Bar (Vector Icon Categories) */}
      {tab === 'icon' && (
        <div
          className="no-scrollbar flex items-center justify-between gap-0.5 overflow-x-auto border-b border-line-subtle bg-inset/35 px-1.5 py-1"
          role="tablist"
          aria-label="图标分类"
        >
          {ICON_CATEGORIES.map((cat) => (
            <IconButton
              key={cat.id || 'all'}
              size="sm"
              label={cat.label}
              active={category === cat.id}
              onClick={() => setCategory((prev) => (prev === cat.id && cat.id !== '' ? '' : cat.id))}
              className="size-7 rounded-md md:size-6.5"
            >
              {cat.icon}
            </IconButton>
          ))}
        </div>
      )}

      {/* Virtualized Spring-Hover Grid */}
      <div
        className="relative h-[236px] overflow-x-hidden overflow-y-auto overscroll-contain px-2.5 py-1.5"
        ref={scroller}
        onScroll={handleScroll}
      >
        {error ? (
          <div className="py-10 text-center text-[12.5px] text-danger">{error}</div>
        ) : isLoading ? (
          <div className="py-10 text-center text-[12.5px] text-ink-3">加载中…</div>
        ) : isEmptyResult ? (
          <div className="py-10 text-center text-[12.5px] text-ink-3">
            {tab === 'emoji' ? '未找到匹配表情' : '未找到匹配图标'}
          </div>
        ) : (
          <div ref={win.listRef}>
            <div style={{ height: win.before }} />
            {rows.slice(win.start, win.end).map((row) => {
              if (row.kind === 'heading') {
                return (
                  <h4
                    key={row.key}
                    data-row
                    className="m-0 flex h-[40px] items-end px-1 pb-1.5 text-[11px] font-semibold tracking-wide text-ink-4"
                  >
                    {row.title}
                  </h4>
                )
              }
              if (row.kind === 'recent') {
                return (
                  <div key={row.key} data-row className="grid h-[40px] place-items-center gap-1" style={rowGridStyle}>
                    {row.items.map((v) => {
                      const [p, n] = v.split(':')
                      if (n === undefined) return emojiButton(v)
                      const selected = value === v
                      return (
                        <button
                          key={v}
                          type="button"
                          className={cn(
                            pickBtnBase,
                            selected && 'border-accent/40 bg-accent-soft text-accent shadow-2xs',
                          )}
                          title={n}
                          aria-label={n}
                          aria-pressed={selected}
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
                  <div key={row.key} data-row className="grid h-[40px] place-items-center gap-1" style={rowGridStyle}>
                    {row.items.map(([e, k]) => emojiButton(e, k))}
                  </div>
                )
              }
              return (
                <div key={row.key} data-row className="grid h-[40px] place-items-center gap-1" style={rowGridStyle}>
                  {row.names.map((n) => {
                    const v = `${prefix}:${n}`
                    const selected = value === v
                    return (
                      <button
                        key={n}
                        type="button"
                        className={cn(
                          pickBtnBase,
                          selected && 'border-accent/40 bg-accent-soft text-accent shadow-2xs',
                        )}
                        title={n}
                        aria-label={n}
                        aria-pressed={selected}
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
    </div>
  )
}
