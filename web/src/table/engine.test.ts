import { describe, expect, it } from 'vitest'
import { derive } from './compute'
import {
  choiceCollector,
  countViewRecords,
  defaultSummaryKind,
  groupPaths,
  groupRows,
  makeMatcher,
  parseCSV,
  parseText,
  SelectionStatsAccumulator,
  sortRecords,
  summarize,
  summarizeParts,
  summarizeSelection,
  summaryKinds,
  toCSV,
  viewRecords,
  visibleFields,
} from './engine'
import type { Field, Rec, TableData, View } from './types'

const field = (id: string, type: Field['type'] = 'text'): Field => ({ id, name: id, type, sort: 0, options: {} })
const rec = (id: string, data: Rec['data']): Rec => ({ id, data, seq: 1, sort: 0, created_at: 0, updated_at: 0 })
const table = (fields: Field[], records: Rec[]): TableData => ({ id: 't', title: '', updated_at: 0, fields, records, views: [] })
const view = (config: View['config']): View => ({ id: 'v', name: '', type: 'grid', sort: 0, config })

describe('table engine regressions', () => {
  it('keeps the primary field visible and first despite hidden and ordering settings', () => {
    const t = table([field('title'), field('a'), field('b'), field('c')], [])
    expect(visibleFields(t, view({ order: ['c', 'title', 'b'], hidden: ['title', 'b'] })).map((f) => f.id)).toEqual(['title', 'c', 'a'])
  })

  it('sorts stably, keeps empty cells last in both directions and leaves input untouched', () => {
    const rows = [rec('empty', {}), rec('zero', { n: 0 }), rec('a', { n: 2 }), rec('b', { n: 2 })]
    const t = table([field('n', 'number')], rows)
    expect(sortRecords(t, rows, [{ field: 'n' }]).map((r) => r.id)).toEqual(['zero', 'a', 'b', 'empty'])
    expect(sortRecords(t, rows, [{ field: 'n', desc: true }]).map((r) => r.id)).toEqual(['a', 'b', 'zero', 'empty'])
    expect(rows.map((r) => r.id)).toEqual(['empty', 'zero', 'a', 'b'])
  })

  it('ignores invalid filters, uses percentage units and retains sticky edited records', () => {
    const t = table([field('p', 'progress')], [rec('low', { p: 0.25 }), rec('high', { p: 0.8 })])
    const v = view({ filter: { conj: 'and', conds: [
      { id: '1', field: 'p', op: 'gte', value: 50 },
      { id: '2', field: 'deleted', op: 'is', value: 'x' },
      { id: '3', field: '', op: 'expr', value: 'BROKEN(' },
    ] } })
    expect(t.records.filter(makeMatcher(t, v)).map((r) => r.id)).toEqual(['high'])
    expect(viewRecords(t, v, new Set(['low'])).map((r) => r.id)).toEqual(['low', 'high'])
    expect(makeMatcher(t, view({ filter: { conj: 'or', conds: [] } }))(t.records[0])).toBe(true)
  })

  it('collapses nested groups while keeping correct counts and stable group paths', () => {
    const t = table([field('team'), field('state')], [rec('a', { team: 'A', state: 'open' }), rec('b', { team: 'A', state: 'done' }), rec('c', { team: 'B', state: 'open' })])
    const rules = [{ field: 'team' }, { field: 'state' }]
    const paths = groupPaths(t, t.records[0], rules)
    expect(paths).toEqual(['/team:A', '/team:A/state:open'])
    const rows = groupRows(t, t.records, rules, new Set([paths[0]]))
    expect(rows[0]).toMatchObject({ kind: 'group', count: 2, collapsed: true, path: '/team:A' })
    expect(rows.filter((r) => r.kind === 'record').map((r) => r.rec.id)).toEqual(['c'])
  })

  it('counts numeric zero as filled and excludes missing values from averages', () => {
    const f = field('n', 'number')
    const rows = [rec('a', { n: 0 }), rec('b', { n: 4 }), rec('c', {})]
    expect(summarize(f, 'filled', rows)).toMatch(/ 2$/)
    expect(summarize(f, 'avg', rows)).toMatch(/ 2\.00$/)
    expect(summarize(f, 'sum', rows)).toMatch(/ 4$/)
  })

  it('round trips CSV quotes, commas, multiline cells and boundary whitespace, and reads TSV', () => {
    const rows = [['标题', '描述'], ['a,b', 'say "hi"\nnext'], [' spaced ', '']]
    expect(parseCSV(toCSV(rows))).toEqual(rows)
    expect(parseCSV('\uFEFFa\tb\r\n1\t2\r\n')).toEqual([['a', 'b'], ['1', '2']])
  })

  it('reuses choices case-insensitively and deduplicates pasted multiselect values', () => {
    const f: Field = { ...field('tags', 'multiselect'), options: { choices: [{ id: 'known', name: 'Known', color: 0 }] } }
    const collector = choiceCollector([f])
    const ids = parseText(f, 'known, New;new', collector.resolve)
    expect(ids).toHaveLength(2)
    expect(ids[0]).toBe('known')
    expect(collector.added.get('tags')).toHaveLength(1)
    expect(parseText(field('p', 'progress'), '50%', collector.resolve)).toBe(0.5)
    expect(parseText(field('n', 'number'), '$1,234.50', collector.resolve)).toBe(1234.5)
  })

  it('supports numeric formula summaries, checkbox ratios, group subtotals and selection metrics', () => {
    const price: Field = { ...field('price', 'number'), options: { precision: 0, thousands: true } }
    const qty = field('qty', 'number')
    const total: Field = { ...field('total', 'formula'), options: { expr: '{#price} * {#qty}', precision: 0, thousands: true } }
    const done = field('done', 'checkbox')
    const big: Field = { ...field('big', 'formula'), options: { expr: '{#price} >= 1000' } }
    const dept = field('dept', 'text')
    const derived = derive(
      table(
        [field('title'), dept, price, qty, total, done, big],
        [
          rec('r1', { title: 'A', dept: '研发', price: 1200, qty: 2, done: true }),
          rec('r2', { title: 'B', dept: '研发', price: 300, qty: 3, done: false }),
          rec('r3', { title: 'C', dept: '市场', price: 1500, qty: 1, done: true }),
          rec('r4', { title: 'D', dept: '市场', price: 500, qty: 1 }),
        ],
      ),
    )

    const totalField = derived.fields.find((f) => f.id === 'total')!
    const doneField = derived.fields.find((f) => f.id === 'done')!
    const bigField = derived.fields.find((f) => f.id === 'big')!
    const priceField = derived.fields.find((f) => f.id === 'price')!

    // Numeric formula exposes numeric summary kinds and formats sums/averages
    expect(summaryKinds(totalField).map((k) => k.kind)).toEqual(expect.arrayContaining(['sum', 'avg', 'min', 'max']))
    expect(defaultSummaryKind(totalField)).toBe('sum')
    expect(summarize(totalField, 'sum', derived.records)).toBe('求和 5,300')
    expect(summarize(totalField, 'avg', derived.records)).toBe('平均值 1,325.00')

    // Checkbox & boolean formula ratios
    expect(summaryKinds(doneField).map((k) => k.kind)).toEqual(['none', 'count', 'checked', 'empty', 'percent_checked', 'percent_unchecked'])
    expect(defaultSummaryKind(doneField)).toBe('percent_checked')
    expect(summarize(doneField, 'percent_checked', derived.records)).toBe('已勾选占比 50%')
    expect(summarize(doneField, 'percent_unchecked', derived.records)).toBe('未勾选占比 50%')
    expect(summaryKinds(bigField).map((k) => k.kind)).toContain('percent_checked')
    expect(summarize(bigField, 'percent_checked', derived.records)).toBe('已勾选占比 50%')

    // Group rows retain full record slices even when collapsed for per-group subtotals
    const sorted = sortRecords(derived, derived.records, [{ field: 'dept' }])
    const grouped = groupRows(derived, sorted, [{ field: 'dept' }], new Set(['/dept:研发', '/dept:市场']))
    expect(grouped).toHaveLength(2)
    const byKey = new Map(grouped.filter((g) => g.kind === 'group').map((g) => [g.key, g]))
    expect(summarizeParts(totalField, 'sum', byKey.get('研发')!.records)).toEqual({ label: '求和', value: '3,300' })
    expect(summarizeParts(totalField, 'sum', byKey.get('市场')!.records)).toEqual({ label: '求和', value: '2,000' })

    // Selection summary: <2 cells returns empty; numeric, checkbox and text ranges compute expected stats
    expect(summarizeSelection([{ rec: derived.records[0], field: totalField }])).toEqual([])
    expect(
      summarizeSelection([
        { rec: derived.records[0], field: totalField },
        { rec: derived.records[1], field: totalField },
        { rec: derived.records[2], field: totalField },
      ]),
    ).toEqual([
      { label: '计数', value: '3' },
      { label: '求和', value: '4,800' },
      { label: '平均值', value: '1,600.00' },
      { label: '最小值', value: '900' },
      { label: '最大值', value: '2,400' },
    ])
    expect(
      summarizeSelection([
        { rec: derived.records[0], field: priceField },
        { rec: derived.records[0], field: qty },
      ]),
    ).toEqual([
      { label: '计数', value: '2' },
      { label: '求和', value: '1,202' },
      { label: '平均值', value: '601' },
      { label: '最小值', value: '2' },
      { label: '最大值', value: '1,200' },
    ])
    expect(
      summarizeSelection(derived.records.slice(0, 3).map((r) => ({ rec: r, field: doneField }))),
    ).toEqual([
      { label: '计数', value: '3' },
      { label: '已勾选', value: '2' },
      { label: '已勾选占比', value: '66.7%' },
    ])

    // Streaming SelectionStatsAccumulator matches summarizeSelection without allocating cell pairs
    const acc = new SelectionStatsAccumulator()
    for (const r of derived.records.slice(0, 3)) acc.add(r, totalField)
    expect(acc.finish()).toEqual(
      summarizeSelection([
        { rec: derived.records[0], field: totalField },
        { rec: derived.records[1], field: totalField },
        { rec: derived.records[2], field: totalField },
      ]),
    )
  })

  it('resolves 10,000 link titles and 5,000 dynamic select choices in O(N) and counts filtered rows without sorting', () => {
    const titles = new Map<string, string>()
    for (let i = 0; i < 10_000; i++) titles.set(`id_${i}`, `Target Record ${i}`)
    const linkField: Field = { ...field('lnk', 'link'), rt: { titles } }
    const selectField: Field = { ...field('sel', 'select'), options: { choices: [] } }
    const col = choiceCollector([selectField])

    const t0 = performance.now()
    for (let i = 0; i < 10_000; i++) {
      const res = parseText(linkField, `Target Record ${9999 - i}`, col.resolve)
      if (i === 0) expect(res).toEqual(['id_9999'])
    }
    for (let i = 0; i < 5_000; i++) {
      parseText(selectField, `Option ${i % 2500}`, col.resolve)
    }
    expect(performance.now() - t0).toBeLessThan(300)
    expect(col.added.get('sel')).toHaveLength(2500)

    const sample = table(
      [field('name'), field('score', 'number')],
      Array.from({ length: 200 }, (_, i) => rec(`r${i}`, { name: `Row ${i}`, score: i })),
    )
    const filteredView = view({
      filter: { conj: 'and', conds: [{ id: 'c1', field: 'score', op: 'gte', value: 150 }] },
      sorts: [{ field: 'name', desc: true }],
    })
    expect(countViewRecords(sample, filteredView, new Set(['r0']))).toBe(51)
  })
})
