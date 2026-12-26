// Computed fields: formula, link titles, lookup and rollup.
//
// Optimized single-pass Evaluator + per-column IncrementalPlan DAG:
// - Reuses compiled closures, kind tags, and column maps from initial evaluation in O(1) (no 2x full-table eval).
// - Lazy DerivedRec avoids cloning `{ ...r.data }` across 100k rows while preserving exact `.data` and `===` semantics.
// - Per-column DAG isolation: self-links (Gantt depField), TODAY()/NOW() volatility, two-way linked edits, and
//   field configuration errors never force global full-table bailouts.

import { cellValue, choiceOf, displayText, fmtDateTime, rawRecordData, registerViewCacheHooks } from './engine'
import { analyzeFormulaDeps, compileFormula, dayStart, toCellValue, withFormulaBatch, type Value } from './formula'
import { getTableTransition, setTableLookup, tableLookup, type TableTransition } from './model'
import type { AttachmentValue, Field, FieldRuntime, Rec, RollupAgg, TableData, ValueKind } from './types'
import { isDerived } from './types'

export const ROLLUP_AGGS: { agg: RollupAgg; label: string; kind: ValueKind }[] = [
  { agg: 'sum', label: '求和', kind: 'number' },
  { agg: 'avg', label: '平均值', kind: 'number' },
  { agg: 'max', label: '最大值', kind: 'number' },
  { agg: 'min', label: '最小值', kind: 'number' },
  { agg: 'count', label: '计数（非空值）', kind: 'number' },
  { agg: 'unique', label: '去重计数', kind: 'number' },
  { agg: 'concat', label: '文本拼接', kind: 'text' },
  { agg: 'concat_unique', label: '去重拼接', kind: 'text' },
  { agg: 'earliest', label: '最早日期', kind: 'date' },
  { agg: 'latest', label: '最晚日期', kind: 'date' },
]

const NEEDS_DERIVE = (f: Field) => isDerived(f.type) || f.type === 'link'

type Column = Map<string, any>

// Compact numeric kind codes (1..6) so formula columns store 1 SMI integer instead of `{ rawVal, kind }` objects!
const KIND_TO_CODE: Record<ValueKind, number> = {
  number: 1,
  text: 2,
  date: 3,
  datetime: 4,
  checkbox: 5,
  list: 6,
}
const CODE_TO_KIND: readonly (ValueKind | undefined)[] = [undefined, 'number', 'text', 'date', 'datetime', 'checkbox', 'list']

interface FormulaArtifact {
  run: (r: Rec) => Value
  col: Column
  kindCodes: Map<string, number>
  kindCounts: Int32Array
  /** Populated ONLY when mixedCoerced === true (stores original pre-plain() non-string values). */
  rawOriginals: Map<string, any>
  inferredKind: ValueKind
  mixedCoerced: boolean
}

interface TableCtx {
  t: TableData
  fields: Field[]
  byId: Map<string, Field>
  recs: Map<string, Rec>
  titles?: Map<string, string>
}

// Reuse primary titles for unchanged TableData snapshots across edits
const cachedTitleMaps = new WeakMap<TableData, Map<string, string>>()

const plain = (v: any) => (typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v))

function inferFormulaKindFromCounts(counts: Int32Array): { kind: ValueKind; mixedCoerced: boolean } {
  let activeCount = 0
  let singleCode = 0
  for (let c = 1; c <= 6; c++) {
    if (counts[c] > 0) {
      activeCount++
      singleCode = c
    }
  }
  const kind: ValueKind =
    activeCount === 0
      ? 'text'
      : activeCount === 1
        ? CODE_TO_KIND[singleCode]!
        : activeCount === 2 && counts[3] > 0 && counts[4] > 0
          ? 'datetime'
          : 'text'
  return { kind, mixedCoerced: kind === 'text' && activeCount > 1 }
}

function recordTitle(primary: Field | undefined, r: Rec): string {
  return (primary && !isDerived(primary.type) && primary.type !== 'link' ? displayText(primary, cellValue(r, primary)) : '') || '未命名记录'
}

interface ReaderDispatch {
  read: (g: Field, r: Rec) => any
}

class Evaluator {
  private tables = new Map<string, TableCtx>()
  private cols = new Map<string, Column>()
  private busy = new Map<string, Field>()
  readonly rootDispatch: ReaderDispatch
  readonly formulaArtifacts = new Map<string, FormulaArtifact>()

  constructor(root: TableData) {
    this.rootDispatch = { read: (g, r) => this.value(root.id, g, r) }
    const all = [root, ...Object.values(root.linked ?? {}).filter((x) => x.id !== root.id)]
    for (const t of all) {
      const fields = t.fields.map((f) => (NEEDS_DERIVE(f) ? { ...f, rt: {} as FieldRuntime } : f))
      this.tables.set(t.id, { t, fields, byId: new Map(fields.map((f) => [f.id, f])), recs: tableLookup(t).recById })
    }
    // link fields first: everything else reads titles through them
    for (const ctx of this.tables.values())
      for (const f of ctx.fields) {
        if (f.type !== 'link') continue
        const target = f.options.table ? this.tables.get(f.options.table) : undefined
        if (!target) {
          f.rt!.error = f.options.table ? '关联的表格不存在或已被删除' : '未选择关联的表格'
          continue
        }
        f.rt!.table = target.t
        f.rt!.titles = this.titles(target)
      }
    for (const ctx of this.tables.values())
      for (const f of ctx.fields) {
        if (f.type === 'lookup' || f.type === 'rollup') this.setupLookup(ctx, f)
      }
  }

  ctx(id: string) {
    return this.tables.get(id)
  }

  private titles(ctx: TableCtx): Map<string, string> {
    if (ctx.titles) return ctx.titles
    const primary = ctx.fields[0]
    const canCache = !primary || (!isDerived(primary.type) && primary.type !== 'link')
    if (canCache) {
      const hit = cachedTitleMaps.get(ctx.t)
      if (hit) return (ctx.titles = hit)
    }
    const m = new Map<string, string>()
    for (const r of ctx.t.records) m.set(r.id, recordTitle(primary, r))
    if (canCache) cachedTitleMaps.set(ctx.t, m)
    return (ctx.titles = m)
  }

  private setupLookup(ctx: TableCtx, f: Field) {
    const link = f.options.link ? ctx.byId.get(f.options.link) : undefined
    if (!link || link.type !== 'link') {
      f.rt!.error = '未选择关联字段'
      return
    }
    const target = link.rt?.table ? this.tables.get(link.rt.table.id)?.byId.get(f.options.target ?? '') : undefined
    if (!target) {
      f.rt!.error = link.rt?.error ?? '未选择要引用的字段'
      return
    }
    f.rt!.target = target
  }

  /** Cell value of any field of a table for a record (computed values included). */
  value(tableId: string, f: Field, r: Rec): any {
    if (!isDerived(f.type)) return cellValue(r, f)
    return this.column(tableId, f).get(r.id)
  }

  column(tableId: string, f: Field): Column {
    const key = tableId + ':' + f.id
    let col = this.cols.get(key)
    if (col) return col
    if (this.busy.has(key)) {
      // a cycle: every field being computed right now is marked (and reads empty values)
      for (const g of this.busy.values()) g.rt!.error = '字段之间存在循环引用'
      return new Map()
    }
    this.busy.set(key, f)
    const ctx = this.tables.get(tableId)!
    try {
      col = f.type === 'formula' ? this.formula(ctx, f) : this.lookup(ctx, f)
    } finally {
      this.busy.delete(key)
    }
    this.cols.set(key, col)
    return col
  }

  private formula(ctx: TableCtx, f: Field): Column {
    const col: Column = new Map()
    const rt = f.rt!
    const src = f.options.expr?.trim() ?? ''
    if (!src) {
      rt.error = '未填写公式'
      return col
    }
    const isRoot = this.rootDispatch && ctx.t.id === [...this.tables.keys()][0]
    const reader = isRoot ? (g: Field, r: Rec) => this.rootDispatch.read(g, r) : (g: Field, r: Rec) => this.value(ctx.t.id, g, r)
    const c = compileFormula({ fields: ctx.fields }, src, reader)
    if (!c.ok) {
      rt.error = c.error
      return col
    }
    const kindCodes = new Map<string, number>()
    const kindCounts = new Int32Array(7)
    withFormulaBatch(() => {
      for (const r of ctx.t.records) {
        const { value, kind } = toCellValue(c.run(r))
        if (value === undefined) continue
        col.set(r.id, value)
        if (kind) {
          const code = KIND_TO_CODE[kind]
          kindCodes.set(r.id, code)
          kindCounts[code]++
        }
      }
    })
    const { kind: inferredKind, mixedCoerced } = inferFormulaKindFromCounts(kindCounts)
    rt.kind = inferredKind
    const rawOriginals = new Map<string, any>()
    if (mixedCoerced) {
      for (const [id, v] of col) {
        if (typeof v !== 'string' && !Array.isArray(v)) {
          rawOriginals.set(id, v)
          col.set(id, plain(v))
        }
      }
    }
    if (isRoot && !rt.error) {
      this.formulaArtifacts.set(f.id, {
        run: c.run,
        col,
        kindCodes,
        kindCounts,
        rawOriginals,
        inferredKind,
        mixedCoerced,
      })
    }
    return col
  }

  /** Values of the target field over a record's linked records, flattened. */
  private items(ctx: TableCtx, f: Field, r: Rec): any[] {
    const link = ctx.byId.get(f.options.link!)!
    const target = f.rt!.target!
    const tctx = this.tables.get(link.rt!.table!.id)!
    const ids = rawRecordData(r)[link.id]
    const out: any[] = []
    if (!Array.isArray(ids)) return out
    for (const id of ids) {
      const rec = tctx.recs.get(id)
      if (!rec) continue
      pushItems(out, target, this.value(tctx.t.id, target, rec))
    }
    return out
  }

  private lookup(ctx: TableCtx, f: Field): Column {
    const col: Column = new Map()
    const rt = f.rt!
    if (!rt.target) return col
    const tctx = this.tables.get(ctx.byId.get(f.options.link!)!.rt!.table!.id)!
    if (isDerived(rt.target.type)) this.column(tctx.t.id, rt.target)
    if (f.type === 'lookup') {
      rt.kind = 'list'
      for (const r of ctx.t.records) {
        const items = this.items(ctx, f, r)
        if (items.length) col.set(r.id, items)
      }
      return col
    }
    const agg = f.options.agg ?? 'sum'
    const def = ROLLUP_AGGS.find((a) => a.agg === agg) ?? ROLLUP_AGGS[0]
    let kind: ValueKind = def.kind
    for (const r of ctx.t.records) {
      const v = rollup(agg, this.items(ctx, f, r))
      if (v === undefined) continue
      if (typeof v === 'string' && def.kind === 'date' && v.length > 10) kind = 'datetime'
      col.set(r.id, v)
    }
    rt.kind = kind
    return col
  }
}

/** Appends the lookup items of one cell value: numbers stay numbers, the rest become text. */
function pushItems(out: any[], f: Field, v: any) {
  if (v === undefined || v === null || v === '') return
  switch (f.type) {
    case 'number':
    case 'autonumber':
    case 'rating':
    case 'progress':
      if (typeof v === 'number') out.push(v)
      return
    case 'checkbox':
      out.push(!!v)
      return
    case 'select': {
      const c = choiceOf(f, v)
      if (c) out.push(c.name)
      return
    }
    case 'multiselect':
      for (const id of Array.isArray(v) ? v : []) {
        const c = choiceOf(f, id)
        if (c) out.push(c.name)
      }
      return
    case 'attachment':
      for (const a of (Array.isArray(v) ? v : []) as AttachmentValue[]) out.push(a.name)
      return
    case 'created_time':
    case 'modified_time':
      if (typeof v === 'number') out.push(fmtDateTime(v))
      return
    case 'link':
      for (const id of Array.isArray(v) ? v : []) {
        const t = f.rt?.titles?.get(id)
        if (t !== undefined) out.push(t)
      }
      return
    case 'lookup':
    case 'formula':
      if (Array.isArray(v)) for (const x of v) x !== null && x !== undefined && x !== '' && out.push(x)
      else out.push(v)
      return
    default:
      out.push(v)
  }
}

function rollup(agg: RollupAgg, items: any[]): any {
  switch (agg) {
    case 'count':
      return items.length
    case 'unique':
      return new Set(items.map((x) => (typeof x === 'string' ? x.trim().toLowerCase() : x))).size
    case 'concat':
    case 'concat_unique': {
      const list = items.map((x) => (typeof x === 'boolean' ? (x ? '✓' : '') : String(x))).filter(Boolean)
      const out = agg === 'concat' ? list : [...new Set(list)]
      return out.length ? out.join(', ') : undefined
    }
    case 'earliest':
    case 'latest': {
      const ds = items.filter((x): x is string => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}/.test(x)).sort()
      return ds.length ? (agg === 'earliest' ? ds[0] : ds[ds.length - 1]) : undefined
    }
  }
  const nums: number[] = []
  for (let i = 0; i < items.length; i++) {
    const x = items[i]
    const n = typeof x === 'number' ? x : typeof x === 'string' ? Number(x.replace(/[,\s]/g, '')) : NaN
    if (isFinite(n)) nums.push(n)
  }
  if (!nums.length) return agg === 'sum' && items.length === 0 ? undefined : agg === 'sum' ? 0 : undefined
  let sum = 0
  let min = Infinity
  let max = -Infinity
  for (let i = 0; i < nums.length; i++) {
    const x = nums[i]
    sum += x
    if (x < min) min = x
    if (x > max) max = x
  }
  return agg === 'sum' ? sum : agg === 'avg' ? sum / nums.length : agg === 'min' ? min : max
}

/** Pseudo field describing how a computed field's values are shown, sorted and filtered. */
function baseOf(f: Field): Field {
  const rt = f.rt!
  const kind = rt.kind ?? 'text'
  if (f.type === 'lookup') return f
  if (f.type === 'rollup') {
    const t = rt.target
    const agg = f.options.agg ?? 'sum'
    if (t && t.type === 'progress' && (agg === 'avg' || agg === 'min' || agg === 'max'))
      return { ...f, type: 'progress', options: { precision: f.options.precision ?? t.options.precision } }
    if (kind === 'number') {
      const inherit = t && (agg === 'sum' || agg === 'min' || agg === 'max' || agg === 'avg') && t.type === 'number'
      const precision = f.options.precision ?? (inherit ? t.options.precision : undefined) ?? (agg === 'avg' ? 2 : undefined)
      return { ...f, type: 'number', options: { precision, thousands: f.options.thousands ?? (inherit ? t.options.thousands : undefined) } }
    }
  }
  switch (kind) {
    case 'number':
      return { ...f, type: 'number', options: { precision: f.options.precision, thousands: f.options.thousands } }
    case 'date':
    case 'datetime':
      return { ...f, type: 'date', options: { time: kind === 'datetime' } }
    case 'checkbox':
      return { ...f, type: 'checkbox', options: {} }
    default:
      return { ...f, type: 'text', options: {} }
  }
}

/**
 * Lightweight lazy derived record wrapper: avoids cloning `{ ...r.data }` dictionaries across 100k rows
 * while `cellValue(r, f)` reads raw fields via `r._raw.data` and derived fields via `f.rt.getValue(r)`.
 * Accessing `.data` directly (e.g. in unit tests or JSON serialization) lazily materializes and caches the merged object.
 */
class DerivedRec implements Rec {
  readonly id: string
  readonly seq: number
  readonly doc_id?: string
  readonly sort: number
  readonly created_at: number
  readonly updated_at: number
  readonly _raw: Rec
  private readonly _cols: readonly (readonly [string, Column])[]
  _data?: Record<string, any>

  constructor(raw: Rec, cols: readonly (readonly [string, Column])[]) {
    this.id = raw.id
    this.seq = raw.seq
    if (raw.doc_id !== undefined) this.doc_id = raw.doc_id
    this.sort = raw.sort
    this.created_at = raw.created_at
    this.updated_at = raw.updated_at
    this._raw = raw
    this._cols = cols
  }

  get data(): Record<string, any> {
    let d = this._data
    if (!d) {
      d = { ...this._raw.data }
      for (let i = 0; i < this._cols.length; i++) {
        const [fid, col] = this._cols[i]
        const v = col.get(this.id)
        if (v === undefined) delete d[fid]
        else d[fid] = v
      }
      this._data = d
    }
    return d
  }

  /** Pins historical values on a superseded record right before in-place column map mutation. */
  _pin() {
    if (!this._data) void this.data
  }

  _ownVal(fid: string): any {
    if (this._data) return this._data[fid]
    for (let i = 0; i < this._cols.length; i++) {
      if (this._cols[i][0] === fid) return this._cols[i][1].get(this.id)
    }
    return undefined
  }

  toJSON() {
    return {
      id: this.id,
      seq: this.seq,
      data: this.data,
      ...(this.doc_id !== undefined && { doc_id: this.doc_id }),
      sort: this.sort,
      created_at: this.created_at,
      updated_at: this.updated_at,
    }
  }
}

function attachFieldReader(f: Field, col: Column): Field {
  if (!f.rt) return f
  const fid = f.id
  f.rt.getValue = (r: Rec) => (r instanceof DerivedRec && r._data ? r._data[fid] : col.get(r.id))
  return f
}

// derived records are reused while their raw record and computed values stay the same
const derivedRecs = new WeakMap<Rec, DerivedRec>()
const derivedTables = new WeakMap<TableData, TableData>()

export interface DerivedTransition {
  prev: TableData
  orderOrMembershipChanged: boolean
  changedRecIds: Set<string>
  changedFieldIds: Set<string> | 'all'
}

const derivedTransitions = new WeakMap<TableData, DerivedTransition>()

export function getDerivedTransition(t: TableData): DerivedTransition | undefined {
  return derivedTransitions.get(t)
}

// Register view cache transition hooks with engine.ts so all views share 1 incremental viewRecords cache
registerViewCacheHooks(getDerivedTransition, (t, id) => tableLookup(t).recById.get(id))

interface ErrorColState {
  type: 'error'
  fieldId: string
  col: Column
}

interface FormulaColState {
  type: 'formula'
  fieldId: string
  col: Column
  kindCodes: Map<string, number>
  kindCounts: Int32Array
  rawOriginals: Map<string, any>
  inferredKind: ValueKind
  mixedCoerced: boolean
  volatileToday: boolean
  volatileNow: boolean
  run: (r: Rec) => Value
}

interface LookupColState {
  type: 'lookup'
  fieldId: string
  col: Column
  linkFieldId: string
  targetTableId: string
  isSelfLink: boolean
  targetField: Field
  targetRecs: Map<string, Rec>
  targetCol?: Column
}

interface RollupColState {
  type: 'rollup'
  fieldId: string
  col: Column
  linkFieldId: string
  targetTableId: string
  isSelfLink: boolean
  targetField: Field
  targetRecs: Map<string, Rec>
  targetCol?: Column
  agg: RollupAgg
  defKind: ValueKind
  datetimeCount: number
  inferredKind: ValueKind
}

type ColState = ErrorColState | FormulaColState | LookupColState | RollupColState

interface LinkIndexState {
  fieldId: string
  targetTableId: string
  isSelf: boolean
  titles: Map<string, string>
  /** Tracked when downstream formulas/lookups/rollups depend on this link field */
  tracked: boolean
  /** sourceRecId -> linked targetRecIds */
  forward: Map<string, string[]>
  /** targetRecId -> referencing sourceRecIds */
  reverse: Map<string, Set<string>>
  /** computed fieldIds reading titles or values through this link */
  consumers: string[]
}

interface IncrementalPlan {
  out: TableData
  fields: Field[]
  computedIds: string[]
  colStates: Map<string, ColState>
  linkStates: Map<string, LinkIndexState>
  dispatch: ReaderDispatch
  /** fieldId -> immediate downstream computed fieldIds */
  dependents: Map<string, string[]>
  /** topological order of non-error computed fieldIds */
  topoOrder: string[]
  lastNowMs: number
  lastDayStartMs: number
  consumed: boolean
}

const incrementalPlans = new WeakMap<TableData, IncrementalPlan>()

function sameValue(a: any, b: any) {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i])
  return false
}

function extractLinkIds(r: Rec, linkFieldId: string): string[] {
  const raw = rawRecordData(r)[linkFieldId]
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: string[] = []
  for (let i = 0; i < raw.length; i++) if (typeof raw[i] === 'string') out.push(raw[i])
  return out
}

/** Chain raw TableModel transitions back to a previously derived TableData snapshot (if within 16 steps). */
function resolveTransition(t: TableData): { plan?: IncrementalPlan; trans: TableTransition } | undefined {
  const first = getTableTransition(t)
  if (!first) return undefined
  let cur: TableTransition = {
    prev: first.prev,
    schemaChanged: first.schemaChanged,
    linkedChanged: first.linkedChanged,
    orderOrMembershipChanged: first.orderOrMembershipChanged,
    dirtyRecIds: new Set(first.dirtyRecIds),
    deletedRecIds: new Set(first.deletedRecIds),
    dirtyFieldIds: first.dirtyFieldIds === 'all' ? 'all' : new Set(first.dirtyFieldIds),
  }
  for (let depth = 0; depth < 16; depth++) {
    const plan = incrementalPlans.get(cur.prev)
    if (plan) return { plan, trans: cur }
    if (derivedTables.has(cur.prev) || !cur.prev.fields.some(NEEDS_DERIVE)) return { trans: cur }
    const earlier = getTableTransition(cur.prev)
    if (!earlier) return undefined
    const mergedDirty = new Set(earlier.dirtyRecIds)
    for (const id of cur.deletedRecIds) mergedDirty.delete(id)
    for (const id of cur.dirtyRecIds) mergedDirty.add(id)
    const mergedDeleted = new Set(earlier.deletedRecIds)
    for (const id of cur.dirtyRecIds) mergedDeleted.delete(id)
    for (const id of cur.deletedRecIds) mergedDeleted.add(id)
    let mergedFields: Set<string> | 'all' = 'all'
    if (earlier.dirtyFieldIds !== 'all' && cur.dirtyFieldIds !== 'all') {
      mergedFields = new Set(earlier.dirtyFieldIds)
      for (const id of cur.dirtyFieldIds) mergedFields.add(id)
    }
    cur = {
      prev: earlier.prev,
      schemaChanged: earlier.schemaChanged || cur.schemaChanged,
      linkedChanged: earlier.linkedChanged || cur.linkedChanged,
      orderOrMembershipChanged: earlier.orderOrMembershipChanged || cur.orderOrMembershipChanged,
      dirtyRecIds: mergedDirty,
      deletedRecIds: mergedDeleted,
      dirtyFieldIds: mergedFields,
    }
  }
  return undefined
}

/**
 * Builds a per-column IncrementalPlan reusing Evaluator's single-pass formula closures & maps.
 * Isolates errors, cycles, TODAY()/NOW() volatility, and self-links per column node instead of bailing out globally!
 */
function buildIncrementalPlan(t: TableData, ev: Evaluator, ctx: TableCtx, computed: Field[], cols: Column[], out: TableData): IncrementalPlan | undefined {
  const depsOf = new Map<string, Set<string>>()
  const linkConsumers = new Map<string, Set<string>>()
  const addLinkConsumer = (linkFid: string, consumerFid: string) => {
    let s = linkConsumers.get(linkFid)
    if (!s) linkConsumers.set(linkFid, (s = new Set()))
    s.add(consumerFid)
  }

  // Bail out ONLY if a self-link targets a derivedprimary title or lookup targets a derived field on another linked table that isn't flat
  const primary = ctx.fields[0]
  if (primary && (isDerived(primary.type) || primary.type === 'link')) {
    if (ctx.fields.some((f) => f.type === 'link' && f.options.table === t.id)) return undefined
  }

  const healthyComputed: Field[] = []
  for (const f of computed) {
    if (f.rt?.error) continue
    if (f.type === 'formula') {
      const a = analyzeFormulaDeps(ctx, f.options.expr?.trim() ?? '')
      depsOf.set(f.id, new Set(a.deps))
      for (const d of a.deps) {
        const df = ctx.byId.get(d)
        if (df?.type === 'link') addLinkConsumer(df.id, f.id)
      }
      healthyComputed.push(f)
    } else if (f.type === 'lookup' || f.type === 'rollup') {
      const link = f.options.link ? ctx.byId.get(f.options.link) : undefined
      const target = f.rt?.target
      if (!link || !link.rt?.table || !target) continue
      const isSelf = link.rt.table.id === t.id
      // External linked table whose target is itself derived: bail out on linked edits only, still fine locally
      const deps = new Set<string>([link.id])
      if (isSelf) deps.add(target.id)
      depsOf.set(f.id, deps)
      addLinkConsumer(link.id, f.id)
      healthyComputed.push(f)
    }
  }

  // Topological sort over healthy computed fields
  const healthySet = new Set(healthyComputed.map((f) => f.id))
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const f of healthyComputed) inDegree.set(f.id, 0)
  for (const [fid, deps] of depsOf) {
    for (const d of deps) {
      let list = dependents.get(d)
      if (!list) dependents.set(d, (list = []))
      list.push(fid)
      if (healthySet.has(d)) inDegree.set(fid, (inDegree.get(fid) ?? 0) + 1)
    }
  }
  const queue: string[] = []
  for (const [fid, deg] of inDegree) if (deg === 0) queue.push(fid)
  const topoOrder: string[] = []
  while (queue.length) {
    const id = queue.shift()!
    topoOrder.push(id)
    for (const nxt of dependents.get(id) ?? []) {
      if (!healthySet.has(nxt)) continue
      const deg = inDegree.get(nxt)! - 1
      inDegree.set(nxt, deg)
      if (deg === 0) queue.push(nxt)
    }
  }
  if (topoOrder.length !== healthyComputed.length) return undefined

  // Build LinkIndexState (reverse link index built ONLY when downstream computed columns consume the link!)
  const linkStates = new Map<string, LinkIndexState>()
  for (const f of ctx.fields) {
    if (f.type !== 'link' || f.rt?.error || !f.rt?.table || !f.rt?.titles) continue
    const consumers = [...(linkConsumers.get(f.id) ?? [])]
    const tracked = consumers.length > 0
    const forward = new Map<string, string[]>()
    const reverse = new Map<string, Set<string>>()
    if (tracked) {
      for (const r of t.records) {
        const ids = extractLinkIds(r, f.id)
        if (!ids.length) continue
        forward.set(r.id, ids)
        for (let i = 0; i < ids.length; i++) {
          const tid = ids[i]
          let s = reverse.get(tid)
          if (!s) reverse.set(tid, (s = new Set()))
          s.add(r.id)
        }
      }
    }
    linkStates.set(f.id, {
      fieldId: f.id,
      targetTableId: f.rt.table.id,
      isSelf: f.rt.table.id === t.id,
      titles: f.rt.titles,
      tracked,
      forward,
      reverse,
      consumers,
    })
  }

  const colStates = new Map<string, ColState>()
  // Re-point Evaluator's rootDispatch so existing compiled formula closures read directly from live colStates!
  ev.rootDispatch.read = (g: Field, r: Rec) => (!isDerived(g.type) ? cellValue(r, g) : colStates.get(g.id)?.col.get(r.id))

  for (let idx = 0; idx < computed.length; idx++) {
    const f = computed[idx]
    const col = cols[idx]
    if (f.rt?.error) {
      colStates.set(f.id, { type: 'error', fieldId: f.id, col })
      continue
    }
    if (f.type === 'formula') {
      const art = ev.formulaArtifacts.get(f.id)
      if (!art) return undefined
      const depInfo = analyzeFormulaDeps(ctx, f.options.expr?.trim() ?? '')
      colStates.set(f.id, {
        type: 'formula',
        fieldId: f.id,
        col: art.col,
        kindCodes: art.kindCodes,
        kindCounts: art.kindCounts,
        rawOriginals: art.rawOriginals,
        inferredKind: art.inferredKind,
        mixedCoerced: art.mixedCoerced,
        volatileToday: depInfo.volatileToday,
        volatileNow: depInfo.volatileNow,
        run: art.run,
      })
    } else {
      const link = ctx.byId.get(f.options.link!)!
      const target = f.rt!.target!
      const tctx = ev.ctx(link.rt!.table!.id)
      if (!tctx) return undefined
      const isSelfLink = tctx.t.id === t.id
      const targetCol = isDerived(target.type) ? ev.column(tctx.t.id, target) : undefined
      if (f.type === 'lookup') {
        colStates.set(f.id, {
          type: 'lookup',
          fieldId: f.id,
          col,
          linkFieldId: link.id,
          targetTableId: tctx.t.id,
          isSelfLink,
          targetField: target,
          targetRecs: tctx.recs,
          targetCol,
        })
      } else {
        const agg = f.options.agg ?? 'sum'
        const def = ROLLUP_AGGS.find((a) => a.agg === agg) ?? ROLLUP_AGGS[0]
        let datetimeCount = 0
        if (def.kind === 'date') {
          for (const v of col.values()) if (typeof v === 'string' && v.length > 10) datetimeCount++
        }
        colStates.set(f.id, {
          type: 'rollup',
          fieldId: f.id,
          col,
          linkFieldId: link.id,
          targetTableId: tctx.t.id,
          isSelfLink,
          targetField: target,
          targetRecs: tctx.recs,
          targetCol,
          agg,
          defKind: def.kind,
          datetimeCount,
          inferredKind: f.rt!.kind ?? def.kind,
        })
      }
    }
  }

  const nowMs = Date.now()
  return {
    out,
    fields: ctx.fields,
    computedIds: computed.map((f) => f.id),
    colStates,
    linkStates,
    dispatch: ev.rootDispatch,
    dependents,
    topoOrder,
    lastNowMs: nowMs,
    lastDayStartMs: dayStart(nowMs),
    consumed: false,
  }
}

function evalLinkedItems(st: LookupColState | RollupColState, r: Rec, liveSelfCol?: Column): any[] {
  const ids = rawRecordData(r)[st.linkFieldId]
  const out: any[] = []
  if (!Array.isArray(ids)) return out
  const targetCol = liveSelfCol ?? st.targetCol
  for (let i = 0; i < ids.length; i++) {
    const rec = st.targetRecs.get(ids[i])
    if (!rec) continue
    const val = targetCol ? targetCol.get(rec.id) : cellValue(rec, st.targetField)
    pushItems(out, st.targetField, val)
  }
  return out
}

function cloneColState(st: ColState): ColState {
  if (st.type === 'formula') {
    return {
      ...st,
      col: new Map(st.col),
      kindCodes: new Map(st.kindCodes),
      kindCounts: new Int32Array(st.kindCounts),
      rawOriginals: new Map(st.rawOriginals),
    }
  }
  if (st.type === 'error') return { ...st, col: new Map() }
  return { ...st, col: new Map(st.col) }
}

function cloneLinkState(ls: LinkIndexState): LinkIndexState {
  const forward = new Map<string, string[]>()
  for (const [k, v] of ls.forward) forward.set(k, v)
  const reverse = new Map<string, Set<string>>()
  for (const [k, s] of ls.reverse) reverse.set(k, new Set(s))
  return { ...ls, titles: new Map(ls.titles), forward, reverse }
}

function updateReverseLinkForRec(ls: LinkIndexState, recId: string, nextIds: string[]) {
  const prevIds = ls.forward.get(recId)
  if (prevIds) {
    for (let i = 0; i < prevIds.length; i++) {
      const set = ls.reverse.get(prevIds[i])
      if (set) {
        set.delete(recId)
        if (set.size === 0) ls.reverse.delete(prevIds[i])
      }
    }
  }
  if (nextIds.length > 0) {
    ls.forward.set(recId, nextIds)
    for (let i = 0; i < nextIds.length; i++) {
      let set = ls.reverse.get(nextIds[i])
      if (!set) ls.reverse.set(nextIds[i], (set = new Set()))
      set.add(recId)
    }
  } else {
    ls.forward.delete(recId)
  }
}

function tryIncrementalDerive(t: TableData, plan: IncrementalPlan, trans: TableTransition): TableData | undefined {
  if (trans.schemaChanged) return undefined

  // Validate linked table changes: handle record-level linked edits incrementally via reverse index;
  // fall back cleanly to full Evaluator only if a new linked table appeared/disappeared or changed schema.
  const linkedDirtyTargets = new Map<string /* targetTableId */, { nextTable: TableData; trans: TableTransition }>()
  if (trans.linkedChanged) {
    const prevLinked = plan.out.linked ?? {}
    const curLinked = t.linked ?? {}
    const prevKeys = Object.keys(prevLinked)
    const curKeys = Object.keys(curLinked)
    if (prevKeys.length !== curKeys.length) return undefined
    for (const tid of curKeys) {
      if (curLinked[tid] === prevLinked[tid]) continue
      if (!prevLinked[tid]) return undefined
      const ltTrans = getTableTransition(curLinked[tid])
      if (!ltTrans || ltTrans.prev !== prevLinked[tid] || ltTrans.schemaChanged) return undefined
      // If any lookup/rollup targets a *derived* field on the mutated external linked table, let full Evaluator run
      for (const st of plan.colStates.values()) {
        if ((st.type === 'lookup' || st.type === 'rollup') && st.targetTableId === tid && st.targetCol) {
          return undefined
        }
      }
      linkedDirtyTargets.set(tid, { nextTable: curLinked[tid], trans: ltTrans })
    }
  }

  const lk = tableLookup(t)
  const prevLk = tableLookup(plan.out)

  let colStates = plan.colStates
  let linkStates = plan.linkStates
  let dispatch = plan.dispatch
  let nextFields = plan.fields
  const fieldsCloned = () => {
    if (nextFields === plan.fields) nextFields = plan.fields.map((f) => (f.rt ? { ...f, rt: { ...f.rt } } : f))
    return nextFields
  }

  if (plan.consumed) {
    colStates = new Map()
    for (const [k, st] of plan.colStates) colStates.set(k, cloneColState(st))
    linkStates = new Map()
    for (const [k, ls] of plan.linkStates) linkStates.set(k, cloneLinkState(ls))
    dispatch = { read: (g: Field, r: Rec) => (!isDerived(g.type) ? cellValue(r, g) : colStates.get(g.id)?.col.get(r.id)) }
    const fCloned = fieldsCloned()
    const byId = new Map(fCloned.map((f) => [f.id, f]))
    for (const [fid, ls] of linkStates) {
      const f = byId.get(fid)
      if (f?.rt) f.rt.titles = ls.titles
    }
    for (const [fid, st] of colStates) {
      const f = byId.get(fid)
      if (f) attachFieldReader(f, st.col)
      if (st.type === 'formula' && f) {
        const c = compileFormula({ fields: fCloned }, f.options.expr?.trim() ?? '', (g, r) => dispatch.read(g, r))
        if (!c.ok) return undefined
        st.run = c.run
      }
    }
  } else {
    plan.consumed = true
    dispatch.read = (g: Field, r: Rec) => (!isDerived(g.type) ? cellValue(r, g) : colStates.get(g.id)?.col.get(r.id))
  }

  // Update self-link & external-link titles and reverse link indexes
  const primary = nextFields[0]
  const primaryDirty =
    primary && (trans.dirtyFieldIds === 'all' || trans.dirtyFieldIds.has(primary.id) || trans.deletedRecIds.size > 0 || trans.orderOrMembershipChanged)

  // Extra dirty rows per computed field triggered via reverse link index
  const extraDirtyByCol = new Map<string, Set<string>>()
  const addExtraDirty = (colId: string, recId: string) => {
    if (!lk.recById.has(recId)) return
    let s = extraDirtyByCol.get(colId)
    if (!s) extraDirtyByCol.set(colId, (s = new Set()))
    s.add(recId)
  }

  for (const ls of linkStates.values()) {
    if (ls.isSelf) {
      if (primaryDirty) {
        const nextTitles = new Map(ls.titles)
        for (const delId of trans.deletedRecIds) nextTitles.delete(delId)
        for (const dirtyId of trans.dirtyRecIds) {
          const r = lk.recById.get(dirtyId)
          if (r) nextTitles.set(dirtyId, recordTitle(primary, r))
        }
        ls.titles = nextTitles
        const f = fieldsCloned().find((x) => x.id === ls.fieldId)
        if (f?.rt) {
          f.rt.titles = nextTitles
          f.rt.table = t
        }
        if (ls.tracked) {
          for (const changedTargetId of [...trans.dirtyRecIds, ...trans.deletedRecIds]) {
            for (const srcId of ls.reverse.get(changedTargetId) ?? []) {
              for (const cid of ls.consumers) addExtraDirty(cid, srcId)
            }
          }
        }
      }
      if (ls.tracked) {
        for (const delId of trans.deletedRecIds) updateReverseLinkForRec(ls, delId, [])
        if (trans.dirtyFieldIds === 'all' || trans.dirtyFieldIds.has(ls.fieldId) || trans.orderOrMembershipChanged) {
          for (const dirtyId of trans.dirtyRecIds) {
            const r = lk.recById.get(dirtyId)
            if (r) updateReverseLinkForRec(ls, dirtyId, extractLinkIds(r, ls.fieldId))
          }
        }
      }
    } else {
      // External linked table
      if (ls.tracked) {
        for (const delId of trans.deletedRecIds) updateReverseLinkForRec(ls, delId, [])
        if (trans.dirtyFieldIds === 'all' || trans.dirtyFieldIds.has(ls.fieldId) || trans.orderOrMembershipChanged) {
          for (const dirtyId of trans.dirtyRecIds) {
            const r = lk.recById.get(dirtyId)
            if (r) updateReverseLinkForRec(ls, dirtyId, extractLinkIds(r, ls.fieldId))
          }
        }
      }
      const ltChange = linkedDirtyTargets.get(ls.targetTableId)
      if (ltChange) {
        const ltPrimary = ltChange.nextTable.fields[0]
        const ltLk = tableLookup(ltChange.nextTable)
        const nextTitles = new Map(ls.titles)
        for (const delId of ltChange.trans.deletedRecIds) nextTitles.delete(delId)
        for (const dirtyId of ltChange.trans.dirtyRecIds) {
          const r = ltLk.recById.get(dirtyId)
          if (r) nextTitles.set(dirtyId, recordTitle(ltPrimary, r))
        }
        ls.titles = nextTitles
        cachedTitleMaps.set(ltChange.nextTable, nextTitles)
        const f = fieldsCloned().find((x) => x.id === ls.fieldId)
        if (f?.rt) {
          f.rt.titles = nextTitles
          f.rt.table = ltChange.nextTable
        }
        if (ls.tracked) {
          for (const changedTargetId of [...ltChange.trans.dirtyRecIds, ...ltChange.trans.deletedRecIds]) {
            for (const srcId of ls.reverse.get(changedTargetId) ?? []) {
              for (const cid of ls.consumers) addExtraDirty(cid, srcId)
            }
          }
        }
      }
    }
  }

  // Update targetRecs on Lookup/Rollup states for self-links and mutated linked tables
  for (const st of colStates.values()) {
    if (st.type === 'lookup' || st.type === 'rollup') {
      if (st.isSelfLink) {
        st.targetRecs = lk.recById
        if (trans.dirtyFieldIds === 'all' || trans.dirtyFieldIds.has(st.targetField.id) || trans.deletedRecIds.size > 0) {
          const ls = linkStates.get(st.linkFieldId)
          if (ls) {
            for (const changedTargetId of [...trans.dirtyRecIds, ...trans.deletedRecIds]) {
              for (const srcId of ls.reverse.get(changedTargetId) ?? []) addExtraDirty(st.fieldId, srcId)
            }
          }
        }
      } else {
        const ltChange = linkedDirtyTargets.get(st.targetTableId)
        if (ltChange) st.targetRecs = tableLookup(ltChange.nextTable).recById
      }
    }
  }

  // Check TODAY() / NOW() clock rollover per volatile formula column
  const nowMs = Date.now()
  const todayMs = dayStart(nowMs)
  const fullRefreshCols = new Set<string>()
  for (const [fid, st] of colStates) {
    if (st.type === 'formula') {
      if ((st.volatileNow && nowMs !== plan.lastNowMs) || (st.volatileToday && todayMs !== plan.lastDayStartMs)) {
        fullRefreshCols.add(fid)
      }
    }
  }

  // 1. Determine affected computed fields in topological order
  const affectedSet = new Set<string>()
  if (trans.dirtyFieldIds === 'all') {
    for (const fid of plan.topoOrder) affectedSet.add(fid)
  } else {
    const queue = [...trans.dirtyFieldIds, ...extraDirtyByCol.keys(), ...fullRefreshCols]
    for (const fid of extraDirtyByCol.keys()) affectedSet.add(fid)
    for (const fid of fullRefreshCols) affectedSet.add(fid)
    while (queue.length) {
      const cur = queue.pop()!
      for (const nxt of plan.dependents.get(cur) ?? []) {
        if (!affectedSet.has(nxt)) {
          affectedSet.add(nxt)
          queue.push(nxt)
        }
      }
    }
  }
  const affected = plan.topoOrder.filter((id) => affectedSet.has(id))

  // Propagate extraDirtyByCol downstream along the DAG (including self-link hops!)
  const allTouchedRecIds = new Set<string>(trans.dirtyRecIds)
  for (const s of extraDirtyByCol.values()) for (const id of s) allTouchedRecIds.add(id)

  // Pin historical DerivedRec snapshots on plan.out BEFORE mutating any stolen `st.col` map in place!
  const pinPrevRec = (id: string) => {
    const prevRec = prevLk.recById.get(id)
    if (prevRec instanceof DerivedRec) prevRec._pin()
  }
  for (const id of trans.deletedRecIds) pinPrevRec(id)
  for (const id of allTouchedRecIds) pinPrevRec(id)

  const kindChangedFields = new Map<string, ValueKind>()

  withFormulaBatch(() => {
    for (const fid of affected) {
      const st = colStates.get(fid)!
      if (st.type === 'error') continue

      const isFullCol = fullRefreshCols.has(fid)
      let rowIdsForCol: Iterable<string>
      if (isFullCol) {
        rowIdsForCol = t.records.map((r) => r.id)
      } else {
        const extra = extraDirtyByCol.get(fid)
        if (extra && extra.size > 0) {
          const combined = new Set(trans.dirtyRecIds)
          for (const id of extra) {
            combined.add(id)
            allTouchedRecIds.add(id)
            pinPrevRec(id)
          }
          rowIdsForCol = combined
        } else {
          rowIdsForCol = trans.dirtyRecIds
        }
      }

      const dirtyRecsForCol: Rec[] = []
      for (const id of rowIdsForCol) {
        const r = lk.recById.get(id)
        if (r) {
          if (!isFullCol) pinPrevRec(id)
          dirtyRecsForCol.push(r)
        }
      }

      // Propagate extra dirty rows downstream (both same-row formulas and self-link lookup/rollup hops)
      const propagateDownstreamRows = (changedIds: string[]) => {
        const extra = extraDirtyByCol.get(fid)
        for (const nxtFid of plan.dependents.get(fid) ?? []) {
          const nxtSt = colStates.get(nxtFid)
          if ((nxtSt?.type === 'lookup' || nxtSt?.type === 'rollup') && nxtSt.isSelfLink && nxtSt.targetField.id === fid) {
            const ls = linkStates.get(nxtSt.linkFieldId)
            if (ls) {
              for (let i = 0; i < changedIds.length; i++) {
                for (const srcId of ls.reverse.get(changedIds[i]) ?? []) addExtraDirty(nxtFid, srcId)
              }
            }
          } else if (extra && extra.size > 0) {
            for (const id of extra) addExtraDirty(nxtFid, id)
          }
          if (isFullCol) fullRefreshCols.add(nxtFid)
        }
      }

      if (st.type === 'formula') {
        const removeRow = (id: string) => {
          const prevCode = st.kindCodes.get(id)
          if (prevCode !== undefined) {
            st.kindCounts[prevCode] = Math.max(0, st.kindCounts[prevCode] - 1)
            st.kindCodes.delete(id)
          }
          st.rawOriginals.delete(id)
          st.col.delete(id)
        }
        if (isFullCol) {
          st.col = new Map()
          st.kindCodes = new Map()
          st.kindCounts = new Int32Array(7)
          st.rawOriginals = new Map()
          const f = fieldsCloned().find((x) => x.id === fid)
          if (f) attachFieldReader(f, st.col)
        } else {
          for (const id of trans.deletedRecIds) removeRow(id)
          for (const r of dirtyRecsForCol) removeRow(r.id)
        }

        const evalResults: [string, any, number][] = []
        for (const r of dirtyRecsForCol) {
          const { value, kind } = toCellValue(st.run(r))
          if (value === undefined) continue
          const code = kind ? KIND_TO_CODE[kind] : 0
          if (code) {
            st.kindCodes.set(r.id, code)
            st.kindCounts[code]++
          }
          evalResults.push([r.id, value, code])
        }

        const { kind: nextKind, mixedCoerced: nextMixed } = inferFormulaKindFromCounts(st.kindCounts)
        if (nextMixed !== st.mixedCoerced && !isFullCol) {
          // Clone st.col before whole-column coercion flip so historical DerivedRec snapshots stay untouched!
          const newCol: Column = new Map()
          const nextRawOriginals = new Map<string, any>()
          // First copy existing untouched rows from old st.col / st.rawOriginals
          for (const [id, oldVal] of st.col) {
            const rawVal = st.rawOriginals.has(id) ? st.rawOriginals.get(id) : oldVal
            if (nextMixed && typeof rawVal !== 'string' && !Array.isArray(rawVal)) {
              nextRawOriginals.set(id, rawVal)
              newCol.set(id, plain(rawVal))
            } else {
              newCol.set(id, rawVal)
            }
          }
          // Now insert newly evaluated dirty rows
          for (const [id, rawVal] of evalResults) {
            if (nextMixed && typeof rawVal !== 'string' && !Array.isArray(rawVal)) {
              nextRawOriginals.set(id, rawVal)
              newCol.set(id, plain(rawVal))
            } else {
              newCol.set(id, rawVal)
            }
          }
          st.col = newCol
          st.rawOriginals = nextRawOriginals
          st.mixedCoerced = nextMixed
          const f = fieldsCloned().find((x) => x.id === fid)
          if (f) attachFieldReader(f, st.col)
          for (const r of t.records) allTouchedRecIds.add(r.id)
        } else {
          st.mixedCoerced = nextMixed
          for (const [id, rawVal] of evalResults) {
            if (nextMixed && typeof rawVal !== 'string' && !Array.isArray(rawVal)) {
              st.rawOriginals.set(id, rawVal)
              st.col.set(id, plain(rawVal))
            } else {
              st.col.set(id, rawVal)
            }
          }
          if (isFullCol) for (const r of t.records) allTouchedRecIds.add(r.id)
        }
        if (nextKind !== st.inferredKind) {
          st.inferredKind = nextKind
          kindChangedFields.set(fid, nextKind)
        }
        propagateDownstreamRows(dirtyRecsForCol.map((r) => r.id))
      } else if (st.type === 'lookup') {
        const liveSelfCol = st.isSelfLink && isDerived(st.targetField.type) ? colStates.get(st.targetField.id)?.col : undefined
        for (const id of trans.deletedRecIds) st.col.delete(id)
        for (const r of dirtyRecsForCol) {
          const items = evalLinkedItems(st, r, liveSelfCol)
          if (items.length) st.col.set(r.id, items)
          else st.col.delete(r.id)
        }
        propagateDownstreamRows(dirtyRecsForCol.map((r) => r.id))
      } else {
        const liveSelfCol = st.isSelfLink && isDerived(st.targetField.type) ? colStates.get(st.targetField.id)?.col : undefined
        const removeRollup = (id: string) => {
          if (st.defKind === 'date') {
            const old = st.col.get(id)
            if (typeof old === 'string' && old.length > 10) st.datetimeCount = Math.max(0, st.datetimeCount - 1)
          }
          st.col.delete(id)
        }
        for (const id of trans.deletedRecIds) removeRollup(id)
        for (const r of dirtyRecsForCol) {
          removeRollup(r.id)
          const v = rollup(st.agg, evalLinkedItems(st, r, liveSelfCol))
          if (v !== undefined) {
            if (st.defKind === 'date' && typeof v === 'string' && v.length > 10) st.datetimeCount++
            st.col.set(r.id, v)
          }
        }
        const nextKind: ValueKind = st.defKind === 'date' && st.datetimeCount > 0 ? 'datetime' : st.defKind
        if (nextKind !== st.inferredKind) {
          st.inferredKind = nextKind
          kindChangedFields.set(fid, nextKind)
        }
        propagateDownstreamRows(dirtyRecsForCol.map((r) => r.id))
      }
    }
  })

  if (kindChangedFields.size > 0) {
    const fCloned = fieldsCloned()
    for (let i = 0; i < fCloned.length; i++) {
      const f = fCloned[i]
      const nk = kindChangedFields.get(f.id)
      if (!nk || !f.rt) continue
      f.rt.kind = nk
      f.rt.base = baseOf(f)
      const col = colStates.get(f.id)?.col
      if (col) attachFieldReader(f, col)
    }
  }

  // 3. Build derived records array in O(|allTouchedRecIds|) without cloning `{ ...r.data }`!
  let records: Rec[]
  if (plan.computedIds.length === 0) {
    records = t.records
  } else {
    const computedCols = plan.computedIds.map((fid) => [fid, colStates.get(fid)!.col] as const)
    const buildDerivedRec = (r: Rec): DerivedRec => {
      const prev = derivedRecs.get(r)
      if (prev && computedCols.every(([fid, col]) => sameValue(prev._ownVal(fid), col.get(r.id)))) return prev
      const outRec = new DerivedRec(r, computedCols)
      derivedRecs.set(r, outRec)
      return outRec
    }

    if (!trans.orderOrMembershipChanged && t.records.length === plan.out.records.length) {
      records = [...plan.out.records]
      for (const id of allTouchedRecIds) {
        const idx = lk.recIndexById.get(id)
        if (idx !== undefined) records[idx] = buildDerivedRec(t.records[idx])
      }
    } else {
      records = new Array<Rec>(t.records.length)
      for (let i = 0; i < t.records.length; i++) records[i] = buildDerivedRec(t.records[i])
    }
  }

  const out: TableData = { ...t, fields: nextFields, records }
  // Share recIndexById directly with derived TableData so tableLookup(out) never rebuilds a 100k index Map!
  if (!trans.orderOrMembershipChanged && allTouchedRecIds.size * 4 < records.length) {
    const recById = new Map(prevLk.recById)
    for (const id of allTouchedRecIds) {
      const idx = lk.recIndexById.get(id)
      if (idx !== undefined) recById.set(id, records[idx])
    }
    setTableLookup(out, {
      fieldById: nextFields === plan.fields ? prevLk.fieldById : new Map(nextFields.map((f) => [f.id, f])),
      viewById: t.views === plan.out.views ? prevLk.viewById : lk.viewById,
      recById,
      recIndexById: lk.recIndexById,
      maxSeq: lk.maxSeq,
    })
  }

  derivedTables.set(t, out)
  incrementalPlans.set(t, {
    out,
    fields: nextFields,
    computedIds: plan.computedIds,
    colStates,
    linkStates,
    dispatch,
    dependents: plan.dependents,
    topoOrder: plan.topoOrder,
    lastNowMs: nowMs,
    lastDayStartMs: todayMs,
    consumed: false,
  })

  let changedFieldIds: Set<string> | 'all' = 'all'
  if (trans.dirtyFieldIds !== 'all' && kindChangedFields.size === 0) {
    changedFieldIds = new Set(trans.dirtyFieldIds)
    for (const fid of affected) changedFieldIds.add(fid)
    if (primaryDirty) for (const ls of linkStates.values()) if (ls.isSelf) changedFieldIds.add(ls.fieldId)
    for (const ls of linkStates.values()) if (linkedDirtyTargets.has(ls.targetTableId)) changedFieldIds.add(ls.fieldId)
  }
  derivedTransitions.set(out, {
    prev: plan.out,
    orderOrMembershipChanged: trans.orderOrMembershipChanged,
    changedRecIds: allTouchedRecIds,
    changedFieldIds,
  })
  return out
}

/** The table with computed values filled in (the same object when it has none). */
export function derive(t: TableData): TableData {
  if (!t.fields.some(NEEDS_DERIVE)) {
    const resolved = resolveTransition(t)
    if (resolved && !resolved.trans.schemaChanged) {
      derivedTransitions.set(t, {
        prev: resolved.trans.prev,
        orderOrMembershipChanged: resolved.trans.orderOrMembershipChanged,
        changedRecIds: new Set(resolved.trans.dirtyRecIds),
        changedFieldIds: resolved.trans.dirtyFieldIds === 'all' ? 'all' : new Set(resolved.trans.dirtyFieldIds),
      })
    }
    return t
  }
  const hit = derivedTables.get(t)
  if (hit) return hit

  const resolved = resolveTransition(t)
  if (resolved?.plan) {
    const fast = tryIncrementalDerive(t, resolved.plan, resolved.trans)
    if (fast) return fast
  }

  const ev = new Evaluator(t)
  const ctx = ev.ctx(t.id)!
  const computed = ctx.fields.filter((f) => isDerived(f.type))
  const cols = computed.map((f) => ev.column(t.id, f))
  for (let i = 0; i < computed.length; i++) {
    const f = computed[i]
    if (f.rt) {
      f.rt.base = baseOf(f)
      attachFieldReader(f, cols[i])
    }
  }

  // Link-only tables (0 formula/lookup/rollup columns) require ZERO record or data clones!
  let records: Rec[]
  if (computed.length === 0) {
    records = t.records
  } else {
    const computedCols = computed.map((f, i) => [f.id, cols[i]] as const)
    records = new Array<Rec>(t.records.length)
    for (let i = 0; i < t.records.length; i++) {
      const r = t.records[i]
      const prev = derivedRecs.get(r)
      if (prev && computedCols.every(([fid, col]) => sameValue(prev._ownVal(fid), col.get(r.id)))) {
        records[i] = prev
      } else {
        const outRec = new DerivedRec(r, computedCols)
        derivedRecs.set(r, outRec)
        records[i] = outRec
      }
    }
  }

  const out: TableData = { ...t, fields: ctx.fields, records }
  // Share recIndexById from raw tableLookup so tableLookup(out) only builds recById once
  const rawLk = tableLookup(t)
  const outRecById =
    records === t.records
      ? rawLk.recById
      : (() => {
          const m = new Map<string, Rec>()
          for (let i = 0; i < records.length; i++) m.set(records[i].id, records[i])
          return m
        })()
  setTableLookup(out, {
    fieldById: new Map(ctx.fields.map((f) => [f.id, f])),
    viewById: rawLk.viewById,
    recById: outRecById,
    recIndexById: rawLk.recIndexById,
    maxSeq: rawLk.maxSeq,
  })

  derivedTables.set(t, out)
  const plan = buildIncrementalPlan(t, ev, ctx, computed, cols, out)
  if (plan) incrementalPlans.set(t, plan)
  return out
}
