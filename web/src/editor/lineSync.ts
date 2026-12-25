// Bidirectional top-level block <-> source line synchronization for `< 16ms` switching
// between WYSIWYG (ProseMirror), Split Preview, and Source (CodeMirror 6).

import type { Node as PMNode } from '@milkdown/prose/model'

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/
const THEMATIC_BREAK = /^ {0,3}(?:[-*_][ \t]*){3,}$/
const LIST_START = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]+/
const QUOTE_LINE = /^ {0,3}>/
const TABLE_LINE = /^ {0,3}\|/
const DETAILS_OPEN = /^ {0,3}<details(?:\s|>|$)/i
const DETAILS_CLOSE = /<\/details\s*>/i

/**
 * Computes the 1-based starting line numbers of every top-level Markdown block in `markdown`,
 * matching ProseMirror's top-level `doc.childCount` sequence so WYSIWYG block index `k` maps
 * cleanly to `offsets[k]` (and vice versa).
 */
export function extractBlockLineOffsets(markdown: string): number[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const offsets: number[] = []
  let i = 0
  const n = lines.length

  while (i < n) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }

    const lineNo = i + 1
    offsets.push(lineNo)

    // 1. Fenced code block
    const fm = FENCE_OPEN.exec(line)
    if (fm) {
      const fence = fm[1]
      i++
      while (i < n) {
        const cm = FENCE_OPEN.exec(lines[i])
        if (cm && cm[1][0] === fence[0] && cm[1].length >= fence.length && !lines[i].slice(cm[0].length).trim()) {
          i++
          break
        }
        i++
      }
      continue
    }

    // 2. Display math block $$...$$
    if (line.trim().startsWith('$$')) {
      const trimmed = line.trim()
      if (trimmed.length >= 4 && trimmed.endsWith('$$')) {
        i++
        continue
      }
      i++
      while (i < n) {
        if (lines[i].trim().endsWith('$$')) {
          i++
          break
        }
        i++
      }
      continue
    }

    // 3. HTML <details>...</details> container
    if (DETAILS_OPEN.test(line)) {
      let depth = 1
      if (DETAILS_CLOSE.test(line)) depth = 0
      i++
      while (i < n && depth > 0) {
        if (DETAILS_OPEN.test(lines[i])) depth++
        if (DETAILS_CLOSE.test(lines[i])) depth--
        i++
      }
      continue
    }

    // 4. Single-line ATX heading or horizontal rule
    if (ATX_HEADING.test(line) || THEMATIC_BREAK.test(line)) {
      i++
      continue
    }

    // 5. Blockquote (including callouts)
    if (QUOTE_LINE.test(line)) {
      i++
      while (i < n && (QUOTE_LINE.test(lines[i]) || (lines[i].trim() !== '' && !ATX_HEADING.test(lines[i]) && !FENCE_OPEN.test(lines[i])))) {
        if (!QUOTE_LINE.test(lines[i])) break
        i++
      }
      continue
    }

    // 6. List (bullet / ordered / task list, potentially spanning indented continuations)
    if (LIST_START.test(line)) {
      i++
      while (i < n) {
        const cur = lines[i]
        if (!cur.trim()) {
          if (i + 1 < n && (LIST_START.test(lines[i + 1]) || /^ {2,}\S/.test(lines[i + 1]))) {
            i++
            continue
          }
          break
        }
        if (LIST_START.test(cur) || /^\s+\S/.test(cur)) {
          i++
          continue
        }
        break
      }
      continue
    }

    // 7. GFM Table
    if (TABLE_LINE.test(line) || (i + 1 < n && /^ {0,3}\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))) {
      i++
      while (i < n && lines[i].trim() !== '' && (TABLE_LINE.test(lines[i]) || lines[i].includes('|'))) {
        i++
      }
      continue
    }

    // 8. Regular paragraph (runs until blank line or block starter)
    i++
    while (
      i < n &&
      lines[i].trim() !== '' &&
      !FENCE_OPEN.test(lines[i]) &&
      !ATX_HEADING.test(lines[i]) &&
      !THEMATIC_BREAK.test(lines[i]) &&
      !QUOTE_LINE.test(lines[i]) &&
      !LIST_START.test(lines[i]) &&
      !DETAILS_OPEN.test(lines[i])
    ) {
      i++
    }
  }

  return offsets.length ? offsets : [1]
}

/** Binary-searches the 0-based top-level block index containing 1-based `lineNumber`. */
export function blockIndexForSourceLine(offsets: number[], lineNumber: number): number {
  if (!offsets.length) return 0
  let lo = 0
  let hi = offsets.length - 1
  let ans = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (offsets[mid] <= lineNumber) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

/** Maps a 0-based top-level block index to its 1-based source line number. */
export function sourceLineForBlockIndex(offsets: number[], blockIndex: number): number {
  if (!offsets.length) return 1
  const clamped = Math.max(0, Math.min(offsets.length - 1, blockIndex))
  return offsets[clamped]
}

/** Returns the 0-based top-level child index in ProseMirror `doc` at `selectionFrom`. */
export function proseBlockIndexAtPos(doc: PMNode, selectionFrom: number): number {
  const safePos = Math.max(0, Math.min(doc.content.size, selectionFrom))
  const $pos = doc.resolve(safePos)
  return Math.max(0, Math.min(Math.max(0, doc.childCount - 1), $pos.index(0)))
}
