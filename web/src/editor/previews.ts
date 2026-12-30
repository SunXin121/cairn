// Rendering of diagram code blocks into previews: Mermaid text diagrams and drawing blocks
// (excalidraw / drawio). Heavy libraries load lazily on first use, Mermaid hot-reloads its
// theme in place on light/dark toggles without unmounting the editor, and both raw + sanitized
// SVGs are memoized in bounded LRU caches for 0ms flicker-free Split Preview updates.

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

// ---------- mermaid (with 0ms-transaction live theme hot-reload & sanitized LRU cache) ----------
type MermaidApi = typeof import('mermaid').default
let mermaidP: Promise<MermaidApi> | null = null
let mermaidInst: MermaidApi | null = null
let lastConfiguredTheme: 'dark' | 'default' | null = null
const mermaidThemeListeners = new Set<() => void>()
let mermaidRenderChain: Promise<void> = Promise.resolve()

function configureMermaid(m: MermaidApi, dark = prefersDark()) {
  const nextTheme = dark ? 'dark' : 'default'
  if (lastConfiguredTheme === nextTheme) return
  lastConfiguredTheme = nextTheme
  m.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: nextTheme,
    fontFamily: 'inherit',
  })
}

function getMermaid() {
  mermaidP ??= import('mermaid').then((m) => {
    mermaidInst = m.default
    lastConfiguredTheme = null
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
    sanitizedCache.clear()
    lastConfiguredTheme = null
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
const MAX_DIAGRAM_CACHE = 200
const cache = new Map<string, string>()
const sanitizedCache = new Map<string, string>()

function rememberMap(map: Map<string, string>, key: string, value: string): string {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > MAX_DIAGRAM_CACHE) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  return value
}

export type TextDiagramLang = 'mermaid'

/** Code-block languages shown as interactive text diagrams. */
export function textDiagramLang(language: string | null | undefined): TextDiagramLang | null {
  const l = (language || '').toLowerCase()
  return l === 'mermaid' ? 'mermaid' : null
}

function diagramCacheKey(lang: TextDiagramLang, code: string, dark = prefersDark()): string {
  return lang + ':' + (dark ? 'dark:' : 'light:') + code.trim()
}

async function renderMermaid(code: string, dark = prefersDark()): Promise<string> {
  ensureMermaidThemeSubscription()
  const run = async () => {
    const mermaid = await getMermaid()
    configureMermaid(mermaid, dark)
    const id = `ink-mmd-${++seq}`
    try {
      const { svg } = await mermaid.render(id, code)
      return `<div class="ink-diagram">${svg}</div>`
    } catch (e: any) {
      throw new Error(String(e?.message ?? e), { cause: e })
    } finally {
      document.getElementById(id)?.remove()
      document.getElementById('d' + id)?.remove()
      if (dark !== prefersDark()) configureMermaid(mermaid, prefersDark())
    }
  }
  const task = mermaidRenderChain.then(run, run)
  mermaidRenderChain = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

/** Start loading Mermaid ahead of the first diagram that needs it. */
export function warmTextDiagram(lang: TextDiagramLang) {
  if (lang === 'mermaid') getMermaid().catch(() => {})
}

/** Synchronous lookup of an already-rendered & sanitized diagram SVG (0ms, zero flicker). */
export function getCachedSanitizedDiagram(lang: TextDiagramLang, code: string): string | null {
  return sanitizedCache.get(diagramCacheKey(lang, code)) ?? null
}

/** Theme-pinned synchronous lookup of a sanitized diagram SVG (for Light/Dark PDF preview & export). */
export function getCachedSanitizedDiagramForTheme(
  lang: TextDiagramLang,
  code: string,
  theme: 'light' | 'dark',
): string | null {
  return sanitizedCache.get(diagramCacheKey(lang, code, theme === 'dark')) ?? null
}

/** Render a Mermaid text diagram to (unsanitised) HTML; rejects with the syntax error. */
export async function renderTextDiagram(lang: TextDiagramLang, code: string): Promise<string> {
  const trimmed = code.trim()
  const key = diagramCacheKey(lang, trimmed)
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  const html = await renderMermaid(trimmed)
  return rememberMap(cache, key, html)
}

/** Render and memoize DOMPurify-sanitized diagram SVG HTML so repeat renders skip sanitization completely. */
export async function renderSanitizedTextDiagram(
  lang: TextDiagramLang,
  code: string,
  sanitize: (rawHtml: string) => string,
): Promise<string> {
  const trimmed = code.trim()
  const key = diagramCacheKey(lang, trimmed)
  const hit = sanitizedCache.get(key)
  if (hit !== undefined) return hit
  const rawHtml = await renderTextDiagram(lang, trimmed)
  return rememberMap(sanitizedCache, key, sanitize(rawHtml))
}

/** Render and memoize a sanitized diagram SVG pinned to an explicit `'light' | 'dark'` theme without mutating live editor diagrams. */
export async function renderSanitizedTextDiagramForTheme(
  lang: TextDiagramLang,
  code: string,
  theme: 'light' | 'dark',
  sanitize: (rawHtml: string) => string,
): Promise<string> {
  const dark = theme === 'dark'
  const trimmed = code.trim()
  const key = diagramCacheKey(lang, trimmed, dark)
  const hit = sanitizedCache.get(key)
  if (hit !== undefined) return hit
  const rawHit = cache.get(key)
  const rawHtml = rawHit !== undefined ? rawHit : rememberMap(cache, key, await renderMermaid(trimmed, dark))
  return rememberMap(sanitizedCache, key, sanitize(rawHtml))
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
