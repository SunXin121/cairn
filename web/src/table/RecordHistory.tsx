import { useCallback, useEffect, useRef, useState } from 'react'
import { api, formatTime } from '../api'
import { IconClose, IconHistory } from '../components/icons'
import { Button, IconButton } from '../components/ui'
import { Tag } from './editors'
import { choiceOf, displayText, fmtDateTime, isEmptyValue } from './engine'
import { useSyncState, useTable, type TableModel } from './model'
import type { AttachmentValue, Field, HistoryChange, HistoryEntry, TableData } from './types'

/** Change log of one record, newest first; refreshed whenever the table finishes saving. */
export default function RecordHistory({
  model,
  recordId,
  onClose,
}: {
  model: TableModel
  recordId: string
  onClose?: () => void
}) {
  const table = useTable(model)
  const sync = useSyncState(model)
  const [entries, setEntries] = useState<HistoryEntry[]>([])
  const [more, setMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const req = useRef(0)

  const load = useCallback(
    async (before?: HistoryEntry) => {
      const n = ++req.current
      setLoading(true)
      try {
        const r = await api.recordHistory(model.state.id, recordId, before?.id)
        if (n !== req.current) return
        setEntries((cur) => (before ? [...cur, ...r.entries] : r.entries))
        setMore(r.more)
        setError('')
      } catch (e: any) {
        if (n === req.current) setError(e.message)
      } finally {
        if (n === req.current) setLoading(false)
      }
    },
    [model, recordId],
  )

  useEffect(() => {
    setEntries([])
    setMore(false)
  }, [recordId])
  useEffect(() => {
    if (sync === 'saved') load()
  }, [sync, load])

  return (
    <section className="bt-history" aria-label="记录修改历史">
      <div className="bt-history-title">
        <IconHistory width={14} height={14} />
        <span>修改记录</span>
        <span className="spacer" />
        {onClose && (
          <IconButton size="sm" label="收起修改记录" onClick={onClose}>
            <IconClose width={13} height={13} />
          </IconButton>
        )}
      </div>
      {error && <div className="bt-history-empty">加载失败：{error}</div>}
      {!error && !loading && !entries.length && <div className="bt-history-empty">暂无修改记录</div>}
      {entries.length > 0 && (
        <ol className="bt-history-list">
          {entries.map((e) => (
            <HistoryItem key={e.id} entry={e} table={table} />
          ))}
        </ol>
      )}
      {more && (
        <Button size="sm" className="bt-history-more" loading={loading} onClick={() => load(entries.at(-1))}>
          加载更多
        </Button>
      )}
    </section>
  )
}

const ACTION: Record<HistoryEntry['action'], string> = {
  create: '创建记录',
  update: '修改记录',
  delete: '删除记录',
  restore: '恢复记录',
}

function HistoryItem({ entry, table }: { entry: HistoryEntry; table: TableData }) {
  const one = entry.action === 'update' && entry.changes.length === 1 ? entry.changes[0] : undefined
  const isMcp = Boolean(entry.actor && (entry.actor === 'mcp' || entry.actor.startsWith('mcp:')))
  const isForm = entry.actor === 'form'
  const mcpName = entry.actor?.startsWith('mcp:') ? entry.actor.slice(4).trim() : ''
  return (
    <li className={'bt-history-item ' + entry.action}>
      <div className="bt-history-head">
        <span className="bt-history-action">
          {one ? <>修改「{fieldOf(table, one).name}」</> : ACTION[entry.action]}
          {isMcp && (
            <span className="bt-history-actor" title={entry.actor}>
              AI / MCP{mcpName ? ` · ${mcpName}` : ''}
            </span>
          )}
          {isForm && (
            <span className="bt-history-actor" title="通过公开表单收集提交">
              公开表单
            </span>
          )}
        </span>
        <time title={fmtDateTime(entry.updated_at)}>{formatTime(entry.updated_at)}</time>
      </div>
      {entry.changes.length > 0 && (
        <div className="bt-history-changes">
          {entry.changes.map((c) => {
            const f = fieldOf(table, c)
            const gone = !table.fields.some((x) => x.id === c.field)
            return (
              <div key={c.field} className="bt-history-change">
                {!one && (
                  <div className="bt-history-field">
                    {f.name}
                    {gone && <span className="muted">（已删除）</span>}
                  </div>
                )}
                <div className="bt-history-values">
                  {entry.action === 'update' && (
                    <>
                      <span className={'bt-history-old' + (isEmptyValue(c.old) && f.type !== 'checkbox' ? ' empty' : '')}>
                        <HistoryValue field={f} value={c.old} />
                      </span>
                      <span className="bt-history-arrow">→</span>
                    </>
                  )}
                  <span className="bt-history-new">
                    <HistoryValue field={f} value={c.new} />
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </li>
  )
}

/** The current field when it still exists with the same type, else the logged name / type. */
function fieldOf(table: TableData, c: HistoryChange): Field {
  const f = table.fields.find((x) => x.id === c.field)
  if (f && f.type === c.type) return f
  return { id: c.field, name: f?.name ?? c.name, type: c.type, options: {}, sort: 0 }
}

function HistoryValue({ field, value }: { field: Field; value: any }) {
  if (field.type === 'checkbox') return <>{value ? '已勾选' : '未勾选'}</>
  if (isEmptyValue(value)) return <span className="bt-history-empty-value">空</span>
  switch (field.type) {
    case 'select':
    case 'multiselect': {
      const ids: string[] = Array.isArray(value) ? value : [value]
      return (
        <span className="bt-tags">
          {ids.map((id) => {
            const c = choiceOf(field, id)
            return c ? <Tag key={id} choice={c} /> : <span key={id} className="bt-history-empty-value">已删除选项</span>
          })}
        </span>
      )
    }
    case 'attachment':
      return <>{(value as AttachmentValue[]).map((a) => a.name).join('、')}</>
    case 'link': {
      const t = displayText(field, value)
      return t ? <>{t}</> : <span className="bt-history-empty-value">已删除记录</span>
    }
    default:
      return <>{displayText(field, value)}</>
  }
}
