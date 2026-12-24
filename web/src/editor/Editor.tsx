import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Crepe } from '@milkdown/crepe'
import '@milkdown/crepe/theme/common/style.css'
import '@milkdown/crepe/theme/frame.css'
import type { Ctx } from '@milkdown/kit/ctx'
import { editorViewCtx, commandsCtx, parserCtx } from '@milkdown/kit/core'
import { trailingConfig } from '@milkdown/kit/plugin/trailing'
import { uploadConfig, type Uploader } from '@milkdown/kit/plugin/upload'
import { clearTextInCurrentBlockCommand, codeBlockSchema } from '@milkdown/kit/preset/commonmark'
import { lift, setBlockType, wrapIn } from '@milkdown/kit/prose/commands'
import { redo, undo } from '@milkdown/kit/prose/history'
import type { Node as PMNode } from '@milkdown/kit/prose/model'
import { wrapInList } from '@milkdown/kit/prose/schema-list'
import { Plugin, PluginKey, TextSelection, type Transaction } from '@milkdown/kit/prose/state'
import type { EditorView } from '@milkdown/kit/prose/view'
import remarkCjkFriendly from 'remark-cjk-friendly'
import { $prose, $remark } from '@milkdown/kit/utils'
import { uploadFile } from '../api'
import { emitAppEvent, onAppEvent } from '../events'
import { openMenu, toast } from '../components/dialog'
import {
  IconCheckSquare,
  IconHeading2,
  IconImage,
  IconInfo,
  IconLink,
  IconListBullet,
  IconRedo2,
  IconSlash,
  IconUndo2,
} from '../components/icons'
import { calloutPlugin, insertCallout, normalizeCalloutMarkdown } from './callout'
import { detailsPlugins } from './details'
import { docLinkTrigger, followRename, nodeLinkPath, openDocLinkPicker } from './docLinks'
import { codeHighlightDark } from './codeDark'
import { DIAGRAM_TEMPLATES, isDrawingKind, prefersDark, renderPreview, type DrawingKind } from './previews'
import { previewBlockKeys } from './previewBlocks'
import { imageRatioRemark } from './imageRatio'
import { htmlImagesRemark } from './htmlImages'
import { htmlCompatPlugins } from './htmlCompat'
import { softBreakPlugins } from './softBreak'
import { Prec } from '@codemirror/state'
import { textDiagramView } from './textDiagram'
import { imageSizeView } from './imageBlockView'
import { PROGRESSIVE_MIN, splitMarkdown } from './progressive'

const ExcalidrawModal = lazy(() => import('./ExcalidrawModal'))
const DrawioModal = lazy(() => import('./DrawioModal'))
const MindmapModal = lazy(() => import('./MindmapModal'))

const MODALS = { excalidraw: ExcalidrawModal, drawio: DrawioModal, mindmap: MindmapModal }

const icon = (path: string) =>
  `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`
const ICONS = {
  textDiagram: icon('<rect x="3" y="3" width="7" height="5" rx="1"/><rect x="14" y="16" width="7" height="5" rx="1"/><path d="M6.5 8v4h11v4"/>'),
  board: icon('<path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 6l3 3"/>'),
  math: icon('<path d="M5 5h14M5 5l7 7-7 7h14"/>'),
  file: icon('<path d="M20 11.5l-8.2 8.2a5 5 0 01-7.1-7.1l8.5-8.5a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4l7.8-7.8"/>'),
  drawio: icon('<rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="15" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><path d="M9 6h6M18 9v6"/>'),
  mindmap: icon('<circle cx="12" cy="12" r="2.5"/><circle cx="4.5" cy="6" r="1.5"/><circle cx="4.5" cy="18" r="1.5"/><circle cx="19.5" cy="6" r="1.5"/><circle cx="19.5" cy="18" r="1.5"/><path d="M9.8 10.7L6 7M9.8 13.3L6 17M14.2 10.7L18 7M14.2 13.3L18 17"/>'),
  info: icon('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>'),
  warn: icon('<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>'),
  success: icon('<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/>'),
  error: icon('<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>'),
  table: icon('<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>'),
  fold: icon('<path d="M4 6h16M4 12h10M4 18h10"/><path d="M17 14l2 2 2-2"/>'),
  docLink: icon('<path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/><path d="M14 3v5h5"/><path d="M10.5 15.5l3-3M11 12.5h2.5V15"/>'),
  turnInto: icon('<path d="M4 7V5h16v2"/><path d="M10 5v14"/><path d="M7 19h6"/><path d="M16 14l3 3 3-3"/>'),
}

type TurnTarget =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'quote'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'code'
  | 'callout-INFO'
  | 'callout-WARNING'
  | 'callout-SUCCESS'
  | 'callout-FOLD'

function convertBlock(view: EditorView, target: TurnTarget) {
  const { schema } = view.state
  const liftOutOfQuote = () => {
    for (let guard = 0; guard < 3; guard++) {
      const { $from } = view.state.selection
      let inQuote = false
      for (let d = $from.depth; d > 0; d--) {
        if ($from.node(d).type.name === 'blockquote') inQuote = true
      }
      if (!inQuote || !lift(view.state, view.dispatch)) break
    }
  }

  if (target === 'paragraph') {
    liftOutOfQuote()
    if (schema.nodes.paragraph) setBlockType(schema.nodes.paragraph)(view.state, view.dispatch)
  } else if (target === 'h1' || target === 'h2' || target === 'h3') {
    liftOutOfQuote()
    const level = Number(target.slice(1))
    const cur = view.state.selection.$from.parent
    if (cur.type.name === 'heading' && cur.attrs.level === level && schema.nodes.paragraph) {
      setBlockType(schema.nodes.paragraph)(view.state, view.dispatch)
    } else if (schema.nodes.heading) {
      setBlockType(schema.nodes.heading, { level })(view.state, view.dispatch)
    }
  } else if (target === 'quote') {
    if (schema.nodes.blockquote) wrapIn(schema.nodes.blockquote)(view.state, view.dispatch)
  } else if (target === 'bullet') {
    if (schema.nodes.bullet_list) wrapInList(schema.nodes.bullet_list)(view.state, view.dispatch)
  } else if (target === 'ordered') {
    if (schema.nodes.ordered_list) wrapInList(schema.nodes.ordered_list)(view.state, view.dispatch)
  } else if (target === 'task') {
    if (schema.nodes.bullet_list) wrapInList(schema.nodes.bullet_list)(view.state, view.dispatch)
    const { state } = view
    const { from, to } = state.selection
    let changed = false
    const tr = state.tr
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.type.name === 'list_item' && 'checked' in node.attrs && node.attrs.checked === null) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: false })
        changed = true
      }
    })
    if (changed) view.dispatch(tr)
  } else if (target === 'code') {
    const { state } = view
    const { $from, $to } = state.selection
    if ($from.depth >= 1 && schema.nodes.code_block) {
      const start = $from.before(1)
      const end = $to.after(1)
      const text = state.doc.textBetween(start, end, '\n')
      const node = schema.nodes.code_block.create({ language: '' }, text ? schema.text(text) : undefined)
      const tr = state.tr.replaceWith(start, end, node)
      tr.setSelection(TextSelection.create(tr.doc, start + 1))
      view.dispatch(tr.scrollIntoView())
    }
  } else if (target.startsWith('callout-')) {
    const kind = target.slice('callout-'.length)
    const { state } = view
    const { $from, $to } = state.selection
    if ($from.depth >= 1 && schema.nodes.blockquote && schema.nodes.paragraph) {
      const start = $from.before(1)
      const end = $to.after(1)
      const rawText = state.doc.textBetween(start, end, '\n').replace(/^\[![A-Za-z]+\][+-]?[ \t]*[^\n]*\n?/, '').trim()
      const header = kind === 'FOLD' ? '[!FOLD]- 折叠说明' : `[!${kind}] `
      const headNode = schema.nodes.paragraph.create(null, schema.text(header))
      const bodyNode = schema.nodes.paragraph.create(null, rawText ? schema.text(rawText) : undefined)
      const bq = schema.nodes.blockquote.create(null, [headNode, bodyNode])
      const tr = state.tr.replaceWith(start, end, bq)
      const cursorAt = rawText ? start + 1 + headNode.nodeSize + 1 + rawText.length : start + 1 + headNode.nodeSize + 1
      tr.setSelection(TextSelection.create(tr.doc, Math.min(cursorAt, tr.doc.content.size)))
      view.dispatch(tr.scrollIntoView())
    }
  }
  view.focus()
}

function openTurnIntoMenu(view: EditorView, anchorEl?: HTMLElement | null) {
  const c = view.coordsAtPos(view.state.selection.from)
  const anchor = anchorEl ?? { left: c.left, right: c.right, top: c.top, bottom: c.bottom }
  openMenu(
    anchor,
    [
      { label: '正文段落', onClick: () => convertBlock(view, 'paragraph') },
      { label: '一级标题 (H1)', divider: true, onClick: () => convertBlock(view, 'h1') },
      { label: '二级标题 (H2)', onClick: () => convertBlock(view, 'h2') },
      { label: '三级标题 (H3)', onClick: () => convertBlock(view, 'h3') },
      { label: '待办任务列表', divider: true, onClick: () => convertBlock(view, 'task') },
      { label: '无序列表', onClick: () => convertBlock(view, 'bullet') },
      { label: '有序列表', onClick: () => convertBlock(view, 'ordered') },
      { label: '引用块', divider: true, onClick: () => convertBlock(view, 'quote') },
      { label: '代码块', onClick: () => convertBlock(view, 'code') },
      { label: '提示块：信息', divider: true, onClick: () => convertBlock(view, 'callout-INFO') },
      { label: '提示块：警告', onClick: () => convertBlock(view, 'callout-WARNING') },
      { label: '提示块：成功', onClick: () => convertBlock(view, 'callout-SUCCESS') },
      { label: '可折叠块', onClick: () => convertBlock(view, 'callout-FOLD') },
    ],
    { align: 'left', width: 176 },
  )
}

interface MdNode {
  type: string
  value?: unknown
  children?: MdNode[]
}
/** Milkdown writes empty table cells without a children list: give them an empty one. */
function fillChildren(node: MdNode) {
  if (node.children) node.children.forEach(fillChildren)
  else if (node.value === undefined && node.type === 'tableCell') node.children = []
  return node
}
// Two fixes to its serialiser:
// - it reads the children of every cell unguarded (the stock one falls back to an empty
//   list), so a table with an empty cell threw and the document could not open;
// - its paragraph handler replaces GFM's, which is what writes task list checkboxes, so
//   saving dropped every `[ ]` / `[x]`. It only sets up its phrasing, which its root
//   handler already did for the whole document.
const cjkFriendlyRemark = $remark('qj-cjk-friendly', () =>
  function (this: any) {
    remarkCjkFriendly.call(this)
    const exts = this.data().toMarkdownExtensions
    const own = exts?.[exts.length - 1]
    if (own?.handlers?.strong) delete own.handlers.paragraph
    const compile = this.compiler
    if (compile) this.compiler = (tree: MdNode, file: unknown) => compile(fillChildren(tree), file)
  },
)

/** documents at least this long skip layout of off-screen blocks (see .ink-editor.large) */
const LARGE_DOC = 50_000

export interface EditorHandle {
  getMarkdown: () => string
}

interface Props {
  value: string
  readonly?: boolean
  /**
   * Called (debounced) after the document changed. Serialising a long document is costly,
   * so the markdown is not computed here: call `getMarkdown` when it is actually needed.
   */
  onChange?: (getMarkdown: () => string) => void
  onReady?: (h: EditorHandle) => void
}

/**
 * Replace the current (empty) block with a code block of the given language, followed by
 * an empty paragraph that receives the cursor — diagram blocks show only their preview,
 * so leaving the cursor inside the hidden code editor would swallow further typing.
 */
function insertCodeBlock(ctx: Ctx, language: string, content: string) {
  const commands = ctx.get(commandsCtx)
  commands.call(clearTextInCurrentBlockCommand.key)
  const view = ctx.get(editorViewCtx)
  const { state } = view
  const { $from } = state.selection
  const { schema } = state
  const node = codeBlockSchema.type(ctx).create({ language }, content ? schema.text(content) : undefined)
  const start = $from.before()
  const tr = state.tr.replaceWith(start, $from.after(), [node, schema.nodes.paragraph.create()])
  const paraPos = start + node.nodeSize + 1
  tr.setSelection(TextSelection.create(tr.doc, paraPos))
  view.dispatch(tr.scrollIntoView())
  view.focus()
  if (isDrawingKind(language) || language === 'table') return
  // Freshly inserted diagram/math blocks open in "code + live preview" mode.
  // Retry for a moment: async previews (and lazily set up code blocks) render the toggle button late.
  let tries = 0
  const openEditor = () => {
    const dom = view.nodeDOM(start) as HTMLElement | null
    const btn = dom?.querySelector<HTMLButtonElement>('.preview-toggle-button')
    const host = dom?.querySelector('.codemirror-host')
    if (btn && host?.classList.contains('hidden')) {
      btn.click()
      setTimeout(() => dom?.querySelector<HTMLElement>('.cm-content')?.focus(), 30)
    } else if (!btn && tries++ < 40) {
      setTimeout(openEditor, 50)
    }
  }
  setTimeout(openEditor, 0)
}

function pickFiles(accept = '*/*', multiple = true): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.multiple = multiple
    input.style.display = 'none'
    // must be in the DOM for some mobile browsers to open the picker
    document.body.appendChild(input)
    input.onchange = () => {
      resolve(Array.from(input.files ?? []))
      input.remove()
    }
    input.addEventListener('cancel', () => input.remove())
    input.click()
  })
}

async function uploadWithToast(file: File) {
  try {
    return await uploadFile(file)
  } catch (e: any) {
    toast(`「${file.name}」上传失败：${e.message}`)
    throw e
  }
}

export default function Editor({ value, readonly, onChange, onReady }: Props) {
  const rootRef = useRef<HTMLDivElement>(null)
  const crepeRef = useRef<Crepe | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const [drawing, setDrawing] = useState<{ kind: DrawingKind; content: string } | null>(null)

  useEffect(() => {
    const root = rootRef.current!
    let destroyed = false

    // Long documents start with their first part only and the rest is appended in pieces
    // right after (see progressive.ts), so the top of the page does not wait for all of it.
    const pending = value.length >= PROGRESSIVE_MIN ? splitMarkdown(value) : [value]
    const head = pending.shift()!
    /** a document change other than appending the pending pieces (or caused by appending them) */
    let edited = false
    /** such a change that onChange has not been told about yet */
    let unreported = false

    const crepe = new Crepe({
      root,
      defaultValue: head,
      features: {
        [Crepe.Feature.AI]: false,
        [Crepe.Feature.TopBar]: false,
      },
      featureConfigs: {
        [Crepe.Feature.Placeholder]: { text: '输入 / 唤起菜单，支持 Markdown 语法', mode: 'block' },
        [Crepe.Feature.CodeMirror]: {
          // Light: CodeMirror's default highlighting. Dark: the same colour groups, lifted (codeDark.ts).
          // Crepe fills in its defaults with lodash defaultsDeep, which merges its oneDark theme
          // *into* the value given here, in place. A fresh wrapper per editor only gets oneDark's
          // entries attached as unused keys, never the shared highlight objects (merging into
          // shared objects grew them with every editor created, making documents slow to open).
          theme: Prec.default(prefersDark() ? codeHighlightDark : []),
          renderPreview,
          previewOnlyByDefault: true,
          searchPlaceholder: '搜索语言',
          noResultText: '没有匹配的语言',
          copyText: '复制',
          previewLabel: '预览',
          previewToggleText: (previewOnly) => (previewOnly ? '编辑' : '收起'),
          onCopy: () => toast('已复制'),
          previewLoading: '<div class="ink-preview-hint">渲染中…</div>',
        },
        [Crepe.Feature.ImageBlock]: {
          onUpload: async (file) => (await uploadWithToast(file)).url,
          blockUploadButton: '上传图片',
          blockUploadPlaceholderText: '或粘贴图片链接',
          blockCaptionPlaceholderText: '添加图片说明',
          blockConfirmButton: '确定',
          inlineUploadButton: '上传',
          inlineUploadPlaceholderText: '或粘贴链接',
          inlineConfirmButton: '确定',
        },
        [Crepe.Feature.LinkTooltip]: {
          inputPlaceholder: '粘贴或输入链接…',
          onCopyLink: () => toast('链接已复制'),
        },
        [Crepe.Feature.Toolbar]: {
          boldLabel: '粗体',
          italicLabel: '斜体',
          strikethroughLabel: '删除线',
          codeLabel: '行内代码',
          linkLabel: '链接',
          latexLabel: '行内公式',
          buildToolbar: (builder) => {
            builder
              .addGroup('convert', '段落与双链')
              .addItem('turn-into', {
                icon: ICONS.turnInto,
                label: '转换为（标题 / 列表 / 提示块 / 代码）',
                active: () => false,
                onRun: (ctx: Ctx) => {
                  const view = ctx.get(editorViewCtx)
                  const btn = root.querySelector<HTMLElement>('[data-toolbar-item="turn-into"]')
                  openTurnIntoMenu(view, btn)
                },
              })
              .addItem('doc-link-inline', {
                icon: ICONS.docLink,
                label: '关联文档或表格 [[',
                active: () => false,
                onRun: (ctx: Ctx) => {
                  const view = ctx.get(editorViewCtx)
                  requestAnimationFrame(() => openDocLinkPicker(view))
                },
              })
          },
        },
        [Crepe.Feature.Latex]: { inlineEditConfirm: '确定' },
        [Crepe.Feature.BlockEdit]: {
          textGroup: {
            label: '基础',
            text: { label: '正文' },
            h1: { label: '一级标题' },
            h2: { label: '二级标题' },
            h3: { label: '三级标题' },
            h4: { label: '四级标题' },
            h5: { label: '五级标题' },
            h6: { label: '六级标题' },
            quote: { label: '引用' },
            divider: { label: '分割线' },
          },
          listGroup: {
            label: '列表',
            bulletList: { label: '无序列表' },
            orderedList: { label: '有序列表' },
            taskList: { label: '任务列表' },
          },
          advancedGroup: {
            label: '插入',
            image: { label: '图片' },
            codeBlock: { label: '代码块' },
            table: { label: '表格' },
            math: null,
          },
          buildMenu: (builder) => {
            builder.getGroup('advanced').addItem('math', {
              label: '公式',
              icon: ICONS.math,
              onRun: (ctx: Ctx) => insertCodeBlock(ctx, 'LaTeX', 'E = mc^2'),
            })
            builder
              .addGroup('drawing', '绘图')
              .addItem('text-diagram', {
                label: '文本绘图',
                icon: ICONS.textDiagram,
                onRun: (ctx: Ctx) => insertCodeBlock(ctx, 'mermaid', DIAGRAM_TEMPLATES.mermaid),
              })
              .addItem('excalidraw', {
                label: '画板',
                icon: ICONS.board,
                onRun: (ctx: Ctx) => newDrawing(ctx, 'excalidraw'),
              })
              .addItem('drawio', {
                label: '流程图',
                icon: ICONS.drawio,
                onRun: (ctx: Ctx) => newDrawing(ctx, 'drawio'),
              })
              .addItem('mindmap', {
                label: '思维导图',
                icon: ICONS.mindmap,
                onRun: (ctx: Ctx) => newDrawing(ctx, 'mindmap'),
              })
            builder.getGroup('advanced').addItem('doc-link', {
              label: '链接到文档 [[',
              icon: ICONS.docLink,
              onRun: (ctx: Ctx) => {
                ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key)
                const view = ctx.get(editorViewCtx)
                requestAnimationFrame(() => openDocLinkPicker(view))
              },
            })
            builder.addGroup('data', '数据').addItem('table-embed', {
              label: '多维表格',
              icon: ICONS.table,
              onRun: (ctx: Ctx) => {
                ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key)
                import('../table/TablePicker')
                  .then((m) => m.pickTableView())
                  .then((sel) => sel && insertCodeBlock(ctx, 'table', JSON.stringify(sel)))
              },
            })
            builder
              .addGroup('callout', '提示块')
              .addItem('callout-info', { label: '信息', icon: ICONS.info, onRun: (ctx: Ctx) => insertCallout(ctx, 'INFO') })
              .addItem('callout-warn', { label: '警告', icon: ICONS.warn, onRun: (ctx: Ctx) => insertCallout(ctx, 'WARNING') })
              .addItem('callout-success', { label: '成功', icon: ICONS.success, onRun: (ctx: Ctx) => insertCallout(ctx, 'SUCCESS') })
              .addItem('callout-error', { label: '错误', icon: ICONS.error, onRun: (ctx: Ctx) => insertCallout(ctx, 'ERROR') })
              .addItem('fold', { label: '折叠块', icon: ICONS.fold, onRun: (ctx: Ctx) => insertCallout(ctx, 'FOLD') })
            builder.addGroup('file', '文件').addItem('attachment', {
              label: '附件',
              icon: ICONS.file,
              onRun: (ctx) => {
                ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key)
                pickFiles().then((files) => insertFiles(files))
              },
            })
          },
        },
      },
    })

    function newDrawing(ctx: Ctx, kind: DrawingKind) {
      const content = JSON.stringify({ new: Math.random().toString(36).slice(2, 10) })
      insertCodeBlock(ctx, kind, content)
      setDrawing({ kind, content })
    }

    // CJK-friendly emphasis: `**举例：**获取` is bold although the closing ** sits between
    // punctuation and a letter, which plain CommonMark rejects
    crepe.editor.use(cjkFriendlyRemark)
    crepe.editor.use(detailsPlugins)
    crepe.editor.use(htmlImagesRemark)
    crepe.editor.use(htmlCompatPlugins)
    crepe.editor.use(softBreakPlugins)
    crepe.editor.use(imageRatioRemark)
    crepe.editor.use(calloutPlugin)
    // after Crepe's own code-block view: wraps it to give mermaid / dot blocks their own UI
    crepe.editor.use(textDiagramView)
    // after Crepe's image block view: sizes images it has seen before ahead of their loading
    crepe.editor.use(imageSizeView)
    crepe.editor.use(previewBlockKeys)
    crepe.editor.use(docLinkTrigger)

    // Where the next piece goes: the end of what is loaded so far, mapped through edits. It
    // also tells edits apart from loading, including what other plugins append in response.
    const tailKey = new PluginKey<number>('qj-progressive-tail')
    crepe.editor.use(
      $prose(
        () =>
          new Plugin<number>({
            key: tailKey,
            state: {
              init: (_, state) => state.doc.content.size,
              apply: (tr, pos) => {
                const set = tr.getMeta(tailKey) as number | undefined
                const root = (tr.getMeta('appendedTransaction') as Transaction | undefined) ?? tr
                // like the change listener, skip what plugins keep out of the history (heading ids)
                if (tr.docChanged && tr.getMeta('addToHistory') !== false && root.getMeta(tailKey) === undefined) edited = unreported = true
                return set ?? tr.mapping.map(pos, -1)
              },
            },
          }),
      ),
    )
    // The editor keeps an empty paragraph after a document ending in a list, table, code…
    // Only the whole document's end counts, or a blank line would be left between pieces.
    crepe.editor.config((ctx) => {
      ctx.update(trailingConfig.key, (prev) => ({ ...prev, shouldAppend: (node, state) => !pending.length && prev.shouldAppend(node, state) }))
    })
    let pieceTimer = 0
    // kept out of the undo history and the change listener: loading is not an edit
    const appendPiece = (view: EditorView) => {
      const doc = crepe.editor.ctx.get(parserCtx)(pending.shift()!)
      const pos = tailKey.getState(view.state)!
      const tr = view.state.tr.insert(pos, doc.content)
      view.dispatch(tr.setMeta(tailKey, pos + doc.content.size).setMeta('addToHistory', false))
    }
    const loaded = (view: EditorView) => {
      // nothing but loading changed the document: its markdown is still the stored text
      if (!edited) {
        cachedDoc = view.state.doc
        cachedMd = value
      }
    }
    const loadNextPiece = () => {
      pieceTimer = 0
      if (destroyed || !pending.length) return
      const view = crepe.editor.ctx.get(editorViewCtx)
      if (view.isDestroyed) return
      appendPiece(view)
      if (pending.length) pieceTimer = window.setTimeout(loadNextPiece, 0)
      else loaded(view)
    }
    /** Append everything still pending at once: before the document is read, edited or searched. */
    const flushPending = () => {
      if (!pending.length) return
      let view: EditorView
      try {
        view = crepe.editor.ctx.get(editorViewCtx)
      } catch {
        return // not created yet: the pieces follow once it is
      }
      if (view.isDestroyed) return
      clearTimeout(pieceTimer)
      pieceTimer = 0
      while (pending.length) appendPiece(view)
      loaded(view)
    }

    // Upload pasted / dropped files to the server instead of inlining base64.
    const uploader: Uploader = async (files, schema) => {
      const list = Array.from(files)
      const nodes: PMNode[] = []
      for (const file of list) {
        try {
          const att = await uploadWithToast(file)
          if (file.type.startsWith('image/')) {
            nodes.push(schema.nodes.image.create({ src: att.url, alt: file.name }))
          } else {
            nodes.push(schema.text(`📎 ${att.name}`, [schema.marks.link.create({ href: att.url })]))
            nodes.push(schema.text(' '))
          }
        } catch {
          /* toast already shown */
        }
      }
      return nodes
    }
    crepe.editor.config((ctx) => {
      ctx.update(uploadConfig.key, (prev) => ({ ...prev, uploader, enableHtmlFileUploader: false }))
    })

    async function insertFiles(files: File[]) {
      for (const file of files) {
        let att
        try {
          att = await uploadWithToast(file)
        } catch {
          continue
        }
        crepe.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          const { state } = view
          const { schema } = state
          const isImage = file.type.startsWith('image/')
          const inline = isImage
            ? schema.nodes.image.create({ src: att.url, alt: file.name })
            : schema.text(`📎 ${att.name}`, [schema.marks.link.create({ href: att.url })])
          view.dispatch(state.tr.replaceSelectionWith(inline, false).scrollIntoView())
          view.focus()
        })
      }
    }

    // markdown of the latest serialised document node; nodes are immutable, so identity
    // tells whether the cached string is still current
    let cachedDoc: PMNode | null = null
    let cachedMd = value
    // Reads the editor itself, not crepeRef: the page flushes its last save while
    // unmounting, after this component's cleanup ran but before the view is destroyed.
    const getMarkdown = () => {
      flushPending()
      let doc: PMNode
      try {
        doc = crepe.editor.ctx.get(editorViewCtx).state.doc
      } catch {
        return cachedMd // not created yet, or already destroyed
      }
      // the editor was gone before all pieces were appended: the rest is still the stored text
      if (pending.length) return edited ? normalizeCalloutMarkdown(crepe.getMarkdown()).replace(/\n*$/, '\n\n') + pending.join('') : value
      if (doc !== cachedDoc) {
        cachedMd = normalizeCalloutMarkdown(crepe.getMarkdown())
        cachedDoc = doc
      }
      return cachedMd
    }
    crepe.on((api) => {
      api.updated(() => {
        // appending the pieces of a long document is not an edit
        if (!unreported) return
        unreported = false
        onChangeRef.current?.(getMarkdown)
      })
    })

    if (readonly) crepe.setReadonly(true)

    // Crepe hides the native caret and draws a "virtual cursor" that it only re-measures on
    // view updates and `selectionchange`. When focus comes back from a drawing modal / dialog
    // the restored selection often fires neither, leaving the caret invisible (or at a stale
    // spot). Re-measure on every focus by dispatching an empty transaction.
    let offFocus = () => {}
    const created = crepe.create().then(() => {
      if (destroyed) return
      crepeRef.current = crepe
      const view = crepe.editor.ctx.get(editorViewCtx)
      const refreshCursor = () =>
        requestAnimationFrame(() => {
          if (!view.isDestroyed && view.hasFocus()) view.dispatch(view.state.tr)
        })
      view.dom.addEventListener('focus', refreshCursor)
      offFocus = () => view.dom.removeEventListener('focus', refreshCursor)
      cachedDoc = view.state.doc
      if (pending.length) pieceTimer = window.setTimeout(loadNextPiece, 0)
      onReady?.({ getMarkdown })
    })
    // typing, pasting, dropping, finding (Ctrl+F) or printing work on the whole document
    const flushEvents = ['keydown', 'paste', 'drop', 'beforeprint']
    const offFlush = pending.length ? onAppEvent('qj-editor-flush', flushPending) : () => {}
    if (pending.length) for (const t of flushEvents) window.addEventListener(t, flushPending, true)

    // click on a drawing preview opens the board editor
    const onClick = (e: MouseEvent) => {
      // in-app links rendered inside previews (table embeds)
      const nav = (e.target as Element).closest?.('a[data-qj-nav]')
      if (nav) {
        e.preventDefault()
        const href = nav.getAttribute('href')
        if (href) emitAppEvent('qj-nav', href)
        return
      }
      if (crepe.readonly) return
      // links to other documents / tables open them (the editor would only place the caret)
      const a = (e.target as Element).closest?.('a[href]')
      const path = a && !e.shiftKey && !e.altKey ? nodeLinkPath(a.getAttribute('href')) : null
      if (path) {
        e.preventDefault()
        if (e.ctrlKey || e.metaKey) window.open(path, '_blank')
        else emitAppEvent('qj-nav', path)
        return
      }
      const el = (e.target as Element).closest?.('[data-ink-drawing]')
      const kind = el?.getAttribute('data-ink-kind') ?? 'excalidraw'
      if (el && isDrawingKind(kind)) {
        e.preventDefault()
        setDrawing({ kind, content: el.getAttribute('data-ink-drawing') ?? '' })
        return
      }
      // Double-click (or single-click on formula preview) opens hidden code/LaTeX block editor
      const previewPanel = (e.target as Element).closest?.('.milkdown-code-block:has(> .codemirror-host.hidden) .preview-panel')
      if (previewPanel && !(e.target as Element).closest?.('.bt-embed, a, button, input, select')) {
        const block = previewPanel.closest('.milkdown-code-block')
        const btn = block?.querySelector<HTMLButtonElement>('.preview-toggle-button')
        if (btn) {
          btn.click()
          setTimeout(() => block?.querySelector<HTMLElement>('.cm-content')?.focus(), 30)
        }
      }
    }
    root.addEventListener('click', onClick)

    // a linked document / table was renamed: links still showing its old title follow
    const offRenamed = onAppEvent('qj-node-renamed', (detail) => {
      if (crepe.readonly || destroyed) return
      created.then(() => {
        if (destroyed) return
        flushPending() // links further down follow too
        crepe.editor.action((ctx) => followRename(ctx.get(editorViewCtx), detail))
      })
    })

    return () => {
      destroyed = true
      clearTimeout(pieceTimer)
      for (const t of flushEvents) window.removeEventListener(t, flushPending, true)
      offFlush()
      offFocus()
      root.removeEventListener('click', onClick)
      offRenamed()
      crepeRef.current = null
      created.finally(() => crepe.destroy())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const saveDrawing = (kind: DrawingKind, oldContent: string, newContent: string) => {
    const crepe = crepeRef.current
    if (!crepe) return
    crepe.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      let target = -1
      let size = 0
      view.state.doc.descendants((node, pos) => {
        if (target >= 0) return false
        if (node.type.name === 'code_block' && node.attrs.language === kind && node.textContent === oldContent) {
          target = pos
          size = node.content.size
          return false
        }
        return true
      })
      if (target < 0) return toast('找不到对应的绘图块，可能已被删除')
      view.dispatch(view.state.tr.replaceWith(target + 1, target + 1 + size, view.state.schema.text(newContent)))
    })
  }

  const runEditorAction = (fn: (view: EditorView, ctx: Ctx) => void) => {
    const crepe = crepeRef.current
    if (!crepe || readonly) return
    crepe.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      fn(view, ctx)
    })
  }

  const uploadMobileImages = async () => {
    const crepe = crepeRef.current
    if (!crepe || readonly) return
    const files = await pickFiles('image/*')
    for (const file of files) {
      let att
      try {
        att = await uploadWithToast(file)
      } catch {
        continue
      }
      crepe.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        const { state } = view
        const inline = state.schema.nodes.image.create({ src: att.url, alt: file.name })
        view.dispatch(state.tr.replaceSelectionWith(inline, false).scrollIntoView())
        view.focus()
      })
    }
  }

  return (
    <>
      <div ref={rootRef} className={'ink-editor' + (readonly ? ' readonly' : '') + (value.length >= LARGE_DOC ? ' large' : '')} />
      {!readonly && (
        <div
          role="toolbar"
          aria-label="移动端快捷排版栏"
          className="no-scrollbar sticky bottom-[calc(var(--statusbar-h)+var(--safe-b))] z-18 -mx-5 mt-6 flex items-center gap-1 overflow-x-auto border-t border-line-subtle bg-[color-mix(in_oklab,var(--bg-surface)_92%,transparent)] px-3 py-1.5 backdrop-blur-md md:hidden"
          onMouseDown={(e) => e.preventDefault()}
        >
          <button
            type="button"
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-line-subtle bg-surface px-2.5 text-[12px] font-medium text-ink shadow-2xs active:bg-active"
            onClick={() =>
              runEditorAction((view) => {
                const { state } = view
                const { $from } = state.selection
                const needParagraph = $from.parent.textContent.trim().length > 0
                let tr = state.tr
                if (needParagraph && state.schema.nodes.paragraph) {
                  const after = $from.after()
                  tr = tr.insert(after, state.schema.nodes.paragraph.create(null, state.schema.text('/')))
                  tr.setSelection(TextSelection.create(tr.doc, after + 2))
                } else {
                  tr = tr.insertText('/', state.selection.from)
                }
                view.dispatch(tr.scrollIntoView())
                view.focus()
              })
            }
          >
            <IconSlash width={13} height={13} className="text-accent" />
            <span>插入块</span>
          </button>
          <button
            type="button"
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-line-subtle bg-surface px-2.5 text-[12px] font-medium text-ink shadow-2xs active:bg-active"
            onClick={() =>
              runEditorAction((view) => {
                view.focus()
                requestAnimationFrame(() => openDocLinkPicker(view))
              })
            }
          >
            <IconLink width={13} height={13} className="text-accent" />
            <span>双链</span>
          </button>
          <button
            type="button"
            title="二级标题"
            aria-label="二级标题"
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-md px-2.5 text-[12px] font-medium text-ink-2 hover:bg-hover active:bg-active"
            onClick={() => runEditorAction((view) => convertBlock(view, 'h2'))}
          >
            <IconHeading2 width={15} height={15} />
          </button>
          <button
            type="button"
            title="待办清单"
            aria-label="待办清单"
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-md px-2.5 text-[12px] font-medium text-ink-2 hover:bg-hover active:bg-active"
            onClick={() => runEditorAction((view) => convertBlock(view, 'task'))}
          >
            <IconCheckSquare width={15} height={15} />
          </button>
          <button
            type="button"
            title="无序列表"
            aria-label="无序列表"
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-md px-2.5 text-[12px] font-medium text-ink-2 hover:bg-hover active:bg-active"
            onClick={() => runEditorAction((view) => convertBlock(view, 'bullet'))}
          >
            <IconListBullet width={15} height={15} />
          </button>
          <button
            type="button"
            title="提示块"
            aria-label="插入提示块"
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-md px-2.5 text-[12px] font-medium text-ink-2 hover:bg-hover active:bg-active"
            onClick={() => runEditorAction((view) => convertBlock(view, 'callout-INFO'))}
          >
            <IconInfo width={15} height={15} />
          </button>
          <button
            type="button"
            title="上传图片"
            aria-label="上传图片"
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-md px-2.5 text-[12px] font-medium text-ink-2 hover:bg-hover active:bg-active"
            onClick={uploadMobileImages}
          >
            <IconImage width={15} height={15} />
          </button>
          <span className="mx-0.5 h-4 w-px shrink-0 bg-line-subtle" />
          <button
            type="button"
            title="撤销"
            aria-label="撤销"
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-md px-2 text-ink-2 active:bg-active"
            onClick={() =>
              runEditorAction((view) => {
                undo(view.state, view.dispatch)
                view.focus()
              })
            }
          >
            <IconUndo2 width={15} height={15} />
          </button>
          <button
            type="button"
            title="重做"
            aria-label="重做"
            className="inline-flex h-8 shrink-0 items-center justify-center rounded-md px-2 text-ink-2 active:bg-active"
            onClick={() =>
              runEditorAction((view) => {
                redo(view.state, view.dispatch)
                view.focus()
              })
            }
          >
            <IconRedo2 width={15} height={15} />
          </button>
        </div>
      )}
      {drawing !== null &&
        (() => {
          const Modal = MODALS[drawing.kind]
          return (
            <Suspense fallback={null}>
              <Modal
                content={drawing.content}
                onSave={(c: string) => {
                  saveDrawing(drawing.kind, drawing.content, c)
                  // later saves from the same modal (draw.io keeps its window open) must find the updated block
                  setDrawing((d) => (d ? { ...d, content: c } : d))
                }}
                onClose={() => {
                  setDrawing(null)
                  // focus after the modal has unmounted and the page scrollbar is back,
                  // so the caret is measured against the final layout
                  requestAnimationFrame(() => crepeRef.current?.editor.action((ctx) => ctx.get(editorViewCtx).focus()))
                }}
              />
            </Suspense>
          )
        })()}
    </>
  )
}
