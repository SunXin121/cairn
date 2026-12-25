import { describe, expect, it } from 'vitest'
import {
  clampSplitRatio,
  normalizeSplitTarget,
  parseSplitRoute,
  readSplitFromSearch,
  swapWorkspacePaths,
  withSplitSearchParam,
} from './workspaceState'

describe('Split-Pane Dual Workspace URL & Route State Helpers', () => {
  it('clamps split sash ratio strictly within [0.28, 0.72]', () => {
    expect(clampSplitRatio(0.1)).toBe(0.28)
    expect(clampSplitRatio(0.95)).toBe(0.72)
    expect(clampSplitRatio(0.5)).toBe(0.5)
    expect(clampSplitRatio(Number.NaN)).toBe(0.5)
  })

  it('parses doc, table, and repo workspace routes while rejecting external or settings routes', () => {
    expect(parseSplitRoute('/r/repo1/d/doc99')).toEqual({
      kind: 'doc',
      repoId: 'repo1',
      docId: 'doc99',
      search: '',
    })
    expect(parseSplitRoute('/r/repo1/t/tbl88?view=v2&record=rec5')).toEqual({
      kind: 'table',
      repoId: 'repo1',
      tableId: 'tbl88',
      search: '?view=v2&record=rec5',
    })
    expect(parseSplitRoute('/r/repo1')).toEqual({
      kind: 'repo',
      repoId: 'repo1',
      search: '',
    })
    expect(parseSplitRoute('/settings?tab=security')).toBeNull()
    expect(parseSplitRoute('https://evil.example/r/1/d/2')).toBeNull()
  })

  it('strips nested split query params to prevent recursive split nesting', () => {
    expect(normalizeSplitTarget('/r/r1/t/t1?view=v1&split=%2Fr%2Fr1%2Fd%2Fd2#hash')).toBe(
      '/r/r1/t/t1?view=v1',
    )

    const qs = withSplitSearchParam('?view=v1', '/r/r1/d/d2?split=/r/r1/d/d3')
    expect(readSplitFromSearch(qs)).toBe('/r/r1/d/d2')
    expect(new URLSearchParams(qs).get('view')).toBe('v1')

    expect(withSplitSearchParam(qs, null)).toBe('?view=v1')
  })

  it('swaps left primary route and right secondary split route cleanly', () => {
    const swapped = swapWorkspacePaths(
      '/r/r1/t/tbl1',
      '?view=v_grid&split=%2Fr%2Fr1%2Fd%2Fdoc_spec',
      '/r/r1/d/doc_spec',
    )
    expect(swapped.nextSplit).toBe('/r/r1/t/tbl1?view=v_grid')
    expect(swapped.nextPrimary.startsWith('/r/r1/d/doc_spec?split=')).toBe(true)
    expect(readSplitFromSearch(swapped.nextPrimary.slice('/r/r1/d/doc_spec'.length))).toBe(
      '/r/r1/t/tbl1?view=v_grid',
    )
  })
})
