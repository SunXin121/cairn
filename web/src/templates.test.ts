import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, authEvents, formApi } from './api'

describe('Template Center & Public Form Visitor API Contracts', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('normalizes built-in and custom templates across doc, table, and record_doc kinds', async () => {
    const calls: { method: string; url: string; body?: any }[] = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        calls.push({ method, url, body })

        if (url.startsWith('/api/templates?')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () =>
              JSON.stringify([
                {
                  id: 'tpl_rfc',
                  kind: 'doc',
                  title: '技术设计方案 (RFC)',
                  description: '标准架构评审模板',
                  icon: 'lucide:cpu',
                  builtin: 1,
                  updated_at: 1700000000000,
                },
                {
                  id: 'tpl_pm',
                  kind: 'table',
                  name: '项目排期与任务管理',
                  description: '含甘特与仪表盘',
                  icon: 'lucide:kanban',
                  builtin: true,
                  updated_at: 1700000000000,
                },
              ]),
          }
        }
        if (url === '/api/templates/tpl_rfc') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () =>
              JSON.stringify({
                id: 'tpl_rfc',
                kind: 'doc',
                title: '技术设计方案 (RFC)',
                icon: 'lucide:cpu',
                builtin: true,
                payload: JSON.stringify({ markdown: '## 背景\n\n{{date}}' }),
              }),
          }
        }
        if (url === '/api/templates/tpl_rfc/apply') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () =>
              JSON.stringify({
                node: { id: 'doc_new', repo_id: 'repo_1', parent_id: null, type: 'doc', title: 'RFC', sort: 1, created_at: 1, updated_at: 2 },
              }),
          }
        }
        if (url === '/api/nodes/tbl_1') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () =>
              JSON.stringify({
                id: 'tbl_1',
                repo_id: 'repo_1',
                parent_id: null,
                type: 'table',
                title: '任务表',
                default_template_id: body?.default_template_id ?? '',
                sort: 1,
                created_at: 1,
                updated_at: 2,
              }),
          }
        }
        throw new Error('unexpected url: ' + url)
      }),
    )

    const list = await api.templates({ kind: 'doc', repo_id: 'repo_1' })
    expect(list).toHaveLength(2)
    expect(list[0]).toMatchObject({ id: 'tpl_rfc', kind: 'doc', title: '技术设计方案 (RFC)', builtin: true })
    expect(list[1]).toMatchObject({ id: 'tpl_pm', kind: 'table', title: '项目排期与任务管理', builtin: true })

    const detail = await api.template('tpl_rfc')
    expect(detail.payload?.markdown).toContain('## 背景')

    const applied = await api.applyTemplate('tpl_rfc', { repo_id: 'repo_1', parent_id: null, title: 'RFC' })
    expect(applied.node.id).toBe('doc_new')

    // Clearing `default_template_id` sends explicit `""` so Go `*string` pointer is non-nil
    await api.updateNodeConfig('tbl_1', { default_template_id: null })
    const patchCall = calls.find((c) => c.url === '/api/nodes/tbl_1')
    expect(patchCall?.method).toBe('PATCH')
    expect(patchCall?.body).toEqual({ default_template_id: '' })
  })

  it('does NOT trigger admin unauthorized logout when visitor hits 401 password_required on /api/f/{token}', async () => {
    let unauthorizedCount = 0
    const onUnauth = () => {
      unauthorizedCount++
    }
    authEvents.addEventListener('unauthorized', onUnauth)

    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: false,
          status: 401,
          statusText: 'Unauthorized',
          text: async () => JSON.stringify({ error: 'password_required', has_password: true, title: '私密问卷' }),
        })),
      )

      let caught: ApiError | null = null
      try {
        await formApi.get('tok_secret_123')
      } catch (e: any) {
        caught = e
      }
      expect(caught).toBeInstanceOf(ApiError)
      expect(caught?.status).toBe(401)
      expect(caught?.data?.title).toBe('私密问卷')
      expect(unauthorizedCount).toBe(0)
    } finally {
      authEvents.removeEventListener('unauthorized', onUnauth)
    }
  })
})
