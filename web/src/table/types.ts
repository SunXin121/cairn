// 多维表格 data model, mirrored from the server (internal/server/tables.go).

export type FieldType =
  | 'text'
  | 'longtext'
  | 'number'
  | 'select'
  | 'multiselect'
  | 'date'
  | 'checkbox'
  | 'url'
  | 'attachment'
  | 'autonumber'
  | 'created_time'
  | 'modified_time'
  | 'rating'
  | 'progress'
  | 'phone'
  | 'email'
  | 'formula'
  | 'link'
  | 'lookup'
  | 'rollup'

export type RollupAgg = 'sum' | 'avg' | 'min' | 'max' | 'count' | 'unique' | 'concat' | 'concat_unique' | 'earliest' | 'latest'

export interface Choice {
  id: string
  name: string
  color: number
}

export interface FieldOptions {
  /** number: digits after the decimal point */
  precision?: number
  /** number: thousands separators */
  thousands?: boolean
  /** select / multiselect */
  choices?: Choice[]
  /** date: also store hours and minutes */
  time?: boolean
  /** rating: highest score (1–10, default 5) */
  max?: number
  /** formula: expression in stored form (fields as {#id}) */
  expr?: string
  /** link: id of the linked table (may be this table) */
  table?: string
  /** link: the paired field in the linked table (two-way link) */
  pair?: string
  /** link: name for the paired field created with a two-way link (only sent on create) */
  pairName?: string
  /** link: allow several linked records (default true) */
  multiple?: boolean
  /** lookup / rollup: link field of this table */
  link?: string
  /** lookup / rollup: field of the linked table */
  target?: string
  /** rollup: aggregation */
  agg?: RollupAgg
}

/** How a computed field's values behave (inferred for formulas). */
export type ValueKind = 'number' | 'text' | 'date' | 'datetime' | 'checkbox' | 'list'

/** Client-side runtime data attached to fields by compute.ts; never sent to the server. */
export interface FieldRuntime {
  kind?: ValueKind
  /** configuration / evaluation problem shown in the header and the field editor */
  error?: string
  /** pseudo field used to display / sort / filter the computed values */
  base?: Field
  /** link: the linked table and its record titles */
  table?: TableData
  titles?: Map<string, string>
  /** lookup / rollup: the field looked up in the linked table */
  target?: Field
  /** expression pseudo fields (engine.exprField): the values by record id */
  values?: Map<string, any>
  /** fast O(1) column reader attached by compute.ts so derived values need no eager r.data clone */
  getValue?: (r: Rec) => any
}

export interface Field {
  id: string
  name: string
  type: FieldType
  options: FieldOptions
  sort: number
  rt?: FieldRuntime
}

export interface AttachmentValue {
  id: string
  name: string
  url: string
  mime: string
  size: number
}

export type FilterOp =
  | 'contains'
  | 'not_contains'
  | 'is'
  | 'is_not'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'empty'
  | 'not_empty'
  /** formula expression (formula.ts); `field` is empty and `value` holds the stored expression */
  | 'expr'

export interface FilterCond {
  id: string
  field: string
  op: FilterOp
  value?: any
}

export interface SortRule {
  /** field id; empty for an expression rule */
  field: string
  desc?: boolean
  /** formula expression (stored form) the records are sorted / grouped by instead of a field */
  expr?: string
  /** expression rules: stable key for the rule's editor */
  id?: string
}

export type SummaryKind =
  | 'none'
  | 'count'
  | 'filled'
  | 'empty'
  | 'unique'
  | 'percent_filled'
  | 'sum'
  | 'avg'
  | 'min'
  | 'max'
  | 'checked'
  | 'percent_checked'
  | 'percent_unchecked'

export type RowHeight = 'short' | 'medium' | 'tall' | 'xtall'

export const ROW_HEIGHTS: { value: RowHeight; label: string; px: number; lines: number }[] = [
  { value: 'short', label: '低', px: 34, lines: 1 },
  { value: 'medium', label: '中', px: 54, lines: 2 },
  { value: 'tall', label: '高', px: 76, lines: 3 },
  { value: 'xtall', label: '超高', px: 108, lines: 5 },
]

export const rowHeightInfo = (rh?: RowHeight) => ROW_HEIGHTS.find((x) => x.value === rh) ?? ROW_HEIGHTS[0]

export interface ViewConfig {
  /** hidden field ids (the primary field cannot be hidden) */
  hidden?: string[]
  /** column order of the non-primary fields; unknown fields follow by field sort */
  order?: string[]
  widths?: Record<string, number>
  /** number of frozen data columns, primary included */
  frozen?: number
  /** grid row height preset */
  rowHeight?: RowHeight
  filter?: { conj: 'and' | 'or'; conds: FilterCond[] }
  sorts?: SortRule[]
  /** grid / gantt grouping, outermost first */
  groups?: SortRule[]
  /** collapsed group keys (grid / gantt) */
  collapsed?: string[]
  /** grid: hide per-group subtotals on group header rows (shown by default) */
  hideGroupSummary?: boolean
  summary?: Record<string, SummaryKind>
  /** kanban: field the board is grouped by (any type but attachment / autonumber) */
  kanbanField?: string
  /** kanban: group by this formula expression (stored form) instead of a field; set (even empty) = expression mode */
  kanbanExpr?: string
  /** kanban: hide the column for records without a value */
  hideEmptyColumn?: boolean
  /** kanban: optional field aggregation shown in each column header alongside card count */
  kanbanSummary?: { field: string; kind: SummaryKind }
  /** gallery: attachment field shown as the card cover ('' = no cover) */
  coverField?: string
  /** gallery: crop the cover to fill, or fit it whole */
  coverFit?: 'cover' | 'contain'
  /** calendar: date field records are placed by, and an optional end date */
  dateField?: string
  endField?: string
  /** calendar / gantt: fields shown as a record's title, joined (default: the primary field) */
  titleFields?: string[]
  /** calendar / gantt: formula expression (stored form) shown as the title; set (even empty) = expression mode */
  titleExpr?: string
  /** gantt: time scale */
  ganttScale?: GanttScale
  /** gantt: single select field the bars are coloured by */
  colorField?: string
  /** gantt: progress field drawn as a fill inside the bars */
  progressField?: string
  /** gantt: link field of this table to itself holding each record's predecessors */
  depField?: string
  /** form: public form designer & visitor configuration */
  form?: FormViewConfig
  /** chart: multi-widget dashboard cards */
  charts?: ChartWidget[]
}

export interface FormShowIf {
  conj: 'and' | 'or'
  conds: FilterCond[]
}

export interface FormFieldConfig {
  field_id: string
  visible?: boolean
  required?: boolean
  label?: string
  placeholder?: string
  help?: string
  default_value?: any
  show_if?: FormShowIf
}

export interface FormViewConfig {
  title?: string
  description?: string
  cover_color?: string
  submit_text?: string
  thank_you_text?: string
  allow_resubmit?: boolean
  fields?: FormFieldConfig[]
}

export type ChartKind =
  | 'kpi'
  | 'bar'
  | 'stacked_bar'
  | 'horizontal_bar'
  | 'line'
  | 'area'
  | 'donut'
  | 'pie'
  | 'funnel'

export type ChartMetric = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'checked' | 'percent_checked'

export type ChartDateBucket = 'day' | 'week' | 'month' | 'quarter' | 'year'

export interface ChartWidget {
  id: string
  title: string
  subtitle?: string
  kind: ChartKind
  /** Grid column span out of 12 (default 6 = half width, 12 = full width) */
  span?: 3 | 4 | 6 | 12
  /** Dimension / category / X-axis / stage grouping field */
  group_field?: string
  /** Date granularity when group_field is date / created_time / modified_time */
  date_bucket?: ChartDateBucket
  /** Optional secondary series breakdown field (for stacked_bar / multi-series bar) */
  series_field?: string
  /** Aggregation metric */
  metric: ChartMetric
  /** Target numeric or checkbox field for sum / avg / min / max / checked / percent_checked */
  value_field?: string
  /** Category sort order */
  sort_by?: 'field' | 'value_desc' | 'value_asc'
  /** Max categories shown */
  limit?: number
  /** Palette color index (0–9) */
  color?: number
}

export type GanttScale = 'day' | 'week' | 'month'

export type ViewType = 'grid' | 'kanban' | 'gallery' | 'calendar' | 'gantt' | 'form' | 'chart'

export interface View {
  id: string
  name: string
  type: ViewType
  config: ViewConfig
  sort: number
}

export interface Rec {
  id: string
  seq: number
  data: Record<string, any>
  doc_id?: string
  sort: number
  created_at: number
  updated_at: number
}

export interface TableData {
  id: string
  repo_id?: string
  parent_id?: string | null
  title: string
  icon?: string
  default_template_id?: string
  role?: 'owner' | 'editor' | 'viewer'
  can_manage_members?: boolean
  can_edit_subtree?: boolean
  direct_collab?: boolean
  member_count?: number
  repo_accessible?: boolean
  rev?: number
  updated_at: number
  fields: Field[]
  views: View[]
  records: Rec[]
  /** tables referenced by link fields (directly or through linked tables), by id */
  linked?: Record<string, TableData>
}

export type Op =
  | { op: 'field.create'; id: string; name: string; type: FieldType; options: FieldOptions; sort: number }
  | { op: 'field.update'; id: string; name?: string; type?: FieldType; options?: FieldOptions; sort?: number }
  | { op: 'field.delete'; id: string }
  | { op: 'view.create'; id: string; name: string; type: ViewType; config: ViewConfig; sort: number }
  | { op: 'view.update'; id: string; name?: string; config?: ViewConfig; sort?: number }
  | { op: 'view.delete'; id: string }
  | { op: 'record.create'; id: string; data: Record<string, any>; sort: number; seq: number; created_at?: number }
  | { op: 'record.update'; id: string; data?: Record<string, any>; sort?: number }
  | { op: 'record.delete'; id: string }

/** One entry of a record's change log (internal/server/tables_history.go). */
export interface HistoryChange {
  field: string
  /** field name and type when the change was made */
  name: string
  type: FieldType
  old?: any
  new?: any
}

export interface HistoryEntry {
  id: number
  action: 'create' | 'update' | 'delete' | 'restore'
  actor?: string
  changes: HistoryChange[]
  created_at: number
  updated_at: number
}

export const FIELD_TYPES: { type: FieldType; label: string; group: 'basic' | 'advanced' }[] = [
  { type: 'text', label: '文本', group: 'basic' },
  { type: 'longtext', label: '多行文本', group: 'basic' },
  { type: 'number', label: '数字', group: 'basic' },
  { type: 'select', label: '单选', group: 'basic' },
  { type: 'multiselect', label: '多选', group: 'basic' },
  { type: 'date', label: '日期', group: 'basic' },
  { type: 'checkbox', label: '复选框', group: 'basic' },
  { type: 'attachment', label: '附件', group: 'basic' },
  { type: 'url', label: '超链接', group: 'basic' },
  { type: 'rating', label: '评分', group: 'basic' },
  { type: 'progress', label: '进度', group: 'basic' },
  { type: 'phone', label: '电话', group: 'basic' },
  { type: 'email', label: '邮箱', group: 'basic' },
  { type: 'formula', label: '公式', group: 'advanced' },
  { type: 'link', label: '双向关联', group: 'advanced' },
  { type: 'lookup', label: '查找引用', group: 'advanced' },
  { type: 'rollup', label: '汇总', group: 'advanced' },
  { type: 'autonumber', label: '自动编号', group: 'advanced' },
  { type: 'created_time', label: '创建时间', group: 'advanced' },
  { type: 'modified_time', label: '修改时间', group: 'advanced' },
]

export const fieldTypeLabel = (t: FieldType) => FIELD_TYPES.find((x) => x.type === t)?.label ?? t

/** Fields whose value is computed, not stored. */
export const isComputed = (t: FieldType) =>
  t === 'autonumber' || t === 'created_time' || t === 'modified_time' || t === 'formula' || t === 'lookup' || t === 'rollup'

/** The field used to display, sort and filter a field's values (computed fields: by value kind). */
export const baseField = (f: Field): Field => f.rt?.base ?? f

/** Fields computed by compute.ts from other fields (and other tables). */
export const isDerived = (t: FieldType) => t === 'formula' || t === 'lookup' || t === 'rollup'

/** Fields holding a number (sorted, filtered and summarised as numbers). */
export const isNumeric = (t: FieldType) => t === 'number' || t === 'autonumber' || t === 'rating' || t === 'progress'

export const ratingMax = (f: Field) => Math.max(1, Math.min(10, Math.round(f.options.max ?? 5)))

export const TAG_COLORS = 10

export function newId(): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz'
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  let s = ''
  for (const b of bytes) s += alphabet[b % 36]
  return s
}
