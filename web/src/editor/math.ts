// Headless LaTeX math support (`$...$` inline math & `$$...$$` display math blocks) for Milkdown.
// Preserves exact Markdown serialization compatibility:
// - `$E=mc^2$` <-> mdast `inlineMath` <-> ProseMirror `math_inline` (with `$10 and $20` currency guard)
// - `$$\n...\n$$` <-> mdast `math` <-> ProseMirror `code_block` (`language: 'LaTeX'`)

import { InputRule } from '@milkdown/prose/inputrules'
import type { Node as PMNode } from '@milkdown/prose/model'
import { NodeSelection, TextSelection } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'
import { codeBlockSchema } from '@milkdown/preset-commonmark'
import { $inputRule, $nodeSchema, $remark, $view } from '@milkdown/utils'
import remarkMath from 'remark-math'
import { createElement, useState } from 'react'
import { openPopover } from '../components/dialog'

let katexPromise: Promise<typeof import('katex').default> | null = null
export function loadKatex() {
  katexPromise ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([m]) => m.default)
  return katexPromise
}

interface MdNode {
  type: string
  value?: string
  lang?: string
  children?: MdNode[]
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
  [key: string]: unknown
}

export const remarkMathPlugin = $remark('qj-remark-math', () => remarkMath)

/**
 * Guards against currency false positives like `$10 and $20` that `remark-math` parses as
 * `inlineMath`, and converts display `math` nodes into `code` (`lang: 'LaTeX'`) for `code_block`.
 */
export const remarkMathTransform = $remark(
  'qj-remark-math-transform',
  () => () => (tree: unknown, file: { value?: unknown }) => {
    const source = typeof file?.value === 'string' ? file.value : ''
    const walk = (node: MdNode) => {
      if (!node.children) return
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i]
        if (child.type === 'math') {
          node.children[i] = {
            type: 'code',
            lang: 'LaTeX',
            value: String(child.value ?? ''),
          }
          continue
        }
        if (child.type === 'inlineMath') {
          const val = String(child.value ?? '')
          const start = child.position?.start?.offset
          const end = child.position?.end?.offset
          const raw =
            typeof start === 'number' && typeof end === 'number' && source
              ? source.slice(start, end)
              : `$${val}$`
          const nextChar = typeof end === 'number' && source ? source[end] ?? '' : ''
          const prevChar = typeof start === 'number' && start > 0 && source ? source[start - 1] ?? '' : ''
          // Reject `$ 10 $`, `$10 and $20` (followed or preceded by a digit)
          if (
            !val.trim() ||
            /^\$\s/.test(raw) ||
            /\s\$$/.test(raw) ||
            (raw.startsWith('$') && !raw.startsWith('$$') && (/\d/.test(nextChar) || /\d/.test(prevChar)))
          ) {
            node.children[i] = { type: 'text', value: raw }
          }
          continue
        }
        walk(child)
      }
    }
    walk(tree as MdNode)
  },
)

/** Serializes `code_block` nodes with `language === 'latex'` back to `$$...$$` (`math` mdast). */
export const blockLatexSchema = codeBlockSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx)
  return {
    ...base,
    toMarkdown: {
      match: base.toMarkdown.match,
      runner: (state, node) => {
        const lang = String(node.attrs.language ?? '').trim().toLowerCase()
        if (lang === 'latex') {
          state.addNode('math', undefined, node.content.firstChild?.text || '')
        } else {
          base.toMarkdown.runner(state, node)
        }
      },
    },
  }
})

export const mathInlineSchema = $nodeSchema('math_inline', () => ({
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  marks: '',
  attrs: {
    value: { default: '' },
  },
  parseDOM: [
    {
      tag: 'span[data-type="math_inline"]',
      getAttrs: (dom) => ({
        value: (dom as HTMLElement).getAttribute('data-value') ?? dom.textContent ?? '',
      }),
    },
  ],
  toDOM: (node) => [
    'span',
    {
      'data-type': 'math_inline',
      'data-value': String(node.attrs.value ?? ''),
      class: 'qj-math-inline',
    },
    String(node.attrs.value ?? ''),
  ],
  parseMarkdown: {
    match: (node) => node.type === 'inlineMath',
    runner: (state, node, type) => {
      state.addNode(type, { value: String(node.value ?? '') })
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'math_inline',
    runner: (state, node) => {
      state.addNode('inlineMath', undefined, String(node.attrs.value ?? ''))
    },
  },
}))

function InlineMathEditor({
  initialValue,
  onCommit,
}: {
  initialValue: string
  onCommit: (next: string) => void
}) {
  const [val, setVal] = useState(initialValue)
  return createElement(
    'form',
    {
      className: 'flex items-center gap-1.5 p-2',
      onSubmit: (e: React.FormEvent) => {
        e.preventDefault()
        onCommit(val)
      },
    },
    createElement('input', {
      autoFocus: true,
      value: val,
      onChange: (e: React.ChangeEvent<HTMLInputElement>) => setVal(e.target.value),
      placeholder: '输入 LaTeX 公式，例如 E = mc^2',
      className:
        'h-8 min-w-0 flex-1 rounded-md border border-line bg-surface px-2.5 font-mono text-[12.5px] text-ink focus:border-accent',
    }),
    createElement(
      'button',
      {
        type: 'submit',
        className: 'btn primary sm',
      },
      '确定',
    ),
  )
}

export function openInlineMathPopover(
  view: EditorView,
  anchorEl: HTMLElement,
  currentValue: string,
  getPos: () => number | undefined,
) {
  openPopover(
    anchorEl,
    (close) =>
      createElement(InlineMathEditor, {
        initialValue: currentValue,
        onCommit: (next) => {
          close()
          const pos = getPos()
          if (pos === undefined) return
          const node = view.state.doc.nodeAt(pos)
          if (!node || node.type.name !== 'math_inline') return
          const trimmed = next.trim()
          if (!trimmed) {
            view.dispatch(view.state.tr.delete(pos, pos + node.nodeSize))
          } else {
            view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { value: trimmed }))
          }
          view.focus()
        },
      }),
    { width: 320, align: 'left', onClose: () => view.focus() },
  )
}

export const mathInlineView = $view(mathInlineSchema.node, () => (initialNode, view, getPos) => {
  let node: PMNode = initialNode
  const dom = document.createElement('span')
  dom.setAttribute('data-type', 'math_inline')
  dom.className = 'qj-math-inline'

  const render = () => {
    const code = String(node.attrs.value ?? '')
    dom.setAttribute('data-value', code)
    if (!code.trim()) {
      dom.textContent = '$…$'
      return
    }
    dom.textContent = code
    loadKatex()
      .then((katex) => {
        if (String(node.attrs.value ?? '') !== code) return
        try {
          katex.render(code, dom, { throwOnError: false, displayMode: false, strict: 'ignore' })
        } catch {
          dom.textContent = code
        }
      })
      .catch(() => {})
  }

  render()

  dom.addEventListener('click', (e) => {
    if (!view.editable) return
    e.preventDefault()
    e.stopPropagation()
    openInlineMathPopover(view, dom, String(node.attrs.value ?? ''), getPos)
  })

  return {
    dom,
    update(nextNode) {
      if (nextNode.type !== node.type) return false
      const changed = nextNode.attrs.value !== node.attrs.value
      node = nextNode
      if (changed) render()
      return true
    },
    selectNode() {
      dom.classList.add('ProseMirror-selectednode')
    },
    deselectNode() {
      dom.classList.remove('ProseMirror-selectednode')
    },
    stopEvent: () => true,
    ignoreMutation: () => true,
  }
})

/** Typing `$E=mc^2$` converts into `math_inline`; typing `$$ ` starts a display LaTeX block. */
export const inlineMathInputRule = $inputRule((ctx) => {
  const type = mathInlineSchema.type(ctx)
  return new InputRule(/(^|[^$\\])\$([^\s$](?:[^$]*?[^\s$\\])?)\$$/, (state, match, start, end) => {
    const prefix = match[1] ?? ''
    const expr = match[2] ?? ''
    const $start = state.doc.resolve(start)
    if ($start.parent.type.spec.code) return null
    if ($start.marks().some((m) => m.type.name === 'inlineCode')) return null
    const from = start + prefix.length
    return state.tr.replaceWith(from, end, type.create({ value: expr }))
  })
})

export const blockMathInputRule = $inputRule((ctx) => {
  const codeType = codeBlockSchema.type(ctx)
  return new InputRule(/^\$\$\s$/, (state, _match, start, end) => {
    const $start = state.doc.resolve(start)
    if ($start.parent.type.name !== 'paragraph' || $start.parent.content.size > end - start) return null
    const blockStart = $start.before()
    const blockEnd = $start.after()
    const node = codeType.create({ language: 'LaTeX' })
    const para = state.schema.nodes.paragraph?.create()
    const tr = para ? state.tr.replaceWith(blockStart, blockEnd, [node, para]) : state.tr.replaceWith(blockStart, blockEnd, node)
    return tr.setSelection(TextSelection.create(tr.doc, blockStart + 1))
  })
})

/** Toggles or inserts an inline LaTeX formula from the selection bubble toolbar. */
export function toggleInlineMath(view: EditorView) {
  const { state } = view
  const mathType = state.schema.nodes.math_inline
  if (!mathType) return
  const sel = state.selection
  if (sel instanceof NodeSelection && sel.node.type === mathType) {
    const raw = String(sel.node.attrs.value ?? '')
    view.dispatch(state.tr.replaceSelectionWith(state.schema.text(raw), false))
    view.focus()
    return
  }
  const selectedText = state.doc.textBetween(sel.from, sel.to, ' ').replace(/^\$+|\$+$/g, '').trim()
  const value = selectedText || 'x'
  const pos = sel.from
  const tr = state.tr.replaceSelectionWith(mathType.create({ value }), false)
  view.dispatch(tr)
  if (!selectedText) {
    requestAnimationFrame(() => {
      const dom = view.nodeDOM(pos) as HTMLElement | null
      if (dom) openInlineMathPopover(view, dom, value, () => pos)
    })
  } else {
    view.focus()
  }
}

export const mathPlugins = [
  remarkMathPlugin,
  remarkMathTransform,
  blockLatexSchema,
  mathInlineSchema,
  mathInlineView,
  inlineMathInputRule,
  blockMathInputRule,
].flat()
