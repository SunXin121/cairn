// Zero-Milkdown lazy KaTeX loader + bounded 512-entry LRU HTML string cache (`renderToString`).
// Eliminates redundant KaTeX AST parsing and DOM re-creation across Split Preview, Share pages,
// and inline/display math ProseMirror NodeViews.

type KatexApi = typeof import('katex').default

let katexPromise: Promise<KatexApi> | null = null
let katexInstance: KatexApi | null = null

const MAX_KATEX_CACHE = 512
const katexHtmlCache = new Map<string, string>()

function cacheKey(expr: string, displayMode: boolean): string {
  return (displayMode ? 'D:' : 'I:') + expr
}

function rememberKatex(key: string, html: string): string {
  if (katexHtmlCache.has(key)) katexHtmlCache.delete(key)
  katexHtmlCache.set(key, html)
  if (katexHtmlCache.size > MAX_KATEX_CACHE) {
    const oldest = katexHtmlCache.keys().next().value
    if (oldest !== undefined) katexHtmlCache.delete(oldest)
  }
  return html
}

export function loadKatex(): Promise<KatexApi> {
  katexPromise ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([m]) => {
    katexInstance = m.default
    return m.default
  })
  return katexPromise
}

/** Synchronous O(1) cache lookup (or synchronous render when KaTeX is already loaded). */
export function getCachedKatexHtml(expr: string, displayMode: boolean): string | null {
  const trimmed = expr.trim()
  if (!trimmed) return ''
  const key = cacheKey(trimmed, displayMode)
  const hit = katexHtmlCache.get(key)
  if (hit !== undefined) return hit
  if (!katexInstance) return null
  try {
    const html = katexInstance.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
    })
    return rememberKatex(key, html)
  } catch {
    return null
  }
}

/** Loads KaTeX on demand and renders `expr` to memoized HTML via `renderToString`. */
export async function renderKatexToString(expr: string, displayMode: boolean): Promise<string> {
  const sync = getCachedKatexHtml(expr, displayMode)
  if (sync !== null) return sync
  const katex = await loadKatex()
  const trimmed = expr.trim()
  const key = cacheKey(trimmed, displayMode)
  const hit = katexHtmlCache.get(key)
  if (hit !== undefined) return hit
  const html = katex.renderToString(trimmed, {
    displayMode,
    throwOnError: false,
    strict: 'ignore',
  })
  return rememberKatex(key, html)
}
