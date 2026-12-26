// Zero-dependency Responsive SVG + CSS-Token Chart Aggregation & Rendering Engine.
// Powers both interactive `ChartView.tsx` (12-column dashboard + hover tooltips + drill-down)
// and static/live Markdown document embeds (`embed.ts` inside `Editor` & `ShareMarkdownView`).

import { cellValue, choiceIndex, choiceOf, displayText, fmtDateTime, isEmptyValue, viewRecords } from '../engine'
import { baseField, isNumeric, newId } from '../types'
import type {
  ChartDateBucket,
  ChartKind,
  ChartMetric,
  ChartWidget,
  Field,
  Rec,
  TableData,
  View,
} from '../types'

export const CHART_PALETTE = [
  '#2383e2', // 0: Notion Blue
  '#0f7b6c', // 1: Pine Teal
  '#6940a5', // 2: Iris Purple
  '#cb912f', // 3: Warm Amber
  '#e03e3e', // 4: Coral Red
  '#2e90fa', // 5: Sky Azure
  '#16a34a', // 6: Emerald
  '#9f6b53', // 7: Terracotta
  '#d946ef', // 8: Magenta
  '#64748b', // 9: Slate
] as const

export function chartColor(index: number): string {
  return CHART_PALETTE[((index % CHART_PALETTE.length) + CHART_PALETTE.length) % CHART_PALETTE.length]
}

export const CHART_KINDS: { kind: ChartKind; label: string; desc: string }[] = [
  { kind: 'kpi', label: '数字指标卡', desc: '关键汇总指标大字卡' },
  { kind: 'bar', label: '柱状图', desc: '分类对比纵向柱图' },
  { kind: 'stacked_bar', label: '堆叠柱状图', desc: '按第二维度堆叠拆解' },
  { kind: 'horizontal_bar', label: '条形图', desc: '适合较长分类标签对比' },
  { kind: 'line', label: '折线图', desc: '时间序列与趋势变化' },
  { kind: 'area', label: '面积趋势图', desc: '带渐变填充的趋势曲线' },
  { kind: 'donut', label: '环形图', desc: '占比分布与中心总计' },
  { kind: 'pie', label: '饼图', desc: '分类构成比例扇区' },
  { kind: 'funnel', label: '漏斗图', desc: '阶段转化率与流失分析' },
]

export const CHART_METRICS: { metric: ChartMetric; label: string; needsField: 'none' | 'numeric' | 'checkbox' }[] = [
  { metric: 'count', label: '记录数 (Count)', needsField: 'none' },
  { metric: 'sum', label: '求和 (Sum)', needsField: 'numeric' },
  { metric: 'avg', label: '平均值 (Avg)', needsField: 'numeric' },
  { metric: 'min', label: '最小值 (Min)', needsField: 'numeric' },
  { metric: 'max', label: '最大值 (Max)', needsField: 'numeric' },
  { metric: 'checked', label: '已勾选数', needsField: 'checkbox' },
  { metric: 'percent_checked', label: '勾选率 (%)', needsField: 'checkbox' },
]

export const DATE_BUCKETS: { bucket: ChartDateBucket; label: string }[] = [
  { bucket: 'day', label: '按日' },
  { bucket: 'week', label: '按周' },
  { bucket: 'month', label: '按月' },
  { bucket: 'quarter', label: '按季度' },
  { bucket: 'year', label: '按年' },
]

const VALID_KINDS = new Set<string>(CHART_KINDS.map((k) => k.kind))
const VALID_METRICS = new Set<string>(CHART_METRICS.map((m) => m.metric))
const VALID_BUCKETS = new Set<string>(DATE_BUCKETS.map((b) => b.bucket))

/** Normalizes any stored or template-seeded chart widget object into canonical `ChartWidget`. */
export function normalizeChartWidget(raw: any, table?: TableData): ChartWidget {
  const kindRaw = String(raw?.kind ?? raw?.type ?? 'bar')
  const kind: ChartKind = (VALID_KINDS.has(kindRaw) ? kindRaw : 'bar') as ChartKind

  const metricRaw = String(raw?.metric ?? raw?.agg ?? raw?.summary ?? 'count')
  const metric: ChartMetric = (VALID_METRICS.has(metricRaw) ? metricRaw : 'count') as ChartMetric

  const bucketRaw = String(raw?.date_bucket ?? raw?.bucket ?? raw?.granularity ?? 'month')
  const date_bucket: ChartDateBucket = (VALID_BUCKETS.has(bucketRaw) ? bucketRaw : 'month') as ChartDateBucket

  let span: 3 | 4 | 6 | 12 = 6
  const rawSpan = raw?.span ?? raw?.col_span ?? raw?.cols ?? raw?.width
  if (rawSpan === 12 || rawSpan === 'full') span = 12
  else if (rawSpan === 4) span = 4
  else if (rawSpan === 3) span = 3
  else if (rawSpan === 6 || rawSpan === 'half') span = 6

  const group_field =
    raw?.group_field ?? raw?.category_field ?? raw?.x_field ?? raw?.dimension_field ?? raw?.field_id ?? raw?.field
  const value_field = raw?.value_field ?? raw?.y_field ?? raw?.metric_field ?? raw?.agg_field ?? raw?.target_field
  const series_field = raw?.series_field ?? raw?.stack_field ?? raw?.split_field

  const fallbackField =
    !group_field && kind !== 'kpi' && table
      ? table.fields.find((f) => baseField(f).type === 'select' || baseField(f).type === 'multiselect' || isDateField(f))?.id ??
        table.fields[0]?.id
      : undefined

  return {
    id: String(raw?.id || `ch_${newId()}`),
    title: String(raw?.title ?? ''),
    subtitle: raw?.subtitle ? String(raw.subtitle) : undefined,
    kind,
    span,
    group_field: group_field ? String(group_field) : fallbackField,
    date_bucket,
    series_field: series_field ? String(series_field) : undefined,
    metric,
    value_field: value_field ? String(value_field) : undefined,
    sort_by: raw?.sort_by === 'value_desc' || raw?.sort_by === 'value_asc' ? raw.sort_by : 'field',
    limit: typeof raw?.limit === 'number' && raw.limit > 0 ? Math.min(100, Math.round(raw.limit)) : 20,
    color: typeof raw?.color === 'number' ? raw.color : 0,
  }
}

export function isDateField(f: Field | undefined): boolean {
  if (!f) return false
  const bf = baseField(f)
  return bf.type === 'date' || bf.type === 'created_time' || bf.type === 'modified_time'
}

export function isNumericChartField(f: Field | undefined): boolean {
  if (!f) return false
  return isNumeric(baseField(f).type)
}

export function isCheckboxChartField(f: Field | undefined): boolean {
  if (!f) return false
  return baseField(f).type === 'checkbox'
}

/** Parses date value (`YYYY-MM-DD...` or unix ms) into local `Date`, or `null` if invalid. */
export function parseRecordDate(val: any): Date | null {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const d = new Date(val)
    return Number.isNaN(d.getTime()) ? null : d
  }
  if (typeof val === 'string' && val.trim()) {
    const s = val.trim()
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s)
    if (m) {
      const y = Number(m[1])
      const mo = Number(m[2])
      const day = Number(m[3])
      if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31) {
        return new Date(y, mo - 1, day)
      }
    }
    const parsed = new Date(s)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  return null
}

/** Buckets a `Date` into `{ key, label, sortKey }` by `ChartDateBucket`. */
export function bucketDate(d: Date, bucket: ChartDateBucket): { key: string; label: string; sortKey: string } {
  const y = d.getFullYear()
  const m = d.getMonth() + 1
  const day = d.getDate()
  const pad = (n: number) => String(n).padStart(2, '0')

  switch (bucket) {
    case 'day': {
      const k = `${y}-${pad(m)}-${pad(day)}`
      return { key: k, label: `${pad(m)}-${pad(day)}`, sortKey: k }
    }
    case 'week': {
      // ISO week starting Monday
      const tmp = new Date(y, d.getMonth(), day)
      const dow = (tmp.getDay() + 6) % 7 // Mon=0..Sun=6
      tmp.setDate(tmp.getDate() - dow)
      const wy = tmp.getFullYear()
      const wm = tmp.getMonth() + 1
      const wd = tmp.getDate()
      const k = `${wy}-${pad(wm)}-${pad(wd)}`
      return { key: k, label: `${pad(wm)}/${pad(wd)}周`, sortKey: k }
    }
    case 'quarter': {
      const q = Math.floor((m - 1) / 3) + 1
      const k = `${y}-Q${q}`
      return { key: k, label: `${y} Q${q}`, sortKey: k }
    }
    case 'year': {
      const k = `${y}`
      return { key: k, label: `${y}年`, sortKey: k }
    }
    case 'month':
    default: {
      const k = `${y}-${pad(m)}`
      return { key: k, label: k, sortKey: k }
    }
  }
}

export function aggregateRecordsMetric(records: Rec[], metric: ChartMetric, valueField?: Field): number {
  if (metric === 'count') return records.length
  if (!records.length) return 0

  if (metric === 'checked' || metric === 'percent_checked') {
    if (!valueField) return 0
    let checked = 0
    for (const r of records) {
      if (cellValue(r, valueField)) checked++
    }
    return metric === 'checked' ? checked : (checked / records.length) * 100
  }

  if (!valueField) return 0
  const bf = baseField(valueField)
  const isProg = bf.type === 'progress'
  let count = 0
  let sum = 0
  let min = Infinity
  let max = -Infinity
  for (let i = 0; i < records.length; i++) {
    const raw = cellValue(records[i], valueField)
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const v = isProg ? raw * 100 : raw
      count++
      sum += v
      if (v < min) min = v
      if (v > max) max = v
    }
  }
  if (!count) return 0
  switch (metric) {
    case 'sum':
      return sum
    case 'avg':
      return sum / count
    case 'min':
      return min
    case 'max':
      return max
    default:
      return count
  }
}

export function formatMetricValue(val: number, metric: ChartMetric, valueField?: Field): string {
  if (!Number.isFinite(val)) return '0'
  if (metric === 'count' || metric === 'checked') return Math.round(val).toLocaleString('en-US')
  if (metric === 'percent_checked') return `${val.toFixed(1).replace(/\.0$/, '')}%`
  const bf = valueField ? baseField(valueField) : undefined
  if (bf?.type === 'progress') return `${val.toFixed(1).replace(/\.0$/, '')}%`
  const precision = bf?.options.precision
  if (precision !== undefined) {
    return val.toLocaleString('en-US', { minimumFractionDigits: precision, maximumFractionDigits: precision })
  }
  if (Number.isInteger(val)) return val.toLocaleString('en-US')
  return val.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

export interface ChartSeriesSegment {
  key: string
  label: string
  value: number
  formatted: string
  colorIndex: number
  recordIds: string[]
}

export interface ChartBucket {
  key: string
  label: string
  value: number
  formatted: string
  share: number // 0..1 of positive sum across buckets
  conversionFromPrev?: number // 0..1 (funnel)
  conversionFromTop?: number // 0..1 (funnel)
  dropOffFromPrev?: number // 0..1 (funnel)
  colorIndex: number
  orderKey: string | number
  recordIds: string[]
  series: ChartSeriesSegment[]
}

export interface ComputedChartResult {
  widget: ChartWidget
  totalRecords: number
  kpiValue: number
  kpiFormatted: string
  kpiRecordIds: string[]
  buckets: ChartBucket[]
  seriesLegend: { key: string; label: string; colorIndex: number }[]
  maxValue: number
}

interface DimToken {
  key: string
  label: string
  orderKey: string | number
  colorIndex?: number
}

const TOK_ALL: DimToken[] = [{ key: '__all', label: '全部记录', orderKey: 0, colorIndex: 0 }]
const TOK_EMPTY_DATE: DimToken[] = [{ key: '__empty', label: '未填写日期', orderKey: '9999-99-99', colorIndex: 9 }]
const TOK_EMPTY_SELECT: DimToken[] = [{ key: '__empty', label: '未选择', orderKey: 999_999, colorIndex: 9 }]
const TOK_CHECK_TRUE: DimToken[] = [{ key: 'true', label: '已勾选', orderKey: 0, colorIndex: 1 }]
const TOK_CHECK_FALSE: DimToken[] = [{ key: 'false', label: '未勾选', orderKey: 1, colorIndex: 9 }]
const TOK_EMPTY_LINK: DimToken[] = [{ key: '__empty', label: '未关联', orderKey: '~~~~', colorIndex: 9 }]
const TOK_EMPTY_TEXT: DimToken[] = [{ key: '__empty', label: '未填写', orderKey: '~~~~', colorIndex: 9 }]

/** Zero-Date fast bucketing for canonical `YYYY-MM-DD...` date strings on day/month/quarter/year buckets. */
function fastBucketCanonicalDate(s: string, bucket: ChartDateBucket): DimToken[] | null {
  if (bucket === 'week' || s.length < 10 || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45) return null
  const y0 = s.charCodeAt(0) - 48
  const y1 = s.charCodeAt(1) - 48
  const y2 = s.charCodeAt(2) - 48
  const y3 = s.charCodeAt(3) - 48
  const m0 = s.charCodeAt(5) - 48
  const m1 = s.charCodeAt(6) - 48
  const d0 = s.charCodeAt(8) - 48
  const d1 = s.charCodeAt(9) - 48
  if ((y0 | y1 | y2 | y3 | m0 | m1 | d0 | d1) < 0 || y0 > 9 || y1 > 9 || y2 > 9 || y3 > 9 || m0 > 9 || m1 > 9 || d0 > 9 || d1 > 9) {
    return null
  }
  const mo = m0 * 10 + m1
  const day = d0 * 10 + d1
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return null
  switch (bucket) {
    case 'day': {
      const k = s.slice(0, 10)
      return [{ key: k, label: s.slice(5, 10), orderKey: k }]
    }
    case 'quarter': {
      const yr = s.slice(0, 4)
      const q = ((mo - 1) / 3) | 0
      const k = `${yr}-Q${q + 1}`
      return [{ key: k, label: `${yr} Q${q + 1}`, orderKey: k }]
    }
    case 'year': {
      const yr = s.slice(0, 4)
      return [{ key: yr, label: `${yr}年`, orderKey: yr }]
    }
    case 'month':
    default: {
      const k = s.slice(0, 7)
      return [{ key: k, label: k, orderKey: k }]
    }
  }
}

function extractDimensionTokens(r: Rec, field: Field | undefined, dateBucket: ChartDateBucket): DimToken[] {
  if (!field) return TOK_ALL
  const raw = cellValue(r, field)
  const bf = baseField(field)

  if (isDateField(field)) {
    if (typeof raw === 'string') {
      const fast = fastBucketCanonicalDate(raw, dateBucket)
      if (fast) return fast
    }
    const d = parseRecordDate(raw)
    if (!d) return TOK_EMPTY_DATE
    const b = bucketDate(d, dateBucket)
    return [{ key: b.key, label: b.label, orderKey: b.sortKey }]
  }

  if (bf.type === 'select') {
    const c = choiceOf(bf, raw)
    if (!c) return TOK_EMPTY_SELECT
    return [{ key: c.id, label: c.name, orderKey: choiceIndex(bf, c.id), colorIndex: c.color }]
  }

  if (bf.type === 'multiselect') {
    const ids = Array.isArray(raw) ? raw : []
    const tokens: DimToken[] = []
    for (let i = 0; i < ids.length; i++) {
      const c = choiceOf(bf, ids[i])
      if (!c) continue
      tokens.push({ key: c.id, label: c.name, orderKey: choiceIndex(bf, c.id), colorIndex: c.color })
    }
    return tokens.length ? tokens : TOK_EMPTY_SELECT
  }

  if (bf.type === 'checkbox') {
    return raw ? TOK_CHECK_TRUE : TOK_CHECK_FALSE
  }

  if (field.type === 'link') {
    const ids: string[] = Array.isArray(raw) ? raw : []
    if (!ids.length) return TOK_EMPTY_LINK
    return ids.map((id) => {
      const title = field.rt?.titles?.get(id) || id
      return { key: id, label: title, orderKey: title }
    })
  }

  if (isEmptyValue(raw) && bf.type !== 'autonumber') {
    return TOK_EMPTY_TEXT
  }

  const text =
    bf.type === 'created_time' || bf.type === 'modified_time'
      ? fmtDateTime(Number(raw), false)
      : displayText(field, raw) || '未填写'
  return [{ key: text, label: text, orderKey: text }]
}

/** Computes KPI or grouped/series chart buckets for a widget over `records`. */
export function computeChartData(table: TableData, rawWidget: ChartWidget, records: Rec[]): ComputedChartResult {
  const widget = normalizeChartWidget(rawWidget, table)
  const fieldById = new Map(table.fields.map((f) => [f.id, f]))
  const groupField = widget.group_field ? fieldById.get(widget.group_field) : undefined
  const seriesField =
    widget.series_field && widget.series_field !== widget.group_field ? fieldById.get(widget.series_field) : undefined
  const valueField = widget.value_field ? fieldById.get(widget.value_field) : undefined

  const kpiValue = aggregateRecordsMetric(records, widget.metric, valueField)
  const kpiFormatted = formatMetricValue(kpiValue, widget.metric, valueField)
  const kpiRecordIds =
    widget.metric === 'checked' && valueField
      ? records.filter((r) => Boolean(cellValue(r, valueField))).map((r) => r.id)
      : records.map((r) => r.id)

  if (widget.kind === 'kpi') {
    return {
      widget,
      totalRecords: records.length,
      kpiValue,
      kpiFormatted,
      kpiRecordIds,
      buckets: [],
      seriesLegend: [],
      maxValue: Math.max(0, kpiValue),
    }
  }

  const bucketMap = new Map<
    string,
    {
      key: string
      label: string
      orderKey: string | number
      colorIndex?: number
      recs: Rec[]
      recSet: Set<string>
      bySeries: Map<string, { key: string; label: string; orderKey: string | number; colorIndex?: number; recs: Rec[] }>
    }
  >()

  const seriesMeta = new Map<string, { key: string; label: string; orderKey: string | number; colorIndex?: number }>()

  for (const r of records) {
    const gTokens = extractDimensionTokens(r, groupField, widget.date_bucket ?? 'month')
    const sTokens = seriesField ? extractDimensionTokens(r, seriesField, widget.date_bucket ?? 'month') : []

    for (const gt of gTokens) {
      let b = bucketMap.get(gt.key)
      if (!b) {
        b = {
          key: gt.key,
          label: gt.label,
          orderKey: gt.orderKey,
          colorIndex: gt.colorIndex,
          recs: [],
          recSet: new Set(),
          bySeries: new Map(),
        }
        bucketMap.set(gt.key, b)
      }
      if (!b.recSet.has(r.id)) {
        b.recSet.add(r.id)
        b.recs.push(r)
      }
      if (seriesField) {
        for (const st of sTokens) {
          if (!seriesMeta.has(st.key)) {
            seriesMeta.set(st.key, {
              key: st.key,
              label: st.label,
              orderKey: st.orderKey,
              colorIndex: st.colorIndex,
            })
          }
          let sb = b.bySeries.get(st.key)
          if (!sb) {
            sb = { key: st.key, label: st.label, orderKey: st.orderKey, colorIndex: st.colorIndex, recs: [] }
            b.bySeries.set(st.key, sb)
          }
          sb.recs.push(r)
        }
      }
    }
  }

  const orderedSeries = [...seriesMeta.values()]
    .sort((a, b) => compareOrderKey(a.orderKey, b.orderKey))
    .map((s, idx) => ({
      key: s.key,
      label: s.label,
      colorIndex: s.colorIndex ?? idx,
    }))

  let rawBuckets = [...bucketMap.values()].map((b, idx) => {
    const series: ChartSeriesSegment[] = orderedSeries.map((sm) => {
      const sb = b.bySeries.get(sm.key)
      const val = sb ? aggregateRecordsMetric(sb.recs, widget.metric, valueField) : 0
      return {
        key: sm.key,
        label: sm.label,
        value: val,
        formatted: formatMetricValue(val, widget.metric, valueField),
        colorIndex: sm.colorIndex,
        recordIds: sb ? sb.recs.map((r) => r.id) : [],
      }
    })
    const value =
      widget.kind === 'stacked_bar' && series.length > 0
        ? series.reduce((acc, s) => acc + Math.max(0, s.value), 0)
        : aggregateRecordsMetric(b.recs, widget.metric, valueField)
    return {
      key: b.key,
      label: b.label,
      value,
      formatted: formatMetricValue(value, widget.metric, valueField),
      share: 0,
      colorIndex: b.colorIndex ?? (widget.color !== undefined && !groupField ? widget.color : idx),
      orderKey: b.orderKey,
      recordIds: b.recs.map((r) => r.id),
      series,
    } as ChartBucket
  })

  if (widget.sort_by === 'value_desc') {
    rawBuckets.sort((a, b) => b.value - a.value || compareOrderKey(a.orderKey, b.orderKey))
  } else if (widget.sort_by === 'value_asc') {
    rawBuckets.sort((a, b) => a.value - b.value || compareOrderKey(a.orderKey, b.orderKey))
  } else {
    rawBuckets.sort((a, b) => compareOrderKey(a.orderKey, b.orderKey))
  }

  const limit = widget.limit ?? 20
  if (rawBuckets.length > limit) {
    rawBuckets = rawBuckets.slice(0, limit)
  }

  const posTotal = rawBuckets.reduce((sum, b) => sum + Math.max(0, b.value), 0)
  for (let i = 0; i < rawBuckets.length; i++) {
    const b = rawBuckets[i]
    b.share = posTotal > 0 ? Math.max(0, b.value) / posTotal : 0
    if (b.colorIndex === undefined) b.colorIndex = i
    if (widget.kind === 'funnel') {
      const topVal = Math.max(0, rawBuckets[0]?.value ?? 0)
      const prevVal = i === 0 ? Math.max(0, b.value) : Math.max(0, rawBuckets[i - 1].value)
      const curVal = Math.max(0, b.value)
      b.conversionFromTop = topVal > 0 ? Math.min(1, curVal / topVal) : 1
      b.conversionFromPrev = i === 0 ? 1 : prevVal > 0 ? Math.min(1, curVal / prevVal) : 0
      b.dropOffFromPrev = i === 0 ? 0 : Math.max(0, 1 - (b.conversionFromPrev ?? 1))
    }
  }

  const maxValue = rawBuckets.reduce((mx, b) => {
    const v =
      widget.kind !== 'stacked_bar' && b.series.length > 0
        ? Math.max(b.value, ...b.series.map((s) => s.value))
        : b.value
    return Math.max(mx, v)
  }, 0)

  return {
    widget,
    totalRecords: records.length,
    kpiValue,
    kpiFormatted,
    kpiRecordIds,
    buckets: rawBuckets,
    seriesLegend: orderedSeries,
    maxValue,
  }
}

function compareOrderKey(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return String(a).localeCompare(String(b), 'zh-CN', { numeric: true })
}

/** Auto-generates a smart starter dashboard tailored to the table's schema. */
export function generateStarterCharts(table: TableData): ChartWidget[] {
  const widgets: ChartWidget[] = []
  const selectFields = table.fields.filter((f) => {
    const t = baseField(f).type
    return t === 'select' || t === 'multiselect'
  })
  const numField = table.fields.find((f) => {
    const t = baseField(f).type
    return t === 'number' || t === 'rating' || t === 'progress'
  })
  const checkField = table.fields.find((f) => baseField(f).type === 'checkbox')
  const dateField = table.fields.find((f) => isDateField(f))

  widgets.push({
    id: `ch_${newId()}`,
    title: '记录总数',
    subtitle: `${table.title.trim() || '当前表格'}总条目`,
    kind: 'kpi',
    span: numField || checkField ? 6 : 12,
    metric: 'count',
    color: 0,
  })

  if (numField) {
    const isProg = baseField(numField).type === 'progress' || baseField(numField).type === 'rating'
    widgets.push({
      id: `ch_${newId()}`,
      title: isProg ? `平均${numField.name}` : `${numField.name}合计`,
      subtitle: isProg ? '全表平均水平' : '数值字段汇总',
      kind: 'kpi',
      span: 6,
      metric: isProg ? 'avg' : 'sum',
      value_field: numField.id,
      color: 1,
    })
  } else if (checkField) {
    widgets.push({
      id: `ch_${newId()}`,
      title: `${checkField.name}完成率`,
      subtitle: '勾选占比统计',
      kind: 'kpi',
      span: 6,
      metric: 'percent_checked',
      value_field: checkField.id,
      color: 1,
    })
  }

  if (selectFields[0]) {
    widgets.push({
      id: `ch_${newId()}`,
      title: `按${selectFields[0].name}分布`,
      kind: 'donut',
      span: 6,
      group_field: selectFields[0].id,
      metric: numField && baseField(numField).type === 'number' ? 'sum' : 'count',
      value_field: numField && baseField(numField).type === 'number' ? numField.id : undefined,
      sort_by: 'field',
    })
  }

  if (selectFields[1]) {
    widgets.push({
      id: `ch_${newId()}`,
      title: `按${selectFields[1].name}对比`,
      kind: 'bar',
      span: 6,
      group_field: selectFields[1].id,
      metric: 'count',
      sort_by: 'field',
    })
  } else if (table.fields[0] && !selectFields[0]) {
    widgets.push({
      id: `ch_${newId()}`,
      title: `按${table.fields[0].name}统计`,
      kind: 'bar',
      span: 6,
      group_field: table.fields[0].id,
      metric: numField ? 'sum' : 'count',
      value_field: numField?.id,
      sort_by: 'value_desc',
    })
  }

  if (dateField) {
    widgets.push({
      id: `ch_${newId()}`,
      title: `${dateField.name}趋势`,
      kind: 'area',
      span: widgets.length % 2 === 1 ? 6 : 12,
      group_field: dateField.id,
      date_bucket: 'month',
      metric: numField && baseField(numField).type === 'number' ? 'sum' : 'count',
      value_field: numField && baseField(numField).type === 'number' ? numField.id : undefined,
      sort_by: 'field',
      color: 0,
    })
  }

  return widgets
}

// ---------- SVG Arc & Smooth Path Geometry Helpers ----------

export function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) }
}

export function describeArcSlice(
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  startAngle: number,
  endAngle: number,
): string {
  const clampedEnd = endAngle - startAngle >= 359.99 ? startAngle + 359.99 : endAngle
  const largeArc = clampedEnd - startAngle > 180 ? 1 : 0
  const p1 = polarToCartesian(cx, cy, outerR, startAngle)
  const p2 = polarToCartesian(cx, cy, outerR, clampedEnd)

  if (innerR <= 0) {
    return [
      `M ${cx.toFixed(2)} ${cy.toFixed(2)}`,
      `L ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`,
      `A ${outerR} ${outerR} 0 ${largeArc} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`,
      'Z',
    ].join(' ')
  }

  const p3 = polarToCartesian(cx, cy, innerR, clampedEnd)
  const p4 = polarToCartesian(cx, cy, innerR, startAngle)
  return [
    `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`,
    `A ${outerR} ${outerR} 0 ${largeArc} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`,
    `L ${p3.x.toFixed(2)} ${p3.y.toFixed(2)}`,
    `A ${innerR} ${innerR} 0 ${largeArc} 0 ${p4.x.toFixed(2)} ${p4.y.toFixed(2)}`,
    'Z',
  ].join(' ')
}

export function smoothLinePath(points: { x: number; y: number }[]): string {
  if (!points.length) return ''
  if (points.length === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`
  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i]
    const p1 = points[i + 1]
    const cpx = ((p0.x + p1.x) / 2).toFixed(2)
    d += ` C ${cpx} ${p0.y.toFixed(2)}, ${cpx} ${p1.y.toFixed(2)}, ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`
  }
  return d
}

// ---------- Static / Embedded HTML Dashboard Renderer (for `embed.ts` inside Markdown docs) ----------

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export function renderChartWidgetSvgHTML(res: ComputedChartResult): string {
  const { widget, buckets, maxValue, kpiFormatted } = res
  if (widget.kind === 'kpi') {
    const accent = chartColor(widget.color ?? 0)
    return `<div class="bt-chart-kpi"><div class="bt-chart-kpi-val" style="color:${accent}">${esc(kpiFormatted)}</div>${
      widget.subtitle ? `<div class="bt-chart-kpi-sub">${esc(widget.subtitle)}</div>` : ''
    }</div>`
  }
  if (!buckets.length) {
    return `<div class="bt-chart-empty-card">暂无统计数据</div>`
  }

  if (widget.kind === 'donut' || widget.kind === 'pie') {
    const cx = 92
    const cy = 92
    const outerR = 76
    const innerR = widget.kind === 'donut' ? 48 : 0
    let angle = 0
    const slices = buckets
      .filter((b) => b.value > 0)
      .map((b) => {
        const sweep = Math.max(1.5, b.share * 360)
        const d = describeArcSlice(cx, cy, outerR, innerR, angle, Math.min(360, angle + sweep))
        angle += b.share * 360
        return `<path d="${d}" fill="${chartColor(b.colorIndex)}" stroke="var(--c-panel)" stroke-width="1.5"/>`
      })
      .join('')
    const center =
      widget.kind === 'donut'
        ? `<text x="${cx}" y="${cy - 4}" text-anchor="middle" fill="var(--c-text)" font-size="16" font-weight="700">${esc(kpiFormatted)}</text><text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="var(--c-text-3)" font-size="10.5">总计</text>`
        : ''
    const legend = buckets
      .slice(0, 8)
      .map(
        (b) =>
          `<div class="bt-chart-legend-row"><span class="bt-chart-dot" style="background:${chartColor(b.colorIndex)}"></span><span class="bt-chart-legend-name">${esc(b.label)}</span><span class="bt-chart-legend-val">${esc(b.formatted)}</span><span class="bt-chart-legend-pct">${(b.share * 100).toFixed(1)}%</span></div>`,
      )
      .join('')
    return `<div class="bt-chart-pie-wrap"><svg viewBox="0 0 184 184" class="bt-chart-pie-svg">${slices}${center}</svg><div class="bt-chart-legend">${legend}</div></div>`
  }

  if (widget.kind === 'funnel') {
    const rows = buckets
      .map((b) => {
        const widthPct = Math.max(14, (b.conversionFromTop ?? 1) * 100)
        return `<div class="bt-chart-funnel-row"><div class="bt-chart-funnel-label">${esc(b.label)}</div><div class="bt-chart-funnel-track"><div class="bt-chart-funnel-bar" style="width:${widthPct.toFixed(1)}%;background:${chartColor(b.colorIndex)}"><span>${esc(b.formatted)}</span></div></div><div class="bt-chart-funnel-rate">${((b.conversionFromTop ?? 1) * 100).toFixed(0)}%</div></div>`
      })
      .join('')
    return `<div class="bt-chart-funnel">${rows}</div>`
  }

  if (widget.kind === 'horizontal_bar') {
    const mx = Math.max(1, maxValue)
    const rows = buckets
      .slice(0, 10)
      .map((b) => {
        const pct = Math.max(2, (Math.max(0, b.value) / mx) * 100)
        return `<div class="bt-chart-hbar-row"><div class="bt-chart-hbar-label" title="${esc(b.label)}">${esc(b.label)}</div><div class="bt-chart-hbar-track"><div class="bt-chart-hbar-fill" style="width:${pct.toFixed(1)}%;background:${chartColor(b.colorIndex)}"></div></div><div class="bt-chart-hbar-val">${esc(b.formatted)}</div></div>`
      })
      .join('')
    return `<div class="bt-chart-hbar">${rows}</div>`
  }

  const W = 520
  const H = 200
  const padL = 44
  const padR = 16
  const padT = 16
  const padB = 34
  const plotW = W - padL - padR
  const plotH = H - padT - padB
  const mx = Math.max(1, maxValue)

  const grid = [0, 0.5, 1]
    .map((t) => {
      const y = padT + plotH * (1 - t)
      const val = Math.round(mx * t)
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--c-border)" stroke-dasharray="3 3"/><text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--c-text-3)" font-size="10">${val}</text>`
    })
    .join('')

  if (widget.kind === 'line' || widget.kind === 'area') {
    const color = chartColor(widget.color ?? 0)
    const pts = buckets.map((b, i) => ({
      x: padL + (buckets.length === 1 ? plotW / 2 : (i / (buckets.length - 1)) * plotW),
      y: padT + plotH - (Math.max(0, b.value) / mx) * plotH,
      b,
    }))
    const lineD = smoothLinePath(pts)
    const areaD =
      widget.kind === 'area' && pts.length > 0
        ? `${lineD} L ${pts[pts.length - 1].x.toFixed(2)} ${(padT + plotH).toFixed(2)} L ${pts[0].x.toFixed(2)} ${(padT + plotH).toFixed(2)} Z`
        : ''
    const step = Math.max(1, Math.ceil(pts.length / 7))
    const labels = pts
      .filter((_, i) => i % step === 0 || i === pts.length - 1)
      .map(
        (p) =>
          `<text x="${p.x.toFixed(1)}" y="${H - 10}" text-anchor="middle" fill="var(--c-text-3)" font-size="10">${esc(p.b.label.slice(0, 10))}</text>`,
      )
      .join('')
    const dots = pts
      .map((p) => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.2" fill="${color}" stroke="var(--c-panel)" stroke-width="1.5"/>`)
      .join('')
    return `<svg viewBox="0 0 ${W} ${H}" class="bt-chart-svg">${grid}${
      areaD ? `<path d="${areaD}" fill="${color}" fill-opacity="0.14"/>` : ''
    }<path d="${lineD}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round"/>${dots}${labels}</svg>`
  }

  // bar / stacked_bar
  const slotW = plotW / Math.max(1, buckets.length)
  const barW = Math.max(8, Math.min(38, slotW * 0.58))
  const bars = buckets
    .map((b, i) => {
      const cx = padL + slotW * (i + 0.5)
      const x = cx - barW / 2
      const showLabel = i % Math.max(1, Math.ceil(buckets.length / 8)) === 0
      const lbl = showLabel
        ? `<text x="${cx.toFixed(1)}" y="${H - 10}" text-anchor="middle" fill="var(--c-text-3)" font-size="10">${esc(b.label.slice(0, 8))}</text>`
        : ''
      if (widget.kind === 'stacked_bar' && b.series.length > 0) {
        let curY = padT + plotH
        const segs = b.series
          .filter((s) => s.value > 0)
          .map((s) => {
            const h = (Math.max(0, s.value) / mx) * plotH
            curY -= h
            return `<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, h).toFixed(1)}" rx="2" fill="${chartColor(s.colorIndex)}"/>`
          })
          .join('')
        return `${segs}${lbl}`
      }
      const h = (Math.max(0, b.value) / mx) * plotH
      const y = padT + plotH - h
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, h).toFixed(1)}" rx="4" fill="${chartColor(b.colorIndex)}"/>${lbl}`
    })
    .join('')
  return `<svg viewBox="0 0 ${W} ${H}" class="bt-chart-svg">${grid}${bars}</svg>`
}

export function renderChartDashboardHTML(table: TableData, view: View, preFilteredRecords?: Rec[]): string {
  const records = preFilteredRecords ?? viewRecords(table, view)
  const rawWidgets = view.config.charts?.length ? view.config.charts : generateStarterCharts(table)
  const cards = rawWidgets
    .map((w) => {
      const res = computeChartData(table, w, records)
      const spanClass = res.widget.span === 12 ? 'span-12' : res.widget.span === 4 ? 'span-4' : res.widget.span === 3 ? 'span-3' : 'span-6'
      return `<div class="bt-embed-chart-card ${spanClass}"><div class="bt-embed-chart-title">${esc(res.widget.title || '统计图表')}</div>${renderChartWidgetSvgHTML(res)}</div>`
    })
    .join('')
  return `<div class="bt-embed-charts">${cards}</div>`
}
