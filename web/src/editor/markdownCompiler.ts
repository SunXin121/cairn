// Unified read-only Markdown compiler (`unified` + `remark-parse` + `remark-gfm` + `remark-math`
// + `remark-cjk-friendly`) replacing `marked`.
//
// Shares the exact remark pipeline and Cairn extensions with `Editor v2`:
// - GFM tables, strikethrough, autolinks, task lists (`- [ ]` / `- [x]`)
// - CJK-friendly bold/italic adjacent to full-width punctuation (`**举例：**获取`)
// - Obsidian/GitHub callouts (`> [!INFO]`, `> [!FOLD]- 标题`, etc.)
// - HTML `<details>` / `<summary>` collapsible blocks (`convertDetails`)
// - Typora / HTML standalone & inline images (`convertHtmlImages` + `convertStandaloneImages` + `fixImageRatios`)
// - Extended HTML marks & aligned blocks (`convertHtmlCompat` + DOMPurify sanitization)
// - Inline `$...$` & display `$$...$$` LaTeX math (with `$10 and $20` currency guard)
// - Mermaid diagrams, Excalidraw & draw.io vector drawings, embedded Bitable views
// - Rich Attachment Preview Cards (`/files/<id>/<name>`: inline `<video>`, `<audio>`, expandable PDF, file card)
// - Deterministic heading `id` slugs with hover `#` anchor link copy button

import DOMPurify from 'dompurify'
import remarkCjkFriendly from 'remark-cjk-friendly'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { classifyAttachmentUrl, renderAttachmentCardHtml } from './attachmentUtils'
import { CALLOUT_LABEL, type CalloutStyle } from './callout'
import { convertDetails } from './details'
import { convertHtmlCompat, sanitizeHtml, sanitizeStyle } from './htmlCompat'
import { convertHtmlImages } from './htmlImages'
import { convertStandaloneImages } from './imageBlock'
import { fixImageRatios, isImageRatio } from './imageRatio'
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

const STYLE_OF: Record<string, CalloutStyle> = {}
const alias = (style: CalloutStyle, ...names: string[]) => names.forEach((n) => (STYLE_OF[n] = style))
alias('info', 'INFO', 'NOTE', 'ABSTRACT', 'SUMMARY', 'TLDR', 'TODO', 'QUESTION', 'HELP', 'FAQ', 'IMPORTANT', 'EXAMPLE', 'QUOTE', 'CITE')
alias('warn', 'WARN', 'WARNING', 'ATTENTION')
alias('success', 'SUCCESS', 'TIP', 'HINT', 'CHECK', 'DONE')
alias('error', 'ERROR', 'DANGER', 'CAUTION', 'FAILURE', 'FAIL', 'MISSING', 'BUG')
alias('fold', 'FOLD', 'DETAILS', 'COLLAPSE')

const CALLOUT_ICON: Record<CalloutStyle, string> = {
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  success: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  fold: '',
}

const CALLOUT_MARKER = /^\s*\[!([A-Za-z]+)\]([+-]?)[ \t]*/
const UNSAFE_URL = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html):/i

const escHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const safeUrl = (u: string | undefined | null): string => {
  const s = String(u ?? '').trim()
  if (!s || UNSAFE_URL.test(s)) return ''
  return s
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

export function compileMarkdownToHtml(markdown: string): CompiledMarkdownResult {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const tree = parseRawMd(normalized)

  // Apply the exact same AST transforms as Editor v2
  guardInlineMathCurrency(tree, normalized)
  convertDetails(tree, parseRawMd)
  convertHtmlImages(tree)
  convertStandaloneImages(tree)
  fixImageRatios(tree)
  convertHtmlCompat(tree as unknown as Parameters<typeof convertHtmlCompat>[0], parseRawMd as unknown as Parameters<typeof convertHtmlCompat>[1])

  const specials = new Map<string, CompiledSpecialItem>()
  const headings: CompiledHeading[] = []
  const seenSlugs = new Map<string, number>()
  let hasMath = false
  let hasMermaid = false
  let seq = 0

  const putSpecial = (item: CompiledSpecialItem, inline = false): string => {
    const id = `qj-sp-${++seq}`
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

    const style = STYLE_OF[m[1].toUpperCase()] ?? 'info'
    const foldable = style === 'fold' || m[2] !== ''
    const collapsedByDefault = foldable && m[2] !== '+'

    // Clone first paragraph children without the `[!TYPE][+-] ` marker, splitting at newline/break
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
          // Inject checkbox at start of first paragraph if present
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
        const id = `qj-code-${++seq}`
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

      // Extended HTML marks & aligned containers from htmlCompat.ts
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

      // GFM Footnotes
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
