import { useLayoutEffect, useMemo } from 'react'
import { IconDoc, IconPlus } from '../components/icons'
import { CardLine } from './editors'
import { cellMatches, cellValue, coverField, displayText, primaryField, searchNeedle, viewRecords, visibleFields } from './engine'
import { IconGallery } from './icons'
import type { TableModel } from './model'
import { useVirtualGrid } from './virtual'
import type { AttachmentValue, TableData, View } from './types'

export { coverField }

interface Props {
  model: TableModel
  table: TableData
  view: View
  readOnly: boolean
  onOpenRecord: (id: string, list: string[]) => void
  activeRecordId?: string
  search?: string
  onSearchCount?: (n: number) => void
}

const isImage = (a: AttachmentValue) => a.mime.startsWith('image/')

export default function GalleryView({ model, table, view, readOnly, onOpenRecord, activeRecordId, search = '', onSearchCount }: Props) {
  const needle = searchNeedle(search)
  const visFields = useMemo(() => visibleFields(table, view), [table, view])
  const records = useMemo(() => {
    const list = viewRecords(table, view, model.sticky)
    if (!needle) return list
    return list.filter((r) => visFields.some((f) => cellMatches(f, r, needle)))
  }, [table, view, model, needle, visFields])
  useLayoutEffect(() => onSearchCount?.(records.length), [records.length, onSearchCount])

  const primary = primaryField(table)
  const cover = coverField(table, view)
  const fields = useMemo(() => visFields.filter((f) => f.id !== primary?.id && f.id !== cover?.id), [visFields, primary, cover])
  const ids = useMemo(() => records.map((r) => r.id), [records])
  const fit = view.config.coverFit ?? 'cover'

  const vGrid = useVirtualGrid<HTMLDivElement>(records.length, {
    minColWidth: 232,
    gap: 14,
    estimateRowHeight: cover ? 268 : 136,
    overscanRows: 3,
  })

  const add = () => {
    const [id] = model.addRecords([{}])
    onOpenRecord(id, [...ids, id])
  }

  return (
    <div className="bt-gallery" ref={vGrid.containerRef}>
      {vGrid.before > 0 && <div aria-hidden style={{ gridColumn: '1 / -1', height: Math.max(0, vGrid.before - vGrid.gap) }} />}
      {records.slice(vGrid.start, vGrid.end).map((r) => {
        const title = primary ? displayText(primary, cellValue(r, primary)) : ''
        const files = cover ? ((cellValue(r, cover) as AttachmentValue[] | undefined) ?? []) : []
        const img = files.find(isImage)
        return (
          <div
            key={r.id}
            data-vcard
            className={'bt-card bt-gallery-card' + (activeRecordId === r.id ? ' ring-2 ring-accent border-accent' : '')}
            onClick={() => onOpenRecord(r.id, ids)}
          >
            {cover && (
              <div className={'bt-gallery-cover ' + fit}>
                {img ? (
                  <img src={img.url} alt="" loading="lazy" />
                ) : files.length ? (
                  <span className="bt-gallery-file">
                    <IconDoc width={22} height={22} />
                    <span className="ellipsis">{files[0].name}</span>
                  </span>
                ) : (
                  <span className="bt-gallery-placeholder">
                    <IconGallery width={22} height={22} />
                  </span>
                )}
              </div>
            )}
            <div className="bt-gallery-body">
              <div className={'bt-card-title' + (title ? '' : ' muted')}>
                {title || '未命名记录'}
                {r.doc_id && (
                  <span className="bt-doc-indicator" title="包含记录详细文档">
                    <IconDoc width={11} height={11} />
                  </span>
                )}
              </div>
              {fields.map((f) => (
                <CardLine key={f.id} field={f} rec={r} />
              ))}
            </div>
          </div>
        )
      })}
      {vGrid.after > 0 && <div aria-hidden style={{ gridColumn: '1 / -1', height: Math.max(0, vGrid.after - vGrid.gap) }} />}
      {!readOnly && vGrid.end >= records.length && (
        <button className="bt-gallery-add" onClick={add}>
          <IconPlus width={18} height={18} /> 新建记录
        </button>
      )}
      {readOnly && !records.length && <div className="bt-panel-empty">没有记录</div>}
    </div>
  )
}
