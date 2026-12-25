import { useEffect, useMemo, useState, type RefObject } from 'react'
import { emitAppEvent } from '../events'
import { IconClose, IconPin } from './icons'
import { cn, IconButton } from './ui'

export interface Heading {
  level: number
  text: string
  index: number
}

const PIN_OUTLINE_KEY = 'qj.outlinePinned'
function loadOutlinePinned(): boolean {
  try {
    return localStorage.getItem(PIN_OUTLINE_KEY) === '1'
  } catch {
    return false
  }
}

export function parseHeadings(md: string): Heading[] {
  const out: Heading[] = []
  let fence = false
  let index = 0
  for (const line of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    if (fence) continue
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (m) out.push({ level: m[1].length, text: m[2].replace(/[*_`~]|\\(?=.)/g, ''), index: index++ })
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
 * Right-hand outline (desktop >= 1280px sticky; medium screens 768..1279px pinnable side dock or drawer;
 * mobile < 768px slide-over drawer) with scroll-spy active section tracking.
 */
export default function Outline({
  headings,
  open,
  onClose,
  containerRef,
  scrollRef,
}: {
  headings: Heading[]
  open: boolean
  onClose: () => void
  containerRef?: RefObject<HTMLElement | null>
  scrollRef?: RefObject<HTMLElement | null>
}) {
  const minLevel = useMemo(() => Math.min(6, ...headings.map((h) => h.level)), [headings])
  const [activeIdx, setActiveIdx] = useState(0)
  const [pinned, setPinned] = useState(loadOutlinePinned)

  const togglePinned = () => {
    setPinned((prev) => {
      const next = !prev
      try {
        if (next) localStorage.setItem(PIN_OUTLINE_KEY, '1')
        else localStorage.removeItem(PIN_OUTLINE_KEY)
      } catch {
        /* ignore */
      }
      return next
    })
  }

  useEffect(() => {
    if (headings.length === 0) return
    let raf = 0
    const queryHeadings = () => {
      const scope = containerRef?.current
      return scope
        ? scope.querySelectorAll<HTMLElement>('.ink-editor .ProseMirror > :is(h1,h2,h3,h4,h5,h6)')
        : document.querySelectorAll<HTMLElement>('.doc-main .ink-editor .ProseMirror > :is(h1,h2,h3,h4,h5,h6)')
    }
    const updateActive = () => {
      raf = 0
      const els = queryHeadings()
      if (!els.length) return
      const scrollerTop = scrollRef?.current ? scrollRef.current.getBoundingClientRect().top : 0
      const threshold = scrollerTop + 96
      let current = 0
      for (let i = 0; i < els.length; i++) {
        if (els[i].getBoundingClientRect().top <= threshold) current = i
        else break
      }
      setActiveIdx(current)
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(updateActive)
    }
    updateActive()
    const scrollTarget: EventTarget = scrollRef?.current ?? window
    scrollTarget.addEventListener('scroll', onScroll, { passive: true })
    if (scrollTarget !== window) window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      scrollTarget.removeEventListener('scroll', onScroll)
      if (scrollTarget !== window) window.removeEventListener('scroll', onScroll)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [headings, containerRef, scrollRef])

  if (headings.length === 0) return null

  const jumpTo = (h: Heading) => {
    emitAppEvent('qj-editor-flush')
    const scope = containerRef?.current
    const els = scope
      ? scope.querySelectorAll('.ink-editor .ProseMirror > :is(h1,h2,h3,h4,h5,h6)')
      : document.querySelectorAll('.doc-main .ink-editor .ProseMirror > :is(h1,h2,h3,h4,h5,h6)')
    const el = els[h.index] as HTMLElement | undefined
    setActiveIdx(h.index)
    if (el) scrollToHeading(el)
    if (!pinned || window.innerWidth < 768) onClose()
  }

  // When `pinned` is enabled on medium screens (md..xl) and `open` is true, dock inline beside the editor!
  const dockedMd = open && pinned

  return (
    <aside
      aria-label="文档大纲"
      className={cn(
        dockedMd
          ? 'max-md:fixed max-md:inset-0 max-md:z-40 max-md:bg-scrim md:sticky md:top-(--header-h) md:max-h-[calc(100dvh-var(--header-h)-var(--statusbar-h))] md:w-54 md:shrink-0 md:overflow-y-auto md:pt-10 md:pr-4 md:pb-8'
          : 'max-xl:fixed max-xl:inset-0 max-xl:z-40 max-xl:bg-scrim',
        open ? (dockedMd ? 'max-md:block max-md:animate-fade' : 'max-xl:block max-xl:animate-fade') : 'max-xl:hidden',
        'xl:sticky xl:top-(--header-h) xl:block xl:max-h-[calc(100dvh-var(--header-h)-var(--statusbar-h))] xl:w-60 xl:shrink-0 xl:overflow-y-auto xl:pt-14 xl:pr-5 xl:pb-8',
      )}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <nav
        aria-label="章节目录"
        className={cn(
          dockedMd
            ? 'max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:w-[min(300px,82vw)] max-md:animate-slide-right max-md:overflow-y-auto max-md:bg-overlay max-md:px-3 max-md:pt-[calc(20px+var(--safe-t))] max-md:pb-[calc(20px+var(--safe-b))] max-md:shadow-modal'
            : 'max-xl:absolute max-xl:inset-y-0 max-xl:right-0 max-xl:w-[min(300px,82vw)] max-xl:animate-slide-right max-xl:overflow-y-auto max-xl:bg-overlay max-xl:px-3 max-xl:pt-[calc(20px+var(--safe-t))] max-xl:pb-[calc(20px+var(--safe-b))] max-xl:shadow-modal',
        )}
      >
        <div className="mb-2.5 flex items-center justify-between px-3 text-[11.5px] font-semibold tracking-wider text-ink-4 uppercase">
          <span>大纲</span>
          <span className="flex items-center gap-1">
            <span className="tabular font-normal">{headings.length}</span>
            <IconButton
              label={pinned ? '取消固定大纲侧栏' : '固定大纲在右侧边栏'}
              size="sm"
              active={pinned}
              className="max-md:hidden xl:hidden"
              onClick={togglePinned}
            >
              <IconPin width={12} height={12} />
            </IconButton>
            {dockedMd && (
              <IconButton label="关闭大纲" size="sm" className="max-md:hidden xl:hidden" onClick={onClose}>
                <IconClose width={12} height={12} />
              </IconButton>
            )}
          </span>
        </div>
        <div className={cn(dockedMd ? 'md:border-l md:border-line-subtle' : 'xl:border-l xl:border-line-subtle')}>
          {headings.map((h) => {
            const active = h.index === activeIdx
            return (
              <button
                key={h.index}
                type="button"
                title={h.text}
                aria-current={active ? 'location' : undefined}
                className={cn(
                  'relative block w-full truncate py-1 pr-3 text-left text-[12.5px] leading-relaxed transition-colors duration-(--dur-fast)',
                  dockedMd ? 'max-md:rounded-md max-md:py-2 max-md:hover:bg-hover' : 'max-xl:rounded-md max-xl:py-2 max-xl:hover:bg-hover',
                  dockedMd
                    ? 'md:before:absolute md:before:inset-y-1 md:before:-left-px md:before:w-[2px] md:before:rounded-full md:before:transition-colors'
                    : 'xl:before:absolute xl:before:inset-y-1 xl:before:-left-px xl:before:w-[2px] xl:before:rounded-full xl:before:transition-colors',
                  active
                    ? cn(
                        'font-medium text-ink',
                        dockedMd ? 'max-md:bg-active md:before:bg-ink' : 'max-xl:bg-active xl:before:bg-ink',
                      )
                    : cn(
                        'text-ink-3 hover:text-ink',
                        dockedMd ? 'md:before:bg-transparent md:hover:before:bg-line-strong' : 'xl:before:bg-transparent xl:hover:before:bg-line-strong',
                        h.level === minLevel && 'font-medium text-ink-2',
                      ),
                )}
                style={{ paddingLeft: 12 + (h.level - minLevel) * 12 }}
                onClick={() => jumpTo(h)}
              >
                {h.text}
              </button>
            )
          })}
        </div>
      </nav>
    </aside>
  )
}
