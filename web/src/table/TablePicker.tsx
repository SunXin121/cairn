import { useEffect, useState } from 'react'
import { api, type TableSummary } from '../api'
import { Modal, ModalActions, ModalBody, mount } from '../components/dialog'
import { IconSearch, IconTable } from '../components/icons'
import { Button } from '../components/ui'
import { viewIcon } from './TableView'
import type { ViewType } from './types'
import './table.css'

/** Lets the user pick a table view to embed into a document. */
export function pickTableView(): Promise<{ table: string; view: string } | null> {
  return new Promise((resolve) => {
    mount((close) => (
      <TablePicker
        onDone={(v) => {
          close()
          resolve(v)
        }}
      />
    ))
  })
}

function TablePicker({ onDone }: { onDone: (v: { table: string; view: string } | null) => void }) {
  const [tables, setTables] = useState<TableSummary[] | null>(null)
  const [error, setError] = useState('')
  const [q, setQ] = useState('')
  useEffect(() => {
    api
      .tables()
      .then(setTables)
      .catch((e) => setError(e.message))
  }, [])
  const query = q.trim().toLowerCase()
  const list = (tables ?? []).filter((t) => !query || t.title.toLowerCase().includes(query) || t.repo_name.toLowerCase().includes(query))
  return (
    <Modal title="嵌入多维表格" onClose={() => onDone(null)} wide>
      <ModalBody className="flex flex-col gap-3.5">
        <div className="bt-field-search">
          <IconSearch width={14} height={14} />
          <input autoFocus placeholder="搜索多维表格…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="bt-picker-tables">
          {error && <div className="empty-state small">{error}</div>}
          {tables && !list.length && <div className="empty-state small">{tables.length ? '无匹配的多维表格' : '暂无多维表格'}</div>}
          {list.map((t) => (
            <div key={t.id} className="bt-picker-table transition-colors hover:border-line-strong">
              <div className="bt-picker-table-head">
                <IconTable width={15} height={15} className="text-accent" />
                <span className="ellipsis font-semibold">{t.title || '未命名表格'}</span>
                <span className="muted ellipsis">{t.repo_name}</span>
              </div>
              <div className="bt-picker-views">
                {t.views.map((v) => (
                  <Button key={v.id} size="sm" icon={viewIcon(v.type as ViewType)} onClick={() => onDone({ table: t.id, view: v.id })}>
                    {v.name}
                  </Button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </ModalBody>
      <ModalActions>
        <Button onClick={() => onDone(null)}>取消</Button>
      </ModalActions>
    </Modal>
  )
}
