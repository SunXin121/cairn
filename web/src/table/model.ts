// Client-side table state. Every change is expressed as a list of ops (see types.ts):
// applied to local state immediately, persisted to IndexedDB outbox (`cairn_outbox`) with a
// unique `batch_id` for offline resilience & idempotent server retries, recorded with its
// inverse for undo / redo, and rebased live at 60fps when remote `/api/events` SSE ops arrive.

import { useSyncExternalStore } from 'react'
import { api, ApiError } from '../api'
import { toast } from '../components/dialog'
import { listOutboxBatches, putOutboxBatch, removeOutboxBatch } from '../sync/outbox'
import { onTableOps, type TableOpsEvent } from '../sync/realtime'
import { derive } from './compute'
import { cellValue, choiceCollector, convertValue, isEmptyValue } from './engine'
import type { Choice, Field, FieldOptions, FieldType, Op, Rec, TableData, View, ViewConfig, ViewType } from './types'
import { isComputed, newId } from './types'

export type SyncState = 'saved' | 'saving' | 'offline' | 'error'

interface HistoryEntry {
  forward: Op[]
  inverse: Op[]
}

interface PendingBatch {
  batch_id: string
  base_rev?: number
  ops: Op[]
  created_at: number
}

export interface TableTransition {
  prev: TableData
  schemaChanged: boolean
  linkedChanged: boolean
  orderOrMembershipChanged: boolean
  dirtyRecIds: Set<string>
  deletedRecIds: Set<string>
  dirtyFieldIds: Set<string> | 'all'
}

export interface TableLookup {
  fieldById: Map<string, Field>
  viewById: Map<string, View>
  recById: Map<string, Rec>
  recIndexById: Map<string, number>
  maxSeq: number
}

const transitions = new WeakMap<TableData, TableTransition>()
const lookups = new WeakMap<TableData, TableLookup>()

export function getTableTransition(t: TableData): TableTransition | undefined {
  return transitions.get(t)
}

export function setTableLookup(t: TableData, lk: TableLookup) {
  lookups.set(t, lk)
}

export function tableLookup(t: TableData): TableLookup {
  let hit = lookups.get(t)
  if (!hit) {
    const recById = new Map<string, Rec>()
    const recIndexById = new Map<string, number>()
    let maxSeq = 0
    for (let i = 0; i < t.records.length; i++) {
      const r = t.records[i]
      recById.set(r.id, r)
      recIndexById.set(r.id, i)
      if (r.seq > maxSeq) maxSeq = r.seq
    }
    hit = {
      fieldById: new Map(t.fields.map((f) => [f.id, f])),
      viewById: new Map(t.views.map((v) => [v.id, v])),
      recById,
      recIndexById,
      maxSeq,
    }
    lookups.set(t, hit)
  }
  return hit
}

const sameCellJSON = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  return JSON.stringify(a) === JSON.stringify(b)
}

const clone = <T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)))

function bySortSeq(a: Rec, b: Rec) {
  return a.sort - b.sort || a.seq - b.seq
}

const linkIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/**
 * Two-way links: the server keeps the paired field of the other table in sync. The local
 * copy of that table (t.linked) is updated in O(|edits|) via tableLookup(lt).recIndexById
 * rather than scanning all O(R_linked) records, and records a TableTransition for incremental derive.
 */
function mirrorLinks(t: TableData, fields: Field[], changes: { rec: string; before: Record<string, any>; after: Record<string, any> }[]): TableData['linked'] {
  let linked = t.linked
  if (!linked) return linked
  const pairs = fields.filter((f) => f.type === 'link' && f.options.pair && f.options.table && f.options.table !== t.id && linked![f.options.table])
  if (!pairs.length) return linked
  const edits = new Map<string, Map<string, Map<string, [Set<string>, Set<string>]>>>()
  for (const c of changes)
    for (const f of pairs) {
      if (!(f.id in c.before) && !(f.id in c.after)) continue
      const before = new Set(linkIds(c.before[f.id]))
      const after = new Set(linkIds(c.after[f.id]))
      const touch = (target: string, add: boolean) => {
        let byRec = edits.get(f.options.table!)
        if (!byRec) edits.set(f.options.table!, (byRec = new Map()))
        let byField = byRec.get(target)
        if (!byField) byRec.set(target, (byField = new Map()))
        let e = byField.get(f.options.pair!)
        if (!e) byField.set(f.options.pair!, (e = [new Set(), new Set()]))
        e[add ? 0 : 1].add(c.rec)
        e[add ? 1 : 0].delete(c.rec)
      }
      for (const id of after) if (!before.has(id)) touch(id, true)
      for (const id of before) if (!after.has(id)) touch(id, false)
    }
  if (!edits.size) return linked
  linked = { ...linked }
  for (const [tid, byRec] of edits) {
    const lt = linked[tid]
    const lk = tableLookup(lt)
    let nextRecords: Rec[] | null = null
    const dirtyRecIds = new Set<string>()
    const dirtyFieldIds = new Set<string>()
    for (const [recId, byField] of byRec) {
      const idx = lk.recIndexById.get(recId)
      if (idx === undefined) continue
      const r = lt.records[idx]
      const data = { ...r.data }
      for (const [fid, [add, remove]] of byField) {
        const list = linkIds(data[fid]).filter((id) => !remove.has(id))
        for (const id of add) if (!list.includes(id)) list.push(id)
        if (list.length) data[fid] = list
        else delete data[fid]
        dirtyFieldIds.add(fid)
      }
      if (!nextRecords) nextRecords = [...lt.records]
      nextRecords[idx] = { ...r, data }
      dirtyRecIds.add(recId)
    }
    if (!nextRecords) continue
    const nextLt: TableData = { ...lt, records: nextRecords }
    transitions.set(nextLt, {
      prev: lt,
      schemaChanged: false,
      linkedChanged: false,
      orderOrMembershipChanged: false,
      dirtyRecIds,
      deletedRecIds: new Set(),
      dirtyFieldIds,
    })
    if (dirtyRecIds.size * 4 < nextRecords.length) {
      const recById = new Map(lk.recById)
      for (const id of dirtyRecIds) {
        const idx = lk.recIndexById.get(id)
        if (idx !== undefined) recById.set(id, nextRecords[idx])
      }
      lookups.set(nextLt, {
        fieldById: lk.fieldById,
        viewById: lk.viewById,
        recById,
        recIndexById: lk.recIndexById,
        maxSeq: lk.maxSeq,
      })
    }
    linked[tid] = nextLt
  }
  return linked
}

/** Pure local application of ops, mirroring the server. */
export function applyOps(t: TableData, ops: Op[]): TableData {
  let fields = t.fields
  let views = t.views
  let records = t.records
  let recordsDirty = false
  const prevLookup = lookups.get(t)
  let index: Map<string, number> | null = prevLookup ? prevLookup.recIndexById : null
  let indexShared = index !== null
  const recIndex = () => {
    if (!index) {
      index = new Map(records.map((r, i) => [r.id, i]))
      indexShared = false
    }
    return index
  }
  const now = Date.now()
  let schemaChanged = false
  let membershipChanged = false
  const dirtyRecIds = new Set<string>()
  const deletedRecIds = new Set<string>()
  let dirtyFieldIds: Set<string> | 'all' = new Set<string>()
  const markFieldDirty = (fid: string) => {
    if (dirtyFieldIds !== 'all') dirtyFieldIds.add(fid)
  }
  const hasPairs = !!t.linked && t.fields.some((f) => f.type === 'link' && f.options.pair)
  const linkChanges: { rec: string; before: Record<string, any>; after: Record<string, any> }[] = []
  for (const op of ops) {
    switch (op.op) {
      case 'field.create':
        if (fields.some((f) => f.id === op.id)) break
        fields = [...fields, { id: op.id, name: op.name, type: op.type, options: op.options ?? {}, sort: op.sort }].sort((a, b) => a.sort - b.sort)
        schemaChanged = true
        dirtyFieldIds = 'all'
        break
      case 'field.update':
        fields = fields
          .map((f) =>
            f.id === op.id
              ? { ...f, ...(op.name !== undefined && { name: op.name }), ...(op.type && { type: op.type }), ...(op.options && { options: op.options }), ...(op.sort !== undefined && { sort: op.sort }) }
              : f,
          )
          .sort((a, b) => a.sort - b.sort)
        schemaChanged = true
        dirtyFieldIds = 'all'
        break
      case 'field.delete':
        fields = fields.filter((f) => f.id !== op.id)
        records = records.map((r) => {
          if (!(op.id in r.data)) return r
          const data = { ...r.data }
          delete data[op.id]
          return { ...r, data }
        })
        index = null
        indexShared = false
        schemaChanged = true
        dirtyFieldIds = 'all'
        break
      case 'view.create':
        if (views.some((v) => v.id === op.id)) break
        views = [...views, { id: op.id, name: op.name, type: op.type, config: op.config ?? {}, sort: op.sort }].sort((a, b) => a.sort - b.sort)
        break
      case 'view.update':
        views = views
          .map((v) => (v.id === op.id ? { ...v, ...(op.name !== undefined && { name: op.name }), ...(op.config && { config: op.config }), ...(op.sort !== undefined && { sort: op.sort }) } : v))
          .sort((a, b) => a.sort - b.sort)
        break
      case 'view.delete':
        views = views.filter((v) => v.id !== op.id)
        break
      case 'record.create': {
        const existingIdx = recIndex().get(op.id)
        if (existingIdx !== undefined) {
          // Idempotent rebase when an op is replayed on top of a record already present
          const cur = records[existingIdx]
          const mergedData = { ...cur.data }
          for (const [k, v] of Object.entries(op.data)) {
            if (v !== null && v !== undefined) mergedData[k] = v
            markFieldDirty(k)
          }
          if (records === t.records) records = [...records]
          records[existingIdx] = { ...cur, data: mergedData, sort: op.sort }
          recordsDirty = true
          dirtyRecIds.add(op.id)
          break
        }
        const data: Record<string, any> = {}
        for (const [k, v] of Object.entries(op.data)) {
          if (v !== null && v !== undefined) data[k] = v
          markFieldDirty(k)
        }
        for (const f of fields) {
          if (f.type === 'autonumber' || f.type === 'created_time' || f.type === 'modified_time') markFieldDirty(f.id)
        }
        if (hasPairs) linkChanges.push({ rec: op.id, before: {}, after: data })
        const created: Rec = { id: op.id, seq: op.seq, data, sort: op.sort, created_at: op.created_at ?? now, updated_at: now }
        if (records === t.records) records = [...records]
        const newIdx = records.length
        records.push(created)
        if (index) {
          if (indexShared) {
            index = new Map(index)
            indexShared = false
          }
          index.set(op.id, newIdx)
        }
        recordsDirty = true
        membershipChanged = true
        deletedRecIds.delete(op.id)
        dirtyRecIds.add(op.id)
        break
      }
      case 'record.update': {
        const i = recIndex().get(op.id)
        if (i === undefined) break
        const r = records[i]
        const data = { ...r.data }
        if (op.data) {
          for (const [k, v] of Object.entries(op.data)) {
            if (v === null || v === undefined) delete data[k]
            else data[k] = v
            markFieldDirty(k)
          }
          for (const f of fields) if (f.type === 'modified_time') markFieldDirty(f.id)
        }
        if (records === t.records) records = [...records]
        if (hasPairs && op.data) linkChanges.push({ rec: r.id, before: r.data, after: data })
        records[i] = { ...r, data, updated_at: op.data ? now : r.updated_at, ...(op.sort !== undefined && { sort: op.sort }) }
        if (op.sort !== undefined) recordsDirty = true
        dirtyRecIds.add(r.id)
        break
      }
      case 'record.delete': {
        const i = recIndex().get(op.id)
        if (hasPairs && i !== undefined) linkChanges.push({ rec: op.id, before: records[i].data, after: Object.fromEntries(Object.keys(records[i].data).map((k) => [k, null])) })
        if (i !== undefined) {
          dirtyRecIds.delete(op.id)
          deletedRecIds.add(op.id)
          membershipChanged = true
          dirtyFieldIds = 'all'
        }
        records = records.filter((r) => r.id !== op.id)
        index = null
        indexShared = false
        break
      }
    }
  }
  if (recordsDirty) records = [...records].sort(bySortSeq)
  const linked = linkChanges.length ? mirrorLinks(t, fields, linkChanges) : t.linked
  const out: TableData = { ...t, fields, views, records, linked }
  transitions.set(out, {
    prev: t,
    schemaChanged,
    linkedChanged: linked !== t.linked,
    orderOrMembershipChanged: recordsDirty || membershipChanged,
    dirtyRecIds,
    deletedRecIds,
    dirtyFieldIds,
  })
  if (prevLookup && !schemaChanged && !recordsDirty && !membershipChanged && views === t.views && dirtyRecIds.size * 4 < records.length) {
    const recById = new Map(prevLookup.recById)
    for (const id of dirtyRecIds) {
      const idx = prevLookup.recIndexById.get(id)
      if (idx !== undefined) recById.set(id, records[idx])
    }
    lookups.set(out, {
      fieldById: prevLookup.fieldById,
      viewById: prevLookup.viewById,
      recById,
      recIndexById: prevLookup.recIndexById,
      maxSeq: prevLookup.maxSeq,
    })
  }
  return out
}

export interface CellChange {
  rec: string
  field: string
  value: any
}

const BACKOFF_DELAYS = [1500, 3000, 6000, 15000]

export class TableModel {
  state: TableData
  readonly readOnly: boolean
  recordsLoaded: boolean
  sync: SyncState = 'saved'
  /** records that stay visible until the view changes, so new / edited rows don't vanish */
  sticky = new Set<string>()
  private listeners = new Set<() => void>()
  private undoStack: HistoryEntry[] = []
  private redoStack: HistoryEntry[] = []
  /** Sealed batches queued to flush in FIFO order */
  private batches: PendingBatch[] = []
  /** Open batch coalescing rapid typing within the 400ms debounce window */
  private staging: PendingBatch | null = null
  private appliedBatchIds = new Set<string>()
  private timer = 0
  private retryTimer = 0
  private retryAttempt = 0
  private flushing: Promise<void> | null = null
  private loadingRecords: Promise<void> | null = null
  private onReload?: () => void
  private fetchTable?: (id: string) => Promise<TableData>
  private offOnline: (() => void) | null = null
  private offRealtime: (() => void) | null = null

  constructor(
    data: TableData,
    opts: { readOnly?: boolean; schemaOnly?: boolean; onReload?: () => void; fetchTable?: (id: string) => Promise<TableData> } = {},
  ) {
    this.state = { ...data, records: data.records.length ? [...data.records].sort(bySortSeq) : [] }
    this.readOnly = !!opts.readOnly
    this.recordsLoaded = !opts.schemaOnly
    this.onReload = opts.onReload
    this.fetchTable = opts.fetchTable
  }

  /** Lazily hydrates table records when transitioning from a schema-only Form view (`?records=0`) to a data view. */
  ensureRecords(): Promise<void> {
    if (this.recordsLoaded || !this.fetchTable) {
      this.recordsLoaded = true
      return Promise.resolve()
    }
    if (!this.loadingRecords) {
      this.loadingRecords = this.fetchTable(this.state.id)
        .then((full) => {
          this.recordsLoaded = true
          // Preserve current views/fields modified locally in Form designer while adopting full records + linked tables
          let base: TableData = {
            ...full,
            title: this.state.title,
            icon: this.state.icon,
            default_template_id: this.state.default_template_id,
            views: this.state.views,
            fields: this.state.fields,
            records: [...full.records].sort(bySortSeq),
          }
          for (const b of this.batches) base = applyOps(base, b.ops)
          if (this.staging) base = applyOps(base, this.staging.ops)
          this.state = base
          this.emit()
        })
        .finally(() => {
          this.loadingRecords = null
        })
    }
    return this.loadingRecords
  }

  /** Subscribes to `/api/events` SSE & `online` recovery for this table; returns cleanup fn. */
  connectRealtime(): () => void {
    this.disconnectRealtime()
    if (!this.readOnly && typeof window !== 'undefined') {
      const onOnline = () => {
        if (this.pending) {
          this.retryAttempt = 0
          void this.flush()
        }
      }
      window.addEventListener('online', onOnline)
      this.offOnline = () => window.removeEventListener('online', onOnline)
    }
    this.offRealtime = onTableOps((ev) => {
      if ((ev as any).type === 'table.resync' && ev.table_id === this.state.id) {
        if (this.recordsLoaded) this.onReload?.()
        return
      }
      if (ev.table_id === this.state.id) {
        this.applyRemoteEvent(ev)
      } else if (this.state.linked?.[ev.table_id] && ev.ops?.length) {
        const prevState = this.state
        const nextLinked = applyOps(prevState.linked![ev.table_id], ev.ops)
        const nextState: TableData = {
          ...prevState,
          linked: { ...prevState.linked, [ev.table_id]: nextLinked },
        }
        transitions.set(nextState, {
          prev: prevState,
          schemaChanged: false,
          linkedChanged: true,
          orderOrMembershipChanged: false,
          dirtyRecIds: new Set(),
          deletedRecIds: new Set(),
          dirtyFieldIds: new Set(),
        })
        this.state = nextState
        this.emit()
      }
    })
    return () => this.disconnectRealtime()
  }

  disconnectRealtime() {
    clearTimeout(this.timer)
    clearTimeout(this.retryTimer)
    this.offOnline?.()
    this.offOnline = null
    this.offRealtime?.()
    this.offRealtime = null
  }

  /** Replays any un-flushed offline batches from IndexedDB `cairn_outbox` and flushes them. */
  async hydrateOutbox(): Promise<number> {
    if (this.readOnly) return 0
    const saved = await listOutboxBatches(this.state.id)
    let replayed = 0
    for (const b of saved) {
      if (this.appliedBatchIds.has(b.batch_id)) continue
      this.appliedBatchIds.add(b.batch_id)
      this.state = applyOps(this.state, b.ops)
      this.batches.push({
        batch_id: b.batch_id,
        base_rev: b.base_rev,
        ops: b.ops,
        created_at: b.created_at,
      })
      replayed++
    }
    if (replayed > 0) {
      this.setSync(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'saving')
      this.emit()
      void this.flush()
    }
    return replayed
  }

  /** Applies an incoming remote `table.ops` SSE event in place without losing local undo/selection. */
  applyRemoteEvent(ev: TableOpsEvent): boolean {
    if (ev.table_id !== this.state.id) return false
    if (ev.batch_id && this.appliedBatchIds.has(ev.batch_id)) return false
    if (ev.batch_id) this.appliedBatchIds.add(ev.batch_id)

    let changed = false
    if (ev.ops?.length) {
      this.state = applyOps(this.state, ev.ops)
      changed = true
    }
    if (ev.record_doc?.record_id && ev.record_doc?.doc_id) {
      const { record_id, doc_id } = ev.record_doc
      const lk = tableLookup(this.state)
      const idx = lk.recIndexById.get(record_id)
      if (idx !== undefined && this.state.records[idx].doc_id !== doc_id) {
        const prev = this.state
        const nextRecords = [...prev.records]
        nextRecords[idx] = { ...nextRecords[idx], doc_id }
        const nextState = { ...prev, records: nextRecords }
        transitions.set(nextState, {
          prev,
          schemaChanged: false,
          linkedChanged: false,
          orderOrMembershipChanged: false,
          dirtyRecIds: new Set([record_id]),
          deletedRecIds: new Set(),
          dirtyFieldIds: new Set(),
        })
        this.state = nextState
        changed = true
      }
    }
    if (typeof ev.rev === 'number' && ev.rev !== this.state.rev) {
      const prev = this.state
      const nextState = { ...prev, rev: ev.rev }
      const existingTrans = transitions.get(prev)
      if (existingTrans && changed) {
        transitions.set(nextState, existingTrans)
      } else {
        transitions.set(nextState, {
          prev,
          schemaChanged: false,
          linkedChanged: false,
          orderOrMembershipChanged: false,
          dirtyRecIds: new Set(),
          deletedRecIds: new Set(),
          dirtyFieldIds: new Set(),
        })
      }
      this.state = nextState
      changed = true
    }
    if (changed) this.emit()
    return changed
  }

  /** Locally sets `doc_id` on a record right after `POST /api/tables/{id}/records/{rid}/doc`. */
  patchRecordDocId(recordId: string, docId: string) {
    const lk = tableLookup(this.state)
    const idx = lk.recIndexById.get(recordId)
    if (idx === undefined || this.state.records[idx].doc_id === docId) return
    const prev = this.state
    const nextRecords = [...prev.records]
    nextRecords[idx] = { ...nextRecords[idx], doc_id: docId }
    const nextState = { ...prev, records: nextRecords }
    transitions.set(nextState, {
      prev,
      schemaChanged: false,
      linkedChanged: false,
      orderOrMembershipChanged: false,
      dirtyRecIds: new Set([recordId]),
      deletedRecIds: new Set(),
      dirtyFieldIds: new Set(),
    })
    this.state = nextState
    this.emit()
  }

  /** The table with computed values (formulas, lookups…) and field runtime info. */
  get data(): TableData {
    return derive(this.state)
  }

  /** A field with its runtime info (link titles, formula kind…). */
  dataField(id: string) {
    return tableLookup(this.data).fieldById.get(id)
  }

  private loadingLinked = new Map<string, Promise<void>>()

  /** Loads a table for link fields (and the tables it links to) if it is not there yet. */
  ensureLinked(id: string): Promise<void> {
    if (!id || id === this.state.id || this.state.linked?.[id] || !this.fetchTable) return Promise.resolve()
    let p = this.loadingLinked.get(id)
    if (!p) {
      p = this.fetchTable(id)
        .then((t) => {
          const add: Record<string, TableData> = { ...(t.linked ?? {}), [t.id]: { ...t, linked: undefined, views: [] } }
          delete add[this.state.id]
          this.state = { ...this.state, linked: { ...add, ...(this.state.linked ?? {}) } }
          this.emit()
        })
        .finally(() => this.loadingLinked.delete(id))
      this.loadingLinked.set(id, p)
    }
    return p
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  getSnapshot = () => this.data
  private emit() {
    for (const fn of this.listeners) fn()
  }

  get canUndo() {
    return this.undoStack.length > 0
  }
  get canRedo() {
    return this.redoStack.length > 0
  }
  get pending() {
    return Boolean(this.staging) || this.batches.length > 0 || this.flushing !== null
  }
  get queuedBatchCount() {
    return this.batches.length + (this.staging ? 1 : 0)
  }

  field(id: string) {
    return tableLookup(this.state).fieldById.get(id)
  }
  view(id: string) {
    return tableLookup(this.state).viewById.get(id)
  }
  record(id: string) {
    return tableLookup(this.state).recById.get(id)
  }

  private txn: HistoryEntry[] | null = null
  private outboxTimer = 0

  /** Applies ops locally and queues them for the server; inverse=null means not undoable. */
  apply(forward: Op[], inverse: Op[] | null) {
    if (!forward.length) return
    this.state = applyOps(this.state, forward)
    if (inverse) {
      const entry = { forward, inverse: inverse.reverse() }
      if (this.txn) this.txn.push(entry)
      else this.pushHistory(entry)
    }
    this.enqueue(forward)
    this.emit()
  }

  private pushHistory(e: HistoryEntry) {
    this.undoStack.push(e)
    if (this.undoStack.length > 200) this.undoStack.shift()
    this.redoStack = []
  }

  /** Groups every change made inside fn into a single undo step. */
  transact<T>(fn: () => T): T {
    if (this.txn) return fn()
    this.txn = []
    try {
      return fn()
    } finally {
      const entries = this.txn
      this.txn = null
      if (entries.length)
        this.pushHistory({
          forward: entries.flatMap((e) => e.forward),
          inverse: entries.reverse().flatMap((e) => e.inverse),
        })
      this.persistStagingOutbox()
    }
  }

  undo() {
    const e = this.undoStack.pop()
    if (!e) return false
    this.state = applyOps(this.state, e.inverse)
    this.redoStack.push(e)
    this.enqueue(e.inverse)
    this.emit()
    return true
  }

  redo() {
    const e = this.redoStack.pop()
    if (!e) return false
    this.state = applyOps(this.state, e.forward)
    this.undoStack.push(e)
    this.enqueue(e.forward)
    this.emit()
    return true
  }

  private persistStagingOutbox() {
    clearTimeout(this.outboxTimer)
    this.outboxTimer = 0
    if (!this.staging) return
    const snap = this.staging
    void putOutboxBatch({
      batch_id: snap.batch_id,
      table_id: this.state.id,
      base_rev: snap.base_rev,
      ops: [...snap.ops],
      created_at: snap.created_at,
    })
  }

  private sealStaging() {
    if (!this.staging) return
    if (this.outboxTimer) this.persistStagingOutbox()
    this.batches.push(this.staging)
    this.staging = null
  }

  private enqueue(ops: Op[]) {
    if (this.readOnly) return
    if (!this.staging) {
      const batchId = `b_${newId()}`
      this.appliedBatchIds.add(batchId)
      this.staging = {
        batch_id: batchId,
        base_rev: this.state.rev,
        ops: [...ops],
        created_at: Date.now(),
      }
    } else {
      for (let i = 0; i < ops.length; i++) this.staging.ops.push(ops[i])
    }

    // Coalesce multi-apply transactions into a single IndexedDB structured-clone write
    if (!this.txn) {
      if (this.staging.ops.length > 500) {
        clearTimeout(this.outboxTimer)
        this.outboxTimer = globalThis.setTimeout(() => this.persistStagingOutbox(), 40) as unknown as number
      } else {
        this.persistStagingOutbox()
      }
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.sealStaging()
      this.setSync('offline')
      this.scheduleRetry()
      return
    }

    if (this.sync !== 'offline') this.setSync('saving')
    clearTimeout(this.timer)
    this.timer = globalThis.setTimeout(() => void this.flush(), 400) as unknown as number
  }

  private setSync(s: SyncState) {
    if (this.sync !== s) {
      this.sync = s
      this.emit()
    }
  }

  private scheduleRetry() {
    clearTimeout(this.retryTimer)
    const delay = BACKOFF_DELAYS[Math.min(BACKOFF_DELAYS.length - 1, this.retryAttempt++)]
    if (typeof window !== 'undefined') {
      this.retryTimer = globalThis.setTimeout(() => void this.flush(), delay) as unknown as number
    }
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer)
    clearTimeout(this.retryTimer)
    this.sealStaging()
    if (this.flushing) await this.flushing
    this.sealStaging()
    if (!this.batches.length) return

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setSync('offline')
      this.scheduleRetry()
      return
    }

    this.setSync('saving')
    const runLoop = async () => {
      while (this.batches.length > 0) {
        const head = this.batches[0]
        try {
          const res = await api.tableOps(this.state.id, {
            batch_id: head.batch_id,
            base_rev: head.base_rev ?? this.state.rev,
            ops: head.ops,
          })
          this.batches.shift()
          void removeOutboxBatch(head.batch_id)
          this.retryAttempt = 0
          if (typeof res?.rev === 'number' && res.rev !== this.state.rev) {
            const prev = this.state
            const nextState = { ...prev, rev: res.rev }
            transitions.set(nextState, {
              prev,
              schemaChanged: false,
              linkedChanged: false,
              orderOrMembershipChanged: false,
              dirtyRecIds: new Set(),
              deletedRecIds: new Set(),
              dirtyFieldIds: new Set(),
            })
            this.state = nextState
          }
          this.sealStaging()
        } catch (e: any) {
          const unrecoverable = e instanceof ApiError && (e.status === 400 || e.status === 404 || e.status === 422)
          if (unrecoverable) {
            this.batches.shift()
            void removeOutboxBatch(head.batch_id)
            this.setSync('error')
            toast('保存失败：' + e.message)
            this.onReload?.()
            return
          }
          this.setSync('offline')
          this.scheduleRetry()
          return
        }
      }
      if (!this.staging && !this.batches.length) {
        this.setSync('saved')
      }
    }

    this.flushing = runLoop().finally(() => {
      this.flushing = null
    })
    await this.flushing
    if (this.staging && this.sync === 'saved') {
      return this.flush()
    }
  }

  // ---------- records ----------

  nextSeq() {
    return tableLookup(this.state).maxSeq + 1
  }

  /** Sets cell values; undefined / empty clears. Changes to computed fields are ignored. */
  setCells(changes: CellChange[], extraForward: Op[] = [], extraInverse: Op[] = []) {
    const lk = tableLookup(this.state)
    const fwd = new Map<string, Record<string, any>>()
    const inv = new Map<string, Record<string, any>>()
    for (const c of changes) {
      const f = lk.fieldById.get(c.field)
      const r = lk.recById.get(c.rec)
      if (!f || !r || isComputed(f.type)) continue
      const next = isEmptyValue(c.value) ? null : c.value
      const prev = r.data[f.id] ?? null
      if (sameCellJSON(next, prev)) continue
      let fRec = fwd.get(r.id)
      let iRec = inv.get(r.id)
      if (!fRec) {
        fwd.set(r.id, (fRec = {}))
        inv.set(r.id, (iRec = {}))
      }
      fRec[f.id] = next
      iRec![f.id] = prev
      this.sticky.add(r.id)
    }
    const forward: Op[] = [...extraForward]
    for (const [id, data] of fwd) forward.push({ op: 'record.update', id, data })
    const inverse: Op[] = [...extraInverse]
    for (const [id, data] of inv) inverse.push({ op: 'record.update', id, data })
    if (fwd.size || extraForward.length) this.apply(forward, inverse)
  }

  /** Inserts records after `after` (or at the end). Returns the new ids. */
  addRecords(datas: Record<string, any>[], after?: string, extraForward: Op[] = [], extraInverse: Op[] = []): string[] {
    const recs = this.state.records
    const lk = tableLookup(this.state)
    let lo: number
    let hi: number
    const i = after ? (lk.recIndexById.get(after) ?? -1) : -1
    if (i >= 0) {
      lo = recs[i].sort
      hi = recs[i + 1]?.sort ?? lo + datas.length + 1
    } else {
      lo = recs.at(-1)?.sort ?? 0
      hi = lo + datas.length + 1
    }
    const step = (hi - lo) / (datas.length + 1)
    let seq = this.nextSeq()
    const forward: Op[] = [...extraForward]
    const inverse: Op[] = [...extraInverse]
    const ids: string[] = []
    datas.forEach((data, k) => {
      const id = newId()
      ids.push(id)
      const clean: Record<string, any> = {}
      for (const [key, v] of Object.entries(data)) {
        const f = lk.fieldById.get(key)
        if (!isEmptyValue(v) && !(f && isComputed(f.type))) clean[key] = v
      }
      forward.push({ op: 'record.create', id, data: clean, sort: lo + step * (k + 1), seq: seq++ })
      inverse.push({ op: 'record.delete', id })
      this.sticky.add(id)
    })
    this.apply(forward, inverse)
    return ids
  }

  deleteRecords(ids: string[]) {
    const set = new Set(ids)
    const victims = this.state.records.filter((r) => set.has(r.id))
    if (!victims.length) return
    this.apply(
      victims.map((r) => ({ op: 'record.delete', id: r.id })),
      victims.map((r) => ({ op: 'record.create', id: r.id, data: clone(r.data), sort: r.sort, seq: r.seq, created_at: r.created_at })),
    )
  }

  /** Moves a record (kanban drag): new sort key plus optional value changes. */
  moveRecord(id: string, sort: number | undefined, data?: Record<string, any>) {
    const r = this.record(id)
    if (!r) return
    const prev: Record<string, any> = {}
    for (const k of Object.keys(data ?? {})) prev[k] = r.data[k] ?? null
    this.apply(
      [{ op: 'record.update', id, ...(data && { data }), ...(sort !== undefined && { sort }) }],
      [{ op: 'record.update', id, ...(data && { data: prev }), ...(sort !== undefined && { sort: r.sort }) }],
    )
  }

  reorderRecord(id: string, anchorId: string, place: 'before' | 'after', data: Record<string, any> = {}): boolean {
    const recs = this.state.records
    const lk = tableLookup(this.state)
    const k = lk.recIndexById.get(id)
    if (k === undefined || id === anchorId) return false
    const r = recs[k]
    const anchorIdx = lk.recIndexById.get(anchorId)
    if (anchorIdx === undefined) return false
    const rest = recs.filter((x) => x.id !== id)
    const a = anchorIdx > k ? anchorIdx - 1 : anchorIdx
    const at = place === 'after' ? a + 1 : a
    const forward: Op[] = []
    const inverse: Op[] = []
    let sort: number | undefined
    if (at !== k) {
      const lo = rest[at - 1]
      const hi = rest[at]
      const mid = lo && hi ? (lo.sort + hi.sort) / 2 : NaN
      if (lo && hi && mid > lo.sort && mid < hi.sort) sort = mid
      else if (lo && !hi) sort = lo.sort + 1
      else if (hi && !lo) sort = hi.sort - 1
      else {
        const order = [...rest]
        order.splice(at, 0, r)
        order.forEach((x, i) => {
          if (x.id === id || x.sort === i + 1) return
          forward.push({ op: 'record.update', id: x.id, sort: i + 1 })
          inverse.push({ op: 'record.update', id: x.id, sort: x.sort })
        })
        sort = at + 1
      }
    }
    const next: Record<string, any> = {}
    const prev: Record<string, any> = {}
    for (const [key, v] of Object.entries(data)) {
      const cur = r.data[key] ?? null
      if (sameCellJSON(cur, isEmptyValue(v) ? null : v)) continue
      next[key] = isEmptyValue(v) ? null : v
      prev[key] = cur
    }
    const hasData = Object.keys(next).length > 0
    if (sort === undefined && !hasData) return false
    forward.push({ op: 'record.update', id, ...(hasData && { data: next }), ...(sort !== undefined && { sort }) })
    inverse.push({ op: 'record.update', id, ...(hasData && { data: prev }), ...(sort !== undefined && { sort: r.sort }) })
    this.sticky.add(id)
    this.apply(forward, inverse)
    return true
  }

  // ---------- fields ----------

  addField(name: string, type: FieldType, options: FieldOptions, opts: { viewId?: string; after?: string; first?: boolean } = {}): string {
    const id = newId()
    const sort = (this.state.fields.at(-1)?.sort ?? 0) + 1
    const forward: Op[] = [{ op: 'field.create', id, name, type, options, sort }]
    this.apply(forward, [{ op: 'field.delete', id }])
    if (opts.viewId && (opts.after || opts.first)) {
      const v = this.view(opts.viewId)
      if (v) {
        const order = orderIds(this.state, v).filter((x) => x !== id)
        const i = opts.first ? -1 : order.indexOf(opts.after!)
        order.splice(opts.first ? 0 : i >= 0 ? i + 1 : order.length, 0, id)
        this.updateView(v.id, { order })
      }
    }
    return id
  }

  updateField(id: string, patch: { name?: string; type?: FieldType; options?: FieldOptions }) {
    const f = this.field(id)
    if (!f) return
    const next: Field = { ...f, ...patch, options: patch.options ?? f.options }
    const forward: Op[] = [{ op: 'field.update', id, ...patch }]
    const inverse: Op[] = [{ op: 'field.update', id, name: f.name, type: f.type, options: clone(f.options) }]
    if (patch.type && patch.type !== f.type) {
      const col = choiceCollector([next])
      const changes: [Rec, any][] = []
      const d = this.data
      const from = d.fields.find((x) => x.id === id) ?? f
      d.records.forEach((dr, i) => {
        const v = cellValue(dr, from)
        if (v === undefined) return
        changes.push([this.state.records[i], convertValue(from, next, v, col.resolve)])
      })
      const added = col.added.get(id)
      if (added?.length) {
        next.options = { ...next.options, choices: [...(next.options.choices ?? []), ...added] }
        ;(forward[0] as any).options = next.options
      }
      for (const [r, v] of changes) {
        if (isEmptyValue(v) && r.data[id] === undefined) continue
        forward.push({ op: 'record.update', id: r.id, data: { [id]: isEmptyValue(v) ? null : v } })
        inverse.push({ op: 'record.update', id: r.id, data: { [id]: r.data[id] ?? null } })
      }
    } else if (f.type === 'link' && patch.options && patch.options.table !== f.options.table) {
      for (const r of this.state.records) {
        if (r.data[id] === undefined) continue
        forward.push({ op: 'record.update', id: r.id, data: { [id]: null } })
        inverse.push({ op: 'record.update', id: r.id, data: { [id]: r.data[id] } })
      }
    } else if (patch.options?.choices && (f.type === 'select' || f.type === 'multiselect')) {
      const keep = new Set(patch.options.choices.map((c) => c.id))
      for (const r of this.state.records) {
        const v = r.data[id]
        if (v === undefined) continue
        const nv = f.type === 'select' ? (keep.has(v) ? v : null) : (v as string[]).filter((x) => keep.has(x))
        if (!sameCellJSON(nv, v)) {
          forward.push({ op: 'record.update', id: r.id, data: { [id]: isEmptyValue(nv) ? null : nv } })
          inverse.push({ op: 'record.update', id: r.id, data: { [id]: v } })
        }
      }
    }
    this.apply(forward, inverse)
  }

  deleteField(id: string) {
    const f = this.field(id)
    if (!f || this.state.fields[0]?.id === id) return
    const inverse: Op[] = [{ op: 'field.create', id, name: f.name, type: f.type, options: clone(f.options), sort: f.sort }]
    for (const r of this.state.records) if (r.data[id] !== undefined) inverse.push({ op: 'record.update', id: r.id, data: { [id]: r.data[id] } })
    this.apply([{ op: 'field.delete', id }], inverse.reverse())
  }

  addChoice(fieldId: string, name: string): string {
    const f = this.field(fieldId)!
    const choices = f.options.choices ?? []
    const existing = choices.find((c) => c.name === name.trim())
    if (existing) return existing.id
    const c: Choice = { id: newId(), name: name.trim(), color: choices.length % 10 }
    this.apply([{ op: 'field.update', id: fieldId, options: { ...f.options, choices: [...choices, c] } }], [{ op: 'field.update', id: fieldId, options: clone(f.options) }])
    return c.id
  }

  // ---------- views (layout changes are not part of undo history) ----------

  addView(name: string, type: ViewType, config: ViewConfig = {}): string {
    const id = newId()
    this.apply([{ op: 'view.create', id, name, type, config, sort: (this.state.views.at(-1)?.sort ?? 0) + 1 }], null)
    return id
  }

  updateView(id: string, patch: Partial<ViewConfig>, name?: string) {
    const v = this.view(id)
    if (!v) return
    const config = { ...v.config, ...patch }
    for (const k of Object.keys(config) as (keyof ViewConfig)[]) if (config[k] === undefined) delete config[k]
    if (patch.filter || patch.sorts || patch.groups) this.sticky.clear()
    this.apply([{ op: 'view.update', id, config, ...(name !== undefined && { name }) }], null)
  }

  renameView(id: string, name: string) {
    this.apply([{ op: 'view.update', id, name }], null)
  }

  deleteView(id: string) {
    if (this.state.views.length <= 1) return
    this.apply([{ op: 'view.delete', id }], null)
  }

  moveView(id: string, sort: number) {
    this.apply([{ op: 'view.update', id, sort }], null)
  }

  setTitle(title: string) {
    this.state = { ...this.state, title }
    this.emit()
  }

  setIcon(icon: string | undefined) {
    this.state = { ...this.state, icon: icon || undefined }
    this.emit()
  }

  setDefaultTemplateId(defaultTemplateId: string | undefined) {
    this.state = { ...this.state, default_template_id: defaultTemplateId || undefined }
    this.emit()
  }

  /** Replaces the whole state (after a reload), re-applying any still-pending offline batches on top. */
  reset(data: TableData) {
    this.recordsLoaded = true
    let base: TableData = { ...data, records: [...data.records].sort(bySortSeq) }
    for (const b of this.batches) {
      base = applyOps(base, b.ops)
    }
    if (this.staging) {
      base = applyOps(base, this.staging.ops)
    }
    this.state = base
    if (!this.batches.length && !this.staging) {
      this.undoStack = []
      this.redoStack = []
      this.sticky.clear()
      this.setSync('saved')
    }
    this.emit()
  }
}

export function orderIds(t: TableData, v: View): string[] {
  const order = v.config.order ?? []
  const pos = new Map(order.map((id, i) => [id, i]))
  return t.fields
    .slice(1)
    .map((f, i) => ({ id: f.id, i }))
    .sort((a, b) => (pos.get(a.id) ?? 1e6 + a.i) - (pos.get(b.id) ?? 1e6 + b.i))
    .map((x) => x.id)
}

export function choiceOps(model: TableModel, added: Map<string, { id: string; name: string; color: number }[]>): [Op[], Op[]] {
  const fwd: Op[] = []
  const inv: Op[] = []
  for (const [fid, choices] of added) {
    const f = model.field(fid)
    if (!f || !choices.length) continue
    fwd.push({ op: 'field.update', id: fid, options: { ...f.options, choices: [...(f.options.choices ?? []), ...choices] } })
    inv.push({ op: 'field.update', id: fid, options: JSON.parse(JSON.stringify(f.options)) })
  }
  return [fwd, inv]
}

export function useTable(m: TableModel): TableData {
  return useSyncExternalStore(m.subscribe, m.getSnapshot)
}

export function useSyncState(m: TableModel): SyncState {
  return useSyncExternalStore(m.subscribe, () => m.sync)
}
