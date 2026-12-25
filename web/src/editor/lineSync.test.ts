import { describe, expect, it } from 'vitest'
import {
  blockIndexForSourceLine,
  extractBlockLineOffsets,
  sourceLineForBlockIndex,
} from './lineSync'

describe('Bidirectional WYSIWYG <-> Source line synchronization', () => {
  const sample = [
    '# 一级标题',             // line 1  -> block 0
    '',                       // line 2
    '第一段正文内容',         // line 3  -> block 1
    '同一段第二行',           // line 4
    '',                       // line 5
    '> [!INFO] 提示',         // line 6  -> block 2
    '> 提示内容',             // line 7
    '',                       // line 8
    '```mermaid',             // line 9  -> block 3
    'graph TD',               // line 10
    '  A --> B',              // line 11
    '```',                    // line 12
    '',                       // line 13
    '$$',                     // line 14 -> block 4
    'E = mc^2',               // line 15
    '$$',                     // line 16
    '',                       // line 17
    '- [ ] 待办一',           // line 18 -> block 5
    '- [x] 待办二',           // line 19
    '',                       // line 20
    '<details>',              // line 21 -> block 6
    '<summary>折叠</summary>', // line 22
    '',                       // line 23
    '折叠内文本',             // line 24
    '</details>',             // line 25
    '',                       // line 26
    '| 列 A | 列 B |',        // line 27 -> block 7
    '| :--- | ---: |',        // line 28
    '| 1    | 2    |',        // line 29
  ].join('\n')

  it('extracts 1-based starting line offsets for every top-level Markdown block', () => {
    const offsets = extractBlockLineOffsets(sample)
    expect(offsets).toEqual([1, 3, 6, 9, 14, 18, 21, 27])
  })

  it('maps WYSIWYG block indices and Source line numbers bidirectionally', () => {
    const offsets = extractBlockLineOffsets(sample)

    // WYSIWYG block -> Source line
    expect(sourceLineForBlockIndex(offsets, 0)).toBe(1)
    expect(sourceLineForBlockIndex(offsets, 3)).toBe(9)
    expect(sourceLineForBlockIndex(offsets, 6)).toBe(21)
    expect(sourceLineForBlockIndex(offsets, 99)).toBe(27)

    // Source line (including interior lines of multi-line blocks) -> WYSIWYG block
    expect(blockIndexForSourceLine(offsets, 1)).toBe(0)
    expect(blockIndexForSourceLine(offsets, 4)).toBe(1)
    expect(blockIndexForSourceLine(offsets, 11)).toBe(3)
    expect(blockIndexForSourceLine(offsets, 15)).toBe(4)
    expect(blockIndexForSourceLine(offsets, 24)).toBe(6)
    expect(blockIndexForSourceLine(offsets, 29)).toBe(7)
  })
})
