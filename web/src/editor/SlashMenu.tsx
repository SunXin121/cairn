// Pure React 19 Slash Command Menu (`/`) — Tactile frosted-glass floating instrument (`z-50`).
// Clean single-row layout (crisp icon tile + short command title + subtle shortcut/tag) with
// strict viewport & sticky-header clamping so typing `/` near screen edges NEVER clips or occludes.

import type { Ctx } from '@milkdown/ctx'
import { commandsCtx } from '@milkdown/core'
import { insertTableCommand } from '@milkdown/preset-gfm'
import { TextSelection } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '../components/ui'
import { convertBlock, insertUploadedFiles, pickFiles } from './blockConversions'
import { calloutKey } from './callout'
import { insertCodeBlockInView } from './codeBlockView'
import { openDocLinkPicker } from './docLinks'
import { DIAGRAM_TEMPLATES, type DrawingKind } from './previews'

export interface SlashTriggerState {
  /** Start position of the `/` character in the ProseMirror document */
  slashPos: number
  /** Current query typed after `/` */
  query: string
  /** Screen anchor coordinates */
  rect: { left: number; right: number; top: number; bottom: number }
}

interface SlashItem {
  id: string
  group: string
  label: string
  tag: string
  keywords: string[]
  svg: string
  run: (helpers: {
    view: EditorView
    ctx: Ctx
    clearSlashText: () => { blockStart: number; blockEnd: number }
    onOpenDrawing: (kind: DrawingKind, content: string) => void
  }) => void
}

const iconPath = (d: string) => d

const SLASH_ITEMS: SlashItem[] = [
  // 1. 基础排版
  {
    id: 'paragraph',
    group: '排版',
    label: '正文段落',
    tag: 'P',
    keywords: ['text', 'p', 'paragraph', 'zhengwen', '普通文本'],
    svg: iconPath('<path d="M4 7h16M4 12h16M4 17h10"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'paragraph')
    },
  },
  {
    id: 'h1',
    group: '排版',
    label: '一级标题',
    tag: '#',
    keywords: ['h1', 'heading1', 'title', 'biaoti', '大章节'],
    svg: iconPath('<path d="M4 6v12M12 6v12M4 12h8M17 10l2-2v10"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'h1')
    },
  },
  {
    id: 'h2',
    group: '排版',
    label: '二级标题',
    tag: '##',
    keywords: ['h2', 'heading2', 'subtitle', 'biaoti', '中章节'],
    svg: iconPath('<path d="M4 6v12M12 6v12M4 12h8M16 10a2.5 2.5 0 015 0c0 2-5 4-5 8h5"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'h2')
    },
  },
  {
    id: 'h3',
    group: '排版',
    label: '三级标题',
    tag: '###',
    keywords: ['h3', 'heading3', 'biaoti', '小节'],
    svg: iconPath('<path d="M4 6v12M12 6v12M4 12h8M16 8h5l-2.5 4a2.5 2.5 0 110 5H16"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'h3')
    },
  },
  {
    id: 'quote',
    group: '排版',
    label: '引用块',
    tag: '>',
    keywords: ['quote', 'blockquote', 'yinyong', '摘录'],
    svg: iconPath('<path d="M6 8h4v4H7l-1 4M14 8h4v4h-3l-1 4"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'quote')
    },
  },
  {
    id: 'hr',
    group: '排版',
    label: '分割线',
    tag: '---',
    keywords: ['hr', 'divider', 'line', 'fengexian'],
    svg: iconPath('<path d="M3 12h18"/>'),
    run: ({ view, clearSlashText }) => {
      const { blockStart, blockEnd } = clearSlashText()
      const { schema } = view.state
      if (!schema.nodes.hr || !schema.nodes.paragraph) return
      const hrNode = schema.nodes.hr.create()
      const para = schema.nodes.paragraph.create()
      const tr = view.state.tr.replaceWith(blockStart, blockEnd, [hrNode, para])
      view.dispatch(tr.setSelection(TextSelection.create(tr.doc, blockStart + hrNode.nodeSize + 1)).scrollIntoView())
      view.focus()
    },
  },
  {
    id: 'gfm-table',
    group: '排版',
    label: '表格',
    tag: '3×3',
    keywords: ['table', 'grid', 'biaoge', 'markdown'],
    svg: iconPath('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16M15 4v16"/>'),
    run: ({ view, ctx, clearSlashText }) => {
      clearSlashText()
      ctx.get(commandsCtx).call(insertTableCommand.key, { row: 3, col: 3 })
      view.focus()
    },
  },

  // 2. 列表
  {
    id: 'bullet',
    group: '列表',
    label: '无序列表',
    tag: '-',
    keywords: ['ul', 'bullet', 'list', 'liebiao'],
    svg: iconPath('<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="5" cy="6" r="1.2"/><circle cx="5" cy="12" r="1.2"/><circle cx="5" cy="18" r="1.2"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'bullet')
    },
  },
  {
    id: 'ordered',
    group: '列表',
    label: '有序列表',
    tag: '1.',
    keywords: ['ol', 'ordered', 'number', 'liebiao'],
    svg: iconPath('<path d="M10 6h10M10 12h10M10 18h10M4 6h2v4M4 14h3l-3 4h3"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'ordered')
    },
  },
  {
    id: 'task',
    group: '列表',
    label: '待办清单',
    tag: '[]',
    keywords: ['todo', 'task', 'checkbox', 'daiban'],
    svg: iconPath('<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m8.5 12 2.5 2.5 4.5-5"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'task')
    },
  },

  // 3. 提示与折叠
  {
    id: 'callout-info',
    group: '提示',
    label: '信息提示',
    tag: 'INFO',
    keywords: ['info', 'note', 'callout', 'tishi', '备注'],
    svg: iconPath('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'callout-INFO')
    },
  },
  {
    id: 'callout-warn',
    group: '提示',
    label: '警告提示',
    tag: 'WARN',
    keywords: ['warn', 'warning', 'callout', 'jinggao', '注意'],
    svg: iconPath('<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'callout-WARNING')
    },
  },
  {
    id: 'callout-success',
    group: '提示',
    label: '成功提示',
    tag: 'TIP',
    keywords: ['success', 'tip', 'callout', 'chenggong', '技巧'],
    svg: iconPath('<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'callout-SUCCESS')
    },
  },
  {
    id: 'callout-error',
    group: '提示',
    label: '危险警示',
    tag: 'ERR',
    keywords: ['error', 'danger', 'callout', 'cuowu', '错误'],
    svg: iconPath('<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'callout-ERROR')
    },
  },
  {
    id: 'callout-fold',
    group: '提示',
    label: '折叠块',
    tag: 'FOLD',
    keywords: ['fold', 'details', 'collapse', 'toggle', 'zhedie'],
    svg: iconPath('<path d="M4 6h16M4 12h10M4 18h10"/><path d="M17 14l2 2 2-2"/>'),
    run: ({ view, clearSlashText }) => {
      const { blockStart, blockEnd } = clearSlashText()
      const { schema } = view.state
      if (!schema.nodes.blockquote || !schema.nodes.paragraph) return
      const marker = '[!FOLD]- '
      const title = '折叠标题'
      const bq = schema.nodes.blockquote.create(null, [
        schema.nodes.paragraph.create(null, schema.text(marker + title)),
        schema.nodes.paragraph.create(),
      ])
      const tr = view.state.tr.replaceWith(blockStart, blockEnd, bq)
      const from = blockStart + 2 + marker.length
      tr.setSelection(TextSelection.create(tr.doc, from, from + title.length))
      tr.setMeta(calloutKey, { toggle: blockStart, editTitle: blockStart })
      view.dispatch(tr.scrollIntoView())
      view.focus()
    },
  },

  // 4. 代码与公式
  {
    id: 'code-block',
    group: '代码与图表',
    label: '代码块',
    tag: '```',
    keywords: ['code', 'pre', 'daima', '语法高亮'],
    svg: iconPath('<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14"/>'),
    run: ({ view, clearSlashText }) => {
      const { blockStart, blockEnd } = clearSlashText()
      insertCodeBlockInView(view, '', '', { openEditor: true, replaceFrom: blockStart, replaceTo: blockEnd })
    },
  },
  {
    id: 'math-block',
    group: '代码与图表',
    label: '数学公式',
    tag: '$$',
    keywords: ['math', 'latex', 'katex', 'formula', 'gongshi'],
    svg: iconPath('<path d="M5 5h14M5 5l7 7-7 7h14"/>'),
    run: ({ view, clearSlashText }) => {
      const { blockStart, blockEnd } = clearSlashText()
      insertCodeBlockInView(view, 'LaTeX', 'E = mc^2', { openEditor: true, replaceFrom: blockStart, replaceTo: blockEnd })
    },
  },
  {
    id: 'mermaid',
    group: '代码与图表',
    label: 'Mermaid 图表',
    tag: 'MMD',
    keywords: ['mermaid', 'diagram', 'flowchart', 'sequence', 'tubiao', '流程图', '时序图'],
    svg: iconPath('<rect x="3" y="3" width="7" height="5" rx="1"/><rect x="14" y="16" width="7" height="5" rx="1"/><path d="M6.5 8v4h11v4"/>'),
    run: ({ view, clearSlashText }) => {
      const { blockStart, blockEnd } = clearSlashText()
      insertCodeBlockInView(view, 'mermaid', DIAGRAM_TEMPLATES.mermaid, {
        openEditor: true,
        replaceFrom: blockStart,
        replaceTo: blockEnd,
      })
    },
  },
  {
    id: 'excalidraw',
    group: '代码与图表',
    label: 'Excalidraw 画板',
    tag: 'BOARD',
    keywords: ['excalidraw', 'board', 'whiteboard', 'draw', 'huaban', '手绘', '白板'],
    svg: iconPath('<path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 6l3 3"/>'),
    run: ({ view, clearSlashText, onOpenDrawing }) => {
      const { blockStart, blockEnd } = clearSlashText()
      const content = JSON.stringify({ new: Math.random().toString(36).slice(2, 10) })
      insertCodeBlockInView(view, 'excalidraw', content, { replaceFrom: blockStart, replaceTo: blockEnd })
      onOpenDrawing('excalidraw', content)
    },
  },
  {
    id: 'drawio',
    group: '代码与图表',
    label: 'draw.io 流程图',
    tag: 'UML',
    keywords: ['drawio', 'diagrams', 'uml', 'flowchart', 'liuchengtu', '架构图'],
    svg: iconPath('<rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="15" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><path d="M9 6h6M18 9v6"/>'),
    run: ({ view, clearSlashText, onOpenDrawing }) => {
      const { blockStart, blockEnd } = clearSlashText()
      const content = JSON.stringify({ new: Math.random().toString(36).slice(2, 10) })
      insertCodeBlockInView(view, 'drawio', content, { replaceFrom: blockStart, replaceTo: blockEnd })
      onOpenDrawing('drawio', content)
    },
  },

  // 5. 关联与媒体
  {
    id: 'doc-link',
    group: '关联与媒体',
    label: '文档双链',
    tag: '[[',
    keywords: ['link', 'doc', 'wiki', 'backlink', 'shuanglian', '引用'],
    svg: iconPath('<path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/><path d="M14 3v5h5"/><path d="M10.5 15.5l3-3M11 12.5h2.5V15"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      requestAnimationFrame(() => openDocLinkPicker(view))
    },
  },
  {
    id: 'bitable-embed',
    group: '关联与媒体',
    label: '嵌入多维表格',
    tag: 'DB',
    keywords: ['bitable', 'database', 'embed', 'duoweibiaoge'],
    svg: iconPath('<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      import('../table/TablePicker')
        .then((m) => m.pickTableView())
        .then((sel) => {
          if (sel && !view.isDestroyed) {
            insertCodeBlockInView(view, 'table', JSON.stringify(sel))
          }
        })
        .catch(() => {})
    },
  },
  {
    id: 'image',
    group: '关联与媒体',
    label: '图片',
    tag: 'IMG',
    keywords: ['image', 'img', 'photo', 'picture', 'tupian'],
    svg: iconPath('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-5-5L5 20"/>'),
    run: ({ view, clearSlashText }) => {
      const { blockStart, blockEnd } = clearSlashText()
      const { schema } = view.state
      const imgBlock = schema.nodes['image-block']
      if (imgBlock && schema.nodes.paragraph) {
        const node = imgBlock.create({ src: '', caption: '', ratio: 1 })
        const para = schema.nodes.paragraph.create()
        const tr = view.state.tr.replaceWith(blockStart, blockEnd, [node, para])
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, blockStart + node.nodeSize + 1)).scrollIntoView())
        view.focus()
      } else {
        pickFiles('image/*').then((files) => insertUploadedFiles(view, files))
      }
    },
  },
  {
    id: 'attachment',
    group: '关联与媒体',
    label: '音视频与文件',
    tag: 'MEDIA',
    keywords: ['file', 'attachment', 'pdf', 'video', 'audio', 'fujian', '音频', '视频', '附件'],
    svg: iconPath('<path d="M20 11.5l-8.2 8.2a5 5 0 01-7.1-7.1l8.5-8.5a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4l7.8-7.8"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      pickFiles().then((files) => insertUploadedFiles(view, files))
    },
  },
]

export function detectSlashTrigger(view: EditorView | null | undefined): SlashTriggerState | null {
  if (!view || view.isDestroyed || !view.editable || !view.state?.selection) return null
  const { selection } = view.state
  if (!selection.empty) return null
  const { $from } = selection
  if ($from.parent.type.name !== 'paragraph') return null
  if ($from.marks().some((m) => m.type.name === 'inlineCode')) return null
  for (let d = $from.depth - 1; d > 0; d--) {
    const anc = $from.node(d).type.name
    if (anc === 'table_cell' || anc === 'table_header') return null
  }
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, '\n', '\ufffc')
  // Match `/` at start of paragraph (e.g. `/mermaid` or `/提示`) with no spaces
  const m = /^\/([^\s/]{0,24})$/.exec(textBefore)
  if (!m) return null
  const slashPos = $from.start()
  try {
    const coords = view.coordsAtPos(slashPos)
    return {
      slashPos,
      query: m[1],
      rect: { left: coords.left, right: coords.right, top: coords.top, bottom: coords.bottom },
    }
  } catch {
    return null
  }
}

export default function SlashMenu({
  trigger,
  view,
  ctx,
  onClose,
  onOpenDrawing,
}: {
  trigger: SlashTriggerState | null
  view: EditorView | null
  ctx: Ctx | null
  onClose: () => void
  onOpenDrawing: (kind: DrawingKind, content: string) => void
}) {
  const menuRef = useRef<HTMLDivElement>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [layout, setLayout] = useState<{ x: number; y: number; maxH: number; originTop: boolean } | null>(null)

  const filtered = useMemo(() => {
    if (!trigger) return []
    const q = trigger.query.trim().toLowerCase()
    if (!q) return SLASH_ITEMS
    return SLASH_ITEMS.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q) ||
        item.tag.toLowerCase().includes(q) ||
        item.keywords.some((k) => k.includes(q)),
    )
  }, [trigger])

  useEffect(() => {
    setActiveIndex(0)
  }, [trigger?.query])

  const updatePosition = useCallback(() => {
    const el = menuRef.current
    if (!trigger || !el) {
      setLayout(null)
      return
    }
    let anchor = trigger.rect
    if (view && !view.isDestroyed) {
      try {
        const live = view.coordsAtPos(Math.min(trigger.slashPos, view.state.doc.content.size))
        anchor = { left: live.left, right: live.right, top: live.top, bottom: live.bottom }
      } catch {
        /* keep trigger.rect */
      }
    }

    const menuW = el.offsetWidth || 256
    const dialogScope = view?.dom.closest('[data-modal], .bt-sheet, [role="dialog"]')
    const paneScope = dialogScope ?? view?.dom.closest('[data-split-primary], [data-split-secondary], .share-shell') ?? document
    const headerEl = paneScope.querySelector('header, .bt-sheet-head')
    const headerBottom = headerEl ? Math.max(0, headerEl.getBoundingClientRect().bottom) : 0
    const minY = Math.max(10, headerBottom + 8)
    const bottomLimit = window.innerHeight - 12

    const availBelow = bottomLimit - (anchor.bottom + 6)
    const availAbove = anchor.top - 6 - minY
    const naturalH = Math.min(360, el.scrollHeight || 340)

    const placeAbove = availBelow < Math.min(200, naturalH) && availAbove > availBelow
    const maxH = Math.max(140, Math.min(368, placeAbove ? availAbove : availBelow))
    const renderedH = Math.min(naturalH, maxH)

    const rawY = placeAbove ? anchor.top - 6 - renderedH : anchor.bottom + 6
    const y = Math.round(Math.min(Math.max(minY, rawY), Math.max(minY, bottomLimit - renderedH)))
    const x = Math.round(Math.min(Math.max(10, anchor.left), Math.max(10, window.innerWidth - menuW - 10)))

    setLayout((prev) =>
      prev && prev.x === x && prev.y === y && prev.maxH === maxH && prev.originTop === !placeAbove
        ? prev
        : { x, y, maxH, originTop: !placeAbove },
    )
  }, [trigger, view])

  useLayoutEffect(() => {
    updatePosition()
  }, [updatePosition, filtered.length])

  useEffect(() => {
    if (!trigger) return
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
  }, [trigger, updatePosition])

  useEffect(() => {
    const el = menuRef.current?.querySelector<HTMLElement>(`[data-slash-idx="${activeIndex}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  const executeItem = useCallback(
    (item: SlashItem) => {
      if (!view || !ctx || !trigger) return
      const clearSlashText = () => {
        const { state } = view
        const from = Math.min(trigger.slashPos, state.doc.content.size)
        const to = Math.min(trigger.slashPos + 1 + trigger.query.length, state.doc.content.size)
        const tr = state.tr.delete(from, to)
        view.dispatch(tr)
        const $pos = view.state.doc.resolve(Math.min(from, view.state.doc.content.size))
        return {
          blockStart: $pos.depth >= 1 ? $pos.before($pos.depth) : from,
          blockEnd: $pos.depth >= 1 ? $pos.after($pos.depth) : from,
        }
      }
      onClose()
      item.run({ view, ctx, clearSlashText, onOpenDrawing })
    },
    [view, ctx, trigger, onClose, onOpenDrawing],
  )

  useEffect(() => {
    if (!trigger || !view) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return
      if (e.key === 'ArrowDown') {
        if (!filtered.length) return
        e.preventDefault()
        e.stopPropagation()
        setActiveIndex((i) => (i + 1) % filtered.length)
      } else if (e.key === 'ArrowUp') {
        if (!filtered.length) return
        e.preventDefault()
        e.stopPropagation()
        setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length)
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        if (!filtered.length) return
        e.preventDefault()
        e.stopPropagation()
        executeItem(filtered[Math.min(activeIndex, filtered.length - 1)])
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [trigger, view, filtered, activeIndex, executeItem, onClose])

  useEffect(() => {
    if (!trigger) return
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [trigger, onClose])

  if (!trigger || typeof document === 'undefined') return null

  const groups: { name: string; entries: { item: SlashItem; flatIndex: number }[] }[] = []
  filtered.forEach((item, idx) => {
    let g = groups.find((x) => x.name === item.group)
    if (!g) {
      g = { name: item.group, entries: [] }
      groups.push(g)
    }
    g.entries.push({ item, flatIndex: idx })
  })

  return createPortal(
    <div
      ref={menuRef}
      role="listbox"
      aria-label="斜杠插入命令菜单"
      data-floating-open={layout ? '1' : undefined}
      style={{
        left: layout ? layout.x : -9999,
        top: layout ? layout.y : -9999,
        maxHeight: layout ? layout.maxH : 360,
        visibility: layout ? 'visible' : 'hidden',
        transformOrigin: layout?.originTop ? 'top left' : 'bottom left',
      }}
      className={cn(
        'fixed z-[220] w-[252px] overflow-y-auto overscroll-contain rounded-2xl p-1.5',
        'border border-(--glass-border,var(--border-default))',
        'bg-(--glass-bg-strong,color-mix(in_oklab,var(--bg-overlay)_86%,transparent))',
        'backdrop-blur-xl backdrop-saturate-180',
        'shadow-[inset_0_1px_0_var(--glass-highlight,rgba(255,255,255,0.14)),var(--shadow-pop)]',
        layout && 'animate-pop',
      )}
      onMouseDown={(e) => e.preventDefault()}
    >
      {groups.length === 0 ? (
        <div className="px-3 py-3.5 text-center text-[12px] text-ink-3">无匹配命令</div>
      ) : (
        groups.map((g, gi) => (
          <div key={g.name} className={cn(gi > 0 && 'mt-1 border-t border-line-subtle pt-1')}>
            <div className="px-2 py-0.5 text-[10.5px] font-semibold tracking-wider text-ink-4 uppercase">{g.name}</div>
            {g.entries.map(({ item, flatIndex }) => {
              const active = flatIndex === activeIndex
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-slash-idx={flatIndex}
                  onMouseEnter={() => setActiveIndex(flatIndex)}
                  onClick={() => executeItem(item)}
                  className={cn(
                    'flex h-8.5 w-full items-center gap-2.5 rounded-xl px-2 text-left transition-colors duration-(--dur-fast)',
                    active ? 'bg-active text-ink' : 'text-ink-2 hover:bg-hover hover:text-ink',
                  )}
                >
                  <span
                    className={cn(
                      'grid size-6.5 shrink-0 place-items-center rounded-lg border transition-colors duration-(--dur-fast)',
                      active
                        ? 'border-accent/25 bg-accent-soft text-accent'
                        : 'border-line-subtle bg-surface/80 text-ink-3',
                    )}
                  >
                    <svg
                      viewBox="0 0 24 24"
                      width="14"
                      height="14"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.85"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                      dangerouslySetInnerHTML={{ __html: item.svg }}
                    />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{item.label}</span>
                  <span className="shrink-0 font-mono text-[10.5px] font-medium text-ink-4">{item.tag}</span>
                </button>
              )
            })}
          </div>
        ))
      )}
    </div>,
    document.body,
  )
}
