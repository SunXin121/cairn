// Text diagram blocks (文本绘图): ```mermaid code blocks get their own node view
// with code on the left and a live preview on the right while editing, and only the
// rendered diagram otherwise.
//
// It extends Milkdown's CodeMirrorBlock so the CodeMirror <-> ProseMirror syncing, keymaps
// and lazy (on-screen only) CodeMirror setup are reused; only the UI around it is replaced.
// The markdown stays a plain fenced code block.

import type { LanguageDescription, LanguageSupport } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { defaultValueCtx, nodeViewCtx, SchemaReady } from '@milkdown/kit/core'
import { CodeMirrorBlock, codeBlockConfig } from '@milkdown/kit/component/code-block'
import { codeBlockSchema } from '@milkdown/kit/preset/commonmark'
import type { Node as PMNode } from '@milkdown/kit/prose/model'
import { TextSelection } from '@milkdown/kit/prose/state'
import type { EditorView, NodeViewConstructor } from '@milkdown/kit/prose/view'
import { $viewAsync } from '@milkdown/kit/utils'
import DOMPurify from 'dompurify'
import './textDiagram.css'
import { toast } from '../components/dialog'
import { withLangInput } from './langInput'
import { deleteBlockAt, isPreviewBlock } from './previewBlocks'
import { renderTextDiagram, textDiagramLang, warmTextDiagram, type TextDiagramLang } from './previews'
import { diagramSize, rememberDiagramSize } from './sizeMemo'

// Same sanitising as Milkdown's own preview panel (SVG with foreignObject labels).
const purify = DOMPurify()
purify.addHook('uponSanitizeElement', (node, data) => {
  if (data.tagName === 'foreignobject' && node.parentElement?.namespaceURI !== 'http://www.w3.org/2000/svg') {
    node.parentNode?.removeChild(node)
  }
})
const sanitize = (html: string) =>
  purify.sanitize(html, { ADD_TAGS: ['foreignObject'], ADD_ATTR: ['xmlns'], HTML_INTEGRATION_POINTS: { foreignobject: true } })

/** CodeMirrorBlock declares its internals private; we extend it untyped. */
const Base = CodeMirrorBlock as unknown as new (...args: any[]) => any

/** No CodeMirror language support for mermaid: plain text editing. */
const noLanguages = { getAll: () => [], load: () => Promise.resolve(undefined) }

const RENDER_DELAY = 250

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const e = document.createElement(tag)
  e.className = className
  if (text) e.textContent = text
  return e
}

class TextDiagramView extends Base {
  declare dom: HTMLElement
  declare node: PMNode
  declare view: EditorView
  declare getPos: () => number | undefined

  private editing = false
  private ui: {
    code: HTMLElement
    preview: HTMLElement
    error: HTMLElement
    toggle: HTMLButtonElement
  } | null = null
  /** last successfully rendered diagram, kept on screen while the code has a syntax error */
  private lastHtml = ''
  /** what lastHtml was rendered from: language + code */
  private lastHtmlKey = ''
  private renderedKey = ''
  private renderSeq = 0
  private renderTimer: ReturnType<typeof setTimeout> | null = null

  constructor(node: PMNode, view: EditorView, getPos: () => number | undefined, config: any, watchConfig: any) {
    super(node, view, getPos, noLanguages, config, watchConfig)
    this.dom.classList.add('ink-textdiagram')
    // replaces the Vue app the base class would mount around CodeMirror
    this.createApp = () => ({ mount: () => this.mountUI(), unmount: () => this.unmountUI() })
    this.dom.addEventListener('focusout', this.onFocusOut)
  }

  get lang(): TextDiagramLang {
    return textDiagramLang(this.node.attrs.language) ?? 'mermaid'
  }

  /** Shown until the block scrolls into view (and again after it left the screen for a while). */
  renderPlaceholder() {
    const ph = el('div', 'milkdown-code-block-placeholder ink-textdiagram-placeholder')
    if (this.lastHtml) ph.innerHTML = this.lastHtml
    else ph.appendChild(el('pre', '', this.node.textContent))
    this.dom.appendChild(ph)
  }

  private mountUI() {
    const bar = el('div', 'td-toolbar')
    const badge = el('span', 'td-badge', 'Mermaid 图表')
    const copy = el('button', 'td-btn', '复制代码')
    copy.type = 'button'
    copy.onclick = () =>
      navigator.clipboard.writeText(this.node.textContent).then(
        () => toast('已复制'),
        () => toast('复制失败'),
      )
    // class names shared with regular code blocks: insertCodeBlock() uses them to open new blocks
    const toggle = el('button', 'td-btn primary preview-toggle-button', '完成')
    toggle.type = 'button'
    toggle.onclick = () => this.setEditing(!this.editing, true)
    const del = el('button', 'td-btn danger', '删除')
    del.type = 'button'
    del.title = '删除这个 Mermaid 图表'
    del.onclick = () => this.deleteBlock()
    bar.append(badge, el('span', 'td-spacer'), copy, del, toggle)
    // keep focus in CodeMirror while using the toolbar (Safari does not focus buttons at all)
    bar.addEventListener('mousedown', (e) => e.preventDefault())

    const body = el('div', 'td-body')
    const code = el('div', 'td-code codemirror-host')
    code.appendChild(this.cm.dom)
    this.cm.dom.addEventListener('keydown', this.onCodeKeydown, true)
    const pane = el('div', 'td-preview')
    const preview = el('div', 'td-preview-content')
    const error = el('div', 'td-error')
    pane.append(preview, error)
    pane.addEventListener('mousedown', (e) => {
      if (this.editing) e.preventDefault() // clicking the preview must not end editing
    })
    pane.addEventListener('click', () => {
      if (!this.editing && this.view.editable) this.setEditing(true, true)
    })
    body.append(code, pane)
    this.dom.append(bar, body)

    this.ui = { code, preview, error, toggle }
    this.renderedKey = ''
    this.applyMode()
    this.refresh(true)
  }

  private unmountUI() {
    this.cm.dom.removeEventListener('keydown', this.onCodeKeydown, true)
    this.ui = null
    if (this.renderTimer) clearTimeout(this.renderTimer)
    this.renderTimer = null
    this.dom.replaceChildren()
  }

  private setEditing(on: boolean, focus = false) {
    if (on && !this.view.editable) return
    if (this.editing !== on) {
      this.editing = on
      this.applyMode()
    }
    if (on && focus) requestAnimationFrame(() => this.cm?.focus())
  }

  private applyMode() {
    this.dom.classList.toggle('editing', this.editing)
    this.ui?.code.classList.toggle('hidden', !this.editing)
    if (this.ui) this.ui.toggle.textContent = this.editing ? '完成' : '编辑'
    this.showPreview()
  }

  /** Leave edit mode once focus has really left the block (not just the window). */
  private onFocusOut = () => {
    setTimeout(() => {
      if (!this.editing || !document.hasFocus()) return
      if (this.dom.contains(document.activeElement)) return
      this.setEditing(false)
    })
  }

  /** Esc: stop editing and put the caret right below the block. */
  private onCodeKeydown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return
    // let CodeMirror close its own popups first
    if (this.cm.dom.querySelector('.cm-tooltip-autocomplete, .cm-search')) return
    e.preventDefault()
    e.stopPropagation()
    this.setEditing(false)
    const pos = this.getPos()
    if (pos == null) return
    // the caret goes into the paragraph below; another code block would just open up again
    const { state } = this.view
    const after = pos + this.node.nodeSize
    const tr = state.tr
    if (state.doc.resolve(after).nodeAfter?.type.name !== 'paragraph') tr.insert(after, state.schema.nodes.paragraph.create())
    this.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, after + 1)).scrollIntoView())
    this.view.focus()
  }

  private deleteBlock() {
    const pos = this.getPos()
    if (pos == null || !this.view.editable) return
    this.view.dispatch(deleteBlockAt(this.view.state.tr, pos, this.node, true).scrollIntoView())
    this.view.focus()
  }

  /** Re-render the preview when code changed (debounced while typing). */
  private refresh(immediate = false) {
    if (!this.ui) return
    const key = this.lang + '\n' + this.node.textContent
    if (key === this.renderedKey) return
    this.renderedKey = key
    if (this.renderTimer) clearTimeout(this.renderTimer)
    const run = () => {
      this.renderTimer = null
      this.render()
    }
    if (immediate) run()
    else this.renderTimer = setTimeout(run, RENDER_DELAY)
  }

  private render() {
    const lang = this.lang
    const code = this.node.textContent
    const seq = ++this.renderSeq
    if (!code.trim()) {
      this.lastHtml = ''
      this.showPreview()
      return
    }
    renderTextDiagram(lang, code).then(
      (html) => {
        if (seq !== this.renderSeq) return
        this.lastHtml = sanitize(html)
        this.lastHtmlKey = lang + '\n' + code
        this.showPreview()
      },
      (e: Error & { title?: string }) => {
        if (seq !== this.renderSeq) return
        this.showPreview(e.title ?? 'Mermaid 语法错误', e.message)
      },
    )
  }

  private showPreview(errorTitle?: string, errorMsg?: string) {
    const ui = this.ui
    if (!ui) return
    const empty = !this.node.textContent.trim()
    if (empty) {
      ui.preview.innerHTML = ''
      ui.preview.appendChild(
        el(
          'div',
          'ink-preview-hint',
          this.editing ? '在左侧输入 Mermaid 代码' : '空白 Mermaid 图表 · 点击编辑',
        ),
      )
    } else if (this.lastHtml) {
      if (ui.preview.innerHTML !== this.lastHtml) ui.preview.innerHTML = this.lastHtml
    } else if (!errorTitle) {
      ui.preview.innerHTML = '<div class="ink-preview-hint">渲染中…</div>'
    } else {
      ui.preview.innerHTML = ''
    }
    ui.error.replaceChildren()
    // a diagram still rendering keeps the height it had last time, so the page does not
    // jump when it arrives; a rendered one is remembered for next time
    const key = this.lang + '\n' + this.node.textContent
    ui.preview.style.minHeight = ''
    if (!this.editing && !empty && !errorTitle) {
      if (this.lastHtml) {
        if (this.lastHtmlKey === key) {
          const r = ui.preview.getBoundingClientRect()
          rememberDiagramSize(key, r.width, r.height)
        }
      } else {
        const s = diagramSize(key)
        if (s) ui.preview.style.minHeight = `${s.height}px`
      }
    }
    if (errorTitle && !empty) {
      ui.error.append(el('strong', '', errorTitle), el('pre', '', errorMsg))
    }
    ui.error.hidden = !errorTitle || empty
    this.dom.classList.toggle('has-error', !!errorTitle && !empty)
  }

  update(node: PMNode) {
    // turning into an ordinary code block (or another node) needs the regular view
    if (node.type !== this.node.type || !textDiagramLang(node.attrs.language)) return false
    const ok = super.update(node)
    if (!this.view.editable && this.editing) this.setEditing(false)
    this.refresh()
    return ok
  }

  // The cursor moving into the block (arrow keys) opens the code editor.
  setSelection(anchor: number, head: number) {
    this.setEditing(true)
    super.setSelection(anchor, head)
  }

  // A node selection (Backspace from the paragraph below, the block handle, ...) only
  // highlights the block and keeps focus in the document, so Backspace / Delete removes it.
  // The base class would focus CodeMirror here and swallow those keys.
  selectNode() {
    this.selected.value = true
  }

  destroy() {
    this.dom.removeEventListener('focusout', this.onFocusOut)
    if (this.renderTimer) clearTimeout(this.renderTimer)
    super.destroy()
  }
}

// Milkdown's code-block view starts as a bare <pre> and builds CodeMirror (line numbers,
// highlighting) and its tool row (language, copy) only once an IntersectionObserver reports
// it near the screen. The observer reports after the frame is painted, so a block that
// comes into view at once (opening a document, jumping there from the outline or a search,
// a fast scroll) would be painted bare for a frame, then grow its tool row. Blocks are
// built here instead: when created and on every scroll, both of which run before the
// browser paints, and the ones a screen or two away while the page is idle, so scrolling
// there does not have to build them. The observer stays in charge of tearing far-off
// blocks down, later than it would (a block rebuilt costs more than one kept).
type LazyView = { dom: HTMLElement; node: PMNode; cm?: unknown; initialized?: boolean; initializeCodeMirror?: () => void; destroy?: () => void }
const NEAR = 200 // px around the viewport, as Milkdown's observer
/** screens above and below the viewport built while the page is idle */
const AHEAD = 2
;(CodeMirrorBlock as unknown as { TEARDOWN_DELAY: number }).TEARDOWN_DELAY = 30_000
const lazyViews = new Set<LazyView>()
let checkQueued = false
let idleQueued = false

function scheduleIdleBuild() {
  if (idleQueued || typeof requestIdleCallback !== 'function') return
  idleQueued = true
  requestIdleCallback(buildAhead)
}

/** Build the blocks near the viewport, nearest first, in idle time only. */
function buildAhead(deadline: IdleDeadline) {
  idleQueued = false
  const h = window.innerHeight
  const due: [number, LazyView][] = []
  for (const nv of lazyViews) {
    if (nv.initialized || !nv.dom.isConnected) continue
    const r = nv.dom.getBoundingClientRect()
    if (!r.width && !r.height) continue
    const dist = r.bottom < 0 ? -r.bottom : Math.max(0, r.top - h)
    if (dist < AHEAD * h) due.push([dist, nv])
  }
  due.sort((a, b) => a[0] - b[0])
  for (const [, nv] of due) {
    if (deadline.timeRemaining() < 5) return scheduleIdleBuild()
    nv.initializeCodeMirror!()
  }
}

function buildNearViewport() {
  checkQueued = false
  const h = window.innerHeight
  const due: LazyView[] = []
  // measure all first (one layout), then build
  for (const nv of lazyViews) {
    if (nv.initialized || !nv.dom.isConnected) continue
    const r = nv.dom.getBoundingClientRect()
    if ((r.width > 0 || r.height > 0) && r.bottom > -NEAR && r.top < h + NEAR) due.push(nv)
  }
  for (const nv of due) nv.initializeCodeMirror!()
  scheduleIdleBuild()
}

/** The parts of CodeMirror's (internal) DOM observer used by quietPageScroll. */
interface CmObserver {
  onScroll: (e: Event) => void
  scrollTargets: EventTarget[]
  win: Window
}
interface Cm {
  observer?: CmObserver
  scrollDOM: HTMLElement
  viewport: { from: number; to: number }
  state: { doc: { length: number } }
}

/**
 * Every CodeMirror listens to scrolling of the window and of each scrollable element around
 * it, and on every scroll event reads the layout and measures itself in place (not in an
 * animation frame). One editor per code block makes that dozens of forced layouts per scroll
 * event, each one undoing the last one's writes: scrolling past code stutters. A code block
 * grows with its content instead of scrolling, so the page scrolling only matters to one
 * that renders part of its lines (taller than the window plus CodeMirror's margin); the
 * others ignore it. Its own (horizontal) scrolling is handled as before, and entering or
 * leaving the screen is still reported by CodeMirror's IntersectionObserver.
 */
function quietPageScroll(view: Cm | undefined) {
  const obs = view?.observer
  if (!view || !obs || typeof obs.onScroll !== 'function' || !Array.isArray(obs.scrollTargets) || !obs.win) return
  const own = obs.onScroll
  const quiet = (e: Event) => {
    if (e.target === view.scrollDOM || view.viewport.from > 0 || view.viewport.to < view.state.doc.length) own(e)
  }
  // CodeMirror adds and removes the listener through this property, which now holds `quiet`
  obs.onScroll = quiet
  for (const t of [...obs.scrollTargets, obs.win]) {
    t.removeEventListener('scroll', own)
    t.addEventListener('scroll', quiet)
  }
}

/** The (private) language members of Milkdown's CodeMirrorBlock used by trackLazyView. */
interface LanguageMembers {
  languageConf?: { of: (ext: Extension) => Extension }
  languageName?: string
}

/** A loaded language for a fence name, looked up like Milkdown's LanguageLoader. */
type LoadedLanguage = (name: string) => LanguageSupport | undefined

function loadedLanguages(languages: readonly LanguageDescription[]): LoadedLanguage {
  const byAlias = new Map<string, LanguageDescription>()
  for (const l of languages) for (const a of l.alias) byAlias.set(a, l)
  return (name) => byAlias.get(name.toLowerCase())?.support
}

function trackLazyView(nv: LazyView, loaded?: LoadedLanguage) {
  if (typeof nv.initializeCodeMirror !== 'function') return
  // the observer of Milkdown's base class calls this through the instance as well
  const init = nv.initializeCodeMirror.bind(nv)
  nv.initializeCodeMirror = () => {
    if (nv.initialized) return
    // Milkdown creates CodeMirror without a language and adds it in a second update once
    // its loader's promise resolves. That update highlights the block again and reads the
    // DOM selection, which forces a layout of the whole page: one per block built. A
    // language already loaded goes into the first state instead (its compartment, so a
    // later language change reconfigures it as usual).
    const lm = nv as LazyView & LanguageMembers
    const name: string = nv.node.attrs.language ?? ''
    const support = loaded && name ? loaded(name) : undefined
    const conf = lm.languageConf
    if (support && conf && typeof conf.of === 'function') {
      lm.languageConf = { of: () => conf.of(support) }
      lm.languageName = name // the update Milkdown runs after creating CodeMirror sees nothing to do
    }
    try {
      init()
    } finally {
      if (conf) lm.languageConf = conf
    }
    quietPageScroll(nv.cm as Cm | undefined)
  }
  if (!lazyViews.size) {
    // capture: scrolling inside any container counts, not only the page
    window.addEventListener('scroll', buildNearViewport, { capture: true, passive: true })
    window.addEventListener('resize', buildNearViewport, { passive: true })
  }
  lazyViews.add(nv)
  const destroy = nv.destroy?.bind(nv)
  nv.destroy = () => {
    lazyViews.delete(nv)
    if (!lazyViews.size) {
      window.removeEventListener('scroll', buildNearViewport, { capture: true })
      window.removeEventListener('resize', buildNearViewport)
    }
    destroy?.()
  }
  // a microtask: by then ProseMirror has put the block's DOM in the page
  if (!checkQueued) {
    checkQueued = true
    queueMicrotask(buildNearViewport)
  }
}

/**
 * Takes over code_block node views: Mermaid blocks get TextDiagramView, everything
 * else goes to Crepe's stock view. Use after Crepe's CodeMirror feature has been added.
 */
const FENCE_LANG = /^ {0,3}(?:`{3,}|~{3,})[ \t]*([^\s`{]+)/gm

/**
 * A language's highlighting is loaded (a separate chunk) the first time a block uses it, so
 * that block would be painted plain and coloured a frame or more later. This starts loading
 * the languages a document uses before its editor is created and waits for them briefly:
 * usually long enough for the first paint to be highlighted, never long enough to hold the
 * document up on a slow connection.
 */
async function preloadLanguages(markdown: string, languages: readonly LanguageDescription[], wait = 120) {
  const names = new Set<string>()
  for (const m of markdown.matchAll(FENCE_LANG)) names.add(m[1].toLowerCase())
  const loads: Promise<unknown>[] = []
  for (const name of names) {
    const diagram = textDiagramLang(name)
    if (diagram) warmTextDiagram(diagram) // not waited for: much larger than a language
    const lang = languages.find((l) => l.alias.includes(name))
    if (lang && !lang.support) loads.push(lang.load().catch(() => {}))
  }
  if (loads.length) await Promise.race([Promise.all(loads), new Promise((r) => setTimeout(r, wait))])
}

export const textDiagramView = $viewAsync(codeBlockSchema.node, async (ctx) => {
  await ctx.wait(SchemaReady)
  // let the stock code-block view (registered synchronously after SchemaReady) land first
  await new Promise((r) => setTimeout(r))
  const stock = ctx.get(nodeViewCtx).find(([id]) => id === codeBlockSchema.node.id)?.[1]
  const config = ctx.use(codeBlockConfig.key)
  const watch = (w: (c: any) => unknown) => config.on(w)
  if (!stock) console.warn('textDiagramView: stock code-block view not found; code blocks lose highlighting')
  const initial = ctx.get(defaultValueCtx)
  if (typeof initial === 'string') await preloadLanguages(initial, config.get().languages ?? [])
  const loaded = loadedLanguages(config.get().languages ?? [])
  const factory: NodeViewConstructor = (node, view, getPos, decorations, innerDecorations) => {
    if (textDiagramLang(node.attrs.language)) {
      const tv = new TextDiagramView(node, view, getPos, config.get(), watch)
      trackLazyView(tv as any)
      return tv as any
    }
    const nv = stock
      ? stock(node, view, getPos, decorations, innerDecorations)
      : (new CodeMirrorBlock(node, view, getPos, noLanguages as any, config.get(), watch) as any)
    // a selected preview block (drawing, table embed, formula) keeps the keys in the
    // document so Backspace / Delete remove the block (see previewBlocks.ts); the stock
    // view would focus its hidden CodeMirror instead
    const selectNode = nv.selectNode?.bind(nv)
    nv.selectNode = () => {
      if (isPreviewBlock((nv as any).node)) (nv as any).selected.value = true
      else selectNode?.()
    }
    // the language is typed into / picked from an input instead of Crepe's button + popup
    const syncLang = withLangInput(nv as any, view)
    // a code block switched to mermaid is rebuilt as a text diagram
    const update = nv.update?.bind(nv)
    nv.update = (n: PMNode, ...rest: any[]) => {
      if (textDiagramLang(n.attrs.language)) return false
      const ok = update?.(n, ...(rest as [any, any])) ?? false
      if (ok) syncLang()
      return ok
    }
    trackLazyView(nv as any, loaded)
    return nv
  }
  return factory
})
