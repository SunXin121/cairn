// Computed fields: formula, link titles, lookup and rollup.
//
// The server stores raw values only. derive() returns a copy of the table whose records
// carry the computed values in `data` (so display, filtering, sorting, grouping and
// summaries treat them like stored values) and whose fields carry runtime info (`rt`):
// the linked table and record titles of link fields, the inferred value kind of formulas
// and a pseudo "base" field used to format, sort and filter the computed values.
//
// Columns are computed lazily per (table, field), so formulas may use other formulas,
// lookups may target formulas or lookups of the linked table, and cycles are detected.

import { cellValue, choiceOf, displayText, fmtDateTime } from './engine'
import { analyzeFormulaDeps, compileFormula, toCellValue, type Value } from './formula'
import { getTableTransition, tableLookup, type TableTransition } from './model'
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

interface TableCtx {
  t: TableData
  fields: Field[]
  byId: Map<string, Field>
  recs: Map<string, Rec>
  titles?: Map<string, string>
}

// Reuse record maps and primary titles for unchanged linked TableData snapshots across edits
const cachedRecMaps = new WeakMap<TableData, Map<string, Rec>>()
const cachedTitleMaps = new WeakMap<TableData, Map<string, string>>()

function getRecMap(t: TableData): Map<string, Rec> {
  let m = cachedRecMaps.get(t)
  if (!m) {
    m = new Map(t.records.map((r) => [r.id, r]))
    cachedRecMaps.set(t, m)
  }
  return m
}

class Evaluator {
  private tables = new Map<string, TableCtx>()
  private cols = new Map<string, Column>()
  private busy = new Map<string, Field>()

  constructor(root: TableData) {
    const all = [root, ...Object.values(root.linked ?? {}).filter((x) => x.id !== root.id)]
    for (const t of all) {
      const fields = t.fields.map((f) => (NEEDS_DERIVE(f) ? { ...f, rt: {} as FieldRuntime } : f))
      this.tables.set(t.id, { t, fields, byId: new Map(fields.map((f) => [f.id, f])), recs: getRecMap(t) })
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
    for (const r of ctx.t.records) m.set(r.id, (primary && !isDerived(primary.type) && primary.type !== 'link' ? displayText(primary, cellValue(r, primary)) : '') || '未命名记录')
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
    const c = compileFormula({ fields: ctx.fields }, src, (g, r) => this.value(ctx.t.id, g, r))
    if (!c.ok) {
      rt.error = c.error
      return col
    }
    const kinds = new Set<ValueKind>()
    for (const r of ctx.t.records) {
      const { value, kind } = toCellValue(c.run(r))
      if (value === undefined) continue
      col.set(r.id, value)
      if (kind) kinds.add(kind)
    }
    rt.kind = kinds.size === 0 ? 'text' : kinds.size === 1 ? [...kinds][0] : kinds.size === 2 && kinds.has('date') && kinds.has('datetime') ? 'datetime' : 'text'
    if (rt.kind === 'text' && kinds.size > 1) for (const [id, v] of col) if (typeof v !== 'string' && !Array.isArray(v)) col.set(id, plain(v))
    return col
  }

  /** Values of the target field over a record's linked records, flattened. */
  private items(ctx: TableCtx, f: Field, r: Rec): any[] {
    const link = ctx.byId.get(f.options.link!)!
    const target = f.rt!.target!
    const tctx = this.tables.get(link.rt!.table!.id)!
    const ids = r.data[link.id]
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
    // make sure a computed target knows its kind before its values are read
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

const plain = (v: any) => (typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v))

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
  const nums = items.map((x) => (typeof x === 'number' ? x : typeof x === 'string' ? Number(x.replace(/[,\s]/g, '')) : NaN)).filter((x) => isFinite(x))
  if (!nums.length) return agg === 'sum' && items.length === 0 ? undefined : agg === 'sum' ? 0 : undefined
  let sum = 0
  let min = Infinity
  let max = -Infinity
  for (const x of nums) {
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
    // averages / extremes of progress stay progress; of numbers inherit the number format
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

// derived records are reused while their raw record and computed values stay the same
const derivedRecs = new WeakMap<Rec, Rec>()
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

interface FormulaColState {
  type: 'formula'
  fieldId: string
  col: Column
  rawKinds: Map<string, { rawVal: any; kind?: ValueKind }>
  kindCounts: Map<ValueKind, number>
  inferredKind: ValueKind
  mixedCoerced: boolean
  run: (r: Rec) => Value
}

interface LookupColState {
  type: 'lookup'
  fieldId: string
  col: Column
  linkFieldId: string
  targetField: Field
  targetRecs: Map<string, Rec>
  targetCol?: Column
}

interface RollupColState {
  type: 'rollup'
  fieldId: string
  col: Column
  linkFieldId: string
  targetField: Field
  targetRecs: Map<string, Rec>
  targetCol?: Column
  agg: RollupAgg
  defKind: ValueKind
  datetimeCount: number
  inferredKind: ValueKind
}

type ColState = FormulaColState | LookupColState | RollupColState

interface IncrementalPlan {
  out: TableData
  fields: Field[]
  computedIds: string[]
  colStates: Map<string, ColState>
  /** fieldId -> immediate downstream computed fieldIds */
  dependents: Map<string, string[]>
  /** topological order of computed fieldIds */
  topoOrder: string[]
  consumed: boolean
}

const incrementalPlans = new WeakMap<TableData, IncrementalPlan>()

function sameValue(a: any, b: any) {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i])
  return false
}

function inferFormulaKind(kindCounts: Map<ValueKind, number>): { kind: ValueKind; mixedCoerced: boolean } {
  const active: ValueKind[] = []
  for (const [k, n] of kindCounts) if (n > 0) active.push(k)
  const kind: ValueKind =
    active.length === 0
      ? 'text'
      : active.length === 1
        ? active[0]
        : active.length === 2 && (kindCounts.get('date') ?? 0) > 0 && (kindCounts.get('datetime') ?? 0) > 0
          ? 'datetime'
          : 'text'
  return { kind, mixedCoerced: kind === 'text' && active.length > 1 }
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

/** Build an incremental DAG plan after a full Evaluator run when the table has no errors, cycles, volatility, or self-links. */
function buildIncrementalPlan(t: TableData, ev: Evaluator, ctx: TableCtx, computed: Field[], cols: Column[], out: TableData): IncrementalPlan | undefined {
  // Bail out cleanly on self-links or schema errors/cycles so full Evaluator owns those edge cases
  for (const f of ctx.fields) {
    if (f.rt?.error) return undefined
    if (f.type === 'link' && f.options.table === t.id) return undefined
  }
  const depsOf = new Map<string, Set<string>>()
  for (const f of computed) {
    if (f.type === 'formula') {
      const a = analyzeFormulaDeps(ctx, f.options.expr?.trim() ?? '')
      if (a.volatile) return undefined
      depsOf.set(f.id, a.deps)
    } else if (f.type === 'lookup' || f.type === 'rollup') {
      depsOf.set(f.id, new Set(f.options.link ? [f.options.link] : []))
    }
  }
  // Topological sort over computed fields
  const computedSet = new Set(computed.map((f) => f.id))
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const f of computed) inDegree.set(f.id, 0)
  for (const [fid, deps] of depsOf) {
    for (const d of deps) {
      let list = dependents.get(d)
      if (!list) dependents.set(d, (list = []))
      list.push(fid)
      if (computedSet.has(d)) inDegree.set(fid, (inDegree.get(fid) ?? 0) + 1)
    }
  }
  const queue: string[] = []
  for (const [fid, deg] of inDegree) if (deg === 0) queue.push(fid)
  const topoOrder: string[] = []
  while (queue.length) {
    const id = queue.shift()!
    topoOrder.push(id)
    for (const nxt of dependents.get(id) ?? []) {
      if (!computedSet.has(nxt)) continue
      const deg = inDegree.get(nxt)! - 1
      inDegree.set(nxt, deg)
      if (deg === 0) queue.push(nxt)
    }
  }
  if (topoOrder.length !== computed.length) return undefined

  const colStates = new Map<string, ColState>()
  // Shared reader across all compiled incremental formulas; reads live colStates
  const readCell = (g: Field, r: Rec) => (!isDerived(g.type) ? cellValue(r, g) : colStates.get(g.id)?.col.get(r.id))

  for (let idx = 0; idx < computed.length; idx++) {
    const f = computed[idx]
    const col = new Map(cols[idx])
    if (f.type === 'formula') {
      const src = f.options.expr?.trim() ?? ''
      const compiled = compileFormula({ fields: ctx.fields }, src, readCell)
      if (!compiled.ok) return undefined
      const rawKinds = new Map<string, { rawVal: any; kind?: ValueKind }>()
      const kindCounts = new Map<ValueKind, number>()
      for (const r of t.records) {
        const { value, kind } = toCellValue(compiled.run(r))
        if (value === undefined) continue
        rawKinds.set(r.id, { rawVal: value, kind })
        if (kind) kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1)
      }
      const { kind, mixedCoerced } = inferFormulaKind(kindCounts)
      colStates.set(f.id, {
        type: 'formula',
        fieldId: f.id,
        col,
        rawKinds,
        kindCounts,
        inferredKind: kind,
        mixedCoerced,
        run: compiled.run,
      })
    } else {
      const link = ctx.byId.get(f.options.link!)
      const target = f.rt?.target
      const tctx = link?.rt?.table ? ev.ctx(link.rt.table.id) : undefined
      if (!link || !target || !tctx) return undefined
      const targetCol = isDerived(target.type) ? ev.column(tctx.t.id, target) : undefined
      if (f.type === 'lookup') {
        colStates.set(f.id, {
          type: 'lookup',
          fieldId: f.id,
          col,
          linkFieldId: link.id,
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

  return {
    out,
    fields: ctx.fields,
    computedIds: computed.map((f) => f.id),
    colStates,
    dependents,
    topoOrder,
    consumed: false,
  }
}

function evalLinkedItems(st: LookupColState | RollupColState, r: Rec): any[] {
  const ids = r.data[st.linkFieldId]
  const out: any[] = []
  if (!Array.isArray(ids)) return out
  for (const id of ids) {
    const rec = st.targetRecs.get(id)
    if (!rec) continue
    const val = st.targetCol ? st.targetCol.get(rec.id) : cellValue(rec, st.targetField)
    pushItems(out, st.targetField, val)
  }
  return out
}

function cloneColState(st: ColState): ColState {
  if (st.type === 'formula') {
    return {
      ...st,
      col: new Map(st.col),
      rawKinds: new Map(st.rawKinds),
      kindCounts: new Map(st.kindCounts),
    }
  }
  return { ...st, col: new Map(st.col) }
}

function tryIncrementalDerive(t: TableData, plan: IncrementalPlan, trans: TableTransition): TableData | undefined {
  if (trans.schemaChanged || trans.linkedChanged) return undefined
  // Only steal Maps in O(1) on the primary linear edit chain; clone if branched
  let colStates = plan.colStates
  if (plan.consumed) {
    colStates = new Map()
    for (const [k, st] of plan.colStates) colStates.set(k, cloneColState(st))
    // Re-bind formula closures if cloned so they read the cloned colStates
    const byId = new Map(plan.fields.map((f) => [f.id, f]))
    const readCloned = (g: Field, r: Rec) => (!isDerived(g.type) ? cellValue(r, g) : colStates.get(g.id)?.col.get(r.id))
    for (const [fid, st] of colStates) {
      if (st.type === 'formula') {
        const f = byId.get(fid)!
        const c = compileFormula({ fields: plan.fields }, f.options.expr?.trim() ?? '', readCloned)
        if (!c.ok) return undefined
        st.run = c.run
      }
    }
  } else {
    plan.consumed = true
  }

  // 1. Determine affected computed fields in topological order
  const affectedSet = new Set<string>()
  if (trans.dirtyFieldIds === 'all') {
    for (const fid of plan.topoOrder) affectedSet.add(fid)
  } else {
    const queue = [...trans.dirtyFieldIds]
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

  const lk = tableLookup(t)
  const dirtyRecs: Rec[] = []
  for (const id of trans.dirtyRecIds) {
    const r = lk.recById.get(id)
    if (r) dirtyRecs.push(r)
  }

  // 2. Update affected computed columns ONLY for deleted + dirty rows
  let nextFields = plan.fields
  const kindChangedFields = new Map<string, ValueKind>()

  for (const fid of affected) {
    const st = colStates.get(fid)!
    if (st.type === 'formula') {
      const removeRow = (id: string) => {
        const prev = st.rawKinds.get(id)
        if (prev) {
          if (prev.kind) st.kindCounts.set(prev.kind, Math.max(0, (st.kindCounts.get(prev.kind) ?? 1) - 1))
          st.rawKinds.delete(id)
        }
        st.col.delete(id)
      }
      for (const id of trans.deletedRecIds) removeRow(id)
      for (const r of dirtyRecs) removeRow(r.id)
      for (const r of dirtyRecs) {
        const { value, kind } = toCellValue(st.run(r))
        if (value === undefined) continue
        st.rawKinds.set(r.id, { rawVal: value, kind })
        if (kind) st.kindCounts.set(kind, (st.kindCounts.get(kind) ?? 0) + 1)
      }
      const { kind: nextKind, mixedCoerced: nextMixed } = inferFormulaKind(st.kindCounts)
      if (nextMixed !== st.mixedCoerced) {
        st.col.clear()
        for (const [id, entry] of st.rawKinds) {
          const v = nextMixed && typeof entry.rawVal !== 'string' && !Array.isArray(entry.rawVal) ? plain(entry.rawVal) : entry.rawVal
          st.col.set(id, v)
        }
        st.mixedCoerced = nextMixed
        // When mixed text coercion flips across the whole column, touch all rows for that field
        for (const r of t.records) trans.dirtyRecIds.add(r.id)
      } else {
        for (const r of dirtyRecs) {
          const entry = st.rawKinds.get(r.id)
          if (!entry) continue
          const v = nextMixed && typeof entry.rawVal !== 'string' && !Array.isArray(entry.rawVal) ? plain(entry.rawVal) : entry.rawVal
          st.col.set(r.id, v)
        }
      }
      if (nextKind !== st.inferredKind) {
        st.inferredKind = nextKind
        kindChangedFields.set(fid, nextKind)
      }
    } else if (st.type === 'lookup') {
      for (const id of trans.deletedRecIds) st.col.delete(id)
      for (const r of dirtyRecs) {
        const items = evalLinkedItems(st, r)
        if (items.length) st.col.set(r.id, items)
        else st.col.delete(r.id)
      }
    } else {
      const removeRollup = (id: string) => {
        if (st.defKind === 'date') {
          const old = st.col.get(id)
          if (typeof old === 'string' && old.length > 10) st.datetimeCount = Math.max(0, st.datetimeCount - 1)
        }
        st.col.delete(id)
      }
      for (const id of trans.deletedRecIds) removeRollup(id)
      for (const r of dirtyRecs) {
        removeRollup(r.id)
        const v = rollup(st.agg, evalLinkedItems(st, r))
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
    }
  }

  if (kindChangedFields.size > 0) {
    nextFields = plan.fields.map((f) => {
      const nk = kindChangedFields.get(f.id)
      if (!nk || !f.rt) return f
      const updated: Field = { ...f, rt: { ...f.rt, kind: nk } }
      updated.rt!.base = baseOf(updated)
      return updated
    })
  }

  // 3. Build derived records array in O(|dirtyRecIds|) when order/membership didn't change!
  const computedCols = plan.computedIds.map((fid) => [fid, colStates.get(fid)!.col] as const)
  const buildDerivedRec = (r: Rec): Rec => {
    const prev = derivedRecs.get(r)
    if (prev && computedCols.every(([fid, col]) => sameValue(prev.data[fid], col.get(r.id)))) return prev
    const data = { ...r.data }
    for (const [fid, col] of computedCols) {
      const v = col.get(r.id)
      if (v === undefined) delete data[fid]
      else data[fid] = v
    }
    const outRec = { ...r, data }
    derivedRecs.set(r, outRec)
    return outRec
  }

  let records: Rec[]
  if (!trans.orderOrMembershipChanged && t.records.length === plan.out.records.length) {
    records = [...plan.out.records]
    for (const id of trans.dirtyRecIds) {
      const idx = lk.recIndexById.get(id)
      if (idx !== undefined) records[idx] = buildDerivedRec(t.records[idx])
    }
  } else {
    records = t.records.map(buildDerivedRec)
  }

  const out: TableData = { ...t, fields: nextFields, records }
  derivedTables.set(t, out)
  incrementalPlans.set(t, {
    out,
    fields: nextFields,
    computedIds: plan.computedIds,
    colStates,
    dependents: plan.dependents,
    topoOrder: plan.topoOrder,
    consumed: false,
  })

  let changedFieldIds: Set<string> | 'all' = 'all'
  if (trans.dirtyFieldIds !== 'all' && kindChangedFields.size === 0) {
    changedFieldIds = new Set(trans.dirtyFieldIds)
    for (const fid of affected) changedFieldIds.add(fid)
  }
  derivedTransitions.set(out, {
    prev: plan.out,
    orderOrMembershipChanged: trans.orderOrMembershipChanged,
    changedRecIds: new Set(trans.dirtyRecIds),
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
  for (const f of ctx.fields) if (f.rt && isDerived(f.type)) f.rt.base = baseOf(f)
  const records = t.records.map((r) => {
    const prev = derivedRecs.get(r)
    if (prev && computed.every((f, i) => sameValue(prev.data[f.id], cols[i].get(r.id)))) return prev
    const data = { ...r.data }
    computed.forEach((f, i) => {
      const v = cols[i].get(r.id)
      if (v === undefined) delete data[f.id]
      else data[f.id] = v
    })
    const out = { ...r, data }
    derivedRecs.set(r, out)
    return out
  })
  const out = { ...t, fields: ctx.fields, records }
  derivedTables.set(t, out)
  const plan = buildIncrementalPlan(t, ev, ctx, computed, cols, out)
  if (plan) incrementalPlans.set(t, plan)
  return out
}

