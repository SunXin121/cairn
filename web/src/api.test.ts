import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, nodePath, shareApi } from './api'
import { isDrawingKind, textDiagramLang } from './editor/previews'
import { childrenMap, nodeTitle } from './store'

describe('shareApi.markdown', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('fetches /s/{token}.md and /s/{token}/{docId}.md with Accept: text/markdown', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => `# Markdown for ${url}`,
    }))
    vi.stubGlobal('fetch', fetchMock)

    const rootMd = await shareApi.markdown('tok_abc')
    expect(rootMd).toBe('# Markdown for /s/tok_abc.md')
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/s/tok_abc.md', {
      method: 'GET',
      headers: { Accept: 'text/markdown' },
      credentials: 'same-origin',
    })

    const childMd = await shareApi.markdown('tok_abc', 'doc_123')
    expect(childMd).toBe('# Markdown for /s/tok_abc/doc_123.md')
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/s/tok_abc/doc_123.md', {
      method: 'GET',
      headers: { Accept: 'text/markdown' },
      credentials: 'same-origin',
    })
  })

  it('throws ApiError when share markdown endpoint returns an error status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        text: async () => JSON.stringify({ error: '链接不存在或已被关闭' }),
      })),
    )

    await expect(shareApi.markdown('missing')).rejects.toMatchObject({
      name: 'Error',
      status: 404,
      message: '链接不存在或已被关闭',
    } satisfies Partial<ApiError>)
  })
})

describe('Golden Trio diagram helpers & universal nested pages', () => {
  it('recognizes only mermaid as text diagram and excalidraw/drawio as drawings', () => {
    expect(textDiagramLang('mermaid')).toBe('mermaid')
    expect(textDiagramLang('MERMAID')).toBe('mermaid')
    expect(textDiagramLang('javascript')).toBeNull()
    expect(textDiagramLang('')).toBeNull()

    expect(isDrawingKind('excalidraw')).toBe(true)
    expect(isDrawingKind('drawio')).toBe(true)
    expect(isDrawingKind('unknown')).toBe(false)
  })

  it('maps nested doc and table nodes cleanly without folder-only node types', () => {
    expect(nodeTitle({ type: 'doc', title: '' })).toBe('无标题文档')
    expect(nodeTitle({ type: 'table', title: '' })).toBe('未命名表格')
    expect(nodePath({ id: 'd1', repo_id: 'r1', type: 'doc' })).toBe('/r/r1/d/d1')
    expect(nodePath({ id: 't1', repo_id: 'r1', type: 'table' })).toBe('/r/r1/t/t1')

    const map = childrenMap([
      { id: 'c2', parent_id: 'p1', sort: 2, created_at: 20 },
      { id: 'p1', parent_id: null, sort: 1, created_at: 10 },
      { id: 'c1', parent_id: 'p1', sort: 1, created_at: 15 },
    ])
    expect(map.get(null)?.map((n) => n.id)).toEqual(['p1'])
    expect(map.get('p1')?.map((n) => n.id)).toEqual(['c1', 'c2'])
  })
})
