import { useEffect, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import { shareApi } from '../api'
import { Crumb } from '../components/page'
import { Crumbs } from '../components/PageHeader'
import { EmptyState, Loading } from '../components/ui'
import { setPageMeta } from '../seo'
import { TableModel } from './model'
import TableView from './TableView'
import './table.css'

const shareViewTypesKey = (token: string, tableId: string) => `qj.shareViewTypes.${token}.${tableId}`

/** Read-only table for share links; view settings (filters etc.) change only locally. */
export default function SharedTable({ token, tableId, header }: { token: string; tableId: string; header: (extra: ReactNode) => ReactNode }) {
  const [model, setModel] = useState<TableModel | null>(null)
  const [error, setError] = useState('')
  const [params, setParams] = useSearchParams()
  const initialViewParam = params.get('view') ?? undefined
  const hasRecordParam = params.has('record')

  useEffect(() => {
    setModel(null)
    setError('')
    let wantSchemaOnly = false
    if (!hasRecordParam) {
      try {
        const cached = JSON.parse(sessionStorage.getItem(shareViewTypesKey(token, tableId)) ?? 'null') as Record<string, string> | null
        if (cached) {
          const targetId = initialViewParam ?? cached.__default
          if (targetId && cached[targetId] === 'form') wantSchemaOnly = true
        }
      } catch {
        /* ignore */
      }
    }
    shareApi
      .table(token, tableId, undefined, wantSchemaOnly ? { records: 0 } : undefined)
      .then((t) => {
        try {
          const map: Record<string, string> = {}
          if (t.views[0]) map.__default = t.views[0].id
          for (const v of t.views) map[v.id] = v.type
          sessionStorage.setItem(shareViewTypesKey(token, tableId), JSON.stringify(map))
        } catch {
          /* ignore */
        }
        setModel(
          new TableModel(t, {
            readOnly: true,
            schemaOnly: wantSchemaOnly && t.records.length === 0,
            fetchTable: () => shareApi.table(token, tableId),
          }),
        )
        const name = t.title.trim() || '未命名表格'
        setPageMeta({
          title: `${name} - Cairn`,
          description: `${name} — 由 Cairn 知识库分享的多维表格。`,
          canonical: `${location.origin}${location.pathname}`,
          markdownAlternate: `${location.pathname}.md`,
        })
      })
      .catch((e) => setError(e.message))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, tableId])

  const title = model?.state.title.trim() || (model ? '未命名表格' : '')
  return (
    <>
      {header(
        <Crumbs>
          <Crumb>{title}</Crumb>
        </Crumbs>,
      )}
      <main id="main-content" className="flex min-h-0 flex-1 flex-col">
        {error ? (
          <EmptyState title="打不开这个多维表格">{error}</EmptyState>
        ) : !model ? (
          <Loading />
        ) : (
          <TableView
            model={model}
            readOnly
            shareToken={token}
            viewId={params.get('view') ?? undefined}
            openRecordId={params.get('record') ?? undefined}
            onRecordClosed={() => {
              if (!params.has('record')) return
              const next = new URLSearchParams(params)
              next.delete('record')
              setParams(next, { replace: true })
            }}
            onViewChange={(id) => {
              const next = new URLSearchParams(params)
              next.set('view', id)
              setParams(next, { replace: true })
            }}
          />
        )}
      </main>
    </>
  )
}
