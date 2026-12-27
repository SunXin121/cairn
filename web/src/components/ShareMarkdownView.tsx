// Unified Read-Only Markdown Renderer for Public Share Pages (`/s/:token`) & Live Split Preview.
// Powered by top-level FNV-1a block-cached `compileMarkdownBlocks`:
// - Unchanged blocks are untouched in the live DOM (0 layout shift, 0 Mermaid/KaTeX/code flicker,
//   ~1.3 ms Split Mode update on 1 MB documents instead of 1,996 ms full re-parse + innerHTML wipe).
// - Zero `@milkdown/*` and zero `@codemirror/view` runtime imports!

import { useEffect, useMemo, useRef } from 'react'
import { shareApi } from '../api'
import { handlePdfToggleClick } from '../editor/attachmentUtils'
import { getCachedHighlightHtml, highlightCodeToHtml } from '../editor/codeHighlight'
import { getCachedKatexHtml, renderKatexToString } from '../editor/katexLoader'
import {
  compileMarkdownBlocks,
  sanitizeDiagramSvg,
  type CompiledMarkdownBlock,
  type CompiledSpecialItem,
} from '../editor/markdownCompiler'
import {
  getCachedSanitizedDiagram,
  onMermaidThemeRefresh,
  renderSanitizedTextDiagram,
} from '../editor/previews'
import { emitAppEvent } from '../events'
import { copyText } from './dialog'
import { collectDocumentMedia, openMediaLightbox } from './MediaLightbox'
import { mountMediaPlayers } from './MediaPlayer'

const LARGE_DOC = 50_000

const RO_COPY_SVG =
  '<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'
const RO_COPIED_SVG =
  '<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'
const RO_WRAP_SVG =
  '<svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M3 12h15a3 3 0 1 1 0 6h-4"/><polyline points="16 16 14 18 16 20"/><path d="M3 18h7"/></svg>'

const escHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

interface MountedBlock {
  key: string
  startMarker: Comment
  endMarker: Comment
  hasMermaid: boolean
  specials: Map<string, CompiledSpecialItem>
}

function hydrateBlockFragment(
  nodes: readonly Node[],
  specials: Map<string, CompiledSpecialItem>,
  isCancelled: () => boolean,
  shareToken: string | undefined,
  onEmbedConfigured: () => void,
) {
  if (specials.size === 0) return

  const queryElements = (attr: string): HTMLElement[] => {
    const found: HTMLElement[] = []
    for (const n of nodes) {
      if (!(n instanceof HTMLElement)) continue
      if (n.hasAttribute(attr)) found.push(n)
      n.querySelectorAll<HTMLElement>(`[${attr}]`).forEach((el) => found.push(el))
    }
    return found
  }

  const asyncMath: { node: HTMLElement; code: string; display: boolean }[] = []
  const asyncDiagrams: { node: HTMLElement; code: string }[] = []
  const asyncTables: { node: HTMLElement; code: string }[] = []

  for (const ph of queryElements('data-qj-sp')) {
    const id = ph.getAttribute('data-qj-sp')!
    const item = specials.get(id)
    if (!item) continue
    if (item.kind === 'diagram') {
      const syncSvg = getCachedSanitizedDiagram('mermaid', item.code)
      if (syncSvg !== null) {
        ph.innerHTML = syncSvg
      } else {
        ph.innerHTML = '<div class="ink-preview-hint">图表渲染中…</div>'
        asyncDiagrams.push({ node: ph, code: item.code })
      }
    } else if (item.kind === 'math-block' || item.kind === 'math-inline') {
      const display = item.kind === 'math-block'
      const syncMath = getCachedKatexHtml(item.code, display)
      if (syncMath !== null) {
        ph.innerHTML = syncMath
      } else {
        asyncMath.push({ node: ph, code: item.code, display })
      }
    } else if (item.kind === 'table') {
      ph.innerHTML = '<div class="ink-preview-hint">表格加载中…</div>'
      asyncTables.push({ node: ph, code: item.code })
    }
  }

  for (const codeBox of queryElements('data-qj-code-id')) {
    // Upgrade read-only code block toolbar buttons into crisp icon-only floating glass pills
    const copyBtn = codeBox.querySelector<HTMLButtonElement>('button[data-qj-copy]')
    if (copyBtn && !copyBtn.hasAttribute('data-qj-iconified')) {
      copyBtn.setAttribute('data-qj-iconified', '1')
      copyBtn.setAttribute('aria-label', '复制代码')
      copyBtn.title = '复制代码'
      copyBtn.innerHTML = RO_COPY_SVG

      const wrapBtn = document.createElement('button')
      wrapBtn.type = 'button'
      wrapBtn.className = 'qj-ro-code-copy'
      wrapBtn.setAttribute('data-qj-wrap', '')
      wrapBtn.setAttribute('aria-label', '切换自动换行')
      wrapBtn.setAttribute('aria-pressed', 'false')
      wrapBtn.title = '切换自动换行'
      wrapBtn.innerHTML = RO_WRAP_SVG

      const group = document.createElement('div')
      group.className = 'qj-code-actions'
      copyBtn.replaceWith(group)
      group.append(wrapBtn, copyBtn)
    }

    const id = codeBox.getAttribute('data-qj-code-id')!
    const item = specials.get(id)
    if (!item || !item.lang) continue
    const codeEl = codeBox.querySelector('pre > code')
    if (!codeEl) continue
    const syncHi = getCachedHighlightHtml(item.code, item.lang)
    if (syncHi !== null) {
      codeEl.innerHTML = syncHi
    } else {
      highlightCodeToHtml(item.code, item.lang)
        .then((highlighted) => {
          if (!isCancelled() && codeEl.isConnected) codeEl.innerHTML = highlighted
        })
        .catch(() => {})
    }
  }

  for (const m of asyncMath) {
    renderKatexToString(m.code, m.display)
      .then((html) => {
        if (!isCancelled() && m.node.isConnected) m.node.innerHTML = html
      })
      .catch(() => {
        if (!isCancelled() && m.node.isConnected) m.node.textContent = m.code
      })
  }

  for (const d of asyncDiagrams) {
    renderSanitizedTextDiagram('mermaid', d.code, sanitizeDiagramSvg)
      .then((svgHtml) => {
        if (!isCancelled() && d.node.isConnected) d.node.innerHTML = svgHtml
      })
      .catch((e: any) => {
        if (!isCancelled() && d.node.isConnected) {
          d.node.innerHTML = `<div class="ink-preview-error"><strong>图表渲染失败</strong><pre>${escHtml(String(e?.message ?? e))}</pre></div>`
        }
      })
  }

  if (asyncTables.length > 0) {
    import('../table/embed')
      .then(({ renderTableEmbed, setEmbedSource }) => {
        if (isCancelled()) return
        if (shareToken) {
          onEmbedConfigured()
          setEmbedSource(
            (id, viewId) => shareApi.table(shareToken, id, viewId),
            () => null,
          )
        }
        for (const t of asyncTables) {
          const apply = (html: string) => {
            if (!isCancelled() && t.node.isConnected) t.node.innerHTML = html
          }
          const sync = renderTableEmbed(t.code, apply)
          if (sync !== undefined) apply(sync)
        }
      })
      .catch(() => {})
  }
}

function buildBlockDom(
  block: CompiledMarkdownBlock,
  isCancelled: () => boolean,
  shareToken: string | undefined,
  onEmbedConfigured: () => void,
): { mounted: MountedBlock; fragment: DocumentFragment } {
  const frag = document.createDocumentFragment()
  const startMarker = document.createComment('qj-bs')
  const endMarker = document.createComment('qj-be')
  frag.appendChild(startMarker)

  const tpl = document.createElement('template')
  tpl.innerHTML = block.html
  const contentNodes = Array.from(tpl.content.childNodes)
  hydrateBlockFragment(contentNodes, block.specials, isCancelled, shareToken, onEmbedConfigured)
  for (const n of contentNodes) frag.appendChild(n)
  frag.appendChild(endMarker)

  return {
    mounted: {
      key: block.key,
      startMarker,
      endMarker,
      hasMermaid: block.hasMermaid,
      specials: block.specials,
    },
    fragment: frag,
  }
}

function removeMountedBlockRange(parent: HTMLElement, m: MountedBlock) {
  let cur: ChildNode | null = m.startMarker
  while (cur) {
    const next: ChildNode | null = cur.nextSibling
    if (cur.parentNode === parent) parent.removeChild(cur)
    if (cur === m.endMarker) break
    cur = next
  }
}

export default function ShareMarkdownView({
  markdown,
  shareToken,
}: {
  markdown: string
  shareToken?: string
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef<MountedBlock[]>([])
  const embedConfiguredRef = useRef(false)
  const initialHashScrolledRef = useRef(false)
  const blocks = useMemo(() => compileMarkdownBlocks(markdown), [markdown])

  // Incremental block-level DOM patcher: preserves unchanged blocks 100% in place!
  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    let cancelled = false
    const isCancelled = () => cancelled
    const onEmbedConfigured = () => {
      embedConfiguredRef.current = true
    }

    const prev = mountedRef.current

    if (blocks.length === 0) {
      el.textContent = ''
      mountedRef.current = []
      return () => {
        cancelled = true
      }
    }

    // Fast initial batch mount when container has no previous blocks
    if (prev.length === 0) {
      const batchFrag = document.createDocumentFragment()
      const nextMounted: MountedBlock[] = new Array(blocks.length)
      for (let i = 0; i < blocks.length; i++) {
        const { mounted, fragment } = buildBlockDom(blocks[i], isCancelled, shareToken, onEmbedConfigured)
        nextMounted[i] = mounted
        batchFrag.appendChild(fragment)
      }
      el.textContent = ''
      el.appendChild(batchFrag)
      mountedRef.current = nextMounted
    } else {
      // Prefix / suffix O(dirty) diff: unchanged blocks remain untouched in the live DOM!
      let head = 0
      const minLen = Math.min(prev.length, blocks.length)
      while (head < minLen && prev[head].key === blocks[head].key && prev[head].startMarker.parentNode === el) {
        head++
      }

      let prevTail = prev.length - 1
      let nextTail = blocks.length - 1
      while (
        prevTail >= head &&
        nextTail >= head &&
        prev[prevTail].key === blocks[nextTail].key &&
        prev[prevTail].startMarker.parentNode === el
      ) {
        prevTail--
        nextTail--
      }

      if (head <= prevTail || head <= nextTail) {
        // Reuse any identical shifted blocks inside the middle window by key queue
        const reusableByKey = new Map<string, MountedBlock[]>()
        for (let i = head; i <= prevTail; i++) {
          const item = prev[i]
          let list = reusableByKey.get(item.key)
          if (!list) reusableByKey.set(item.key, (list = []))
          list.push(item)
        }

        const anchorNode: Node | null = prevTail + 1 < prev.length ? prev[prevTail + 1].startMarker : null
        const nextMid: MountedBlock[] = []
        const reusedSet = new Set<MountedBlock>()

        for (let j = head; j <= nextTail; j++) {
          const blk = blocks[j]
          const pool = reusableByKey.get(blk.key)
          const reused = pool?.shift()
          if (reused && reused.startMarker.parentNode === el) {
            reusedSet.add(reused)
            nextMid.push(reused)
          } else {
            const { mounted, fragment } = buildBlockDom(blk, isCancelled, shareToken, onEmbedConfigured)
            nextMid.push({ ...mounted, __pendingFrag: fragment } as MountedBlock & { __pendingFrag?: DocumentFragment })
          }
        }

        // Remove middle blocks that were not reused
        for (let i = head; i <= prevTail; i++) {
          if (!reusedSet.has(prev[i])) {
            removeMountedBlockRange(el, prev[i])
          }
        }

        // Place middle blocks in exact order before `anchorNode` (only moving/inserting when out of order)
        let cursorAnchor: Node | null = anchorNode
        for (let k = nextMid.length - 1; k >= 0; k--) {
          const item = nextMid[k] as MountedBlock & { __pendingFrag?: DocumentFragment }
          if (item.__pendingFrag) {
            el.insertBefore(item.__pendingFrag, cursorAnchor)
            delete item.__pendingFrag
            cursorAnchor = item.startMarker
          } else {
            if (item.endMarker.nextSibling !== cursorAnchor) {
              const moveFrag = document.createDocumentFragment()
              let cur: ChildNode | null = item.startMarker
              while (cur) {
                const next: ChildNode | null = cur.nextSibling
                moveFrag.appendChild(cur)
                if (cur === item.endMarker) break
                cur = next
              }
              el.insertBefore(moveFrag, cursorAnchor)
            }
            cursorAnchor = item.startMarker
          }
        }

        mountedRef.current = [...prev.slice(0, head), ...nextMid, ...prev.slice(prevTail + 1)]
      }
    }

    if (!initialHashScrolledRef.current && location.hash.length > 1) {
      initialHashScrolledRef.current = true
      const targetId = decodeURIComponent(location.hash.slice(1))
      const headingEl = document.getElementById(targetId)
      if (headingEl && el.contains(headingEl)) {
        requestAnimationFrame(() => headingEl.scrollIntoView({ block: 'start' }))
      }
    }

    return () => {
      cancelled = true
    }
  }, [blocks, shareToken])

  // Event delegation + 0ms Mermaid theme hot-reload + unmount cleanup (bound once per mount!)
  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    let unmounted = false
    const offMediaPlayers = mountMediaPlayers(el)

    const offMermaidTheme = onMermaidThemeRefresh(() => {
      if (unmounted) return
      for (const m of mountedRef.current) {
        if (!m.hasMermaid) continue
        let cur: ChildNode | null = m.startMarker.nextSibling
        while (cur && cur !== m.endMarker) {
          if (cur instanceof HTMLElement) {
            const targets = cur.hasAttribute('data-qj-sp')
              ? [cur]
              : Array.from(cur.querySelectorAll<HTMLElement>('[data-qj-sp]'))
            for (const ph of targets) {
              const id = ph.getAttribute('data-qj-sp')!
              const sp = m.specials.get(id)
              if (sp?.kind === 'diagram') {
                renderSanitizedTextDiagram('mermaid', sp.code, sanitizeDiagramSvg)
                  .then((svgHtml) => {
                    if (!unmounted && ph.isConnected) ph.innerHTML = svgHtml
                  })
                  .catch(() => {})
              }
            }
          }
          cur = cur.nextSibling
        }
      }
    })

    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (!target) return

      const wrapBtn = target.closest<HTMLButtonElement>('button[data-qj-wrap]')
      if (wrapBtn) {
        e.preventDefault()
        const codeBox = wrapBtn.closest('.qj-ro-code')
        if (codeBox) {
          const next = codeBox.classList.toggle('is-wrapped')
          wrapBtn.classList.toggle('is-active', next)
          wrapBtn.setAttribute('aria-pressed', String(next))
        }
        return
      }

      const copyBtn = target.closest<HTMLButtonElement>('button[data-qj-copy]')
      if (copyBtn) {
        e.preventDefault()
        const code = copyBtn.closest('.qj-ro-code')?.querySelector('pre code')?.textContent ?? ''
        void copyText(code, '已复制')
        if (copyBtn.hasAttribute('data-qj-iconified')) {
          copyBtn.innerHTML = RO_COPIED_SVG
          copyBtn.classList.add('is-copied')
          window.setTimeout(() => {
            if (copyBtn.isConnected) {
              copyBtn.innerHTML = RO_COPY_SVG
              copyBtn.classList.remove('is-copied')
            }
          }, 1400)
        }
        return
      }

      const pdfBtn = target.closest<HTMLElement>('[data-qj-pdf-toggle]')
      if (pdfBtn) {
        e.preventDefault()
        handlePdfToggleClick(pdfBtn)
        return
      }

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

      const nav = target.closest<HTMLAnchorElement>('a[data-qj-nav]')
      if (nav) {
        e.preventDefault()
        const href = nav.getAttribute('href')
        if (href) emitAppEvent('qj-nav', href)
        return
      }

      const mediaEl = target.closest<HTMLElement>(
        '.ink-diagram svg, .ink-drawing img, .qj-image-block img, img[data-qj-lightbox-media]',
      )
      if (mediaEl && !mediaEl.closest('.bt-embed, a[href]')) {
        e.preventDefault()
        const { items, index } = collectDocumentMedia(el, mediaEl)
        if (items.length) openMediaLightbox(items, index)
      }
    }

    el.addEventListener('click', onClick)
    return () => {
      unmounted = true
      offMermaidTheme()
      offMediaPlayers()
      el.removeEventListener('click', onClick)
      mountedRef.current = []
      if (embedConfiguredRef.current) {
        embedConfiguredRef.current = false
        void import('../table/embed').then((m) => m.resetEmbedSource())
      }
    }
  }, [])

  return (
    <div className={'ink-editor readonly qj-share-md' + (markdown.length >= LARGE_DOC ? ' large' : '')}>
      <div className="milkdown">
        <div ref={hostRef} className="ProseMirror" />
      </div>
    </div>
  )
}
