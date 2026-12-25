// Pure React 19 Left-Gutter Block Action & Drag-to-Reorder Handle (`+` & `⋮⋮`).
// Hovering any top-level ProseMirror block on desktop shows:
// - `+` button: inserts a new empty paragraph below with `/` to open the Slash Command Menu.
// - `⋮⋮` button: click for block actions (`转换为…`, `创建副本`, `复制文本`, `删除`), or drag to reorder
//   top-level blocks with a crisp horizontal drop line!

import { NodeSelection, TextSelection } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'
import { useCallback, useEffect, useRef, useState } from 'react'
import { copyText, openMenu } from '../components/dialog'
import { IconGrip, IconPlus } from '../components/icons'
import { openTurnIntoMenu } from './blockConversions'
import { deleteBlockAt } from './previewBlocks'

interface HoveredBlock {
  index: number
  pos: number
  endPos: number
  top: number
  left: number
}

function resolveTopBlocks(view: EditorView): { index: number; pos: number; endPos: number; dom: HTMLElement; rect: DOMRect }[] {
  const list: { index: number; pos: number; endPos: number; dom: HTMLElement; rect: DOMRect }[] = []
  let pos = 0
  for (let i = 0; i < view.state.doc.childCount; i++) {
    const child = view.state.doc.child(i)
    const endPos = pos + child.nodeSize
    const dom = view.nodeDOM(pos) as HTMLElement | null
    if (dom && dom instanceof HTMLElement) {
      list.push({ index: i, pos, endPos, dom, rect: dom.getBoundingClientRect() })
    }
    pos = endPos
  }
  return list
}

export default function BlockHandle({
  view,
  containerRef,
}: {
  view: EditorView | null
  containerRef: React.RefObject<HTMLDivElement | null>
}) {
  const [hovered, setHovered] = useState<HoveredBlock | null>(null)
  const [dropIndicatorY, setDropIndicatorY] = useState<number | null>(null)
  const dragSourceRef = useRef<HoveredBlock | null>(null)
  const dropTargetPosRef = useRef<number | null>(null)
  const handleWrapRef = useRef<HTMLDivElement>(null)

  const findBlockNearY = useCallback(
    (clientY: number): HoveredBlock | null => {
      if (!view || !view.editable || view.isDestroyed || !containerRef.current) return null
      const containerRect = containerRef.current.getBoundingClientRect()
      const blocks = resolveTopBlocks(view)
      for (const b of blocks) {
        if (clientY >= b.rect.top - 4 && clientY <= b.rect.bottom + 4) {
          return {
            index: b.index,
            pos: b.pos,
            endPos: b.endPos,
            top: b.rect.top - containerRect.top,
            left: Math.max(-52, b.rect.left - containerRect.left - 50),
          }
        }
      }
      return null
    },
    [view, containerRef],
  )

  useEffect(() => {
    const container = containerRef.current
    if (!container || !view || !view.editable) {
      setHovered(null)
      return
    }

    let raf = 0
    const onMouseMove = (e: MouseEvent) => {
      if (dragSourceRef.current) return
      if (handleWrapRef.current?.contains(e.target as Node)) return
      const rect = container.getBoundingClientRect()
      if (e.clientX < rect.left - 72 || e.clientX > rect.right + 24) {
        setHovered(null)
        return
      }
      if (raf) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        setHovered(findBlockNearY(e.clientY))
      })
    }

    const onMouseLeave = (e: MouseEvent) => {
      if (handleWrapRef.current?.contains(e.relatedTarget as Node)) return
      setHovered(null)
    }

    container.addEventListener('mousemove', onMouseMove)
    container.addEventListener('mouseleave', onMouseLeave)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      container.removeEventListener('mousemove', onMouseMove)
      container.removeEventListener('mouseleave', onMouseLeave)
    }
  }, [containerRef, view, findBlockNearY])

  if (!view || !view.editable || typeof window === 'undefined') return null

  const insertSlashBelow = () => {
    if (!hovered) return
    const { state } = view
    const paraType = state.schema.nodes.paragraph
    if (!paraType) return
    const node = state.doc.nodeAt(hovered.pos)
    if (!node) return
    // If current block is already an empty paragraph, just type `/` into it
    if (node.type === paraType && node.content.size === 0) {
      const tr = state.tr.insertText('/', hovered.pos + 1)
      tr.setSelection(TextSelection.create(tr.doc, hovered.pos + 2))
      view.dispatch(tr.scrollIntoView())
      view.focus()
      return
    }
    const insertAt = Math.min(hovered.endPos, state.doc.content.size)
    const newPara = paraType.create(null, state.schema.text('/'))
    const tr = state.tr.insert(insertAt, newPara)
    tr.setSelection(TextSelection.create(tr.doc, insertAt + 2))
    view.dispatch(tr.scrollIntoView())
    view.focus()
  }

  const openBlockActions = (btnEl: HTMLElement) => {
    if (!hovered) return
    const targetBlock = hovered
    const node = view.state.doc.nodeAt(targetBlock.pos)
    if (!node) return
    // Place selection inside/on the block so `convertBlock` acts on it
    try {
      const tr = node.isTextblock
        ? view.state.tr.setSelection(TextSelection.create(view.state.doc, targetBlock.pos + 1))
        : view.state.tr.setSelection(NodeSelection.create(view.state.doc, targetBlock.pos))
      view.dispatch(tr)
    } catch {
      /* ignore */
    }

    openMenu(
      btnEl,
      [
        {
          label: '转换为…',
          onClick: () => openTurnIntoMenu(view, btnEl),
        },
        {
          label: '创建块副本',
          onClick: () => {
            const cur = view.state.doc.nodeAt(targetBlock.pos)
            if (!cur) return
            const copy = cur.type.create(cur.attrs, cur.content, cur.marks)
            const insertAt = targetBlock.pos + cur.nodeSize
            view.dispatch(view.state.tr.insert(insertAt, copy).scrollIntoView())
            view.focus()
          },
        },
        {
          label: '复制内容',
          onClick: () => {
            const cur = view.state.doc.nodeAt(targetBlock.pos)
            if (!cur) return
            void copyText(cur.textContent, '已复制块内容')
          },
        },
        {
          label: '删除块',
          danger: true,
          divider: true,
          onClick: () => {
            const cur = view.state.doc.nodeAt(targetBlock.pos)
            if (!cur) return
            view.dispatch(deleteBlockAt(view.state.tr, targetBlock.pos, cur, false).scrollIntoView())
            setHovered(null)
            view.focus()
          },
        },
      ],
      { align: 'left', width: 152 },
    )
  }

  const onDragStart = (e: React.DragEvent) => {
    if (!hovered || !containerRef.current) return
    dragSourceRef.current = hovered
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', '')
    const dom = view.nodeDOM(hovered.pos) as HTMLElement | null
    if (dom) e.dataTransfer.setDragImage(dom, 16, 16)

    const container = containerRef.current
    const onDragOver = (ev: DragEvent) => {
      ev.preventDefault()
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move'
      const blocks = resolveTopBlocks(view)
      if (!blocks.length) return
      const cRect = container.getBoundingClientRect()
      let chosenPos = blocks[blocks.length - 1].endPos
      let indicatorY = blocks[blocks.length - 1].rect.bottom - cRect.top
      for (const b of blocks) {
        const mid = (b.rect.top + b.rect.bottom) / 2
        if (ev.clientY < mid) {
          chosenPos = b.pos
          indicatorY = b.rect.top - cRect.top
          break
        }
      }
      dropTargetPosRef.current = chosenPos
      setDropIndicatorY(indicatorY)
    }

    const onDrop = (ev: DragEvent) => {
      ev.preventDefault()
      const src = dragSourceRef.current
      const targetPos = dropTargetPosRef.current
      cleanup()
      if (!src || targetPos === null) return
      if (targetPos === src.pos || targetPos === src.endPos) return
      const slice = view.state.doc.slice(src.pos, src.endPos)
      let tr = view.state.tr.delete(src.pos, src.endPos)
      const mappedTarget = tr.mapping.map(targetPos)
      tr = tr.insert(mappedTarget, slice.content)
      view.dispatch(tr.scrollIntoView())
      view.focus()
    }

    const cleanup = () => {
      dragSourceRef.current = null
      dropTargetPosRef.current = null
      setDropIndicatorY(null)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', cleanup)
    }

    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', cleanup)
  }

  return (
    <>
      {hovered && (
        <div
          ref={handleWrapRef}
          style={{ top: hovered.top + 2, left: hovered.left }}
          className="absolute z-20 flex items-center gap-0.5 select-none max-md:hidden"
        >
          <button
            type="button"
            title="在下方插入块 (/)"
            aria-label="在下方插入块"
            onMouseDown={(e) => e.preventDefault()}
            onClick={insertSlashBelow}
            className="grid size-6 place-items-center rounded-md text-ink-4 transition-colors hover:bg-hover hover:text-ink"
          >
            <IconPlus width={14} height={14} />
          </button>
          <button
            type="button"
            draggable
            title="拖拽移动块 · 点击打开块菜单"
            aria-label="块操作与拖拽手柄"
            onDragStart={onDragStart}
            onClick={(e) => openBlockActions(e.currentTarget)}
            className="grid size-6 cursor-grab place-items-center rounded-md text-ink-4 transition-colors hover:bg-hover hover:text-ink active:cursor-grabbing"
          >
            <IconGrip width={14} height={14} />
          </button>
        </div>
      )}
      {dropIndicatorY !== null && (
        <div
          style={{ top: dropIndicatorY }}
          className="pointer-events-none absolute right-0 left-0 z-30 h-0.5 rounded-full bg-accent shadow-xs"
        />
      )}
    </>
  )
}
