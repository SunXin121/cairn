// Real-time Server-Sent Events (`/api/events`) + 0ms local Cross-Tab `BroadcastChannel` bus.
// Attaches `CLIENT_ID` (`X-Client-ID`) to every mutating request so local echoes are ignored,
// while external changes (AI Agent MCP tools, Web Clipper, other devices, or other tabs) stream
// into open sidebars, documents, and Bitable views live!

import type { Op } from '../table/types'

function generateClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz'
  let out = 'cid_'
  for (let i = 0; i < 16; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)]
  return out
}

export const CLIENT_ID = generateClientId()

export interface TreeChangedEvent {
  type: 'tree.changed'
  repo_id: string
  client_id?: string
}

export interface DocUpdatedEvent {
  type: 'doc.updated'
  doc_id: string
  repo_id?: string
  title?: string
  updated_at?: number
  rev?: number
  client_id?: string
}

export interface TableOpsEvent {
  type: 'table.ops'
  table_id: string
  repo_id?: string
  rev?: number
  batch_id?: string
  client_id?: string
  ops?: Op[]
  record_doc?: {
    record_id: string
    doc_id: string
  }
}

export type RealtimeEvent = TreeChangedEvent | DocUpdatedEvent | TableOpsEvent

type Listener<E extends RealtimeEvent = RealtimeEvent> = (event: E) => void

const listeners = new Set<Listener>()
const recentEventKeys = new Set<string>()

function dedupKey(ev: RealtimeEvent): string | null {
  if (ev.type === 'table.ops' && ev.batch_id) {
    return `table.ops:${ev.table_id}:${ev.batch_id}`
  }
  if (ev.type === 'table.ops' && ev.record_doc) {
    return `table.ops:rdoc:${ev.table_id}:${ev.record_doc.record_id}:${ev.record_doc.doc_id}`
  }
  if (ev.type === 'doc.updated' && ev.updated_at) {
    return `doc.updated:${ev.doc_id}:${ev.updated_at}:${ev.rev ?? ''}`
  }
  return null
}

function rememberKey(key: string): boolean {
  if (recentEventKeys.has(key)) return false
  recentEventKeys.add(key)
  if (recentEventKeys.size > 400) {
    const oldest = recentEventKeys.values().next().value
    if (oldest) recentEventKeys.delete(oldest)
  }
  return true
}

/** Dispatches an incoming realtime event to local subscribers (ignoring own `CLIENT_ID` echoes). */
export function dispatchRealtimeEvent(ev: RealtimeEvent, opts: { allowSelf?: boolean } = {}) {
  if (!ev || typeof ev !== 'object' || !('type' in ev)) return
  if (!opts.allowSelf && ev.client_id && ev.client_id === CLIENT_ID) return
  const key = dedupKey(ev)
  if (key && !rememberKey(key)) return
  for (const fn of listeners) {
    try {
      fn(ev)
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function onRealtimeEvent(fn: Listener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function onTreeChanged(fn: Listener<TreeChangedEvent>): () => void {
  return onRealtimeEvent((ev) => {
    if (ev.type === 'tree.changed') fn(ev)
  })
}

export function onDocUpdated(fn: Listener<DocUpdatedEvent>): () => void {
  return onRealtimeEvent((ev) => {
    if (ev.type === 'doc.updated') fn(ev)
  })
}

export function onTableOps(fn: Listener<TableOpsEvent>): () => void {
  return onRealtimeEvent((ev) => {
    if (ev.type === 'table.ops') fn(ev)
  })
}

// ---------- 0ms Cross-Tab BroadcastChannel ----------
let channel: BroadcastChannel | null = null

function ensureBroadcastChannel(): BroadcastChannel | null {
  if (channel) return channel
  if (typeof BroadcastChannel === 'undefined') return null
  try {
    channel = new BroadcastChannel('cairn-sync')
    channel.onmessage = (msg) => {
      const data = msg.data as RealtimeEvent | undefined
      if (data && typeof data === 'object' && 'type' in data) {
        dispatchRealtimeEvent(data)
      }
    }
  } catch {
    channel = null
  }
  return channel
}

/** Broadcasts a local mutation immediately to sibling browser tabs on the same origin. */
export function broadcastLocalSync(ev: RealtimeEvent) {
  const bc = ensureBroadcastChannel()
  if (!bc) return
  try {
    bc.postMessage({ ...ev, client_id: ev.client_id ?? CLIENT_ID })
  } catch {
    /* ignore */
  }
}

// ---------- Authenticated `/api/events` SSE Connection ----------
let es: EventSource | null = null
let reconnectTimer = 0
let reconnectAttempt = 0
let streamActive = false

function parseAndDispatch(raw: string, fallbackType?: RealtimeEvent['type']) {
  if (!raw) return
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      if (!parsed.type && fallbackType) parsed.type = fallbackType
      dispatchRealtimeEvent(parsed as RealtimeEvent)
    }
  } catch {
    /* ignore malformed frame */
  }
}

function connectSSE() {
  if (!streamActive || es || typeof EventSource === 'undefined') return
  ensureBroadcastChannel()
  try {
    const source = new EventSource('/api/events', { withCredentials: true })
    es = source

    source.onopen = () => {
      reconnectAttempt = 0
    }

    source.onmessage = (e) => {
      parseAndDispatch(e.data)
    }

    // Also support named SSE `event: tree.changed` / `doc.updated` / `table.ops` frames
    source.addEventListener('tree.changed', (e) => parseAndDispatch((e as MessageEvent).data, 'tree.changed'))
    source.addEventListener('doc.updated', (e) => parseAndDispatch((e as MessageEvent).data, 'doc.updated'))
    source.addEventListener('table.ops', (e) => parseAndDispatch((e as MessageEvent).data, 'table.ops'))
    source.addEventListener('record.doc', (e) => {
      try {
        const d = JSON.parse((e as MessageEvent).data)
        if (d?.table_id && d?.record_id && d?.doc_id) {
          dispatchRealtimeEvent({
            type: 'table.ops',
            table_id: d.table_id,
            repo_id: d.repo_id,
            client_id: d.client_id,
            record_doc: { record_id: d.record_id, doc_id: d.doc_id },
          })
        }
      } catch {
        /* ignore */
      }
    })

    source.onerror = () => {
      source.close()
      if (es === source) es = null
      if (!streamActive) return
      const delay = Math.min(12_000, 1000 * Math.pow(2, Math.min(4, reconnectAttempt++)))
      clearTimeout(reconnectTimer)
      reconnectTimer = window.setTimeout(connectSSE, delay)
    }
  } catch {
    es = null
  }
}

export function startRealtimeStream() {
  if (typeof window === 'undefined') return
  streamActive = true
  ensureBroadcastChannel()
  connectSSE()
}

export function stopRealtimeStream() {
  streamActive = false
  reconnectAttempt = 0
  clearTimeout(reconnectTimer)
  reconnectTimer = 0
  if (es) {
    es.close()
    es = null
  }
}
