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

import { htmlSchema } from '@milkdown/kit/preset/commonmark'
import type { Node as PMNode } from '@milkdown/kit/prose/model'
import type { EditorView, NodeView } from '@milkdown/kit/prose/view'
import { $markSchema, $nodeSchema, $remark, $view } from '@milkdown/kit/utils'
import DOMPurify from 'dompurify'

interface MdNode {
  type: string
  value?: string
  url?: string
  title?: string | null
  depth?: number
  align?: string
  tag?: string
  style?: string
  children?: MdNode[]
  [key: string]: unknown
}

const BLOCK_PARENTS = new Set(['root', 'listItem', 'blockquote', 'footnoteDefinition', 'details', 'htmlAlign'])
const PHRASING_PARENTS = new Set([
  'paragraph',
  'heading',
  'tableCell',
  'detailsSummary',
  'strong',
  'emphasis',
  'delete',
  'link',
  'htmlUnderline',
  'htmlMark',
  'htmlKbd',
  'htmlSub',
  'htmlSup',
  'htmlSmall',
  'htmlStyle',
])

const ATTR_RE = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+)))?/g
const OPEN_TAG_RE = /^<([a-zA-Z][a-zA-Z0-9-]*)(\s[^>]*)?>$/
const CLOSE_TAG_RE = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>$/
const SELF_CLOSING_RE = /^<([a-zA-Z][a-zA-Z0-9-]*)(\s[^>]*)?\s*\/>$/
const COMMENT_ONLY_RE = /^<!--[\s\S]*?-->$/
const BR_RE = /^<br\s*\/?>$/i
const HR_RE = /^<hr(?:\s[^>]*)?\/?>$/i
const ALIGN_VALUES = new Set(['left', 'center', 'right', 'justify'])

const INLINE_PAIRED_HTML_TAGS = new Set([
  'ruby',
  'abbr',
  'q',
  'cite',
  'var',
  'samp',
  'time',
  'dfn',
  'data',
  'bdi',
  'bdo',
  'progress',
  'meter',
  'audio',
  'video',
  'a',
  'span',
])

const BLOCK_HTML_TAGS = new Set([
  'table',
  'figure',
  'dl',
  'div',
  'center',
  'section',
  'article',
  'aside',
  'header',
  'footer',
  'nav',
  'main',
  'blockquote',
  'ul',
  'ol',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'pre',
  'address',
  'video',
  'audio',
  'picture',
  'iframe',
])

const SAFE_INLINE_STYLE_PROPS = new Set([
  'color',
  'background',
  'background-color',
  'font-size',
  'font-weight',
  'font-style',
  'text-decoration',
  'border-radius',
  'padding',
])

const SAFE_BLOCK_STYLE_PROPS = new Set([
  ...SAFE_INLINE_STYLE_PROPS,
  'text-align',
  'vertical-align',
  'width',
  'max-width',
  'min-width',
  'height',
  'max-height',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-color',
  'border-collapse',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'display',
  'justify-content',
  'align-items',
  'flex-wrap',
  'gap',
  'opacity',
  'line-height',
  'letter-spacing',
  'white-space',
  'list-style',
  'list-style-type',
])

const SAFE_DISPLAY_VALUES = new Set(['inline', 'inline-block', 'block', 'flex', 'inline-flex', 'grid', 'table', 'table-cell', 'none'])
const UNSAFE_CSS_VALUE = /url\s*\(|expression\s*\(|javascript:|vbscript:|@import|behavior\s*:/i
const UNSAFE_URL = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html):/i

const FONT_SIZE_MAP: Record<string, string> = {
  '1': '0.75em',
  '2': '0.875em',
  '3': '1em',
  '4': '1.125em',
  '5': '1.375em',
  '6': '1.75em',
  '7': '2.25em',
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function parseAttrs(raw: string | undefined): Record<string, string> {
  const attrs: Record<string, string> = {}
  if (!raw) return attrs
  for (const m of raw.matchAll(ATTR_RE)) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return attrs
}

/** Keep only safe CSS declarations from an inline `style` attribute. */
export function sanitizeStyle(style: string, allowBlock = false): string {
  const allowed = allowBlock ? SAFE_BLOCK_STYLE_PROPS : SAFE_INLINE_STYLE_PROPS
  const out: string[] = []
  for (const decl of style.split(';')) {
    const colon = decl.indexOf(':')
    if (colon < 0) continue
    const prop = decl.slice(0, colon).trim().toLowerCase()
    const val = decl.slice(colon + 1).trim()
    if (!prop || !val || !allowed.has(prop)) continue
    if (UNSAFE_CSS_VALUE.test(val)) continue
    if (prop === 'display' && !SAFE_DISPLAY_VALUES.has(val.toLowerCase())) continue
    out.push(`${prop}: ${val}`)
  }
  return out.join('; ')
}

function fontTagToStyle(attrs: Record<string, string>): string {
  const parts: string[] = []
  if (attrs.color && !UNSAFE_CSS_VALUE.test(attrs.color) && /^[#a-zA-Z0-9(),.%\s-]+$/.test(attrs.color)) {
    parts.push(`color: ${attrs.color.trim()}`)
  }
  if (attrs.size && FONT_SIZE_MAP[attrs.size.trim()]) {
    parts.push(`font-size: ${FONT_SIZE_MAP[attrs.size.trim()]}`)
  }
  return sanitizeStyle(parts.join('; '), false)
}

function safeHref(href: string | undefined): string | null {
  if (!href) return null
  const trimmed = href.trim()
  if (!trimmed || UNSAFE_URL.test(trimmed)) return null
  return trimmed
}

let purifier: ReturnType<typeof DOMPurify> | null = null

function getPurifier() {
  if (purifier) return purifier
  if (typeof window === 'undefined') return null
  const p = DOMPurify(window)
  p.addHook('afterSanitizeAttributes', (node) => {
    if (!(node instanceof Element)) return
    if (node.hasAttribute('style')) {
      const clean = sanitizeStyle(node.getAttribute('style') ?? '', true)
      if (clean) node.setAttribute('style', clean)
      else node.removeAttribute('style')
    }
    if (node.tagName === 'A' && node.getAttribute('target') === '_blank') {
      node.setAttribute('rel', 'noopener noreferrer')
    }
  })
  purifier = p
  return p
}

/** Sanitize arbitrary HTML for safe in-editor / share rendering. */
export function sanitizeHtml(raw: string): string {
  const p = getPurifier()
  if (!p) return ''
  return p.sanitize(raw, {
    USE_PROFILES: { html: true },
    ADD_TAGS: ['video', 'audio', 'source', 'track', 'picture'],
    ADD_ATTR: [
      'controls',
      'poster',
      'preload',
      'loop',
      'muted',
      'playsinline',
      'align',
      'colspan',
      'rowspan',
      'width',
      'height',
      'target',
      'rel',
      'start',
      'reversed',
      'datetime',
      'value',
      'min',
      'max',
      'low',
      'high',
      'optimum',
      'title',
      'alt',
      'src',
      'href',
      'style',
      'scope',
    ],
    FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'applet', 'form', 'input', 'textarea', 'select', 'button', 'meta', 'link', 'base'],
    FORBID_ATTR: ['srcdoc', 'autoplay', 'formaction'],
  })
}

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

function wrapBlockHtml(node: MdNode): MdNode {
  if (!node.children) return node
  const isContainer = BLOCK_PARENTS.has(node.type)
  node.children = node.children.map((child) => {
    if (isContainer && child.type === 'html') return { type: 'paragraph', children: [child] }
    return wrapBlockHtml(child)
  })
  return node
}

function parseAlignFromAttrs(attrs: Record<string, string>): string | null {
  const rawAlign = attrs.align?.trim().toLowerCase()
  if (rawAlign && ALIGN_VALUES.has(rawAlign)) return rawAlign
  if (attrs.style) {
    const m = /(?:^|;)\s*text-align\s*:\s*(left|center|right|justify)\s*(?:;|$)/i.exec(attrs.style)
    if (m) return m[1].toLowerCase()
  }
  return null
}

/** True if a `<div ...>` / `<p ...>` / `<h1..h6 ...>` tag carries only an alignment attribute (safe to lift into `htmlAlign`). */
function isAlignOnlyAttrs(attrs: Record<string, string>): boolean {
  for (const k of Object.keys(attrs)) {
    if (k === 'align') continue
    if (k === 'style') {
      const rest = attrs.style.replace(/(?:^|;)\s*text-align\s*:\s*(?:left|center|right|justify)\s*/gi, '').replace(/;/g, '').trim()
      if (!rest) continue
    }
    return false
  }
  return true
}

function parseInlineMarkdown(raw: string, parseMd: (md: string) => MdNode): MdNode[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const parsed = parseMd('x ' + trimmed)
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
  return [{ type: 'text', value: decodeEntities(trimmed) }]
}

/** Try converting a single self-contained aligned tag like `<h1 align="center">Title</h1>` or `<p align="center">Text</p>`. */
function trySingleAlignedBlock(html: string, parseMd: (md: string) => MdNode): MdNode | null {
  const trimmed = html.trim()
  const open = /^<(p|h[1-6]|center|div)(\s[^>]*)?>/i.exec(trimmed)
  if (!open) return null
  const tag = open[1].toLowerCase()
  const closeRe = new RegExp(`</${tag}\\s*>$`, 'i')
  if (!closeRe.test(trimmed)) return null
  const attrs = parseAttrs(open[2])
  const align = tag === 'center' ? 'center' : parseAlignFromAttrs(attrs)
  if (!align || !isAlignOnlyAttrs(attrs)) return null

  const inner = trimmed.slice(open[0].length).replace(closeRe, '')
  // Reject if inner contains another top-level closing tag of the same type (e.g. `<p align="center">a</p>\n<p>b</p>`).
  if (new RegExp(`</${tag}\\b`, 'i').test(inner)) return null

  if (tag.startsWith('h')) {
    const depth = Number(tag[1])
    const children = parseInlineMarkdown(inner, parseMd)
    const node: MdNode = {
      type: 'htmlAlign',
      align,
      tag,
      children: [{ type: 'heading', depth, children }],
    }
    convertTree(node, parseMd)
    return node
  }

  if (tag === 'p') {
    // If inner holds block-level tags or blank-line-separated paragraphs, keep as htmlBlock.
    if (/<(?:div|table|ul|ol|figure|dl|pre|blockquote|h[1-6])\b/i.test(inner) || /\r?\n\s*\r?\n/.test(inner.trim())) return null
    const children = parseInlineMarkdown(inner, parseMd)
    const node: MdNode = {
      type: 'htmlAlign',
      align,
      tag: 'p',
      children: [{ type: 'paragraph', children }],
    }
    convertTree(node, parseMd)
    return node
  }

  // <center>...</center> or <div align="...">...</div>
  const parsed = wrapBlockHtml(parseMd(inner.trim()))
  const body = parsed.children?.length ? parsed.children : [{ type: 'paragraph', children: [] }]
  const node: MdNode = {
    type: 'htmlAlign',
    align,
    tag,
    children: body,
  }
  convertTree(node, parseMd)
  return node
}

function isRenderableBlockHtml(html: string): boolean {
  const trimmed = html.trim()
  if (!trimmed) return false
  if (COMMENT_ONLY_RE.test(trimmed)) return true
  const m = /^<([a-zA-Z][a-zA-Z0-9-]*)(?:[\s/>]|$)/.exec(trimmed)
  if (!m) return false
  const tag = m[1].toLowerCase()
  if (!BLOCK_HTML_TAGS.has(tag)) return false
  if (SELF_CLOSING_RE.test(trimmed)) return true
  // Require the matching closing tag so incomplete fragments stay literal text.
  return new RegExp(`</${tag}\\s*>`, 'i').test(trimmed)
}

/** Check if an HTML string is just an opening `<div align="...">` or `<center>` tag. */
function matchAlignContainerOpen(html: string): { tag: 'div' | 'center'; align: string } | null {
  const trimmed = html.trim()
  const m = OPEN_TAG_RE.exec(trimmed)
  if (!m) return null
  const tag = m[1].toLowerCase()
  if (tag === 'center') {
    const attrs = parseAttrs(m[2])
    return Object.keys(attrs).length === 0 ? { tag: 'center', align: 'center' } : null
  }
  if (tag === 'div') {
    const attrs = parseAttrs(m[2])
    const align = parseAlignFromAttrs(attrs)
    if (align && isAlignOnlyAttrs(attrs)) return { tag: 'div', align }
  }
  return null
}

function matchClosingTag(html: string): string | null {
  const m = CLOSE_TAG_RE.exec(html.trim())
  return m ? m[1].toLowerCase() : null
}

/** Serialize phrasing mdast nodes back to HTML/text when combining paired complex inline HTML like `<ruby>` or `<abbr>`. */
function phrasingToHtml(nodes: MdNode[]): string {
  let out = ''
  for (const n of nodes) {
    if (n.type === 'html' && typeof n.value === 'string') out += n.value
    else if (n.type === 'text' && typeof n.value === 'string') out += n.value
    else if (n.type === 'inlineCode' && typeof n.value === 'string') out += `<code>${n.value}</code>`
    else if (n.type === 'strong') out += `<strong>${phrasingToHtml(n.children ?? [])}</strong>`
    else if (n.type === 'emphasis') out += `<em>${phrasingToHtml(n.children ?? [])}</em>`
    else if (n.type === 'delete') out += `<del>${phrasingToHtml(n.children ?? [])}</del>`
    else if (n.type === 'link') out += `<a href="${n.url ?? ''}">${phrasingToHtml(n.children ?? [])}</a>`
    else if (n.type === 'image') out += `<img src="${n.url ?? ''}" alt="${n.alt ?? ''}" />`
    else if (n.children) out += phrasingToHtml(n.children)
  }
  return out
}

function plainTextOnly(nodes: MdNode[]): string | null {
  let out = ''
  for (const n of nodes) {
    if (n.type === 'text' && typeof n.value === 'string') out += n.value
    else return null
  }
  return out
}

function convertInlineChildren(children: MdNode[]): MdNode[] {
  // Fast path: skip phrasing containers with no inline html nodes.
  if (!children.some((c) => c.type === 'html')) {
    for (const c of children) {
      if (c.children && PHRASING_PARENTS.has(c.type)) c.children = convertInlineChildren(c.children)
    }
    return children
  }

  interface Frame {
    tag: string
    rawOpen: string
    attrs: Record<string, string>
    openIndex: number
    nodes: MdNode[]
  }

  const stack: Frame[] = []
  const root: MdNode[] = []
  const current = () => (stack.length ? stack[stack.length - 1].nodes : root)

  const wrapPaired = (frame: Frame): MdNode | MdNode[] | null => {
    const { tag, attrs, rawOpen, nodes } = frame
    const noExtraAttrs = Object.keys(attrs).length === 0

    // 1. Editable first-class HTML marks
    if (tag === 'u' || tag === 'ins') return { type: 'htmlUnderline', tag, children: nodes }
    if (tag === 'mark') return { type: 'htmlMark', children: nodes }
    if (tag === 'kbd') return { type: 'htmlKbd', children: nodes }
    if (tag === 'sub') return { type: 'htmlSub', children: nodes }
    if (tag === 'sup') return { type: 'htmlSup', children: nodes }
    if (tag === 'small') return { type: 'htmlSmall', children: nodes }
    if (tag === 'span' && attrs.style) {
      const style = sanitizeStyle(attrs.style, false)
      if (style && Object.keys(attrs).every((k) => k === 'style')) {
        return { type: 'htmlStyle', style, children: nodes }
      }
    }
    if (tag === 'font') {
      const style = fontTagToStyle(attrs)
      if (style) return { type: 'htmlStyle', style, children: nodes }
    }

    // 2. Native Markdown equivalents (only when bare / safe)
    if ((tag === 'b' || tag === 'strong') && noExtraAttrs) return { type: 'strong', children: nodes }
    if ((tag === 'i' || tag === 'em') && noExtraAttrs) return { type: 'emphasis', children: nodes }
    if ((tag === 's' || tag === 'del' || tag === 'strike') && noExtraAttrs) return { type: 'delete', children: nodes }
    if (tag === 'code' && noExtraAttrs) {
      const text = plainTextOnly(nodes)
      if (text !== null) return { type: 'inlineCode', value: text }
    }
    if (tag === 'a') {
      const href = safeHref(attrs.href)
      const hasImage = nodes.some((n) => n.type === 'image' || (n.type === 'html' && /<img\b/i.test(n.value ?? '')))
      if (href && !attrs.style && !hasImage) {
        return { type: 'link', url: href, title: attrs.title || null, children: nodes }
      }
    }

    // 3. Paired complex inline HTML (e.g. <ruby>, <abbr>, <a ...><img ...></a>, <progress>, <video>)
    if (INLINE_PAIRED_HTML_TAGS.has(tag)) {
      return { type: 'html', value: `${rawOpen}${phrasingToHtml(nodes)}</${tag}>` }
    }

    return null
  }

  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (child.type === 'html' && typeof child.value === 'string') {
      const trimmed = child.value.trim()
      const openM = OPEN_TAG_RE.exec(trimmed)
      if (openM) {
        const tag = openM[1].toLowerCase()
        const isKnownInline =
          tag === 'u' ||
          tag === 'ins' ||
          tag === 'mark' ||
          tag === 'kbd' ||
          tag === 'sub' ||
          tag === 'sup' ||
          tag === 'small' ||
          tag === 'font' ||
          tag === 'b' ||
          tag === 'strong' ||
          tag === 'i' ||
          tag === 'em' ||
          tag === 's' ||
          tag === 'del' ||
          tag === 'strike' ||
          tag === 'code' ||
          INLINE_PAIRED_HTML_TAGS.has(tag)
        if (isKnownInline) {
          stack.push({ tag, rawOpen: trimmed, attrs: parseAttrs(openM[2]), openIndex: i, nodes: [] })
          continue
        }
      }
      const closeM = CLOSE_TAG_RE.exec(trimmed)
      if (closeM) {
        const tag = closeM[1].toLowerCase()
        let matchIdx = -1
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s].tag === tag) {
            matchIdx = s
            break
          }
        }
        if (matchIdx >= 0) {
          // Unwind any unclosed inner frames verbatim into the matched frame.
          while (stack.length - 1 > matchIdx) {
            const unclosed = stack.pop()!
            current().push({ type: 'html', value: unclosed.rawOpen }, ...unclosed.nodes)
          }
          const frame = stack.pop()!
          const wrapped = wrapPaired(frame)
          if (wrapped) {
            if (Array.isArray(wrapped)) current().push(...wrapped)
            else current().push(wrapped)
          } else {
            current().push({ type: 'html', value: frame.rawOpen }, ...frame.nodes, child)
          }
          continue
        }
      }
      current().push(child)
      continue
    }

    if (child.children && PHRASING_PARENTS.has(child.type)) {
      child.children = convertInlineChildren(child.children)
    }
    current().push(child)
  }

  // Unwind any remaining unclosed opening tags verbatim.
  while (stack.length > 0) {
    const unclosed = stack.pop()!
    current().push({ type: 'html', value: unclosed.rawOpen }, ...unclosed.nodes)
  }

  return root
}

function convertTree(node: MdNode, parseMd: (md: string) => MdNode) {
  const kids = node.children
  if (!kids?.length) return

  if (PHRASING_PARENTS.has(node.type)) {
    node.children = convertInlineChildren(kids)
    return
  }

  if (!BLOCK_PARENTS.has(node.type)) {
    for (const child of kids) convertTree(child, parseMd)
    return
  }

  // Pass 1: pair multi-block `<div align="...">...</div>` and `<center>...</center>` wrappers.
  const openStack: { idx: number; tag: 'div' | 'center'; align: string }[] = []
  const pairs = new Map<number, { closeIdx: number; tag: 'div' | 'center'; align: string }>()
  for (let i = 0; i < kids.length; i++) {
    const html = pureHtmlValue(kids[i])
    if (html === null) continue
    const open = matchAlignContainerOpen(html)
    if (open) {
      openStack.push({ idx: i, ...open })
      continue
    }
    const closeTag = matchClosingTag(html)
    if (closeTag && (closeTag === 'div' || closeTag === 'center')) {
      for (let s = openStack.length - 1; s >= 0; s--) {
        if (openStack[s].tag === closeTag) {
          const popped = openStack.splice(s, 1)[0]
          pairs.set(popped.idx, { closeIdx: i, tag: popped.tag, align: popped.align })
          break
        }
      }
    }
  }

  const out: MdNode[] = []
  const walkRange = (from: number, to: number, target: MdNode[]) => {
    let i = from
    while (i < to) {
      const pair = pairs.get(i)
      if (pair && pair.closeIdx < to) {
        const inner: MdNode[] = []
        walkRange(i + 1, pair.closeIdx, inner)
        if (inner.length === 0) inner.push({ type: 'paragraph', children: [] })
        target.push({ type: 'htmlAlign', align: pair.align, tag: pair.tag, children: inner })
        i = pair.closeIdx + 1
        continue
      }

      const child = kids[i]
      const html = pureHtmlValue(child)
      if (html !== null) {
        const trimmed = html.trim()
        if (HR_RE.test(trimmed)) {
          target.push({ type: 'thematicBreak' })
          i++
          continue
        }
        const aligned = trySingleAlignedBlock(trimmed, parseMd)
        if (aligned) {
          target.push(aligned)
          i++
          continue
        }
        if (isRenderableBlockHtml(trimmed)) {
          target.push({ type: 'htmlBlock', value: trimmed })
          i++
          continue
        }
      }

      convertTree(child, parseMd)
      target.push(child)
      i++
    }
  }

  walkRange(0, kids.length, out)
  node.children = out
}

/** Exported for tests. */
export function convertHtmlCompat(tree: MdNode, parseMd: (md: string) => MdNode) {
  convertTree(tree, parseMd)
}

/** Unified / remark plugin for extended HTML marks, aligned blocks and raw HTML blocks. */
export function remarkHtmlCompat(this: any) {
  const data = this.data()
  const toMarkdownExtensions: any[] = data.toMarkdownExtensions ?? (data.toMarkdownExtensions = [])
  toMarkdownExtensions.push({
    handlers: {
      htmlUnderline(node: MdNode, _parent: MdNode, state: any, info: any) {
        const tag = node.tag === 'ins' ? 'ins' : 'u'
        const text = state.containerPhrasing(node, { ...info, before: '>', after: '<' })
        return `<${tag}>${text}</${tag}>`
      },
      htmlMark(node: MdNode, _parent: MdNode, state: any, info: any) {
        const text = state.containerPhrasing(node, { ...info, before: '>', after: '<' })
        return `<mark>${text}</mark>`
      },
      htmlKbd(node: MdNode, _parent: MdNode, state: any, info: any) {
        const text = state.containerPhrasing(node, { ...info, before: '>', after: '<' })
        return `<kbd>${text}</kbd>`
      },
      htmlSub(node: MdNode, _parent: MdNode, state: any, info: any) {
        const text = state.containerPhrasing(node, { ...info, before: '>', after: '<' })
        return `<sub>${text}</sub>`
      },
      htmlSup(node: MdNode, _parent: MdNode, state: any, info: any) {
        const text = state.containerPhrasing(node, { ...info, before: '>', after: '<' })
        return `<sup>${text}</sup>`
      },
      htmlSmall(node: MdNode, _parent: MdNode, state: any, info: any) {
        const text = state.containerPhrasing(node, { ...info, before: '>', after: '<' })
        return `<small>${text}</small>`
      },
      htmlStyle(node: MdNode, _parent: MdNode, state: any, info: any) {
        const text = state.containerPhrasing(node, { ...info, before: '>', after: '<' })
        const style = typeof node.style === 'string' ? node.style : ''
        return style ? `<span style="${style}">${text}</span>` : text
      },
      htmlAlign(node: MdNode, _parent: MdNode, state: any, info: any) {
        const align = typeof node.align === 'string' && ALIGN_VALUES.has(node.align) ? node.align : 'center'
        const tag = typeof node.tag === 'string' ? node.tag : 'div'
        const kids = node.children ?? []
        if (tag === 'p' && kids.length === 1 && kids[0].type === 'paragraph') {
          const text = state.containerPhrasing(kids[0], { ...info, before: '>', after: '<' })
          return `<p align="${align}">${text}</p>`
        }
        if (/^h[1-6]$/.test(tag) && kids.length === 1 && kids[0].type === 'heading' && `h${kids[0].depth}` === tag) {
          const text = state.containerPhrasing(kids[0], { ...info, before: '>', after: '<' })
          return `<${tag} align="${align}">${text}</${tag}>`
        }
        const body = state.containerFlow({ type: 'root', children: kids }, info)
        if (tag === 'center') return `<center>\n\n${body}\n\n</center>`
        return `<div align="${align}">\n\n${body}\n\n</div>`
      },
      htmlBlock(node: MdNode) {
        return typeof node.value === 'string' ? node.value : ''
      },
    },
  })
  const parseMd = (md: string) => this.parse(md) as MdNode
  return (tree: unknown) => {
    convertHtmlCompat(tree as MdNode, parseMd)
  }
}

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

function createHtmlBlockView(initialNode: PMNode, view: EditorView, getPos: () => number | undefined): NodeView {
  let currentNode = initialNode
  let editing = false

  const dom = document.createElement('div')
  dom.className = 'ink-html-block'
  dom.setAttribute('data-type', 'html-block')
  dom.contentEditable = 'false'

  const preview = document.createElement('div')
  preview.className = 'ink-html-block-preview'

  const editBtn = document.createElement('button')
  editBtn.type = 'button'
  editBtn.className = 'ink-html-edit-btn'
  editBtn.textContent = '编辑 HTML'

  const editorWrap = document.createElement('div')
  editorWrap.className = 'ink-html-editor'
  editorWrap.hidden = true

  const textarea = document.createElement('textarea')
  textarea.className = 'ink-html-textarea'
  textarea.spellcheck = false

  const actions = document.createElement('div')
  actions.className = 'ink-html-editor-actions'
  const hint = document.createElement('span')
  hint.className = 'ink-html-editor-hint'
  hint.textContent = 'HTML 源码'
  const doneBtn = document.createElement('button')
  doneBtn.type = 'button'
  doneBtn.className = 'ink-html-done-btn'
  doneBtn.textContent = '完成'
  actions.append(hint, doneBtn)
  editorWrap.append(actions, textarea)

  dom.append(editBtn, preview, editorWrap)

  const renderPreview = (value: string) => {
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
    }
  }

  const openEditor = () => {
    if (!view.editable || editing) return
    editing = true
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
      currentNode = node
      if (!editing) renderPreview(node.attrs.value)
      return true
    },
    stopEvent(event) {
      if (editing) return true
      if (!(event.target instanceof Node)) return false
      if (editBtn.contains(event.target) || editorWrap.contains(event.target)) return true
      const el = event.target instanceof Element ? event.target : event.target.parentElement
      if (el && preview.contains(el) && el.closest('summary, details, video, audio, a[href]')) return true
      return false
    },
    ignoreMutation: () => true,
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
  const dom = document.createElement('span')
  renderInlineHtmlDom(dom, initialNode.attrs.value ?? '')
  return {
    dom,
    update(node) {
      if (node.type !== currentNode.type) return false
      if (node.attrs.value !== currentNode.attrs.value) {
        renderInlineHtmlDom(dom, node.attrs.value ?? '')
      }
      currentNode = node
      return true
    },
    ignoreMutation: () => true,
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
