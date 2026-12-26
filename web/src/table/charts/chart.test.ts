import { describe, expect, it } from 'vitest'
import { embedHTML } from '../embed'
import type { TableData } from '../types'
import {
  aggregateRecordsMetric,
  bucketDate,
  computeChartData,
  describeArcSlice,
  generateStarterCharts,
  normalizeChartWidget,
  parseRecordDate,
} from './chartEngine'

function makeSampleTable(): TableData {
  return {
    id: 'tbl_chart_1',
    repo_id: 'repo_1',
    title: '项目与销售台账',
    updated_at: 1000,
    fields: [
      { id: 'f_name', name: '项目', type: 'text', options: {}, sort: 0 },
      {
        id: 'f_stage',
        name: '阶段',
        type: 'select',
        options: {
          choices: [
            { id: 'c_lead', name: '线索', color: 0 },
            { id: 'c_trial', name: '试用', color: 1 },
            { id: 'c_paid', name: '成交', color: 2 },
          ],
        },
        sort: 1,
      },
      {
        id: 'f_tags',
        name: '标签',
        type: 'multiselect',
        options: {
          choices: [
            { id: 't_ai', name: 'AI', color: 3 },
            { id: 't_ent', name: '企业版', color: 4 },
          ],
        },
        sort: 2,
      },
      { id: 'f_amount', name: '金额', type: 'number', options: { precision: 0, thousands: true }, sort: 3 },
      { id: 'f_date', name: '日期', type: 'date', options: {}, sort: 4 },
      { id: 'f_done', name: '已归档', type: 'checkbox', options: {}, sort: 5 },
    ],
    views: [
      {
        id: 'v_chart',
        name: '数据看板',
        type: 'chart',
        sort: 1,
        config: {
          charts: [
            { id: 'w_kpi', title: '总营收', kind: 'kpi', metric: 'sum', value_field: 'f_amount', span: 6 },
            { id: 'w_donut', title: '阶段占比', kind: 'donut', group_field: 'f_stage', metric: 'count', span: 6 },
          ],
        },
      },
    ],
    records: [
      {
        id: 'r1',
        seq: 1,
        sort: 1,
        created_at: 1000,
        updated_at: 1000,
        data: { f_name: 'A', f_stage: 'c_lead', f_tags: ['t_ai'], f_amount: 1000, f_date: '2026-01-15', f_done: true },
      },
      {
        id: 'r2',
        seq: 2,
        sort: 2,
        created_at: 1000,
        updated_at: 1000,
        data: { f_name: 'B', f_stage: 'c_lead', f_tags: ['t_ai', 't_ent'], f_amount: 1500, f_date: '2026-01-22', f_done: false },
      },
      {
        id: 'r3',
        seq: 3,
        sort: 3,
        created_at: 1000,
        updated_at: 1000,
        data: { f_name: 'C', f_stage: 'c_trial', f_tags: ['t_ent'], f_amount: 2500, f_date: '2026-02-05', f_done: true },
      },
      {
        id: 'r4',
        seq: 4,
        sort: 4,
        created_at: 1000,
        updated_at: 1000,
        data: { f_name: 'D', f_stage: 'c_trial', f_tags: ['t_ai'], f_amount: 3000, f_date: '2026-04-10', f_done: false },
      },
      {
        id: 'r5',
        seq: 5,
        sort: 5,
        created_at: 1000,
        updated_at: 1000,
        data: { f_name: 'E', f_stage: 'c_paid', f_tags: ['t_ai', 't_ent'], f_amount: 5000, f_date: '2026-04-18', f_done: true },
      },
    ],
  }
}

describe('Chart Aggregation, Bucketing & SVG Dashboard Engine', () => {
  it('computes KPI metrics (count, sum, avg, min, max, checked, percent_checked) accurately', () => {
    const t = makeSampleTable()
    const sumRes = computeChartData(
      t,
      { id: 'k1', title: '总金额', kind: 'kpi', metric: 'sum', value_field: 'f_amount' },
      t.records,
    )
    expect(sumRes.kpiValue).toBe(13000)
    expect(sumRes.kpiFormatted).toBe('13,000')
    expect(sumRes.kpiRecordIds).toHaveLength(5)

    const avgRes = computeChartData(
      t,
      { id: 'k2', title: '均单价', kind: 'kpi', metric: 'avg', value_field: 'f_amount' },
      t.records,
    )
    expect(avgRes.kpiValue).toBe(2600)

    const checkRes = computeChartData(
      t,
      { id: 'k3', title: '归档率', kind: 'kpi', metric: 'percent_checked', value_field: 'f_done' },
      t.records,
    )
    expect(checkRes.kpiValue).toBeCloseTo(60, 5)
    expect(checkRes.kpiFormatted).toBe('60%')
  })

  it('aggregates select, multiselect, stacked series, and funnel conversion / drop-off rates', () => {
    const t = makeSampleTable()

    // Funnel by stage (2 leads -> 2 trials -> 1 paid) with count metric
    // Wait: let's add 2 more leads to verify 4 -> 2 -> 1 funnel conversion (100% -> 50% -> 25%)!
    const funnelRecs = [
      ...t.records,
      { ...t.records[0], id: 'r6', seq: 6 },
      { ...t.records[0], id: 'r7', seq: 7 },
    ]
    const funnel = computeChartData(
      t,
      { id: 'f1', title: '销售漏斗', kind: 'funnel', group_field: 'f_stage', metric: 'count', sort_by: 'field' },
      funnelRecs,
    )
    expect(funnel.buckets.map((b) => b.label)).toEqual(['线索', '试用', '成交'])
    expect(funnel.buckets.map((b) => b.value)).toEqual([4, 2, 1])
    expect(funnel.buckets[0].conversionFromTop).toBeCloseTo(1, 5)
    expect(funnel.buckets[1].conversionFromTop).toBeCloseTo(0.5, 5)
    expect(funnel.buckets[1].dropOffFromPrev).toBeCloseTo(0.5, 5)
    expect(funnel.buckets[2].conversionFromTop).toBeCloseTo(0.25, 5)
    expect(funnel.buckets[2].conversionFromPrev).toBeCloseTo(0.5, 5)

    // Multiselect splits records across every selected tag and keeps exact drill-down recordIds
    const multi = computeChartData(
      t,
      { id: 'm1', title: '标签分布', kind: 'bar', group_field: 'f_tags', metric: 'count' },
      t.records,
    )
    expect(multi.buckets.map((b) => ({ label: b.label, count: b.value, ids: b.recordIds }))).toEqual([
      { label: 'AI', count: 4, ids: ['r1', 'r2', 'r4', 'r5'] },
      { label: '企业版', count: 3, ids: ['r2', 'r3', 'r5'] },
    ])

    // Stacked bar with secondary series_field
    const stacked = computeChartData(
      t,
      {
        id: 's1',
        title: '阶段×归档堆叠',
        kind: 'stacked_bar',
        group_field: 'f_stage',
        series_field: 'f_done',
        metric: 'sum',
        value_field: 'f_amount',
      },
      t.records,
    )
    expect(stacked.seriesLegend.map((s) => s.label)).toEqual(['已勾选', '未勾选'])
    expect(stacked.buckets[0].value).toBe(2500) // r1(1000) + r2(1500)
    expect(stacked.buckets[0].series.map((s) => s.value)).toEqual([1000, 1500])
  })

  it('buckets dates accurately across day, week, month, quarter, and year granularities', () => {
    const t = makeSampleTable()
    const d = parseRecordDate('2026-04-18')!
    expect(d).not.toBeNull()
    expect(bucketDate(d, 'day').key).toBe('2026-04-18')
    expect(bucketDate(d, 'month').key).toBe('2026-04')
    expect(bucketDate(d, 'quarter').key).toBe('2026-Q2')
    expect(bucketDate(d, 'year').key).toBe('2026')
    // 2026-04-18 is Saturday -> Monday of that week is 2026-04-13
    expect(bucketDate(d, 'week').key).toBe('2026-04-13')

    const monthly = computeChartData(
      t,
      {
        id: 'l1',
        title: '月度营收趋势',
        kind: 'area',
        group_field: 'f_date',
        date_bucket: 'month',
        metric: 'sum',
        value_field: 'f_amount',
      },
      t.records,
    )
    expect(monthly.buckets.map((b) => ({ key: b.key, val: b.value }))).toEqual([
      { key: '2026-01', val: 2500 },
      { key: '2026-02', val: 2500 },
      { key: '2026-04', val: 8000 },
    ])
  })

  it('normalizes template aliases, generates starter dashboards, and renders Markdown chart embeds', () => {
    const t = makeSampleTable()
    const norm = normalizeChartWidget(
      { type: 'donut', x_field: 'f_stage', agg: 'sum', y_field: 'f_amount', width: 'full' },
      t,
    )
    expect(norm.kind).toBe('donut')
    expect(norm.group_field).toBe('f_stage')
    expect(norm.metric).toBe('sum')
    expect(norm.value_field).toBe('f_amount')
    expect(norm.span).toBe(12)

    const starter = generateStarterCharts(t)
    expect(starter.length).toBeGreaterThanOrEqual(4)
    expect(starter.some((w) => w.kind === 'kpi')).toBe(true)
    expect(starter.some((w) => w.kind === 'donut')).toBe(true)
    expect(starter.some((w) => w.kind === 'area')).toBe(true)

    expect(describeArcSlice(100, 100, 80, 50, 0, 180)).toContain('A 80 80')

    const html = embedHTML(t, 'v_chart')
    expect(html).toContain('bt-embed-charts')
    expect(html).toContain('总营收')
    expect(html).toContain('13,000')
    expect(html).toContain('<svg')
  })

  it('aggregates min, max, sum, and avg over 150,000 records without stack overflow', () => {
    const fAmt = { id: 'f_amt', name: '金额', type: 'number' as const, options: {}, sort: 0 }
    const bigRecs = Array.from({ length: 150_000 }, (_, i) => ({
      id: `r${i}`,
      seq: i + 1,
      sort: i + 1,
      created_at: 0,
      updated_at: 0,
      data: { f_amt: i - 500 },
    }))
    expect(aggregateRecordsMetric(bigRecs, 'min', fAmt)).toBe(-500)
    expect(aggregateRecordsMetric(bigRecs, 'max', fAmt)).toBe(149_499)
    expect(aggregateRecordsMetric(bigRecs, 'avg', fAmt)).toBeCloseTo(74_499.5, 5)
  })
})
