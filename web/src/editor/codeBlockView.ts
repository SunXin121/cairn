// Pure DOM + CodeMirror 6 NodeView for all `code_block` variants (ZERO Vue!).
//
// Handles 5 block modes in one unified headless NodeView:
// 1. `mermaid`: Rendered SVG card by default (with 0ms transaction-free theme hot-reload via
//    `onMermaidThemeRefresh`, hover `Mermaid` badge, `🔍 灯箱放大`, and `编辑` split CM6 + live SVG).
// 2. `excalidraw` | `drawio`: Rendered SVG preview card (`drawingPreviewElement`) with hover
//    `编辑画板`/`编辑流程图` (dispatches `qj-edit-drawing` custom event) and `🔍 灯箱放大`.
// 3. `latex` | `math` | `katex`: Rendered KaTeX display formula when collapsed; CM6 + live KaTeX
//    preview when editing.
// 4. `table`: Embedded Bitable view (`renderTableEmbed`) with hover `删除` in edit mode.
// 5. Standard code blocks: Viewport-lazy CM6 instance (`IntersectionObserver`) with `--syn-*`
//    CSS-var syntax highlighting (`cairnSyntaxHighlighting` + `cairnEditorChrome`), dynamic
//    language loading, searchable language picker input, and `复制` button.

import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { Compartment, EditorState as CMEditorState } from '@codemirror/state'
import { EditorView as CMEditorView, keymap as cmKeymap } from '@codemirror/view'
import { codeBlockSchema } from '@milkdown/preset-commonmark'
import type { Node as PMNode } from '@milkdown/prose/model'
import { Selection, TextSelection } from '@milkdown/prose/state'
import type { EditorView, NodeView } from '@milkdown/prose/view'
import { $view } from '@milkdown/utils'
import DOMPurify from 'dompurify'
import { copyText } from '../components/dialog'
import { collectDocumentMedia, openMediaLightbox } from '../components/MediaLightbox'
import { getCachedKatexHtml, renderKatexToString } from './katexLoader'
import { deleteBlockAt } from './previewBlocks'
import {
  DRAWINGS,
  drawingPreviewElement,
  getCachedSanitizedDiagram,
  isDrawingKind,
  onMermaidThemeRefresh,
  parseDrawing,
  renderSanitizedTextDiagram,
  textDiagramLang,
  type DrawingKind,
} from './previews'
import {
  cairnEditorChrome,
  cairnSyntaxHighlighting,
  codeLanguages,
  findLanguageDescription,
  getCachedHighlightHtml,
  highlightCodeToHtml,
} from './syntaxTheme'

const ZOOM_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M11 8v6M8 11h6"/></svg>'
const COPY_SVG =
  '<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'
const COPIED_SVG =
  '<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'
const WRAP_SVG =
  '<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M3 12h15a3 3 0 1 1 0 6h-4"/><polyline points="16 16 14 18 16 20"/><path d="M3 18h7"/></svg>'
const EDIT_SVG =
  '<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>'
const TRASH_SVG =
  '<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>'
const DONE_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'
const CHEVRON_SVG =
  '<svg class="ink-lang-caret" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>'
const CHECK_SVG =
  '<svg class="ink-lang-check" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'

function flashCopyFeedback(btn: HTMLButtonElement) {
  btn.innerHTML = COPIED_SVG
  btn.classList.add('is-copied')
  window.setTimeout(() => {
    if (btn.isConnected) {
      btn.innerHTML = COPY_SVG
      btn.classList.remove('is-copied')
    }
  }, 1400)
}

let svgPurifier: ReturnType<typeof DOMPurify> | null = null
function sanitizeMermaidSvg(rawHtml: string): string {
  if (typeof window === 'undefined') return rawHtml
  svgPurifier ??= DOMPurify(window)
  return svgPurifier.sanitize(rawHtml, {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    ADD_TAGS: ['foreignObject'],
    ADD_ATTR: ['xmlns', 'style', 'class', 'viewBox', 'transform', 'marker-end', 'marker-start'],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
  })
}

function classifyCodeMode(langRaw: string): 'mermaid' | 'drawing' | 'math' | 'table' | 'code' {
  const l = langRaw.trim().toLowerCase()
  if (textDiagramLang(l) === 'mermaid') return 'mermaid'
  if (isDrawingKind(l)) return 'drawing'
  if (l === 'latex' || l === 'math' || l === 'katex') return 'math'
  if (l === 'table') return 'table'
  return 'code'
}

const norm = (s: string) => s.trim().toLowerCase()
const textWidth = (s: string) => [...s].reduce((n, c) => n + (/[\u2e80-\uffff]/.test(c) ? 2 : 1), 0)

function mountLanguageChip(
  host: HTMLElement,
  initialLang: string,
  readonly: boolean,
  onSelect: (lang: string) => void,
): { sync: (lang: string) => void; destroy: () => void } {
  const wrap = document.createElement('span')
  wrap.className = 'ink-lang'
  const input = document.createElement('input')
  input.className = 'ink-lang-input'
  input.placeholder = 'text'
  input.spellcheck = false
  input.autocomplete = 'off'
  input.setAttribute('aria-label', '选择代码语言')
  input.title = '选择代码语言'
  input.value = initialLang
  input.readOnly = readonly
  wrap.appendChild(input)
  wrap.insertAdjacentHTML('beforeend', CHEVRON_SVG)

  const fit = () => {
    const n = Math.max(textWidth(input.value || input.placeholder), 2)
    input.style.width = `calc(${n}ch + 2px)`
  }
  fit()

  let currentLang = initialLang
  let menu: HTMLElement | null = null
  let filtered = codeLanguages
  let active = -1

  const resolveLang = (text: string): string => {
    const q = norm(text)
    if (!q) return ''
    const hit = findLanguageDescription(q)
    return hit ? hit.name : text.trim()
  }

  const place = () => {
    if (!menu) return
    const r = wrap.getBoundingClientRect()
    const below = window.innerHeight - r.bottom
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 232))}px`
    if (below < 280 && r.top > below) {
      menu.style.top = ''
      menu.style.bottom = `${window.innerHeight - r.top + 6}px`
    } else {
      menu.style.bottom = ''
      menu.style.top = `${r.bottom + 6}px`
    }
  }

  const closeMenu = () => {
    if (!menu) return
    menu.remove()
    menu = null
    wrap.classList.remove('open')
    active = -1
    window.removeEventListener('scroll', place, true)
    window.removeEventListener('resize', place)
  }

  const commit = (next: string) => {
    closeMenu()
    const same = next === currentLang || (next !== '' && resolveLang(currentLang) === next)
    if (!same) {
      currentLang = next
      onSelect(next)
    }
    input.value = currentLang
    fit()
  }

  const highlight = (idx: number) => {
    if (!menu) return
    active = idx
    menu.querySelectorAll('.ink-lang-item').forEach((el, j) => el.classList.toggle('active', j === idx))
    const el = menu.querySelector<HTMLElement>('.ink-lang-item.active')
    if (!el) return
    const pad = 4
    if (el.offsetTop - pad < menu.scrollTop) menu.scrollTop = el.offsetTop - pad
    else if (el.offsetTop + el.offsetHeight + pad > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = el.offsetTop + el.offsetHeight + pad - menu.clientHeight
    }
  }

  const renderList = (query: string) => {
    if (!menu) return
    const q = norm(query)
    filtered = q
      ? codeLanguages
          .filter((l) => norm(l.name).includes(q) || l.alias.some((a) => norm(a).includes(q)))
          .sort((a, b) => {
            const ra = norm(a.name) === q || a.alias.some((al) => norm(al) === q) ? 0 : norm(a.name).startsWith(q) ? 1 : 2
            const rb = norm(b.name) === q || b.alias.some((al) => norm(al) === q) ? 0 : norm(b.name).startsWith(q) ? 1 : 2
            return ra - rb
          })
      : codeLanguages
    menu.textContent = ''
    const curResolved = norm(resolveLang(currentLang))
    if (!filtered.length) {
      const empty = document.createElement('div')
      empty.className = 'ink-lang-empty'
      empty.textContent = q ? `使用「${query.trim()}」` : '没有可选的语言'
      menu.appendChild(empty)
    }
    filtered.slice(0, 80).forEach((l, i) => {
      const item = document.createElement('div')
      const isCur = norm(l.name) === curResolved
      item.className = 'ink-lang-item' + (isCur ? ' current' : '')
      item.setAttribute('role', 'option')
      const nameSpan = document.createElement('span')
      nameSpan.className = 'ink-lang-name'
      nameSpan.textContent = l.name
      item.appendChild(nameSpan)
      const aliasHint = l.alias.filter((a) => norm(a) !== norm(l.name)).sort((a, b) => a.length - b.length)[0]
      if (aliasHint) {
        const al = document.createElement('span')
        al.className = 'ink-lang-alias'
        al.textContent = aliasHint
        item.appendChild(al)
      }
      if (isCur) item.insertAdjacentHTML('beforeend', CHECK_SVG)
      item.addEventListener('mousedown', (e) => e.preventDefault())
      item.addEventListener('mousemove', () => active !== i && highlight(i))
      item.addEventListener('click', () => {
        commit(l.name)
        input.blur()
      })
      menu!.appendChild(item)
    })
    highlight(filtered.length ? (q ? 0 : Math.max(0, filtered.findIndex((l) => norm(l.name) === curResolved))) : -1)
  }

  const openMenu = () => {
    if (menu || input.readOnly) return
    menu = document.createElement('div')
    menu.className = 'ink-lang-menu'
    menu.dataset.floatingOpen = '1'
    menu.setAttribute('role', 'listbox')
    wrap.classList.add('open')
    document.body.appendChild(menu)
    renderList('')
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
  }

  wrap.addEventListener('mousedown', (e) => {
    if (e.target === input || input.readOnly) return
    e.preventDefault()
    if (document.activeElement === input) closeMenu()
    else input.focus()
  })
  input.addEventListener('focus', () => {
    if (input.readOnly) return
    input.select()
    openMenu()
  })
  input.addEventListener('input', () => {
    fit()
    openMenu()
    renderList(input.value)
  })
  input.addEventListener('blur', () => {
    if (input.readOnly) return
    commit(resolveLang(input.value))
  })
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    e.stopPropagation()
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      openMenu()
      const max = Math.min(80, filtered.length)
      if (!max) return
      const d = e.key === 'ArrowDown' ? 1 : -1
      highlight(active < 0 ? (d > 0 ? 0 : max - 1) : (active + d + max) % max)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const typed = resolveLang(input.value)
      const exact = codeLanguages.some((l) => l.name === typed)
      const max = Math.min(80, filtered.length)
      const pick = menu && active >= 0 && active < max && !exact && input.value.trim() ? filtered[active].name : typed
      commit(pick)
      input.blur()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      input.value = currentLang
      fit()
      closeMenu()
      input.blur()
    }
  })

  host.appendChild(wrap)

  return {
    sync(lang: string) {
      currentLang = lang
      if (document.activeElement !== input) {
        input.value = lang
        fit()
      }
    },
    destroy() {
      closeMenu()
      wrap.remove()
    },
  }
}

function openMediaFromBlock(view: EditorView, targetEl: Element | null) {
  const root = (view.dom.closest('.doc-main, .qj-share-md') as HTMLElement | null) ?? view.dom
  const { items, index } = collectDocumentMedia(root, targetEl)
  if (items.length) openMediaLightbox(items, index)
}

function createCodeMirrorEditor(opts: {
  parent: HTMLElement
  doc: string
  language: string
  readonly: boolean
  lineWrapping?: boolean
  onTextChange: (next: string) => void
  onExit?: (dir: 'up' | 'down' | 'close') => void
}): {
  cm: CMEditorView
  setDoc: (next: string) => void
  setLang: (lang: string) => void
  setWrap: (wrap: boolean) => void
  focus: () => void
  destroy: () => void
} {
  const langComp = new Compartment()
  const wrapComp = new Compartment()
  let syncingFromPM = false

  const loadLang = (langName: string, cmView: CMEditorView) => {
    const desc = findLanguageDescription(langName)
    if (!desc) {
      cmView.dispatch({ effects: langComp.reconfigure([]) })
      return
    }
    if (desc.support) {
      cmView.dispatch({ effects: langComp.reconfigure(desc.support) })
      return
    }
    desc
      .load()
      .then((support) => {
        cmView.dispatch({ effects: langComp.reconfigure(support) })
      })
      .catch(() => {})
  }

  const escapeKeys = cmKeymap.of([
    {
      key: 'Mod-Enter',
      run: () => {
        opts.onExit?.('close')
        return true
      },
    },
    {
      key: 'Escape',
      run: () => {
        if (!opts.onExit) return false
        opts.onExit('close')
        return true
      },
    },
    {
      key: 'ArrowUp',
      run: (cmView) => {
        if (!opts.onExit) return false
        const sel = cmView.state.selection.main
        if (!sel.empty) return false
        const line = cmView.state.doc.lineAt(sel.head)
        if (line.number === 1) {
          opts.onExit('up')
          return true
        }
        return false
      },
    },
    {
      key: 'ArrowDown',
      run: (cmView) => {
        if (!opts.onExit) return false
        const sel = cmView.state.selection.main
        if (!sel.empty) return false
        const line = cmView.state.doc.lineAt(sel.head)
        if (line.number === cmView.state.doc.lines) {
          opts.onExit('down')
          return true
        }
        return false
      },
    },
  ])

  const cm = new CMEditorView({
    parent: opts.parent,
    state: CMEditorState.create({
      doc: opts.doc,
      extensions: [
        cairnEditorChrome,
        cairnSyntaxHighlighting,
        langComp.of([]),
        CMEditorState.readOnly.of(opts.readonly),
        CMEditorView.editable.of(!opts.readonly),
        wrapComp.of(opts.lineWrapping ? CMEditorView.lineWrapping : []),
        history(),
        escapeKeys,
        cmKeymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap]),
        CMEditorView.updateListener.of((u) => {
          if (u.docChanged && !syncingFromPM) {
            opts.onTextChange(u.state.doc.toString())
          }
        }),
      ],
    }),
  })

  if (opts.language) loadLang(opts.language, cm)

  return {
    cm,
    setDoc(next: string) {
      const cur = cm.state.doc.toString()
      if (cur === next) return
      syncingFromPM = true
      cm.dispatch({ changes: { from: 0, to: cur.length, insert: next } })
      syncingFromPM = false
    },
    setLang(lang: string) {
      loadLang(lang, cm)
    },
    setWrap(wrap: boolean) {
      cm.dispatch({ effects: wrapComp.reconfigure(wrap ? CMEditorView.lineWrapping : []) })
    },
    focus() {
      cm.focus()
    },
    destroy() {
      cm.destroy()
    },
  }
}

function replaceBlockText(view: EditorView, getPos: () => number | undefined, nextText: string) {
  const pos = getPos()
  if (pos === undefined) return
  const cur = view.state.doc.nodeAt(pos)
  if (!cur || cur.type.name !== 'code_block') return
  if (cur.textContent === nextText) return
  const from = pos + 1
  const to = pos + cur.nodeSize - 1
  const tr = nextText
    ? view.state.tr.replaceWith(from, to, view.state.schema.text(nextText))
    : view.state.tr.delete(from, to)
  view.dispatch(tr)
}

function moveCaretOutsideBlock(view: EditorView, getPos: () => number | undefined, dir: 'up' | 'down' | 'close') {
  const pos = getPos()
  if (pos === undefined) return
  const cur = view.state.doc.nodeAt(pos)
  if (!cur) return
  const targetPos = dir === 'up' ? Math.max(0, pos) : Math.min(view.state.doc.content.size, pos + cur.nodeSize)
  const $pos = view.state.doc.resolve(targetPos)
  const sel = Selection.near($pos, dir === 'up' ? -1 : 1)
  view.dispatch(view.state.tr.setSelection(sel).scrollIntoView())
  view.focus()
}

function removeCurrentBlock(view: EditorView, getPos: () => number | undefined) {
  const pos = getPos()
  if (pos === undefined) return
  const cur = view.state.doc.nodeAt(pos)
  if (!cur) return
  view.dispatch(deleteBlockAt(view.state.tr, pos, cur, false).scrollIntoView())
  view.focus()
}

// ---------- Mode 1: Mermaid Diagram NodeView ----------
function createMermaidBlockView(initialNode: PMNode, view: EditorView, getPos: () => number | undefined): NodeView {
  let node = initialNode
  let editing = false
  let destroyed = false
  let renderSeq = 0
  let debounceTimer = 0
  let cmHandle: ReturnType<typeof createCodeMirrorEditor> | null = null

  const dom = document.createElement('div')
  dom.className = 'milkdown-code-block ink-textdiagram'
  dom.contentEditable = 'false'

  // Floating glass hover pills when collapsed (100% icon-only action pills)
  const hoverBar = document.createElement('div')
  hoverBar.className = 'qj-diagram-hoverbar'
  const hoverBadge = document.createElement('span')
  hoverBadge.className = 'qj-diagram-chip'
  hoverBadge.textContent = 'Mermaid'
  const zoomHoverBtn = document.createElement('button')
  zoomHoverBtn.type = 'button'
  zoomHoverBtn.className = 'qj-media-pill'
  zoomHoverBtn.setAttribute('aria-label', '灯箱放大查看')
  zoomHoverBtn.title = '灯箱放大查看'
  zoomHoverBtn.innerHTML = ZOOM_SVG
  const copyHoverBtn = document.createElement('button')
  copyHoverBtn.type = 'button'
  copyHoverBtn.className = 'qj-media-pill'
  copyHoverBtn.setAttribute('aria-label', '复制 Mermaid 代码')
  copyHoverBtn.title = '复制 Mermaid 代码'
  copyHoverBtn.innerHTML = COPY_SVG
  hoverBar.append(hoverBadge, zoomHoverBtn, copyHoverBtn)

  const editHoverBtn = document.createElement('button')
  editHoverBtn.type = 'button'
  editHoverBtn.className = 'qj-media-pill qj-open-block-editor'
  editHoverBtn.setAttribute('aria-label', '编辑 Mermaid 图表')
  editHoverBtn.title = '编辑 Mermaid 图表'
  editHoverBtn.innerHTML = EDIT_SVG
  if (view.editable) hoverBar.appendChild(editHoverBtn)

  // Split editing toolbar (icon-only floating glass controls)
  const toolbar = document.createElement('div')
  toolbar.className = 'td-toolbar'
  const badge = document.createElement('span')
  badge.className = 'td-badge'
  badge.textContent = 'Mermaid'
  const spacer = document.createElement('span')
  spacer.className = 'td-spacer'
  const zoomEditBtn = document.createElement('button')
  zoomEditBtn.type = 'button'
  zoomEditBtn.className = 'td-btn'
  zoomEditBtn.setAttribute('aria-label', '灯箱放大预览')
  zoomEditBtn.title = '灯箱放大预览'
  zoomEditBtn.innerHTML = ZOOM_SVG
  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'td-btn'
  copyBtn.setAttribute('aria-label', '复制代码')
  copyBtn.title = '复制代码'
  copyBtn.innerHTML = COPY_SVG
  const delBtn = document.createElement('button')
  delBtn.type = 'button'
  delBtn.className = 'td-btn danger'
  delBtn.setAttribute('aria-label', '删除图表块')
  delBtn.title = '删除图表块'
  delBtn.innerHTML = TRASH_SVG
  const doneBtn = document.createElement('button')
  doneBtn.type = 'button'
  doneBtn.className = 'td-btn primary'
  doneBtn.setAttribute('aria-label', '完成编辑')
  doneBtn.title = '完成编辑'
  doneBtn.innerHTML = DONE_SVG
  toolbar.append(badge, spacer, zoomEditBtn, copyBtn, delBtn, doneBtn)

  const body = document.createElement('div')
  body.className = 'td-body'
  const codePane = document.createElement('div')
  codePane.className = 'td-code hidden'
  const previewPane = document.createElement('div')
  previewPane.className = 'td-preview'
  const previewContent = document.createElement('div')
  previewContent.className = 'td-preview-content'
  previewContent.innerHTML = '<div class="ink-preview-hint">图表渲染中…</div>'
  const errorBox = document.createElement('div')
  errorBox.className = 'td-error'
  errorBox.hidden = true
  previewPane.append(previewContent, errorBox)
  body.append(codePane, previewPane)

  dom.append(hoverBar, toolbar, body)

  const renderDiagram = () => {
    const code = node.textContent.trim()
    const mySeq = ++renderSeq
    if (!code) {
      previewContent.innerHTML = '<div class="ink-preview-hint">输入 Mermaid 代码实时生成图表</div>'
      errorBox.hidden = true
      dom.classList.remove('has-error')
      return
    }
    const cachedSvg = getCachedSanitizedDiagram('mermaid', code)
    if (cachedSvg !== null) {
      previewContent.innerHTML = cachedSvg
      errorBox.hidden = true
      dom.classList.remove('has-error')
      return
    }
    renderSanitizedTextDiagram('mermaid', code, sanitizeMermaidSvg)
      .then((svgHtml) => {
        if (destroyed || mySeq !== renderSeq) return
        previewContent.innerHTML = svgHtml
        errorBox.hidden = true
        dom.classList.remove('has-error')
      })
      .catch((err: any) => {
        if (destroyed || mySeq !== renderSeq) return
        if (previewContent.querySelector('.ink-preview-hint') && !previewContent.querySelector('svg')) {
          previewContent.innerHTML = ''
        }
        dom.classList.add('has-error')
        errorBox.hidden = false
        errorBox.innerHTML = ''
        const title = document.createElement('strong')
        title.textContent = 'Mermaid 语法错误'
        const pre = document.createElement('pre')
        pre.textContent = String(err?.message ?? err)
        errorBox.append(title, pre)
      })
  }

  const scheduleRender = () => {
    clearTimeout(debounceTimer)
    debounceTimer = window.setTimeout(renderDiagram, 150)
  }

  const setEditing = (next: boolean) => {
    if (!view.editable && next) return
    editing = next
    dom.classList.toggle('editing', editing)
    codePane.classList.toggle('hidden', !editing)
    hoverBar.hidden = editing
    if (editing) {
      if (!cmHandle) {
        cmHandle = createCodeMirrorEditor({
          parent: codePane,
          doc: node.textContent,
          language: 'yaml',
          readonly: !view.editable,
          lineWrapping: true,
          onTextChange: (nextCode) => {
            replaceBlockText(view, getPos, nextCode)
            scheduleRender()
          },
          onExit: (dir) => {
            setEditing(false)
            moveCaretOutsideBlock(view, getPos, dir)
          },
        })
      } else {
        cmHandle.setDoc(node.textContent)
      }
      requestAnimationFrame(() => cmHandle?.focus())
    }
  }

  const triggerZoom = (e: Event) => {
    e.preventDefault()
    e.stopPropagation()
    openMediaFromBlock(view, previewContent.querySelector('svg'))
  }

  zoomHoverBtn.addEventListener('click', triggerZoom)
  zoomEditBtn.addEventListener('click', triggerZoom)
  copyHoverBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    void copyText(node.textContent, '已复制 Mermaid 代码')
    flashCopyFeedback(copyHoverBtn)
  })
  editHoverBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    setEditing(true)
  })
  copyBtn.addEventListener('click', (e) => {
    e.preventDefault()
    void copyText(node.textContent, '已复制 Mermaid 代码')
    flashCopyFeedback(copyBtn)
  })
  delBtn.addEventListener('click', (e) => {
    e.preventDefault()
    removeCurrentBlock(view, getPos)
  })
  doneBtn.addEventListener('click', (e) => {
    e.preventDefault()
    setEditing(false)
    moveCaretOutsideBlock(view, getPos, 'close')
  })
  previewPane.addEventListener('click', (e) => {
    if (editing) return
    if (!view.editable || e.altKey) {
      triggerZoom(e)
    }
  })
  previewPane.addEventListener('dblclick', (e) => {
    if (!editing && view.editable) {
      e.preventDefault()
      e.stopPropagation()
      setEditing(true)
    }
  })

  // 0ms lossless theme hot-reload: re-render SVG in place with ZERO ProseMirror transactions!
  const offTheme = onMermaidThemeRefresh(() => {
    if (!destroyed) renderDiagram()
  })

  renderDiagram()

  return {
    dom,
    update(nextNode) {
      if (nextNode.type !== node.type || classifyCodeMode(String(nextNode.attrs.language ?? '')) !== 'mermaid') {
        return false
      }
      const changed = nextNode.textContent !== node.textContent
      node = nextNode
      if (changed) {
        cmHandle?.setDoc(node.textContent)
        scheduleRender()
      }
      return true
    },
    selectNode() {
      dom.classList.add('selected')
    },
    deselectNode() {
      dom.classList.remove('selected')
    },
    stopEvent: (e) => editing || Boolean((e.target as HTMLElement | null)?.closest('button')),
    ignoreMutation: () => true,
    destroy() {
      destroyed = true
      clearTimeout(debounceTimer)
      offTheme()
      cmHandle?.destroy()
      cmHandle = null
    },
  }
}

// ---------- Mode 2: Excalidraw & draw.io Drawing NodeView ----------
function createDrawingBlockView(
  initialNode: PMNode,
  kind: DrawingKind,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let node = initialNode
  const dom = document.createElement('div')
  dom.className = 'milkdown-code-block qj-drawing-block'
  dom.contentEditable = 'false'

  const render = () => {
    dom.textContent = ''
    const code = node.textContent
    const meta = DRAWINGS[kind]
    const ref = parseDrawing(code)

    const hoverBar = document.createElement('div')
    hoverBar.className = 'qj-diagram-hoverbar'
    const chip = document.createElement('span')
    chip.className = 'qj-diagram-chip'
    chip.textContent = kind === 'excalidraw' ? 'Excalidraw' : 'draw.io'
    hoverBar.appendChild(chip)

    if (ref.svg) {
      const zoomBtn = document.createElement('button')
      zoomBtn.type = 'button'
      zoomBtn.className = 'qj-media-pill'
      zoomBtn.setAttribute('aria-label', '灯箱放大查看')
      zoomBtn.title = '灯箱放大查看'
      zoomBtn.innerHTML = ZOOM_SVG
      zoomBtn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        openMediaFromBlock(view, dom.querySelector('img'))
      })
      hoverBar.appendChild(zoomBtn)
    }

    const requestEdit = () => {
      dom.dispatchEvent(
        new CustomEvent('qj-edit-drawing', {
          bubbles: true,
          detail: { kind, content: node.textContent, pos: getPos() },
        }),
      )
    }

    if (view.editable) {
      const editBtn = document.createElement('button')
      editBtn.type = 'button'
      editBtn.className = 'qj-media-pill'
      const editLabel = `编辑${meta.label}`
      editBtn.setAttribute('aria-label', editLabel)
      editBtn.title = editLabel
      editBtn.innerHTML = EDIT_SVG
      editBtn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        requestEdit()
      })
      hoverBar.appendChild(editBtn)
    }

    const card = drawingPreviewElement(code, kind)
    card.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (!view.editable || e.altKey) {
        if (ref.svg) openMediaFromBlock(view, card.querySelector('img'))
      } else {
        requestEdit()
      }
    })

    dom.append(hoverBar, card)
  }

  render()

  return {
    dom,
    update(nextNode) {
      const nextLang = String(nextNode.attrs.language ?? '').trim().toLowerCase()
      if (nextNode.type !== node.type || nextLang !== kind) return false
      const changed = nextNode.textContent !== node.textContent
      node = nextNode
      if (changed) render()
      return true
    },
    selectNode() {
      dom.classList.add('selected')
    },
    deselectNode() {
      dom.classList.remove('selected')
    },
    stopEvent: (e) => Boolean((e.target as HTMLElement | null)?.closest('button')),
    ignoreMutation: () => true,
  }
}

// ---------- Mode 3: Display LaTeX Math Block NodeView ----------
function createMathBlockView(initialNode: PMNode, view: EditorView, getPos: () => number | undefined): NodeView {
  let node = initialNode
  let editing = false
  let cmHandle: ReturnType<typeof createCodeMirrorEditor> | null = null

  const dom = document.createElement('div')
  dom.className = 'milkdown-code-block qj-math-block'
  dom.contentEditable = 'false'

  const hoverBar = document.createElement('div')
  hoverBar.className = 'qj-diagram-hoverbar'
  const chip = document.createElement('span')
  chip.className = 'qj-diagram-chip'
  chip.textContent = 'LaTeX'
  const copyHoverBtn = document.createElement('button')
  copyHoverBtn.type = 'button'
  copyHoverBtn.className = 'qj-media-pill'
  copyHoverBtn.setAttribute('aria-label', '复制 LaTeX 公式')
  copyHoverBtn.title = '复制 LaTeX 公式'
  copyHoverBtn.innerHTML = COPY_SVG
  copyHoverBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    void copyText(node.textContent, '已复制公式')
    flashCopyFeedback(copyHoverBtn)
  })
  hoverBar.append(chip, copyHoverBtn)

  const editBtn = document.createElement('button')
  editBtn.type = 'button'
  editBtn.className = 'qj-media-pill qj-open-block-editor'
  editBtn.setAttribute('aria-label', '编辑数学公式')
  editBtn.title = '编辑数学公式'
  editBtn.innerHTML = EDIT_SVG
  if (view.editable) hoverBar.appendChild(editBtn)

  const editorWrap = document.createElement('div')
  editorWrap.className = 'qj-math-editor hidden'
  const editorBar = document.createElement('div')
  editorBar.className = 'td-toolbar'
  editorBar.innerHTML = '<span class="td-badge">LaTeX</span><span class="td-spacer"></span>'
  const copyEditBtn = document.createElement('button')
  copyEditBtn.type = 'button'
  copyEditBtn.className = 'td-btn'
  copyEditBtn.setAttribute('aria-label', '复制公式')
  copyEditBtn.title = '复制公式'
  copyEditBtn.innerHTML = COPY_SVG
  copyEditBtn.addEventListener('click', (e) => {
    e.preventDefault()
    void copyText(node.textContent, '已复制公式')
    flashCopyFeedback(copyEditBtn)
  })
  const delBtn = document.createElement('button')
  delBtn.type = 'button'
  delBtn.className = 'td-btn danger'
  delBtn.setAttribute('aria-label', '删除公式块')
  delBtn.title = '删除公式块'
  delBtn.innerHTML = TRASH_SVG
  const doneBtn = document.createElement('button')
  doneBtn.type = 'button'
  doneBtn.className = 'td-btn primary'
  doneBtn.setAttribute('aria-label', '完成编辑')
  doneBtn.title = '完成编辑'
  doneBtn.innerHTML = DONE_SVG
  editorBar.append(copyEditBtn, delBtn, doneBtn)
  const cmHost = document.createElement('div')
  cmHost.className = 'qj-math-cm'
  editorWrap.append(editorBar, cmHost)

  const preview = document.createElement('div')
  preview.className = 'qj-math-preview'

  dom.append(hoverBar, editorWrap, preview)

  const renderFormula = () => {
    const expr = node.textContent.trim()
    if (!expr) {
      preview.innerHTML = '<div class="ink-preview-hint">点击输入 LaTeX 数学公式</div>'
      return
    }
    const cachedHtml = getCachedKatexHtml(expr, true)
    if (cachedHtml !== null) {
      preview.innerHTML = cachedHtml
      return
    }
    renderKatexToString(expr, true)
      .then((html) => {
        if (node.textContent.trim() !== expr) return
        preview.innerHTML = html
      })
      .catch(() => {
        preview.textContent = expr
      })
  }

  const setEditing = (next: boolean) => {
    if (!view.editable && next) return
    editing = next
    dom.classList.toggle('editing', editing)
    editorWrap.classList.toggle('hidden', !editing)
    hoverBar.hidden = editing
    if (editing) {
      if (!cmHandle) {
        cmHandle = createCodeMirrorEditor({
          parent: cmHost,
          doc: node.textContent,
          language: 'stex',
          readonly: !view.editable,
          lineWrapping: true,
          onTextChange: (nextCode) => {
            replaceBlockText(view, getPos, nextCode)
            renderFormula()
          },
          onExit: (dir) => {
            setEditing(false)
            moveCaretOutsideBlock(view, getPos, dir)
          },
        })
      } else {
        cmHandle.setDoc(node.textContent)
      }
      requestAnimationFrame(() => cmHandle?.focus())
    }
  }

  editBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    setEditing(true)
  })
  preview.addEventListener('click', (e) => {
    if (!editing && view.editable) {
      e.preventDefault()
      e.stopPropagation()
      setEditing(true)
    }
  })
  delBtn.addEventListener('click', (e) => {
    e.preventDefault()
    removeCurrentBlock(view, getPos)
  })
  doneBtn.addEventListener('click', (e) => {
    e.preventDefault()
    setEditing(false)
    moveCaretOutsideBlock(view, getPos, 'close')
  })

  renderFormula()

  return {
    dom,
    update(nextNode) {
      if (nextNode.type !== node.type || classifyCodeMode(String(nextNode.attrs.language ?? '')) !== 'math') {
        return false
      }
      const changed = nextNode.textContent !== node.textContent
      node = nextNode
      if (changed) {
        cmHandle?.setDoc(node.textContent)
        renderFormula()
      }
      return true
    },
    selectNode() {
      dom.classList.add('selected')
    },
    deselectNode() {
      dom.classList.remove('selected')
    },
    stopEvent: (e) => editing || Boolean((e.target as HTMLElement | null)?.closest('button')),
    ignoreMutation: () => true,
    destroy() {
      cmHandle?.destroy()
      cmHandle = null
    },
  }
}

// ---------- Mode 4: Embedded Bitable Block NodeView ----------
function createTableEmbedBlockView(initialNode: PMNode, view: EditorView, getPos: () => number | undefined): NodeView {
  let node = initialNode
  let destroyed = false
  const dom = document.createElement('div')
  dom.className = 'milkdown-code-block qj-table-embed-block'
  dom.contentEditable = 'false'

  const hoverBar = document.createElement('div')
  hoverBar.className = 'qj-diagram-hoverbar'
  if (view.editable) {
    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'qj-media-pill danger'
    delBtn.setAttribute('aria-label', '移除多维表格嵌入')
    delBtn.title = '移除多维表格嵌入'
    delBtn.innerHTML = TRASH_SVG
    delBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      removeCurrentBlock(view, getPos)
    })
    hoverBar.appendChild(delBtn)
  }

  const stage = document.createElement('div')
  stage.className = 'qj-table-embed-stage'
  stage.innerHTML = '<div class="ink-preview-hint">表格加载中…</div>'
  dom.append(hoverBar, stage)

  const renderEmbed = () => {
    const spec = node.textContent
    import('../table/embed')
      .then(({ renderTableEmbed }) => {
        if (destroyed) return
        const apply = (html: string) => {
          if (!destroyed) stage.innerHTML = html
        }
        const sync = renderTableEmbed(spec, apply)
        if (sync !== undefined) apply(sync)
      })
      .catch(() => {
        if (!destroyed) stage.innerHTML = '<div class="ink-preview-error">多维表格加载失败</div>'
      })
  }

  renderEmbed()

  return {
    dom,
    update(nextNode) {
      if (nextNode.type !== node.type || classifyCodeMode(String(nextNode.attrs.language ?? '')) !== 'table') {
        return false
      }
      const changed = nextNode.textContent !== node.textContent
      node = nextNode
      if (changed) renderEmbed()
      return true
    },
    selectNode() {
      dom.classList.add('selected')
    },
    deselectNode() {
      dom.classList.remove('selected')
    },
    stopEvent: (e) => Boolean((e.target as HTMLElement | null)?.closest('button, a')),
    ignoreMutation: () => true,
    destroy() {
      destroyed = true
    },
  }
}

// ---------- Mode 5: Standard Code Block NodeView (Shared IO + Off-Screen CM6 Eviction) ----------
const codeBlockVisibilityCallbacks = new Map<Element, (visible: boolean) => void>()
let sharedCodeBlockObserver: IntersectionObserver | null = null

function observeCodeBlockVisibility(el: Element, cb: (visible: boolean) => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    cb(true)
    return () => {}
  }
  if (!sharedCodeBlockObserver) {
    sharedCodeBlockObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          codeBlockVisibilityCallbacks.get(entry.target)?.(entry.isIntersecting)
        }
      },
      { rootMargin: '600px 0px' },
    )
  }
  codeBlockVisibilityCallbacks.set(el, cb)
  sharedCodeBlockObserver.observe(el)
  return () => {
    codeBlockVisibilityCallbacks.delete(el)
    sharedCodeBlockObserver?.unobserve(el)
    if (codeBlockVisibilityCallbacks.size === 0 && sharedCodeBlockObserver) {
      sharedCodeBlockObserver.disconnect()
      sharedCodeBlockObserver = null
    }
  }
}

function createStandardCodeBlockView(initialNode: PMNode, view: EditorView, getPos: () => number | undefined): NodeView {
  let node = initialNode
  let cmHandle: ReturnType<typeof createCodeMirrorEditor> | null = null
  let unobserve: (() => void) | null = null
  let destroyed = false
  let placeholderSeq = 0
  let lineWrapped = false

  const dom = document.createElement('div')
  dom.className = 'milkdown-code-block qj-code-block'
  dom.contentEditable = 'false'

  const tools = document.createElement('div')
  tools.className = 'tools qj-code-tools'

  const langUi = mountLanguageChip(tools, String(node.attrs.language ?? ''), !view.editable, (nextLang) => {
    const pos = getPos()
    if (pos === undefined) return
    const cur = view.state.doc.nodeAt(pos)
    if (!cur || cur.type.name !== 'code_block') return
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...cur.attrs, language: nextLang }))
  })

  const actionGroup = document.createElement('div')
  actionGroup.className = 'qj-code-actions'

  const wrapBtn = document.createElement('button')
  wrapBtn.type = 'button'
  wrapBtn.className = 'qj-ro-code-copy'
  wrapBtn.setAttribute('aria-label', '切换自动换行')
  wrapBtn.setAttribute('aria-pressed', 'false')
  wrapBtn.title = '切换自动换行'
  wrapBtn.innerHTML = WRAP_SVG
  wrapBtn.addEventListener('mousedown', (e) => e.preventDefault())
  wrapBtn.addEventListener('click', (e) => {
    e.preventDefault()
    lineWrapped = !lineWrapped
    dom.classList.toggle('is-wrapped', lineWrapped)
    wrapBtn.classList.toggle('is-active', lineWrapped)
    wrapBtn.setAttribute('aria-pressed', String(lineWrapped))
    cmHandle?.setWrap(lineWrapped)
  })

  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'qj-ro-code-copy'
  copyBtn.setAttribute('aria-label', '复制代码')
  copyBtn.title = '复制代码'
  copyBtn.innerHTML = COPY_SVG
  copyBtn.addEventListener('mousedown', (e) => e.preventDefault())
  copyBtn.addEventListener('click', (e) => {
    e.preventDefault()
    void copyText(node.textContent, '已复制')
    flashCopyFeedback(copyBtn)
  })

  actionGroup.append(wrapBtn, copyBtn)
  tools.appendChild(actionGroup)

  const host = document.createElement('div')
  host.className = 'codemirror-host qj-cm-host'
  const placeholder = document.createElement('pre')
  placeholder.className = 'qj-cm-placeholder'

  const syncPlaceholderContent = () => {
    const code = node.textContent
    const lang = String(node.attrs.language ?? '')
    const mySeq = ++placeholderSeq
    if (!code) {
      placeholder.textContent = ' '
      return
    }
    if (!lang) {
      placeholder.textContent = code
      return
    }
    const syncHi = getCachedHighlightHtml(code, lang)
    if (syncHi !== null) {
      placeholder.innerHTML = syncHi
      return
    }
    placeholder.textContent = code
    highlightCodeToHtml(code, lang)
      .then((html) => {
        if (!destroyed && !cmHandle && mySeq === placeholderSeq) {
          placeholder.innerHTML = html
        }
      })
      .catch(() => {})
  }

  syncPlaceholderContent()
  host.appendChild(placeholder)
  dom.append(tools, host)

  const mountCM = (focusAfter = false) => {
    if (cmHandle || destroyed) return
    placeholder.remove()
    cmHandle = createCodeMirrorEditor({
      parent: host,
      doc: node.textContent,
      language: String(node.attrs.language ?? ''),
      readonly: !view.editable,
      lineWrapping: lineWrapped,
      onTextChange: (nextCode) => replaceBlockText(view, getPos, nextCode),
      onExit: (dir) => {
        if (dir === 'up' || dir === 'down') moveCaretOutsideBlock(view, getPos, dir)
      },
    })
    if (focusAfter) requestAnimationFrame(() => cmHandle?.focus())
  }

  const unmountCMToPlaceholder = () => {
    if (!cmHandle || destroyed) return
    if (cmHandle.cm.hasFocus || dom.classList.contains('selected')) return
    cmHandle.destroy()
    cmHandle = null
    syncPlaceholderContent()
    if (!placeholder.parentNode) host.appendChild(placeholder)
  }

  host.addEventListener('mousedown', () => {
    if (!cmHandle) mountCM(true)
  })

  unobserve = observeCodeBlockVisibility(dom, (visible) => {
    if (visible) mountCM(false)
    else unmountCMToPlaceholder()
  })

  return {
    dom,
    update(nextNode) {
      if (nextNode.type !== node.type) return false
      const nextLang = String(nextNode.attrs.language ?? '')
      if (classifyCodeMode(nextLang) !== 'code') return false
      const langChanged = nextLang !== String(node.attrs.language ?? '')
      const textChanged = nextNode.textContent !== node.textContent
      node = nextNode
      if (langChanged) {
        langUi.sync(nextLang)
        if (cmHandle) cmHandle.setLang(nextLang)
        else syncPlaceholderContent()
      }
      if (textChanged) {
        if (cmHandle) cmHandle.setDoc(node.textContent)
        else syncPlaceholderContent()
      }
      const pos = getPos()
      if (pos !== undefined && view.hasFocus()) {
        const { from, to } = view.state.selection
        if (from >= pos + 1 && to <= pos + node.nodeSize - 1) {
          if (!cmHandle) mountCM(true)
        }
      }
      return true
    },
    selectNode() {
      dom.classList.add('selected')
      if (!cmHandle) mountCM(true)
    },
    deselectNode() {
      dom.classList.remove('selected')
    },
    setSelection(anchor, head) {
      if (!cmHandle) mountCM(false)
      if (!cmHandle) return
      const len = cmHandle.cm.state.doc.length
      const a = Math.max(0, Math.min(len, anchor))
      const h = Math.max(0, Math.min(len, head))
      cmHandle.cm.dispatch({ selection: { anchor: a, head: h } })
      if (view.hasFocus() && !cmHandle.cm.hasFocus) cmHandle.focus()
    },
    stopEvent: (e) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('.tools')) return true
      return Boolean(cmHandle && host.contains(target))
    },
    ignoreMutation: () => true,
    destroy() {
      destroyed = true
      unobserve?.()
      unobserve = null
      langUi.destroy()
      cmHandle?.destroy()
      cmHandle = null
    },
  }
}

export const codeBlockViewPlugin = $view(codeBlockSchema.node, () => (node, view, getPos) => {
  const rawLang = String(node.attrs.language ?? '')
  const mode = classifyCodeMode(rawLang)
  if (mode === 'mermaid') return createMermaidBlockView(node, view, getPos)
  if (mode === 'drawing') return createDrawingBlockView(node, rawLang.trim().toLowerCase() as DrawingKind, view, getPos)
  if (mode === 'math') return createMathBlockView(node, view, getPos)
  if (mode === 'table') return createTableEmbedBlockView(node, view, getPos)
  return createStandardCodeBlockView(node, view, getPos)
})

/** Helper to insert a code/diagram/formula/table block and optionally open its inline editor. */
export function insertCodeBlockInView(
  view: EditorView,
  language: string,
  content: string,
  opts: { openEditor?: boolean; replaceFrom?: number; replaceTo?: number } = {},
) {
  const { state } = view
  const { schema } = state
  const codeType = schema.nodes.code_block
  const paraType = schema.nodes.paragraph
  if (!codeType || !paraType) return

  const { $from } = state.selection
  const blockStart = opts.replaceFrom ?? ($from.depth >= 1 ? $from.before($from.depth) : state.selection.from)
  const blockEnd = opts.replaceTo ?? ($from.depth >= 1 ? $from.after($from.depth) : state.selection.to)
  const codeNode = codeType.create({ language }, content ? schema.text(content) : undefined)
  const trailingPara = paraType.create()
  let tr = state.tr.replaceWith(blockStart, blockEnd, [codeNode, trailingPara])
  const paraPos = blockStart + codeNode.nodeSize + 1
  tr = tr.setSelection(TextSelection.create(tr.doc, Math.min(paraPos, tr.doc.content.size)))
  view.dispatch(tr.scrollIntoView())
  view.focus()

  if (opts.openEditor) {
    requestAnimationFrame(() => {
      const dom = view.nodeDOM(blockStart) as HTMLElement | null
      const openBtn = dom?.querySelector<HTMLButtonElement>('.qj-open-block-editor')
      if (openBtn) openBtn.click()
      else {
        const cmContent = dom?.querySelector<HTMLElement>('.cm-content')
        cmContent?.focus()
      }
    })
  }
}
