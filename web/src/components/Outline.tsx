// Whisper-Quiet Floating Glass Document Outline (`Outline.tsx`, `z-30`):
// - Desktop (`@3xl+`): non-overlapping right-edge floating glass tick rail (`w-9 shrink-0`)
//   that smoothly expands into a frosted-glass TOC capsule on hover, or docks cleanly in-flow
//   on `@6xl` when pinned — NEVER overlapping prose text or left-gutter editor handles!
// - Narrow screens / split panes (or explicit header toggle): sleek frosted-glass sheet (`z-[190]`).

import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { emitAppEvent } from '../events'
import { IconClose, IconList, IconPin } from './icons'
import { cn, IconButton } from './ui'
import { useWindowed } from './useWindowed'

export interface Heading {
  level: number
  text: string
  index: number
  line: number
}

const OUTLINE_PINNED_KEY = 'qj.outlinePinned'
function loadOutlinePinned(): boolean {
  try {
    return localStorage.getItem(OUTLINE_PINNED_KEY) === '1'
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

function OutlineList({
  headings,
  minLevel,
  activeIdx,
  inSheet,
  onJump,
}: {
  headings: Heading[]
  minLevel: number
  activeIdx: number
  inSheet: boolean
  onJump: (h: Heading, closeSheet: boolean) => void
}) {
  const virtualize = headings.length > 80
  const win = useWindowed<HTMLDivElement>(virtualize ? headings.length : 0, inSheet ? 32 : 28, 10)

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
          'relative flex w-full items-center truncate rounded-lg pr-2.5 text-left text-[12px] leading-relaxed transition-colors duration-(--dur-fast)',
          inSheet ? 'py-1.5' : 'py-1',
          active
            ? 'bg-accent-softer font-medium text-accent'
            : cn('text-ink-3 hover:bg-hover hover:text-ink', h.level === minLevel && 'font-medium text-ink-2'),
        )}
        style={{ paddingLeft: 10 + depth * 11 }}
        onClick={() => onJump(h, inSheet)}
      >
        <span className="truncate">{h.text}</span>
      </button>
    )
  }

  if (!virtualize) {
    return <div className="flex flex-col gap-0.5">{headings.map(renderRow)}</div>
  }

  return (
    <div ref={win.listRef}>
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
  const [pinned, setPinned] = useState(loadOutlinePinned)
  const [railHover, setRailHover] = useState(false)
  const offsetsRef = useRef<number[]>([])
  const headingElsRef = useRef<HTMLElement[]>([])

  const togglePinned = (next?: boolean) => {
    setPinned((prev) => {
      const val = next !== undefined ? next : !prev
      try {
        if (val) localStorage.setItem(OUTLINE_PINNED_KEY, '1')
        else localStorage.removeItem(OUTLINE_PINNED_KEY)
      } catch {
        /* ignore */
      }
      return val
    })
  }

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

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

  const jumpTo = (h: Heading, closeSheet = false) => {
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
    if (closeSheet) onClose()
  }

  const renderList = (inSheet: boolean) => (
    <OutlineList headings={headings} minLevel={minLevel} activeIdx={activeIdx} inSheet={inSheet} onJump={jumpTo} />
  )

  const dockedWide = pinned

  return (
    <>
      {/* Wide-pane (`@6xl` >= 1152px) non-overlapping docked glass rail capsule when pinned */}
      {dockedWide && (
        <aside
          aria-label="文档大纲"
          className="qj-no-print sticky top-(--header-h) z-30 hidden h-[calc(100dvh-var(--header-h))] w-56 shrink-0 flex-col justify-center pr-3.5 @6xl:flex"
        >
          <nav
            aria-label="章节目录"
            className="flex max-h-[min(74vh,560px)] flex-col overflow-hidden rounded-2xl border border-(--glass-border,var(--border-subtle)) bg-(--glass-bg,color-mix(in_oklab,var(--bg-surface)_78%,transparent)) p-2 shadow-2xs backdrop-blur-xl"
          >
            <div className="mb-1 flex shrink-0 items-center justify-between px-2 py-0.5 text-[11px] font-medium text-ink-3">
              <span className="inline-flex items-center gap-1.5">
                <IconList width={12.5} height={12.5} className="text-ink-4" />
                <span className="tabular rounded-full bg-active px-1.5 py-px text-[10.5px]">{headings.length}</span>
              </span>
              <IconButton
                label="取消固定（收起为悬浮刻度）"
                size="sm"
                active
                onClick={() => togglePinned(false)}
              >
                <IconPin width={12} height={12} />
              </IconButton>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">{renderList(false)}</div>
          </nav>
        </aside>
      )}

      {/* Whisper-Quiet Floating Glass Tick Rail (`z-30`): zero prose overlap, hover-expandable frosted capsule */}
      <aside
        aria-label="章节导航刻度"
        onMouseEnter={() => setRailHover(true)}
        onMouseLeave={() => setRailHover(false)}
        className={cn(
          'qj-no-print sticky top-(--header-h) z-30 hidden h-[calc(100dvh-var(--header-h))] w-9 shrink-0 flex-col items-end justify-center pr-2 select-none',
          dockedWide ? '@3xl:flex @6xl:hidden' : '@3xl:flex',
        )}
      >
        <div className="flex max-h-[62vh] flex-col items-end gap-1.5 rounded-full border border-transparent px-1.5 py-2.5 transition-colors duration-(--dur-fast) hover:border-line-subtle hover:bg-surface/65">
          {headings.slice(0, 28).map((h) => {
            const active = h.index === activeIdx
            const depth = Math.min(3, Math.max(0, h.level - minLevel))
            const tickW = Math.max(6, 15 - depth * 3)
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
                  style={{ width: active ? tickW + 4 : tickW }}
                  className={cn(
                    'block h-[2px] rounded-full transition-all duration-(--dur-fast)',
                    active ? 'bg-accent' : 'bg-line-strong/80 group-hover/tick:bg-ink-2',
                  )}
                />
              </button>
            )
          })}
        </div>

        {railHover && (
          <nav
            aria-label="悬浮章节目录"
            className={cn(
              'absolute top-1/2 right-2.5 z-30 flex max-h-[min(68vh,480px)] w-60 -translate-y-1/2 animate-pop flex-col overflow-hidden rounded-2xl p-2',
              'border border-(--glass-border,var(--border-default))',
              'bg-[color-mix(in_oklab,var(--bg-overlay)_94%,transparent)]',
              'backdrop-blur-2xl backdrop-saturate-180',
              'shadow-[inset_0_1px_0_var(--glass-highlight,rgba(255,255,255,0.14)),var(--shadow-pop)]',
            )}
          >
            <div className="mb-1 flex shrink-0 items-center justify-between px-2 py-0.5 text-[11px] font-medium text-ink-3">
              <span className="inline-flex items-center gap-1.5">
                <IconList width={12.5} height={12.5} className="text-ink-4" />
                <span className="tabular rounded-full bg-active px-1.5 py-px text-[10.5px]">{headings.length}</span>
              </span>
              <IconButton
                label="固定在右侧"
                size="sm"
                className="@max-6xl:hidden"
                onClick={() => {
                  setRailHover(false)
                  togglePinned(true)
                }}
              >
                <IconPin width={12} height={12} />
              </IconButton>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">{renderList(false)}</div>
          </nav>
        )}
      </aside>

      {/* Clean Frosted-Glass Sheet (when toggled via top-bar Outline icon button on any viewport) */}
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            data-modal
            aria-label="文档大纲面板"
            className="qj-no-print fixed inset-0 z-[190] animate-fade bg-black/35 backdrop-blur-[2px]"
            onClick={(e) => e.target === e.currentTarget && onClose()}
          >
            <nav
              aria-label="章节目录"
              className={cn(
                'absolute top-[calc(8px+var(--safe-t))] right-2.5 bottom-[calc(10px+var(--safe-b))] flex w-[min(292px,calc(100vw-20px))] animate-slide-right flex-col rounded-2xl p-2.5',
                'border border-(--glass-border,var(--border-default))',
                'bg-[color-mix(in_oklab,var(--bg-overlay)_94%,transparent)]',
                'shadow-[inset_0_1px_0_var(--glass-highlight,rgba(255,255,255,0.16)),var(--shadow-modal)] backdrop-blur-2xl backdrop-saturate-180',
              )}
            >
              <div className="mb-1.5 flex shrink-0 items-center justify-between px-2 py-0.5 text-[12px] font-medium text-ink-2">
                <span className="inline-flex items-center gap-1.5">
                  <IconList width={14} height={14} className="text-ink-3" />
                  <span className="tabular rounded-full bg-active px-2 py-0.5 text-[11px] text-ink-3">
                    {headings.length}
                  </span>
                </span>
                <IconButton label="关闭大纲 (Esc)" size="sm" onClick={onClose}>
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
