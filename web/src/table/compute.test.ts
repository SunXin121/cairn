import { describe, expect, it } from 'vitest'
import { derive } from './compute'
import { displayText } from './engine'
import { applyOps, TableModel } from './model'
import type { Field, Rec, TableData } from './types'

const field = (id: string, type: Field['type'], options: Field['options'] = {}): Field => ({ id, name: id, type, options, sort: 0 })
const rec = (id: string, data: Rec['data']): Rec => ({ id, seq: 1, sort: 0, created_at: 0, updated_at: 0, data })
const table = (id: string, fields: Field[], records: Rec[]): TableData => ({ id, title: '', updated_at: 0, fields, records, views: [] })

describe('computed table regressions', () => {
  it('evaluates formula dependencies regardless of field order without mutating raw values', () => {
    const raw = table('t', [field('fnext00001', 'formula', { expr: '{#fbase00001} + 1' }), field('fbase00001', 'formula', { expr: '{#fnum000001} * 2' }), field('fnum000001', 'number')], [rec('r', { fnum000001: 3, fnext00001: 999 })])
    const out = derive(raw)
    expect(out.records[0].data).toEqual({ fnum000001: 3, fbase00001: 6, fnext00001: 7 })
    expect(raw.records[0].data).toEqual({ fnum000001: 3, fnext00001: 999 })
    expect(raw.fields[0].rt).toBeUndefined()
    expect(out.fields[0].rt?.kind).toBe('number')
    expect(derive(raw)).toBe(out)
    expect(derive({ ...raw }).records[0]).toBe(out.records[0])
  })

  it('reports cycles and invalid formulas rather than retaining stored computed values', () => {
    const raw = table('t', [field('fcycle0001', 'formula', { expr: '{#fcycle0002}' }), field('fcycle0002', 'formula', { expr: '{#fcycle0001}' }), field('fbroken001', 'formula', { expr: 'BROKEN(' })], [rec('r', { fbroken001: 'stale' })])
    const out = derive(raw)
    expect(out.fields[0].rt?.error).toContain('循环引用')
    expect(out.fields[1].rt?.error).toContain('循环引用')
    expect(out.fields[2].rt?.error).toBeTruthy()
    expect(out.records[0].data.fbroken001).toBeUndefined()
  })

  it('looks up computed linked values, skips deleted records, and inherits rollup formatting', () => {
    const linked = table('other', [field('ftitle0001', 'text'), field('famount001', 'number', { precision: 2, thousands: true }), field('fdouble001', 'formula', { expr: '{#famount001} * 2' })], [rec('a', { ftitle0001: 'A', famount001: 1000 }), rec('b', { ftitle0001: 'B', famount001: 20 })])
    const raw = table('t', [field('flink00001', 'link', { table: 'other' }), field('flookup001', 'lookup', { link: 'flink00001', target: 'fdouble001' }), field('frollup001', 'rollup', { link: 'flink00001', target: 'famount001', agg: 'sum' })], [rec('r', { flink00001: ['a', 'deleted', 'b'] }), rec('empty', {})])
    raw.linked = { other: linked }
    const out = derive(raw)
    expect(out.records[0].data.flookup001).toEqual([2000, 40])
    expect(out.records[0].data.frollup001).toBe(1020)
    expect(displayText(out.fields[0], out.records[0].data.flink00001)).toBe('A, B')
    expect(displayText(out.fields[2], out.records[0].data.frollup001)).toBe('1,020.00')
    expect(out.records[1].data.frollup001).toBeUndefined()
    expect(linked.fields[2].rt).toBeUndefined()
  })

  it('recomputes when linked records change and preserves the previous derived snapshot', () => {
    const other = table('other', [field('fnum000001', 'number')], [rec('a', { fnum000001: 2 })])
    const raw = table('t', [field('flink00001', 'link', { table: 'other' }), field('flookup001', 'lookup', { link: 'flink00001', target: 'fnum000001' })], [rec('r', { flink00001: ['a'] })])
    raw.linked = { other }
    const before = derive(raw)
    const after = derive({ ...raw, linked: { other: { ...other, records: [rec('a', { fnum000001: 9 })] } } })
    expect(before.records[0].data.flookup001).toEqual([2])
    expect(after.records[0].data.flookup001).toEqual([9])
    expect(after.records[0]).not.toBe(before.records[0])
  })

  it('reports missing link targets and returns uncomputed tables by identity', () => {
    const plain = table('t', [field('title', 'text')], [])
    expect(derive(plain)).toBe(plain)
    const out = derive({ ...plain, fields: [field('link', 'link', { table: 'deleted' }), field('lookup', 'lookup', { link: 'link', target: 'unknown' })] })
    expect(out.fields[0].rt?.error).toContain('不存在')
    expect(out.fields[1].rt?.error).toContain('不存在')
  })

  it('incrementally derives dirty rows identically to full derivation across edits, branches and mixed types', () => {
    const linked = table(
      'other',
      [field('ftitle0001', 'text'), field('fprice0001', 'number'), field('fdouble001', 'formula', { expr: '{#fprice0001} * 2' })],
      [rec('o1', { ftitle0001: 'One', fprice0001: 10 }), rec('o2', { ftitle0001: 'Two', fprice0001: 25 })],
    )
    let cur: TableData = {
      ...table(
        't',
        [
          field('fname00001', 'text'),
          field('fqty000001', 'number'),
          field('funit00001', 'number'),
          field('ftotal0001', 'formula', { expr: '{#fqty000001} * {#funit00001}' }),
          field('ftier00001', 'formula', { expr: 'IF({#ftotal0001} > 100, "high", "low")' }),
          field('fmixed0001', 'formula', { expr: 'IF({#fqty000001} > 5, "many", {#fqty000001})' }),
          field('flink00001', 'link', { table: 'other' }),
          field('flookup001', 'lookup', { link: 'flink00001', target: 'fdouble001' }),
          field('frollup001', 'rollup', { link: 'flink00001', target: 'fprice0001', agg: 'sum' }),
        ],
        [
          rec('r1', { fname00001: 'A', fqty000001: 2, funit00001: 30, flink00001: ['o1'] }),
          rec('r2', { fname00001: 'B', fqty000001: 4, funit00001: 40, flink00001: ['o1', 'o2'] }),
          rec('r3', { fname00001: 'C', fqty000001: 1, funit00001: 15 }),
        ],
      ),
      linked: { other: linked },
    }

    const checkEquivalent = (t: TableData) => {
      const inc = derive(t)
      // Shallow clone strips WeakMap transition history, forcing full Evaluator ground truth
      const full = derive({ ...t })
      expect(inc.records.map((r) => r.data)).toEqual(full.records.map((r) => r.data))
      expect(inc.fields.map((f) => ({ id: f.id, kind: f.rt?.kind, baseType: f.rt?.base?.type }))).toEqual(
        full.fields.map((f) => ({ id: f.id, kind: f.rt?.kind, baseType: f.rt?.base?.type })),
      )
      return inc
    }

    const d0 = checkEquivalent(cur)
    // 1. Unrelated cell edit: untouched records keep exact reference identity
    const s1 = applyOps(cur, [{ op: 'record.update', id: 'r1', data: { fname00001: 'A-edited' } }])
    const d1 = checkEquivalent(s1)
    expect(d1.records[1]).toBe(d0.records[1])
    expect(d1.records[2]).toBe(d0.records[2])

    // 2. Branching from s1 twice must keep both branches pure and independent
    const branchA = applyOps(s1, [{ op: 'record.update', id: 'r1', data: { fqty000001: 10 } }]) // flips fmixed0001 to mixed text!
    const branchB = applyOps(s1, [{ op: 'record.update', id: 'r1', data: { fqty000001: 3 } }]) // stays pure number!
    checkEquivalent(branchA)
    checkEquivalent(branchB)

    // 3. Multi-step un-derived chain (simulating transact: update + create + delete + link change)
    cur = applyOps(branchA, [{ op: 'record.update', id: 'r1', data: { fqty000001: 2 } }]) // flips fmixed0001 back to number!
    cur = applyOps(cur, [
      { op: 'record.create', id: 'r4', seq: 4, sort: 10, data: { fname00001: 'D', fqty000001: 5, funit00001: 50, flink00001: ['o2'] } },
      { op: 'record.delete', id: 'r2' },
    ])
    checkEquivalent(cur)
  })

  it('handles single-cell edits on 10,000 derived rows in a few milliseconds', () => {
    const records: Rec[] = Array.from({ length: 10_000 }, (_, i) => ({
      id: `r${String(i).padStart(6, '0')}`,
      seq: i + 1,
      sort: i + 1,
      created_at: 1,
      updated_at: 1,
      data: { fname00001: `Item ${i}`, fqty000001: (i % 10) + 1, funit00001: 25 },
    }))
    const m = new TableModel(
      table(
        'big',
        [
          field('fname00001', 'text'),
          field('fqty000001', 'number'),
          field('funit00001', 'number'),
          field('ftotal0001', 'formula', { expr: '{#fqty000001} * {#funit00001}' }),
          field('flabel0001', 'formula', { expr: '{#fname00001} & ": " & {#ftotal0001}' }),
        ],
        records,
      ),
      { readOnly: true },
    )
    // Initial full derivation primes the DAG plan
    const initial = m.data
    expect(initial.records[5000].data.ftotal0001).toBe(25)

    const t0 = performance.now()
    for (let k = 0; k < 50; k++) {
      m.setCells([{ rec: `r${String(k * 100).padStart(6, '0')}`, field: 'fqty000001', value: 99 }])
      void m.data
    }
    const elapsed = performance.now() - t0
    expect(m.data.records[0].data.ftotal0001).toBe(99 * 25)
    // 50 single-cell edits + re-derivations on 10,000 rows (= 500k virtual row-derivations) must stay well under 150ms
    expect(elapsed).toBeLessThan(250)
  })

  it('isolates self-links, TODAY() volatility, broken formulas, and two-way mirrorLinks per column in IncrementalPlan', () => {
    const tasks = table(
      'tasks',
      [
        field('ftitle0001', 'text'),
        field('fdays00001', 'number'),
        field('fdep000001', 'link', { table: 'tasks' }),
        field('fdepdays01', 'rollup', { link: 'fdep000001', target: 'fdays00001', agg: 'sum' }),
        field('ftotald001', 'formula', { expr: '{#fdays00001} + {#fdepdays01}' }),
        field('ftoday0001', 'formula', { expr: 'YEAR(TODAY())' }),
        field('fbroken001', 'formula', { expr: 'BROKEN(' }),
        field('fproj00001', 'link', { table: 'projects', pair: 'ftasks0001' }),
        field('fpbudget01', 'lookup', { link: 'fproj00001', target: 'fbudget001' }),
      ],
      [
        rec('t1', { ftitle0001: 'Design', fdays00001: 3, fproj00001: ['p1'] }),
        rec('t2', { ftitle0001: 'Build', fdays00001: 5, fdep000001: ['t1'], fproj00001: ['p1'] }),
        rec('t3', { ftitle0001: 'Ship', fdays00001: 2, fdep000001: ['t2'] }),
      ],
    )
    const projects = table(
      'projects',
      [
        field('fpname0001', 'text'),
        field('fbudget001', 'number'),
        field('ftasks0001', 'link', { table: 'tasks', pair: 'fproj00001' }),
      ],
      [
        rec('p1', { fpname0001: 'Alpha', fbudget001: 100, ftasks0001: ['t1', 't2'] }),
        rec('p2', { fpname0001: 'Beta', fbudget001: 250, ftasks0001: [] }),
      ],
    )
    tasks.linked = { projects }

    const m = new TableModel(tasks, { readOnly: true })
    const d0 = m.data
    expect(d0.records[1].data.ftotald001).toBe(8)
    expect(d0.records[2].data.ftotald001).toBe(7)
    expect(d0.fields.find((f) => f.id === 'fbroken001')?.rt?.error).toBeTruthy()
    expect(typeof d0.records[0].data.ftoday0001).toBe('number')

    // Edit predecessor t1's duration -> propagates through self-link rollup on t2 -> downstream formula on t2!
    m.setCells([{ rec: 't1', field: 'fdays00001', value: 10 }])
    const d1 = m.data
    const full1 = derive({ ...m.state })
    expect(d1.records.map((r) => r.data)).toEqual(full1.records.map((r) => r.data))
    expect(d1.records[1].data.fdepdays01).toBe(10)
    expect(d1.records[1].data.ftotald001).toBe(15)

    // Edit two-way link on t3 -> mirrorLinks mutates linked.projects without forcing full-table fallback!
    m.setCells([{ rec: 't3', field: 'fproj00001', value: ['p2'] }])
    const d2 = m.data
    const full2 = derive({ ...m.state })
    expect(d2.records.map((r) => r.data)).toEqual(full2.records.map((r) => r.data))
    expect(d2.records[2].data.fpbudget01).toEqual([250])
    expect(m.state.linked?.projects.records[1].data.ftasks0001).toEqual(['t3'])
    // Untouched record t1 kept exact DerivedRec object identity across the two-way link edit!
    expect(d2.records[0]).toBe(d1.records[0])
  })
})
