// Broad HTML compatibility for Markdown documents:
//
// 1. Editable inline HTML marks (lossless HTML round-trip):
//    <u>, <ins>, <mark>, <kbd>, <sub>, <sup>, <small>, <span style="...">, <font color="...">
// 2. Native Markdown conversions for bare inline HTML:
//    <b>/<strong>, <i>/<em>, <s>/<del>/<strike>, <code>, <a href="...">, standalone <hr>
// 3. Editable alignment containers (lossless HTML round-trip):
//    <div align="...">, <center>, <p align="...">, <h1..h6 align="...">
// 4. Safe DOMPurify-sanitized rendering for remaining HTML blocks & inline elements:
//    <table> (with colspan/rowspan), <figure>/<figcaption>, <dl>/<dt>/<dd>, <video>/<audio>,
//    <br> (including inside GFM table cells), <ruby>/<rt>, <abbr>, <progress>/<meter>,
//    HTML comments <!-- ... --> (hidden in readonly, muted in edit), and click-to-edit source.

import { htmlSchema } from '@milkdown/preset-commonmark'
import type { Node as PMNode } from '@milkdown/prose/model'
import type { EditorView, NodeView } from '@milkdown/prose/view'
import { $markSchema, $nodeSchema, $remark, $view } from '@milkdown/utils'
import { mountMediaPlayers } from '../components/MediaPlayer'
import {
  ALIGN_VALUES,
  BR_RE,
  COMMENT_ONLY_RE,
  convertHtmlCompat,
  fontTagToStyle,
  remarkHtmlCompat,
  sanitizeHtml,
  sanitizeStyle,
} from './htmlCompatAst'

export { convertHtmlCompat, remarkHtmlCompat, sanitizeHtml, sanitizeStyle }

export const htmlCompatRemark = $remark('qj-html-compat', () => remarkHtmlCompat)

// ---------- Inline HTML Mark Schemas ----------

export const htmlUnderlineSchema = $markSchema('html_underline', () => ({
  attrs: { tag: { default: 'u', validate: 'string' } },
  parseDOM: [
    { tag: 'u', getAttrs: () => ({ tag: 'u' }) },
    { tag: 'ins', getAttrs: () => ({ tag: 'ins' }) },
  ],
  toDOM: (mark) => [mark.attrs.tag === 'ins' ? 'ins' : 'u', { class: 'ink-html-u' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'htmlUnderline',
    runner: (state, node, markType) => {
      state.openMark(markType, { tag: node.tag === 'ins' ? 'ins' : 'u' }).next(node.children).closeMark(markType)
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'html_underline',
    runner: (state, mark) => {
      state.withMark(mark, 'htmlUnderline', undefined, { tag: mark.attrs.tag })
    },
  },
}))

export const htmlMarkSchema = $markSchema('html_mark', () => ({
  parseDOM: [{ tag: 'mark' }],
  toDOM: () => ['mark', { class: 'ink-html-mark' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'htmlMark',
    runner: (state, node, markType) => {
      state.openMark(markType).next(node.children).closeMark(markType)
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'html_mark',
    runner: (state, mark) => {
      state.withMark(mark, 'htmlMark')
    },
  },
}))

export const htmlKbdSchema = $markSchema('html_kbd', () => ({
  parseDOM: [{ tag: 'kbd' }],
  toDOM: () => ['kbd', { class: 'ink-html-kbd' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'htmlKbd',
    runner: (state, node, markType) => {
      state.openMark(markType).next(node.children).closeMark(markType)
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'html_kbd',
    runner: (state, mark) => {
      state.withMark(mark, 'htmlKbd')
    },
  },
}))

export const htmlSubSchema = $markSchema('html_sub', () => ({
  excludes: 'html_sup',
  parseDOM: [{ tag: 'sub' }],
  toDOM: () => ['sub', { class: 'ink-html-sub' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'htmlSub',
    runner: (state, node, markType) => {
      state.openMark(markType).next(node.children).closeMark(markType)
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'html_sub',
    runner: (state, mark) => {
      state.withMark(mark, 'htmlSub')
    },
  },
}))

export const htmlSupSchema = $markSchema('html_sup', () => ({
  excludes: 'html_sub',
  parseDOM: [{ tag: 'sup' }],
  toDOM: () => ['sup', { class: 'ink-html-sup' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'htmlSup',
    runner: (state, node, markType) => {
      state.openMark(markType).next(node.children).closeMark(markType)
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'html_sup',
    runner: (state, mark) => {
      state.withMark(mark, 'htmlSup')
    },
  },
}))

export const htmlSmallSchema = $markSchema('html_small', () => ({
  parseDOM: [{ tag: 'small' }],
  toDOM: () => ['small', { class: 'ink-html-small' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'htmlSmall',
    runner: (state, node, markType) => {
      state.openMark(markType).next(node.children).closeMark(markType)
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'html_small',
    runner: (state, mark) => {
      state.withMark(mark, 'htmlSmall')
    },
  },
}))

export const htmlStyleSchema = $markSchema('html_style', () => ({
  attrs: { style: { default: '', validate: 'string' } },
  parseDOM: [
    {
      tag: 'span[style]',
      getAttrs: (dom) => {
        const style = sanitizeStyle((dom as HTMLElement).getAttribute('style') ?? '', false)
        return style ? { style } : false
      },
    },
    {
      tag: 'font[color], font[size]',
      getAttrs: (dom) => {
        const el = dom as HTMLElement
        const style = fontTagToStyle({
          color: el.getAttribute('color') ?? '',
          size: el.getAttribute('size') ?? '',
        })
        return style ? { style } : false
      },
    },
  ],
  toDOM: (mark) => ['span', { style: mark.attrs.style, 'data-html-style': '1' }, 0],
  parseMarkdown: {
    match: (node) => node.type === 'htmlStyle',
    runner: (state, node, markType) => {
      const style = typeof node.style === 'string' ? node.style : ''
      if (!style) {
        state.next(node.children)
        return
      }
      state.openMark(markType, { style }).next(node.children).closeMark(markType)
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === 'html_style',
    runner: (state, mark) => {
      state.withMark(mark, 'htmlStyle', undefined, { style: mark.attrs.style })
    },
  },
}))

// ---------- Block-Level Alignment Container Schema ----------

export const htmlAlignSchema = $nodeSchema('html_align', () => ({
  content: 'block+',
  group: 'block',
  defining: true,
  attrs: {
    align: { default: 'center', validate: 'string' },
    tag: { default: 'div', validate: 'string' },
  },
  parseDOM: [
    { tag: 'center', getAttrs: () => ({ align: 'center', tag: 'center' }) },
    {
      tag: 'div[data-type="html-align"]',
      getAttrs: (dom) => {
        const el = dom as HTMLElement
        return {
          align: el.getAttribute('data-align') || 'center',
          tag: el.getAttribute('data-tag') || 'div',
        }
      },
    },
  ],
  toDOM: (node) => [
    'div',
    {
      class: 'ink-html-align',
      'data-type': 'html-align',
      'data-align': node.attrs.align,
      'data-tag': node.attrs.tag,
      style: `text-align: ${ALIGN_VALUES.has(node.attrs.align) ? node.attrs.align : 'center'}`,
    },
    0,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'htmlAlign',
    runner: (state, node, type) => {
      state
        .openNode(type, {
          align: typeof node.align === 'string' ? node.align : 'center',
          tag: typeof node.tag === 'string' ? node.tag : 'div',
        })
        .next(node.children)
        .closeNode()
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'html_align',
    runner: (state, node) => {
      state.openNode('htmlAlign', undefined, { align: node.attrs.align, tag: node.attrs.tag })
      state.next(node.content)
      state.closeNode()
    },
  },
}))

// ---------- Block-Level Sanitized HTML Schema & NodeView ----------

export const htmlBlockSchema = $nodeSchema('html_block', () => ({
  group: 'block',
  atom: true,
  selectable: true,
  attrs: {
    value: { default: '', validate: 'string' },
  },
  parseDOM: [
    {
      tag: 'div[data-type="html-block"]',
      getAttrs: (dom) => ({ value: (dom as HTMLElement).getAttribute('data-value') ?? '' }),
    },
  ],
  toDOM: (node) => [
    'div',
    {
      class: 'ink-html-block',
      'data-type': 'html-block',
      'data-value': node.attrs.value,
    },
    node.attrs.value,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'htmlBlock',
    runner: (state, node, type) => {
      state.addNode(type, { value: typeof node.value === 'string' ? node.value : '' })
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'html_block',
    runner: (state, node) => {
      state.addNode('htmlBlock', undefined, node.attrs.value)
    },
  },
}))

const HTML_EDIT_ICON =
  '<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>'
const HTML_DONE_ICON =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'

function createHtmlBlockView(initialNode: PMNode, view: EditorView, getPos: () => number | undefined): NodeView {
  let currentNode = initialNode
  let editing = false
  let cleanupMedia: (() => void) | null = null

  const teardownMedia = () => {
    if (cleanupMedia) {
      cleanupMedia()
      cleanupMedia = null
    }
  }

  const dom = document.createElement('div')
  dom.className = 'ink-html-block'
  dom.setAttribute('data-type', 'html-block')
  dom.contentEditable = 'false'

  const preview = document.createElement('div')
  preview.className = 'ink-html-block-preview'

  const editBtn = document.createElement('button')
  editBtn.type = 'button'
  editBtn.className = 'ink-html-edit-btn'
  editBtn.setAttribute('aria-label', '编辑 HTML 源码')
  editBtn.title = '编辑 HTML 源码'
  editBtn.innerHTML = HTML_EDIT_ICON

  const editorWrap = document.createElement('div')
  editorWrap.className = 'ink-html-editor'
  editorWrap.hidden = true

  const textarea = document.createElement('textarea')
  textarea.className = 'ink-html-textarea'
  textarea.setAttribute('aria-label', 'HTML 源码')
  textarea.spellcheck = false

  const actions = document.createElement('div')
  actions.className = 'ink-html-editor-actions'
  const hint = document.createElement('span')
  hint.className = 'ink-html-editor-hint'
  hint.textContent = 'HTML'
  const doneBtn = document.createElement('button')
  doneBtn.type = 'button'
  doneBtn.className = 'ink-html-done-btn'
  doneBtn.setAttribute('aria-label', '完成编辑')
  doneBtn.title = '完成编辑'
  doneBtn.innerHTML = HTML_DONE_ICON
  actions.append(hint, doneBtn)
  editorWrap.append(actions, textarea)

  dom.append(editBtn, preview, editorWrap)

  const renderPreview = (value: string) => {
    teardownMedia()
    dom.setAttribute('data-value', value)
    const trimmed = value.trim()
    const isComment = COMMENT_ONLY_RE.test(trimmed)
    dom.classList.toggle('ink-html-comment', isComment)
    if (isComment) {
      preview.textContent = trimmed
      return
    }
    const clean = sanitizeHtml(trimmed)
    if (clean.trim()) {
      preview.innerHTML = clean
      if (typeof document !== 'undefined' && preview.querySelector('video, audio')) {
        if (preview.isConnected) {
          cleanupMedia = mountMediaPlayers(preview)
        } else {
          queueMicrotask(() => {
            if (!editing && !cleanupMedia && preview.isConnected && preview.querySelector('video, audio')) {
              cleanupMedia = mountMediaPlayers(preview)
            }
          })
        }
      }
    } else {
      preview.textContent = trimmed
    }
  }

  const commit = () => {
    if (!editing) return
    editing = false
    editorWrap.hidden = true
    preview.hidden = false
    editBtn.hidden = false
    const nextVal = textarea.value.trim()
    const pos = getPos()
    if (pos !== undefined && nextVal !== currentNode.attrs.value) {
      if (!nextVal) {
        view.dispatch(view.state.tr.delete(pos, pos + currentNode.nodeSize))
      } else {
        view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...currentNode.attrs, value: nextVal }))
      }
    } else {
      renderPreview(currentNode.attrs.value)
    }
  }

  const openEditor = () => {
    if (!view.editable || editing) return
    editing = true
    teardownMedia()
    textarea.value = currentNode.attrs.value
    const lines = Math.min(18, Math.max(3, currentNode.attrs.value.split('\n').length + 1))
    textarea.rows = lines
    preview.hidden = true
    editBtn.hidden = true
    editorWrap.hidden = false
    textarea.focus()
  }

  editBtn.addEventListener('mousedown', (e) => {
    e.preventDefault()
    e.stopPropagation()
  })
  editBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    openEditor()
  })

  preview.addEventListener('click', (e) => {
    if (!view.editable) return
    if (COMMENT_ONLY_RE.test(currentNode.attrs.value.trim())) {
      e.preventDefault()
      openEditor()
    }
  })

  doneBtn.addEventListener('mousedown', (e) => {
    e.preventDefault()
    e.stopPropagation()
  })
  doneBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    commit()
  })

  textarea.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
      e.preventDefault()
      commit()
    }
  })

  textarea.addEventListener('blur', () => {
    commit()
  })

  renderPreview(initialNode.attrs.value)

  return {
    dom,
    update(node) {
      if (node.type !== currentNode.type) return false
      const changed = node.attrs.value !== currentNode.attrs.value
      currentNode = node
      if (!editing && changed) renderPreview(node.attrs.value)
      return true
    },
    stopEvent(event) {
      if (editing) return true
      if (!(event.target instanceof Node)) return false
      if (editBtn.contains(event.target) || editorWrap.contains(event.target)) return true
      const el = event.target instanceof Element ? event.target : event.target.parentElement
      if (
        el &&
        preview.contains(el) &&
        el.closest(
          'summary, details, video, audio, button, input, [role="slider"], [data-qj-media-host], [data-qj-media-mounted], a[href]',
        )
      ) {
        return true
      }
      return false
    },
    ignoreMutation: () => true,
    destroy() {
      teardownMedia()
    },
  }
}

export const htmlBlockView = $view(htmlBlockSchema.node, () => (node, view, getPos) => createHtmlBlockView(node, view, getPos))

// ---------- Enhanced Inline HTML NodeView ----------

function renderInlineHtmlDom(el: HTMLElement, value: string) {
  const trimmed = value.trim()
  el.setAttribute('data-value', value)
  el.setAttribute('data-type', 'html')
  el.className = 'ink-html-inline'

  if (BR_RE.test(trimmed)) {
    el.className = 'ink-html-br'
    el.innerHTML = '<br />'
    return
  }

  if (COMMENT_ONLY_RE.test(trimmed)) {
    el.className = 'ink-html-inline-comment'
    el.textContent = trimmed
    return
  }

  // Only render complete HTML tags (not stray `<foo` fragments).
  const isTag = /^<[a-zA-Z][\s\S]*>$/.test(trimmed)
  if (isTag) {
    const clean = sanitizeHtml(trimmed)
    if (clean.trim()) {
      el.innerHTML = clean
      return
    }
  }

  el.className = 'ink-html-raw'
  el.textContent = value
}

export const htmlInlineView = $view(htmlSchema.node, () => (initialNode) => {
  let currentNode = initialNode
  let cleanupMedia: (() => void) | null = null
  const dom = document.createElement('span')

  const syncInline = (val: string) => {
    cleanupMedia?.()
    cleanupMedia = null
    renderInlineHtmlDom(dom, val)
    if (typeof document !== 'undefined' && dom.querySelector('video, audio')) {
      if (dom.isConnected) {
        cleanupMedia = mountMediaPlayers(dom)
      } else {
        queueMicrotask(() => {
          if (!cleanupMedia && dom.isConnected && dom.querySelector('video, audio')) {
            cleanupMedia = mountMediaPlayers(dom)
          }
        })
      }
    }
  }

  syncInline(initialNode.attrs.value ?? '')
  return {
    dom,
    update(node) {
      if (node.type !== currentNode.type) return false
      if (node.attrs.value !== currentNode.attrs.value) {
        syncInline(node.attrs.value ?? '')
      }
      currentNode = node
      return true
    },
    stopEvent(event) {
      const el = event.target instanceof Element ? event.target : (event.target as Node | null)?.parentElement
      if (
        el &&
        dom.contains(el) &&
        el.closest('video, audio, button, input, [role="slider"], [data-qj-media-host], [data-qj-media-mounted], a[href]')
      ) {
        return true
      }
      return false
    },
    ignoreMutation: () => true,
    destroy() {
      cleanupMedia?.()
      cleanupMedia = null
    },
  }
})

export const htmlCompatPlugins = [
  htmlCompatRemark,
  htmlUnderlineSchema,
  htmlMarkSchema,
  htmlKbdSchema,
  htmlSubSchema,
  htmlSupSchema,
  htmlSmallSchema,
  htmlStyleSchema,
  htmlAlignSchema,
  htmlBlockSchema,
  htmlBlockView,
  htmlInlineView,
].flat()
