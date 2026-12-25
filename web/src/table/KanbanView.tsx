import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { openMenu, openPopover, promptText } from '../components/dialog'
import { IconDoc, IconEdit, IconMore, IconPlus, IconTrash } from '../components/icons'
import { ValueView, Tag } from './editors'
import {
  cellMatches,
  cellValue,
  defaultSummaryKind,
  displayText,
  isEmptyValue,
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
} from './engine'
import { openFieldEditor } from './FieldEditor'
import { FieldTypeIcon } from './icons'
import type { TableModel } from './model'
import { KanbanSummaryControls } from './ViewPanels'
import { isComputed, newId, TAG_COLORS, type AttachmentValue, type Choice, type Field, type Rec, type TableData, type View } from './types'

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

const PAGE = 50
const isImage = (a: AttachmentValue) => a.mime.startsWith('image/')

export default function KanbanView({ model, table, view, readOnly, onOpenRecord, activeRecordId, search = '', onSearchCount }: Props) {
  const cfg = view.config
  const groupField = kanbanField(table, view)
  const needle = searchNeedle(search)
  const records = useMemo(() => {
    const list = viewRecords(table, view, model.sticky)
    if (!needle) return list
    const fields = visibleFields(table, view)
    return list.filter((r) => fields.some((f) => cellMatches(f, r, needle)))
  }, [table, view, model, needle])
  useLayoutEffect(() => onSearchCount?.(records.length), [records.length, onSearchCount])
  const primary = primaryField(table)
  const visFields = useMemo(() => visibleFields(table, view), [table, view])
  const coverAttach = useMemo(() => visFields.find((f) => f.type === 'attachment'), [visFields])
  const cardFields = useMemo(
    () => visFields.filter((f) => f.id !== primary?.id && f.id !== groupField?.id && f.id !== coverAttach?.id),
    [visFields, primary, groupField, coverAttach],
  )
  const [drag, setDrag] = useState<{ id: string; from: string; over?: string; before?: string } | null>(null)
  const sorted = !!cfg.sorts?.length
  const [limits, setLimits] = useState<Record<string, number>>({})
  useEffect(() => setLimits({}), [view.id, needle, groupField?.id])
  const limitOf = (key: string) => limits[key] ?? PAGE

  const layout = useMemo(() => (groupField ? kanbanLayout(groupField, records, cfg.hideEmptyColumn) : null), [groupField, records, cfg.hideEmptyColumn])
  const summaryMeta = useMemo(() => {
    const ks = cfg.kanbanSummary
    if (!ks?.field || !ks.kind || ks.kind === 'none' || ks.kind === 'count') return null
    const f = table.fields.find((x) => x.id === ks.field)
    if (!f) return null
    const valid = summaryKinds(f).some((k) => k.kind === ks.kind && k.kind !== 'none' && k.kind !== 'count')
    return { field: f, kind: valid ? ks.kind : defaultSummaryKind(f) }
  }, [cfg.kanbanSummary, table.fields])

  if (!groupField || !layout) {
    const fields = table.fields.filter(kanbanFieldOk)
    return (
      <div className="bt-kanban-empty">
        <p>{cfg.kanbanExpr !== undefined ? '分组表达式为空或有误，请在工具栏的「看板设置」中修改，或改为按字段分组。' : '看板按一个字段把记录分成多列，请选择分组字段。'}</p>
        {!readOnly && fields.length > 0 && (
          <select className="bt-input" value="" onChange={(e) => e.target.value && model.updateView(view.id, { kanbanField: e.target.value, kanbanExpr: undefined })}>
            <option value="">选择分组字段…</option>
            {fields.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        )}
        {!readOnly && (
          <button
            className="bt-btn-add"
            onClick={(e) =>
              openFieldEditor(e.currentTarget, model, {
                type: 'select',
                name: '状态',
                onCreated: (id) => model.updateView(view.id, { kanbanField: id, kanbanExpr: undefined }),
              })
            }
          >
            <IconPlus width={15} height={15} /> 新建单选字段
          </button>
        )}
      </div>
    )
  }

  const { columns, byColumn, hiddenRecords } = layout
  const choices = groupField.options.choices ?? []
  const hasChoices = groupField.type === 'select' || groupField.type === 'multiselect'
  const writable = !isComputed(groupField.type)
  const allIds = [...new Set(columns.flatMap((c) => byColumn.get(c.key)!.map((r) => r.id)))]
  const canDropIn = (colKey: string) => !!drag && (writable || drag.from === colKey)

  const drop = (e: DragEvent, col: KanbanColumn) => {
    e.preventDefault()
    if (!drag || !canDropIn(col.key)) return
    const colKey = col.key
    const rec = model.record(drag.id)
    const before = drag.before ?? byColumn.get(colKey)!.filter((r) => r.id !== drag.id)[limitOf(colKey)]?.id
    const from = drag.from
    setDrag(null)
    if (!rec) return
    const data = kanbanMoveData(groupField, rec, from, col)
    let sort: number | undefined
    if (!sorted) {
      const list = byColumn.get(colKey)!.filter((r) => r.id !== rec.id)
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
  }

  const addCard = (col: KanbanColumn) => {
    const colKey = col.key
    const data = kanbanNewData(groupField, col)
    const list = byColumn.get(colKey)!
    const [id] = model.addRecords([data], list.at(-1)?.id)
    setLimits((l) => ({ ...l, [colKey]: Math.max(limitOf(colKey), list.length + 1) }))
    onOpenRecord(id, [...allIds, id])
  }

  const columnMenu = (el: HTMLElement, c: Choice) =>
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

  return (
    <div className="bt-kanban">
      {columns.map((col) => {
        const list = byColumn.get(col.key)!
        const shown = list.slice(0, limitOf(col.key))
        const accentCls = col.choice ? ` c${col.choice.color % 10}` : ''
        const stat = summaryMeta ? summarizeParts(summaryMeta.field, summaryMeta.kind, list) : null
        const statTitle =
          stat && summaryMeta
            ? `${list.length} 条记录 · ${summaryMeta.field.name}${stat.label} ${stat.value}`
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
            key={col.key}
            className={'bt-col' + accentCls + (drag?.over === col.key ? ' over' : '')}
            onDragOver={(e) => {
              if (!drag || !canDropIn(col.key)) return
              e.preventDefault()
              if (drag.over !== col.key) setDrag({ ...drag, over: col.key, before: undefined })
            }}
            onDrop={(e) => drop(e, col)}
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
                          <KanbanSummaryControls model={model} viewId={view.id} />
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
                    <button className="icon-btn sm" title="新建记录" aria-label="新建记录" onClick={() => addCard(col)}>
                      <IconPlus width={15} height={15} />
                    </button>
                  )}
                  {col.choice && (
                    <button className="icon-btn sm" title="更多" aria-label="更多" onClick={(e) => columnMenu(e.currentTarget, col.choice!)}>
                      <IconMore width={15} height={15} />
                    </button>
                  )}
                </>
              )}
            </div>
            <div className="bt-col-body">
              {shown.map((r) => {
                const coverImg = coverAttach ? ((cellValue(r, coverAttach) as AttachmentValue[] | undefined) ?? []).find(isImage) : undefined
                return (
                  <div
                    key={r.id}
                    className={
                      'bt-card' +
                      (activeRecordId === r.id ? ' ring-2 ring-accent border-accent' : '') +
                      (drag?.id === r.id && drag.from === col.key ? ' dragging' : '') +
                      (drag?.over === col.key && drag.before === r.id ? ' drop-before' : '')
                    }
                    draggable={!readOnly}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move'
                      e.dataTransfer.setData('text/plain', r.id)
                      setDrag({ id: r.id, from: col.key })
                    }}
                    onDragEnd={() => setDrag(null)}
                    onDragOver={(e) => {
                      if (!drag || drag.id === r.id || !canDropIn(col.key)) return
                      e.preventDefault()
                      e.stopPropagation()
                      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                      const i = shown.indexOf(r)
                      const before = e.clientY < rect.top + rect.height / 2 ? r.id : list[i + 1]?.id
                      if (drag.over !== col.key || drag.before !== before) setDrag({ ...drag, over: col.key, before })
                    }}
                    onDrop={(e) => {
                      e.stopPropagation()
                      drop(e, col)
                    }}
                    onClick={() => onOpenRecord(r.id, allIds)}
                  >
                    {coverImg && (
                      <div className="bt-card-cover">
                        <img src={coverImg.url} alt="" loading="lazy" />
                      </div>
                    )}
                    <div className={'bt-card-title' + (primary && displayText(primary, cellValue(r, primary)) ? '' : ' muted')}>
                      {(primary && displayText(primary, cellValue(r, primary))) || '未命名记录'}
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
              {shown.length < list.length && (
                <LoadMore
                  key={shown.length}
                  rest={list.length - shown.length}
                  onLoad={() => setLimits((l) => ({ ...l, [col.key]: (l[col.key] ?? PAGE) + PAGE }))}
                />
              )}
              {!readOnly && writable && shown.length === list.length && (
                <button className="bt-col-add" onClick={() => addCard(col)}>
                  <IconPlus width={14} height={14} /> 添加记录
                </button>
              )}
            </div>
          </div>
        )
      })}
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

export function LoadMore({ rest, onLoad }: { rest: number; onLoad: () => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  const load = useRef(onLoad)
  load.current = onLoad
  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && load.current(), { rootMargin: '300px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [])
  return (
    <button ref={ref} className="bt-col-more" onClick={() => load.current()}>
      还有 {rest} 条记录，继续加载
    </button>
  )
}

export function CardLine({ field, rec }: { field: Field; rec: Rec }) {
  if (isEmptyValue(cellValue(rec, field))) return null
  const content = ValueView({ field, rec })
  return (
    <div className="bt-card-line">
      <span className="bt-card-label" title={field.name}>
        <FieldTypeIcon type={field.type} size={12} />
        <span className="ellipsis">{field.name}</span>
      </span>
      <span className="bt-card-value">{content}</span>
    </div>
  )
}
