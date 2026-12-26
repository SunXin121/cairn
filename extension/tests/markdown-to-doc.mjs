import { Lexer } from 'marked'

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  copy: '\u00a9',
}

function decodeEntities(value) {
  if (typeof value !== 'string' || !value.includes('&')) return value
  return value.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z0-9]+));/g, (full, dec, hex, named) => {
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full
    }
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full
    }
    const key = named.toLowerCase()
    return Object.hasOwn(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : full
  })
}

function convertInline(tokens = [], marks = []) {
  const out = []
  for (const tok of tokens) {
    if (tok.type === 'image') {
      const attrs = {
        src: decodeEntities(tok.href ?? ''),
        alt: tok.text ? decodeEntities(tok.text) : null,
        title: tok.title != null ? decodeEntities(tok.title) : null,
      }
      out.push({ type: 'image', attrs })
    } else if (tok.type === 'link') {
      const nextMarks = [...marks, { type: 'link', attrs: { href: decodeEntities(tok.href ?? '') } }]
      out.push(...convertInline(tok.tokens ?? [{ type: 'text', text: tok.text ?? '' }], nextMarks))
    } else if (tok.type === 'strong') {
      out.push(...convertInline(tok.tokens ?? [], [...marks, { type: 'bold' }]))
    } else if (tok.type === 'em') {
      out.push(...convertInline(tok.tokens ?? [], [...marks, { type: 'italic' }]))
    } else if (tok.type === 'codespan') {
      const node = { type: 'text', text: decodeEntities(tok.text ?? ''), marks: [...marks, { type: 'code' }] }
      out.push(node)
    } else if (tok.type === 'br' || (tok.type === 'html' && /^<br\s*\/?>$/i.test((tok.raw ?? tok.text ?? '').trim()))) {
      out.push({ type: 'hardBreak' })
    } else if (tok.tokens && tok.tokens.length > 0) {
      out.push(...convertInline(tok.tokens, marks))
    } else if (tok.type === 'text' || tok.type === 'escape') {
      const parts = String(tok.text ?? '').split(/<br\s*\/?>/gi)
      parts.forEach((part, idx) => {
        if (idx > 0) out.push({ type: 'hardBreak' })
        const decoded = decodeEntities(part)
        if (decoded) {
          const node = { type: 'text', text: decoded }
          if (marks.length > 0) node.marks = marks
          out.push(node)
        }
      })
    }
  }
  return out
}

function convertBlocks(tokens = []) {
  const out = []
  for (const tok of tokens) {
    if (tok.type === 'space') continue
    if (tok.type === 'code') {
      out.push({
        type: 'codeBlock',
        attrs: { language: tok.lang || null },
        content: tok.text ? [{ type: 'text', text: tok.text }] : [],
      })
    } else if (tok.type === 'heading') {
      out.push({
        type: 'heading',
        attrs: { level: tok.depth },
        content: convertInline(tok.tokens ?? []),
      })
    } else if (tok.type === 'paragraph' || tok.type === 'text') {
      const inline = tok.tokens ? convertInline(tok.tokens) : [{ type: 'text', text: decodeEntities(tok.text ?? '') }]
      if (inline.length > 0 && inline.every((n) => n.type === 'image')) {
        out.push(...inline)
      } else {
        out.push({ type: 'paragraph', content: inline })
      }
    } else if (tok.type === 'blockquote') {
      out.push({ type: 'blockquote', content: convertBlocks(tok.tokens ?? []) })
    } else if (tok.type === 'list') {
      out.push({
        type: tok.ordered ? 'orderedList' : 'bulletList',
        content: (tok.items ?? []).map((item) => ({
          type: 'listItem',
          content: convertBlocks(item.tokens ?? []),
        })),
      })
    } else if (tok.type === 'table') {
      const headerRow = {
        type: 'tableRow',
        content: (tok.header ?? []).map((cell) => ({
          type: 'tableHeader',
          content: [{ type: 'paragraph', content: convertInline(cell.tokens ?? []) }],
        })),
      }
      const bodyRows = (tok.rows ?? []).map((row) => ({
        type: 'tableRow',
        content: row.map((cell) => ({
          type: 'tableCell',
          content: [{ type: 'paragraph', content: convertInline(cell.tokens ?? []) }],
        })),
      }))
      out.push({ type: 'table', content: [headerRow, ...bodyRows] })
    } else if (tok.type === 'hr') {
      out.push({ type: 'horizontalRule' })
    }
  }
  return out
}

export function markdownToDoc(markdown) {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n')
  if (!normalized.trim()) return { type: 'doc', content: [{ type: 'paragraph' }] }
  const tokens = Lexer.lex(normalized, { gfm: true })
  return { type: 'doc', content: convertBlocks(tokens) }
}

export function docToText(doc) {
  if (!doc || typeof doc !== 'object') return ''
  const lines = []
  function inlineText(nodes = []) {
    let acc = ''
    for (const n of nodes) {
      if (n.type === 'text') acc += n.text ?? ''
      else if (n.type === 'hardBreak') acc += '\n'
      else if (Array.isArray(n.content)) acc += inlineText(n.content)
    }
    return acc
  }
  function visitBlock(node) {
    if (!node) return
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'codeBlock') {
      lines.push(inlineText(node.content))
      return
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) visitBlock(child)
    }
  }
  visitBlock(doc)
  return lines.join('\n')
}
