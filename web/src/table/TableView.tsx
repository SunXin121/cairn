import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { confirmDialog, openMenu, openPopover, toast } from '../components/dialog'
import {
  IconCards,
  IconClose,
  IconCopy,
  IconDoc,
  IconDown,
  IconEdit,
  IconPlus,
  IconSearch,
  IconTrash,
  IconUp,
} from '../components/icons'
import { IconButton } from '../components/ui'
import { CardLine } from './editors'
import {
  activeConds,
  cellMatches,
  cellValue,
  clearSearchCache,
  countViewRecords,
  displayText,
  primaryField,
  searchNeedle,
  viewRecords,
  visibleFields,
} from './engine'
import {
  IconBoard,
  IconCalendar,
  IconChart,
  IconFields,
  IconFilter,
  IconForm,
  IconGallery,
  IconGantt,
  IconGrid,
  IconGroup,
  IconRedo,
  IconRowHeight,
  IconSort,
  IconUndo,
  IconViewSettings,
} from './icons'
import { tableLookup, useTable, type TableModel } from './model'
import { CalendarPanel, FieldsPanel, FilterPanel, GalleryPanel, GanttPanel, GroupPanel, KanbanPanel, SortPanel } from './ViewPanels'
import { useVirtualList } from './virtual'
import { ROW_HEIGHTS, rowHeightInfo, type TableData, type View, type ViewType } from './types'

const GridView = lazy(() => import('./GridView'))
const KanbanView = lazy(() => import('./KanbanView'))
const GalleryView = lazy(() => import('./GalleryView'))
const CalendarView = lazy(() => import('./CalendarView'))
const GanttView = lazy(() => import('./GanttView'))
const FormView = lazy(() => import('./FormView'))
const ChartView = lazy(() => import('./ChartView'))
const RecordCard = lazy(() => import('./RecordCard'))

interface Props {
  model: TableModel
  readOnly: boolean
  shareToken?: string
  viewId?: string
  onViewChange?: (id: string) => void
  openRecordId?: string
  onRecordClosed?: () => void
  /** Left-Table-Right-Doc synced split mode: clicking/focusing rows updates the right pane instead of popping a modal */
  splitRecordMode?: boolean
  selectedRecordId?: string
  onSelectRecord?: (id: string, list: string[]) => void
  openCardSignal?: { id: string; nonce: number } | null
}

export const viewIcon = (t: ViewType) => (
  <span className={`bt-view-icon ${t}`}>
    {t === 'kanban' ? (
      <IconBoard width={14.5} height={14.5} />
    ) : t === 'gallery' ? (
      <IconGallery width={14.5} height={14.5} />
    ) : t === 'calendar' ? (
      <IconCalendar width={14.5} height={14.5} />
    ) : t === 'gantt' ? (
      <IconGantt width={14.5} height={14.5} />
    ) : t === 'form' ? (
      <IconForm width={14.5} height={14.5} />
    ) : t === 'chart' ? (
      <IconChart width={14.5} height={14.5} />
    ) : (
      <IconGrid width={14.5} height={14.5} />
    )}
  </span>
)

export default function TableView({
  model,
  readOnly,
  shareToken,
  viewId,
  onViewChange,
  openRecordId,
  onRecordClosed,
  splitRecordMode,
  selectedRecordId,
  onSelectRecord,
  openCardSignal,
}: Props) {
  const table = useTable(model)
  const [localView, setLocalView] = useState<string | undefined>(viewId)
  const active: View = table.views.find((v) => v.id === (viewId ?? localView)) ?? table.views[0]
  const [card, setCard] = useState<{ id: string; list: string[] } | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(400)

  // inline rename & tab drag state
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [dragTab, setDragTab] = useState<{ id: string; over?: string; after?: boolean } | null>(null)
  const [mobileCards, setMobileCards] = useState(false)

  // table search: grid highlights matching cells and steps through them, kanban filters cards
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const big = table.records.length > 3000
  useEffect(() => {
    if (!big) return setDebounced(query)
    const t = window.setTimeout(() => setDebounced(query), 250)
    return () => clearTimeout(t)
  }, [query, big])
  const search = useDeferredValue(big ? debounced : query)
  const [cursor, setCursor] = useState(0)
  const [hits, setHits] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const activeId = active?.id
  useEffect(() => setCursor(0), [search, activeId])

  const openSearch = () => {
    setSearchOpen(true)
    requestAnimationFrame(() => {
      searchRef.current?.focus()
      searchRef.current?.select()
    })
  }
  const closeSearch = () => {
    setSearchOpen(false)
    setQuery('')
    clearSearchCache()
  }
  useEffect(() => {
    if (!query.trim()) clearSearchCache()
  }, [query])
  useEffect(() => () => clearSearchCache(), [])
  const step = (d: number) => hits && setCursor((c) => (((c + d) % hits) + hits) % hits)

  // Lazy-hydrate full table records when switching away from a schema-only (`?records=0`) Form view
  const [hydratingRecords, setHydratingRecords] = useState(false)
  useEffect(() => {
    if (!active || active.type === 'form' || model.recordsLoaded) return
    let alive = true
    setHydratingRecords(true)
    model
      .ensureRecords()
      .catch(() => {})
      .finally(() => {
        if (alive) setHydratingRecords(false)
      })
    return () => {
      alive = false
    }
  }, [active, model, table])

  // Ctrl+F searches the table while focus is in it (or nowhere in particular)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'f') return
      const t = e.target as HTMLElement
      if (!(t === document.body || rootRef.current?.contains(t))) return
      if (document.querySelector('.bt-sheet, [data-modal], [data-drill-drawer]')) return
      e.preventDefault()
      openSearch()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const selectView = (id: string) => {
    setLocalView(id)
    onViewChange?.(id)
  }

  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setHeight(Math.max(200, el.clientHeight)))
    ro.observe(el)
    setHeight(Math.max(200, el.clientHeight))
    return () => ro.disconnect()
  }, [active?.type])

  // undo / redo outside text inputs
  useEffect(() => {
    if (readOnly) return
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      const t = e.target as HTMLElement
      if (t.closest?.('input, textarea, select, [contenteditable="true"]')) return
      const k = e.key.toLowerCase()
      if (k === 'z' && !e.shiftKey) {
        e.preventDefault()
        if (!model.undo()) toast('没有可撤销的操作')
      } else if ((k === 'z' && e.shiftKey) || k === 'y') {
        e.preventDefault()
        model.redo()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [model, readOnly])

  const openRecord = useCallback(
    (id: string, list: string[]) => {
      if (splitRecordMode && onSelectRecord) {
        onSelectRecord(id, list)
        return
      }
      setCard({ id, list })
    },
    [splitRecordMode, onSelectRecord],
  )
  const closeCard = useCallback(() => {
    setCard(null)
    onRecordClosed?.()
  }, [onRecordClosed])
  const navCard = useCallback((id: string) => setCard((c) => (c ? { ...c, id } : c)), [])

  useEffect(() => {
    if (!openRecordId || !active) return
    if (!tableLookup(table).recById.has(openRecordId)) return
    const list = viewRecords(table, active, model.sticky).map((r) => r.id)
    const ordered = list.includes(openRecordId) ? list : [openRecordId, ...list]
    if (splitRecordMode && onSelectRecord) {
      onSelectRecord(openRecordId, ordered)
    } else {
      setCard({ id: openRecordId, list: ordered })
    }
  }, [openRecordId, active, table, model, splitRecordMode, onSelectRecord])

  useEffect(() => {
    if (!openCardSignal || !active) return
    if (!tableLookup(table).recById.has(openCardSignal.id)) return
    const list = viewRecords(table, active, model.sticky).map((r) => r.id)
    setCard({
      id: openCardSignal.id,
      list: list.includes(openCardSignal.id) ? list : [openCardSignal.id, ...list],
    })
  }, [openCardSignal, active, table, model])

  // Filter-only record count — NEVER runs O(N log N) Collator sortRecords!
  const shownCount = useMemo(() => (active ? countViewRecords(table, active, model.sticky) : 0), [table, active, model])

  if (!active) return <div className="empty-state">表格没有视图</div>
  const cfg = active.config
  const nFilter = activeConds(table, active).length
  const nSort = cfg.sorts?.length ?? 0
  const nGroup = cfg.groups?.length ?? 0
  const nHidden = (cfg.hidden ?? []).filter((id) => table.fields.some((f, i) => i > 0 && f.id === id)).length
  const rhInfo = rowHeightInfo(cfg.rowHeight)
  const panel = (el: HTMLElement, render: () => React.ReactNode, width = 420, align: 'left' | 'right' = 'right') =>
    openPopover(el, () => render(), { width, align })

  const startRename = (v: View) => {
    if (readOnly) return
    setRenamingId(v.id)
    setRenameText(v.name)
  }
  const commitRename = () => {
    if (!renamingId) return
    const next = renameText.trim()
    const v = table.views.find((x) => x.id === renamingId)
    setRenamingId(null)
    if (next && v && next !== v.name) model.renameView(v.id, next)
  }

  const dropViewTab = (targetId: string, after: boolean) => {
    if (!dragTab || dragTab.id === targetId) return setDragTab(null)
    const rest = table.views.filter((v) => v.id !== dragTab.id)
    const idx = rest.findIndex((v) => v.id === targetId)
    setDragTab(null)
    if (idx < 0) return
    const at = after ? idx + 1 : idx
    const lo = rest[at - 1]
    const hi = rest[at]
    let sort: number
    if (lo && hi) sort = (lo.sort + hi.sort) / 2
    else if (lo) sort = lo.sort + 1
    else if (hi) sort = hi.sort - 1
    else return
    model.moveView(dragTab.id, sort)
  }

  const addView = (el: HTMLElement) =>
    openMenu(
      el,
      [
        { label: '表格视图', icon: viewIcon('grid'), onClick: () => selectView(model.addView(uniqueName(table.views, '表格视图'), 'grid')) },
        { label: '看板视图', icon: viewIcon('kanban'), onClick: () => selectView(model.addView(uniqueName(table.views, '看板视图'), 'kanban')) },
        { label: '画册视图', icon: viewIcon('gallery'), onClick: () => selectView(model.addView(uniqueName(table.views, '画册视图'), 'gallery')) },
        { label: '日历视图', icon: viewIcon('calendar'), onClick: () => selectView(model.addView(uniqueName(table.views, '日历视图'), 'calendar')) },
        { label: '甘特视图', icon: viewIcon('gantt'), onClick: () => selectView(model.addView(uniqueName(table.views, '甘特视图'), 'gantt')) },
        { label: '表单视图', icon: viewIcon('form'), divider: true, onClick: () => selectView(model.addView(uniqueName(table.views, '表单视图'), 'form')) },
        { label: '统计图表', icon: viewIcon('chart'), onClick: () => selectView(model.addView(uniqueName(table.views, '统计图表'), 'chart')) },
      ],
      { align: 'left', width: 176 },
    )

  const viewMenu = (el: HTMLElement, v: View) =>
    openMenu(
      el,
      [
        {
          label: '重命名视图',
          icon: <IconEdit />,
          onClick: () => startRename(v),
        },
        { label: '复制视图', icon: <IconCopy />, onClick: () => selectView(model.addView(uniqueName(table.views, v.name), v.type, JSON.parse(JSON.stringify(v.config)))) },
        {
          label: '删除视图',
          icon: <IconTrash />,
          danger: true,
          divider: true,
          hidden: table.views.length <= 1,
          onClick: async () => {
            if (!(await confirmDialog(`确定删除视图「${v.name}」吗？记录不会被删除。`, { danger: true, okText: '删除' }))) return
            model.deleteView(v.id)
            if (v.id === active.id) selectView(table.views.find((x) => x.id !== v.id)!.id)
          },
        },
      ],
      { align: 'left', width: 168 },
    )

  const rowHeightMenu = (el: HTMLElement) =>
    openMenu(
      el,
      ROW_HEIGHTS.map((r) => ({
        label: `行高：${r.label}`,
        checked: r.value === rhInfo.value,
        onClick: () => model.updateView(active.id, { rowHeight: r.value === 'short' ? undefined : r.value }),
      })),
      { align: 'right', width: 148 },
    )

  const addRecord = () => {
    const [id] = model.addRecords([{}])
    const list = [...viewRecords(model.data, active, model.sticky).map((r) => r.id)]
    if (splitRecordMode && onSelectRecord) {
      onSelectRecord(id, list)
    } else {
      setCard({ id, list })
    }
  }

  return (
    <div className="bt" ref={rootRef}>
      {/* Unified Translucent Sticky Glass Chrome: View Tabs (left) + Icon-First Tools (right) */}
      <div className="bt-chrome">
        <div className="bt-tabs" role="tablist" aria-label="多维表格视图切换">
          {table.views.map((v) => {
            const isRenaming = renamingId === v.id
            const isOver = dragTab?.over === v.id && dragTab.id !== v.id
            return (
              <button
                key={v.id}
                type="button"
                role="tab"
                aria-selected={v.id === active.id}
                draggable={!readOnly && !isRenaming && table.views.length > 1}
                className={
                  'bt-tab' +
                  (v.id === active.id ? ' active' : '') +
                  (dragTab?.id === v.id ? ' dragging' : '') +
                  (isOver ? (dragTab.after ? ' drop-after' : ' drop-before') : '')
                }
                onClick={() => !isRenaming && selectView(v.id)}
                onDoubleClick={() => startRename(v)}
                onContextMenu={(e) => {
                  if (readOnly) return
                  e.preventDefault()
                  viewMenu(e.currentTarget, v)
                }}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move'
                  setDragTab({ id: v.id })
                }}
                onDragEnd={() => setDragTab(null)}
                onDragOver={(e) => {
                  if (!dragTab || dragTab.id === v.id) return
                  e.preventDefault()
                  const r = e.currentTarget.getBoundingClientRect()
                  const after = e.clientX > r.left + r.width / 2
                  if (dragTab.over !== v.id || dragTab.after !== after) setDragTab({ ...dragTab, over: v.id, after })
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  dropViewTab(v.id, !!dragTab?.after)
                }}
              >
                {viewIcon(v.type)}
                {isRenaming ? (
                  <input
                    className="bt-tab-rename"
                    autoFocus
                    value={renameText}
                    onClick={(e) => e.stopPropagation()}
                    onFocus={(e) => e.currentTarget.select()}
                    onChange={(e) => setRenameText(e.target.value)}
                    onBlur={commitRename}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        commitRename()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        setRenamingId(null)
                      }
                    }}
                  />
                ) : (
                  <span className="ellipsis">{v.name}</span>
                )}
                {!readOnly && v.id === active.id && !isRenaming && (
                  <span
                    className="bt-tab-more"
                    role="button"
                    aria-label="视图菜单"
                    title="视图菜单"
                    onClick={(e) => {
                      e.stopPropagation()
                      viewMenu(e.currentTarget.parentElement!, v)
                    }}
                  >
                    ▾
                  </span>
                )}
              </button>
            )
          })}
          {!readOnly && (
            <IconButton size="sm" label="新建视图" onClick={(e) => addView(e.currentTarget)}>
              <IconPlus width={14.5} height={14.5} />
            </IconButton>
          )}
        </div>

        {active.type !== 'form' && (
          <div className="bt-toolbar" role="toolbar" aria-label="视图工具栏">
            <span
              className="bt-record-stat hide-mobile"
              title={nFilter > 0 ? `筛选匹配 ${shownCount} 条 / 共 ${table.records.length} 条记录` : `共 ${table.records.length} 条记录`}
            >
              {nFilter > 0 ? `${shownCount}/${table.records.length}` : table.records.length}
            </span>

            {active.type !== 'chart' && (
              <IconButton
                size="sm"
                label={nHidden > 0 ? `字段配置 (${table.fields.length - nHidden}/${table.fields.length} 显示)` : '字段配置'}
                active={nHidden > 0}
                badge={nHidden > 0 ? table.fields.length - nHidden : undefined}
                onClick={(e) => panel(e.currentTarget, () => <FieldsPanel model={model} viewId={active.id} readOnly={readOnly} />, 352)}
              >
                <IconFields width={15} height={15} />
              </IconButton>
            )}

            <IconButton
              size="sm"
              label={nFilter > 0 ? `筛选 (${nFilter} 项生效)` : '筛选'}
              active={nFilter > 0}
              badge={nFilter > 0 ? nFilter : undefined}
              onClick={(e) => panel(e.currentTarget, () => <FilterPanel model={model} viewId={active.id} />, 584)}
            >
              <IconFilter width={15} height={15} />
            </IconButton>

            {(active.type === 'grid' || active.type === 'gantt') && (
              <IconButton
                size="sm"
                label={nGroup > 0 ? `分组 (${nGroup} 级)` : '分组'}
                active={nGroup > 0}
                badge={nGroup > 0 ? nGroup : undefined}
                onClick={(e) => panel(e.currentTarget, () => <GroupPanel model={model} viewId={active.id} />, 420)}
              >
                <IconGroup width={15} height={15} />
              </IconButton>
            )}

            {active.type !== 'chart' && (
              <IconButton
                size="sm"
                label={nSort > 0 ? `排序 (${nSort} 项)` : '排序'}
                active={nSort > 0}
                badge={nSort > 0 ? nSort : undefined}
                onClick={(e) => panel(e.currentTarget, () => <SortPanel model={model} viewId={active.id} />, 420)}
              >
                <IconSort width={15} height={15} />
              </IconButton>
            )}

            {active.type === 'grid' && !readOnly && (
              <IconButton
                size="sm"
                className="hide-mobile"
                label={`行高：${rhInfo.label}`}
                active={rhInfo.value !== 'short'}
                badge={rhInfo.value !== 'short' ? '' : undefined}
                onClick={(e) => rowHeightMenu(e.currentTarget)}
              >
                <IconRowHeight width={15} height={15} />
              </IconButton>
            )}

            {active.type === 'grid' && (
              <IconButton
                size="sm"
                className="bt-mobile-cards-toggle"
                label={mobileCards ? '切换回网格表格' : '切换为手机卡片列表'}
                active={mobileCards}
                onClick={() => setMobileCards((v) => !v)}
              >
                {mobileCards ? <IconGrid width={15} height={15} /> : <IconCards width={15} height={15} />}
              </IconButton>
            )}

            {active.type === 'kanban' && (
              <IconButton
                size="sm"
                label="看板设置"
                onClick={(e) => panel(e.currentTarget, () => <KanbanPanel model={model} viewId={active.id} />, 332)}
              >
                <IconViewSettings width={15} height={15} />
              </IconButton>
            )}

            {active.type === 'gallery' && (
              <IconButton
                size="sm"
                label="画册设置"
                onClick={(e) => panel(e.currentTarget, () => <GalleryPanel model={model} viewId={active.id} />, 320)}
              >
                <IconViewSettings width={15} height={15} />
              </IconButton>
            )}

            {active.type === 'calendar' && (
              <IconButton
                size="sm"
                label="日历设置"
                onClick={(e) => panel(e.currentTarget, () => <CalendarPanel model={model} viewId={active.id} />, 332)}
              >
                <IconViewSettings width={15} height={15} />
              </IconButton>
            )}

            {active.type === 'gantt' && (
              <IconButton
                size="sm"
                label="甘特设置"
                onClick={(e) => panel(e.currentTarget, () => <GanttPanel model={model} viewId={active.id} />, 348)}
              >
                <IconViewSettings width={15} height={15} />
              </IconButton>
            )}

            {searchOpen ? (
              <div className="bt-search">
                <IconSearch width={13.5} height={13.5} />
                <input
                  ref={searchRef}
                  value={query}
                  placeholder={active.type === 'grid' ? '搜索单元格…' : '搜索记录…'}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      step(e.shiftKey ? -1 : 1)
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      closeSearch()
                    }
                  }}
                />
                {search.trim() && (
                  <span className="bt-search-count">{!hits ? '0' : active.type === 'grid' ? `${Math.min(cursor, hits - 1) + 1}/${hits}` : `${hits}`}</span>
                )}
                {active.type === 'grid' && (
                  <>
                    <IconButton size="sm" label="上一个匹配 (Shift+Enter)" disabled={!hits} onClick={() => step(-1)}>
                      <IconUp width={13.5} height={13.5} />
                    </IconButton>
                    <IconButton size="sm" label="下一个匹配 (Enter)" disabled={!hits} onClick={() => step(1)}>
                      <IconDown width={13.5} height={13.5} />
                    </IconButton>
                  </>
                )}
                <IconButton size="sm" label="关闭搜索 (Esc)" onClick={closeSearch}>
                  <IconClose width={13.5} height={13.5} />
                </IconButton>
              </div>
            ) : (
              <IconButton size="sm" label="搜索 (Ctrl+F)" onClick={openSearch}>
                <IconSearch width={15} height={15} />
              </IconButton>
            )}

            {!readOnly && (
              <>
                <span className="bt-toolbar-sep hide-mobile" />
                <IconButton size="sm" className="hide-mobile" label="撤销 (Ctrl+Z)" disabled={!model.canUndo} onClick={() => model.undo()}>
                  <IconUndo width={15} height={15} />
                </IconButton>
                <IconButton size="sm" className="hide-mobile" label="重做 (Ctrl+Shift+Z)" disabled={!model.canRedo} onClick={() => model.redo()}>
                  <IconRedo width={15} height={15} />
                </IconButton>
              </>
            )}

            {!readOnly && active.type !== 'chart' && (
              <>
                <span className="bt-toolbar-sep" />
                <IconButton size="sm" variant="primary" label="添加记录" onClick={addRecord}>
                  <IconPlus width={15} height={15} />
                </IconButton>
              </>
            )}
          </div>
        )}
      </div>

      <div className={'bt-body ' + active.type + (active.type === 'grid' && mobileCards ? ' mobile-cards' : '')} ref={bodyRef}>
        {active.type !== 'form' && (hydratingRecords || !model.recordsLoaded) ? (
          <div className="ink-loading">加载记录中…</div>
        ) : (
          <Suspense fallback={<div className="ink-loading">加载中…</div>}>
            {active.type === 'form' ? (
              <FormView model={model} table={table} view={active} readOnly={readOnly} />
            ) : active.type === 'chart' ? (
              <ChartView model={model} table={table} view={active} readOnly={readOnly} onOpenRecord={openRecord} search={search} onSearchCount={setHits} />
            ) : active.type === 'grid' && mobileCards ? (
              <MobileRecordCards
                table={table}
                view={active}
                model={model}
                readOnly={readOnly}
                onOpenRecord={openRecord}
                search={search}
                onSearchCount={setHits}
              />
            ) : active.type === 'grid' ? (
              <GridView
                key={active.id}
                model={model}
                table={table}
                view={active}
                readOnly={readOnly}
                onOpenRecord={openRecord}
                onFocusRecord={splitRecordMode ? onSelectRecord : undefined}
                height={height}
                search={search}
                searchCursor={cursor}
                onSearchCount={setHits}
              />
            ) : active.type === 'gallery' ? (
              <GalleryView
                model={model}
                table={table}
                view={active}
                readOnly={readOnly}
                onOpenRecord={openRecord}
                activeRecordId={splitRecordMode ? selectedRecordId : undefined}
                search={search}
                onSearchCount={setHits}
              />
            ) : active.type === 'gantt' ? (
              <GanttView model={model} table={table} view={active} readOnly={readOnly} onOpenRecord={openRecord} search={search} onSearchCount={setHits} />
            ) : active.type === 'calendar' ? (
              <CalendarView model={model} table={table} view={active} readOnly={readOnly} onOpenRecord={openRecord} search={search} onSearchCount={setHits} />
            ) : (
              <KanbanView
                model={model}
                table={table}
                view={active}
                readOnly={readOnly}
                onOpenRecord={openRecord}
                activeRecordId={splitRecordMode ? selectedRecordId : undefined}
                search={search}
                onSearchCount={setHits}
              />
            )}
          </Suspense>
        )}
      </div>

      {card && (
        <Suspense fallback={null}>
          <RecordCard
            model={model}
            viewId={active.id}
            recordId={card.id}
            list={card.list}
            readOnly={readOnly}
            shareToken={shareToken}
            onNavigate={navCard}
            onClose={closeCard}
          />
        </Suspense>
      )}
    </div>
  )
}

function MobileRecordCards({
  model,
  table,
  view,
  readOnly,
  onOpenRecord,
  search,
  onSearchCount,
}: {
  model: TableModel
  table: TableData
  view: View
  readOnly: boolean
  onOpenRecord: (id: string, list: string[]) => void
  search: string
  onSearchCount: (n: number) => void
}) {
  const needle = searchNeedle(search)
  const vis = useMemo(() => visibleFields(table, view), [table, view])
  const primary = primaryField(table)
  const cardFields = useMemo(() => vis.filter((f) => f.id !== primary?.id).slice(0, 6), [vis, primary])
  const records = useMemo(() => {
    const list = viewRecords(table, view, model.sticky)
    if (!needle) return list
    return list.filter((r) => vis.some((f) => cellMatches(f, r, needle)))
  }, [table, view, model, needle, vis])
  useLayoutEffect(() => onSearchCount(records.length), [records.length, onSearchCount])
  const allIds = useMemo(() => records.map((r) => r.id), [records])
  const vList = useVirtualList<HTMLDivElement>(records.length, 92 + cardFields.length * 24, 8)

  const add = () => {
    const [id] = model.addRecords([{}])
    onOpenRecord(id, [...allIds, id])
  }

  return (
    <div className="bt-mobile-list">
      {records.length > 0 && (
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
          {records.slice(vList.start, vList.end).map((r, k) => {
            const idx = vList.start + k
            const title = primary ? displayText(primary, cellValue(r, primary)) : ''
            return (
              <div key={r.id} data-vrow className="bt-card bt-mobile-card" onClick={() => onOpenRecord(r.id, allIds)}>
                <div className="bt-mobile-card-head">
                  <span className="bt-mobile-card-idx">#{idx + 1}</span>
                  <span className={'bt-card-title' + (title ? '' : ' muted')}>
                    {title || '未命名记录'}
                    {r.doc_id && (
                      <span className="bt-doc-indicator" title="包含记录详细文档">
                        <IconDoc width={11} height={11} />
                      </span>
                    )}
                  </span>
                </div>
                {cardFields.map((f) => (
                  <CardLine key={f.id} field={f} rec={r} />
                ))}
              </div>
            )
          })}
        </div>
      )}
      {!records.length && <div className="bt-panel-empty">暂无记录</div>}
      {!readOnly && (
        <button type="button" className="bt-col-add" onClick={add}>
          <IconPlus width={15} height={15} /> 添加记录
        </button>
      )}
    </div>
  )
}

function uniqueName(views: View[], base: string) {
  const names = new Set(views.map((v) => v.name))
  if (!names.has(base)) return base
  for (let i = 2; ; i++) if (!names.has(`${base} ${i}`)) return `${base} ${i}`
}
