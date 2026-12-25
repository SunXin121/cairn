import { useEffect, useMemo, useRef, useState } from 'react'
import { IconSearch } from './icons'
import { Button, cn, Segmented } from './ui'

/*
 * Icon picker: Unicode emoji (Chinese names and keywords for search, by category) plus
 * Lucide vector icons. Generated at build time into /icons/ (web/scripts/build-icons.mjs)
 * and loaded on first use. Values: an emoji itself, or "lucide:name" for a library icon.
 */

interface SetInfo {
  prefix: string
  name: string
  license: string
  url: string
  total: number
}
type IconData = string | [body: string, width: number, height: number, left: number, top: number]
interface SetData {
  prefix: string
  width: number
  height: number
  icons: Record<string, IconData>
  categories: Record<string, string[]>
}
interface EmojiGroup {
  key: string
  name: string
  items: [emoji: string, keywords: string][]
}

const ALLOWED_ICON_PREFIX = 'lucide'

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

const PAGE = 240

function IconSvg({ set, name, size = 20 }: { set: SetData; name: string; size?: number }) {
  const v = set.icons[name]
  if (!v) return null
  const [body, w, h, l, t] = typeof v === 'string' ? [v, set.width, set.height, 0, 0] : v
  return <svg viewBox={`${l} ${t} ${w} ${h}`} width={size} height={size} aria-hidden dangerouslySetInnerHTML={{ __html: body }} />
}

const pickBtnBase =
  'grid h-9 min-w-0 cursor-pointer place-items-center rounded-lg border border-transparent bg-transparent p-0 text-ink-2 transition-colors hover:bg-active hover:text-ink disabled:cursor-wait disabled:opacity-50'

export default function IconPicker({ value, disabled, onSelect }: { value: string; disabled?: boolean; onSelect: (value: string) => void }) {
  const [tab, setTab] = useState<'emoji' | 'icon'>(() => (value.startsWith(`${ALLOWED_ICON_PREFIX}:`) ? 'icon' : 'emoji'))
  const [query, setQuery] = useState('')
  const [emoji, setEmoji] = useState<EmojiGroup[] | null>(null)
  const [sets, setSets] = useState<SetInfo[] | null>(null)
  const prefix = ALLOWED_ICON_PREFIX
  const [setData, setSetData] = useState<SetData | null>(null)
  const [category, setCategory] = useState('')
  const [limit, setLimit] = useState(PAGE)
  const [error, setError] = useState('')
  const [recent, setRecent] = useState(readRecent)
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (tab === 'emoji' && !emoji) load<EmojiGroup[]>('/icons/emoji.json').then(setEmoji, (e) => setError(e.message))
    if (tab === 'icon' && !sets) load<SetInfo[]>('/icons/index.json').then(setSets, (e) => setError(e.message))
  }, [tab, emoji, sets])

  useEffect(() => {
    if (tab !== 'icon' || !sets) return
    let live = true
    setSetData(null)
    load<SetData>(`/icons/${prefix}.json`).then(
      (d) => live && setSetData(d),
      (e) => live && setError(e.message),
    )
    return () => {
      live = false
    }
  }, [tab, sets, prefix])

  // a new filter starts at the top
  useEffect(() => {
    setLimit(PAGE)
    scroller.current?.scrollTo({ top: 0 })
  }, [tab, query, category])

  const q = query.trim().toLowerCase()
  const emojiHits = useMemo(() => {
    if (!emoji || !q) return null
    const words = q.split(/\s+/)
    return emoji.flatMap((g) => g.items).filter(([e, k]) => e === q || words.every((w) => k.toLowerCase().includes(w)))
  }, [emoji, q])

  const iconNames = useMemo(() => {
    if (!setData) return []
    let names = category ? setData.categories[category] ?? [] : Object.keys(setData.icons)
    if (q) {
      const words = q.split(/[\s-]+/).filter(Boolean)
      names = names.filter((n) => words.every((w) => n.includes(w)))
    }
    return names
  }, [setData, category, q])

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

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (el.scrollTop + el.clientHeight > el.scrollHeight - 120) setLimit((l) => l + PAGE)
  }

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

  const gridClass = 'grid grid-cols-[repeat(auto-fill,minmax(36px,1fr))] gap-0.5'
  const sectionHeadingClass = 'sticky -top-1 z-[1] m-0 bg-editor px-0.5 pt-1.5 pb-1 text-[12px] font-medium text-ink-3'

  const recentRow = !q && recent.length > 0 && (tab === 'emoji' || setData) && (
    <section>
      <h4 className={sectionHeadingClass}>最近使用</h4>
      <div className={gridClass}>
        {recent.map((v) => {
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
              {p === setData?.prefix ? (
                <IconSvg set={setData} name={n} />
              ) : (
                <span className="block size-5 bg-current [mask:var(--icon)_center/contain_no-repeat]" style={{ '--icon': `url("/icons/${p}/${n}.svg")` } as React.CSSProperties} />
              )}
            </button>
          )
        })}
      </div>
    </section>
  )

  const jump = (key: string) => {
    const el = scroller.current?.querySelector<HTMLElement>(`[data-group="${key}"]`)
    if (el) scroller.current?.scrollTo({ top: el.offsetTop })
  }

  const info = sets?.find((s) => s.prefix === prefix)
  const categories = setData ? Object.keys(setData.categories) : []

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

      <div className="relative h-[236px] overflow-y-auto overscroll-contain px-2 pt-1 pb-2" ref={scroller} onScroll={onScroll}>
        {error ? (
          <div className="py-10 text-center text-[13px] text-danger">{error}</div>
        ) : tab === 'emoji' ? (
          !emoji ? (
            <div className="py-10 text-center text-[13px] text-ink-3">加载中…</div>
          ) : emojiHits ? (
            emojiHits.length ? (
              <div className={gridClass}>{emojiHits.slice(0, limit).map(([e, k]) => emojiButton(e, k))}</div>
            ) : (
              <div className="py-10 text-center text-[13px] text-ink-3">没有匹配的表情</div>
            )
          ) : (
            <>
              {recentRow}
              {emoji.map((g) => (
                <section key={g.key} data-group={g.key}>
                  <h4 className={sectionHeadingClass}>{g.name}</h4>
                  <div className={gridClass}>{g.items.map(([e, k]) => emojiButton(e, k))}</div>
                </section>
              ))}
            </>
          )
        ) : !setData ? (
          <div className="py-10 text-center text-[13px] text-ink-3">加载中…</div>
        ) : (
          <>
            {recentRow}
            {iconNames.length ? (
              <section>
                {!q && recentRow && <h4 className={sectionHeadingClass}>{category || info?.name}</h4>}
                <div className={gridClass}>
                  {iconNames.slice(0, limit).map((n) => {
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
                        <IconSvg set={setData} name={n} />
                      </button>
                    )
                  })}
                </div>
              </section>
            ) : (
              <div className="py-10 text-center text-[13px] text-ink-3">没有匹配的图标</div>
            )}
          </>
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
