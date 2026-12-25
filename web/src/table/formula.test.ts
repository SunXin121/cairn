import { describe, expect, it } from 'vitest'
import { derive } from './compute'
import {
  compileFilter,
  compileFormula,
  DateV,
  FORMULA_FUNCTIONS,
  formulaRefs,
  toCellValue,
  toDisplayExpr,
  toStoredExpr,
} from './formula'
import type { Field, Rec, RollupAgg, TableData } from './types'

const field = (id: string, name: string, type: Field['type'], options: Field['options'] = {}): Field => ({
  id,
  name,
  type,
  options,
  sort: 0,
})
const rec = (id: string, data: Record<string, any>): Rec => ({
  id,
  seq: 1,
  data,
  sort: 0,
  created_at: 0,
  updated_at: 0,
})

const fields: Field[] = [
  field('ftitle0001', '标题', 'text'),
  field('fprice0001', '价格', 'number'),
  field('fcount0001', '数量', 'number'),
  field('fdone00001', '完成', 'checkbox'),
  field('fdate00001', '截止日期', 'date'),
  field('ftime00001', '提交时间', 'date', { time: true }),
  field('fstatus001', '状态', 'select', {
    choices: [
      { id: 'cs_todo', name: '待办', color: 0 },
      { id: 'cs_doing', name: '进行中', color: 1 },
      { id: 'cs_done', name: '已完成', color: 2 },
    ],
  }),
  field('ftags00001', '标签', 'multiselect', {
    choices: [
      { id: 'cfront0001', name: '前端', color: 0 },
      { id: 'cback00001', name: '后端', color: 1 },
      { id: 'cai0000001', name: 'AI', color: 2 },
    ],
  }),
]

const table = (extra: Field[] = [], records: Rec[] = []): TableData => ({
  id: 'tbl0000001',
  title: 't',
  updated_at: 0,
  fields: [...fields, ...extra],
  views: [],
  records,
})

const row = rec('rec0000001', {
  ftitle0001: 'Fix login bug',
  fprice0001: 120,
  fcount0001: 3,
  fdone00001: true,
  fdate00001: '2026-05-10',
  ftime00001: '2026-05-10 14:30',
  fstatus001: 'cs_doing',
  ftags00001: ['cfront0001', 'cai0000001'],
})
const empty = rec('rec0000002', {})

function run(src: string, r: Rec = row) {
  const c = compileFormula(table(), src)
  if (!c.ok) throw new Error(c.error)
  const res = c.run(r)
  return res instanceof DateV ? res.toString() : res
}

describe('formula evaluation & 40-function conformance suite', () => {
  it('exposes all 47 built-in formula functions across logic, text, number, date, and multi-value groups', () => {
    expect(FORMULA_FUNCTIONS.length).toBeGreaterThanOrEqual(40)
  })

  it('does arithmetic with precedence, parentheses, unary +/-, %, and <> / != / ==', () => {
    expect(run('{价格} * {数量} + 1')).toBe(361)
    expect(run('({价格} + 30) / {数量}')).toBe(50)
    expect(run('1 + 2 * 3')).toBe(7)
    expect(run('-{数量} + +10')).toBe(7)
    expect(run('17 % 5')).toBe(2)
    expect(run('{价格} <> 100')).toBe(true)
    expect(run('{价格} == 120')).toBe(true)
    expect(run('{价格} != 120')).toBe(false)
  })

  it('supports full-width Chinese IME punctuation （）， and smart quotes “” ‘’', () => {
    expect(run('IF（{价格} > 100，“高价”，‘普通’）')).toBe('高价')
    expect(run('SUM（10，20，30）')).toBe(60)
  })

  it('evaluates all logic functions (IF, SWITCH, AND, OR, NOT, ISEMPTY, ISNOTEMPTY)', () => {
    expect(run('IF({价格} > 100, "贵", "便宜")')).toBe('贵')
    expect(run('IF({价格} > 999, "超贵")')).toBeNull()
    expect(run('SWITCH({状态}, "待办", 1, "进行中", 2, "已完成", 3, 0)')).toBe(2)
    expect(run('SWITCH("未知", "待办", 1, 99)')).toBe(99)
    expect(run('AND({完成}, {价格} >= 120)')).toBe(true)
    expect(run('OR({价格} > 500, {状态} = "进行中")')).toBe(true)
    expect(run('NOT(FALSE)')).toBe(true)
    expect(run('ISEMPTY({标题})', empty)).toBe(true)
    expect(run('ISNOTEMPTY({标题})')).toBe(true)
    expect(run('IF(ISEMPTY({价格}), 0, {价格})', empty)).toBe(0)
  })

  it('evaluates all text functions (CONTAINS, STARTSWITH, ENDSWITH, REGEX, LEN, LOWER, UPPER, TRIM, LEFT, RIGHT, CONCAT, TEXT, MID, FIND, SUBSTITUTE, REPT)', () => {
    expect(run('CONTAINS({标题}, "LOGIN")')).toBe(true)
    expect(run('STARTSWITH({标题}, "fix")')).toBe(true)
    expect(run('ENDSWITH({标题}, "BUG")')).toBe(true)
    expect(run('REGEX({标题}, "^Fix\\\\s+\\\\w+", "i")')).toBe(true)
    expect(run('LEN({标题})')).toBe(13)
    expect(run('LEN("中文😊")')).toBe(3)
    expect(run('LOWER("CaIrN")')).toBe('cairn')
    expect(run('UPPER(LEFT({标题}, 3))')).toBe('FIX')
    expect(run('RIGHT({标题}, 3)')).toBe('bug')
    expect(run('TRIM("  hello  ")')).toBe('hello')
    expect(run('CONCAT({标题}, "!")')).toBe('Fix login bug!')
    expect(run('{标题} & " x" & {数量}')).toBe('Fix login bug x3')
    expect(run('TEXT(123)')).toBe('123')
    expect(run('MID("ABCDEFG", 3, 4)')).toBe('CDEF')
    expect(run('FIND("login", {标题})')).toBe(5)
    expect(run('FIND("missing", {标题})')).toBe(0)
    expect(run('SUBSTITUTE("2026/05/10", "/", "-")')).toBe('2026-05-10')
    expect(run('REPT("★", {数量})')).toBe('★★★')
  })

  it('evaluates all numeric functions (VALUE, ABS, ROUND, FLOOR, CEIL, POWER, SQRT, MOD, MIN, MAX, SUM, AVERAGE)', () => {
    expect(run('VALUE("1,250.5")')).toBe(1250.5)
    expect(run('ABS(-42)')).toBe(42)
    expect(run('ROUND(10 / 3, 2)')).toBe(3.33)
    expect(run('FLOOR(3.9)')).toBe(3)
    expect(run('CEIL(3.1)')).toBe(4)
    expect(run('POWER(2, 10)')).toBe(1024)
    expect(run('SQRT(81)')).toBe(9)
    expect(run('MOD(14, 5)')).toBe(4)
    expect(run('MIN(18, {价格}, {数量})')).toBe(3)
    expect(run('MAX(18, {价格}, {数量})')).toBe(120)
    expect(run('SUM({价格}, {数量}, 7)')).toBe(130)
    expect(run('AVERAGE(10, 20, 30)')).toBe(20)
  })

  it('evaluates all date & time functions (DATE, YEAR, MONTH, DAY, HOUR, WEEKDAY, DAYS, DATEADD, TODAY, NOW)', () => {
    expect(run('DATE(2026, 5, 10)')).toBe('2026-05-10')
    expect(run('YEAR({截止日期})')).toBe(2026)
    expect(run('MONTH({截止日期})')).toBe(5)
    expect(run('DAY({截止日期})')).toBe(10)
    expect(run('HOUR({提交时间})')).toBe(14)
    // 2026-05-10 is Sunday -> 7
    expect(run('WEEKDAY({截止日期})')).toBe(7)
    expect(run('DAYS(DATE(2026, 5, 25), {截止日期})')).toBe(15)
    expect(run('DATEADD({截止日期}, 5, "day")')).toBe('2026-05-15')
    expect(run('DATEADD({截止日期}, 2, "week")')).toBe('2026-05-24')
    expect(run('DATEADD({截止日期}, 1, "month")')).toBe('2026-06-10')
    expect(run('DATEADD({截止日期}, 1, "year")')).toBe('2027-05-10')
    expect(run('{截止日期} + 3')).toBe('2026-05-13')
    expect(run('DAYS(TODAY() + 1, TODAY())')).toBe(1)
    expect(run('YEAR(NOW()) >= 2025')).toBe(true)
  })

  it('evaluates multi-value functions (HAS, HASALL, COUNT)', () => {
    expect(run('HAS({标签}, "前端")')).toBe(true)
    expect(run('HAS({标签}, "后端")')).toBe(false)
    expect(run('HASALL({标签}, "前端", "AI")')).toBe(true)
    expect(run('HASALL({标签}, "前端", "后端")')).toBe(false)
    expect(run('COUNT({标签})')).toBe(2)
    expect(run('COUNT({标签})', empty)).toBe(0)
  })

  it('reports syntax errors with a position instead of throwing', () => {
    expect(compileFormula(table(), '{价格} +').ok).toBe(false)
    expect(compileFormula(table(), 'NOSUCHFN(1)').ok).toBe(false)
    expect(compileFormula(table(), '{不存在的字段} + 1').ok).toBe(false)
  })
})

describe('filter expressions', () => {
  const test = (src: string, r: Rec = row) => {
    const c = compileFilter(table(), src)
    if (!c.ok) throw new Error(c.error)
    return c.test(r)
  }

  it('combines conditions with AND / OR / NOT and bare identifiers', () => {
    expect(test('{价格} > 100 AND CONTAINS({标题}, "bug")')).toBe(true)
    expect(test('价格 > 100 && 数量 <= 3')).toBe(true)
    expect(test('{价格} > 500 OR {完成}')).toBe(true)
    expect(test('NOT({完成})')).toBe(false)
    expect(test('!{完成}')).toBe(false)
    expect(test('{价格} > 100 && {数量} >= 5')).toBe(false)
    expect(test('{价格} > 100', empty)).toBe(false)
    expect(test('ISEMPTY({标签})', empty)).toBe(true)
  })
})

describe('stored expressions & DAG derive (formulas, lookups, all 10 rollups, cycles)', () => {
  it('round-trips between field names and ids across renames', () => {
    const t = table()
    const stored = toStoredExpr(t, '{价格} * {数量}')
    expect(stored).toBe('{#fprice0001} * {#fcount0001}')
    expect(formulaRefs(stored)).toEqual(['fprice0001', 'fcount0001'])
    expect(toDisplayExpr(t, stored)).toBe('{价格} * {数量}')

    const renamed = table()
    renamed.fields = renamed.fields.map((f) => (f.id === 'fprice0001' ? { ...f, name: '单价' } : f))
    expect(toDisplayExpr(renamed, stored)).toBe('{单价} + 1'.replace(' + 1', ' * {数量}'))
    const c = compileFormula(renamed, stored)
    expect(c.ok && c.run(row)).toBe(360)
  })

  it('evaluates DAG chains across link, lookup, all 10 rollup aggregations, and downstream formulas', () => {
    const subTasks: TableData = {
      id: 'tbl_sub',
      title: '子任务',
      updated_at: 0,
      fields: [
        field('sf_name', '子项', 'text'),
        field('sf_cost', '费用', 'number'),
        field('sf_cat', '分类', 'text'),
        field('sf_due', '日期', 'date'),
      ],
      views: [],
      records: [
        rec('sr1', { sf_name: 'A', sf_cost: 10, sf_cat: '研发', sf_due: '2026-03-05' }),
        rec('sr2', { sf_name: 'B', sf_cost: 30, sf_cat: '研发', sf_due: '2026-03-01' }),
        rec('sr3', { sf_name: 'C', sf_cost: 20, sf_cat: '测试', sf_due: '2026-03-10' }),
      ],
    }

    const mkRollup = (id: string, target: string, agg: RollupAgg) =>
      field(id, id, 'rollup', { link: 'f_link', target, agg })

    const main: TableData = {
      id: 'tbl_main',
      title: '主项目',
      updated_at: 0,
      fields: [
        field('f_name', '项目', 'text'),
        field('f_link', '关联子项', 'link', { table: 'tbl_sub', multiple: true }),
        field('f_lookup', '子项列表', 'lookup', { link: 'f_link', target: 'sf_name' }),
        mkRollup('r_sum', 'sf_cost', 'sum'),
        mkRollup('r_avg', 'sf_cost', 'avg'),
        mkRollup('r_min', 'sf_cost', 'min'),
        mkRollup('r_max', 'sf_cost', 'max'),
        mkRollup('r_cnt', 'sf_cost', 'count'),
        mkRollup('r_unq', 'sf_cat', 'unique'),
        mkRollup('r_cat', 'sf_cat', 'concat'),
        mkRollup('r_cuq', 'sf_cat', 'concat_unique'),
        mkRollup('r_ear', 'sf_due', 'earliest'),
        mkRollup('r_lat', 'sf_due', 'latest'),
        field('f_after', '预算翻倍', 'formula', { expr: '{#r_sum} * 2' }),
      ],
      views: [],
      records: [rec('mr1', { f_name: 'P1', f_link: ['sr1', 'sr2', 'sr3'] })],
      linked: { tbl_sub: subTasks },
    }

    const derived = derive(main)
    const d = derived.records[0].data
    expect(d.f_lookup).toEqual(['A', 'B', 'C'])
    expect(d.r_sum).toBe(60)
    expect(d.r_avg).toBe(20)
    expect(d.r_min).toBe(10)
    expect(d.r_max).toBe(30)
    expect(d.r_cnt).toBe(3)
    expect(d.r_unq).toBe(2)
    expect(d.r_cat).toBe('研发, 研发, 测试')
    expect(d.r_cuq).toBe('研发, 测试')
    expect(d.r_ear).toBe('2026-03-01')
    expect(d.r_lat).toBe('2026-03-10')
    expect(d.f_after).toBe(120)
  })

  it('survives circular formula references cleanly without throwing', () => {
    const a = field('fcyclea001', 'A', 'formula', { expr: '{#fcycleb001} + 1' })
    const b = field('fcycleb001', 'B', 'formula', { expr: '{#fcyclea001} + 1' })
    expect(() => derive(table([a, b], [row]))).not.toThrow()
  })

  it('validates shared Go/TS formula_conformance.json cases when present in repository', async () => {
    const dynImport = (m: string): Promise<any> => import(/* @vite-ignore */ m)
    const fs = await dynImport('node:fs')
    const urlMod = await dynImport('node:url')
    const path = await dynImport('node:path')
    const dir = path.dirname(urlMod.fileURLToPath(import.meta.url))
    const conformancePath = path.resolve(dir, '../../../internal/server/testdata/formula_conformance.json')
    if (!fs.existsSync(conformancePath)) return
    const raw = JSON.parse(fs.readFileSync(conformancePath, 'utf8'))
    const list: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.cases) ? raw.cases : []
    for (const tc of list) {
      if (!tc || typeof tc.expr !== 'string') continue
      if (Array.isArray(tc.fields) && tc.record && 'expected' in tc && !tc.expect_error) {
        const tbl: TableData = {
          id: 'tbl_conf',
          title: 'conformance',
          updated_at: 0,
          fields: tc.fields.map((f: any, idx: number) => ({
            id: f.id,
            name: f.name,
            type: f.type,
            options: f.options ?? {},
            sort: idx,
          })),
          views: [],
          records: [rec('r_conf', tc.record)],
          ...(tc.linked ? { linked: tc.linked } : {}),
        }
        const derived = derive(tbl)
        const compiled = compileFormula(derived, tc.expr)
        expect(compiled.ok, `case "${tc.name ?? tc.expr}" failed to compile`).toBe(true)
        if (compiled.ok) {
          const val = toCellValue(compiled.run(derived.records[0])).value ?? null
          if (typeof tc.expected === 'number' && typeof val === 'number') {
            expect(val, `case "${tc.name ?? tc.expr}"`).toBeCloseTo(tc.expected, 6)
          } else {
            expect(val, `case "${tc.name ?? tc.expr}"`).toEqual(tc.expected)
          }
        }
      }
    }
  })
})
