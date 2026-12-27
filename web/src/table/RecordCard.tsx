import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { copyText, toast } from '../components/dialog'
import {
  IconChevron,
  IconClose,
  IconCopy,
  IconDown,
  IconHistory,
  IconLink,
  IconMaximize,
  IconPlus,
  IconSidebarOpen,
  IconStandardWidth,
  IconTrash,
  IconUp,
} from '../components/icons'
import { IconButton, Segmented } from '../components/ui'
import { FieldInput } from './editors'
import { cellValue, displayText, fmtDateTime, orderedFields } from './engine'
import { openFieldEditor } from './FieldEditor'
import { FieldTypeIcon } from './icons'
import { tableLookup, useTable, type TableModel } from './model'
import { fieldTypeLabel } from './types'

const RecordDocSection = lazy(() => import('./RecordDocSection'))
const RecordHistory = lazy(() => import('./RecordHistory'))

export type RecordLayoutMode = 'drawer' | 'modal' | 'full'

const LAYOUT_KEY = 'qj.recordLayout'

function loadLayoutMode(): RecordLayoutMode {
  try {
    const v = localStorage.getItem(LAYOUT_KEY)
    if (v === 'drawer' || v === 'modal' || v === 'full') return v
  } catch {
    /* ignore */
  }
  return 'drawer'
}

interface Props {
  model: TableModel
  viewId: string
  recordId: string
  list: string[]
  readOnly: boolean
  shareToken?: string
  onNavigate: (id: string) => void
  onClose: () => void
}

/**
 * 3-Mode Floating Glass Record Workspace (`右侧抽屉` | `居中弹窗` | `全屏展开`) unifying structured
 * Bitable fields with an independent full-featured Markdown Document (`bt_records.doc_id`).
 */
export default function RecordCard({
  model,
  viewId,
  recordId,
  list,
  readOnly,
  shareToken,
  onNavigate,
  onClose,
}: Props) {
  const table = useTable(model)
  const lk = tableLookup(table)
  const rec = lk.recById.get(recordId)
  const view = lk.viewById.get(viewId)
  const fields = orderedFields(table, view)
  const hidden = new Set(view?.config.hidden ?? [])
  const listIndexMap = useMemo(() => {
    const m = new Map<string, number>()
    for (let idx = 0; idx < list.length; idx++) m.set(list[idx], idx)
    return m
  }, [list])
  const i = listIndexMap.get(recordId) ?? -1
  const prev = i > 0 ? list[i - 1] : undefined
  const next = i >= 0 && i < list.length - 1 ? list[i + 1] : undefined

  const [layout, setLayout] = useState<RecordLayoutMode>(loadLayoutMode)
  const [propsCollapsed, setPropsCollapsed] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const historyAnchorRef = useRef<HTMLDivElement>(null)

  const changeLayout = (nextMode: RecordLayoutMode) => {
    setLayout(nextMode)
    try {
      localStorage.setItem(LAYOUT_KEY, nextMode)
    } catch {
      /* ignore */
    }
  }

  const primary = fields[0]
  const rawTitle = primary ? displayText(primary, cellValue(rec ?? ({ data: {} } as any), primary)) : ''
  const [heroTitle, setHeroTitle] = useState(rawTitle)
  useEffect(() => setHeroTitle(rawTitle), [rawTitle, recordId])

  // Take focus away from the underlying grid when opened
  useEffect(() => {
    const a = document.activeElement as HTMLElement | null
    if (a && !a.closest('.bt-sheet')) a.blur()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      const typing = t.closest?.('input, textarea, select, [contenteditable], .cm-editor, .ProseMirror')
      if (e.key === 'Escape') {
        if (document.querySelector('[data-floating-open="1"], [data-modal]:not([data-closing="1"]), .ink-board-modal')) return
        e.stopPropagation()
        if (typing) (t as HTMLElement).blur()
        else onClose()
        return
      }
      if (typing || t.closest?.('[data-floating-panel], .popover')) return
      if ((e.key === 'ArrowUp' || e.key === 'k') && prev) onNavigate(prev)
      if ((e.key === 'ArrowDown' || e.key === 'j') && next) onNavigate(next)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [prev, next, onNavigate, onClose])

  useEffect(() => {
    if (!rec) onClose()
  }, [rec, onClose])
  if (!rec) return null

  const heroEditable = primary?.type === 'text' && !readOnly && !model.readOnly
  const commitHero = () => {
    if (!primary || !heroEditable) return
    const nextVal = heroTitle.trim()
    if (nextVal !== (rec.data[primary.id] ?? '')) model.setCells([{ rec: rec.id, field: primary.id, value: nextVal }])
  }

  const copyRecordLink = () => {
    const origin = typeof location !== 'undefined' ? location.origin : ''
    const path = shareToken
      ? `${origin}/s/${encodeURIComponent(shareToken)}/${encodeURIComponent(table.id)}?record=${encodeURIComponent(rec.id)}`
      : table.repo_id
        ? `${origin}/r/${encodeURIComponent(table.repo_id)}/t/${encodeURIComponent(table.id)}?record=${encodeURIComponent(rec.id)}`
        : typeof location !== 'undefined'
          ? `${origin}${location.pathname}?record=${encodeURIComponent(rec.id)}`
          : ''
    if (path) void copyText(path, '已复制记录直达链接')
  }

  const toggleHistory = () => {
    setHistoryOpen((cur) => {
      const nextState = !cur
      if (nextState) {
        requestAnimationFrame(() => {
          historyAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        })
      }
      return nextState
    })
  }

  const bodyVisible = fields.filter((f, idx) => (idx === 0 ? primary?.type !== 'text' : !hidden.has(f.id)))
  const hiddenFields = fields.filter((f, idx) => idx > 0 && hidden.has(f.id))

  return (
    <div
      className={`bt-sheet-backdrop mode-${layout}`}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <aside className={`bt-sheet mode-${layout}`} role="dialog" aria-modal="true" aria-label="记录详情工作区">
        <header className="bt-sheet-head">
          <div className="bt-sheet-nav">
            <IconButton size="sm" label="上一条记录 (↑)" disabled={!prev} onClick={() => prev && onNavigate(prev)}>
              <IconUp width={14.5} height={14.5} />
            </IconButton>
            <IconButton size="sm" label="下一条记录 (↓)" disabled={!next} onClick={() => next && onNavigate(next)}>
              <IconDown width={14.5} height={14.5} />
            </IconButton>
            {i >= 0 && list.length > 0 && (
              <span className="bt-sheet-pos">
                {i + 1} / {list.length}
              </span>
            )}
          </div>

          <Segmented<RecordLayoutMode>
            size="sm"
            label="窗口布局切换"
            className="ml-1.5 max-sm:hidden"
            value={layout}
            onChange={changeLayout}
            options={[
              {
                value: 'drawer',
                title: '右侧抽屉',
                icon: <IconSidebarOpen width={13.5} height={13.5} style={{ transform: 'scaleX(-1)' }} />,
              },
              {
                value: 'modal',
                title: '居中弹窗',
                icon: <IconStandardWidth width={13.5} height={13.5} />,
              },
              {
                value: 'full',
                title: '全屏展开',
                icon: <IconMaximize width={13.5} height={13.5} />,
              },
            ]}
          />

          <span className="spacer" />

          {!readOnly && !model.readOnly && (
            <IconButton
              size="sm"
              label={historyOpen ? '收起修改记录' : '修改记录'}
              active={historyOpen}
              onClick={toggleHistory}
            >
              <IconHistory width={15} height={15} />
            </IconButton>
          )}

          <IconButton size="sm" label="复制记录链接" onClick={copyRecordLink}>
            <IconLink width={15} height={15} />
          </IconButton>

          {!readOnly && (
            <>
              <IconButton
                size="sm"
                label="创建记录副本"
                onClick={() => {
                  const [newRecId] = model.addRecords([JSON.parse(JSON.stringify(rec.data))], rec.id)
                  toast('已复制记录')
                  onNavigate(newRecId)
                }}
              >
                <IconCopy width={15} height={15} />
              </IconButton>
              <IconButton
                size="sm"
                variant="danger-ghost"
                label="删除记录"
                onClick={() => {
                  const target = next ?? prev
                  model.deleteRecords([rec.id])
                  if (target) onNavigate(target)
                  else onClose()
                  toast('已删除记录', {
                    ms: 4200,
                    action: {
                      label: '撤销',
                      onClick: () => {
                        model.undo()
                      },
                    },
                  })
                }}
              >
                <IconTrash width={15} height={15} />
              </IconButton>
            </>
          )}

          <IconButton size="sm" label="关闭 (Esc)" onClick={onClose}>
            <IconClose width={16} height={16} />
          </IconButton>
        </header>

        <div className="bt-sheet-body">
          <div className="bt-sheet-content">
            {primary && (
              <div className="bt-sheet-hero">
                {heroEditable ? (
                  <input
                    className="bt-sheet-hero-input"
                    aria-label={primary.name || '记录标题'}
                    value={heroTitle}
                    placeholder="未命名记录"
                    onChange={(e) => setHeroTitle(e.target.value)}
                    onBlur={commitHero}
                    onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
                  />
                ) : (
                  <div className={'bt-sheet-hero-static' + (rawTitle ? '' : ' muted')}>{rawTitle || '未命名记录'}</div>
                )}
              </div>
            )}

            {/* Collapsible Structured Properties Section */}
            {(bodyVisible.length > 0 || hiddenFields.length > 0 || (!readOnly && !model.readOnly)) && (
              <section className="bt-sheet-props-section">
                <div className="bt-sheet-props-head">
                  <button
                    type="button"
                    className="bt-sheet-props-toggle"
                    aria-expanded={!propsCollapsed}
                    onClick={() => setPropsCollapsed((v) => !v)}
                  >
                    <IconChevron
                      width={13}
                      height={13}
                      style={{ transform: propsCollapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.16s' }}
                    />
                    <span>属性 ({bodyVisible.length})</span>
                  </button>
                  {!readOnly && !model.readOnly && !propsCollapsed && (
                    <IconButton
                      size="sm"
                      label="新建属性字段"
                      onClick={(e) => openFieldEditor(e.currentTarget, model, { viewId, after: fields.at(-1)?.id })}
                    >
                      <IconPlus width={14} height={14} />
                    </IconButton>
                  )}
                </div>

                {!propsCollapsed && (
                  <div className="bt-sheet-props-panel">
                    <div className={`bt-sheet-fields ${layout !== 'drawer' ? 'wide-grid' : ''}`}>
                      {bodyVisible.map((f) => (
                        <div key={rec.id + f.id} className="bt-sheet-field">
                          <button
                            type="button"
                            className="bt-sheet-label"
                            title={readOnly ? fieldTypeLabel(f.type) : `${f.name}（${fieldTypeLabel(f.type)}）· 点击编辑`}
                            disabled={readOnly}
                            onClick={(e) => !readOnly && openFieldEditor(e.currentTarget, model, { field: f })}
                          >
                            <FieldTypeIcon type={f.type} size={14} className="bt-sheet-label-icon" />
                            <span className="ellipsis">{f.name}</span>
                          </button>
                          <div className="bt-sheet-control">
                            <FieldInput model={model} field={f} rec={rec} readOnly={readOnly} />
                          </div>
                        </div>
                      ))}
                    </div>

                    {hiddenFields.length > 0 && (
                      <details className="bt-sheet-hidden">
                        <summary>隐藏属性 ({hiddenFields.length})</summary>
                        <div className={`bt-sheet-fields ${layout !== 'drawer' ? 'wide-grid' : ''}`}>
                          {hiddenFields.map((f) => (
                            <div key={rec.id + f.id} className="bt-sheet-field">
                              <button
                                type="button"
                                className="bt-sheet-label"
                                title={fieldTypeLabel(f.type)}
                                disabled={readOnly}
                                onClick={(e) => !readOnly && openFieldEditor(e.currentTarget, model, { field: f })}
                              >
                                <FieldTypeIcon type={f.type} size={14} className="bt-sheet-label-icon" />
                                <span className="ellipsis">{f.name}</span>
                              </button>
                              <div className="bt-sheet-control">
                                <FieldInput model={model} field={f} rec={rec} readOnly={readOnly} />
                              </div>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* Independent Full-Featured Markdown Sub-Document Workspace */}
            <Suspense fallback={<div className="py-4 text-[12.5px] text-ink-3">加载正文中…</div>}>
              <RecordDocSection
                key={rec.id}
                tableId={table.id}
                repoId={table.repo_id}
                recordId={rec.id}
                recordTitle={rawTitle}
                docId={rec.doc_id}
                readOnly={readOnly || model.readOnly}
                shareToken={shareToken}
                onDocInitialized={(newDocId) => model.patchRecordDocId(rec.id, newDocId)}
              />
            </Suspense>

            <div className="bt-sheet-meta">
              创建 {fmtDateTime(rec.created_at)} · 更新 {fmtDateTime(rec.updated_at)}
            </div>

            <div ref={historyAnchorRef}>
              {!readOnly && !model.readOnly && historyOpen && (
                <Suspense fallback={null}>
                  <RecordHistory key={rec.id} model={model} recordId={rec.id} onClose={() => setHistoryOpen(false)} />
                </Suspense>
              )}
            </div>
          </div>
        </div>
      </aside>
    </div>
  )
}
