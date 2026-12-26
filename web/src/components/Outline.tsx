import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { emitAppEvent } from '../events'
import { IconClose, IconPin, IconSidebarClose } from './icons'
import { cn, IconButton } from './ui'
import { useWindowed } from './useWindowed'

export interface Heading {
  level: number
  text: string
  index: number
  line: number
}

const OUTLINE_COLLAPSED_KEY = 'qj.outlineCollapsed'
function loadOutlineCollapsed(): boolean {
  try {
    return localStorage.getItem(OUTLINE_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export function parseHeadings(md: string): Heading[] {
  const out: Heading[] = []
  let fence = false
  let index = 0
  const lines = md.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    if (fence) continue
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (m) {
      out.push({
        level: m[1].length,
        text: m[2].replace(/[*_`~]|\\(?=.)/g, ''),
        index: index++,
        line: i + 1,
      })
    }
  }
  return out
}

/**
 * Long documents render off-screen blocks lazily (content-visibility), so their heights
 * are estimates until they are laid out and a smooth scroll would stop short. There the
 * jump is instant and repeated until the heading stays put.
 */
function scrollToHeading(el: HTMLElement) {
  if (!el.closest('.ink-editor.large')) {
    el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    return
  }
  const doc = document.scrollingElement!
  let frames = 0
  let settled = 0
  const step = () => {
    const top = el.getBoundingClientRect().top
    const atEnd = doc.scrollTop + doc.clientHeight >= doc.scrollHeight - 2
    if (top < 0 || (top > window.innerHeight / 3 && !atEnd)) {
      el.scrollIntoView({ block: 'start' })
      settled = 0
    } else settled++
    if (settled < 4 && frames++ < 60) requestAnimationFrame(step)
  }
  el.scrollIntoView({ block: 'start' })
  requestAnimationFrame(step)
}

/**
 * Container-aware Right-hand Document Outline:
 * - Wide pane (`@6xl` >= 1152px): sticky docked TOC (`w-56`) by default, collapsible into a zero-squeeze
 *   Notion/Feishu-style right-edge mini-tick rail (`w-7`) with hover-peek floating card.
 * - Medium pane (`@3xl`..`@6xl`, 768..1151px, e.g. split-pane): auto-collapses into the non-intrusive
 *   mini-tick hover rail so prose keeps 100% breathing room.
 * - Any pane via header `IconList` button (`open`): full-viewport slide-over drawer via portal.
 * - Supports both ProseMirror WYSIWYG/Readonly scroll-spy and CodeMirror 6 Source Mode line jump (`onJumpToLine`).
 */
function OutlineList({
  headings,
  minLevel,
  activeIdx,
  inDrawer,
  onJump,
}: {
  headings: Heading[]
  minLevel: number
  activeIdx: number
  inDrawer: boolean
  onJump: (h: Heading, closeDrawer: boolean) => void
}) {
  const virtualize = headings.length > 80
  const win = useWindowed<HTMLDivElement>(virtualize ? headings.length : 0, inDrawer ? 33 : 29, 10)

  const renderRow = (h: Heading) => {
    const active = h.index === activeIdx
    const depth = Math.min(4, Math.max(0, h.level - minLevel))
    return (
      <button
        key={h.index}
        type="button"
        data-row={virtualize ? '' : undefined}
        title={h.text}
        aria-current={active ? 'location' : undefined}
        className={cn(
          'relative block w-full truncate pr-3 text-left text-[12.5px] leading-relaxed transition-colors duration-(--dur-fast)',
          inDrawer
            ? cn('rounded-md py-1.5', active ? 'bg-active font-medium text-ink' : 'text-ink-3 hover:bg-hover hover:text-ink')
            : cn(
                'py-1 before:absolute before:inset-y-1 before:-left-px before:w-[2px] before:rounded-full before:transition-colors',
                active
                  ? 'font-medium text-ink before:bg-ink'
                  : cn(
                      'text-ink-3 before:bg-transparent hover:text-ink hover:before:bg-line-strong',
                      h.level === minLevel && 'font-medium text-ink-2',
                    ),
              ),
        )}
        style={{ paddingLeft: 12 + depth * 11 }}
        onClick={() => onJump(h, inDrawer)}
      >
        {h.text}
      </button>
    )
  }

  if (!virtualize) {
    return <div className={cn(!inDrawer && 'border-l border-line-subtle')}>{headings.map(renderRow)}</div>
  }

  return (
    <div ref={win.listRef} className={cn(!inDrawer && 'border-l border-line-subtle')}>
      <div style={{ height: win.before }} />
      {headings.slice(win.start, win.end).map(renderRow)}
      <div style={{ height: win.after }} />
    </div>
  )
}

function findActiveHeadingIndex(offsets: ArrayLike<number>, scrollYPlusThreshold: number): number {
  const n = offsets.length
  if (n <= 1) return 0
  let lo = 0
  let hi = n - 1
  let best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (offsets[mid] <= scrollYPlusThreshold) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

export default function Outline({
  headings,
  open,
  onClose,
  containerRef,
  scrollRef,
  onJumpToLine,
}: {
  headings: Heading[]
  open: boolean
  onClose: () => void
  containerRef?: RefObject<HTMLElement | null>
  scrollRef?: RefObject<HTMLElement | null>
  onJumpToLine?: (line: number) => void
}) {
  const minLevel = useMemo(() => {
    let m = 6
    for (let i = 0; i < headings.length; i++) {
      if (headings[i].level < m) m = headings[i].level
    }
    return m
  }, [headings])
  const [activeIdx, setActiveIdx] = useState(0)
  const [collapsed, setCollapsed] = useState(loadOutlineCollapsed)
  const [railHover, setRailHover] = useState(false)
  const offsetsRef = useRef<number[]>([])
  const headingElsRef = useRef<HTMLElement[]>([])

  const toggleCollapsed = (next?: boolean) => {
    setCollapsed((prev) => {
      const val = next !== undefined ? next : !prev
      try {
        if (val) localStorage.setItem(OUTLINE_COLLAPSED_KEY, '1')
        else localStorage.removeItem(OUTLINE_COLLAPSED_KEY)
      } catch {
        /* ignore */
      }
      return val
    })
  }

  useEffect(() => {
    if (headings.length === 0) {
      offsetsRef.current = []
      headingElsRef.current = []
      return
    }
    let raf = 0
    let measureRaf = 0

    const getScrollTop = () => {
      const scroller = scrollRef?.current
      return scroller ? scroller.scrollTop : window.scrollY
    }

    const updateActiveFromOffsets = () => {
      raf = 0
      const offsets = offsetsRef.current
      if (!offsets.length) return
      const idx = findActiveHeadingIndex(offsets, getScrollTop() + 96)
      setActiveIdx((prev) => (prev === idx ? prev : idx))
    }

    const recomputeOffsets = () => {
      measureRaf = 0
      const scope = containerRef?.current
      const nodeList = scope
        ? scope.querySelectorAll<HTMLElement>('.ink-editor .ProseMirror > :is(h1,h2,h3,h4,h5,h6)')
        : document.querySelectorAll<HTMLElement>('.doc-main .ink-editor .ProseMirror > :is(h1,h2,h3,h4,h5,h6)')
      const len = nodeList.length
      if (!len) {
        offsetsRef.current = []
        headingElsRef.current = []
        return
      }
      const scroller = scrollRef?.current
      const scrollerTop = scroller ? scroller.getBoundingClientRect().top : 0
      const baseScroll = getScrollTop()
      const els = new Array<HTMLElement>(len)
      const offsets = new Array<number>(len)
      for (let i = 0; i < len; i++) {
        const el = nodeList[i]
        els[i] = el
        offsets[i] = el.getBoundingClientRect().top - scrollerTop + baseScroll
      }
      headingElsRef.current = els
      offsetsRef.current = offsets
      updateActiveFromOffsets()
    }

    const scheduleRecompute = () => {
      if (!measureRaf) measureRaf = requestAnimationFrame(recomputeOffsets)
    }

    const onScroll = () => {
      if (!offsetsRef.current.length) {
        scheduleRecompute()
        return
      }
      if (!raf) raf = requestAnimationFrame(updateActiveFromOffsets)
    }

    recomputeOffsets()
    // Second pass after progressive chunks / async diagrams settle
    const settleTimer = window.setTimeout(scheduleRecompute, 180)

    const scope = containerRef?.current
    const prose = scope
      ? scope.querySelector<HTMLElement>('.ink-editor .ProseMirror')
      : document.querySelector<HTMLElement>('.doc-main .ink-editor .ProseMirror')
    const ro = typeof ResizeObserver !== 'undefined' && prose ? new ResizeObserver(scheduleRecompute) : null
    if (ro && prose) ro.observe(prose)

    const scrollTarget: EventTarget = scrollRef?.current ?? window
    scrollTarget.addEventListener('scroll', onScroll, { passive: true })
    if (scrollTarget !== window) window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', scheduleRecompute)
    return () => {
      clearTimeout(settleTimer)
      ro?.disconnect()
      scrollTarget.removeEventListener('scroll', onScroll)
      if (scrollTarget !== window) window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', scheduleRecompute)
      if (raf) cancelAnimationFrame(raf)
      if (measureRaf) cancelAnimationFrame(measureRaf)
    }
  }, [headings, containerRef, scrollRef])

  if (headings.length === 0) return null

  const jumpTo = (h: Heading, closeDrawer = false) => {
    emitAppEvent('qj-editor-flush')
    let el: HTMLElement | undefined = headingElsRef.current[h.index]
    if (!el || !el.isConnected) {
      const scope = containerRef?.current
      const els = scope
        ? scope.querySelectorAll('.ink-editor .ProseMirror > :is(h1,h2,h3,h4,h5,h6)')
        : document.querySelectorAll('.doc-main .ink-editor .ProseMirror > :is(h1,h2,h3,h4,h5,h6)')
      el = els[h.index] as HTMLElement | undefined
    }
    setActiveIdx(h.index)
    if (el) {
      scrollToHeading(el)
    } else if (onJumpToLine) {
      onJumpToLine(h.line)
    }
    setRailHover(false)
    if (closeDrawer) onClose()
  }

  const renderList = (inDrawer: boolean) => (
    <OutlineList headings={headings} minLevel={minLevel} activeIdx={activeIdx} inDrawer={inDrawer} onJump={jumpTo} />
  )

  return (
    <>
      {/* Wide-pane (`@6xl` >= 1152px) docked TOC when NOT collapsed */}
      {!collapsed && (
        <aside
          aria-label="文档大纲"
          className="qj-no-print sticky top-(--header-h) hidden max-h-[calc(100dvh-var(--header-h))] w-56 shrink-0 overflow-y-auto pt-12 pr-4 pb-10 @6xl:block"
        >
          <nav aria-label="章节目录">
            <div className="mb-2.5 flex items-center justify-between px-3 text-[11.5px] font-semibold tracking-wider text-ink-4 uppercase">
              <span>大纲</span>
              <span className="flex items-center gap-1">
                <span className="tabular font-normal">{headings.length}</span>
                <IconButton
                  label="收起大纲侧栏（改为悬浮刻度）"
                  size="sm"
                  onClick={() => toggleCollapsed(true)}
                >
                  <IconSidebarClose width={13} height={13} style={{ transform: 'scaleX(-1)' }} />
                </IconButton>
              </span>
            </div>
            {renderList(false)}
          </nav>
        </aside>
      )}

      {/* Compact Floating Tick Rail: shown on `@3xl`..`@6xl` panes automatically, OR on `@6xl` when `collapsed` */}
      <aside
        aria-label="悬浮章节导航刻度"
        onMouseEnter={() => setRailHover(true)}
        onMouseLeave={() => setRailHover(false)}
        className={cn(
          'qj-no-print sticky top-(--header-h) z-25 hidden h-[calc(100dvh-var(--header-h))] w-8 shrink-0 flex-col items-end justify-center pr-2 select-none',
          collapsed ? '@3xl:flex' : '@3xl:flex @6xl:hidden',
        )}
      >
        {/* Subtle horizontal tick indicators */}
        <div className="flex max-h-[65vh] flex-col items-end gap-2 overflow-hidden py-3">
          {headings.slice(0, 28).map((h) => {
            const active = h.index === activeIdx
            const depth = Math.min(3, Math.max(0, h.level - minLevel))
            const tickW = Math.max(7, 16 - depth * 3)
            return (
              <button
                key={h.index}
                type="button"
                aria-label={h.text}
                title={h.text}
                onClick={() => jumpTo(h, false)}
                className="group/tick flex h-2.5 items-center justify-end px-0.5"
              >
                <span
                  style={{ width: active ? tickW + 3 : tickW }}
                  className={cn(
                    'block h-[2px] rounded-full transition-all duration-(--dur-fast)',
                    active ? 'bg-ink' : 'bg-line-strong/80 group-hover/tick:bg-ink-2',
                  )}
                />
              </button>
            )
          })}
        </div>

        {/* Hover-peek floating TOC popover */}
        {railHover && (
          <nav
            aria-label="悬浮章节目录"
            className="absolute top-1/2 right-2 z-35 flex max-h-[min(68vh,500px)] w-60 -translate-y-1/2 animate-pop flex-col overflow-hidden rounded-xl border border-line bg-[color-mix(in_oklab,var(--bg-overlay)_94%,transparent)] p-2.5 shadow-pop backdrop-blur-md"
          >
            <div className="mb-1.5 flex shrink-0 items-center justify-between px-2.5 text-[11.5px] font-semibold tracking-wider text-ink-3 uppercase">
              <span>大纲 · {headings.length}</span>
              {collapsed && (
                <IconButton
                  label="固定大纲在右侧栏"
                  size="sm"
                  className="@max-6xl:hidden"
                  onClick={() => {
                    setRailHover(false)
                    toggleCollapsed(false)
                  }}
                >
                  <IconPin width={12} height={12} />
                </IconButton>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">{renderList(false)}</div>
          </nav>
        )}
      </aside>

      {/* Explicit Slide-Over Drawer (when user clicks top-bar Outline button on any narrow/split/collapsed view) */}
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            data-modal
            aria-label="文档大纲抽屉"
            className="qj-no-print fixed inset-0 z-[190] animate-fade bg-scrim"
            onClick={(e) => e.target === e.currentTarget && onClose()}
          >
            <nav
              aria-label="章节目录"
              className="absolute inset-y-0 right-0 flex w-[min(300px,82vw)] animate-slide-right flex-col bg-overlay px-3 pt-[calc(16px+var(--safe-t))] pb-[calc(20px+var(--safe-b))] shadow-modal"
            >
              <div className="mb-2.5 flex shrink-0 items-center justify-between px-2.5 text-[12px] font-semibold text-ink-2">
                <span>文档大纲 ({headings.length})</span>
                <IconButton label="关闭大纲" size="sm" onClick={onClose}>
                  <IconClose width={14} height={14} />
                </IconButton>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">{renderList(true)}</div>
            </nav>
          </div>,
          document.body,
        )}
    </>
  )
}
