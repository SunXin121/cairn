// Rendering of diagram code blocks into previews: Mermaid text diagrams and drawing blocks
// (excalidraw / drawio). Heavy libraries load lazily on first use, and Mermaid hot-reloads
// its theme in place on light/dark toggles without unmounting the editor!

import { isDark, onThemeModeChange } from '../theme'
import { imageSize, rememberImageSize } from './sizeMemo'

export interface DrawingRef {
  scene?: string
  svg?: string
  new?: string
}

/** Drawing blocks: the block body is JSON pointing at the source + SVG preview attachments. */
export type DrawingKind = 'excalidraw' | 'drawio'

export const DRAWINGS: Record<DrawingKind, { label: string; empty: string; svgName: string; sceneName: string }> = {
  excalidraw: { label: '画板', empty: '空白画板 · 点击开始绘制', svgName: 'drawing.svg', sceneName: 'scene.excalidraw' },
  drawio: { label: '流程图', empty: '空白流程图 · 点击用 draw.io 绘制', svgName: 'diagram.svg', sceneName: 'diagram.drawio' },
}

export const isDrawingKind = (k: string): k is DrawingKind => k in DRAWINGS

/** Whether the page is currently shown in the dark theme (system or chosen in settings). */
export const prefersDark = isDark

/** Decode a data: URL (base64 or percent-encoded) into UTF-8 text. */
export function dataURLToText(url: string): string {
  const comma = url.indexOf(',')
  const meta = url.slice(0, comma)
  const body = url.slice(comma + 1)
  if (/;base64$/i.test(meta)) {
    const bin = atob(body)
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
    return new TextDecoder().decode(bytes)
  }
  return decodeURIComponent(body)
}

export const DIAGRAM_TEMPLATES: Record<'mermaid', string> = {
  mermaid: 'graph TD\n  A[开始] --> B{条件判断}\n  B -->|是| C[处理 A]\n  B -->|否| D[处理 B]\n  C --> E[结束]\n  D --> E',
}

// ---------- mermaid (with 0ms-transaction live theme hot-reload) ----------
type MermaidApi = typeof import('mermaid').default
let mermaidP: Promise<MermaidApi> | null = null
let mermaidInst: MermaidApi | null = null
const mermaidThemeListeners = new Set<() => void>()

function configureMermaid(m: MermaidApi) {
  m.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: prefersDark() ? 'dark' : 'default',
    fontFamily: 'inherit',
  })
}

function getMermaid() {
  mermaidP ??= import('mermaid').then((m) => {
    mermaidInst = m.default
    configureMermaid(mermaidInst)
    return mermaidInst
  })
  return mermaidP
}

let themeSubscribed = false
function ensureMermaidThemeSubscription() {
  if (themeSubscribed || typeof window === 'undefined') return
  themeSubscribed = true
  onThemeModeChange(() => {
    cache.clear()
    if (mermaidInst) configureMermaid(mermaidInst)
    for (const fn of mermaidThemeListeners) fn()
  })
}

/** Subscribe a mounted Mermaid diagram view to re-render its `<svg>` in place on theme flip. */
export function onMermaidThemeRefresh(fn: () => void): () => void {
  ensureMermaidThemeSubscription()
  mermaidThemeListeners.add(fn)
  return () => {
    mermaidThemeListeners.delete(fn)
  }
}

let seq = 0
const cache = new Map<string, string>()
function remember(key: string, value: string) {
  cache.set(key, value)
  if (cache.size > 200) cache.delete(cache.keys().next().value!)
  return value
}

export type TextDiagramLang = 'mermaid'

/** Code-block languages shown as interactive text diagrams. */
export function textDiagramLang(language: string | null | undefined): TextDiagramLang | null {
  const l = (language || '').toLowerCase()
  return l === 'mermaid' ? 'mermaid' : null
}

async function renderMermaid(code: string): Promise<string> {
  ensureMermaidThemeSubscription()
  const mermaid = await getMermaid()
  configureMermaid(mermaid)
  const id = `ink-mmd-${++seq}`
  try {
    const { svg } = await mermaid.render(id, code)
    return `<div class="ink-diagram">${svg}</div>`
  } catch (e: any) {
    throw new Error(String(e?.message ?? e), { cause: e })
  } finally {
    // mermaid leaves its scratch element behind when parsing fails
    document.getElementById(id)?.remove()
    document.getElementById('d' + id)?.remove()
  }
}

/** Start loading Mermaid ahead of the first diagram that needs it. */
export function warmTextDiagram(lang: TextDiagramLang) {
  if (lang === 'mermaid') getMermaid().catch(() => {})
}

/** Render a Mermaid text diagram to (unsanitised) HTML; rejects with the syntax error. */
export async function renderTextDiagram(lang: TextDiagramLang, code: string): Promise<string> {
  const key = lang + ':' + (prefersDark() ? 'dark:' : 'light:') + code
  if (cache.has(key)) return cache.get(key)!
  const html = await renderMermaid(code)
  return remember(key, html)
}

// ---------- excalidraw & draw.io ----------
export function parseDrawing(content: string): DrawingRef {
  try {
    const v = JSON.parse(content)
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

export function drawingPreviewElement(content: string, kind: DrawingKind): HTMLElement {
  const ref = parseDrawing(content)
  const meta = DRAWINGS[kind]
  const wrap = document.createElement('div')
  wrap.className = 'ink-drawing ink-drawing-' + kind
  wrap.setAttribute('data-ink-drawing', content)
  wrap.setAttribute('data-ink-kind', kind)
  if (ref.svg) {
    const img = document.createElement('img')
    const src = `/files/${ref.svg}/${meta.svgName}`
    img.src = src
    img.alt = meta.label
    img.loading = 'lazy'
    img.decoding = 'async'
    const size = imageSize(src)
    if (size) [img.width, img.height] = size
    img.addEventListener('load', () => rememberImageSize(img), { once: true })
    wrap.appendChild(img)
  } else {
    const empty = document.createElement('div')
    empty.className = 'ink-drawing-empty'
    empty.textContent = meta.empty
    wrap.appendChild(empty)
  }
  return wrap
}
