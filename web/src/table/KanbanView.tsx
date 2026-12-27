import { memo, useCallback, useLayoutEffect, useMemo, useState, type DragEvent } from 'react'
import { openMenu, openPopover, promptText } from '../components/dialog'
import { IconDoc, IconEdit, IconMore, IconPlus, IconTrash } from '../components/icons'
import { Button, IconButton, Select } from '../components/ui'
import { CardLine, LoadMore, Tag } from './editors'
import {
  cellMatches,
  cellValue,
  defaultSummaryKind,
  displayText,
  KANBAN_EMPTY,
  kanbanField,
  kanbanFieldOk,
  kanbanLayout,
  kanbanMoveData,
  kanbanNewData,
  MAX_KANBAN_COLUMNS,
  primaryField,
  searchNeedle,
  summarizeParts,
  summaryKinds,
  viewRecords,
  visibleFields,
  type KanbanColumn,
  type SummaryPart,
} from './engine'
import { openFieldEditor } from './FieldEditor'
import { FieldTypeIcon } from './icons'
import type { TableModel } from './model'
import { KanbanSummaryControls } from './ViewPanels'
import { useVirtualList } from './virtual'
import { isComputed, newId, TAG_COLORS, type AttachmentValue, type Choice, type Field, type Rec, type TableData, type View } from './types'

export { CardLine, LoadMore }

interface Props {
  model: TableModel
  table: TableData
  view: View
  readOnly: boolean
  onOpenRecord: (id: string, list: string[]) => void
  activeRecordId?: string
  /** table search: only cards with a matching visible field are shown */
  search?: string
  onSearchCount?: (n: number) => void
}

interface DragState {
  id: string
  from: string
  over?: string
  before?: string
}

const isImage = (a: AttachmentValue) => a.mime.startsWith('image/')

export default function KanbanView({ model, table, view, readOnly, onOpenRecord, activeRecordId, search = '', onSearchCount }: Props) {
  const cfg = view.config
  const groupField = kanbanField(table, view)
  const needle = searchNeedle(search)
  const visFields = useMemo(() => visibleFields(table, view), [table, view])
  const records = useMemo(() => {
    const list = viewRecords(table, view, model.sticky)
    if (!needle) return list
    return list.filter((r) => visFields.some((f) => cellMatches(f, r, needle)))
  }, [table, view, model, needle, visFields])
  useLayoutEffect(() => onSearchCount?.(records.length), [records.length, onSearchCount])

  const primary = primaryField(table)
  const coverAttach = useMemo(() => visFields.find((f) => f.type === 'attachment'), [visFields])
  const cardFields = useMemo(
    () => visFields.filter((f) => f.id !== primary?.id && f.id !== groupField?.id && f.id !== coverAttach?.id),
    [visFields, primary, groupField, coverAttach],
  )
  const [drag, setDrag] = useState<DragState | null>(null)
  const sorted = !!cfg.sorts?.length

  const layout = useMemo(() => (groupField ? kanbanLayout(groupField, records, cfg.hideEmptyColumn) : null), [groupField, records, cfg.hideEmptyColumn])
  const summaryMeta = useMemo(() => {
    const ks = cfg.kanbanSummary
    if (!ks?.field || !ks.kind || ks.kind === 'none' || ks.kind === 'count') return null
    const f = table.fields.find((x) => x.id === ks.field)
    if (!f) return null
    const valid = summaryKinds(f).some((k) => k.kind === ks.kind && k.kind !== 'none' && k.kind !== 'count')
    return { field: f, kind: valid ? ks.kind : defaultSummaryKind(f) }
  }, [cfg.kanbanSummary, table.fields])

  const allIds = useMemo(() => {
    if (!layout) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const c of layout.columns) {
      for (const r of layout.byColumn.get(c.key)!) {
        if (!seen.has(r.id)) {
          seen.add(r.id)
          out.push(r.id)
        }
      }
    }
    return out
  }, [layout])

  const statsByCol = useMemo(() => {
    const m = new Map<string, SummaryPart>()
    if (!layout || !summaryMeta) return m
    for (const col of layout.columns) {
      m.set(col.key, summarizeParts(summaryMeta.field, summaryMeta.kind, layout.byColumn.get(col.key)!))
    }
    return m
  }, [layout, summaryMeta])

  const writable = groupField ? !isComputed(groupField.type) : false

  const drop = useCallback(
    (e: DragEvent, col: KanbanColumn, curDrag: DragState | null) => {
      e.preventDefault()
      if (!groupField || !layout || !curDrag || !(writable || curDrag.from === col.key)) return
      const colKey = col.key
      const rec = model.record(curDrag.id)
      const before = curDrag.before
      const from = curDrag.from
      setDrag(null)
      if (!rec) return
      const data = kanbanMoveData(groupField, rec, from, col)
      let sort: number | undefined
      if (!sorted) {
        const list = layout.byColumn.get(colKey)!.filter((r) => r.id !== rec.id)
        const idx = before ? list.findIndex((r) => r.id === before) : list.length
        const prev = list[idx - 1]
        const next = list[idx]
        if (prev && next) sort = (prev.sort + next.sort) / 2
        else if (next) sort = next.sort - 1
        else if (prev) sort = prev.sort + 1
        if (sort === rec.sort) sort = undefined
      }
      if (data || sort !== undefined) {
        model.sticky.add(rec.id)
        model.moveRecord(rec.id, sort, data)
      }
    },
    [groupField, layout, writable, model, sorted],
  )

  const addCard = useCallback(
    (col: KanbanColumn) => {
      if (!groupField || !layout) return
      const data = kanbanNewData(groupField, col)
      const list = layout.byColumn.get(col.key)!
      const [id] = model.addRecords([data], list.at(-1)?.id)
      onOpenRecord(id, [...allIds, id])
    },
    [groupField, layout, model, onOpenRecord, allIds],
  )

  const columnMenu = useCallback(
    (el: HTMLElement, c: Choice) => {
      if (!groupField) return
      const choices = groupField.options.choices ?? []
      openMenu(el, [
        {
          label: '重命名分组',
          icon: <IconEdit />,
          onClick: async () => {
            const name = await promptText('重命名分组', c.name)
            if (name) model.updateField(groupField.id, { options: { ...groupField.options, choices: choices.map((x) => (x.id === c.id ? { ...x, name } : x)) } })
          },
        },
        {
          label: '删除分组',
          icon: <IconTrash />,
          danger: true,
          onClick: () => model.updateField(groupField.id, { options: { ...groupField.options, choices: choices.filter((x) => x.id !== c.id) } }),
        },
      ])
    },
    [groupField, model],
  )

  if (!groupField || !layout) {
    const fields = table.fields.filter(kanbanFieldOk)
    return (
      <div className="bt-kanban-empty">
        <div className="text-[14px] font-semibold text-ink">
          {cfg.kanbanExpr !== undefined ? '看板分组表达式未配置或无效' : '选择看板分组字段'}
        </div>
        {!readOnly && fields.length > 0 && (
          <Select
            className="w-[240px]"
            aria-label="选择看板分组字段"
            placeholder="选择分组字段…"
            value=""
            options={fields.map((f) => ({
              value: f.id,
              label: f.name,
              icon: <FieldTypeIcon type={f.type} size={13} />,
            }))}
            onChange={(v) => v && model.updateView(view.id, { kanbanField: v, kanbanExpr: undefined })}
          />
        )}
        {!readOnly && (
          <Button
            variant="primary"
            size="sm"
            icon={<IconPlus width={14} height={14} />}
            onClick={(e) =>
              openFieldEditor(e.currentTarget, model, {
                type: 'select',
                name: '状态',
                onCreated: (id) => model.updateView(view.id, { kanbanField: id, kanbanExpr: undefined }),
              })
            }
          >
            新建单选字段
          </Button>
        )}
      </div>
    )
  }

  const { columns, byColumn, hiddenRecords } = layout
  const choices = groupField.options.choices ?? []
  const hasChoices = groupField.type === 'select' || groupField.type === 'multiselect'

  return (
    <div className="bt-kanban">
      {columns.map((col) => (
        <KanbanColumnView
          key={col.key}
          col={col}
          list={byColumn.get(col.key)!}
          stat={statsByCol.get(col.key) ?? null}
          summaryFieldName={summaryMeta?.field.name}
          model={model}
          viewId={view.id}
          primary={primary}
          coverAttach={coverAttach}
          cardFields={cardFields}
          readOnly={readOnly}
          writable={writable}
          activeRecordId={activeRecordId}
          drag={drag}
          setDrag={setDrag}
          onDropCol={drop}
          onAddCard={addCard}
          onColumnMenu={columnMenu}
          onOpenRecord={onOpenRecord}
          allIds={allIds}
        />
      ))}
      {hiddenRecords > 0 && (
        <div className="bt-col-overflow">
          分组超过 {MAX_KANBAN_COLUMNS} 个，另有 {hiddenRecords} 条记录未显示，可通过筛选缩小范围
        </div>
      )}
      {!readOnly && hasChoices && (
        <button
          className="bt-col-new"
          onClick={async () => {
            const name = await promptText('新建分组', '', '分组名称')
            if (name) model.updateField(groupField.id, { options: { ...groupField.options, choices: [...choices, { id: newId(), name, color: choices.length % TAG_COLORS }] } })
          }}
        >
          <IconPlus width={15} height={15} /> 新建分组
        </button>
      )}
    </div>
  )
}

interface ColumnViewProps {
  col: KanbanColumn
  list: Rec[]
  stat: SummaryPart | null
  summaryFieldName?: string
  model: TableModel
  viewId: string
  primary: Field | undefined
  coverAttach: Field | undefined
  cardFields: Field[]
  readOnly: boolean
  writable: boolean
  activeRecordId?: string
  drag: DragState | null
  setDrag: (d: DragState | null) => void
  onDropCol: (e: DragEvent, col: KanbanColumn, drag: DragState | null) => void
  onAddCard: (col: KanbanColumn) => void
  onColumnMenu: (el: HTMLElement, c: Choice) => void
  onOpenRecord: (id: string, list: string[]) => void
  allIds: string[]
}

const KanbanColumnView = memo(function KanbanColumnView({
  col,
  list,
  stat,
  summaryFieldName,
  model,
  viewId,
  primary,
  coverAttach,
  cardFields,
  readOnly,
  writable,
  activeRecordId,
  drag,
  setDrag,
  onDropCol,
  onAddCard,
  onColumnMenu,
  onOpenRecord,
  allIds,
}: ColumnViewProps) {
  const estHeight = coverAttach ? 210 : 88 + Math.min(4, cardFields.length) * 24
  const vList = useVirtualList<HTMLDivElement>(list.length, estHeight, 8)
  const canDrop = !!drag && (writable || drag.from === col.key)
  const isOverCol = drag?.over === col.key
  const accentCls = col.choice ? ` c${col.choice.color % 10}` : ''
  const statTitle =
    stat && summaryFieldName
      ? `${list.length} 条记录 · ${summaryFieldName}${stat.label} ${stat.value}`
      : `${list.length} 条记录`

  const badgeInner = (
    <>
      <span>{list.length}</span>
      {stat && (
        <>
          <span className="bt-col-stat-dot">·</span>
          <span className="bt-col-stat-text ellipsis">
            {stat.label} {stat.value}
          </span>
        </>
      )}
    </>
  )

  return (
    <div
      className={'bt-col' + accentCls + (isOverCol ? ' over' : '')}
      onDragOver={(e) => {
        if (!drag || !canDrop) return
        e.preventDefault()
        if (drag.over !== col.key) setDrag({ ...drag, over: col.key, before: undefined })
      }}
      onDrop={(e) => onDropCol(e, col, drag)}
    >
      <div className="bt-col-head">
        {col.choice ? (
          <Tag choice={col.choice} />
        ) : col.key === KANBAN_EMPTY ? (
          <span className="bt-col-none">未分组</span>
        ) : (
          <span className="bt-col-label ellipsis" title={col.label}>
            {col.label}
          </span>
        )}
        {readOnly ? (
          <span className={'bt-col-count' + (stat ? ' with-stat' : '')} title={statTitle}>
            {badgeInner}
          </span>
        ) : (
          <button
            type="button"
            className={'bt-col-count interactive' + (stat ? ' with-stat' : '')}
            title={`${statTitle}（点击设置列统计）`}
            onClick={(e) =>
              openPopover(
                e.currentTarget,
                () => (
                  <div className="bt-panel">
                    <div className="bt-panel-title">列顶部统计</div>
                    <KanbanSummaryControls model={model} viewId={viewId} />
                  </div>
                ),
                { width: 296, align: 'left' },
              )
            }
          >
            {badgeInner}
          </button>
        )}
        <span className="spacer" />
        {!readOnly && (
          <>
            {writable && (
              <IconButton size="sm" label="在此列新建记录" onClick={() => onAddCard(col)}>
                <IconPlus width={14.5} height={14.5} />
              </IconButton>
            )}
            {col.choice && (
              <IconButton size="sm" label="分组列操作" onClick={(e) => onColumnMenu(e.currentTarget, col.choice!)}>
                <IconMore width={14.5} height={14.5} />
              </IconButton>
            )}
          </>
        )}
      </div>
      <div className="bt-col-body">
        {list.length > 0 && (
          <div
            ref={vList.containerRef}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              paddingTop: vList.before,
              paddingBottom: vList.after,
            }}
          >
            {list.slice(vList.start, vList.end).map((r, k) => {
              const i = vList.start + k
              const coverImg = coverAttach ? ((cellValue(r, coverAttach) as AttachmentValue[] | undefined) ?? []).find(isImage) : undefined
              const title = primary ? displayText(primary, cellValue(r, primary)) : ''
              return (
                <div
                  key={r.id}
                  data-vrow
                  className={
                    'bt-card' +
                    (activeRecordId === r.id ? ' ring-2 ring-accent border-accent' : '') +
                    (drag?.id === r.id && drag.from === col.key ? ' dragging' : '') +
                    (isOverCol && drag?.before === r.id ? ' drop-before' : '')
                  }
                  draggable={!readOnly}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move'
                    e.dataTransfer.setData('text/plain', r.id)
                    setDrag({ id: r.id, from: col.key })
                  }}
                  onDragEnd={() => setDrag(null)}
                  onDragOver={(e) => {
                    if (!drag || drag.id === r.id || !canDrop) return
                    e.preventDefault()
                    e.stopPropagation()
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                    const before = e.clientY < rect.top + rect.height / 2 ? r.id : list[i + 1]?.id
                    if (drag.over !== col.key || drag.before !== before) setDrag({ ...drag, over: col.key, before })
                  }}
                  onDrop={(e) => {
                    e.stopPropagation()
                    onDropCol(e, col, drag)
                  }}
                  onClick={() => onOpenRecord(r.id, allIds)}
                >
                  {coverImg && (
                    <div className="bt-card-cover">
                      <img src={coverImg.url} alt="" loading="lazy" />
                    </div>
                  )}
                  <div className={'bt-card-title' + (title ? '' : ' muted')}>
                    {title || '未命名记录'}
                    {r.doc_id && (
                      <span className="bt-doc-indicator" title="包含记录详细文档">
                        <IconDoc width={11} height={11} />
                      </span>
                    )}
                  </div>
                  {cardFields.map((f) => (
                    <CardLine key={f.id} field={f} rec={r} />
                  ))}
                </div>
              )
            })}
          </div>
        )}
        {!readOnly && writable && (
          <button className="bt-col-add" onClick={() => onAddCard(col)}>
            <IconPlus width={14} height={14} /> 添加记录
          </button>
        )}
      </div>
    </div>
  )
})
