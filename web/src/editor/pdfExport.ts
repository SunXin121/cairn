// Typora-Style Standalone Themed PDF Document Compiler & Isolated Vector Print Engine.
//
// Why this replaces raw `window.print()` on the live SPA:
// 1. Compiles raw Markdown + document metadata into a standalone, zero-chrome HTML document
//    independent of editor mode (WYSIWYG / Split / Source), Sidebar margin, or SplitWorkspace.
// 2. Preserves 100% of Cairn's Light & Dark theme design tokens (paper/obsidian surfaces,
//    Lezer syntax highlighting, tinted callouts, inline code, GFM & Bitable tables, KaTeX math,
//    and theme-matched vector Mermaid / Excalidraw / draw.io SVGs) with `print-color-adjust: exact`.
// 3. Uses `@page { margin: 0 }` + full-bleed fixed canvas backdrop + repeating `<thead>`/`<tfoot>`
//    page margin spacers so browser URL/timestamp webpage headers are suppressed automatically and
//    Dark theme pages render edge-to-edge without white margin frames.

import { shareApi } from '../api'
import { iconSrc } from '../components/icons'
import { isDark } from '../theme'
import { getCachedHighlightHtml, highlightCodeToHtml } from './codeHighlight'
import { getCachedKatexHtml, loadKatex, renderKatexToString } from './katexLoader'
import {
  compileMarkdownToHtml,
  sanitizeDiagramSvg,
  type CompiledHeading,
  type CompiledMarkdownResult,
} from './markdownCompiler'
import {
  getCachedSanitizedDiagramForTheme,
  renderSanitizedTextDiagramForTheme,
} from './previews'

export type PdfThemeOption = 'auto' | 'light' | 'dark'
export type PdfPaperOption = 'a4-portrait' | 'a4-landscape' | 'letter-portrait' | 'letter-landscape'
export type PdfMarginOption = 'compact' | 'normal' | 'wide'
export type PdfScaleOption = 'sm' | 'md' | 'lg'

export interface PdfExportOptions {
  theme: PdfThemeOption
  paper: PdfPaperOption
  margin: PdfMarginOption
  scale: PdfScaleOption
  includeTitle: boolean
  includeMeta: boolean
  includeToc: boolean
}

export interface PdfDocumentSource {
  title: string
  markdown: string
  icon?: string
  tags?: string[]
  properties?: Record<string, unknown>
  updatedAt?: number
  shareToken?: string
}

export interface PaperSpec {
  cssSize: string
  widthMm: number
  heightMm: number
  label: string
  sublabel: string
}

export const PDF_OPTIONS_STORAGE_KEY = 'qj.pdfExport'

export const DEFAULT_PDF_EXPORT_OPTIONS: PdfExportOptions = {
  theme: 'auto',
  paper: 'a4-portrait',
  margin: 'normal',
  scale: 'md',
  includeTitle: true,
  includeMeta: true,
  includeToc: false,
}

export const PDF_PAPER_SPECS: Record<PdfPaperOption, PaperSpec> = {
  'a4-portrait': {
    cssSize: 'A4 portrait',
    widthMm: 210,
    heightMm: 297,
    label: 'A4 纵向',
    sublabel: '210 × 297 mm',
  },
  'a4-landscape': {
    cssSize: 'A4 landscape',
    widthMm: 297,
    heightMm: 210,
    label: 'A4 横向',
    sublabel: '297 × 210 mm',
  },
  'letter-portrait': {
    cssSize: 'letter portrait',
    widthMm: 215.9,
    heightMm: 279.4,
    label: 'Letter 纵向',
    sublabel: '8.5 × 11 in',
  },
  'letter-landscape': {
    cssSize: 'letter landscape',
    widthMm: 279.4,
    heightMm: 215.9,
    label: 'Letter 横向',
    sublabel: '11 × 8.5 in',
  },
}

export const PDF_MARGIN_MM: Record<PdfMarginOption, number> = {
  compact: 12,
  normal: 18,
  wide: 25,
}

export const PDF_SCALE_PX: Record<PdfScaleOption, number> = {
  sm: 14,
  md: 15.5,
  lg: 17,
}

const MM_TO_PX = 96 / 25.4

export function paperWidthPx(paper: PdfPaperOption): number {
  return Math.round(PDF_PAPER_SPECS[paper].widthMm * MM_TO_PX)
}

export function paperHeightPx(paper: PdfPaperOption): number {
  return Math.round(PDF_PAPER_SPECS[paper].heightMm * MM_TO_PX)
}

export function resolvePdfTheme(theme: PdfThemeOption, currentDark = isDark()): 'light' | 'dark' {
  if (theme === 'light' || theme === 'dark') return theme
  return currentDark ? 'dark' : 'light'
}

export function sanitizePdfFilename(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || '无标题文档'
}

export function loadPdfExportOptions(): PdfExportOptions {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PDF_OPTIONS_STORAGE_KEY) : null
    if (!raw) return { ...DEFAULT_PDF_EXPORT_OPTIONS }
    const p = JSON.parse(raw) as Partial<PdfExportOptions>
    return {
      theme: p.theme === 'auto' || p.theme === 'light' || p.theme === 'dark' ? p.theme : DEFAULT_PDF_EXPORT_OPTIONS.theme,
      paper: p.paper && p.paper in PDF_PAPER_SPECS ? p.paper : DEFAULT_PDF_EXPORT_OPTIONS.paper,
      margin: p.margin && p.margin in PDF_MARGIN_MM ? p.margin : DEFAULT_PDF_EXPORT_OPTIONS.margin,
      scale: p.scale && p.scale in PDF_SCALE_PX ? p.scale : DEFAULT_PDF_EXPORT_OPTIONS.scale,
      includeTitle: typeof p.includeTitle === 'boolean' ? p.includeTitle : DEFAULT_PDF_EXPORT_OPTIONS.includeTitle,
      includeMeta: typeof p.includeMeta === 'boolean' ? p.includeMeta : DEFAULT_PDF_EXPORT_OPTIONS.includeMeta,
      includeToc: typeof p.includeToc === 'boolean' ? p.includeToc : DEFAULT_PDF_EXPORT_OPTIONS.includeToc,
    }
  } catch {
    return { ...DEFAULT_PDF_EXPORT_OPTIONS }
  }
}

export function savePdfExportOptions(opts: PdfExportOptions): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PDF_OPTIONS_STORAGE_KEY, JSON.stringify(opts))
    }
  } catch {
    /* ignore storage quota errors */
  }
}

const escHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const CHECKBOX_CHECKED_SVG =
  '<span class="qj-pdf-checkbox is-checked" aria-hidden="true">' +
  '<svg viewBox="0 0 16 16" width="14.5" height="14.5" fill="none">' +
  '<rect x="1" y="1" width="14" height="14" rx="3.5" fill="currentColor"/>' +
  '<path d="M4.3 8.2 6.8 10.7 11.8 5.4" stroke="var(--accent-contrast, #ffffff)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
  '</svg></span>'

const CHECKBOX_UNCHECKED_SVG =
  '<span class="qj-pdf-checkbox" aria-hidden="true">' +
  '<svg viewBox="0 0 16 16" width="14.5" height="14.5" fill="none">' +
  '<rect x="1.5" y="1.5" width="13" height="13" rx="3.2" stroke="currentColor" stroke-width="1.4"/>' +
  '</svg></span>'

export function withShareTokenOnFileUrl(rawUrl: string, shareToken?: string): string {
  if (!shareToken || !rawUrl) return rawUrl
  if (!/(?:^|https?:\/\/[^/]+)\/files\/[0-9a-zA-Z_-]+\//.test(rawUrl)) return rawUrl
  if (/[?&]share=/.test(rawUrl)) return rawUrl
  const hashIdx = rawUrl.indexOf('#')
  const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : ''
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}share=${encodeURIComponent(shareToken)}${hash}`
}

export function resolvePdfLinkHref(rawHref: string, origin?: string, shareToken?: string): string {
  const trimmed = rawHref.trim()
  if (!trimmed || trimmed.startsWith('#') || /^(?:mailto|tel|data|blob):/i.test(trimmed)) {
    return trimmed
  }
  const withShare = withShareTokenOnFileUrl(trimmed, shareToken)
  if (!origin || /^https?:\/\//i.test(withShare)) return withShare
  if (withShare.startsWith('/')) {
    return `${origin.replace(/\/+$/, '')}${withShare}`
  }
  return withShare
}

function renderHeroIconHtml(rawIcon: string | undefined, shareToken?: string): string {
  const icon = rawIcon?.trim() ?? ''
  if (!icon) return ''
  if (icon.startsWith('/files/')) {
    const src = escHtml(withShareTokenOnFileUrl(icon, shareToken))
    return `<div class="qj-pdf-icon"><img src="${src}" alt="" loading="eager" decoding="sync" /></div>`
  }
  const libSrc = iconSrc(icon)
  if (libSrc) {
    return (
      `<div class="qj-pdf-icon">` +
      `<span class="qj-pdf-icon-mask" style="--icon:url('${escHtml(libSrc)}')"></span>` +
      `</div>`
    )
  }
  return `<div class="qj-pdf-icon"><span class="qj-pdf-icon-glyph">${escHtml(icon)}</span></div>`
}

function renderHeroSectionHtml(
  source: PdfDocumentSource,
  options: PdfExportOptions,
  cleanTitle: string,
): string {
  const showTitle = options.includeTitle
  const tags = options.includeMeta ? (source.tags ?? []).map((t) => t.trim()).filter(Boolean) : []
  const propEntries = options.includeMeta
    ? Object.entries(source.properties ?? {}).filter(([k]) => k.trim() !== '')
    : []
  const hasMeta = tags.length > 0 || propEntries.length > 0

  if (!showTitle && !hasMeta) return ''

  let html = '<header class="qj-pdf-hero">'
  if (showTitle) {
    html += renderHeroIconHtml(source.icon, source.shareToken)
    html += `<h1 class="qj-pdf-title">${escHtml(cleanTitle)}</h1>`
  }

  if (hasMeta) {
    html += '<div class="qj-pdf-meta">'
    if (tags.length > 0) {
      html +=
        '<div class="qj-pdf-tags">' +
        tags.map((t) => `<span class="qj-pdf-tag">#${escHtml(t.replace(/^#+/, ''))}</span>`).join('') +
        '</div>'
    }
    if (propEntries.length > 0) {
      html +=
        '<div class="qj-pdf-props">' +
        propEntries
          .map(([k, v]) => {
            const valStr =
              v === null || v === undefined || v === ''
                ? '—'
                : typeof v === 'object'
                  ? JSON.stringify(v)
                  : String(v)
            return (
              `<div class="qj-pdf-prop-row">` +
              `<span class="qj-pdf-prop-key">${escHtml(k)}</span>` +
              `<span class="qj-pdf-prop-val">${escHtml(valStr)}</span>` +
              `</div>`
            )
          })
          .join('') +
        '</div>'
    }
    html += '</div>'
  }

  html += '</header>'
  return html
}

function renderTocHtml(headings: readonly CompiledHeading[]): string {
  if (headings.length === 0) return ''
  let minLevel = 6
  for (const h of headings) {
    if (h.level < minLevel) minLevel = h.level
  }
  const items = headings
    .map((h) => {
      const indent = Math.max(0, Math.min(5, h.level - minLevel))
      return (
        `<a class="qj-pdf-toc-item" data-level="${h.level}" style="--toc-indent:${indent}" href="#${escHtml(h.id)}">` +
        `<span class="qj-pdf-toc-bullet" aria-hidden="true"></span>` +
        `<span class="qj-pdf-toc-text">${escHtml(h.text)}</span>` +
        `</a>`
      )
    })
    .join('')

  return (
    `<nav class="qj-pdf-toc" aria-label="文档目录">` +
    `<div class="qj-pdf-toc-head">目录</div>` +
    `<div class="qj-pdf-toc-list">${items}</div>` +
    `</nav>`
  )
}

/**
 * Pure string transformation that cleans interactive web widgets out of compiled Markdown HTML
 * before mounting into the PDF document:
 * - Removes hover `#` heading anchors and code-block "复制" buttons so PDF text selection stays clean
 * - Removes empty code-block header bars when no language is specified
 * - Auto-expands collapsed callouts (`ink-collapsed`) and `<details>` blocks
 * - Replaces native `<input type="checkbox">` with crisp vector SVG checkboxes
 * - Converts media attachment cards into clean printable file links
 * - Normalizes root-relative links to absolute origin URLs and appends `?share=` when needed
 */
export function postProcessCompiledPdfHtml(
  rawHtml: string,
  opts: { origin?: string; shareToken?: string } = {},
): string {
  let html = rawHtml

  // 1. Strip heading `#` copy-anchor links so Ctrl+A / copy in PDF never copies trailing `#`
  html = html.replace(/<a\b[^>]*\bclass="qj-heading-anchor"[^>]*>#<\/a>/g, '')

  // 2. Strip code block "复制" button; collapse empty language toolbar completely
  html = html.replace(
    /<div class="qj-ro-code-bar"><span class="qj-ro-code-lang"><\/span><button\b[^>]*\bdata-qj-copy[^>]*>[\s\S]*?<\/button><\/div>/g,
    '',
  )
  html = html.replace(/<button\b[^>]*\bdata-qj-copy[^>]*>[\s\S]*?<\/button>/g, '')

  // 3. Auto-expand collapsed callouts and strip interactive fold toggle chevrons
  html = html.replace(
    /(<blockquote\b[^>]*\bclass="[^"]*)\bink-collapsed\b([^"]*")/g,
    (_, pre: string, post: string) => `${pre}${post}`.replace(/\s{2,}/g, ' ').replace(' "', '"'),
  )
  html = html.replace(/<button\b[^>]*\bclass="ink-callout-toggle"[^>]*>[\s\S]*?<\/button>/g, '')

  // 4. Force all `<details class="qj-ro-details">` blocks open
  html = html.replace(/<details class="qj-ro-details"(?!\s+open\b)/g, '<details class="qj-ro-details" open')

  // 5. Replace task list checkboxes with crisp vector SVGs
  html = html.replace(
    /<input type="checkbox" disabled checked \/>/g,
    CHECKBOX_CHECKED_SVG,
  )
  html = html.replace(
    /<input type="checkbox" disabled \/>/g,
    CHECKBOX_UNCHECKED_SVG,
  )

  // 6. Clean attachment cards: strip unprintable `<video>`, `<audio>`, preview toggles, and action buttons
  html = html.replace(/<video\b[^>]*><\/video>/g, '')
  html = html.replace(/<audio\b[^>]*><\/audio>/g, '')
  html = html.replace(/<button\b[^>]*\bdata-qj-pdf-toggle[^>]*>[\s\S]*?<\/button>/g, '')
  html = html.replace(/<div class="qj-att-pdf-stage"[^>]*><\/div>/g, '')

  // Turn attachment card download `<a href="..." ... class="qj-att-btn">` + `<span class="qj-att-name">` into a clickable title link
  html = html.replace(
    /<span class="qj-att-name" title="([^"]*)">([\s\S]*?)<\/span><a href="([^"]*)"[^>]*\bclass="qj-att-btn"[^>]*>[\s\S]*?<\/a>/g,
    (_, titleAttr: string, label: string, href: string) => {
      const resolved = escHtml(resolvePdfLinkHref(href, opts.origin, opts.shareToken))
      return `<a href="${resolved}" target="_blank" rel="noopener noreferrer" class="qj-att-name qj-att-link" title="${titleAttr}">${label}</a>`
    },
  )

  // 7. Upgrade all `<img>` tags to eager loading + sync decoding + optional shareToken on `/files/...`
  html = html.replace(/<img\b([^>]*)>/g, (full, attrs: string) => {
    let next = attrs
      .replace(/\bloading="lazy"/g, 'loading="eager"')
      .replace(/\bdecoding="async"/g, 'decoding="sync"')
    if (opts.shareToken) {
      next = next.replace(/\bsrc="([^"]*)"/, (_, srcVal: string) => {
        return `src="${escHtml(withShareTokenOnFileUrl(srcVal, opts.shareToken))}"`
      })
    }
    return next === attrs ? full : `<img${next}>`
  })

  // 8. Normalize `<a href="...">` root-relative links to absolute origin URLs (preserving `#slug` anchors)
  if (opts.origin || opts.shareToken) {
    html = html.replace(/<a\b([^>]*?)\bhref="([^"]*)"([^>]*)>/g, (full, before: string, hrefVal: string, after: string) => {
      const resolved = resolvePdfLinkHref(hrefVal, opts.origin, opts.shareToken)
      if (resolved === hrefVal) return full
      return `<a${before}href="${escHtml(resolved)}"${after}>`
    })
  }

  return html
}

export interface CompiledPdfSkeleton {
  cleanTitle: string
  resolvedTheme: 'light' | 'dark'
  compiled: CompiledMarkdownResult
  headingCount: number
  bodyHtml: string
}

export function compilePdfDocumentSkeleton(
  source: PdfDocumentSource,
  options: PdfExportOptions,
  opts: { currentDark?: boolean; origin?: string } = {},
): CompiledPdfSkeleton {
  const cleanTitle = source.title.trim() || '无标题文档'
  const resolvedTheme = resolvePdfTheme(options.theme, opts.currentDark)
  const compiled = compileMarkdownToHtml(source.markdown)
  const heroHtml = renderHeroSectionHtml(source, options, cleanTitle)
  const tocHtml = options.includeToc ? renderTocHtml(compiled.headings) : ''
  const proseInner = postProcessCompiledPdfHtml(compiled.html, {
    origin: opts.origin,
    shareToken: source.shareToken,
  })

  const bodyHtml =
    `<div class="qj-pdf-backdrop" aria-hidden="true"></div>` +
    `<table class="qj-pdf-print-shell" role="presentation">` +
    `<thead><tr><td class="qj-pdf-print-spacer-top"></td></tr></thead>` +
    `<tbody><tr><td class="qj-pdf-print-cell">` +
    `<article class="qj-pdf-article">` +
    heroHtml +
    tocHtml +
    `<div class="ink-editor readonly qj-share-md qj-pdf-prose">` +
    `<div class="milkdown"><div class="ProseMirror">${proseInner}</div></div>` +
    `</div>` +
    `</article>` +
    `</td></tr></tbody>` +
    `<tfoot><tr><td class="qj-pdf-print-spacer-bottom"></td></tr></tfoot>` +
    `</table>`

  return {
    cleanTitle,
    resolvedTheme,
    compiled,
    headingCount: compiled.headings.length,
    bodyHtml,
  }
}

/**
 * Generates the complete, self-contained Typora-style PDF stylesheet for the chosen theme,
 * paper dimensions, margins, and font scale. Embeds Cairn's exact Light & Dark theme design
 * tokens so the exported PDF preserves 100% of the active theme's visual identity.
 */
export function buildPdfExportCss(options: PdfExportOptions, resolvedTheme: 'light' | 'dark'): string {
  const paper = PDF_PAPER_SPECS[options.paper]
  const marginMm = PDF_MARGIN_MM[options.margin]
  const fontSizePx = PDF_SCALE_PX[options.scale]
  const maxMediaHeightMm = Math.max(80, Math.round(paper.heightMm - marginMm * 2 - 16))
  const studioBg = resolvedTheme === 'dark' ? '#0d0d10' : '#eae9e4'

  return `
/* =====================================================================
   Cairn Typora-Class Standalone PDF Stylesheet (Theme: ${resolvedTheme})
   ===================================================================== */
:root {
  --font-ui: ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI Variable Display', 'Segoe UI', Helvetica,
    'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', 'Noto Sans CJK SC', 'Apple Color Emoji',
    Arial, sans-serif, 'Segoe UI Emoji', 'Segoe UI Symbol';
  --font-serif: 'Lyon-Text', Georgia, ui-serif, YuMincho, 'Yu Mincho', 'Hiragino Mincho ProN', 'Hiragino Mincho Pro',
    'Songti SC', 'Noto Serif CJK SC', 'Source Han Serif SC', 'SimSun', serif;
  --font-mono: 'iawriter-mono', Nitti, ui-monospace, 'SF Mono', Menlo, Consolas, 'Liberation Mono', 'Sarasa Mono SC',
    monospace;

  --prose-font: var(--font-ui);
  --prose-size: ${fontSizePx}px;
  --prose-line: 1.78;
  --pdf-margin: ${marginMm}mm;
  --pdf-paper-w: ${paper.widthMm}mm;
  --pdf-paper-h: ${paper.heightMm}mm;
  --r-sm: 6px;
  --r-md: 8px;
  --r-lg: 10px;
  --radius-sm: 6px;
  --radius: 8px;
  --radius-lg: 10px;
}

:root[data-theme='light'] {
  color-scheme: light;
  --bg-sunken: #f4f4f1;
  --bg-base: #fafaf8;
  --bg-editor: #ffffff;
  --bg-surface: #ffffff;
  --bg-raised: #ffffff;
  --bg-inset: #f1f0ec;
  --bg-hover: rgba(32, 31, 27, 0.052);
  --bg-active: rgba(32, 31, 27, 0.088);
  --border-subtle: rgba(32, 31, 27, 0.09);
  --border-default: rgba(32, 31, 27, 0.14);
  --border-strong: rgba(32, 31, 27, 0.23);
  --text-primary: #22211d;
  --text-secondary: #676661;
  --text-tertiary: #8f8e88;
  --accent: #2383e2;
  --accent-contrast: #ffffff;
  --accent-soft: rgba(35, 131, 226, 0.13);
  --accent-softer: rgba(35, 131, 226, 0.08);
  --success: #0f7b6c;
  --warning: #cb912f;
  --danger: #e03e3e;
  --highlight: #fbf3db;
  --c-code-bg: #f6f5f2;
  --c-inline-code: #d94242;
  --c-inline-code-bg: rgba(135, 131, 120, 0.15);
  --c-info: #2383e2;
  --c-info-bg: #eef6fc;
  --c-warn: #cb912f;
  --c-warn-soft: #fbf3db;
  --c-success: #0f7b6c;
  --c-success-bg: #edf3ec;
  --c-error: #e03e3e;
  --c-error-bg: #fdebec;
  --c-paper: #ffffff;
  --bt-star: #cb912f;
  --bt-star-off: #e3e2e0;
  --syn-keyword: #8250df;
  --syn-atom: #0550ae;
  --syn-number: #116329;
  --syn-string: #a40e26;
  --syn-regexp: #953800;
  --syn-variable: #0550ae;
  --syn-type: #0f7b6c;
  --syn-property: #0969da;
  --syn-comment: #6e7781;
  --syn-invalid: #cf222e;
  --syn-heading: #1f2328;
  --tag-0-bg: #d3e5ef; --tag-0-fg: #183347;
  --tag-1-bg: #fadec9; --tag-1-fg: #49290e;
  --tag-2-bg: #dbeddb; --tag-2-fg: #1c3829;
  --tag-3-bg: #ffe2dd; --tag-3-fg: #5d1715;
  --tag-4-bg: #e8deee; --tag-4-fg: #412454;
  --tag-5-bg: #ddedea; --tag-5-fg: #1b3c3a;
  --tag-6-bg: #fdecc8; --tag-6-fg: #402c1b;
  --tag-7-bg: #f5e0e9; --tag-7-fg: #4c2337;
  --tag-8-bg: #e3e2e0; --tag-8-fg: #32302c;
  --tag-9-bg: #eee0da; --tag-9-fg: #442a1e;
}

:root[data-theme='dark'] {
  color-scheme: dark;
  --bg-sunken: #131315;
  --bg-base: #101012;
  --bg-editor: #171719;
  --bg-surface: #1e1e21;
  --bg-raised: #28282c;
  --bg-inset: #222226;
  --bg-hover: rgba(255, 255, 255, 0.06);
  --bg-active: rgba(255, 255, 255, 0.1);
  --border-subtle: rgba(255, 255, 255, 0.088);
  --border-default: rgba(255, 255, 255, 0.135);
  --border-strong: rgba(255, 255, 255, 0.21);
  --text-primary: rgba(255, 255, 255, 0.91);
  --text-secondary: #a5a4a0;
  --text-tertiary: #7f7e7a;
  --accent: #3892f0;
  --accent-contrast: #ffffff;
  --accent-soft: rgba(56, 146, 240, 0.2);
  --accent-softer: rgba(56, 146, 240, 0.12);
  --success: #4dab9a;
  --warning: #d99b26;
  --danger: #ff7369;
  --highlight: rgba(203, 145, 47, 0.3);
  --c-code-bg: #1f1f24;
  --c-inline-code: #ff857d;
  --c-inline-code-bg: rgba(145, 141, 130, 0.24);
  --c-info: #58a4d4;
  --c-info-bg: #1b2733;
  --c-warn: #e2ac4b;
  --c-warn-soft: #2a2317;
  --c-success: #4dab9a;
  --c-success-bg: #192926;
  --c-error: #ff7369;
  --c-error-bg: #2d1c1d;
  --c-paper: #ffffff;
  --bt-star: #e2ac4b;
  --bt-star-off: #3a3a3a;
  --syn-keyword: #d29bf5;
  --syn-atom: #8fa2ff;
  --syn-number: #7fd1a0;
  --syn-string: #ff8f85;
  --syn-regexp: #ffab70;
  --syn-variable: #7cb4ff;
  --syn-type: #5fd4a8;
  --syn-property: #84b6ff;
  --syn-comment: #c8a27a;
  --syn-invalid: #ff6b6b;
  --syn-heading: #f0f6fc;
  --tag-0-bg: #28456c; --tag-0-fg: #b6d6f2;
  --tag-1-bg: #5c3b23; --tag-1-fg: #f2c49b;
  --tag-2-bg: #2b593f; --tag-2-fg: #b5e2c8;
  --tag-3-bg: #6e3630; --tag-3-fg: #f7b5ae;
  --tag-4-bg: #492f64; --tag-4-fg: #d6bef0;
  --tag-5-bg: #264d4b; --tag-5-fg: #adddd9;
  --tag-6-bg: #564328; --tag-6-fg: #efd8a3;
  --tag-7-bg: #69314c; --tag-7-fg: #efb8d0;
  --tag-8-bg: #373737; --tag-8-fg: #d4d4d4;
  --tag-9-bg: #52382c; --tag-9-fg: #e2c2b3;
}

:root {
  --c-bg: var(--bg-editor);
  --c-side: var(--bg-sunken);
  --c-panel: var(--bg-surface);
  --c-text: var(--text-primary);
  --c-text-2: var(--text-secondary);
  --c-text-3: var(--text-tertiary);
  --c-border: var(--border-default);
  --c-border-strong: var(--border-strong);
  --c-surface: var(--bg-inset);
  --c-surface-low: var(--bg-active);
  --c-primary: var(--accent);
  --c-danger: var(--danger);
  --bt-blue: var(--accent);
  --bt-glass-bg: var(--bg-sunken);
  --bt-glass-border: var(--border-default);
}

html[data-qj-pdf],
html[data-qj-pdf] body,
html[data-qj-pdf] *,
html[data-qj-pdf] *::before,
html[data-qj-pdf] *::after {
  box-sizing: border-box;
  -webkit-print-color-adjust: exact !important;
  print-color-adjust: exact !important;
}

html[data-qj-pdf],
html[data-qj-pdf] body {
  margin: 0;
  padding: 0;
  font-family: var(--prose-font);
  font-size: var(--prose-size);
  line-height: var(--prose-line);
  color: var(--c-text) !important;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

/* ---------- Repeating Page Margin Shell (Screen Sheet + Multi-Page Print) ---------- */
.qj-pdf-backdrop {
  display: none;
}

table.qj-pdf-print-shell {
  width: 100%;
  border-collapse: collapse;
  border-spacing: 0;
  border: 0 !important;
  table-layout: fixed;
  background: var(--bg-editor);
}
table.qj-pdf-print-shell > thead {
  display: table-header-group;
}
table.qj-pdf-print-shell > tfoot {
  display: table-footer-group;
}
table.qj-pdf-print-shell > thead > tr > td.qj-pdf-print-spacer-top {
  height: var(--pdf-margin);
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
}
table.qj-pdf-print-shell > tfoot > tr > td.qj-pdf-print-spacer-bottom {
  height: var(--pdf-margin);
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
}
table.qj-pdf-print-shell > tbody > tr > td.qj-pdf-print-cell {
  padding: 0 var(--pdf-margin) !important;
  border: 0 !important;
  background: transparent !important;
  vertical-align: top;
}

@media screen {
  html[data-qj-pdf] {
    background: ${studioBg} !important;
    overflow-x: hidden;
  }
  html[data-qj-pdf] body {
    background: ${studioBg} !important;
  }
  html[data-qj-pdf] * {
    scrollbar-width: thin;
    scrollbar-color: color-mix(in srgb, var(--border-strong) 85%, transparent) transparent;
  }
  html[data-qj-pdf] ::-webkit-scrollbar {
    width: 8px;
    height: 8px;
  }
  html[data-qj-pdf] ::-webkit-scrollbar-thumb {
    background: color-mix(in srgb, var(--border-strong) 85%, transparent);
    border-radius: 999px;
    border: 2px solid transparent;
    background-clip: content-box;
  }
  html[data-qj-pdf] ::-webkit-scrollbar-track {
    background: transparent;
  }
  html[data-qj-pdf] body {
    padding: 18px 16px 26px;
  }
  table.qj-pdf-print-shell {
    width: var(--pdf-paper-w);
    min-height: var(--pdf-paper-h);
    margin: 0 auto;
    border-radius: 5px;
    box-shadow: 0 10px 32px rgba(0, 0, 0, 0.22), 0 0 0 1px var(--border-subtle);
  }
}

@page {
  size: ${paper.cssSize};
  margin: 0 !important;
  background-color: var(--bg-editor);
}

@media print {
  html[data-qj-pdf],
  html[data-qj-pdf] body {
    width: 100% !important;
    padding: 0 !important;
    margin: 0 !important;
    background: var(--bg-editor) !important;
    color: var(--c-text) !important;
  }
  .qj-pdf-backdrop {
    display: block !important;
    position: fixed !important;
    inset: -25mm !important;
    background: var(--bg-editor) !important;
    z-index: -1 !important;
    pointer-events: none !important;
  }
  table.qj-pdf-print-shell {
    width: 100% !important;
    max-width: none !important;
    min-height: 0 !important;
    margin: 0 !important;
    box-shadow: none !important;
    background: transparent !important;
  }
  table.qj-pdf-print-shell > thead > tr,
  table.qj-pdf-print-shell > tbody > tr,
  table.qj-pdf-print-shell > tfoot > tr {
    break-inside: auto !important;
    page-break-inside: auto !important;
  }
}

.qj-pdf-article {
  width: 100%;
  min-width: 0;
}

/* ---------- Hero Header (Icon + Title + Tags + Properties) ---------- */
.qj-pdf-hero {
  margin-bottom: 1.55em;
  padding-bottom: 1.05em;
  border-bottom: 1px solid var(--border-subtle);
  break-inside: avoid;
  page-break-inside: avoid;
}
.qj-pdf-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  margin-bottom: 10px;
  border-radius: 12px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--c-text);
}
.qj-pdf-icon img {
  width: 26px;
  height: 26px;
  border-radius: 5px;
  object-fit: cover;
}
.qj-pdf-icon-mask {
  display: inline-block;
  width: 25px;
  height: 25px;
  background-color: currentColor;
  -webkit-mask: var(--icon) center / contain no-repeat;
  mask: var(--icon) center / contain no-repeat;
}
.qj-pdf-icon-glyph {
  font-size: 25px;
  line-height: 1;
}
.qj-pdf-title {
  margin: 0;
  font-size: 2.12em;
  font-weight: 740;
  line-height: 1.2;
  letter-spacing: -0.026em;
  color: var(--c-text);
  word-break: break-word;
  break-after: avoid;
  page-break-after: avoid;
}
.qj-pdf-meta {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.qj-pdf-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.qj-pdf-tag {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 9px;
  border-radius: 999px;
  background: var(--accent-softer);
  border: 1px solid color-mix(in srgb, var(--accent) 20%, transparent);
  color: var(--accent);
  font-size: 0.76em;
  font-weight: 600;
  line-height: 1;
}
.qj-pdf-props {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  font-size: 0.82em;
}
.qj-pdf-prop-row {
  display: flex;
  align-items: baseline;
  gap: 12px;
  line-height: 1.5;
}
.qj-pdf-prop-key {
  width: 112px;
  flex-shrink: 0;
  color: var(--c-text-3);
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.qj-pdf-prop-val {
  flex: 1;
  min-width: 0;
  color: var(--c-text);
  word-break: break-word;
}

/* ---------- Typora-Style Table of Contents ([TOC]) ---------- */
.qj-pdf-toc {
  margin: 0 0 1.75em;
  padding: 13px 16px;
  border: 1px solid var(--border-subtle);
  border-radius: 11px;
  background: var(--c-surface);
}
.qj-pdf-toc-head {
  margin-bottom: 8px;
  font-size: 0.78em;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--c-text-3);
  break-after: avoid;
  page-break-after: avoid;
}
.qj-pdf-toc-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.qj-pdf-toc-item {
  display: flex;
  align-items: baseline;
  gap: 7px;
  padding: 2px 0 2px calc(var(--toc-indent, 0) * 16px);
  color: var(--c-text-2) !important;
  text-decoration: none !important;
  font-size: 0.9em;
  line-height: 1.5;
}
.qj-pdf-toc-item[data-level='1'],
.qj-pdf-toc-item[data-level='2'] {
  color: var(--c-text) !important;
  font-weight: 560;
}
.qj-pdf-toc-item:hover {
  color: var(--accent) !important;
}
.qj-pdf-toc-bullet {
  width: 4px;
  height: 4px;
  flex-shrink: 0;
  border-radius: 999px;
  background: var(--c-text-3);
  transform: translateY(-2px);
}
.qj-pdf-toc-text {
  min-width: 0;
  word-break: break-word;
}

/* ---------- Prose Typography & Editorial Rhythm ---------- */
.qj-pdf-prose .ProseMirror {
  min-height: 0 !important;
  font-family: var(--prose-font);
  font-size: var(--prose-size) !important;
  line-height: var(--prose-line);
  color: var(--c-text);
  word-break: break-word;
}
.qj-pdf-prose .ProseMirror p {
  margin: 0.82em 0;
  padding: 0;
  line-height: var(--prose-line);
  orphans: 3;
  widows: 3;
}
.qj-pdf-prose .ProseMirror :is(li, td, th) p {
  margin: 0;
}
.qj-pdf-prose .ProseMirror li p + p {
  margin-top: 0.45em;
}
.qj-pdf-prose .ProseMirror :is(h1, h2, h3, h4, h5, h6) {
  padding: 0;
  margin-bottom: 0.48em;
  color: var(--c-text);
  break-after: avoid;
  page-break-after: avoid;
  break-inside: avoid;
  page-break-inside: avoid;
}
.qj-pdf-prose .ProseMirror h1 { font-size: 1.82em; font-weight: 700; letter-spacing: -0.024em; line-height: 1.26; margin-top: 1.65em; }
.qj-pdf-prose .ProseMirror h2 { font-size: 1.44em; font-weight: 660; letter-spacing: -0.019em; line-height: 1.32; margin-top: 1.45em; padding-bottom: 0.22em; border-bottom: 1px solid var(--border-subtle); }
.qj-pdf-prose .ProseMirror h3 { font-size: 1.22em; font-weight: 630; letter-spacing: -0.014em; line-height: 1.36; margin-top: 1.25em; }
.qj-pdf-prose .ProseMirror h4 { font-size: 1.06em; font-weight: 610; line-height: 1.42; margin-top: 1.08em; }
.qj-pdf-prose .ProseMirror h5 { font-size: 1em; font-weight: 600; line-height: 1.48; margin-top: 0.95em; }
.qj-pdf-prose .ProseMirror h6 { font-size: 0.94em; font-weight: 600; line-height: 1.48; margin-top: 0.95em; color: var(--c-text-2); }
.qj-pdf-prose .ProseMirror > :is(p, h1, h2, h3, h4, h5, h6):first-child {
  margin-top: 0;
}

/* Links, Inline Code, Marks, Blockquotes & Lists */
.qj-pdf-prose .ProseMirror a {
  color: var(--accent);
  text-decoration: underline;
  text-decoration-color: color-mix(in srgb, var(--accent) 45%, transparent);
  text-underline-offset: 3px;
}
.qj-pdf-prose .ProseMirror code {
  font-family: var(--font-mono);
  font-variant-ligatures: none;
  color: var(--c-inline-code);
  background: var(--c-inline-code-bg);
  padding: 0.14em 0.38em;
  border-radius: 4px;
  font-size: 0.86em;
}
.qj-pdf-prose .ProseMirror pre code {
  color: inherit;
  background: transparent;
  padding: 0;
  font-size: inherit;
}
.qj-pdf-prose .ProseMirror mark,
.qj-pdf-prose .ProseMirror .ink-html-mark {
  background: var(--highlight);
  color: inherit;
  padding: 1px 4px;
  border-radius: 3px;
}
.qj-pdf-prose .ProseMirror kbd,
.qj-pdf-prose .ProseMirror .ink-html-kbd {
  display: inline-block;
  padding: 1px 6px;
  font-family: var(--font-mono);
  font-size: 0.82em;
  line-height: 1.4;
  color: var(--c-text);
  background: var(--c-surface);
  border: 1px solid var(--c-border-strong);
  border-bottom-width: 2px;
  border-radius: 5px;
}
.qj-pdf-prose .ProseMirror blockquote:not(.ink-callout) {
  border-left: 3.5px solid var(--border-strong);
  padding: 2px 2px 2px 14px;
  margin: 0.95em 0;
  color: var(--c-text-2);
}
.qj-pdf-prose .ProseMirror hr {
  border: 0;
  height: 1px;
  margin: 1.35em 0;
  background: var(--border-default);
}
.qj-pdf-prose .ProseMirror ul,
.qj-pdf-prose .ProseMirror ol {
  margin: 0.72em 0;
  padding-left: 1.6em;
}
.qj-pdf-prose .ProseMirror li > ul,
.qj-pdf-prose .ProseMirror li > ol {
  margin: 0.25em 0;
}
.qj-pdf-prose .ProseMirror li {
  margin: 0.22em 0;
  line-height: 1.66;
  orphans: 3;
  widows: 3;
}
.qj-pdf-prose .ProseMirror li.qj-ro-task-item {
  list-style: none;
  margin-left: -1.4em;
  display: block;
}
.qj-pdf-checkbox {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-right: 0.48em;
  vertical-align: -2.5px;
  color: var(--c-border-strong);
}
.qj-pdf-checkbox.is-checked {
  color: var(--accent);
}
.qj-pdf-prose .ProseMirror li.qj-ro-task-item.is-checked > span:not(.qj-pdf-checkbox) {
  color: var(--c-text-3);
  text-decoration: line-through;
  text-decoration-color: var(--c-border-strong);
}

/* ---------- Code Blocks & Lezer Syntax Highlighting (Wrapped for Zero Clipping) ---------- */
.syn-kw   { color: var(--syn-keyword); }
.syn-atom { color: var(--syn-atom); }
.syn-num  { color: var(--syn-number); }
.syn-str  { color: var(--syn-string); }
.syn-rx   { color: var(--syn-regexp); }
.syn-var  { color: var(--syn-variable); }
.syn-type { color: var(--syn-type); }
.syn-prop { color: var(--syn-property); }
.syn-cmt  { color: var(--syn-comment); font-style: italic; }
.syn-hd   { color: var(--syn-heading); font-weight: 600; }
.syn-err  { color: var(--syn-invalid); }

.qj-pdf-prose .milkdown-code-block.qj-ro-code {
  margin: 1em 0;
  padding: 11px 14px 13px;
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  background: var(--c-code-bg) !important;
}
.qj-pdf-prose .qj-ro-code-bar {
  display: flex;
  align-items: center;
  min-height: 0;
  margin-bottom: 6px;
  break-after: avoid;
  page-break-after: avoid;
}
.qj-pdf-prose .qj-ro-code-lang {
  display: inline-flex;
  align-items: center;
  padding: 0;
  font-family: var(--font-mono);
  font-size: 0.72em;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--c-text-3);
  text-transform: lowercase;
}
.qj-pdf-prose .qj-ro-code pre,
.qj-pdf-prose .qj-ro-code pre code {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 0.85em;
  line-height: 1.58;
  white-space: pre-wrap !important;
  overflow-wrap: anywhere !important;
  word-break: break-word !important;
  overflow: visible !important;
}

/* ---------- Callouts & Details (Always Expanded, Full Theme Tints) ---------- */
.qj-pdf-prose .ProseMirror blockquote.ink-callout {
  --callout: var(--c-info);
  --callout-bg: var(--c-info-bg);
  padding: 12px 15px;
  margin: 1em 0;
  border: 1px solid color-mix(in srgb, var(--callout) 24%, transparent);
  border-left: 3.5px solid var(--callout);
  border-radius: 10px;
  background: var(--callout-bg) !important;
  break-inside: avoid;
  page-break-inside: avoid;
}
.qj-pdf-prose .ProseMirror blockquote.ink-callout-warn {
  --callout: var(--c-warn);
  --callout-bg: var(--c-warn-soft);
}
.qj-pdf-prose .ProseMirror blockquote.ink-callout-success {
  --callout: var(--c-success);
  --callout-bg: var(--c-success-bg);
}
.qj-pdf-prose .ProseMirror blockquote.ink-callout-error {
  --callout: var(--c-error);
  --callout-bg: var(--c-error-bg);
}
.qj-pdf-prose .ProseMirror blockquote.ink-callout-fold {
  --callout: var(--c-text-2);
  --callout-bg: var(--c-surface);
  border-color: var(--border-default);
  border-left-color: var(--c-text-3);
}
.qj-pdf-prose .ink-callout-title {
  margin: 2px 0 6px !important;
  font-weight: 600;
  color: var(--c-text);
  break-after: avoid;
  page-break-after: avoid;
}
.qj-pdf-prose .ink-callout-title:last-child {
  margin-bottom: 2px !important;
}
.qj-pdf-prose .ink-callout-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-right: 7px;
  color: var(--callout);
  vertical-align: -2.5px;
}
.qj-pdf-prose .qj-ro-details,
.qj-pdf-prose .ProseMirror details {
  margin: 1em 0;
  padding: 11px 15px;
  border: 1px solid var(--border-default);
  border-radius: 10px;
  background: var(--c-surface) !important;
}
.qj-pdf-prose .qj-ro-details > summary,
.qj-pdf-prose .ProseMirror details > summary {
  font-weight: 600;
  color: var(--c-text);
  break-after: avoid;
  page-break-after: avoid;
}
.qj-pdf-prose .qj-ro-details-body {
  margin-top: 8px;
}

/* ---------- GFM Tables & Embedded Bitable Views (Repeating Headers, Zero Scroll Clip) ---------- */
.qj-pdf-prose .milkdown-table-block,
.qj-pdf-prose .qj-ro-table-wrap {
  margin: 1em 0;
  overflow: visible !important;
}
.qj-pdf-prose .ProseMirror table {
  width: 100% !important;
  border-collapse: collapse;
  font-size: 0.92em;
  table-layout: auto;
}
.qj-pdf-prose .ProseMirror table thead {
  display: table-header-group;
}
.qj-pdf-prose .ProseMirror table tr {
  break-inside: avoid;
  page-break-inside: avoid;
}
.qj-pdf-prose .ProseMirror :is(th, td) {
  border: 1px solid var(--c-border) !important;
  padding: 7px 11px;
  line-height: 1.52;
  text-align: left;
  vertical-align: top;
  word-break: break-word;
}
.qj-pdf-prose .ProseMirror th {
  background: var(--c-surface) !important;
  font-weight: 600;
  color: var(--c-text);
}

/* Embedded Bitable overrides so full views print without 420px scroll truncation */
.qj-pdf-prose .bt-embed {
  margin: 1em 0;
  border: 1px solid var(--c-border);
  border-radius: 10px;
  background: var(--c-panel) !important;
  overflow: visible !important;
  box-shadow: none !important;
}
.qj-pdf-prose .bt-embed-head {
  padding: 8px 12px;
  background: var(--c-side) !important;
  border-bottom: 1px solid var(--c-border);
  break-after: avoid;
  page-break-after: avoid;
}
.qj-pdf-prose .bt-embed-open {
  display: none !important;
}
.qj-pdf-prose .bt-embed-scroll {
  max-height: none !important;
  overflow: visible !important;
}
.qj-pdf-prose .bt-embed table {
  width: 100% !important;
  min-width: 0 !important;
  border-collapse: collapse !important;
}
.qj-pdf-prose .bt-embed th,
.qj-pdf-prose .bt-embed td {
  position: static !important;
  max-width: none !important;
  min-width: 0 !important;
  white-space: normal !important;
  word-break: break-word !important;
}
.qj-pdf-prose .bt-embed-kanban {
  flex-wrap: wrap !important;
  overflow: visible !important;
}
.qj-pdf-prose .bt-embed-col {
  flex: 1 1 180px !important;
  break-inside: avoid;
  page-break-inside: avoid;
}
.qj-pdf-prose .bt-embed-chart-card {
  break-inside: avoid;
  page-break-inside: avoid;
}

/* ---------- Images, Vector Diagrams (Mermaid / Excalidraw / draw.io) & Math ---------- */
.qj-pdf-prose .qj-image-block,
.qj-pdf-prose .ink-diagram,
.qj-pdf-prose .ink-drawing,
.qj-pdf-prose div[data-qj-sp] > .katex-display {
  margin: 1em 0;
  break-inside: avoid;
  page-break-inside: avoid;
}
.qj-pdf-prose .qj-image-block {
  display: flex;
  flex-direction: column;
  align-items: center;
}
.qj-pdf-prose .qj-image-stage {
  display: flex;
  justify-content: center;
  max-width: 100%;
}
.qj-pdf-prose img,
.qj-pdf-prose .ink-diagram svg,
.qj-pdf-prose .ink-drawing img {
  max-width: 100% !important;
  max-height: ${maxMediaHeightMm}mm !important;
  width: auto;
  height: auto !important;
  object-fit: contain;
  cursor: default !important;
}
.qj-pdf-prose .qj-image-caption {
  margin-top: 6px;
  text-align: center;
  font-size: 0.82em;
  color: var(--c-text-3);
}
.qj-pdf-prose .ink-diagram {
  display: flex;
  justify-content: center;
  overflow: visible !important;
  padding: 6px 0;
}
.qj-pdf-prose .ink-drawing {
  display: flex;
  justify-content: center;
  padding: 4px 0;
}
:root[data-theme='dark'] .qj-pdf-prose .ink-drawing img {
  background: var(--c-paper) !important;
  border-radius: 8px;
  padding: 8px;
}
.qj-pdf-prose div[data-qj-sp] > .katex-display {
  overflow-x: visible !important;
  padding: 6px 0;
}

/* ---------- Printable Attachment Reference Cards & Footnotes ---------- */
.qj-pdf-prose .qj-att-card {
  margin: 0.9em 0;
  border: 1px solid var(--border-default);
  border-radius: 9px;
  background: var(--c-surface) !important;
  break-inside: avoid;
  page-break-inside: avoid;
}
.qj-pdf-prose .qj-att-bar {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 12px;
}
.qj-pdf-prose .qj-att-link {
  color: var(--c-text) !important;
  text-decoration: underline;
  text-decoration-color: var(--border-strong);
}
.qj-pdf-prose .qj-footnote-def {
  margin: 0.45em 0;
  font-size: 0.86em;
  color: var(--c-text-2);
}
.qj-pdf-prose .qj-footnote-id {
  margin-right: 6px;
  font-weight: 600;
  color: var(--c-text-3);
}
`
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        resolve(fallback)
      }
    }, ms)
    promise.then(
      (val) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(val)
        }
      },
      () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(fallback)
        }
      },
    )
  })
}

async function cloneParentStylesheets(sourceDoc: Document, targetDoc: Document): Promise<void> {
  const loadPromises: Promise<unknown>[] = []
  const nodes = sourceDoc.head.querySelectorAll<HTMLElement>('link[rel="stylesheet"], style')

  nodes.forEach((node) => {
    if (node.tagName === 'LINK') {
      const href = (node as HTMLLinkElement).href
      if (!href) return
      const link = targetDoc.createElement('link')
      link.rel = 'stylesheet'
      link.href = href
      const p = new Promise<void>((resolve) => {
        link.onload = () => resolve()
        link.onerror = () => resolve()
      })
      loadPromises.push(withTimeout(p, 3500, undefined))
      targetDoc.head.appendChild(link)
    } else if (node.tagName === 'STYLE') {
      const style = targetDoc.createElement('style')
      style.textContent = node.textContent
      targetDoc.head.appendChild(style)
    }
  })

  if (loadPromises.length > 0) {
    await Promise.all(loadPromises)
  }
}

async function waitForImages(doc: Document, isCancelled: () => boolean): Promise<void> {
  const imgs = Array.from(doc.querySelectorAll<HTMLImageElement>('img'))
  if (imgs.length === 0) return

  await Promise.all(
    imgs.map(async (img) => {
      if (isCancelled()) return
      if (!img.complete) {
        await withTimeout(
          new Promise<void>((resolve) => {
            img.addEventListener('load', () => resolve(), { once: true })
            img.addEventListener('error', () => resolve(), { once: true })
          }),
          5000,
          undefined,
        )
      }
      if (!isCancelled() && typeof img.decode === 'function') {
        await withTimeout(img.decode().catch(() => undefined), 2000, undefined)
      }
    }),
  )
}

function bindPreviewLinkHandlers(targetDoc: Document): void {
  targetDoc.addEventListener('click', (e) => {
    const anchor = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null
    if (!anchor) return
    const rawHref = anchor.getAttribute('href') || ''
    if (rawHref.startsWith('#')) {
      e.preventDefault()
      const slug = decodeURIComponent(rawHref.slice(1))
      const target = slug ? targetDoc.getElementById(slug) : null
      const win = targetDoc.defaultView
      if (target && win) {
        const top = Math.max(0, target.getBoundingClientRect().top + win.scrollY - 24)
        win.scrollTo({ top, behavior: 'smooth' })
      }
      return
    }
    if (/^https?:\/\//i.test(rawHref)) {
      e.preventDefault()
      window.open(rawHref, '_blank', 'noopener,noreferrer')
    }
  })
}

export interface HydratedPdfResult {
  cleanTitle: string
  headingCount: number
  resolvedTheme: 'light' | 'dark'
}

/**
 * Compiles and hydrates a standalone, Typora-themed PDF document inside `targetDoc`
 * (typically an isolated `<iframe title="PDF 预览">`'s `contentDocument`), awaiting all
 * async syntax highlighting, KaTeX math, theme-matched Mermaid SVGs, embedded Bitable views,
 * WebFonts, and eager images before resolving.
 */
export async function renderPdfToDocument(
  targetDoc: Document,
  source: PdfDocumentSource,
  options: PdfExportOptions,
  opts: {
    parentDoc?: Document
    origin?: string
    currentDark?: boolean
    isCancelled?: () => boolean
  } = {},
): Promise<HydratedPdfResult> {
  const isCancelled = opts.isCancelled ?? (() => false)
  const parentDoc = opts.parentDoc ?? (typeof document !== 'undefined' ? document : undefined)
  const origin = opts.origin ?? (typeof window !== 'undefined' ? window.location.origin : undefined)

  const skeleton = compilePdfDocumentSkeleton(source, options, {
    currentDark: opts.currentDark,
    origin,
  })
  const { cleanTitle, resolvedTheme, compiled, headingCount, bodyHtml } = skeleton

  // Ensure KaTeX stylesheet is injected into parentDoc.head BEFORE cloning stylesheets into targetDoc
  if (compiled.hasMath) {
    await loadKatex().catch(() => undefined)
    if (isCancelled()) return { cleanTitle, headingCount, resolvedTheme }
  }

  // Configure root theme attributes on isolated iframe document
  const root = targetDoc.documentElement
  root.lang = 'zh-CN'
  root.setAttribute('data-qj-pdf', '1')
  root.setAttribute('data-theme', resolvedTheme)
  root.classList.toggle('dark', resolvedTheme === 'dark')

  // Rebuild `<head>` cleanly: title + cloned app/KaTeX stylesheets + high-priority PDF override CSS
  // Note: same-origin `about:blank` already inherits parent `baseURI`, so no `<base>` tag is needed
  // (avoiding CSP `base-uri 'self'` warnings in strict Chromium policies).
  targetDoc.head.innerHTML = ''
  const titleEl = targetDoc.createElement('title')
  titleEl.textContent = sanitizePdfFilename(cleanTitle)
  targetDoc.head.appendChild(titleEl)

  const copyStylesTask = parentDoc ? cloneParentStylesheets(parentDoc, targetDoc) : Promise.resolve()

  const pdfStyle = targetDoc.createElement('style')
  pdfStyle.setAttribute('data-qj-pdf-style', '1')
  pdfStyle.textContent = buildPdfExportCss(options, resolvedTheme)

  // Mount compiled body immediately so preview displays prose in < 5ms while async diagrams settle
  targetDoc.body.innerHTML = bodyHtml
  if (!(targetDoc as any).__qjPdfLinksBound) {
    ;(targetDoc as any).__qjPdfLinksBound = true
    bindPreviewLinkHandlers(targetDoc)
  }

  await copyStylesTask
  // Append pdfStyle LAST in `<head>` so its `@page` & `@media print` rules always win cascade
  targetDoc.head.appendChild(pdfStyle)
  if (isCancelled()) return { cleanTitle, headingCount, resolvedTheme }

  // Hydrate code syntax highlighting, KaTeX formulas, theme-matched Mermaid SVGs, and embedded tables
  const tasks: Promise<void>[] = []

  targetDoc.querySelectorAll<HTMLElement>('[data-qj-code-id]').forEach((codeBox) => {
    const id = codeBox.getAttribute('data-qj-code-id')!
    const item = compiled.specials.get(id)
    if (!item || !item.lang) return
    const codeEl = codeBox.querySelector('pre > code')
    if (!codeEl) return
    const syncHi = getCachedHighlightHtml(item.code, item.lang)
    if (syncHi !== null) {
      codeEl.innerHTML = syncHi
    } else {
      tasks.push(
        highlightCodeToHtml(item.code, item.lang)
          .then((hi) => {
            if (!isCancelled()) codeEl.innerHTML = hi
          })
          .catch(() => undefined),
      )
    }
  })

  const tablePlaceholders: { node: HTMLElement; code: string }[] = []

  targetDoc.querySelectorAll<HTMLElement>('[data-qj-sp]').forEach((ph) => {
    const id = ph.getAttribute('data-qj-sp')!
    const item = compiled.specials.get(id)
    if (!item) return

    if (item.kind === 'math-block' || item.kind === 'math-inline') {
      const display = item.kind === 'math-block'
      const syncMath = getCachedKatexHtml(item.code, display)
      if (syncMath !== null) {
        ph.innerHTML = syncMath
      } else {
        tasks.push(
          renderKatexToString(item.code, display)
            .then((html) => {
              if (!isCancelled()) ph.innerHTML = html
            })
            .catch(() => {
              if (!isCancelled()) ph.textContent = item.code
            }),
        )
      }
    } else if (item.kind === 'diagram') {
      const syncSvg = getCachedSanitizedDiagramForTheme('mermaid', item.code, resolvedTheme)
      if (syncSvg !== null) {
        ph.innerHTML = syncSvg
      } else {
        ph.innerHTML = '<div class="ink-preview-hint">图表排版中…</div>'
        tasks.push(
          renderSanitizedTextDiagramForTheme('mermaid', item.code, resolvedTheme, sanitizeDiagramSvg)
            .then((svgHtml) => {
              if (!isCancelled()) ph.innerHTML = svgHtml
            })
            .catch((e: any) => {
              if (!isCancelled()) {
                ph.innerHTML = `<div class="ink-preview-error"><strong>图表渲染失败</strong><pre>${escHtml(String(e?.message ?? e))}</pre></div>`
              }
            }),
        )
      }
    } else if (item.kind === 'table') {
      ph.innerHTML = '<div class="ink-preview-hint">表格加载中…</div>'
      tablePlaceholders.push({ node: ph, code: item.code })
    }
  })

  if (tablePlaceholders.length > 0) {
    tasks.push(
      import('../table/embed')
        .then(async ({ renderTableEmbed, setEmbedSource }) => {
          if (isCancelled()) return
          if (source.shareToken) {
            const tok = source.shareToken
            setEmbedSource(
              (id, viewId) => shareApi.table(tok, id, viewId),
              () => null,
            )
          }
          await Promise.all(
            tablePlaceholders.map(
              (t) =>
                new Promise<void>((resolve) => {
                  let done = false
                  const apply = (html: string) => {
                    if (done) return
                    done = true
                    if (!isCancelled()) {
                      t.node.innerHTML = postProcessCompiledPdfHtml(html, {
                        origin,
                        shareToken: source.shareToken,
                      })
                      t.node.querySelectorAll('.bt-embed-open').forEach((b) => b.remove())
                    }
                    resolve()
                  }
                  const sync = renderTableEmbed(t.code, apply)
                  if (sync !== undefined) apply(sync)
                  setTimeout(() => {
                    if (!done) {
                      done = true
                      resolve()
                    }
                  }, 5000)
                }),
            ),
          )
        })
        .catch(() => undefined),
    )
  }

  if (tasks.length > 0) {
    await Promise.all(tasks)
  }
  if (isCancelled()) return { cleanTitle, headingCount, resolvedTheme }

  // Wait for WebFonts (KaTeX math fonts, system fonts) and eager image decodes
  if (targetDoc.fonts?.ready) {
    await withTimeout(targetDoc.fonts.ready, 2500, undefined)
  }
  if (!isCancelled()) {
    await waitForImages(targetDoc, isCancelled)
  }

  return { cleanTitle, headingCount, resolvedTheme }
}
