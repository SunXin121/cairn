// Preserve single-newline soft line breaks visually as `<br>` while keeping lossless `\n` Markdown serialization.
//
// In standard Milkdown commonmark, single line breaks inside a paragraph (e.g. multiple-choice
// options `A. \`2\`\nB. \`6\`\nC. \`9\`\nD. \`12\``) are parsed into `hardbreak` nodes with
// `isInline: true`, which `hardbreakSchema` renders as a plain space `<span> </span>`. That makes
// imported Markdown authored in Typora, Obsidian, GFM or AI tools collapse onto a single line.
//
// Rendering `isInline: true` breaks as `<br>` preserves visual line breaks without mutating the
// underlying Markdown (they still serialize back to plain `\n`, while explicit hard breaks keep
// serializing as `\\\n`). The companion remark plugin also splits any `\n` left inside text nodes
// created by custom HTML block parsers (`details`, `htmlCompat`) that run after Milkdown's built-in
// `remarkLineBreak`.

import { hardbreakAttr, hardbreakSchema } from '@milkdown/kit/preset/commonmark'
import { $remark } from '@milkdown/kit/utils'

interface MdNode {
  type: string
  value?: string
  data?: Record<string, unknown>
  children?: MdNode[]
}

const LINE_BREAK_RE = /(?<![\t ])[\t ]*(?:\r?\n|\r)/g
const BR_HTML_RE = /^<br\s*\/?>$/i

function isInlineBreak(node: MdNode): boolean {
  return node.type === 'break' && Boolean((node.data as { isInline?: boolean } | undefined)?.isInline)
}

function splitTextLineBreaks(node: MdNode) {
  const kids = node.children
  if (!kids?.length) return
  for (let i = 0; i < kids.length; i++) {
    const child = kids[i]
    if (child.type === 'text' && typeof child.value === 'string' && /[\r\n]/.test(child.value)) {
      const result: MdNode[] = []
      let start = 0
      LINE_BREAK_RE.lastIndex = 0
      let match = LINE_BREAK_RE.exec(child.value)
      while (match) {
        if (match.index > start) result.push({ type: 'text', value: child.value.slice(start, match.index) })
        result.push({ type: 'break', data: { isInline: true } })
        start = match.index + match[0].length
        match = LINE_BREAK_RE.exec(child.value)
      }
      if (result.length > 0) {
        if (start < child.value.length) result.push({ type: 'text', value: child.value.slice(start) })
        kids.splice(i, 1, ...result)
        i += result.length - 1
      }
    } else if (child.children) {
      splitTextLineBreaks(child)
    }
  }
  // A literal `<br>` followed by a source-formatting newline (`<br>\n`) already breaks the line:
  // fold the adjacent soft break into the HTML token so it renders one `<br>` and round-trips verbatim.
  for (let i = 0; i < kids.length - 1; i++) {
    const curr = kids[i]
    const next = kids[i + 1]
    if (curr.type === 'html' && typeof curr.value === 'string' && BR_HTML_RE.test(curr.value.trim()) && isInlineBreak(next)) {
      if (!curr.value.endsWith('\n')) curr.value += '\n'
      kids.splice(i + 1, 1)
    }
  }
}

/** Exported for tests. */
export function convertSoftBreaks(tree: MdNode) {
  splitTextLineBreaks(tree)
}

export const softBreakRemark = $remark('qj-soft-break', () => () => (tree) => {
  convertSoftBreaks(tree as MdNode)
})

export const softBreakHardbreakSchema = hardbreakSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx)
  return {
    ...base,
    parseDOM: [
      {
        tag: 'br',
        getAttrs: (dom) => ({
          isInline: dom instanceof HTMLElement && dom.getAttribute('data-is-inline') === 'true',
        }),
      },
      {
        tag: 'span[data-type="hardbreak"]',
        getAttrs: () => ({ isInline: true }),
      },
    ],
    toDOM: (node) => ['br', ctx.get(hardbreakAttr.key)(node)],
  }
})

export const softBreakPlugins = [softBreakRemark, softBreakHardbreakSchema].flat()
