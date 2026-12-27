// Pure React 19 Left-Gutter Block Action & Drag-to-Reorder Handle (`+` & `⋮⋮`, `z-30`).
// Uses O(1) coordinate hit-testing (`view.posAtCoords` / `document.elementFromPoint`) with
// smooth magnetic `translate3d` glide and strict >= 8px gutter clearance so it NEVER overlaps
// list bullets, task checkboxes, or adjacent click targets.

import { NodeSelection, TextSelection } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'
import { useCallback, useEffect, useRef, useState } from 'react'
import { copyText, openMenu } from '../components/dialog'
import { IconCopy, IconCopyPlus, IconGrip, IconPlus, IconRefresh, IconTrash } from '../components/icons'
import { cn } from '../components/ui'
import { openTurnIntoMenu } from './blockConversions'
import { deleteBlockAt } from './previewBlocks'

interface HoveredBlock {
  index: number
  pos: number
  endPos: number
  top: number
  left: number
  compact: boolean
}

interface ResolvedTopBlock {
  index: number
  pos: number
  endPos: number
  dom: HTMLElement
  rect: DOMRect
}

/** O(1) hit-test resolving the top-level ProseMirror block near vertical coordinate `clientY`. */
function hitTestTopBlockAtY(
  view: EditorView,
  containerRect: DOMRect,
  clientY: number,
): ResolvedTopBlock | null {
  const { doc } = view.state
  if (doc.childCount === 0) return null

  const probeX = Math.min(
    Math.max(containerRect.left + 36, (containerRect.left + containerRect.right) * 0.5),
    Math.max(containerRect.left + 8, containerRect.right - 24),
  )

  let topDom: HTMLElement | null = null
  let blockPos = -1
  let index = -1

  // 1. Fast DOM hit-test via elementFromPoint -> climb to direct child of `.ProseMirror`
  if (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function') {
    const hitEl = document.elementFromPoint(probeX, clientY)
    if (hitEl && view.dom.contains(hitEl)) {
      let cur: Element | null = hitEl
      while (cur && cur.parentElement !== view.dom) {
        cur = cur.parentElement
      }
      if (cur instanceof HTMLElement && cur.parentElement === view.dom) {
        topDom = cur
      }
    }
  }

  // 2. Map direct child DOM or fall back to ProseMirror's O(log B) `posAtCoords`
  if (topDom) {
    try {
      const rawPos = view.posAtDOM(topDom, 0)
      const $pos = doc.resolve(Math.max(0, Math.min(doc.content.size, rawPos)))
      if ($pos.depth >= 1) {
        index = $pos.index(0)
        blockPos = $pos.before(1)
      } else {
        const candidateIdx = Math.min(doc.childCount - 1, $pos.index(0))
        index = candidateIdx
        let acc = 0
        for (let i = 0; i < candidateIdx; i++) acc += doc.child(i).nodeSize
        blockPos = acc
      }
    } catch {
      topDom = null
    }
  }

  if (blockPos < 0) {
    const hit = view.posAtCoords({ left: probeX, top: clientY })
    if (!hit) return null
    const probePos = hit.inside >= 0 ? hit.inside : hit.pos
    const $pos = doc.resolve(Math.max(0, Math.min(doc.content.size, probePos)))
    if ($pos.depth >= 1) {
      index = $pos.index(0)
      blockPos = $pos.before(1)
    } else {
      index = Math.min(doc.childCount - 1, Math.max(0, $pos.index(0)))
      let acc = 0
      for (let i = 0; i < index; i++) acc += doc.child(i).nodeSize
      blockPos = acc
    }
    const candidateDom = view.nodeDOM(blockPos)
    topDom = candidateDom instanceof HTMLElement ? candidateDom : null
  }

  if (!topDom || index < 0 || index >= doc.childCount) return null
  const child = doc.child(index)
  const rect = topDom.getBoundingClientRect()
  if (clientY < rect.top - 12 || clientY > rect.bottom + 12) return null
  return {
    index,
    pos: blockPos,
    endPos: blockPos + child.nodeSize,
    dom: topDom,
    rect,
  }
}

function firstLineTopOffset(dom: HTMLElement): number {
  const tag = dom.tagName
  if (tag === 'H1') return 8
  if (tag === 'H2') return 6
  if (tag === 'H3') return 4
  return 3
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
      const container = containerRef.current
      if (!view || !view.editable || view.isDestroyed || !container) return null
      const containerRect = container.getBoundingClientRect()
      const b = hitTestTopBlockAtY(view, containerRect, clientY)
      if (!b) return null

      // Respect leftmost interactive content (task checkboxes, list bullets, callout borders)
      let contentLeft = b.rect.left
      const taskBox = b.dom.querySelector<HTMLElement>('.qj-task-box')
      if (taskBox) {
        contentLeft = Math.min(contentLeft, taskBox.getBoundingClientRect().left)
      }

      const clipHost = container.closest('.bt-sheet-body, [data-split-primary], [data-split-secondary], article, main')
      const clipLeft = clipHost ? clipHost.getBoundingClientRect().left : 0
      const availGutter = contentLeft - clipLeft

      // If gutter is narrower than 30px, hide handle rather than overlapping bullets/checkboxes!
      if (availGutter < 30) return null

      // Non-compact capsule width is 48px (22 + 2 + 22 + 2px pad); keep >= 8px gap before contentLeft!
      const compact = availGutter < 60
      const capsuleW = compact ? 24 : 48
      const offset = capsuleW + 8
      return {
        index: b.index,
        pos: b.pos,
        endPos: b.endPos,
        top: b.rect.top - containerRect.top + firstLineTopOffset(b.dom),
        left: contentLeft - containerRect.left - offset,
        compact,
      }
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
      if (e.clientX < rect.left - 80 || e.clientX > rect.right + 24) {
        setHovered(null)
        return
      }
      if (raf) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const next = findBlockNearY(e.clientY)
        setHovered((prev) => {
          if (!prev && !next) return null
          if (
            prev &&
            next &&
            prev.pos === next.pos &&
            prev.endPos === next.endPos &&
            Math.abs(prev.top - next.top) < 0.5 &&
            Math.abs(prev.left - next.left) < 0.5 &&
            prev.compact === next.compact
          ) {
            return prev
          }
          return next
        })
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

  const insertSlashBelowBlock = (block: HoveredBlock) => {
    const { state } = view
    const paraType = state.schema.nodes.paragraph
    if (!paraType) return
    const node = state.doc.nodeAt(block.pos)
    if (!node) return
    if (node.type === paraType && node.content.size === 0) {
      const tr = state.tr.insertText('/', block.pos + 1)
      tr.setSelection(TextSelection.create(tr.doc, block.pos + 2))
      view.dispatch(tr.scrollIntoView())
      view.focus()
      return
    }
    const insertAt = Math.min(block.endPos, state.doc.content.size)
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
          label: '在下方插入块',
          icon: <IconPlus />,
          onClick: () => insertSlashBelowBlock(targetBlock),
        },
        {
          label: '转换块类型…',
          icon: <IconRefresh />,
          divider: true,
          onClick: () => openTurnIntoMenu(view, btnEl),
        },
        {
          label: '创建块副本',
          icon: <IconCopyPlus />,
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
          icon: <IconCopy />,
          onClick: () => {
            const cur = view.state.doc.nodeAt(targetBlock.pos)
            if (!cur) return
            void copyText(cur.textContent, '已复制块内容')
          },
        },
        {
          label: '删除块',
          icon: <IconTrash />,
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
      { align: 'left', width: 168 },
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
      const cRect = container.getBoundingClientRect()
      const b = hitTestTopBlockAtY(view, cRect, ev.clientY)
      if (b) {
        const before = ev.clientY < (b.rect.top + b.rect.bottom) / 2
        dropTargetPosRef.current = before ? b.pos : b.endPos
        setDropIndicatorY((before ? b.rect.top : b.rect.bottom) - cRect.top)
        return
      }
      const pmRect = view.dom.getBoundingClientRect()
      if (ev.clientY <= pmRect.top + 16) {
        dropTargetPosRef.current = 0
        setDropIndicatorY(pmRect.top - cRect.top)
      } else if (ev.clientY >= pmRect.bottom - 16) {
        dropTargetPosRef.current = view.state.doc.content.size
        setDropIndicatorY(pmRect.bottom - cRect.top)
      }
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
      <div
        ref={handleWrapRef}
        aria-hidden={!hovered}
        style={{
          transform: hovered ? `translate3d(${hovered.left}px, ${hovered.top}px, 0)` : 'translate3d(-9999px, 0, 0)',
          opacity: hovered ? 1 : 0,
          pointerEvents: hovered ? 'auto' : 'none',
        }}
        className={cn(
          'absolute top-0 left-0 z-30 flex items-center gap-0.5 rounded-lg p-px select-none max-md:hidden',
          'transition-[transform,opacity,background-color,box-shadow] duration-150 ease-out',
          'hover:bg-(--glass-bg,color-mix(in_oklab,var(--bg-surface)_85%,transparent)) hover:shadow-2xs hover:backdrop-blur-md',
        )}
      >
        {hovered && !hovered.compact && (
          <button
            type="button"
            title="在下方插入块 (/)"
            aria-label="在下方插入块"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => hovered && insertSlashBelowBlock(hovered)}
            className="grid size-5.5 place-items-center rounded-md text-ink-4 transition-[background-color,color,transform] duration-(--dur-fast) hover:bg-hover hover:text-ink active:scale-90"
          >
            <IconPlus width={13.5} height={13.5} />
          </button>
        )}
        <button
          type="button"
          draggable={Boolean(hovered)}
          title={hovered?.compact ? '点击块菜单 · 拖拽移动块' : '拖拽移动块 · 点击块菜单'}
          aria-label="块操作与拖拽手柄"
          onDragStart={onDragStart}
          onClick={(e) => openBlockActions(e.currentTarget)}
          className="grid size-5.5 cursor-grab place-items-center rounded-md text-ink-4 transition-[background-color,color,transform] duration-(--dur-fast) hover:bg-hover hover:text-ink active:scale-92 active:cursor-grabbing"
        >
          <IconGrip width={13.5} height={13.5} />
        </button>
      </div>

      {dropIndicatorY !== null && (
        <div
          style={{ top: dropIndicatorY }}
          className="pointer-events-none absolute right-0 left-0 z-30 h-0.5 rounded-full bg-accent shadow-xs"
        />
      )}
    </>
  )
}
