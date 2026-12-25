// Zero-dependency IndexedDB offline outbox (`cairn_outbox`) for Bitable operation batches.
// Automatically falls back to an in-memory store when `indexedDB` is unavailable (e.g. strict
// sandboxed webviews or Node.js Vitest environments).

import type { Op } from '../table/types'

export interface OutboxBatch {
  batch_id: string
  table_id: string
  base_rev?: number
  ops: Op[]
  created_at: number
  seq: number
}

const DB_NAME = 'cairn_sync_v1'
const STORE_NAME = 'cairn_outbox'
const DB_VERSION = 1

let seqCounter = 0
const memoryFallback = new Map<string, OutboxBatch>()
let dbPromise: Promise<IDBDatabase | null> | null = null

function openOutboxDB(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'batch_id' })
          store.createIndex('by_table', 'table_id', { unique: false })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

export async function putOutboxBatch(entry: Omit<OutboxBatch, 'seq'> & { seq?: number }): Promise<OutboxBatch> {
  const record: OutboxBatch = {
    ...entry,
    seq: entry.seq ?? ++seqCounter,
  }
  memoryFallback.set(record.batch_id, record)
  const db = await openOutboxDB()
  if (!db) return record
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).put(record)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
  return record
}

export async function removeOutboxBatch(batchId: string): Promise<void> {
  memoryFallback.delete(batchId)
  const db = await openOutboxDB()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).delete(batchId)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}

export async function listOutboxBatches(tableId: string): Promise<OutboxBatch[]> {
  const db = await openOutboxDB()
  let rows: OutboxBatch[] | null = null
  if (db) {
    rows = await new Promise<OutboxBatch[] | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly')
        const idx = tx.objectStore(STORE_NAME).index('by_table')
        const req = idx.getAll(tableId)
        req.onsuccess = () => resolve((req.result as OutboxBatch[]) ?? [])
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  }
  const source = rows ?? [...memoryFallback.values()].filter((b) => b.table_id === tableId)
  return [...source].sort((a, b) => a.created_at - b.created_at || (a.seq ?? 0) - (b.seq ?? 0))
}

export async function clearOutboxForTable(tableId: string): Promise<void> {
  for (const [k, v] of memoryFallback) {
    if (v.table_id === tableId) memoryFallback.delete(k)
  }
  const db = await openOutboxDB()
  if (!db) return
  const existing = await listOutboxBatches(tableId)
  if (!existing.length) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      for (const b of existing) store.delete(b.batch_id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      resolve()
    }
  })
}
