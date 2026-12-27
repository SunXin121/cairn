// Headless Milkdown + Pure React 19 WYSIWYG Editor (`Editor v2`).
// Eliminates `@milkdown/crepe` and bundled Vue 3 completely while preserving 100% of Cairn's
// Markdown extensions, progressive long-doc loading, and keyboard ergonomics.

import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import '@milkdown/prose/view/style/prosemirror.css'
import '@milkdown/prose/tables/style/tables.css'
import '@milkdown/prose/gapcursor/style/gapcursor.css'
import type { Ctx } from '@milkdown/ctx'
import {
  defaultValueCtx,
  Editor as MilkdownEditor,
  editorViewCtx,
  editorViewOptionsCtx,
  parserCtx,
  rootCtx,
  serializerCtx,
} from '@milkdown/core'
import { clipboard } from '@milkdown/plugin-clipboard'
import { cursor } from '@milkdown/plugin-cursor'
import { history } from '@milkdown/plugin-history'
import { indent } from '@milkdown/plugin-indent'
import { listener, listenerCtx } from '@milkdown/plugin-listener'
import { trailing, trailingConfig } from '@milkdown/plugin-trailing'
import { upload, uploadConfig, type Uploader } from '@milkdown/plugin-upload'
import { commonmark } from '@milkdown/preset-commonmark'
import { gfm } from '@milkdown/preset-gfm'
import { redo, undo } from '@milkdown/prose/history'
import type { Node as PMNode } from '@milkdown/prose/model'
import { Plugin, PluginKey, TextSelection, type Transaction } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'
import { $prose, $remark } from '@milkdown/utils'
import remarkCjkFriendly from 'remark-cjk-friendly'
import { toast } from '../components/dialog'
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
import { emitAppEvent, onAppEvent } from '../events'
import { convertBlock, insertUploadedFiles, pickFiles, uploadWithToast } from './blockConversions'
import BlockHandle from './BlockHandle'
import BubbleToolbar from './BubbleToolbar'
import { calloutPlugin, normalizeCalloutMarkdown } from './callout'
import { codeBlockViewPlugin } from './codeBlockView'
import { detailsPlugins } from './details'
import { docLinkTrigger, followRename, nodeLinkPath, openDocLinkPicker } from './docLinks'
import { htmlCompatPlugins } from './htmlCompat'
import { htmlImagesRemark } from './htmlImages'
import { imageAndAttachmentPlugins } from './imageBlock'
import { imageRatioRemark } from './imageRatio'
import { proseBlockIndexAtPos } from './lineSync'
import { mathPlugins } from './math'
import { placeholderPlugin } from './placeholder'
import { previewBlockKeys } from './previewBlocks'
import { isDrawingKind, type DrawingKind } from './previews'
import { PROGRESSIVE_MIN, splitMarkdown } from './progressive'
import SlashMenu, { detectSlashTrigger, type SlashTriggerState } from './SlashMenu'
import { softBreakPlugins } from './softBreak'
import { taskListPlugin } from './taskList'

const ExcalidrawModal = lazy(() => import('./ExcalidrawModal'))
const DrawioModal = lazy(() => import('./DrawioModal'))

const MODALS = { excalidraw: ExcalidrawModal, drawio: DrawioModal }

interface MdNode {
  type: string
  value?: unknown
  children?: MdNode[]
}

function fillChildren(node: MdNode) {
  if (node.children) node.children.forEach(fillChildren)
  else if (node.value === undefined && node.type === 'tableCell') node.children = []
  return node
}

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

const LARGE_DOC = 50_000

export interface EditorHandle {
  getMarkdown: () => string
  getActiveBlockIndex: () => number
  scrollToBlockIndex: (blockIndex: number) => void
  isEmpty?: () => boolean
}

interface Props {
  value: string
  readonly?: boolean
  compact?: boolean
  initialBlockIndex?: number
  onChange?: (getMarkdown: () => string) => void
  onReady?: (h: EditorHandle) => void
}

export default function Editor({ value, readonly, compact, initialBlockIndex, onChange, onReady }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<MilkdownEditor | null>(null)
  const [liveView, setLiveView] = useState<EditorView | null>(null)
  const [liveCtx, setLiveCtx] = useState<Ctx | null>(null)
  const [slashTrigger, setSlashTrigger] = useState<SlashTriggerState | null>(null)
  const [selectionTick, setSelectionTick] = useState(0)
  const [drawing, setDrawing] = useState<{ kind: DrawingKind; content: string } | null>(null)

  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => {
    const root = rootRef.current!
    let destroyed = false

    const pending = value.length >= PROGRESSIVE_MIN ? splitMarkdown(value) : [value]
    const head = pending.shift()!
    let edited = false
    let unreported = false

    let hadNonEmptySelection = false
    const syncEditorOverlays = (v: EditorView | null | undefined) => {
      if (!v || v.isDestroyed || !v.state?.selection) return
      const nextSlash = detectSlashTrigger(v)
      setSlashTrigger((prev) => {
        if (!prev && !nextSlash) return null
        if (
          prev &&
          nextSlash &&
          prev.slashPos === nextSlash.slashPos &&
          prev.query === nextSlash.query &&
          Math.abs(prev.rect.left - nextSlash.rect.left) < 0.5 &&
          Math.abs(prev.rect.top - nextSlash.rect.top) < 0.5
        ) {
          return prev
        }
        return nextSlash
      })
      const hasRangeSelection = !v.state.selection.empty
      if (hasRangeSelection || hadNonEmptySelection) {
        hadNonEmptySelection = hasRangeSelection
        setSelectionTick((n) => n + 1)
      }
    }

    const tailKey = new PluginKey<number>('qj-progressive-tail')
    const progressiveTailPlugin = $prose(
      () =>
        new Plugin<number>({
          key: tailKey,
          state: {
            init: (_, state) => state.doc.content.size,
            apply: (tr, pos) => {
              const set = tr.getMeta(tailKey) as number | undefined
              const rootTr = (tr.getMeta('appendedTransaction') as Transaction | undefined) ?? tr
              if (tr.docChanged && tr.getMeta('addToHistory') !== false && rootTr.getMeta(tailKey) === undefined) {
                edited = unreported = true
              }
              return set ?? tr.mapping.map(pos, -1)
            },
          },
          view: () => ({
            update: (view) => {
              if (!destroyed && !readonly) {
                syncEditorOverlays(view)
              }
            },
          }),
        }),
    )
    let cachedDoc: PMNode | null = null
    let cachedMd = value

    const uploader: Uploader = async (files, schema) => {
      const list = Array.from(files)
      const nodes: PMNode[] = []
      for (const file of list) {
        try {
          const att = await uploadWithToast(file)
          if (file.type.startsWith('image/')) {
            if (schema.nodes['image-block']) {
              nodes.push(schema.nodes['image-block'].create({ src: att.url, caption: '', ratio: 1 }))
            } else {
              nodes.push(schema.nodes.image.create({ src: att.url, alt: file.name }))
            }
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

    const mk = MilkdownEditor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root)
        ctx.set(defaultValueCtx, head)
        ctx.update(editorViewOptionsCtx, (prev) => ({
          ...prev,
          editable: () => !readonly,
        }))
        ctx.update(trailingConfig.key, (prev) => ({
          ...prev,
          shouldAppend: (node, state) => !pending.length && prev.shouldAppend(node, state),
        }))
        ctx.update(uploadConfig.key, (prev) => ({
          ...prev,
          uploader,
          enableHtmlFileUploader: false,
        }))
        ctx.get(listenerCtx).updated(() => {
          if (!unreported) return
          unreported = false
          onChangeRef.current?.(getMarkdown)
        })
      })
      .use(commonmark)
      .use(gfm)
      .use(history)
      .use(listener)
      .use(clipboard)
      .use(cursor)
      .use(indent)
      .use(trailing)
      .use(upload)
      .use(cjkFriendlyRemark)
      .use(mathPlugins)
      .use(detailsPlugins)
      .use(imageAndAttachmentPlugins)
      .use(htmlImagesRemark)
      .use(htmlCompatPlugins)
      .use(softBreakPlugins)
      .use(imageRatioRemark)
      .use(calloutPlugin)
      .use(taskListPlugin)
      .use(placeholderPlugin)
      .use(codeBlockViewPlugin)
      .use(previewBlockKeys)
      .use(docLinkTrigger)
      .use(progressiveTailPlugin)

    let pieceTimer = 0
    const appendPiece = (view: EditorView) => {
      const parse = mk.ctx.get(parserCtx)
      const doc = parse(pending.shift()!)
      const pos = tailKey.getState(view.state)!
      const tr = view.state.tr.insert(pos, doc.content)
      view.dispatch(tr.setMeta(tailKey, pos + doc.content.size).setMeta('addToHistory', false))
    }
    const loaded = (view: EditorView) => {
      if (!edited) {
        cachedDoc = view.state.doc
        cachedMd = value
      }
    }
    const loadNextPiece = () => {
      pieceTimer = 0
      if (destroyed || !pending.length) return
      const view = mk.ctx.get(editorViewCtx)
      if (view.isDestroyed) return
      appendPiece(view)
      if (pending.length) pieceTimer = window.setTimeout(loadNextPiece, 0)
      else loaded(view)
    }
    const flushPending = () => {
      if (!pending.length) return
      let view: EditorView
      try {
        view = mk.ctx.get(editorViewCtx)
      } catch {
        return
      }
      if (view.isDestroyed) return
      clearTimeout(pieceTimer)
      pieceTimer = 0
      while (pending.length) appendPiece(view)
      loaded(view)
    }

    const serializeDoc = (): string => {
      const view = mk.ctx.get(editorViewCtx)
      const serializer = mk.ctx.get(serializerCtx)
      return normalizeCalloutMarkdown(serializer(view.state.doc))
    }

    const getMarkdown = (): string => {
      flushPending()
      let doc: PMNode
      try {
        doc = mk.ctx.get(editorViewCtx).state.doc
      } catch {
        return cachedMd
      }
      if (pending.length) {
        return edited ? serializeDoc().replace(/\n*$/, '\n\n') + pending.join('') : value
      }
      if (doc !== cachedDoc) {
        cachedMd = serializeDoc()
        cachedDoc = doc
      }
      return cachedMd
    }

    const getActiveBlockIndex = (): number => {
      try {
        const view = mk.ctx.get(editorViewCtx)
        return proseBlockIndexAtPos(view.state.doc, view.state.selection.from)
      } catch {
        return 0
      }
    }

    const scrollToBlockIndex = (blockIndex: number) => {
      flushPending()
      try {
        const view = mk.ctx.get(editorViewCtx)
        const doc = view.state.doc
        if (doc.childCount === 0) return
        const idx = Math.max(0, Math.min(doc.childCount - 1, blockIndex))
        let pos = 0
        for (let i = 0; i < idx; i++) pos += doc.child(i).nodeSize
        const dom = view.nodeDOM(pos) as HTMLElement | null
        if (dom && typeof dom.scrollIntoView === 'function') {
          dom.scrollIntoView({ block: 'center' })
        }
        if (view.editable) {
          const targetChild = doc.child(idx)
          if (targetChild.isTextblock) {
            view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, pos + 1)))
          }
        }
      } catch {
        /* ignore */
      }
    }

    const isEmpty = (): boolean => {
      if (pending.length > 0) return false
      try {
        const doc = mk.ctx.get(editorViewCtx).state.doc
        if (doc.childCount === 0) return true
        if (doc.childCount > 1) return false
        const first = doc.firstChild!
        return first.isTextblock && first.content.size === 0
      } catch {
        return !cachedMd.trim()
      }
    }

    const created = mk.create().then(() => {
      if (destroyed) return
      editorRef.current = mk
      const view = mk.ctx.get(editorViewCtx)
      cachedDoc = view.state.doc
      setLiveView(view)
      setLiveCtx(mk.ctx)
      if (pending.length) pieceTimer = window.setTimeout(loadNextPiece, 8)
      if (typeof initialBlockIndex === 'number' && initialBlockIndex > 0) {
        requestAnimationFrame(() => scrollToBlockIndex(initialBlockIndex))
      }
      onReady?.({ getMarkdown, getActiveBlockIndex, scrollToBlockIndex, isEmpty })
    })

    // Only synchronously flush progressive tail chunks on whole-document operations (`beforeprint`,
    // `Ctrl/Cmd+A` select-all, or jumping to `End`); navigation, modifier keys, and typing inside
    // the already-loaded prefix stay non-blocking (`getMarkdown` stitches `serializeDoc() + pending`).
    const onFlushKeyDown = (e: KeyboardEvent) => {
      if (!pending.length) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        flushPending()
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'End') {
        flushPending()
      }
    }
    const offFlush = pending.length ? onAppEvent('qj-editor-flush', flushPending) : () => {}
    if (pending.length) {
      window.addEventListener('beforeprint', flushPending, true)
      window.addEventListener('keydown', onFlushKeyDown, true)
    }

    const onEditDrawing = (e: Event) => {
      if (readonly) return
      const detail = (e as CustomEvent<{ kind: DrawingKind; content: string }>).detail
      if (detail && isDrawingKind(detail.kind)) {
        setDrawing({ kind: detail.kind, content: detail.content })
      }
    }
    root.addEventListener('qj-edit-drawing', onEditDrawing)

    const onClick = (e: MouseEvent) => {
      const inSecondary = Boolean((e.target as Element).closest?.('[data-split-secondary]'))
      const nav = (e.target as Element).closest?.('a[data-qj-nav]')
      if (nav) {
        e.preventDefault()
        const href = nav.getAttribute('href')
        if (href) {
          if (e.altKey || inSecondary) emitAppEvent('qj-split-open', href)
          else emitAppEvent('qj-nav', href)
        }
        return
      }
      if (readonly) return
      const a = (e.target as Element).closest?.('a[href]')
      const path = a && !e.shiftKey ? nodeLinkPath(a.getAttribute('href')) : null
      if (path) {
        e.preventDefault()
        if (e.ctrlKey || e.metaKey) window.open(path, '_blank')
        else if (e.altKey || inSecondary) emitAppEvent('qj-split-open', path)
        else emitAppEvent('qj-nav', path)
      }
    }
    root.addEventListener('click', onClick)

    const offRenamed = onAppEvent('qj-node-renamed', (detail) => {
      if (readonly || destroyed) return
      created.then(() => {
        if (destroyed) return
        flushPending()
        mk.action((ctx) => followRename(ctx.get(editorViewCtx), detail))
      })
    })

    return () => {
      destroyed = true
      clearTimeout(pieceTimer)
      window.removeEventListener('beforeprint', flushPending, true)
      window.removeEventListener('keydown', onFlushKeyDown, true)
      offFlush()
      root.removeEventListener('qj-edit-drawing', onEditDrawing)
      root.removeEventListener('click', onClick)
      offRenamed()
      editorRef.current = null
      setLiveView(null)
      setLiveCtx(null)
      setSlashTrigger(null)
      created.finally(() => mk.destroy())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const saveDrawing = (kind: DrawingKind, oldContent: string, newContent: string) => {
    const ed = editorRef.current
    if (!ed) return
    ed.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      let target = -1
      let size = 0
      view.state.doc.descendants((node, pos) => {
        if (target >= 0) return false
        if (node.type.name === 'code_block' && String(node.attrs.language ?? '').toLowerCase() === kind && node.textContent === oldContent) {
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
    const ed = editorRef.current
    if (!ed || readonly) return
    ed.action((ctx) => {
      const view = ctx.get(editorViewCtx)
      fn(view, ctx)
    })
  }

  const uploadMobileImages = async () => {
    if (!liveView || readonly) return
    const files = await pickFiles('image/*')
    await insertUploadedFiles(liveView, files)
  }

  return (
    <>
      <div ref={wrapRef} className="relative">
        {!readonly && <BlockHandle view={liveView} containerRef={wrapRef} />}
        <div
          ref={rootRef}
          className={
            'ink-editor' +
            (readonly ? ' readonly' : '') +
            (compact ? ' compact' : '') +
            (value.length >= LARGE_DOC ? ' large' : '')
          }
        />
      </div>

      {!readonly && (
        <>
          <SlashMenu
            trigger={slashTrigger}
            view={liveView}
            ctx={liveCtx}
            onClose={() => setSlashTrigger(null)}
            onOpenDrawing={(kind, content) => setDrawing({ kind, content })}
          />
          <BubbleToolbar view={liveView} selectionTick={selectionTick} />
        </>
      )}

      {!readonly && (
        <div
          role="toolbar"
          aria-label="移动端快捷排版栏"
          className="qj-mobile-quickbar no-scrollbar sticky bottom-[calc(10px+var(--safe-b))] z-20 mx-auto mt-6 flex w-fit max-w-full items-center gap-0.5 overflow-x-auto rounded-2xl border border-(--glass-border,var(--border-default)) bg-[color-mix(in_oklab,var(--bg-overlay)_94%,transparent)] p-1 shadow-pop backdrop-blur-2xl backdrop-saturate-180 transition-opacity duration-150 md:hidden"
          onMouseDown={(e) => e.preventDefault()}
        >
          <button
            type="button"
            title="插入块 (/)"
            aria-label="插入块 (/)"
            className="inline-flex size-8.5 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent transition-transform active:scale-92"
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
            <IconSlash width={15} height={15} />
          </button>
          <button
            type="button"
            title="关联文档双链 [["
            aria-label="关联文档双链 [["
            className="inline-flex size-8.5 shrink-0 items-center justify-center rounded-xl text-ink-2 hover:bg-hover active:scale-92 active:bg-active"
            onClick={() =>
              runEditorAction((view) => {
                view.focus()
                requestAnimationFrame(() => openDocLinkPicker(view))
              })
            }
          >
            <IconLink width={15} height={15} />
          </button>
          <button
            type="button"
            title="二级标题"
            aria-label="二级标题"
            className="inline-flex size-8.5 shrink-0 items-center justify-center rounded-xl text-ink-2 hover:bg-hover active:scale-92 active:bg-active"
            onClick={() => runEditorAction((view) => convertBlock(view, 'h2'))}
          >
            <IconHeading2 width={15} height={15} />
          </button>
          <button
            type="button"
            title="待办清单"
            aria-label="待办清单"
            className="inline-flex size-8.5 shrink-0 items-center justify-center rounded-xl text-ink-2 hover:bg-hover active:scale-92 active:bg-active"
            onClick={() => runEditorAction((view) => convertBlock(view, 'task'))}
          >
            <IconCheckSquare width={15} height={15} />
          </button>
          <button
            type="button"
            title="无序列表"
            aria-label="无序列表"
            className="inline-flex size-8.5 shrink-0 items-center justify-center rounded-xl text-ink-2 hover:bg-hover active:scale-92 active:bg-active"
            onClick={() => runEditorAction((view) => convertBlock(view, 'bullet'))}
          >
            <IconListBullet width={15} height={15} />
          </button>
          <button
            type="button"
            title="插入提示块"
            aria-label="插入提示块"
            className="inline-flex size-8.5 shrink-0 items-center justify-center rounded-xl text-ink-2 hover:bg-hover active:scale-92 active:bg-active"
            onClick={() => runEditorAction((view) => convertBlock(view, 'callout-INFO'))}
          >
            <IconInfo width={15} height={15} />
          </button>
          <button
            type="button"
            title="上传图片"
            aria-label="上传图片"
            className="inline-flex size-8.5 shrink-0 items-center justify-center rounded-xl text-ink-2 hover:bg-hover active:scale-92 active:bg-active"
            onClick={uploadMobileImages}
          >
            <IconImage width={15} height={15} />
          </button>
          <span className="mx-0.5 h-4 w-px shrink-0 bg-line-subtle" aria-hidden="true" />
          <button
            type="button"
            title="撤销"
            aria-label="撤销"
            className="inline-flex size-8.5 shrink-0 items-center justify-center rounded-xl text-ink-2 hover:bg-hover active:scale-92 active:bg-active"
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
            className="inline-flex size-8.5 shrink-0 items-center justify-center rounded-xl text-ink-2 hover:bg-hover active:scale-92 active:bg-active"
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
                  setDrawing((d) => (d ? { ...d, content: c } : d))
                }}
                onClose={() => {
                  setDrawing(null)
                  requestAnimationFrame(() => editorRef.current?.action((ctx) => ctx.get(editorViewCtx).focus()))
                }}
              />
            </Suspense>
          )
        })()}
    </>
  )
}
