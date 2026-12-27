// Pure React 19 Selection Floating Bubble Toolbar + Inline Link Editor Popover.
// 100% icon-driven tactile frosted-glass floating instrument (`z-50`) with strict viewport &
// sticky-header clamping so selecting text near screen edges or headers NEVER clips or occludes.

import { toggleMark } from '@milkdown/prose/commands'
import type { MarkType, Node as PMNode } from '@milkdown/prose/model'
import { NodeSelection, TextSelection } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { copyText, openMenu, openPopover } from '../components/dialog'
import { IconCheck, IconCopy, IconExternal, IconLink, IconUnlink } from '../components/icons'
import { cn, IconButton } from '../components/ui'
import { convertBlock, type TurnTarget } from './blockConversions'
import { openDocLinkPicker } from './docLinks'
import { toggleInlineMath } from './math'

function isMarkActive(view: EditorView, markType: MarkType | undefined): boolean {
  if (!markType) return false
  const { from, $from, to, empty } = view.state.selection
  if (empty) return Boolean(markType.isInSet(view.state.storedMarks || $from.marks()))
  return view.state.doc.rangeHasMark(from, to, markType)
}

function getActiveLinkHref(view: EditorView): string {
  const linkType = view.state.schema.marks.link
  if (!linkType) return ''
  const { from, to } = view.state.selection
  let href = ''
  view.state.doc.nodesBetween(from, to, (node) => {
    const found = linkType.isInSet(node.marks)
    if (found?.attrs?.href) href = String(found.attrs.href)
  })
  return href
}

const SvgIcon = ({ children }: { children: ReactNode }) => (
  <svg
    viewBox="0 0 24 24"
    width="15"
    height="15"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
)

const BLOCK_ICONS: Record<string, ReactNode> = {
  paragraph: (
    <SvgIcon>
      <path d="M4 7h16M4 12h16M4 17h10" />
    </SvgIcon>
  ),
  h1: (
    <SvgIcon>
      <path d="M4 6v12M12 6v12M4 12h8M17 10l2-2v10" />
    </SvgIcon>
  ),
  h2: (
    <SvgIcon>
      <path d="M4 6v12M12 6v12M4 12h8M16 10a2.5 2.5 0 0 1 5 0c0 2-5 4-5 8h5" />
    </SvgIcon>
  ),
  h3: (
    <SvgIcon>
      <path d="M4 6v12M12 6v12M4 12h8M16 8h5l-2.5 4a2.5 2.5 0 1 1 0 5H16" />
    </SvgIcon>
  ),
  task: (
    <SvgIcon>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="m8.5 12 2.5 2.5 4.5-5" />
    </SvgIcon>
  ),
  bullet: (
    <SvgIcon>
      <path d="M9 6h11M9 12h11M9 18h11" />
      <circle cx="5" cy="6" r="1.2" />
      <circle cx="5" cy="12" r="1.2" />
      <circle cx="5" cy="18" r="1.2" />
    </SvgIcon>
  ),
  ordered: (
    <SvgIcon>
      <path d="M10 6h10M10 12h10M10 18h10M4 6h2v4M4 14h3l-3 4h3" />
    </SvgIcon>
  ),
  quote: (
    <SvgIcon>
      <path d="M6 8h4v4H7l-1 4M14 8h4v4h-3l-1 4" />
    </SvgIcon>
  ),
  code: (
    <SvgIcon>
      <path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14" />
    </SvgIcon>
  ),
  'callout-INFO': (
    <SvgIcon>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </SvgIcon>
  ),
  'callout-WARNING': (
    <SvgIcon>
      <path d="M12 4 21 20H3z" />
      <path d="M12 10v4M12 17h.01" />
    </SvgIcon>
  ),
  'callout-SUCCESS': (
    <SvgIcon>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12.5 2.5 2.5 4.5-5.5" />
    </SvgIcon>
  ),
  'callout-FOLD': (
    <SvgIcon>
      <path d="M4 7h16M4 12h10M4 17h10" />
      <path d="m17 13 2 2 2-2" />
    </SvgIcon>
  ),
}

function detectActiveBlockTarget(view: EditorView): TurnTarget {
  const { $from } = view.state.selection
  for (let d = $from.depth; d >= 1; d--) {
    const anc = $from.node(d)
    if (anc.type.name === 'blockquote') {
      const lead = anc.firstChild?.textContent ?? ''
      const m = /^\s*\[!([A-Za-z]+)\]/.exec(lead)
      if (m) {
        const kind = m[1].toUpperCase()
        if (kind === 'FOLD') return 'callout-FOLD'
        if (kind === 'WARNING' || kind === 'WARN' || kind === 'CAUTION') return 'callout-WARNING'
        if (kind === 'SUCCESS' || kind === 'TIP') return 'callout-SUCCESS'
        return 'callout-INFO'
      }
      return 'quote'
    }
    if (anc.type.name === 'list_item' && typeof anc.attrs?.checked === 'boolean') return 'task'
    if (anc.type.name === 'bullet_list') return 'bullet'
    if (anc.type.name === 'ordered_list') return 'ordered'
  }
  const parent = $from.parent
  if (parent.type.name === 'heading') {
    const lvl = Number(parent.attrs.level ?? 1)
    if (lvl === 1) return 'h1'
    if (lvl === 2) return 'h2'
    if (lvl === 3) return 'h3'
  }
  if (parent.type.name === 'code_block') return 'code'
  return 'paragraph'
}

const TURN_OPTIONS: { id: TurnTarget; label: string; divider?: boolean }[] = [
  { id: 'paragraph', label: '正文段落' },
  { id: 'h1', label: '一级标题', divider: true },
  { id: 'h2', label: '二级标题' },
  { id: 'h3', label: '三级标题' },
  { id: 'task', label: '待办清单', divider: true },
  { id: 'bullet', label: '无序列表' },
  { id: 'ordered', label: '有序列表' },
  { id: 'quote', label: '引用块', divider: true },
  { id: 'code', label: '代码块' },
  { id: 'callout-INFO', label: '信息提示', divider: true },
  { id: 'callout-WARNING', label: '警告提示' },
  { id: 'callout-SUCCESS', label: '成功提示' },
  { id: 'callout-FOLD', label: '可折叠块' },
]

function LinkEditorForm({
  initialHref,
  onSave,
  onRemove,
}: {
  initialHref: string
  onSave: (href: string) => void
  onRemove: () => void
}) {
  const [url, setUrl] = useState(initialHref)
  return (
    <form
      className="flex items-center gap-1 p-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        onSave(url.trim())
      }}
    >
      <IconLink width={14} height={14} className="ml-1.5 shrink-0 text-ink-4" />
      <input
        type="text"
        autoFocus
        aria-label="链接地址"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder="https://…"
        className="h-7.5 min-w-0 flex-1 border-0 bg-transparent px-1.5 text-[12.5px] text-ink outline-none placeholder:text-ink-4"
      />
      <IconButton type="submit" size="sm" variant="primary" label="应用链接">
        <IconCheck width={13.5} height={13.5} />
      </IconButton>
      {initialHref && (
        <>
          <IconButton
            size="sm"
            label="复制链接"
            onClick={() => {
              void copyText(initialHref, '链接已复制')
            }}
          >
            <IconCopy width={13.5} height={13.5} />
          </IconButton>
          <IconButton
            size="sm"
            label="新窗口打开"
            onClick={() => window.open(initialHref, '_blank', 'noopener,noreferrer')}
          >
            <IconExternal width={13.5} height={13.5} />
          </IconButton>
          <IconButton size="sm" variant="danger-ghost" label="移除链接" onClick={onRemove}>
            <IconUnlink width={13.5} height={13.5} />
          </IconButton>
        </>
      )}
    </form>
  )
}

function hasNonWhitespaceSelection(doc: PMNode, from: number, to: number): boolean {
  let found = false
  doc.nodesBetween(from, to, (node, pos) => {
    if (found) return false
    if (node.isText && node.text) {
      const start = Math.max(0, from - pos)
      const end = Math.min(node.text.length, to - pos)
      for (let i = start; i < end; i++) {
        if (node.text.charCodeAt(i) > 32) {
          found = true
          return false
        }
      }
    }
    return !found
  })
  return found
}

function measureSelectionBounds(view: EditorView): { left: number; right: number; top: number; bottom: number } {
  if (typeof window !== 'undefined') {
    const domSel = window.getSelection()
    if (domSel && domSel.rangeCount > 0) {
      const range = domSel.getRangeAt(0)
      if (view.dom.contains(range.commonAncestorContainer)) {
        const r = range.getBoundingClientRect()
        if (r.width > 0 || r.height > 0) {
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
        }
      }
    }
  }
  const { from, to } = view.state.selection
  const start = view.coordsAtPos(from)
  const end = view.coordsAtPos(to)
  return {
    left: Math.min(start.left, end.left),
    right: Math.max(start.right, end.right),
    top: Math.min(start.top, end.top),
    bottom: Math.max(start.bottom, end.bottom),
  }
}

export default function BubbleToolbar({
  view,
  selectionTick,
}: {
  view: EditorView | null
  selectionTick: number
}) {
  const barRef = useRef<HTMLDivElement>(null)
  const turnBtnRef = useRef<HTMLButtonElement>(null)
  const linkBtnRef = useRef<HTMLButtonElement>(null)
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)

  const shouldShow = (() => {
    if (!view || !view.editable || view.isDestroyed) return false
    const { selection } = view.state
    if (selection.empty || !(selection instanceof TextSelection)) return false
    if (selection instanceof NodeSelection) return false
    const { $from } = selection
    if ($from.parent.type.spec.code) return false
    return hasNonWhitespaceSelection(view.state.doc, selection.from, selection.to)
  })()

  const updatePosition = useCallback(() => {
    const el = barRef.current
    if (!shouldShow || !view || view.isDestroyed || !el) {
      setPos(null)
      return
    }
    const sel = measureSelectionBounds(view)
    const barW = el.offsetWidth || 284
    const barH = el.offsetHeight || 38

    // Respect sticky PageHeader / ShareHeader / RecordCard sheet header so toolbar NEVER gets covered or occludes chrome
    const dialogScope = view.dom.closest('[data-modal], .bt-sheet, [role="dialog"]')
    const paneScope = dialogScope ?? view.dom.closest('[data-split-primary], [data-split-secondary], .share-shell') ?? document
    const headerEl = paneScope.querySelector('header, .bt-sheet-head')
    const headerBottom = headerEl ? Math.max(0, headerEl.getBoundingClientRect().bottom) : 0
    const minY = Math.max(10, headerBottom + 8)
    const maxY = Math.max(minY, window.innerHeight - barH - 14)

    // Hide cleanly when selection itself is scrolled completely behind sticky header or below viewport
    if (sel.bottom <= headerBottom + 4 || sel.top >= window.innerHeight - 10) {
      setPos(null)
      return
    }

    // Horizontal clamping strictly within pane & viewport bounds
    const paneRect =
      paneScope instanceof HTMLElement ? paneScope.getBoundingClientRect() : { left: 0, right: window.innerWidth }
    const minX = Math.max(10, paneRect.left + 8)
    const maxX = Math.max(minX, Math.min(window.innerWidth, paneRect.right) - barW - 10)
    const rawX = (sel.left + sel.right) * 0.5 - barW * 0.5
    const x = Math.min(maxX, Math.max(minX, Math.round(rawX)))

    // Vertical placement: prefer above selection; flip below if near sticky header; strictly clamp inside [minY, maxY]
    const aboveY = sel.top - barH - 10
    const belowY = sel.bottom + 10
    let rawY: number
    if (aboveY >= minY) {
      rawY = aboveY
    } else if (belowY <= maxY) {
      rawY = belowY
    } else {
      rawY = minY + 4
    }
    const y = Math.min(maxY, Math.max(minY, Math.round(rawY)))

    setPos((prev) => (prev && prev.x === x && prev.y === y ? prev : { x, y }))
  }, [shouldShow, view])

  useLayoutEffect(() => {
    updatePosition()
  }, [updatePosition, selectionTick])

  useEffect(() => {
    if (!shouldShow || !view) return
    let raf = 0
    const onScrollOrResize = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        updatePosition()
      })
    }
    window.addEventListener('scroll', onScrollOrResize, { capture: true, passive: true })
    window.addEventListener('resize', onScrollOrResize, { passive: true })
    return () => {
      if (raf) cancelAnimationFrame(raf)
      window.removeEventListener('scroll', onScrollOrResize, true)
      window.removeEventListener('resize', onScrollOrResize)
    }
  }, [shouldShow, view, updatePosition])

  if (!shouldShow || !view || typeof document === 'undefined') return null

  const { marks } = view.state.schema
  const activeBlock = detectActiveBlockTarget(view)
  const boldActive = isMarkActive(view, marks.strong)
  const italicActive = isMarkActive(view, marks.emphasis)
  const strikeActive = isMarkActive(view, marks.strike_through)
  const underlineActive = isMarkActive(view, marks.html_underline)
  const highlightActive = isMarkActive(view, marks.html_mark)
  const codeActive = isMarkActive(view, marks.inlineCode)
  const linkActive = isMarkActive(view, marks.link)

  const runToggle = (mark: MarkType | undefined) => {
    if (!mark) return
    toggleMark(mark)(view.state, view.dispatch)
    view.focus()
  }

  const openBlockTypeDropdown = () => {
    const anchor = turnBtnRef.current ?? barRef.current!
    openMenu(
      anchor,
      TURN_OPTIONS.map((opt) => ({
        label: opt.label,
        icon: BLOCK_ICONS[opt.id],
        divider: opt.divider,
        checked: activeBlock === opt.id,
        onClick: () => convertBlock(view, opt.id),
      })),
      { align: 'left', width: 172 },
    )
  }

  const openLinkEditor = () => {
    const linkType = marks.link
    if (!linkType) return
    const { from, to } = view.state.selection
    const currentHref = getActiveLinkHref(view)
    const anchor = linkBtnRef.current ?? barRef.current!
    openPopover(
      anchor,
      (close) => (
        <LinkEditorForm
          initialHref={currentHref}
          onSave={(href) => {
            close()
            let tr = view.state.tr.removeMark(from, to, linkType)
            if (href) tr = tr.addMark(from, to, linkType.create({ href }))
            view.dispatch(tr)
            view.focus()
          }}
          onRemove={() => {
            close()
            view.dispatch(view.state.tr.removeMark(from, to, linkType))
            view.focus()
          }}
        />
      ),
      { width: 320, align: 'left', onClose: () => view.focus() },
    )
  }

  const itemCls = (active?: boolean) =>
    cn(
      'inline-flex size-7.5 shrink-0 items-center justify-center rounded-lg transition-[background-color,color,transform] duration-(--dur-fast) ease-out active:scale-[0.92]',
      active ? 'bg-accent-soft text-accent' : 'text-ink-2 hover:bg-hover hover:text-ink',
    )

  return createPortal(
    <div
      ref={barRef}
      role="toolbar"
      aria-label="选中文本格式工具栏"
      style={{
        left: pos ? pos.x : -9999,
        top: pos ? pos.y : -9999,
        visibility: pos ? 'visible' : 'hidden',
      }}
      onMouseDown={(e) => e.preventDefault()}
      className={cn(
        'fixed z-[210] flex items-center gap-0.5 rounded-2xl p-1',
        'border border-(--glass-border,var(--border-default))',
        'bg-(--glass-bg-strong,color-mix(in_oklab,var(--bg-overlay)_85%,transparent))',
        'backdrop-blur-xl backdrop-saturate-180',
        'shadow-[inset_0_1px_0_var(--glass-highlight,rgba(255,255,255,0.14)),var(--shadow-pop)]',
        pos && 'animate-pop',
      )}
    >
      <button
        ref={turnBtnRef}
        type="button"
        aria-label="转换块类型"
        title="转换块类型"
        className={cn(
          'inline-flex h-7.5 shrink-0 items-center gap-0.5 rounded-lg px-2 text-ink-2 transition-[background-color,color,transform] duration-(--dur-fast) hover:bg-hover hover:text-ink active:scale-[0.93]',
        )}
        onClick={openBlockTypeDropdown}
      >
        {BLOCK_ICONS[activeBlock] ?? BLOCK_ICONS.paragraph}
        <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true" className="opacity-65">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      <span className="mx-0.5 h-4 w-px bg-line-subtle" aria-hidden="true" />

      <button
        type="button"
        aria-label="粗体 (Ctrl+B)"
        title="粗体 (Ctrl+B)"
        aria-pressed={boldActive}
        className={itemCls(boldActive)}
        onClick={() => runToggle(marks.strong)}
      >
        <SvgIcon>
          <path d="M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8" />
        </SvgIcon>
      </button>

      <button
        type="button"
        aria-label="斜体 (Ctrl+I)"
        title="斜体 (Ctrl+I)"
        aria-pressed={italicActive}
        className={itemCls(italicActive)}
        onClick={() => runToggle(marks.emphasis)}
      >
        <SvgIcon>
          <line x1="19" x2="10" y1="4" y2="4" />
          <line x1="14" x2="5" y1="20" y2="20" />
          <line x1="15" x2="9" y1="4" y2="20" />
        </SvgIcon>
      </button>

      {marks.html_underline && (
        <button
          type="button"
          aria-label="下划线"
          title="下划线"
          aria-pressed={underlineActive}
          className={itemCls(underlineActive)}
          onClick={() => runToggle(marks.html_underline)}
        >
          <SvgIcon>
            <path d="M6 4v6a6 6 0 0 0 12 0V4" />
            <line x1="4" x2="20" y1="20" y2="20" />
          </SvgIcon>
        </button>
      )}

      <button
        type="button"
        aria-label="删除线"
        title="删除线"
        aria-pressed={strikeActive}
        className={itemCls(strikeActive)}
        onClick={() => runToggle(marks.strike_through)}
      >
        <SvgIcon>
          <path d="M16 4H9a3 3 0 0 0-2.83 4" />
          <path d="M14 12a4 4 0 0 1 0 8H6" />
          <line x1="4" x2="20" y1="12" y2="12" />
        </SvgIcon>
      </button>

      {marks.html_mark && (
        <button
          type="button"
          aria-label="高亮标记"
          title="高亮标记"
          aria-pressed={highlightActive}
          className={itemCls(highlightActive)}
          onClick={() => runToggle(marks.html_mark)}
        >
          <SvgIcon>
            <path d="m9 11-6 6v3h9l3-3" />
            <path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4" />
          </SvgIcon>
        </button>
      )}

      <button
        type="button"
        aria-label="行内代码"
        title="行内代码"
        aria-pressed={codeActive}
        className={itemCls(codeActive)}
        onClick={() => runToggle(marks.inlineCode)}
      >
        <SvgIcon>
          <polyline points="16 18 22 12 16 6" />
          <polyline points="8 6 2 12 8 18" />
        </SvgIcon>
      </button>

      <button
        ref={linkBtnRef}
        type="button"
        aria-label="插入或编辑链接"
        title="插入或编辑链接"
        aria-pressed={linkActive}
        className={itemCls(linkActive)}
        onClick={openLinkEditor}
      >
        <IconLink width={15} height={15} />
      </button>

      <button
        type="button"
        aria-label="行内 LaTeX 公式 ($...$)"
        title="行内 LaTeX 公式 ($...$)"
        className={itemCls(false)}
        onClick={() => toggleInlineMath(view)}
      >
        <SvgIcon>
          <path d="M18 7V4H6l6 8-6 8h12v-3" />
        </SvgIcon>
      </button>

      <span className="mx-0.5 h-4 w-px bg-line-subtle" aria-hidden="true" />

      <button
        type="button"
        aria-label="关联文档双链 [["
        title="关联文档双链 [["
        className={itemCls(false)}
        onClick={() => requestAnimationFrame(() => openDocLinkPicker(view))}
      >
        <SvgIcon>
          <path d="M8 4H5v16h3M16 4h3v16h-3" />
          <path d="M10 12h4" />
        </SvgIcon>
      </button>
    </div>,
    document.body,
  )
}
