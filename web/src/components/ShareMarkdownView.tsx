// Lightweight read-only Markdown renderer for public share pages (/s/:token).
// Avoids loading the ~1.6 MB interactive Milkdown + Crepe + ProseMirror + CodeMirror + Vue
// editor bundle for anonymous visitors. Heavy renderers (KaTeX, Mermaid, Graphviz, Bitable
// embed) are loaded dynamically ONLY when the shared document actually uses them.

import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { useEffect, useMemo, useRef } from 'react'
import { shareApi } from '../api'
import { copyText } from './dialog'
import { emitAppEvent } from '../events'
import { isDark, onThemeModeChange } from '../theme'

const LARGE_DOC = 50_000

type CalloutStyle = 'info' | 'warn' | 'success' | 'error' | 'fold'

const STYLE_OF: Record<string, CalloutStyle> = {}
const alias = (style: CalloutStyle, ...names: string[]) => names.forEach((n) => (STYLE_OF[n] = style))
alias('info', 'INFO', 'NOTE', 'ABSTRACT', 'SUMMARY', 'TLDR', 'TODO', 'QUESTION', 'HELP', 'FAQ', 'IMPORTANT', 'EXAMPLE', 'QUOTE', 'CITE')
alias('warn', 'WARN', 'WARNING', 'ATTENTION')
alias('success', 'SUCCESS', 'TIP', 'HINT', 'CHECK', 'DONE')
alias('error', 'ERROR', 'DANGER', 'CAUTION', 'FAILURE', 'FAIL', 'MISSING', 'BUG')
alias('fold', 'FOLD', 'DETAILS', 'COLLAPSE')

const CALLOUT_LABEL: Record<CalloutStyle, string> = {
  info: '信息',
  warn: '警告',
  success: '成功',
  error: '错误',
  fold: '折叠块',
}

const CALLOUT_ICON: Record<CalloutStyle, string> = {
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  success: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  fold: '',
}

const DRAWINGS: Record<string, { label: string; empty: string; svgName: string }> = {
  excalidraw: { label: '画板', empty: '空白画板', svgName: 'drawing.svg' },
  drawio: { label: '流程图', empty: '空白流程图', svgName: 'diagram.svg' },
  mindmap: { label: '思维导图', empty: '空白思维导图', svgName: 'mindmap.svg' },
}

const CALLOUT_MARKER = /^\s*\[!([A-Za-z]+)\]([+-]?)[ \t]*/
const UNSAFE_CSS_VALUE = /url\s*\(|expression\s*\(|javascript:|vbscript:|@import|behavior\s*:/i

const escHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

let sharePurifier: ReturnType<typeof DOMPurify> | null = null
function getSharePurifier() {
  if (sharePurifier) return sharePurifier
  const p = DOMPurify(window)
  p.addHook('uponSanitizeElement', (node, data) => {
    if (data.tagName === 'foreignobject' && node.parentElement?.namespaceURI !== 'http://www.w3.org/2000/svg') {
      node.parentNode?.removeChild(node)
    }
  })
  p.addHook('afterSanitizeAttributes', (node) => {
    if (!(node instanceof Element)) return
    if (node.hasAttribute('style')) {
      const raw = node.getAttribute('style') ?? ''
      if (UNSAFE_CSS_VALUE.test(raw)) node.removeAttribute('style')
    }
    if (node.tagName === 'IMG') {
      if (!node.hasAttribute('loading')) node.setAttribute('loading', 'lazy')
      if (!node.hasAttribute('decoding')) node.setAttribute('decoding', 'async')
    }
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? ''
      if (/^https?:/i.test(href)) {
        node.setAttribute('target', '_blank')
        node.setAttribute('rel', 'noopener noreferrer')
      }
    }
  })
  sharePurifier = p
  return p
}

interface SpecialItem {
  kind: 'math-block' | 'math-inline' | 'diagram' | 'table' | 'drawing' | 'code'
  lang?: string
  code: string
}

/**
 * Pre-processes Markdown while respecting fenced code blocks and inline code:
 * - Extracts fenced blocks (diagrams, drawings, table embeds, latex/math, regular code)
 *   into placeholders so `marked` never mangles them and code blocks get copy buttons.
 * - Extracts `$$...$$` and `$...$` math expressions into placeholders so `_` and `*` survive.
 * - Fixes CJK-friendly bold/italic next to full-width punctuation (`**举例：**获取`).
 */
function compileShareMarkdown(markdown: string): { html: string; specials: Map<string, SpecialItem>; hasMath: boolean } {
  const specials = new Map<string, SpecialItem>()
  let hasMath = false
  let seq = 0
  const put = (item: SpecialItem, inline = false) => {
    const id = `qj-sp-${++seq}`
    specials.set(id, item)
    return inline ? `<span data-qj-sp="${id}"></span>` : `\n\n<div data-qj-sp="${id}"></div>\n\n`
  }

  // 1. Extract fenced code blocks line-by-line (handles blockquote prefixes too)
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const processedLines: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const fm = /^(\s*(?:>[ \t]?)*) {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*).*$/.exec(line)
    if (fm) {
      const quotePrefix = fm[1]
      const fence = fm[2]
      const rawLang = fm[3] || ''
      const lang = rawLang.toLowerCase()
      const body: string[] = []
      i++
      const stripRe = quotePrefix ? new RegExp('^' + quotePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : null
      while (i < lines.length) {
        const cur = stripRe ? lines[i].replace(stripRe, '') : lines[i]
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(cur)
        if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
          i++
          break
        }
        body.push(cur)
        i++
      }
      const code = body.join('\n')
      let ph: string
      if (lang === 'latex' || lang === 'math' || lang === 'katex') {
        hasMath = true
        ph = put({ kind: 'math-block', code })
      } else if (lang === 'mermaid' || lang === 'dot' || lang === 'graphviz' || lang === 'plantuml' || lang === 'puml') {
        const normLang = lang === 'graphviz' ? 'dot' : lang === 'puml' ? 'plantuml' : lang
        ph = put({ kind: 'diagram', lang: normLang, code })
      } else if (lang === 'table') {
        ph = put({ kind: 'table', code })
      } else if (lang in DRAWINGS) {
        ph = put({ kind: 'drawing', lang, code })
      } else {
        ph = put({ kind: 'code', lang: rawLang, code })
      }
      processedLines.push(
        ...ph
          .trim()
          .split('\n')
          .map((l) => (quotePrefix ? quotePrefix + l : l)),
      )
      continue
    }
    processedLines.push(line)
    i++
  }

  let text = processedLines.join('\n')

  // 2. Protect inline code spans temporarily while extracting $$ / $ math and CJK emphasis
  const codeSpans: string[] = []
  text = text.replace(/(`+)([^\n]*?)\1/g, (m) => {
    codeSpans.push(m)
    return `\x00CS${codeSpans.length - 1}\x00`
  })

  // Block math $$...$$
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) => {
    hasMath = true
    return put({ kind: 'math-block', code: expr.trim() })
  })

  // Inline math $...$ (must not start/end with space or span blank lines, avoiding currency like $10 and $20)
  text = text.replace(/(^|[^\\$\d])\$([^\s$](?:[^\n$]*?[^\s$\\])?)\$(?!\d)/gm, (_m, pre: string, expr: string) => {
    hasMath = true
    return pre + put({ kind: 'math-inline', code: expr }, true)
  })

  // CJK-friendly bold (**举例：**获取 -> <strong>举例：</strong>获取) when CommonMark right-flanking fails
  text = text.replace(/\*\*([^\n*]+?[，。！？；：、）》」』】\]）"'’”])\*\*(?=[\p{sc=Han}\p{L}\p{N}])/gu, '<strong>$1</strong>')

  // Restore inline code spans
  text = text.replace(/\x00CS(\d+)\x00/g, (_m, idx) => codeSpans[Number(idx)])

  const rawHtml = marked.parse(text, { gfm: true, breaks: false }) as string
  const cleanHtml = getSharePurifier().sanitize(rawHtml, {
    USE_PROFILES: { html: true, svg: true },
    ADD_TAGS: ['details', 'summary', 'video', 'audio', 'source', 'track', 'picture', 'kbd', 'mark', 'ruby', 'rt', 'rp', 'sub', 'sup', 'ins', 'u', 'small', 'abbr', 'progress', 'meter'],
    ADD_ATTR: [
      'open',
      'data-qj-sp',
      'controls',
      'poster',
      'preload',
      'loop',
      'muted',
      'playsinline',
      'align',
      'colspan',
      'rowspan',
      'width',
      'height',
      'target',
      'rel',
      'start',
      'reversed',
      'datetime',
      'value',
      'min',
      'max',
      'low',
      'high',
      'optimum',
      'title',
      'alt',
      'src',
      'href',
      'style',
      'loading',
      'decoding',
    ],
    FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'applet', 'form', 'textarea', 'select', 'button', 'meta', 'link', 'base'],
    FORBID_ATTR: ['srcdoc', 'autoplay', 'formaction'],
  })

  return { html: cleanHtml, specials, hasMath }
}

function renderDrawingPlaceholder(lang: string, content: string): string {
  const meta = DRAWINGS[lang]
  let svgId = ''
  try {
    const parsed = JSON.parse(content)
    if (parsed && typeof parsed.svg === 'string' && /^[0-9a-z]{20}$/.test(parsed.svg)) svgId = parsed.svg
  } catch {
    /* ignore */
  }
  if (svgId) {
    return `<div class="ink-drawing ink-drawing-${escHtml(lang)}"><img src="/files/${svgId}/${meta.svgName}" alt="${escHtml(meta.label)}" loading="lazy" decoding="async" /></div>`
  }
  return `<div class="ink-drawing ink-drawing-${escHtml(lang)}"><div class="ink-drawing-empty">${escHtml(meta.empty)}</div></div>`
}

function renderCodeBlockHTML(lang: string | undefined, code: string): string {
  return `<div class="milkdown-code-block qj-ro-code"><div class="qj-ro-code-bar"><span class="qj-ro-code-lang">${escHtml(lang || '')}</span><button type="button" class="qj-ro-code-copy" data-qj-copy>复制</button></div><pre><code>${escHtml(code)}</code></pre></div>`
}

/** Upgrade `> [!TYPE]` blockquotes in-place into interactive `.ink-callout` blocks matching `callouts.css`. */
function upgradeCallouts(root: HTMLElement) {
  root.querySelectorAll('blockquote').forEach((bq) => {
    const first = bq.firstElementChild
    if (!first || first.tagName !== 'P') return
    const walker = document.createTreeWalker(first, NodeFilter.SHOW_TEXT)
    const lead = walker.nextNode() as Text | null
    if (!lead || !lead.nodeValue) return
    const m = CALLOUT_MARKER.exec(lead.nodeValue)
    if (!m) return
    const style = STYLE_OF[m[1].toUpperCase()] ?? 'info'
    const foldable = style === 'fold' || m[2] !== ''
    const collapsedByDefault = foldable && m[2] !== '+'
    lead.nodeValue = lead.nodeValue.slice(m[0].length)

    // Split inline body after <br> into its own paragraph so collapsing hides body cleanly
    const br = first.querySelector('br')
    if (br) {
      const restP = document.createElement('p')
      let cur: ChildNode | null = br.nextSibling
      while (cur) {
        const next = cur.nextSibling
        restP.appendChild(cur)
        cur = next
      }
      br.remove()
      if (restP.childNodes.length) first.after(restP)
    }

    const hasTitle = (first.textContent ?? '').trim().length > 0
    bq.classList.add('ink-callout', `ink-callout-${style}`)
    if (foldable) bq.classList.add('ink-foldable')
    if (collapsedByDefault) bq.classList.add('ink-collapsed')

    first.classList.add('ink-callout-title')
    if (!hasTitle) first.classList.add('no-title')

    const head = document.createElement('span')
    head.className = 'ink-callout-head'
    if (foldable) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ink-callout-toggle'
      btn.setAttribute('aria-expanded', String(!collapsedByDefault))
      btn.title = collapsedByDefault ? '展开' : '收起'
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>'
      head.appendChild(btn)
    }
    if (CALLOUT_ICON[style]) {
      const icon = document.createElement('span')
      icon.className = 'ink-callout-icon'
      icon.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${CALLOUT_ICON[style]}</svg>`
      head.appendChild(icon)
    }
    if (!hasTitle) {
      const label = document.createElement('span')
      label.className = 'ink-callout-label'
      label.textContent = CALLOUT_LABEL[style]
      head.appendChild(label)
    }
    first.prepend(head)

    if (foldable) {
      first.addEventListener('click', (e) => {
        if ((e.target as Element).closest?.('a[href]')) return
        e.preventDefault()
        const collapsed = bq.classList.toggle('ink-collapsed')
        const btn = first.querySelector<HTMLButtonElement>('.ink-callout-toggle')
        if (btn) {
          btn.setAttribute('aria-expanded', String(!collapsed))
          btn.title = collapsed ? '展开' : '收起'
        }
      })
    }
  })
}

/** Wrap top-level GFM tables in `.milkdown-table-block` so horizontal scroll and border rules apply. */
function upgradeTablesAndLists(root: HTMLElement) {
  root.querySelectorAll('table').forEach((tbl) => {
    if (tbl.closest('.milkdown-table-block, .bt-embed')) return
    const wrap = document.createElement('div')
    wrap.className = 'milkdown-table-block qj-ro-table-wrap'
    tbl.parentNode?.insertBefore(wrap, tbl)
    wrap.appendChild(tbl)
  })
  root.querySelectorAll<HTMLInputElement>('li > input[type="checkbox"]').forEach((cb) => {
    cb.disabled = true
    cb.parentElement?.classList.add('qj-ro-task-item')
    if (cb.checked) cb.parentElement?.classList.add('is-checked')
  })
}

let katexP: Promise<typeof import('katex').default> | null = null
function loadKatex() {
  katexP ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([m]) => m.default)
  return katexP
}

export default function ShareMarkdownView({ markdown, shareToken }: { markdown: string; shareToken?: string }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const compiled = useMemo(() => compileShareMarkdown(markdown), [markdown])

  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    let cancelled = false
    let embedConfigured = false

    const mountContent = () => {
      el.innerHTML = compiled.html
      upgradeCallouts(el)
      upgradeTablesAndLists(el)

      const diagramNodes: { node: HTMLElement; lang: 'mermaid' | 'dot' | 'plantuml'; code: string }[] = []
      const tableNodes: { node: HTMLElement; code: string }[] = []
      const mathNodes: { node: HTMLElement; code: string; display: boolean }[] = []

      el.querySelectorAll<HTMLElement>('[data-qj-sp]').forEach((ph) => {
        const id = ph.getAttribute('data-qj-sp')!
        const item = compiled.specials.get(id)
        if (!item) return
        switch (item.kind) {
          case 'code':
            ph.outerHTML = renderCodeBlockHTML(item.lang, item.code)
            break
          case 'drawing':
            ph.outerHTML = renderDrawingPlaceholder(item.lang!, item.code)
            break
          case 'diagram':
            ph.innerHTML = '<div class="ink-preview-hint">渲染中…</div>'
            diagramNodes.push({ node: ph, lang: item.lang as 'mermaid' | 'dot' | 'plantuml', code: item.code })
            break
          case 'table':
            ph.innerHTML = '<div class="ink-preview-hint">表格加载中…</div>'
            tableNodes.push({ node: ph, code: item.code })
            break
          case 'math-block':
          case 'math-inline':
            ph.textContent = item.code
            mathNodes.push({ node: ph, code: item.code, display: item.kind === 'math-block' })
            break
        }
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

      if (diagramNodes.length > 0) {
        import('../editor/previews')
          .then(async ({ renderTextDiagram }) => {
            for (const d of diagramNodes) {
              if (cancelled) return
              try {
                const svgHtml = await renderTextDiagram(d.lang, d.code)
                if (cancelled) return
                d.node.innerHTML = getSharePurifier().sanitize(svgHtml, {
                  ADD_TAGS: ['foreignObject'],
                  ADD_ATTR: ['xmlns'],
                  HTML_INTEGRATION_POINTS: { foreignobject: true },
                })
              } catch (e: any) {
                if (cancelled) return
                d.node.innerHTML = `<div class="ink-preview-error"><strong>图表渲染失败</strong><pre>${escHtml(String(e?.message ?? e))}</pre></div>`
              }
            }
          })
          .catch(() => {})
      }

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
    }

    mountContent()

    // Re-render Mermaid diagrams if the visitor toggles light/dark theme
    let prevDark = isDark()
    const offTheme = onThemeModeChange(() => {
      const nowDark = isDark()
      if (nowDark !== prevDark) {
        prevDark = nowDark
        if ([...compiled.specials.values()].some((s) => s.kind === 'diagram' && s.lang === 'mermaid')) {
          mountContent()
        }
      }
    })

    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null
      const copyBtn = target?.closest?.('button[data-qj-copy]') as HTMLButtonElement | null
      if (copyBtn) {
        e.preventDefault()
        const code = copyBtn.closest('.qj-ro-code')?.querySelector('pre code')?.textContent ?? ''
        void copyText(code, '已复制')
        return
      }
      const nav = target?.closest?.('a[data-qj-nav]')
      if (nav) {
        e.preventDefault()
        const href = nav.getAttribute('href')
        if (href) emitAppEvent('qj-nav', href)
      }
    }
    el.addEventListener('click', onClick)

    return () => {
      cancelled = true
      offTheme()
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
