// HTML `<details>` / `<summary>` collapsible blocks.
//
// Standard Markdown / GitHub syntax:
//
//   <details>
//   <summary>👉 点击查看参考代码</summary>
//
//   ```python
//   print("hello")
//   ```
//
//   </details>
//
// Parsed into first-class `details` + `details_summary` ProseMirror nodes so rich blocks
// (code, lists, tables, images, callouts, nested details) edit naturally inside and save
// back as standard `<details>` markdown without rewriting to another dialect. Collapse
// state is per-view (seeded from the `open` attribute) and never dirties the document.

import type { Ctx } from '@milkdown/kit/ctx'
import { InputRule } from '@milkdown/kit/prose/inputrules'
import type { Node as PMNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey, Selection, TextSelection } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view'
import { $inputRule, $nodeSchema, $prose, $remark } from '@milkdown/kit/utils'

interface MdNode {
  type: string
  value?: string
  open?: boolean
  children?: MdNode[]
  [key: string]: unknown
}

const BLOCK_PARENTS = new Set(['root', 'listItem', 'blockquote', 'footnoteDefinition', 'details'])
const OPEN_TAG_STICKY = /<details(\s[^>]*)?>/iy
const CLOSE_TAG_STICKY = /<\/details\s*>/iy
const OPEN_ATTR = /\bopen(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/i
const SUMMARY_LEAD = /^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/i
const CLOSE_ONLY = /^\s*<\/details\s*>\s*$/i
const HAS_DETAILS = /<\/?details(?:\s|>|$)/i
const ALIGN_DIV_OPEN = /^<div\s+(?:align\s*=\s*(?:"(?:left|center|right|justify)"|'(?:left|center|right|justify)'|(?:left|center|right|justify))|style\s*=\s*(?:"\s*text-align\s*:\s*(?:left|center|right|justify)\s*;?\s*"|'\s*text-align\s*:\s*(?:left|center|right|justify)\s*;?\s*'))\s*>/i
const OUTER_HTML_OPEN = /^<(table|figure|dl|section|article|aside|header|footer|nav|main|blockquote|ul|ol|div|p|pre)(?:\s[^>]*)?>/i

/** True when `html` is a self-contained non-align HTML block (e.g. `<table>...<details>...</details>...</table>`) that should stay intact as an `htmlBlock`. */
function isSelfContainedOuterHtml(html: string): boolean {
  const trimmed = html.trim()
  if (ALIGN_DIV_OPEN.test(trimmed)) return false
  const m = OUTER_HTML_OPEN.exec(trimmed)
  if (!m) return false
  return new RegExp(`</${m[1]}\\s*>$`, 'i').test(trimmed)
}
const INLINE_HTML_MAP: [RegExp, string][] = [
  [/<(?:b|strong)(?:\s[^>]*)?>([\s\S]*?)<\/(?:b|strong)\s*>/gi, '**$1**'],
  [/<(?:i|em)(?:\s[^>]*)?>([\s\S]*?)<\/(?:i|em)\s*>/gi, '*$1*'],
  [/<code(?:\s[^>]*)?>([\s\S]*?)<\/code\s*>/gi, '`$1`'],
  [/<(?:del|s)(?:\s[^>]*)?>([\s\S]*?)<\/(?:del|s)\s*>/gi, '~~$1~~'],
]

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** Extract the raw HTML string if `node` is a standalone HTML block (bare or wrapped by remarkHtmlTransformer). */
function pureHtmlValue(node: MdNode): string | null {
  if (node.type === 'html' && typeof node.value === 'string') return node.value
  if (node.type === 'paragraph' && node.children?.length) {
    const parts = node.children.filter((c) => !(c.type === 'text' && !String(c.value ?? '').trim()))
    if (parts.length && parts.every((c) => c.type === 'html' && typeof c.value === 'string')) {
      return parts.map((c) => c.value!).join('')
    }
  }
  return null
}

/** Wrap direct block-level `html` children in paragraphs so Milkdown's inline `html` schema accepts them. */
function wrapBlockHtml(node: MdNode): MdNode {
  if (!node.children) return node
  const isContainer = BLOCK_PARENTS.has(node.type)
  node.children = node.children.map((child) => {
    if (isContainer && child.type === 'html') return { type: 'paragraph', children: [child] }
    return wrapBlockHtml(child)
  })
  return node
}

type HtmlSegment =
  | { kind: 'open'; open: boolean; raw: string }
  | { kind: 'close'; raw: string }
  | { kind: 'frag'; value: string }

/**
 * Split a raw HTML string on `<details ...>` and `</details>` tags while skipping fenced
 * code blocks and HTML comments so examples inside code fences are not mistaken for tags.
 */
function scanHtmlTags(html: string): HtmlSegment[] {
  const out: HtmlSegment[] = []
  let bufStart = 0
  let i = 0
  let fence: string | null = null
  let atLineStart = true

  const flush = (end: number) => {
    if (end > bufStart) out.push({ kind: 'frag', value: html.slice(bufStart, end) })
  }

  while (i < html.length) {
    if (atLineStart) {
      // Fast pre-check: skip line slicing unless line starts with 0-3 spaces followed by ` or ~
      let sp = i
      while (sp < html.length && sp - i < 3 && html[sp] === ' ') sp++
      const fc = html[sp]
      if (fence !== null || fc === '`' || fc === '~') {
        const lineEnd = html.indexOf('\n', i)
        const end = lineEnd < 0 ? html.length : lineEnd
        if (fc === '`' || fc === '~') {
          const line = html.slice(i, end)
          const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line)
          if (fence !== null) {
            if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && line.slice(fm[0].length).trim() === '') {
              fence = null
            }
            i = lineEnd < 0 ? html.length : lineEnd + 1
            atLineStart = true
            continue
          }
          if (fm) {
            fence = fm[1]
            i = lineEnd < 0 ? html.length : lineEnd + 1
            atLineStart = true
            continue
          }
        } else if (fence !== null) {
          i = lineEnd < 0 ? html.length : lineEnd + 1
          atLineStart = true
          continue
        }
      }
    }

    if (html[i] === '\n') {
      atLineStart = true
      i++
      continue
    }

    if (html[i] === '<') {
      if (html.startsWith('<!--', i)) {
        const end = html.indexOf('-->', i + 4)
        i = end < 0 ? html.length : end + 3
        atLineStart = false
        continue
      }
      OPEN_TAG_STICKY.lastIndex = i
      const open = OPEN_TAG_STICKY.exec(html)
      if (open) {
        flush(i)
        out.push({ kind: 'open', open: Boolean(open[1] && OPEN_ATTR.test(open[1])), raw: open[0] })
        i += open[0].length
        bufStart = i
        atLineStart = false
        continue
      }
      CLOSE_TAG_STICKY.lastIndex = i
      const close = CLOSE_TAG_STICKY.exec(html)
      if (close) {
        flush(i)
        out.push({ kind: 'close', raw: close[0] })
        i += close[0].length
        bufStart = i
        atLineStart = false
        continue
      }
    }

    if (html[i] !== ' ' && html[i] !== '\t') atLineStart = false
    i++
  }

  flush(html.length)
  return out
}

type Token =
  | { kind: 'open'; open: boolean; orig: MdNode }
  | { kind: 'close'; orig: MdNode }
  | { kind: 'frag'; value: string; orig: MdNode }
  | { kind: 'node'; node: MdNode }
  | { kind: 'paraClose'; trimmed: MdNode; orig: MdNode }

function parseInlineSummary(raw: string, parseMd: (md: string) => MdNode): MdNode[] {
  let normalized = raw.trim().replace(/\r?\n/g, ' ')
  if (!normalized) return []
  for (const [re, rep] of INLINE_HTML_MAP) normalized = normalized.replace(re, rep)
  // Prefix with `x ` so block-level syntax like `1. `, `# `, `> ` or `---` stays inline phrasing.
  const parsed = parseMd('x ' + normalized)
  const first = parsed.children?.[0]
  if (first?.type === 'paragraph' && first.children?.length) {
    const lead = first.children[0]
    if (lead.type === 'text' && typeof lead.value === 'string' && lead.value.startsWith('x ')) {
      const rest = lead.value.slice(2)
      if (rest) lead.value = rest
      else first.children.shift()
      return first.children
    }
  }
  return [{ type: 'text', value: decodeEntities(normalized) }]
}

function parseBodyFragment(raw: string, parseMd: (md: string) => MdNode): MdNode[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const parsed = wrapBlockHtml(parseMd(trimmed))
  return parsed.children ?? []
}

interface FragItem {
  kind: 'frag'
  value: string
}

const isFrag = (item: MdNode | FragItem): item is FragItem => (item as FragItem).kind === 'frag'

function buildDetailsNode(open: boolean, items: (MdNode | FragItem)[], parseMd: (md: string) => MdNode): MdNode {
  let summaryChildren: MdNode[] = []
  let hasSummary = false
  const body: MdNode[] = []

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (!hasSummary && body.length === 0) {
      const rawHtml = isFrag(item) ? item.value : pureHtmlValue(item)
      if (rawHtml !== null) {
        const sm = SUMMARY_LEAD.exec(rawHtml)
        if (sm) {
          hasSummary = true
          summaryChildren = parseInlineSummary(sm[1], parseMd)
          const rest = rawHtml.slice(sm[0].length)
          body.push(...parseBodyFragment(rest, parseMd))
          continue
        }
      }
    }
    if (isFrag(item)) {
      body.push(...parseBodyFragment(item.value, parseMd))
    } else {
      body.push(item)
    }
  }

  if (body.length === 0) body.push({ type: 'paragraph', children: [] })
  const details: MdNode = {
    type: 'details',
    open,
    children: [{ type: 'detailsSummary', children: summaryChildren }, ...body],
  }
  convertContainer(details, parseMd)
  return details
}

/**
 * Convert matched `<details>...</details>` pairs inside a block container's children.
 * Any unmatched opening or closing tag is restored verbatim as its original mdast node.
 */
function convertContainer(node: MdNode, parseMd: (md: string) => MdNode) {
  const kids = node.children
  if (!kids?.length) return

  if (!BLOCK_PARENTS.has(node.type)) {
    for (const child of kids) convertContainer(child, parseMd)
    return
  }

  const mightHaveDetails = kids.some((child) => {
    const html = pureHtmlValue(child)
    if (html !== null) return HAS_DETAILS.test(html) && !isSelfContainedOuterHtml(html)
    if (child.type === 'paragraph' && child.children?.length) {
      const last = child.children[child.children.length - 1]
      return last.type === 'html' && typeof last.value === 'string' && CLOSE_ONLY.test(last.value)
    }
    return false
  })

  if (!mightHaveDetails) {
    for (const child of kids) convertContainer(child, parseMd)
    return
  }

  // Tokenize children into open/close/frag/node items while retaining originals for lossless rollback.
  const tokens: Token[] = []
  for (const child of kids) {
    const html = pureHtmlValue(child)
    if (html !== null && HAS_DETAILS.test(html) && !isSelfContainedOuterHtml(html)) {
      for (const seg of scanHtmlTags(html)) {
        if (seg.kind === 'open') tokens.push({ kind: 'open', open: seg.open, orig: child })
        else if (seg.kind === 'close') tokens.push({ kind: 'close', orig: child })
        else if (seg.value.trim()) tokens.push({ kind: 'frag', value: seg.value, orig: child })
      }
      continue
    }
    if (child.type === 'paragraph' && child.children && child.children.length > 1) {
      const last = child.children[child.children.length - 1]
      if (last.type === 'html' && typeof last.value === 'string' && CLOSE_ONLY.test(last.value)) {
        tokens.push({
          kind: 'paraClose',
          trimmed: { ...child, children: child.children.slice(0, -1) },
          orig: child,
        })
        continue
      }
    }
    tokens.push({ kind: 'node', node: child })
  }

  // Pair open/close tokens with a stack so only complete `<details>...</details>` blocks transform.
  const matched = new Map<number, number>()
  const openStack: number[] = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok.kind === 'open') {
      openStack.push(i)
    } else if ((tok.kind === 'close' || tok.kind === 'paraClose') && openStack.length > 0) {
      matched.set(openStack.pop()!, i)
    }
  }

  if (matched.size === 0) {
    for (const child of kids) convertContainer(child, parseMd)
    return
  }

  const splitOrigs = new Set<MdNode>()
  for (const [openIdx, closeIdx] of matched) {
    const openTok = tokens[openIdx]
    const closeTok = tokens[closeIdx]
    if ('orig' in openTok) splitOrigs.add(openTok.orig)
    if ('orig' in closeTok) splitOrigs.add(closeTok.orig)
  }

  const emitRange = (from: number, to: number, insideDetails: boolean): (MdNode | { kind: 'frag'; value: string })[] => {
    const out: (MdNode | { kind: 'frag'; value: string })[] = []
    const emittedOrig = new Set<MdNode>()
    let i = from
    while (i < to) {
      const tok = tokens[i]
      if (tok.kind === 'open' && matched.has(i)) {
        const closeIdx = matched.get(i)!
        const inner = emitRange(i + 1, closeIdx, true)
        const closeTok = tokens[closeIdx]
        if (closeTok.kind === 'paraClose') inner.push(closeTok.trimmed)
        out.push(buildDetailsNode(tok.open, inner, parseMd))
        i = closeIdx + 1
        continue
      }
      if (tok.kind === 'node') {
        convertContainer(tok.node, parseMd)
        out.push(tok.node)
      } else if (tok.kind === 'frag') {
        if (insideDetails) out.push({ kind: 'frag', value: tok.value })
        else if (splitOrigs.has(tok.orig)) {
          out.push(...parseBodyFragment(tok.value, parseMd))
        } else if (!emittedOrig.has(tok.orig)) {
          emittedOrig.add(tok.orig)
          out.push(tok.orig)
        }
      } else {
        // Unmatched open/close/paraClose: preserve original node untouched once.
        if (!emittedOrig.has(tok.orig)) {
          emittedOrig.add(tok.orig)
          out.push(tok.orig)
        }
      }
      i++
    }
    return out
  }

  node.children = emitRange(0, tokens.length, false) as MdNode[]
}

/** Exported for tests. */
export function convertDetails(tree: MdNode, parseMd: (md: string) => MdNode) {
  convertContainer(tree, parseMd)
}

/** Unified / remark plugin: parses `<details>` / `<summary>` HTML blocks and serializes them back to standard HTML markdown. */
export function remarkDetails(this: any) {
  const data = this.data()
  const toMarkdownExtensions: any[] = data.toMarkdownExtensions ?? (data.toMarkdownExtensions = [])
  toMarkdownExtensions.push({
    handlers: {
      detailsSummary(node: MdNode, _parent: MdNode, state: any, info: any) {
        const text = state.containerPhrasing(node, { ...info, before: '>', after: '<' })
        return text ? `<summary>${text}</summary>` : ''
      },
      details(node: MdNode, _parent: MdNode, state: any, info: any) {
        const openTag = node.open ? '<details open>' : '<details>'
        const kids = node.children ?? []
        const first = kids[0]
        const hasSummaryNode = first?.type === 'detailsSummary'
        const summaryStr = hasSummaryNode ? state.handle(first, node, state, info) : ''
        const bodyNodes = hasSummaryNode ? kids.slice(1) : kids
        const isSingleEmptyParagraph =
          bodyNodes.length === 1 && bodyNodes[0].type === 'paragraph' && !(bodyNodes[0].children?.length)
        const bodyStr =
          bodyNodes.length && !isSingleEmptyParagraph
            ? state.containerFlow({ type: 'root', children: bodyNodes }, info)
            : ''
        const head = summaryStr ? `${openTag}\n${summaryStr}` : openTag
        const parts = [head]
        if (bodyStr) parts.push(bodyStr)
        parts.push('</details>')
        return parts.join('\n\n')
      },
    },
  })
  const parseMd = (md: string) => this.parse(md) as MdNode
  return (tree: unknown) => {
    convertDetails(tree as MdNode, parseMd)
  }
}

export const detailsRemark = $remark('qj-details', () => remarkDetails)

export const detailsSummarySchema = $nodeSchema('details_summary', () => ({
  content: 'inline*',
  defining: true,
  isolating: true,
  parseDOM: [{ tag: 'summary' }, { tag: 'div[data-type="details-summary"]' }],
  toDOM: () => ['div', { class: 'ink-details-summary', 'data-type': 'details-summary' }, 0],
  parseMarkdown: {
    match: ({ type }) => type === 'detailsSummary',
    runner: (state, node, type) => {
      state.openNode(type).next(node.children).closeNode()
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'details_summary',
    runner: (state, node) => {
      state.openNode('detailsSummary')
      state.next(node.content)
      state.closeNode()
    },
  },
}))

export const detailsSchema = $nodeSchema('details', () => ({
  content: 'details_summary block+',
  group: 'block',
  defining: true,
  attrs: {
    open: {
      default: false,
      validate: 'boolean',
    },
  },
  parseDOM: [
    {
      tag: 'details',
      getAttrs: (dom) => ({ open: (dom as HTMLElement).hasAttribute('open') }),
    },
    {
      tag: 'div[data-type="details"]',
      getAttrs: (dom) => ({ open: (dom as HTMLElement).getAttribute('data-open') === 'true' }),
    },
  ],
  toDOM: (node) => [
    'div',
    {
      class: 'ink-details',
      'data-type': 'details',
      'data-open': String(Boolean(node.attrs.open)),
    },
    0,
  ],
  parseMarkdown: {
    match: ({ type }) => type === 'details',
    runner: (state, node, type) => {
      state.openNode(type, { open: Boolean(node.open) }).next(node.children).closeNode()
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'details',
    runner: (state, node) => {
      state.openNode('details', undefined, { open: Boolean(node.attrs.open) })
      state.next(node.content)
      state.closeNode()
    },
  },
}))

interface DetailsState {
  /** Positions (details node start) whose collapse state differs from their default (`!node.attrs.open`). */
  toggled: Set<number>
  /** Position (details node start) whose summary is currently in text-editing mode, or null. */
  editingSummary: number | null
  decos: DecorationSet
}

type DetailsMeta = { toggle?: number; expand?: number; editSummary?: number | null }

export const detailsKey = new PluginKey<DetailsState>('ink-details')

function isCollapsed(node: PMNode, pos: number, toggled: Set<number>): boolean {
  const collapsedByDefault = !node.attrs.open
  return collapsedByDefault !== toggled.has(pos)
}

function eventTargetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target
  if (target instanceof Node) return target.parentElement
  return null
}

function resolveDetailsFromWidget(view: EditorView, getPos: () => number | undefined): number | null {
  const widgetPos = getPos()
  if (widgetPos === undefined) return null
  const enc = findEnclosingDetails(view.state.doc.resolve(widgetPos))
  return enc ? enc.pos : null
}

function resolveDetailsFromSummaryDom(view: EditorView, summaryEl: HTMLElement): number | null {
  if (!view.dom.contains(summaryEl)) return null
  try {
    const pos = view.posAtDOM(summaryEl, 0)
    const enc = findEnclosingDetails(view.state.doc.resolve(pos))
    return enc ? enc.pos : null
  } catch {
    return null
  }
}

function selectionSummaryDetailsPos(sel: Selection): number | null {
  const { $from } = sel
  if ($from.parent.type.name !== 'details_summary' || $from.depth < 2) return null
  if ($from.node($from.depth - 1).type.name !== 'details') return null
  return $from.before($from.depth - 1)
}

function toggleDetails(view: EditorView, pos: number) {
  const { state } = view
  const node = state.doc.nodeAt(pos)
  if (!node || node.type.name !== 'details') return
  const prev = detailsKey.getState(state)
  const collapsing = prev ? !isCollapsed(node, pos, prev.toggled) : Boolean(node.attrs.open)
  let tr = state.tr.setMeta(detailsKey, { toggle: pos } as DetailsMeta)
  // If collapsing while the selection overlaps the hidden body, move caret out of the body
  // so it does not stay inside `display: none` (and won't trigger auto-expand).
  if (collapsing && view.editable) {
    const summaryEnd = pos + 1 + node.firstChild!.nodeSize
    const detailsEnd = pos + node.nodeSize
    const { from, to } = state.selection
    if (to > summaryEnd && from < detailsEnd) {
      tr = tr.setSelection(TextSelection.create(state.doc, summaryEnd - 1))
    }
    // Blur nested editors (e.g. CodeMirror inside a code block in the hidden body).
    const active = document.activeElement as HTMLElement | null
    const detailsDom = view.nodeDOM(pos) as HTMLElement | null
    if (active && detailsDom?.contains(active) && !active.closest('.ink-details-summary')) {
      active.blur()
    }
  }
  view.dispatch(tr)
}

function focusSummaryForEdit(view: EditorView, pos: number) {
  if (!view.editable) return
  const { state } = view
  const node = state.doc.nodeAt(pos)
  if (!node || node.type.name !== 'details') return
  const summaryEnd = pos + 1 + node.firstChild!.nodeSize
  const tr = state.tr
    .setSelection(TextSelection.create(state.doc, summaryEnd - 1))
    .setMeta(detailsKey, { editSummary: pos } as DetailsMeta)
  view.dispatch(tr)
  view.focus()
}

function headWidget(empty: boolean) {
  return (view: EditorView, getPos: () => number | undefined) => {
    const el = document.createElement('span')
    el.className = 'ink-details-head'
    el.contentEditable = 'false'

    const initialPos = resolveDetailsFromWidget(view, getPos)
    const initialNode = initialPos !== null ? view.state.doc.nodeAt(initialPos) : null
    const initialToggled = detailsKey.getState(view.state)?.toggled ?? new Set<number>()
    const collapsed = initialPos !== null && initialNode ? isCollapsed(initialNode, initialPos, initialToggled) : true

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'ink-details-toggle'
    btn.title = collapsed ? '展开' : '收起'
    btn.setAttribute('aria-expanded', String(!collapsed))
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>'
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
    })
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const pos = resolveDetailsFromWidget(view, getPos)
      if (pos !== null) toggleDetails(view, pos)
    })
    el.appendChild(btn)

    if (empty) {
      const ph = document.createElement('span')
      ph.className = 'ink-details-placeholder'
      ph.textContent = '详情'
      ph.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
      })
      ph.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        const pos = resolveDetailsFromWidget(view, getPos)
        if (pos !== null) toggleDetails(view, pos)
      })
      el.appendChild(ph)
    }

    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'ink-details-edit'
    editBtn.title = '编辑标题'
    editBtn.setAttribute('aria-label', '编辑标题')
    editBtn.innerHTML =
      '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 113 3L7 19l-4 1 1-4z"/></svg>'
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
    })
    editBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const pos = resolveDetailsFromWidget(view, getPos)
      if (pos !== null) focusSummaryForEdit(view, pos)
    })
    el.appendChild(editBtn)

    return el
  }
}

function blockDecorations(doc: PMNode, toggled: Set<number>, editingSummary: number | null, from: number, to: number): Decoration[] {
  const decos: Decoration[] = []
  doc.nodesBetween(from, to, (node: PMNode, pos: number) => {
    if (node.isTextblock || node.type.name === 'code_block') return false
    if (node.type.name !== 'details') return true
    const summary = node.firstChild
    if (!summary || summary.type.name !== 'details_summary') return true
    const collapsed = isCollapsed(node, pos, toggled)
    const empty = summary.content.size === 0
    const editing = editingSummary === pos
    const summaryPos = pos + 1
    const summaryEnd = summaryPos + summary.nodeSize
    const summaryClasses: string[] = []
    if (empty) summaryClasses.push('is-empty')
    if (editing) summaryClasses.push('is-editing')
    decos.push(
      Decoration.node(pos, pos + node.nodeSize, {
        class: collapsed ? 'ink-collapsed' : 'ink-expanded',
      }),
      Decoration.node(summaryPos, summaryEnd, {
        class: summaryClasses.join(' '),
      }),
      Decoration.widget(summaryPos + 1, headWidget(empty), {
        side: -1,
        ignoreSelection: true,
        stopEvent: (event) => /^(?:mouse|pointer|touch|click|dblclick)/.test(event.type),
        key: `details-head-${empty}`,
      }),
    )
    return true // allow nested details
  })
  return decos
}

function topLevelSpan(doc: PMNode, from: number, to: number): [number, number] {
  const a = doc.resolve(Math.max(0, Math.min(from, doc.content.size)))
  const b = doc.resolve(Math.max(0, Math.min(to, doc.content.size)))
  return [a.depth > 0 ? a.before(1) : a.pos, b.depth > 0 ? b.after(1) : b.pos]
}

/** Find the nearest enclosing `details` ancestor at depth `d`, or null. */
function findEnclosingDetails($pos: ReturnType<PMNode['resolve']>): { node: PMNode; pos: number; depth: number } | null {
  for (let d = $pos.depth; d > 0; d--) {
    const n = $pos.node(d)
    if (n.type.name === 'details') return { node: n, pos: $pos.before(d), depth: d }
  }
  return null
}

/** Ensure every collapsed `details` ancestor whose body contains `sel` is expanded. */
function expandForSelection(sel: Selection, toggled: Set<number>): Set<number> {
  const $pos = sel.$from
  let next = toggled
  for (let d = $pos.depth; d > 0; d--) {
    const n = $pos.node(d)
    if (n.type.name !== 'details') continue
    const pos = $pos.before(d)
    const summaryEnd = pos + 1 + n.firstChild!.nodeSize
    if (sel.from >= summaryEnd && isCollapsed(n, pos, next)) {
      if (next === toggled) next = new Set(toggled)
      if (next.has(pos)) next.delete(pos)
      else next.add(pos)
    }
  }
  return next
}

export const detailsPlugin = $prose(() => {
  let pressedDetailsPos: number | null = null

  return new Plugin<DetailsState>({
    key: detailsKey,
    state: {
      init: (_, state) => ({
        toggled: new Set(),
        editingSummary: null,
        decos: DecorationSet.create(state.doc, blockDecorations(state.doc, new Set(), null, 0, state.doc.content.size)),
      }),
      apply(tr, prev, oldState, newState) {
        const doc = newState.doc
        let toggled = prev.toggled
        if (tr.docChanged && toggled.size) {
          toggled = new Set()
          for (const p of prev.toggled) {
            const r = tr.mapping.mapResult(p, 1)
            if (!r.deleted && doc.nodeAt(r.pos)?.type.name === 'details') toggled.add(r.pos)
          }
        }
        let editingSummary = prev.editingSummary
        if (tr.docChanged && editingSummary !== null) {
          const r = tr.mapping.mapResult(editingSummary, 1)
          editingSummary = !r.deleted && doc.nodeAt(r.pos)?.type.name === 'details' ? r.pos : null
        }

        const meta = tr.getMeta(detailsKey) as DetailsMeta | undefined
        if (meta?.toggle !== undefined) {
          toggled = new Set(toggled)
          if (toggled.has(meta.toggle)) toggled.delete(meta.toggle)
          else toggled.add(meta.toggle)
          const selSummaryPos = selectionSummaryDetailsPos(newState.selection)
          if (editingSummary !== null && selSummaryPos !== editingSummary) editingSummary = null
          return {
            toggled,
            editingSummary,
            decos: DecorationSet.create(doc, blockDecorations(doc, toggled, editingSummary, 0, doc.content.size)),
          }
        }
        if (meta?.editSummary !== undefined) {
          editingSummary = meta.editSummary
          return {
            toggled,
            editingSummary,
            decos: DecorationSet.create(doc, blockDecorations(doc, toggled, editingSummary, 0, doc.content.size)),
          }
        }
        if (meta?.expand !== undefined) {
          const target = doc.nodeAt(meta.expand)
          let toggledChanged = false
          if (target?.type.name === 'details' && isCollapsed(target, meta.expand, toggled)) {
            toggled = new Set(toggled)
            if (toggled.has(meta.expand)) toggled.delete(meta.expand)
            else toggled.add(meta.expand)
            toggledChanged = true
          }
          const nextEditing = selectionSummaryDetailsPos(newState.selection)
          if (toggledChanged || nextEditing !== editingSummary) {
            editingSummary = nextEditing
            return {
              toggled,
              editingSummary,
              decos: DecorationSet.create(doc, blockDecorations(doc, toggled, editingSummary, 0, doc.content.size)),
            }
          }
        }

        let editingChanged = false
        if (tr.docChanged || !oldState.selection.eq(newState.selection)) {
          const selSummaryPos = selectionSummaryDetailsPos(newState.selection)
          if (selSummaryPos !== editingSummary) {
            editingSummary = selSummaryPos
            editingChanged = true
          }
          // If selection moved into a collapsed body (e.g. Undo/Redo), auto-expand so the caret stays visible.
          const expanded = expandForSelection(newState.selection, toggled)
          if (expanded !== toggled) {
            return {
              toggled: expanded,
              editingSummary,
              decos: DecorationSet.create(doc, blockDecorations(doc, expanded, editingSummary, 0, doc.content.size)),
            }
          }
        }

        if (!tr.docChanged) {
          if (editingChanged) {
            return {
              toggled,
              editingSummary,
              decos: DecorationSet.create(doc, blockDecorations(doc, toggled, editingSummary, 0, doc.content.size)),
            }
          }
          return toggled === prev.toggled && editingSummary === prev.editingSummary ? prev : { ...prev, toggled, editingSummary }
        }

        const ranges: [number, number][] = []
        tr.mapping.maps.forEach((map, i) => {
          const rest = tr.mapping.slice(i + 1)
          map.forEach((_os, _oe, ns, ne) => ranges.push([rest.map(ns, -1), rest.map(ne, 1)]))
        })
        if (editingChanged) {
          if (prev.editingSummary !== null) {
            const mapped = tr.mapping.map(prev.editingSummary, 1)
            ranges.push([mapped, mapped])
          }
          if (editingSummary !== null) ranges.push([editingSummary, editingSummary])
        }
        let decos = prev.decos.map(tr.mapping, doc)
        const spans = ranges.map(([a, b]) => topLevelSpan(doc, Math.min(a, b), Math.max(a, b))).sort((x, y) => x[0] - y[0])
        for (let i = 0; i < spans.length; i++) {
          const from = spans[i][0]
          let to = spans[i][1]
          while (i + 1 < spans.length && spans[i + 1][0] <= to) to = Math.max(to, spans[++i][1])
          const stale = decos.find(from, to).filter((d) => d.from >= from && d.to <= to)
          decos = decos.remove(stale).add(doc, blockDecorations(doc, toggled, editingSummary, from, to))
        }
        return { toggled, editingSummary, decos }
      },
    },
    view(editorView) {
      const syncToggleAttrs = () => {
        editorView.dom.querySelectorAll<HTMLElement>('.ink-details').forEach((box) => {
          const collapsed = box.classList.contains('ink-collapsed')
          const btn = box.querySelector<HTMLButtonElement>(':scope > .ink-details-summary > .ink-details-head > .ink-details-toggle')
          if (!btn) return
          const expanded = String(!collapsed)
          if (btn.getAttribute('aria-expanded') !== expanded) btn.setAttribute('aria-expanded', expanded)
          const title = collapsed ? '展开' : '收起'
          if (btn.title !== title) btn.title = title
        })
      }
      syncToggleAttrs()
      return {
        update(view, prevState) {
          if (detailsKey.getState(view.state) !== detailsKey.getState(prevState)) syncToggleAttrs()
        },
      }
    },
    props: {
      decorations: (state) => detailsKey.getState(state)?.decos,
      handleDOMEvents: {
        mousedown(view, event) {
          pressedDetailsPos = null
          if (event.button !== 0) return false
          const target = eventTargetElement(event.target)
          if (target?.closest('a[href], .ink-details-head')) return false
          const summaryEl = target?.closest('.ink-details-summary') as HTMLElement | null
          if (!summaryEl) return false
          const detailsPos = resolveDetailsFromSummaryDom(view, summaryEl)
          if (detailsPos === null) return false
          const pluginState = detailsKey.getState(view.state)
          if (view.editable && view.hasFocus() && pluginState?.editingSummary === detailsPos) return false
          pressedDetailsPos = detailsPos
          event.preventDefault()
          return true
        },
        click(view, event) {
          const pressed = pressedDetailsPos
          pressedDetailsPos = null
          const target = eventTargetElement(event.target)
          if (target?.closest('a[href], .ink-details-head')) return false
          const summaryEl = target?.closest('.ink-details-summary') as HTMLElement | null
          if (!summaryEl) return false
          const detailsPos = resolveDetailsFromSummaryDom(view, summaryEl)
          if (detailsPos === null) return false
          const pluginState = detailsKey.getState(view.state)
          if (view.editable && view.hasFocus() && pluginState?.editingSummary === detailsPos) return false
          if (pressed !== null) {
            if (pressed !== detailsPos) return false
          } else if (!view.state.selection.empty) {
            return false
          }
          event.preventDefault()
          toggleDetails(view, detailsPos)
          return true
        },
        blur(view) {
          pressedDetailsPos = null
          const pluginState = detailsKey.getState(view.state)
          if (pluginState?.editingSummary !== null) {
            view.dispatch(view.state.tr.setMeta(detailsKey, { editSummary: null } as DetailsMeta))
          }
          return false
        },
      },
      handleKeyDown(view, event) {
        if (!view.editable) return false
        const { state } = view
        const { selection, schema } = state
        const { $from, empty } = selection
        const pluginState = detailsKey.getState(state)
        const toggled = pluginState?.toggled ?? new Set<number>()

        // Inside details_summary
        if ($from.parent.type.name === 'details_summary') {
          const detailsPos = $from.before($from.depth - 1)
          const detailsNode = $from.node($from.depth - 1)
          const collapsed = isCollapsed(detailsNode, detailsPos, toggled)

          if (event.key === 'Escape') {
            event.preventDefault()
            view.dispatch(state.tr.setMeta(detailsKey, { editSummary: null } as DetailsMeta))
            return true
          }

          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            const summaryEnd = $from.after()
            let tr = state.tr
            if (!empty) tr = tr.deleteSelection()
            const tail = tr.doc.slice(tr.selection.from, tr.mapping.map(summaryEnd - 1)).content
            if (tail.size > 0) {
              tr = tr.delete(tr.selection.from, tr.mapping.map(summaryEnd - 1))
              const insertPos = tr.mapping.map(summaryEnd)
              tr = tr.insert(insertPos, schema.nodes.paragraph.create(null, tail))
              tr = tr.setSelection(TextSelection.create(tr.doc, insertPos + 1))
            } else {
              const bodyStart = tr.mapping.map(summaryEnd)
              tr = tr.setSelection(Selection.near(tr.doc.resolve(bodyStart)))
            }
            tr = tr.setMeta(detailsKey, { expand: detailsPos } as DetailsMeta)
            view.dispatch(tr.scrollIntoView())
            return true
          }

          if (event.key === 'Backspace' && empty && $from.parentOffset === 0) {
            event.preventDefault()
            // Only unwrap once the summary is already empty so backspacing text never destroys the wrapper.
            if ($from.parent.content.size > 0) return true
            const bodyNodes: PMNode[] = []
            for (let i = 1; i < detailsNode.childCount; i++) bodyNodes.push(detailsNode.child(i))
            const tr = state.tr.replaceWith(detailsPos, detailsPos + detailsNode.nodeSize, bodyNodes)
            tr.setSelection(Selection.near(tr.doc.resolve(detailsPos)))
            view.dispatch(tr.scrollIntoView())
            return true
          }

          if (collapsed && (event.key === 'ArrowDown' || (event.key === 'ArrowRight' && empty && $from.parentOffset === $from.parent.content.size))) {
            const after = detailsPos + detailsNode.nodeSize
            if (after < state.doc.content.size) {
              event.preventDefault()
              const tr = state.tr.setSelection(Selection.near(state.doc.resolve(after), 1))
              view.dispatch(tr.scrollIntoView())
              return true
            }
          }
          return false
        }

        // Pressing Enter on an empty last paragraph inside a details body exits the details block.
        if (event.key === 'Enter' && !event.shiftKey && empty && $from.parent.type.name === 'paragraph' && $from.parent.content.size === 0) {
          const enc = findEnclosingDetails($from)
          if (enc && $from.depth === enc.depth + 1) {
            const idx = $from.index(enc.depth)
            if (idx === enc.node.childCount - 1 && enc.node.childCount > 2) {
              event.preventDefault()
              const paraStart = $from.before()
              const paraEnd = $from.after()
              const afterDetails = enc.pos + enc.node.nodeSize
              let tr = state.tr.delete(paraStart, paraEnd)
              const insertAt = tr.mapping.map(afterDetails)
              tr = tr.insert(insertAt, schema.nodes.paragraph.create())
              tr = tr.setSelection(TextSelection.create(tr.doc, insertAt + 1))
              view.dispatch(tr.scrollIntoView())
              return true
            }
          }
        }

        // ArrowUp / ArrowLeft at the start of a block right after a collapsed details jumps into its summary.
        if ((event.key === 'ArrowUp' || event.key === 'ArrowLeft') && empty && $from.parentOffset === 0) {
          const blockStart = $from.before()
          if (blockStart > 0) {
            const $before = state.doc.resolve(blockStart)
            const prev = $before.nodeBefore
            if (prev?.type.name === 'details') {
              const prevPos = blockStart - prev.nodeSize
              if (isCollapsed(prev, prevPos, toggled)) {
                event.preventDefault()
                const summaryEnd = prevPos + 1 + prev.firstChild!.nodeSize - 1
                view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, summaryEnd)).scrollIntoView())
                return true
              }
            }
          }
        }

        return false
      },
    },
  })
})

/** Typing `<details> ` or `<details open> ` at the start of an otherwise empty paragraph creates a details block. */
export const detailsInputRule = $inputRule(
  (ctx: Ctx) =>
    new InputRule(/^<details(?:\s+(open))?>\s$/i, (state, match, start, end) => {
      const $start = state.doc.resolve(start)
      if ($start.parent.type.name !== 'paragraph' || $start.parentOffset !== 0) return null
      if ($start.parent.content.size !== end - start) return null
      const detailsType = detailsSchema.type(ctx)
      const summaryType = detailsSummarySchema.type(ctx)
      const open = Boolean(match[1])
      const node = detailsType.create({ open }, [summaryType.create(), state.schema.nodes.paragraph.create()])
      const blockStart = $start.before()
      const blockEnd = $start.after()
      const tr = state.tr.replaceWith(blockStart, blockEnd, node)
      // Keep newly typed details expanded while editing, cursor in summary.
      tr.setSelection(TextSelection.create(tr.doc, blockStart + 2))
      if (!open) tr.setMeta(detailsKey, { expand: blockStart } as DetailsMeta)
      return tr
    }),
)

export const detailsPlugins = [detailsRemark, detailsSummarySchema, detailsSchema, detailsPlugin, detailsInputRule].flat()
