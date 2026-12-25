// Pure React 19 Slash Command Menu (`/`) with 7 structured command groups, instant fuzzy
// search (Chinese label + English keywords), keyboard navigation, and @floating-ui/dom placement.

import { computePosition, flip, offset, shift } from '@floating-ui/dom'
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
  desc: string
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
    group: '基础排版',
    label: '正文段落',
    desc: '普通文本段落',
    keywords: ['text', 'p', 'paragraph', 'zhengwen'],
    svg: iconPath('<path d="M4 7h16M4 12h16M4 17h10"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'paragraph')
    },
  },
  {
    id: 'h1',
    group: '基础排版',
    label: '一级标题',
    desc: '# 大章节标题',
    keywords: ['h1', 'heading1', 'title', 'biaoti'],
    svg: iconPath('<path d="M4 6v12M12 6v12M4 12h8M17 10l2-2v10"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'h1')
    },
  },
  {
    id: 'h2',
    group: '基础排版',
    label: '二级标题',
    desc: '## 中章节标题',
    keywords: ['h2', 'heading2', 'subtitle', 'biaoti'],
    svg: iconPath('<path d="M4 6v12M12 6v12M4 12h8M16 10a2.5 2.5 0 015 0c0 2-5 4-5 8h5"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'h2')
    },
  },
  {
    id: 'h3',
    group: '基础排版',
    label: '三级标题',
    desc: '### 小节标题',
    keywords: ['h3', 'heading3', 'biaoti'],
    svg: iconPath('<path d="M4 6v12M12 6v12M4 12h8M16 8h5l-2.5 4a2.5 2.5 0 110 5H16"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'h3')
    },
  },
  {
    id: 'quote',
    group: '基础排版',
    label: '引用块',
    desc: '> 引用文字或摘录',
    keywords: ['quote', 'blockquote', 'yinyong'],
    svg: iconPath('<path d="M6 8h4v4H7l-1 4M14 8h4v4h-3l-1 4"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'quote')
    },
  },
  {
    id: 'hr',
    group: '基础排版',
    label: '分割线',
    desc: '--- 水平分隔线',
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
    group: '基础排版',
    label: 'Markdown 表格',
    desc: '插入 3×3 表格',
    keywords: ['table', 'grid', 'biaoge'],
    svg: iconPath('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16M15 4v16"/>'),
    run: ({ view, ctx, clearSlashText }) => {
      clearSlashText()
      ctx.get(commandsCtx).call(insertTableCommand.key, { row: 3, col: 3 })
      view.focus()
    },
  },

  // 2. 列表与待办
  {
    id: 'bullet',
    group: '列表与待办',
    label: '无序列表',
    desc: '- 项目符号列表',
    keywords: ['ul', 'bullet', 'list', 'liebiao'],
    svg: iconPath('<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="5" cy="6" r="1.2"/><circle cx="5" cy="12" r="1.2"/><circle cx="5" cy="18" r="1.2"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'bullet')
    },
  },
  {
    id: 'ordered',
    group: '列表与待办',
    label: '有序列表',
    desc: '1. 编号列表',
    keywords: ['ol', 'ordered', 'number', 'liebiao'],
    svg: iconPath('<path d="M10 6h10M10 12h10M10 18h10M4 6h2v4M4 14h3l-3 4h3"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'ordered')
    },
  },
  {
    id: 'task',
    group: '列表与待办',
    label: '任务待办列表',
    desc: '- [ ] 可勾选待办事项',
    keywords: ['todo', 'task', 'checkbox', 'daiban'],
    svg: iconPath('<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="m8.5 12 2.5 2.5 4.5-5"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'task')
    },
  },

  // 3. 提示与折叠块
  {
    id: 'callout-info',
    group: '提示与折叠块',
    label: '信息提示块',
    desc: '> [!INFO] 说明与备注',
    keywords: ['info', 'note', 'callout', 'tishi'],
    svg: iconPath('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'callout-INFO')
    },
  },
  {
    id: 'callout-warn',
    group: '提示与折叠块',
    label: '警告提示块',
    desc: '> [!WARNING] 注意事项',
    keywords: ['warn', 'warning', 'callout', 'jinggao'],
    svg: iconPath('<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'callout-WARNING')
    },
  },
  {
    id: 'callout-success',
    group: '提示与折叠块',
    label: '成功提示块',
    desc: '> [!SUCCESS] 建议与技巧',
    keywords: ['success', 'tip', 'callout', 'chenggong'],
    svg: iconPath('<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'callout-SUCCESS')
    },
  },
  {
    id: 'callout-error',
    group: '提示与折叠块',
    label: '危险提示块',
    desc: '> [!ERROR] 错误与高危警示',
    keywords: ['error', 'danger', 'callout', 'cuowu'],
    svg: iconPath('<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      convertBlock(view, 'callout-ERROR')
    },
  },
  {
    id: 'callout-fold',
    group: '提示与折叠块',
    label: '可折叠块',
    desc: '> [!FOLD]- 点击展开/收起内容',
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
    group: '代码与公式',
    label: '代码块',
    desc: '``` 语法高亮代码编辑器',
    keywords: ['code', 'pre', 'daima'],
    svg: iconPath('<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14"/>'),
    run: ({ view, clearSlashText }) => {
      const { blockStart, blockEnd } = clearSlashText()
      insertCodeBlockInView(view, '', '', { openEditor: true, replaceFrom: blockStart, replaceTo: blockEnd })
    },
  },
  {
    id: 'math-block',
    group: '代码与公式',
    label: '数学公式块',
    desc: '$$ LaTeX 独立数学公式',
    keywords: ['math', 'latex', 'katex', 'formula', 'gongshi'],
    svg: iconPath('<path d="M5 5h14M5 5l7 7-7 7h14"/>'),
    run: ({ view, clearSlashText }) => {
      const { blockStart, blockEnd } = clearSlashText()
      insertCodeBlockInView(view, 'LaTeX', 'E = mc^2', { openEditor: true, replaceFrom: blockStart, replaceTo: blockEnd })
    },
  },

  // 5. 绘图 (Mermaid / Excalidraw / draw.io)
  {
    id: 'mermaid',
    group: '绘图',
    label: 'Mermaid 图表',
    desc: '文本驱动流程图 / 时序图 / 架构图',
    keywords: ['mermaid', 'diagram', 'flowchart', 'sequence', 'tubiao'],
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
    group: '绘图',
    label: 'Excalidraw 手绘画板',
    desc: '自由白板草图与架构涂鸦',
    keywords: ['excalidraw', 'board', 'whiteboard', 'draw', 'huaban'],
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
    group: '绘图',
    label: 'draw.io 专业流程图',
    desc: '工业级流程图 / UML / 网络拓扑图',
    keywords: ['drawio', 'diagrams', 'uml', 'flowchart', 'liuchengtu'],
    svg: iconPath('<rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="15" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><path d="M9 6h6M18 9v6"/>'),
    run: ({ view, clearSlashText, onOpenDrawing }) => {
      const { blockStart, blockEnd } = clearSlashText()
      const content = JSON.stringify({ new: Math.random().toString(36).slice(2, 10) })
      insertCodeBlockInView(view, 'drawio', content, { replaceFrom: blockStart, replaceTo: blockEnd })
      onOpenDrawing('drawio', content)
    },
  },

  // 6. 关联与数据
  {
    id: 'doc-link',
    group: '关联与数据',
    label: '关联文档双链 [[',
    desc: '引用或新建知识库文档 / 表格',
    keywords: ['link', 'doc', 'wiki', 'backlink', 'shuanglian'],
    svg: iconPath('<path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/><path d="M14 3v5h5"/><path d="M10.5 15.5l3-3M11 12.5h2.5V15"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      requestAnimationFrame(() => openDocLinkPicker(view))
    },
  },
  {
    id: 'bitable-embed',
    group: '关联与数据',
    label: '嵌入多维表格',
    desc: '将多维表格视图实时嵌入当前文档',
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

  // 7. 媒体与附件
  {
    id: 'image',
    group: '媒体与附件',
    label: '图片',
    desc: '上传本地图片或粘贴远程图片 URL',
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
    group: '媒体与附件',
    label: '文件与音视频附件',
    desc: '上传 PDF / 音频 / 视频 / 任意文件卡片',
    keywords: ['file', 'attachment', 'pdf', 'video', 'audio', 'fujian'],
    svg: iconPath('<path d="M20 11.5l-8.2 8.2a5 5 0 01-7.1-7.1l8.5-8.5a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4l7.8-7.8"/>'),
    run: ({ view, clearSlashText }) => {
      clearSlashText()
      pickFiles().then((files) => insertUploadedFiles(view, files))
    },
  },
]

export function detectSlashTrigger(view: EditorView): SlashTriggerState | null {
  if (!view.editable) return null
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
  const coords = view.coordsAtPos(slashPos)
  return {
    slashPos,
    query: m[1],
    rect: { left: coords.left, right: coords.right, top: coords.top, bottom: coords.bottom },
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
  const [pos, setPos] = useState<{ x: number; y: number }>({ x: -9999, y: -9999 })

  const filtered = useMemo(() => {
    if (!trigger) return []
    const q = trigger.query.trim().toLowerCase()
    if (!q) return SLASH_ITEMS
    return SLASH_ITEMS.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q) ||
        item.desc.toLowerCase().includes(q) ||
        item.keywords.some((k) => k.includes(q)),
    )
  }, [trigger])

  useEffect(() => {
    setActiveIndex(0)
  }, [trigger?.query])

  useLayoutEffect(() => {
    const el = menuRef.current
    if (!trigger || !el) return
    const virtualEl = {
      getBoundingClientRect: () => ({
        x: trigger.rect.left,
        y: trigger.rect.top,
        left: trigger.rect.left,
        right: trigger.rect.right,
        top: trigger.rect.top,
        bottom: trigger.rect.bottom,
        width: Math.max(2, trigger.rect.right - trigger.rect.left),
        height: Math.max(18, trigger.rect.bottom - trigger.rect.top),
      }),
    }
    computePosition(virtualEl, el, {
      placement: 'bottom-start',
      middleware: [offset(6), flip({ padding: 12 }), shift({ padding: 12 })],
    }).then(({ x, y }) => {
      setPos({ x, y })
    })
  }, [trigger, filtered.length])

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
      style={{ left: pos.x, top: pos.y }}
      className="fixed z-[220] max-h-[min(420px,62vh)] w-[296px] overflow-y-auto overscroll-contain rounded-xl border border-line bg-overlay p-1.5 shadow-pop animate-pop"
      onMouseDown={(e) => e.preventDefault()}
    >
      {groups.length === 0 ? (
        <div className="px-3 py-4 text-center text-[12.5px] text-ink-3">没有匹配的插入命令</div>
      ) : (
        groups.map((g, gi) => (
          <div key={g.name} className={cn(gi > 0 && 'mt-1 border-t border-line-subtle pt-1')}>
            <div className="px-2.5 py-1 text-[11px] font-semibold tracking-wide text-ink-4">{g.name}</div>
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
                    'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors',
                    active ? 'bg-active text-ink' : 'text-ink-2 hover:bg-hover',
                  )}
                >
                  <span className="grid size-7 shrink-0 place-items-center rounded-md border border-line-subtle bg-surface text-ink-2">
                    <svg
                      viewBox="0 0 24 24"
                      width="15"
                      height="15"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      dangerouslySetInnerHTML={{ __html: item.svg }}
                    />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-ink">{item.label}</span>
                    <span className="block truncate text-[11px] text-ink-3">{item.desc}</span>
                  </span>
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
