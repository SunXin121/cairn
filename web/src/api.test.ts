import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, nodePath, shareApi, shareCopyText, shareURL } from './api'
import { validateShareSlug } from './components/ShareDialog'
import { isDrawingKind, onMermaidThemeRefresh, textDiagramLang } from './editor/previews'
import { highlightCodeToHtml } from './editor/syntaxTheme'
import { childrenMap, nodeTitle } from './store'
import { setThemeMode } from './theme'

describe('shareApi.markdown & public share v2 contracts', () => {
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

  it('prefers custom share slug in shareURL/shareCopyText and validates slug format', () => {
    expect(validateShareSlug('')).toBeNull()
    expect(validateShareSlug('cairn-v2-handbook')).toBeNull()
    expect(validateShareSlug('-bad')).not.toBeNull()
    expect(validateShareSlug('ab')).not.toBeNull()

    expect(shareURL('my-docs')).toContain('/s/my-docs')
    expect(shareCopyText({ token: 'tok123', slug: 'my-docs', password: 'pw1' })).toContain('/s/my-docs')
    expect(shareCopyText({ token: 'tok123', slug: 'my-docs', password: 'pw1' })).toContain('访问密码：pw1')
  })

  it('calls GET /api/tags, GET /api/search?tag=..., and GET /api/s/{token}/search', async () => {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url)
        const body = url.startsWith('/api/tags')
          ? { tags: [{ tag: '架构', count: 3 }] }
          : { hits: [{ id: 't1', repo_id: 'r1', repo_name: '库', type: 'table', title: '任务表', record_id: 'rec_1', record_title: '重构编辑器', snippet: '已完成', updated_at: 1 }] }
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify(body),
        }
      }),
    )

    const tags = await api.tags('r1')
    expect(tags).toEqual([{ tag: '架构', count: 3 }])
    expect(calls[0]).toBe('/api/tags?repo_id=r1')

    const hits = await api.search('', { repo_id: 'r1', tag: '架构' })
    expect(hits[0].record_id).toBe('rec_1')
    expect(calls[1]).toBe('/api/search?q=&repo_id=r1&tag=%E6%9E%B6%E6%9E%84')

    const pubHits = await shareApi.search('my-slug', '编辑器')
    expect(pubHits[0].record_title).toBe('重构编辑器')
    expect(calls[2]).toBe('/api/s/my-slug/search?q=%E7%BC%96%E8%BE%91%E5%99%A8')
  })
})

describe('0ms theme hot-switch & CSS-variable syntax highlighter', () => {
  it('emits .syn-* token classes from Lezer without inline hard-coded hex colors', async () => {
    const html = await highlightCodeToHtml('const x = 42;\n// comment', 'typescript')
    expect(html).toContain('class="syn-kw"')
    expect(html).toContain('class="syn-num"')
    expect(html).toContain('class="syn-cmt"')
    expect(html).not.toMatch(/#[0-9a-fA-F]{6}/)
  })

  it('notifies subscribed Mermaid blocks synchronously on light/dark theme toggle', () => {
    const store = new Map<string, string>()
    const dataset: Record<string, string> = {}
    const et = new EventTarget()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
    })
    vi.stubGlobal('document', {
      documentElement: {
        dataset,
        style: { setProperty: vi.fn(), removeProperty: vi.fn() },
      },
      head: { appendChild: vi.fn() },
      querySelectorAll: () => [],
      createElement: () => ({ name: '', content: '' }),
    })
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
      addEventListener: et.addEventListener.bind(et),
      removeEventListener: et.removeEventListener.bind(et),
      dispatchEvent: et.dispatchEvent.bind(et),
    })

    let refreshes = 0
    const off = onMermaidThemeRefresh(() => {
      refreshes++
    })
    try {
      setThemeMode('dark')
      setThemeMode('light')
      expect(refreshes).toBe(2)
    } finally {
      off()
      vi.unstubAllGlobals()
    }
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
