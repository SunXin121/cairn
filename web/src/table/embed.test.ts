import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../api'
import { invalidateEmbed, renderTableEmbed, resetEmbedSource, setEmbedSource } from './embed'
import type { TableData } from './types'

const table = (view: string): TableData => ({
  id: 'table', title: 'Table', updated_at: 0,
  fields: [{ id: 'title', name: 'Title', type: 'text', options: {}, sort: 0 }],
  records: [{ id: 'row', seq: 1, data: { title: view }, sort: 0, created_at: 0, updated_at: 0 }],
  views: [{ id: view, name: view, type: 'grid', config: {}, sort: 0 }],
})

const render = (view: string) => new Promise<string>((resolve) => {
  renderTableEmbed(JSON.stringify({ table: 'table', view }), resolve)
})

afterEach(resetEmbedSource)

it('loads each embedded view separately and reuses only that view cache', async () => {
  const fetch = vi.fn(async (_id: string, view?: string) => table(view ?? 'default'))
  setEmbedSource(fetch, () => null)
  const [a, b] = await Promise.all([render('first'), render('second')])
  expect(fetch.mock.calls).toEqual([['table', 'first'], ['table', 'second']])
  expect(a).toContain('first')
  expect(a).not.toContain('second')
  expect(b).toContain('second')
  await render('first')
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('invalidates all views of a table', async () => {
  const fetch = vi.fn(async (_id: string, view?: string) => table(view ?? 'default'))
  setEmbedSource(fetch, () => null)
  await Promise.all([render('first'), render('second')])
  invalidateEmbed('table')
  await Promise.all([render('first'), render('second')])
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('uses schema-only api.table(?records=0) + windowed api.queryTable(limit=50) by default without downloading 100k rows', async () => {
  resetEmbedSource()
  invalidateEmbed('big_tbl')
  const tableSpy = vi.spyOn(api, 'table').mockResolvedValue({
    id: 'big_tbl',
    repo_id: 'repo1',
    title: '百万人力台账',
    updated_at: 0,
    fields: [
      { id: 'f_name', name: '姓名', type: 'text', options: {}, sort: 0 },
      { id: 'f_total', name: '总计', type: 'formula', options: { expr: '1+1', precision: 2 }, sort: 1 },
    ],
    records: [],
    views: [{ id: 'v_grid', name: '主表', type: 'grid', config: {}, sort: 0 }],
  })
  const querySpy = vi.spyOn(api, 'queryTable').mockResolvedValue({
    total: 100_000,
    records: [{ id: 'r1', seq: 1, sort: 1, created_at: 0, updated_at: 0, data: { f_name: '张三' } }],
    computed: { r1: { f_total: 42.5 } },
  })

  try {
    const html = await new Promise<string>((resolve) => {
      renderTableEmbed(JSON.stringify({ table: 'big_tbl', view: 'v_grid' }), resolve)
    })
    expect(tableSpy).toHaveBeenCalledWith('big_tbl', { records: 0 })
    expect(querySpy).toHaveBeenCalledWith('big_tbl', { view_id: 'v_grid', limit: 50 })
    expect(html).toContain('张三')
    expect(html).toContain('42.50')
    expect(html).toContain('共 100000 条记录，显示前 50 条')
  } finally {
    tableSpy.mockRestore()
    querySpy.mockRestore()
    invalidateEmbed('big_tbl')
  }
})
