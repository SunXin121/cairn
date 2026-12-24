import { describe, expect, it } from 'vitest'
import { applyLineDelta, makeLineDelta, utf8ByteLength } from './delta'

describe('line delta autosave codec', () => {
  it('round-trips edge cases including missing trailing newlines and CJK text', () => {
    const cases: [string, string][] = [
      ['', ''],
      ['', '新文档'],
      ['旧内容', ''],
      ['a\nb\n', 'a\nb'],
      ['第一行\n第二行\n第三行\n', '第一行\n修改后的第二行\n第三行\n'],
      ['x\n\n\n', '\n\nx\n'],
    ]
    for (const [base, target] of cases) {
      const delta = makeLineDelta(base, target)
      expect(applyLineDelta(base, delta)).toBe(target)
    }
    expect(utf8ByteLength('青简 A')).toBe(8)
  })

  it('compresses a small edit in a 500 KB document by over 1,000x', () => {
    const lines = Array.from({ length: 10_000 }, (_, i) => `第 ${i} 行：青简私有知识库性能优化与存储压缩测试段落内容。\n`)
    const base = lines.join('')
    lines[5000] = '第 5000 行：只修改了这一处文字！\n'
    const target = lines.join('')
    const delta = makeLineDelta(base, target)
    expect(applyLineDelta(base, delta)).toBe(target)
    expect(utf8ByteLength(base)).toBeGreaterThan(500_000)
    expect(utf8ByteLength(delta)).toBeLessThan(200)
  })
})
