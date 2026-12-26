// Unified read-only Markdown compiler (`unified` + `remark-parse` + `remark-gfm` + `remark-math`
// + `remark-cjk-friendly`) with ZERO `@milkdown/*` / ProseMirror runtime coupling AND top-level
// FNV-1a block-cached incremental compilation (`compileMarkdownBlocks`) for ~1.3 ms Split Preview!

import DOMPurify from 'dompurify'
import remarkCjkFriendly from 'remark-cjk-friendly'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { classifyAttachmentUrl, renderAttachmentCardHtml } from './attachmentUtils'
import { CALLOUT_ICON, CALLOUT_LABEL, CALLOUT_STYLE_OF } from './calloutAst'
import { convertDetails, type DetailsMdNode } from './detailsAst'
import { convertHtmlCompat, sanitizeHtml, sanitizeStyle, type HtmlCompatMdNode } from './htmlCompatAst'
import { convertHtmlImages, convertStandaloneImages, fixImageRatios, isImageRatio, type ImageMdNode } from './imageAst'
import { DRAWINGS, isDrawingKind } from './previews'

export interface CompiledSpecialItem {
  kind: 'math-block' | 'math-inline' | 'diagram' | 'table' | 'drawing' | 'code'
  lang?: string
  code: string
}

export interface CompiledHeading {
  level: number
  text: string
  id: string
}

export interface CompiledMarkdownResult {
  html: string
  specials: Map<string, CompiledSpecialItem>
  headings: CompiledHeading[]
  hasMath: boolean
  hasMermaid: boolean
}

export interface CompiledMarkdownBlock {
  /** Content + resolved-slug key uniquely identifying this block's rendered output */
  key: string
  html: string
  specials: Map<string, CompiledSpecialItem>
  headings: CompiledHeading[]
  hasMath: boolean
  hasMermaid: boolean
}

interface MdNode {
  type: string
  value?: string
  url?: string
  alt?: string | null
  title?: string | null
  lang?: string | null
  depth?: number
  ordered?: boolean
  start?: number | null
  checked?: boolean | null
  align?: (string | null)[] | string
  tag?: string
  style?: string
  open?: boolean
  children?: MdNode[]
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
  [key: string]: unknown
}

const CALLOUT_MARKER = /^\s*\[!([A-Za-z]+)\]([+-]?)[ \t]*/
const UNSAFE_URL = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html):/i
const REF_DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m
const HEADING_LINE = /^ {0,3}#{1,6}(?:[ \t]|$)/
const FENCE_LINE = /^ *(`{3,}|~{3,})/
const COL0_FENCE = /^ {0,3}(`{3,}|~{3,})/
const LIST_ITEM_LINE = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]/
const INDENTED_CONTINUATION = /^(?: {2,}|\t)/
const HTML_RAW_OPEN = /^ {0,3}<(script|pre|style|textarea)(?:[\s>]|$)/i
const HTML_CONTAINER_TAG =
  /<(\/)?(details|div|center|table|figure|dl|section|article|aside|header|footer|nav|main|blockquote|ul|ol)(?:\s[^>]*)?>/gi

const escHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const safeUrl = (u: string | undefined | null): string => {
  const s = String(u ?? '').trim()
  if (!s || UNSAFE_URL.test(s)) return ''
  return s
}

/** Fast deterministic dual-seed FNV-1a content hash for top-level block caching. */
export function hashMarkdownBlock(s: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x5bd1e995)
  }
  return (a >>> 0).toString(36) + '_' + (b >>> 0).toString(36) + '_' + s.length.toString(36)
}

/** Generates a deterministic URL-safe heading slug supporting both Latin and CJK characters. */
export function slugifyHeading(rawText: string, seen?: Map<string, number>): string {
  const base =
    rawText
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'section'
  if (!seen) return base
  const count = seen.get(base) ?? 0
  seen.set(base, count + 1)
  return count === 0 ? base : `${base}-${count + 1}`
}

function extractText(node: MdNode): string {
  if (typeof node.value === 'string') return node.value
  if (node.type === 'image') return String(node.alt ?? '')
  if (!node.children) return ''
  return node.children.map(extractText).join('')
}

const baseProcessor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkCjkFriendly)

function parseRawMd(source: string): MdNode {
  const tree = baseProcessor.parse(source)
  return baseProcessor.runSync(tree, source) as unknown as MdNode
}

function guardInlineMathCurrency(node: MdNode, source: string) {
  if (!node.children) return
  for (let i = 0; i < node.children.length; i++) {
    const ch = node.children[i]
    if (ch.type === 'inlineMath') {
      const val = String(ch.value ?? '')
      const start = ch.position?.start?.offset
      const end = ch.position?.end?.offset
      const raw = typeof start === 'number' && typeof end === 'number' && source ? source.slice(start, end) : `$${val}$`
      const nextChar = typeof end === 'number' && source ? source[end] ?? '' : ''
      const prevChar = typeof start === 'number' && start > 0 && source ? source[start - 1] ?? '' : ''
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
    guardInlineMathCurrency(ch, source)
  }
}

function renderDrawingHtml(kind: string, content: string): string {
  const meta = DRAWINGS[kind as keyof typeof DRAWINGS]
  if (!meta) return ''
  let svgId = ''
  try {
    const parsed = JSON.parse(content)
    if (parsed && typeof parsed.svg === 'string' && /^[0-9a-zA-Z_-]{8,40}$/.test(parsed.svg)) {
      svgId = parsed.svg
    }
  } catch {
    /* ignore */
  }
  if (svgId) {
    const src = `/files/${escHtml(svgId)}/${meta.svgName}`
    return `<div class="ink-drawing ink-drawing-${escHtml(kind)}" data-qj-lightbox-media><img src="${src}" alt="${escHtml(meta.label)}" loading="lazy" decoding="async" /></div>`
  }
  return `<div class="ink-drawing ink-drawing-${escHtml(kind)}"><div class="ink-drawing-empty">${escHtml(meta.empty)}</div></div>`
}

function renderCodeBlockShell(id: string, lang: string | undefined, code: string): string {
  return (
    `<div class="milkdown-code-block qj-ro-code" data-qj-code-id="${escHtml(id)}" data-qj-lang="${escHtml(lang || '')}">` +
    `<div class="qj-ro-code-bar">` +
    `<span class="qj-ro-code-lang">${escHtml(lang || '')}</span>` +
    `<button type="button" class="qj-ro-code-copy" data-qj-copy>复制</button>` +
    `</div>` +
    `<pre><code>${escHtml(code)}</code></pre>` +
    `</div>`
  )
}

function standaloneAttachmentFromParagraph(node: MdNode): ReturnType<typeof classifyAttachmentUrl> {
  if (node.type !== 'paragraph' || !node.children?.length) return null
  const nonEmpty = node.children.filter((c) => !(c.type === 'text' && !String(c.value ?? '').trim()))
  if (nonEmpty.length !== 1 || nonEmpty[0].type !== 'link') return null
  const link = nonEmpty[0]
  const href = safeUrl(link.url)
  if (!href) return null
  const parsed = classifyAttachmentUrl(href, extractText(link))
  if (!parsed || parsed.kind === 'image') return null
  return parsed
}

let shareSanitizer: ReturnType<typeof DOMPurify> | null = null
export function sanitizeDiagramSvg(svgHtml: string): string {
  if (typeof window === 'undefined') return svgHtml
  shareSanitizer ??= DOMPurify(window)
  return shareSanitizer.sanitize(svgHtml, {
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
    ADD_TAGS: ['foreignObject'],
    ADD_ATTR: ['xmlns', 'style', 'class', 'viewBox', 'transform', 'marker-end', 'marker-start'],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
  })
}

/**
 * Compilation core for either a full document or an isolated top-level block slice, using
 * `idPrefix` so special/code placeholders stay collision-free across independently cached blocks.
 */
function compileChunkInternal(
  normalized: string,
  idPrefix: string,
  seenSlugs: Map<string, number>,
): CompiledMarkdownResult {
  const tree = parseRawMd(normalized)

  guardInlineMathCurrency(tree, normalized)
  convertDetails(tree as DetailsMdNode, parseRawMd as unknown as (md: string) => DetailsMdNode)
  convertHtmlImages(tree as ImageMdNode)
  convertStandaloneImages(tree as ImageMdNode)
  fixImageRatios(tree as ImageMdNode)
  convertHtmlCompat(
    tree as unknown as HtmlCompatMdNode,
    parseRawMd as unknown as (md: string) => HtmlCompatMdNode,
  )

  const specials = new Map<string, CompiledSpecialItem>()
  const headings: CompiledHeading[] = []
  let hasMath = false
  let hasMermaid = false
  let seq = 0

  const putSpecial = (item: CompiledSpecialItem, inline = false): string => {
    const id = `${idPrefix}-sp-${++seq}`
    specials.set(id, item)
    return inline ? `<span data-qj-sp="${id}">${escHtml(item.code)}</span>` : `<div data-qj-sp="${id}"></div>`
  }

  const renderChildren = (nodes: MdNode[] | undefined): string => {
    if (!nodes?.length) return ''
    return nodes.map(renderNode).join('')
  }

  const renderCalloutBlockquote = (bq: MdNode): string | null => {
    const kids = bq.children ?? []
    const first = kids[0]
    if (!first || first.type !== 'paragraph' || !first.children?.length) return null
    const lead = first.children[0]
    if (lead.type !== 'text' || typeof lead.value !== 'string') return null
    const m = CALLOUT_MARKER.exec(lead.value)
    if (!m) return null

    const style = CALLOUT_STYLE_OF[m[1].toUpperCase()] ?? 'info'
    const foldable = style === 'fold' || m[2] !== ''
    const collapsedByDefault = foldable && m[2] !== '+'

    const restLead = lead.value.slice(m[0].length)
    const inlineFirst = first.children.slice(1)
    const titleNodes: MdNode[] = []
    const extraBodyNodes: MdNode[] = []
    let hitBreak = false

    if (restLead.includes('\n')) {
      const nlIdx = restLead.indexOf('\n')
      const before = restLead.slice(0, nlIdx)
      const after = restLead.slice(nlIdx + 1)
      if (before) titleNodes.push({ type: 'text', value: before })
      hitBreak = true
      if (after) extraBodyNodes.push({ type: 'text', value: after })
    } else if (restLead) {
      titleNodes.push({ type: 'text', value: restLead })
    }

    for (const ch of inlineFirst) {
      if (!hitBreak && ch.type === 'break') {
        hitBreak = true
        continue
      }
      if (hitBreak) extraBodyNodes.push(ch)
      else titleNodes.push(ch)
    }

    const titleInner = renderChildren(titleNodes).trim()
    const hasTitle = titleInner.length > 0

    let headHtml = '<span class="ink-callout-head">'
    if (foldable) {
      headHtml +=
        `<button type="button" class="ink-callout-toggle" aria-expanded="${String(!collapsedByDefault)}" title="${collapsedByDefault ? '展开' : '收起'}">` +
        `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>` +
        `</button>`
    }
    if (CALLOUT_ICON[style]) {
      headHtml +=
        `<span class="ink-callout-icon">` +
        `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${CALLOUT_ICON[style]}</svg>` +
        `</span>`
    }
    if (!hasTitle) {
      headHtml += `<span class="ink-callout-label">${escHtml(CALLOUT_LABEL[style])}</span>`
    }
    headHtml += '</span>'

    const bodyBlocks: string[] = []
    if (extraBodyNodes.length) {
      bodyBlocks.push(`<p>${renderChildren(extraBodyNodes)}</p>`)
    }
    for (let i = 1; i < kids.length; i++) {
      bodyBlocks.push(renderNode(kids[i]))
    }

    const cls = [
      'ink-callout',
      `ink-callout-${style}`,
      foldable ? 'ink-foldable' : '',
      collapsedByDefault ? 'ink-collapsed' : '',
    ]
      .filter(Boolean)
      .join(' ')

    return (
      `<blockquote class="${cls}">` +
      `<p class="ink-callout-title${hasTitle ? '' : ' no-title'}">${headHtml}${titleInner}</p>` +
      bodyBlocks.join('') +
      `</blockquote>`
    )
  }

  function renderNode(node: MdNode): string {
    switch (node.type) {
      case 'root':
        return renderChildren(node.children)

      case 'paragraph': {
        const att = standaloneAttachmentFromParagraph(node)
        if (att) return renderAttachmentCardHtml(att)
        return `<p>${renderChildren(node.children)}</p>`
      }

      case 'heading': {
        const level = Math.max(1, Math.min(6, Number(node.depth ?? 1)))
        const plain = extractText(node).trim()
        const id = slugifyHeading(plain, seenSlugs)
        headings.push({ level, text: plain, id })
        const inner = renderChildren(node.children)
        const anchor = `<a href="#${escHtml(id)}" class="qj-heading-anchor" data-qj-anchor="${escHtml(id)}" aria-label="复制章节锚点链接" title="复制章节锚点链接">#</a>`
        return `<h${level} id="${escHtml(id)}" class="qj-heading">${inner}${anchor}</h${level}>`
      }

      case 'text':
        return escHtml(String(node.value ?? ''))

      case 'strong':
        return `<strong>${renderChildren(node.children)}</strong>`

      case 'emphasis':
        return `<em>${renderChildren(node.children)}</em>`

      case 'delete':
        return `<del>${renderChildren(node.children)}</del>`

      case 'inlineCode':
        return `<code>${escHtml(String(node.value ?? ''))}</code>`

      case 'break':
        return '<br />'

      case 'thematicBreak':
        return '<hr />'

      case 'link': {
        const href = safeUrl(node.url)
        const titleAttr = node.title ? ` title="${escHtml(String(node.title))}"` : ''
        const external = /^https?:/i.test(href) ? ' target="_blank" rel="noopener noreferrer"' : ''
        const inApp = /^\/r\/[0-9a-z]+\/[dt]\/[0-9a-z]+/.test(href) ? ' data-qj-nav' : ''
        return `<a href="${escHtml(href || '#')}"${titleAttr}${external}${inApp}>${renderChildren(node.children)}</a>`
      }

      case 'image': {
        const src = safeUrl(node.url)
        if (!src) return ''
        const alt = escHtml(String(node.alt ?? ''))
        const titleAttr = node.title ? ` title="${escHtml(String(node.title))}"` : ''
        return `<img src="${escHtml(src)}" alt="${alt}"${titleAttr} loading="lazy" decoding="async" data-qj-lightbox-media />`
      }

      case 'image-block': {
        const src = safeUrl(node.url)
        if (!src) return ''
        const rawAlt = String(node.alt ?? '').trim()
        const rawTitle = String(node.title ?? '').trim()
        const ratio = isImageRatio(rawAlt) ? Number(rawAlt) : 1
        const caption = isImageRatio(rawAlt) ? rawTitle : rawTitle || rawAlt
        const widthStyle = ratio > 0 && ratio < 1 ? ` style="width:${Math.max(18, Math.round(ratio * 100))}%"` : ''
        const capHtml = caption ? `<figcaption class="qj-image-caption has-text">${escHtml(caption)}</figcaption>` : ''
        return (
          `<figure class="qj-image-block" data-ratio="${ratio}">` +
          `<div class="qj-image-stage"${widthStyle}>` +
          `<img src="${escHtml(src)}" alt="${escHtml(caption)}" loading="lazy" decoding="async" data-qj-lightbox-media />` +
          `</div>` +
          capHtml +
          `</figure>`
        )
      }

      case 'blockquote': {
        const calloutHtml = renderCalloutBlockquote(node)
        if (calloutHtml !== null) return calloutHtml
        return `<blockquote>${renderChildren(node.children)}</blockquote>`
      }

      case 'list': {
        const tag = node.ordered ? 'ol' : 'ul'
        const startAttr = node.ordered && node.start && node.start !== 1 ? ` start="${Number(node.start)}"` : ''
        return `<${tag}${startAttr}>${renderChildren(node.children)}</${tag}>`
      }

      case 'listItem': {
        if (typeof node.checked === 'boolean') {
          const checked = node.checked
          const cls = `qj-ro-task-item${checked ? ' is-checked' : ''}`
          const cb = `<input type="checkbox" disabled${checked ? ' checked' : ''} />`
          const kids = node.children ?? []
          if (kids.length > 0 && kids[0].type === 'paragraph') {
            const firstInner = renderChildren(kids[0].children)
            const rest = kids.slice(1).map(renderNode).join('')
            return `<li class="${cls}">${cb}<span>${firstInner}</span>${rest}</li>`
          }
          return `<li class="${cls}">${cb}${renderChildren(kids)}</li>`
        }
        return `<li>${renderChildren(node.children)}</li>`
      }

      case 'table': {
        const rows = node.children ?? []
        if (!rows.length) return ''
        const aligns = Array.isArray(node.align) ? node.align : []
        const renderRow = (row: MdNode, isHeader: boolean) => {
          const cellTag = isHeader ? 'th' : 'td'
          const cells = (row.children ?? [])
            .map((cell, ci) => {
              const al = aligns[ci]
              const style = al === 'center' || al === 'right' || al === 'left' ? ` style="text-align:${al}"` : ''
              return `<${cellTag}${style}>${renderChildren(cell.children)}</${cellTag}>`
            })
            .join('')
          return `<tr>${cells}</tr>`
        }
        const headHtml = `<thead>${renderRow(rows[0], true)}</thead>`
        const bodyRows = rows.slice(1).map((r) => renderRow(r, false)).join('')
        const bodyHtml = bodyRows ? `<tbody>${bodyRows}</tbody>` : ''
        return `<div class="milkdown-table-block qj-ro-table-wrap"><table>${headHtml}${bodyHtml}</table></div>`
      }

      case 'code': {
        const rawLang = String(node.lang ?? '').trim()
        const lower = rawLang.toLowerCase()
        const code = String(node.value ?? '')
        if (lower === 'latex' || lower === 'math' || lower === 'katex') {
          hasMath = true
          return putSpecial({ kind: 'math-block', code })
        }
        if (lower === 'mermaid') {
          hasMermaid = true
          return putSpecial({ kind: 'diagram', lang: 'mermaid', code })
        }
        if (lower === 'table') {
          return putSpecial({ kind: 'table', code })
        }
        if (isDrawingKind(lower)) {
          return renderDrawingHtml(lower, code)
        }
        const id = `${idPrefix}-code-${++seq}`
        specials.set(id, { kind: 'code', lang: rawLang, code })
        return renderCodeBlockShell(id, rawLang, code)
      }

      case 'math': {
        hasMath = true
        return putSpecial({ kind: 'math-block', code: String(node.value ?? '') })
      }

      case 'inlineMath': {
        hasMath = true
        return putSpecial({ kind: 'math-inline', code: String(node.value ?? '') }, true)
      }

      case 'details': {
        const kids = node.children ?? []
        const hasSum = kids[0]?.type === 'detailsSummary'
        const sumInner = hasSum ? renderChildren(kids[0].children).trim() : ''
        const bodyHtml = renderChildren(hasSum ? kids.slice(1) : kids)
        const openAttr = node.open ? ' open' : ''
        return `<details class="qj-ro-details"${openAttr}><summary>${sumInner || '详情'}</summary><div class="qj-ro-details-body">${bodyHtml}</div></details>`
      }

      case 'detailsSummary':
        return `<summary>${renderChildren(node.children)}</summary>`

      case 'htmlUnderline': {
        const tag = node.tag === 'ins' ? 'ins' : 'u'
        return `<${tag} class="ink-html-u">${renderChildren(node.children)}</${tag}>`
      }
      case 'htmlMark':
        return `<mark class="ink-html-mark">${renderChildren(node.children)}</mark>`
      case 'htmlKbd':
        return `<kbd class="ink-html-kbd">${renderChildren(node.children)}</kbd>`
      case 'htmlSub':
        return `<sub>${renderChildren(node.children)}</sub>`
      case 'htmlSup':
        return `<sup>${renderChildren(node.children)}</sup>`
      case 'htmlSmall':
        return `<small class="ink-html-small">${renderChildren(node.children)}</small>`
      case 'htmlStyle': {
        const clean = sanitizeStyle(String(node.style ?? ''), false)
        return clean ? `<span style="${escHtml(clean)}">${renderChildren(node.children)}</span>` : renderChildren(node.children)
      }
      case 'htmlAlign': {
        const align = ['left', 'center', 'right', 'justify'].includes(String(node.align)) ? String(node.align) : 'center'
        return `<div class="ink-html-align" style="text-align:${align}">${renderChildren(node.children)}</div>`
      }
      case 'htmlBlock':
      case 'html': {
        const raw = String(node.value ?? '').trim()
        if (!raw || /^<!--[\s\S]*?-->$/.test(raw)) return ''
        if (/^<br\s*\/?>$/i.test(raw)) return '<br />'
        return sanitizeHtml(raw)
      }

      case 'footnoteReference': {
        const id = escHtml(String(node.identifier ?? '1'))
        return `<sup id="fnref-${id}"><a href="#fn-${id}">[${id}]</a></sup>`
      }
      case 'footnoteDefinition': {
        const id = escHtml(String(node.identifier ?? '1'))
        return `<div id="fn-${id}" class="qj-footnote-def"><span class="qj-footnote-id">[${id}]</span>${renderChildren(node.children)}</div>`
      }

      default:
        return node.children ? renderChildren(node.children) : typeof node.value === 'string' ? escHtml(node.value) : ''
    }
  }

  const html = renderNode(tree)
  return { html, specials, headings, hasMath, hasMermaid }
}

/**
 * Splits normalized Markdown into independent CommonMark/GFM top-level block slices so editing
 * a single paragraph in Split Mode only recompiles ~150 bytes instead of 1 MB. Keeps loose lists,
 * fenced code, display math, HTML comments, `<details>`, and aligned HTML containers whole, and
 * falls back to a single chunk when reference definitions / footnotes are present.
 */
export function splitTopLevelMarkdownBlocks(normalized: string): string[] {
  if (!normalized.trim()) return []
  if (REF_DEFINITION.test(normalized)) return [normalized]

  const out: string[] = []
  let start = 0
  let fence: string | null = null
  let math = false
  let comment = false
  let raw: string | null = null
  let htmlDepth = 0
  let inList = false
  let prevBlank = false
  let hasNonBlankInSlice = false
  let pos = 0

  while (pos < normalized.length) {
    let end = normalized.indexOf('\n', pos)
    if (end < 0) end = normalized.length
    const line = normalized.slice(pos, end)
    const trimmed = line.trim()
    const isBlank = trimmed === ''
    const inside = fence !== null || math || comment || raw !== null || htmlDepth > 0

    if (!inside && !isBlank) {
      const isHeading = HEADING_LINE.test(line)
      const isCol0Fence = COL0_FENCE.test(line) && !INDENTED_CONTINUATION.test(line)
      const isListMarker = LIST_ITEM_LINE.test(line)
      const isIndented = INDENTED_CONTINUATION.test(line)

      let shouldCut = false
      if (hasNonBlankInSlice) {
        if (isHeading || (isCol0Fence && prevBlank)) {
          shouldCut = true
          inList = false
        } else if (prevBlank) {
          if (inList) {
            if (!isListMarker && !isIndented) {
              shouldCut = true
              inList = false
            }
          } else if (!isIndented) {
            shouldCut = true
          }
        }
      }

      if (shouldCut && pos > start) {
        out.push(normalized.slice(start, pos))
        start = pos
      }

      if (isListMarker) inList = true
      hasNonBlankInSlice = true
    }

    if (fence !== null) {
      const m = FENCE_LINE.exec(line)
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.slice(m[0].length).trim() === '') {
        fence = null
      }
    } else if (math) {
      if (trimmed === '$$') math = false
    } else if (comment) {
      if (line.includes('-->')) comment = false
    } else if (raw !== null) {
      if (line.toLowerCase().includes(raw)) raw = null
    } else if (!isBlank) {
      const f = FENCE_LINE.exec(line)
      const r = HTML_RAW_OPEN.exec(line)
      if (f) fence = f[1]
      else if (trimmed.startsWith('$$')) math = trimmed.length < 4 || !trimmed.endsWith('$$')
      else if (/^ {0,3}<!--/.test(line)) comment = !line.includes('-->', line.indexOf('<!--') + 4)
      else if (r) raw = line.toLowerCase().includes(`</${r[1].toLowerCase()}>`) ? null : `</${r[1].toLowerCase()}>`
      else if (line.includes('<')) {
        for (const m of line.matchAll(HTML_CONTAINER_TAG)) {
          if (m[1]) htmlDepth = Math.max(0, htmlDepth - 1)
          else htmlDepth++
        }
      }
    }

    prevBlank = isBlank
    pos = end + 1
  }

  if (start < normalized.length && hasNonBlankInSlice) {
    out.push(normalized.slice(start))
  }
  return out
}

const MAX_BLOCK_CACHE = 2500
const blockCompileCache = new Map<string, CompiledMarkdownBlock>()

function rememberCompiledBlock(cacheKey: string, entry: CompiledMarkdownBlock): CompiledMarkdownBlock {
  if (blockCompileCache.has(cacheKey)) blockCompileCache.delete(cacheKey)
  blockCompileCache.set(cacheKey, entry)
  if (blockCompileCache.size > MAX_BLOCK_CACHE) {
    const oldest = blockCompileCache.keys().next().value
    if (oldest !== undefined) blockCompileCache.delete(oldest)
  }
  return entry
}

const QUICK_HEADING_DETECT = /(?:^|\n) {0,3}#{1,6}[ \t]|<h[1-6][\s>]/i

/**
 * Compiles Markdown into an array of independently cached top-level blocks (`CompiledMarkdownBlock[]`).
 * Unchanged blocks hit the 2,500-entry FNV-1a LRU cache in O(1) while preserving document-wide
 * duplicate heading slug collision suffixes (`# Title`, `# Title` -> `title`, `title-2`).
 */
export function compileMarkdownBlocks(markdown: string): CompiledMarkdownBlock[] {
  const normalized = markdown.indexOf('\r') >= 0 ? markdown.replace(/\r\n/g, '\n') : markdown
  const rawSlices = splitTopLevelMarkdownBlocks(normalized)
  if (rawSlices.length === 0) return []

  const docSeenSlugs = new Map<string, number>()
  const blocks: CompiledMarkdownBlock[] = new Array(rawSlices.length)

  for (let i = 0; i < rawSlices.length; i++) {
    const slice = rawSlices[i]
    const contentHash = hashMarkdownBlock(slice)

    // Fast path for non-heading blocks (~90% of blocks): slug context cannot affect output!
    if (!QUICK_HEADING_DETECT.test(slice)) {
      const hit = blockCompileCache.get(contentHash)
      if (hit !== undefined) {
        blocks[i] = hit
        continue
      }
      const res = compileChunkInternal(slice, `qj-b-${contentHash}`, new Map())
      if (res.headings.length === 0) {
        blocks[i] = rememberCompiledBlock(contentHash, {
          key: contentHash,
          html: res.html,
          specials: res.specials,
          headings: res.headings,
          hasMath: res.hasMath,
          hasMermaid: res.hasMermaid,
        })
        continue
      }
    }

    // Heading-bearing block: compile with base slugs once, then resolve document-level slug collisions
    const baseHit = blockCompileCache.get(contentHash)
    const baseEntry =
      baseHit ??
      (() => {
        const res = compileChunkInternal(slice, `qj-b-${contentHash}`, new Map())
        return rememberCompiledBlock(contentHash, {
          key: contentHash,
          html: res.html,
          specials: res.specials,
          headings: res.headings,
          hasMath: res.hasMath,
          hasMermaid: res.hasMermaid,
        })
      })()

    if (baseEntry.headings.length === 0) {
      blocks[i] = baseEntry
      continue
    }

    // Check if document-wide `docSeenSlugs` produces the exact same heading IDs as isolated compilation
    let slugCollision = false
    const probeSeen = new Map(docSeenSlugs)
    for (const h of baseEntry.headings) {
      const expectedId = slugifyHeading(h.text, probeSeen)
      if (expectedId !== h.id) {
        slugCollision = true
        break
      }
    }

    if (!slugCollision) {
      for (const [k, v] of probeSeen) docSeenSlugs.set(k, v)
      blocks[i] = baseEntry
    } else {
      const res = compileChunkInternal(slice, `qj-b-${contentHash}`, docSeenSlugs)
      const slugSig = res.headings.map((h) => h.id).join(',')
      blocks[i] = {
        key: `${contentHash}:${slugSig}`,
        html: res.html,
        specials: res.specials,
        headings: res.headings,
        hasMath: res.hasMath,
        hasMermaid: res.hasMermaid,
      }
    }
  }

  return blocks
}

export function compileMarkdownToHtml(markdown: string): CompiledMarkdownResult {
  const normalized = markdown.indexOf('\r') >= 0 ? markdown.replace(/\r\n/g, '\n') : markdown
  return compileChunkInternal(normalized, 'qj', new Map())
}
