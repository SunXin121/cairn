// Pure mdast / remark `<details>` / `<summary>` parser & serializer (zero ProseMirror / Milkdown dependencies).

export interface DetailsMdNode {
  type: string
  value?: string
  open?: boolean
  children?: DetailsMdNode[]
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

function pureHtmlValue(node: DetailsMdNode): string | null {
  if (node.type === 'html' && typeof node.value === 'string') return node.value
  if (node.type === 'paragraph' && node.children?.length) {
    const parts = node.children.filter((c) => !(c.type === 'text' && !String(c.value ?? '').trim()))
    if (parts.length && parts.every((c) => c.type === 'html' && typeof c.value === 'string')) {
      return parts.map((c) => c.value!).join('')
    }
  }
  return null
}

function wrapBlockHtml(node: DetailsMdNode): DetailsMdNode {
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
  | { kind: 'open'; open: boolean; orig: DetailsMdNode }
  | { kind: 'close'; orig: DetailsMdNode }
  | { kind: 'frag'; value: string; orig: DetailsMdNode }
  | { kind: 'node'; node: DetailsMdNode }
  | { kind: 'paraClose'; trimmed: DetailsMdNode; orig: DetailsMdNode }

function parseInlineSummary(raw: string, parseMd: (md: string) => DetailsMdNode): DetailsMdNode[] {
  let normalized = raw.trim().replace(/\r?\n/g, ' ')
  if (!normalized) return []
  for (const [re, rep] of INLINE_HTML_MAP) normalized = normalized.replace(re, rep)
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

function parseBodyFragment(raw: string, parseMd: (md: string) => DetailsMdNode): DetailsMdNode[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const parsed = wrapBlockHtml(parseMd(trimmed))
  return parsed.children ?? []
}

interface FragItem {
  kind: 'frag'
  value: string
}

const isFrag = (item: DetailsMdNode | FragItem): item is FragItem => (item as FragItem).kind === 'frag'

function buildDetailsNode(open: boolean, items: (DetailsMdNode | FragItem)[], parseMd: (md: string) => DetailsMdNode): DetailsMdNode {
  let summaryChildren: DetailsMdNode[] = []
  let hasSummary = false
  const body: DetailsMdNode[] = []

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
  const details: DetailsMdNode = {
    type: 'details',
    open,
    children: [{ type: 'detailsSummary', children: summaryChildren }, ...body],
  }
  convertContainer(details, parseMd)
  return details
}

function convertContainer(node: DetailsMdNode, parseMd: (md: string) => DetailsMdNode) {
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

  const splitOrigs = new Set<DetailsMdNode>()
  for (const [openIdx, closeIdx] of matched) {
    const openTok = tokens[openIdx]
    const closeTok = tokens[closeIdx]
    if ('orig' in openTok) splitOrigs.add(openTok.orig)
    if ('orig' in closeTok) splitOrigs.add(closeTok.orig)
  }

  const emitRange = (from: number, to: number, insideDetails: boolean): (DetailsMdNode | FragItem)[] => {
    const out: (DetailsMdNode | FragItem)[] = []
    const emittedOrig = new Set<DetailsMdNode>()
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
        if (!emittedOrig.has(tok.orig)) {
          emittedOrig.add(tok.orig)
          out.push(tok.orig)
        }
      }
      i++
    }
    return out
  }

  node.children = emitRange(0, tokens.length, false) as DetailsMdNode[]
}

export function convertDetails(tree: DetailsMdNode, parseMd: (md: string) => DetailsMdNode) {
  convertContainer(tree, parseMd)
}

/** Unified / remark plugin: parses `<details>` / `<summary>` HTML blocks and serializes them back to standard HTML markdown. */
export function remarkDetails(this: any) {
  const data = this.data()
  const toMarkdownExtensions: any[] = data.toMarkdownExtensions ?? (data.toMarkdownExtensions = [])
  toMarkdownExtensions.push({
    handlers: {
      detailsSummary(node: DetailsMdNode, _parent: DetailsMdNode, state: any, info: any) {
        const text = state.containerPhrasing(node, { ...info, before: '>', after: '<' })
        return text ? `<summary>${text}</summary>` : ''
      },
      details(node: DetailsMdNode, _parent: DetailsMdNode, state: any, info: any) {
        const openTag = node.open ? '<details open>' : '<details>'
        const kids = node.children ?? []
        const first = kids[0]
        const hasSummaryNode = first?.type === 'detailsSummary'
        const summaryStr = hasSummaryNode ? state.handle(first, node, state, info) : ''
        const bodyNodes = hasSummaryNode ? kids.slice(1) : kids
        const isSingleEmptyParagraph =
          bodyNodes.length === 1 && bodyNodes[0].type === 'paragraph' && !bodyNodes[0].children?.length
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
  const parseMd = (md: string) => this.parse(md) as DetailsMdNode
  return (tree: unknown) => {
    convertDetails(tree as DetailsMdNode, parseMd)
  }
}
