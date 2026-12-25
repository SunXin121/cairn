import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, nodePath } from '../api'
import { TableModel } from '../table/model'
import type { TableData } from '../table/types'
import { clearOutboxForTable, listOutboxBatches, putOutboxBatch } from './outbox'
import { CLIENT_ID, dispatchRealtimeEvent } from './realtime'

function sampleTable(id = 'tbl_sync_1'): TableData {
  return {
    id,
    repo_id: 'repo_1',
    title: '研发任务表',
    rev: 1,
    updated_at: 1000,
    fields: [
      { id: 'f_title', name: '任务名称', type: 'text', options: {}, sort: 1 },
      { id: 'f_score', name: '工时', type: 'number', options: {}, sort: 2 },
    ],
    views: [{ id: 'v_grid', name: '表格视图', type: 'grid', config: {}, sort: 1 }],
    records: [
      { id: 'rec_1', seq: 1, data: { f_title: '初始任务', f_score: 3 }, sort: 1, created_at: 1000, updated_at: 1000 },
    ],
  }
}

describe('Offline IndexedDB Outbox, Resilient TableModel & Live SSE Rebase', () => {
  beforeEach(async () => {
    await clearOutboxForTable('tbl_sync_1')
    await clearOutboxForTable('tbl_hydrate')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('persists local edits across offline network errors without wiping undo stack, then flushes idempotently on recovery', async () => {
    let online = false
    const sentPayloads: any[] = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        // Verify X-Client-ID is attached to every mutating HTTP call
        const headers = (init?.headers ?? {}) as Record<string, string>
        expect(headers['X-Client-ID']).toBe(CLIENT_ID)

        if (!online) {
          throw new TypeError('Failed to fetch (offline)')
        }
        const body = JSON.parse(String(init?.body ?? '{}'))
        sentPayloads.push({ url, body })
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify({ ok: true, rev: 2 }),
        }
      }),
    )

    const onReload = vi.fn()
    const model = new TableModel(sampleTable('tbl_sync_1'), { onReload })

    // User edits a cell while offline
    model.setCells([{ rec: 'rec_1', field: 'f_title', value: '离线修改后的标题' }])
    expect(model.record('rec_1')?.data.f_title).toBe('离线修改后的标题')
    expect(model.canUndo).toBe(true)

    // Attempt flush while offline -> MUST NOT wipe local edit, MUST NOT clear undoStack, MUST NOT call onReload!
    await model.flush()
    expect(model.sync).toBe('offline')
    expect(model.record('rec_1')?.data.f_title).toBe('离线修改后的标题')
    expect(model.canUndo).toBe(true)
    expect(onReload).not.toHaveBeenCalled()

    // Outbox still holds the batch with a stable batch_id
    const persisted = await listOutboxBatches('tbl_sync_1')
    expect(persisted).toHaveLength(1)
    const batchId = persisted[0].batch_id
    expect(batchId).toMatch(/^b_/)

    // Network comes back online -> flush retries the exact same batch_id and clears outbox
    online = true
    await model.flush()
    expect(model.sync).toBe('saved')
    expect(model.state.rev).toBe(2)
    expect(sentPayloads).toHaveLength(1)
    expect(sentPayloads[0].body.batch_id).toBe(batchId)
    expect(sentPayloads[0].body.base_rev).toBe(1)
    expect(await listOutboxBatches('tbl_sync_1')).toHaveLength(0)

    model.disconnectRealtime()
  })

  it('replays un-flushed outbox batches onto freshly loaded TableData on startup (hydrateOutbox)', async () => {
    await putOutboxBatch({
      batch_id: 'b_crash_recovery_1',
      table_id: 'tbl_hydrate',
      base_rev: 5,
      ops: [{ op: 'record.update', id: 'rec_1', data: { f_score: 42 } }],
      created_at: Date.now(),
    })

    const flushedIds: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'))
        flushedIds.push(body.batch_id)
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () => JSON.stringify({ ok: true, rev: 6 }),
        }
      }),
    )

    const model = new TableModel(sampleTable('tbl_hydrate'))
    const count = await model.hydrateOutbox()
    expect(count).toBe(1)
    expect(model.record('rec_1')?.data.f_score).toBe(42)

    await model.flush()
    expect(flushedIds).toEqual(['b_crash_recovery_1'])
    expect(model.state.rev).toBe(6)
    expect(await listOutboxBatches('tbl_hydrate')).toHaveLength(0)
  })

  it('rebases remote MCP / SSE table.ops and record_doc events live without losing undo stack while ignoring self echoes', () => {
    const model = new TableModel(sampleTable('tbl_sync_1'))
    const disconnect = model.connectRealtime()

    try {
      // Make a local edit so undoStack is non-empty
      model.setCells([{ rec: 'rec_1', field: 'f_score', value: 8 }])
      expect(model.canUndo).toBe(true)

      // 1. Self echo with CLIENT_ID is ignored
      dispatchRealtimeEvent({
        type: 'table.ops',
        table_id: 'tbl_sync_1',
        client_id: CLIENT_ID,
        batch_id: 'b_self_echo',
        ops: [{ op: 'record.update', id: 'rec_1', data: { f_title: '不应生效的回声' } }],
      })
      expect(model.record('rec_1')?.data.f_title).toBe('初始任务')

      // 2. Remote MCP `create_table_records` + `record_doc` event applies live at 60fps
      dispatchRealtimeEvent({
        type: 'table.ops',
        table_id: 'tbl_sync_1',
        client_id: 'mcp',
        rev: 9,
        batch_id: 'b_mcp_insert_1',
        ops: [
          {
            op: 'record.create',
            id: 'rec_ai_2',
            seq: 2,
            sort: 2,
            data: { f_title: 'AI Agent 创建的任务', f_score: 5 },
          },
        ],
        record_doc: { record_id: 'rec_ai_2', doc_id: 'doc_sub_99' },
      })

      const aiRec = model.record('rec_ai_2')
      expect(aiRec).toBeDefined()
      expect(aiRec?.data.f_title).toBe('AI Agent 创建的任务')
      expect(aiRec?.doc_id).toBe('doc_sub_99')
      expect(model.state.rev).toBe(9)
      // Local undo history remains intact!
      expect(model.canUndo).toBe(true)
    } finally {
      disconnect()
    }
  })

  it('routes record_doc deep links to /r/{repo}/t/{table}?record={rec} and calls POST /api/tables/{id}/records/{rid}/doc', async () => {
    expect(
      nodePath({
        id: 'doc_rec_1',
        repo_id: 'r1',
        type: 'record_doc',
        table_id: 'tbl1',
        record_id: 'rec1',
      }),
    ).toBe('/r/r1/t/tbl1?record=rec1')

    expect(
      nodePath({
        id: 'tbl1',
        repo_id: 'r1',
        type: 'table',
        record_id: 'rec1',
      }),
    ).toBe('/r/r1/t/tbl1?record=rec1')

    const calls: { method: string; url: string; clientId?: string }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        calls.push({ method: init?.method ?? 'GET', url, clientId: headers['X-Client-ID'] })
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: async () =>
            JSON.stringify({
              id: 'doc_new_1',
              repo_id: 'r1',
              parent_id: 'tbl1',
              type: 'record_doc',
              title: '初始任务',
              markdown: '# 记录详情',
              sort: 0,
              created_at: 1,
              updated_at: 1,
              content_updated_at: 1,
            }),
        }
      }),
    )

    const doc = await api.initRecordDoc('tbl1', 'rec1', '# 记录详情')
    expect(doc.id).toBe('doc_new_1')
    expect(calls[0]).toEqual({
      method: 'POST',
      url: '/api/tables/tbl1/records/rec1/doc',
      clientId: CLIENT_ID,
    })
  })
})
