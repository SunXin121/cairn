import { describe, expect, it } from 'vitest'
import { compileMarkdownToHtml, slugifyHeading } from './markdownCompiler'

describe('Unified read-only Markdown compiler (parity with Editor v2)', () => {
  it('generates deterministic heading slugs for CJK and Latin headings with collision suffixes', () => {
    const seen = new Map<string, number>()
    expect(slugifyHeading('快速开始 Quick Start!', seen)).toBe('快速开始-quick-start')
    expect(slugifyHeading('快速开始 Quick Start!', seen)).toBe('快速开始-quick-start-2')
    expect(slugifyHeading('!!!', seen)).toBe('section')
  })

  it('renders CJK-friendly bold adjacent to full-width punctuation and heading # anchors', () => {
    const res = compileMarkdownToHtml('## 核心亮点\n\n**举例：**获取实时数据与~~旧方案~~对比。')
    expect(res.headings).toEqual([{ level: 2, text: '核心亮点', id: '核心亮点' }])
    expect(res.html).toContain('id="核心亮点"')
    expect(res.html).toContain('data-qj-anchor="核心亮点"')
    expect(res.html).toContain('<strong>举例：</strong>获取实时数据')
    expect(res.html).toContain('<del>旧方案</del>')
  })

  it('renders GFM tables, task lists, foldable callouts, and HTML <details>', () => {
    const md = [
      '> [!FOLD]- 点击展开说明',
      '> 折叠正文内容',
      '',
      '- [ ] 未完成事项',
      '- [x] 已完成事项',
      '',
      '| 模块 | 状态 |',
      '| :--- | :---: |',
      '| 编辑器 | 完成 |',
      '',
      '<details open>',
      '<summary>查看补充</summary>',
      '',
      '补充段落',
      '</details>',
    ].join('\n')

    const res = compileMarkdownToHtml(md)
    expect(res.html).toContain('ink-callout ink-callout-fold ink-foldable ink-collapsed')
    expect(res.html).toContain('点击展开说明')
    expect(res.html).toContain('qj-ro-task-item is-checked')
    expect(res.html).toContain('milkdown-table-block qj-ro-table-wrap')
    expect(res.html).toContain('text-align:center')
    expect(res.html).toContain('<details class="qj-ro-details" open><summary>查看补充</summary>')
  })

  it('extracts inline & display math while preserving currency amounts like $10 and $20', () => {
    const md = '价格从 $10 涨到了 $20，但公式 $\\alpha + \\beta$ 与独立公式：\n\n$$\n\\int_0^1 x^2 dx\n$$'
    const res = compileMarkdownToHtml(md)
    expect(res.hasMath).toBe(true)
    expect(res.html).toContain('价格从 $10 涨到了 $20')
    const mathItems = [...res.specials.values()].filter((s) => s.kind === 'math-inline' || s.kind === 'math-block')
    expect(mathItems).toEqual([
      { kind: 'math-inline', code: '\\alpha + \\beta' },
      { kind: 'math-block', code: '\\int_0^1 x^2 dx' },
    ])
  })

  it('renders rich video, audio, PDF, and file attachment preview cards + Golden Trio diagrams', () => {
    const md = [
      '[📎 架构演示.mp4](/files/att001/架构演示.mp4)',
      '',
      '[📎 访谈录音.mp3](/files/att002/访谈录音.mp3)',
      '',
      '[📎 技术白皮书.pdf](/files/att003/技术白皮书.pdf)',
      '',
      '[📎 数据包.zip](/files/att004/数据包.zip)',
      '',
      '```mermaid',
      'graph LR',
      '  A --> B',
      '```',
      '',
      '```excalidraw',
      '{"svg":"0123456789abcdefghij"}',
      '```',
    ].join('\n')

    const res = compileMarkdownToHtml(md)
    expect(res.hasMermaid).toBe(true)
    expect(res.html).toContain('qj-att-video-player')
    expect(res.html).toContain('qj-att-audio-player')
    expect(res.html).toContain('data-qj-pdf-toggle')
    expect(res.html).toContain('qj-att-file')
    expect(res.html).toContain('/files/0123456789abcdefghij/drawing.svg')
  })
})
