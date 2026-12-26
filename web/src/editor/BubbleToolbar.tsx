// Pure React 19 Selection Floating Bubble Toolbar + Inline Link Editor Popover.
// Includes: Turn into (`转换为`), Bold, Italic, Strikethrough, Inline Code, Link,
// Inline Math (`$...$`), and Document Link (`[[`).

import { computePosition, flip, offset, shift } from '@floating-ui/dom'
import { toggleMark } from '@milkdown/prose/commands'
import type { MarkType, Node as PMNode } from '@milkdown/prose/model'
import { NodeSelection, TextSelection } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { copyText, openPopover } from '../components/dialog'
import { cn } from '../components/ui'
import { openTurnIntoMenu } from './blockConversions'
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
      className="flex flex-col gap-2 p-2.5"
      onSubmit={(e) => {
        e.preventDefault()
        onSave(url.trim())
      }}
    >
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          autoFocus
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="粘贴或输入链接 https://…"
          className="h-8 min-w-0 flex-1 rounded-md border border-line bg-surface px-2.5 text-[12.5px] text-ink focus:border-accent"
        />
        <button type="submit" className="btn primary sm">
          确定
        </button>
      </div>
      {initialHref && (
        <div className="flex items-center justify-between gap-2 text-[11.5px] text-ink-3">
          <button
            type="button"
            className="hover:text-ink"
            onClick={() => {
              void copyText(initialHref, '链接已复制')
            }}
          >
            复制链接
          </button>
          <a
            href={initialHref}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-accent"
          >
            新窗口打开 ↗
          </a>
          <button type="button" className="text-danger hover:underline" onClick={onRemove}>
            移除链接
          </button>
        </div>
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

  useLayoutEffect(() => {
    if (!shouldShow || !view || !barRef.current) {
      setPos(null)
      return
    }
    const { from, to } = view.state.selection
    const start = view.coordsAtPos(from)
    const end = view.coordsAtPos(to)
    const left = Math.min(start.left, end.left)
    const right = Math.max(start.right, end.right)
    const top = Math.min(start.top, end.top)
    const bottom = Math.max(start.bottom, end.bottom)

    const virtualEl = {
      getBoundingClientRect: () => ({
        x: left,
        y: top,
        left,
        right,
        top,
        bottom,
        width: Math.max(4, right - left),
        height: Math.max(16, bottom - top),
      }),
    }

    computePosition(virtualEl, barRef.current, {
      placement: 'top',
      middleware: [offset(8), flip({ padding: 10 }), shift({ padding: 10 })],
    }).then(({ x, y }) => {
      setPos({ x, y })
    })
  }, [shouldShow, view, selectionTick])

  useEffect(() => {
    if (!shouldShow || !view) return
    const hideOnScroll = () => setPos((p) => (p ? { ...p } : p))
    window.addEventListener('resize', hideOnScroll)
    return () => window.removeEventListener('resize', hideOnScroll)
  }, [shouldShow, view])

  if (!shouldShow || !view || typeof document === 'undefined') return null

  const { marks } = view.state.schema
  const boldActive = isMarkActive(view, marks.strong)
  const italicActive = isMarkActive(view, marks.emphasis)
  const strikeActive = isMarkActive(view, marks.strike_through)
  const codeActive = isMarkActive(view, marks.inlineCode)
  const linkActive = isMarkActive(view, marks.link)

  const runToggle = (mark: MarkType | undefined) => {
    if (!mark) return
    toggleMark(mark)(view.state, view.dispatch)
    view.focus()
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
      'inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-md px-2 text-[12.5px] font-medium transition-colors',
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
      className="fixed z-[210] flex items-center gap-0.5 rounded-xl border border-line bg-overlay p-1 shadow-pop"
    >
      <button
        ref={turnBtnRef}
        type="button"
        title="转换为（标题 / 列表 / 提示块 / 代码）"
        className={itemCls(false)}
        onClick={() => openTurnIntoMenu(view, turnBtnRef.current)}
      >
        <span>转换为</span>
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      <span className="mx-0.5 h-4 w-px bg-line-subtle" />

      <button type="button" title="粗体 (Ctrl+B)" aria-pressed={boldActive} className={itemCls(boldActive)} onClick={() => runToggle(marks.strong)}>
        <strong className="font-bold">B</strong>
      </button>
      <button type="button" title="斜体 (Ctrl+I)" aria-pressed={italicActive} className={itemCls(italicActive)} onClick={() => runToggle(marks.emphasis)}>
        <em className="font-serif italic">I</em>
      </button>
      <button
        type="button"
        title="删除线"
        aria-pressed={strikeActive}
        className={itemCls(strikeActive)}
        onClick={() => runToggle(marks.strike_through)}
      >
        <span className="line-through">S</span>
      </button>
      <button
        type="button"
        title="行内代码"
        aria-pressed={codeActive}
        className={cn(itemCls(codeActive), 'font-mono text-[12px]')}
        onClick={() => runToggle(marks.inlineCode)}
      >
        {'<>'}
      </button>
      <button
        ref={linkBtnRef}
        type="button"
        title="插入或编辑链接"
        aria-pressed={linkActive}
        className={itemCls(linkActive)}
        onClick={openLinkEditor}
      >
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </svg>
      </button>
      <button
        type="button"
        title="行内 LaTeX 公式 ($...$)"
        className={cn(itemCls(false), 'font-serif')}
        onClick={() => toggleInlineMath(view)}
      >
        ∑
      </button>

      <span className="mx-0.5 h-4 w-px bg-line-subtle" />

      <button
        type="button"
        title="关联文档或表格 [["
        className={itemCls(false)}
        onClick={() => requestAnimationFrame(() => openDocLinkPicker(view))}
      >
        <span>[[ 双链</span>
      </button>
    </div>,
    document.body,
  )
}
