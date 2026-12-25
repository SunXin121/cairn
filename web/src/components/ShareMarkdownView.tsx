// Unified Read-Only Markdown Renderer for Public Share Pages (`/s/:token`) & Live Split Preview.
// Powered by `markdownCompiler.ts` (`unified`/`remark`) for 100% syntax parity with `Editor v2`,
// `--syn-*` CSS-var 0ms code block theme switching, 0ms Mermaid theme hot-reload, heading `#`
// anchor link copy, rich attachment/audio/video/PDF cards, and click-to-open `MediaLightbox`.

import { useEffect, useMemo, useRef } from 'react'
import { shareApi } from '../api'
import { handlePdfToggleClick } from '../editor/attachmentUtils'
import { compileMarkdownToHtml, sanitizeDiagramSvg } from '../editor/markdownCompiler'
import { loadKatex } from '../editor/math'
import { onMermaidThemeRefresh, renderTextDiagram } from '../editor/previews'
import { highlightCodeToHtml } from '../editor/syntaxTheme'
import { emitAppEvent } from '../events'
import { copyText } from './dialog'
import { collectDocumentMedia, openMediaLightbox } from './MediaLightbox'

const LARGE_DOC = 50_000

const escHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export default function ShareMarkdownView({
  markdown,
  shareToken,
}: {
  markdown: string
  shareToken?: string
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const compiled = useMemo(() => compileMarkdownToHtml(markdown), [markdown])

  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    let cancelled = false
    let embedConfigured = false

    el.innerHTML = compiled.html

    const diagramNodes: { node: HTMLElement; code: string }[] = []
    const tableNodes: { node: HTMLElement; code: string }[] = []
    const mathNodes: { node: HTMLElement; code: string; display: boolean }[] = []

    el.querySelectorAll<HTMLElement>('[data-qj-sp]').forEach((ph) => {
      const id = ph.getAttribute('data-qj-sp')!
      const item = compiled.specials.get(id)
      if (!item) return
      switch (item.kind) {
        case 'diagram':
          ph.innerHTML = '<div class="ink-preview-hint">图表渲染中…</div>'
          diagramNodes.push({ node: ph, code: item.code })
          break
        case 'table':
          ph.innerHTML = '<div class="ink-preview-hint">表格加载中…</div>'
          tableNodes.push({ node: ph, code: item.code })
          break
        case 'math-block':
        case 'math-inline':
          mathNodes.push({ node: ph, code: item.code, display: item.kind === 'math-block' })
          break
      }
    })

    // Highlight static code blocks asynchronously with Lezer -> `.syn-*` spans (`--syn-*` tokens)
    el.querySelectorAll<HTMLElement>('[data-qj-code-id]').forEach((codeBox) => {
      const id = codeBox.getAttribute('data-qj-code-id')!
      const item = compiled.specials.get(id)
      if (!item || !item.lang) return
      highlightCodeToHtml(item.code, item.lang)
        .then((highlighted) => {
          if (cancelled) return
          const codeEl = codeBox.querySelector('pre > code')
          if (codeEl) codeEl.innerHTML = highlighted
        })
        .catch(() => {})
    })

    if (mathNodes.length > 0) {
      loadKatex()
        .then((katex) => {
          if (cancelled) return
          for (const m of mathNodes) {
            try {
              katex.render(m.code, m.node, { displayMode: m.display, throwOnError: false, strict: 'ignore' })
            } catch {
              m.node.textContent = m.code
            }
          }
        })
        .catch(() => {})
    }

    const renderMermaidNodes = () => {
      if (!diagramNodes.length) return
      for (const d of diagramNodes) {
        renderTextDiagram('mermaid', d.code)
          .then((svgHtml) => {
            if (cancelled) return
            d.node.innerHTML = sanitizeDiagramSvg(svgHtml)
          })
          .catch((e: any) => {
            if (cancelled) return
            d.node.innerHTML = `<div class="ink-preview-error"><strong>图表渲染失败</strong><pre>${escHtml(String(e?.message ?? e))}</pre></div>`
          })
      }
    }

    renderMermaidNodes()

    // 0ms theme hot-reload for Mermaid SVGs without remounting or losing scroll/callout state!
    const offMermaidTheme = diagramNodes.length
      ? onMermaidThemeRefresh(() => {
          if (!cancelled) renderMermaidNodes()
        })
      : () => {}

    if (tableNodes.length > 0) {
      import('../table/embed')
        .then(({ renderTableEmbed, setEmbedSource }) => {
          if (cancelled) return
          if (shareToken) {
            embedConfigured = true
            setEmbedSource(
              (id, viewId) => shareApi.table(shareToken, id, viewId),
              () => null,
            )
          }
          for (const t of tableNodes) {
            const apply = (html: string) => {
              if (!cancelled) t.node.innerHTML = html
            }
            const sync = renderTableEmbed(t.code, apply)
            if (sync !== undefined) apply(sync)
          }
        })
        .catch(() => {})
    }

    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (!target) return

      // 1. Copy code button
      const copyBtn = target.closest<HTMLButtonElement>('button[data-qj-copy]')
      if (copyBtn) {
        e.preventDefault()
        const code = copyBtn.closest('.qj-ro-code')?.querySelector('pre code')?.textContent ?? ''
        void copyText(code, '已复制')
        return
      }

      // 2. Inline PDF preview toggle
      const pdfBtn = target.closest<HTMLElement>('[data-qj-pdf-toggle]')
      if (pdfBtn) {
        e.preventDefault()
        handlePdfToggleClick(pdfBtn)
        return
      }

      // 3. Heading `#` anchor copy link
      const anchor = target.closest<HTMLAnchorElement>('a[data-qj-anchor]')
      if (anchor) {
        e.preventDefault()
        const slug = anchor.getAttribute('data-qj-anchor') || ''
        if (slug) {
          const url = `${location.origin}${location.pathname}${location.search}#${slug}`
          history.replaceState(null, '', `#${slug}`)
          void copyText(url, '章节锚点链接已复制')
        }
        return
      }

      // 4. Foldable callout toggle
      const calloutTitle = target.closest<HTMLElement>('blockquote.ink-callout.ink-foldable > .ink-callout-title')
      if (calloutTitle && !target.closest('a[href]')) {
        e.preventDefault()
        const bq = calloutTitle.parentElement!
        const collapsed = bq.classList.toggle('ink-collapsed')
        const btn = calloutTitle.querySelector<HTMLButtonElement>('.ink-callout-toggle')
        if (btn) {
          btn.setAttribute('aria-expanded', String(!collapsed))
          btn.title = collapsed ? '展开' : '收起'
        }
        return
      }

      // 5. In-app navigation links
      const nav = target.closest<HTMLAnchorElement>('a[data-qj-nav]')
      if (nav) {
        e.preventDefault()
        const href = nav.getAttribute('href')
        if (href) emitAppEvent('qj-nav', href)
        return
      }

      // 6. Click on any image, Mermaid SVG, or Excalidraw/draw.io SVG -> open MediaLightbox!
      const mediaEl = target.closest<HTMLElement>('.ink-diagram svg, .ink-drawing img, .qj-image-block img, img[data-qj-lightbox-media]')
      if (mediaEl && !mediaEl.closest('.bt-embed, a[href]')) {
        e.preventDefault()
        const { items, index } = collectDocumentMedia(el, mediaEl)
        if (items.length) openMediaLightbox(items, index)
      }
    }

    el.addEventListener('click', onClick)

    // Scroll to initial URL `#hash` anchor if present
    if (location.hash.length > 1) {
      const targetId = decodeURIComponent(location.hash.slice(1))
      const headingEl = document.getElementById(targetId)
      if (headingEl && el.contains(headingEl)) {
        requestAnimationFrame(() => headingEl.scrollIntoView({ block: 'start' }))
      }
    }

    return () => {
      cancelled = true
      offMermaidTheme()
      el.removeEventListener('click', onClick)
      if (embedConfigured) {
        void import('../table/embed').then((m) => m.resetEmbedSource())
      }
    }
  }, [compiled, shareToken])

  return (
    <div className={'ink-editor readonly qj-share-md' + (markdown.length >= LARGE_DOC ? ' large' : '')}>
      <div className="milkdown">
        <div ref={hostRef} className="ProseMirror" />
      </div>
    </div>
  )
}
