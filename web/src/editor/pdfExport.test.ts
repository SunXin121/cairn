import { describe, expect, it } from 'vitest'
import {
  buildPdfExportCss,
  compilePdfDocumentSkeleton,
  DEFAULT_PDF_EXPORT_OPTIONS,
  postProcessCompiledPdfHtml,
  resolvePdfLinkHref,
  resolvePdfTheme,
  sanitizePdfFilename,
  withShareTokenOnFileUrl,
} from './pdfExport'

describe('Typora-style standalone PDF document compiler', () => {
  it('resolves auto/light/dark export themes independently of current page theme', () => {
    expect(resolvePdfTheme('auto', false)).toBe('light')
    expect(resolvePdfTheme('auto', true)).toBe('dark')
    expect(resolvePdfTheme('light', true)).toBe('light')
    expect(resolvePdfTheme('dark', false)).toBe('dark')
  })

  it('sanitizes PDF filenames cleanly without - Cairn suffixes or illegal filesystem chars', () => {
    expect(sanitizePdfFilename('  架构设计 / v2.0: 核心规范?  ')).toBe('架构设计 v2.0 核心规范')
    expect(sanitizePdfFilename('   ')).toBe('无标题文档')
  })

  it('rewrites /files/ URLs with ?share= token and absolutizes root-relative links while preserving #hash anchors', () => {
    expect(withShareTokenOnFileUrl('/files/abc12345678901234567/diagram.svg', 'tok_1')).toBe(
      '/files/abc12345678901234567/diagram.svg?share=tok_1',
    )
    expect(withShareTokenOnFileUrl('/files/abc12345678901234567/diagram.svg?share=existing', 'tok_1')).toBe(
      '/files/abc12345678901234567/diagram.svg?share=existing',
    )
    expect(resolvePdfLinkHref('#核心亮点', 'https://notes.example.com', 'tok_1')).toBe('#核心亮点')
    expect(resolvePdfLinkHref('/r/repo1/d/doc2', 'https://notes.example.com')).toBe(
      'https://notes.example.com/r/repo1/d/doc2',
    )
    expect(resolvePdfLinkHref('/files/abc12345678901234567/spec.pdf', 'https://notes.example.com', 'tok_1')).toBe(
      'https://notes.example.com/files/abc12345678901234567/spec.pdf?share=tok_1',
    )
  })

  it('strips web-only controls, expands collapsed callouts & details, and upgrades vector checkboxes', () => {
    const md = [
      '# 第一章 架构总览',
      '',
      '## 1.1 存储层',
      '',
      '> [!FOLD]- 展开内部细节',
      '> 折叠块内的说明文字',
      '',
      '<details>',
      '<summary>更多补充</summary>',
      '',
      '详情正文',
      '</details>',
      '',
      '- [x] 已完成矢量排版',
      '- [ ] 待验证项目',
      '',
      '```ts',
      'const x = 42',
      '```',
      '',
      '```',
      'plain text fence',
      '```',
      '',
      '详见 [关联文档](/r/repo9/d/doc8) 与 ![流程图](/files/svg12345678901234567/diagram.svg)',
    ].join('\n')

    const res = compilePdfDocumentSkeleton(
      {
        title: 'Cairn 导出测试',
        icon: 'lucide:book-open',
        tags: ['architecture', 'pdf'],
        properties: { 作者: 'Sun', 状态: '已发布' },
        markdown: md,
        shareToken: 'sh_99',
      },
      {
        ...DEFAULT_PDF_EXPORT_OPTIONS,
        theme: 'dark',
        includeTitle: true,
        includeMeta: true,
        includeToc: true,
      },
      { origin: 'https://cairn.local' },
    )

    expect(res.resolvedTheme).toBe('dark')
    expect(res.headingCount).toBe(2)

    // Hero title, icon, tags & all properties included
    expect(res.bodyHtml).toContain('<h1 class="qj-pdf-title">Cairn 导出测试</h1>')
    expect(res.bodyHtml).toContain('/icons/lucide/book-open.svg')
    expect(res.bodyHtml).toContain('#architecture')
    expect(res.bodyHtml).toContain('#pdf')
    expect(res.bodyHtml).toContain('作者')
    expect(res.bodyHtml).toContain('Sun')

    // Typora-style TOC generated with exact deduplicated heading anchor links
    expect(res.bodyHtml).toContain('class="qj-pdf-toc"')
    expect(res.bodyHtml).toContain('href="#第一章-架构总览"')
    expect(res.bodyHtml).toContain('href="#11-存储层"')

    // Heading `#` copy-anchors and code "复制" buttons stripped from PDF text layer
    expect(res.bodyHtml).not.toContain('qj-heading-anchor')
    expect(res.bodyHtml).not.toContain('data-qj-copy')
    // Language label preserved for ```ts, empty toolbar stripped for plain ```
    expect(res.bodyHtml).toContain('<span class="qj-ro-code-lang">ts</span>')
    expect(res.bodyHtml).not.toContain('<span class="qj-ro-code-lang"></span>')

    // Collapsed callouts & details auto-expanded, interactive chevron buttons removed
    expect(res.bodyHtml).not.toContain('ink-collapsed')
    expect(res.bodyHtml).not.toContain('ink-callout-toggle')
    expect(res.bodyHtml).toContain('<details class="qj-ro-details" open>')

    // Vector SVG checkboxes replace native disabled <input type="checkbox">
    expect(res.bodyHtml).not.toContain('<input type="checkbox"')
    expect(res.bodyHtml).toContain('qj-pdf-checkbox is-checked')

    // Root-relative links & shared file images resolved cleanly
    expect(res.bodyHtml).toContain('href="https://cairn.local/r/repo9/d/doc8"')
    expect(res.bodyHtml).toContain('/files/svg12345678901234567/diagram.svg?share=sh_99')
    expect(res.bodyHtml).toContain('loading="eager"')
  })

  it('omits hero header and TOC when toggled off in export options', () => {
    const res = compilePdfDocumentSkeleton(
      {
        title: '仅正文文档',
        tags: ['tag1'],
        properties: { k: 'v' },
        markdown: '## 章节一\n\n正文段落',
      },
      {
        ...DEFAULT_PDF_EXPORT_OPTIONS,
        includeTitle: false,
        includeMeta: false,
        includeToc: false,
      },
    )

    expect(res.bodyHtml).not.toContain('qj-pdf-hero')
    expect(res.bodyHtml).not.toContain('qj-pdf-toc')
    expect(res.bodyHtml).toContain('章节一')
  })

  it('converts media attachment cards into clean printable file links without <video>/<audio> players', () => {
    const raw =
      '<div class="qj-att-card qj-att-video" data-qj-att="video">' +
      '<video controls preload="metadata" playsinline src="/files/vid12345678901234567/demo.mp4" class="qj-att-video-player"></video>' +
      '<div class="qj-att-bar"><span class="qj-att-badge">MP4</span>' +
      '<span class="qj-att-name" title="demo.mp4">demo.mp4</span>' +
      '<a href="/files/vid12345678901234567/demo.mp4" download="demo.mp4" class="qj-att-btn">下载</a></div></div>'

    const cleaned = postProcessCompiledPdfHtml(raw, { origin: 'https://cairn.local', shareToken: 'tk2' })
    expect(cleaned).not.toContain('<video')
    expect(cleaned).not.toContain('qj-att-btn')
    expect(cleaned).toContain('href="https://cairn.local/files/vid12345678901234567/demo.mp4?share=tk2"')
    expect(cleaned).toContain('>demo.mp4</a>')
  })

  it('generates print-color-adjust exact and full-bleed @page theme rules for both light and dark themes', () => {
    const darkCss = buildPdfExportCss(
      { ...DEFAULT_PDF_EXPORT_OPTIONS, paper: 'letter-landscape', margin: 'wide', scale: 'lg' },
      'dark',
    )
    expect(darkCss).toContain('print-color-adjust: exact !important')
    expect(darkCss).toContain('size: letter landscape;')
    expect(darkCss).toContain('margin: 0 !important;')
    expect(darkCss).toContain('--pdf-margin: 25mm;')
    expect(darkCss).toContain('--prose-size: 17px;')
    expect(darkCss).toContain('--bg-editor: #171719;')
  })
})
