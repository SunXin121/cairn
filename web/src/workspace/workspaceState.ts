// Pure Split-Pane Workspace state, route parsing, and URL query synchronization helpers.

export const SPLIT_RATIO_KEY = 'qj.splitRatio'
export const MIN_SPLIT_RATIO = 0.28
export const MAX_SPLIT_RATIO = 0.72
export const DEFAULT_SPLIT_RATIO = 0.5

export type ParsedSplitRoute =
  | { kind: 'doc'; repoId: string; docId: string; search: string }
  | { kind: 'table'; repoId: string; tableId: string; search: string }
  | { kind: 'repo'; repoId: string; search: string }

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio))
}

export function loadSplitRatio(): number {
  try {
    const raw = localStorage.getItem(SPLIT_RATIO_KEY)
    if (!raw) return DEFAULT_SPLIT_RATIO
    return clampSplitRatio(Number(raw))
  } catch {
    return DEFAULT_SPLIT_RATIO
  }
}

export function saveSplitRatio(ratio: number): void {
  try {
    localStorage.setItem(SPLIT_RATIO_KEY, clampSplitRatio(ratio).toFixed(4))
  } catch {
    /* ignore */
  }
}

/**
 * Validates and cleans an in-app workspace path (`/r/:repoId/...`), stripping any nested
 * `split` query parameter so split panes can never recursively nest inside each other.
 */
export function normalizeSplitTarget(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/r/')) return null
  let search = ''
  const qIdx = trimmed.indexOf('?')
  const hIdx = trimmed.indexOf('#')
  const cut = qIdx >= 0 ? qIdx : hIdx >= 0 ? hIdx : trimmed.length
  const pathname = trimmed.slice(0, cut).replace(/\/+$/, '') || '/'
  if (qIdx >= 0) {
    const end = hIdx > qIdx ? hIdx : trimmed.length
    const sp = new URLSearchParams(trimmed.slice(qIdx + 1, end))
    sp.delete('split')
    const qs = sp.toString()
    if (qs) search = `?${qs}`
  }
  if (!parseSplitRoute(pathname + search)) return null
  return pathname + search
}

export function parseSplitRoute(path: string | null | undefined): ParsedSplitRoute | null {
  if (!path) return null
  const qIdx = path.indexOf('?')
  const pathname = (qIdx >= 0 ? path.slice(0, qIdx) : path).replace(/\/+$/, '')
  const search = qIdx >= 0 ? path.slice(qIdx) : ''

  const docMatch = /^\/r\/([^/]+)\/d\/([^/]+)$/.exec(pathname)
  if (docMatch) {
    return { kind: 'doc', repoId: decodeURIComponent(docMatch[1]), docId: decodeURIComponent(docMatch[2]), search }
  }
  const tblMatch = /^\/r\/([^/]+)\/t\/([^/]+)$/.exec(pathname)
  if (tblMatch) {
    return { kind: 'table', repoId: decodeURIComponent(tblMatch[1]), tableId: decodeURIComponent(tblMatch[2]), search }
  }
  const repoMatch = /^\/r\/([^/]+)$/.exec(pathname)
  if (repoMatch) {
    return { kind: 'repo', repoId: decodeURIComponent(repoMatch[1]), search }
  }
  return null
}

export function readSplitFromSearch(search: string): string | null {
  if (!search) return null
  const sp = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  return normalizeSplitTarget(sp.get('split'))
}

/** Merges or removes `?split=<target>` while preserving existing non-split query params. */
export function withSplitSearchParam(currentSearch: string, splitTarget: string | null): string {
  const sp = new URLSearchParams(currentSearch.startsWith('?') ? currentSearch.slice(1) : currentSearch)
  const clean = normalizeSplitTarget(splitTarget)
  if (clean) sp.set('split', clean)
  else sp.delete('split')
  const qs = sp.toString()
  return qs ? `?${qs}` : ''
}

/** Swaps primary `(pathname + search)` and `splitTarget` cleanly. */
export function swapWorkspacePaths(
  primaryPathname: string,
  primarySearch: string,
  splitTarget: string,
): { nextPrimary: string; nextSplit: string | null } {
  const sp = new URLSearchParams(primarySearch.startsWith('?') ? primarySearch.slice(1) : primarySearch)
  sp.delete('split')
  const cleanPrimaryQs = sp.toString()
  const cleanPrimary = primaryPathname + (cleanPrimaryQs ? `?${cleanPrimaryQs}` : '')
  const nextSplit = normalizeSplitTarget(cleanPrimary)

  const target = normalizeSplitTarget(splitTarget) ?? '/'
  const tQ = target.indexOf('?')
  const tPath = tQ >= 0 ? target.slice(0, tQ) : target
  const tSearch = tQ >= 0 ? target.slice(tQ) : ''
  const mergedSearch = withSplitSearchParam(tSearch, nextSplit)
  return {
    nextPrimary: `${tPath}${mergedSearch}`,
    nextSplit,
  }
}
