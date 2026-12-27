import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { api, ApiError, formatTime, nodePath, uploadFile } from '../api'
import { BacklinkList, useBacklinks } from '../components/Backlinks'
import { confirmDialog, openMenu, openPopover, toast } from '../components/dialog'
import IconPicker from '../components/IconPicker'
import {
  IconCards,
  IconClose,
  IconCopyPlus,
  IconDoc,
  IconDown,
  IconDownload,
  IconLink,
  IconMore,
  IconShare,
  IconSparkles,
  IconSplit,
  IconStar,
  IconTrash,
  IconUp,
  IconUpload,
  IconUsers,
  NodeIcon,
  RepoMark,
} from '../components/icons'
import { openNodeMembersDialog } from '../components/NodeMembersDialog'
import { openDefaultRecordTemplateDialog, openSaveAsTemplateDialog } from '../components/TemplateDialog'
import { Crumb } from '../components/page'
import PageHeader, { AncestorCrumbs, Crumbs } from '../components/PageHeader'
import { openShareDialog } from '../components/ShareDialog'
import { Badge, Button, cn, EmptyState, IconButton, Loading } from '../components/ui'
import { emitAppEvent } from '../events'
import { setPageMeta } from '../seo'
import { nodeTitle, useStore } from '../store'
import { exportCSV, importCSV } from '../table/csv'
import { pickFiles } from '../table/editors'
import { cellValue, displayText, primaryField, viewRecords } from '../table/engine'
import { tableLookup, TableModel, useSyncState, useTable } from '../table/model'
import TableView from '../table/TableView'
import type { Rec } from '../table/types'
import { useWorkspace } from '../workspace/WorkspaceContext'
import '../table/table.css'

const RecordDocSection = lazy(() => import('../table/RecordDocSection'))

const lastViewKey = (id: string) => `qj.view.${id}`
const viewTypesCacheKey = (id: string) => `qj.viewTypes.${id}`
const EMPTY_RECS: Rec[] = []

function persistViewTypes(tableId: string, views: { id: string; type: string }[]) {
  try {
    const map: Record<string, string> = {}
    if (views[0]) map.__default = views[0].id
    for (const v of views) map[v.id] = v.type
    localStorage.setItem(viewTypesCacheKey(tableId), JSON.stringify(map))
  } catch {
    /* ignore */
  }
}

function shouldLoadSchemaOnly(tableId: string, searchStr?: string): boolean {
  try {
    const sp = new URLSearchParams(searchStr ?? (typeof location !== 'undefined' ? location.search : ''))
    if (sp.has('record')) return false
    const map = JSON.parse(localStorage.getItem(viewTypesCacheKey(tableId)) ?? 'null') as Record<string, string> | null
    if (!map) return false
    const viewParam = sp.get('view')
    const saved = localStorage.getItem(lastViewKey(tableId))
    const targetId = (viewParam && map[viewParam] ? viewParam : null) ?? (saved && map[saved] ? saved : null) ?? map.__default
    return Boolean(targetId && map[targetId] === 'form')
  } catch {
    return false
  }
}

export default function TablePage({
  repoIdOverride,
  tableIdOverride,
  initialSearch,
  isSecondaryPane,
}: {
  repoIdOverride?: string
  tableIdOverride?: string
  initialSearch?: string
  isSecondaryPane?: boolean
} = {}) {
  const params = useParams() as { repoId?: string; tableId?: string }
  const repoId = repoIdOverride ?? params.repoId ?? ''
  const tableId = tableIdOverride ?? params.tableId ?? ''
  const [model, setModel] = useState<TableModel | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(
    async (forceFull = false) => {
      setError('')
      try {
        const schemaOnly = !forceFull && shouldLoadSchemaOnly(tableId, initialSearch)
        const data = await api.table(tableId, schemaOnly ? { records: 0 } : undefined)
        persistViewTypes(data.id, data.views)
        setModel((m) => {
          if (m && m.state.id === data.id) {
            m.reset(data)
            return m
          }
          const next = new TableModel(data, {
            schemaOnly: schemaOnly && data.records.length === 0,
            onReload: () => load(true),
            fetchTable: (id) => api.table(id),
          })
          return next
        })
      } catch (e: any) {
        setError(e instanceof ApiError && e.status === 404 ? '表格不存在或已被删除' : e.message)
      }
    },
    [tableId, initialSearch],
  )

  useEffect(() => {
    setModel(null)
    load()
  }, [load])

  if (error)
    return (
      <div className="page">
        <PageHeader />
        <main id="main-content">
          <EmptyState title="打不开这个多维表格">{error}</EmptyState>
        </main>
      </div>
    )
  if (!model || model.state.id !== tableId)
    return (
      <div className="page">
        <PageHeader />
        <main id="main-content">
          <Loading />
        </main>
      </div>
    )
  return (
    <TableScreen
      key={model.state.id}
      model={model}
      repoId={repoId}
      initialSearch={initialSearch}
      isSecondaryPane={isSecondaryPane}
      onReload={() => load(true)}
    />
  )
}

function TableScreen({
  model,
  repoId,
  initialSearch,
  isSecondaryPane,
  onReload,
}: {
  model: TableModel
  repoId: string
  initialSearch?: string
  isSecondaryPane?: boolean
  onReload: () => Promise<void>
}) {
  const table = useTable(model)
  const sync = useSyncState(model)
  const { repos, loadSharedNodes, tree, treeRepoId, patchNode, loadTree, loadRepos, pinnedIds, togglePin, loadPins } = useStore()
  const navigate = useNavigate()
  const ws = useWorkspace()
  const [routerParams, setRouterParams] = useSearchParams()
  const initialSp = useMemo(() => new URLSearchParams(initialSearch ? initialSearch.replace(/^\?/, '') : ''), [initialSearch])
  const params = isSecondaryPane ? initialSp : routerParams
  const [title, setTitle] = useState(table.title)
  const titleRef = useRef(table.title)
  const repo = repos.find((r) => r.id === repoId)
  const effectiveRole = table.role ?? repo?.role ?? 'owner'
  const isViewer = effectiveRole === 'viewer'
  const isRepoAccessible = Boolean(table.repo_accessible ?? repo)
  const canRepoEdit = Boolean(repo && repo.role !== 'viewer')
  const parentTreeNode = useMemo(
    () => (table.parent_id && treeRepoId === repoId ? tree.find((n) => n.id === table.parent_id) : undefined),
    [table.parent_id, tree, treeRepoId, repoId],
  )
  const canStructureEdit = canRepoEdit || Boolean(parentTreeNode?.can_edit_subtree)
  const backlinks = useBacklinks(table.id)
  const isPinned = pinnedIds.has(table.id)
  const hasChildren = treeRepoId === repoId && tree.some((n) => n.parent_id === table.id)

  //「左表右文」游标联动分屏状态（仅当表格面板实际宽度 >= 960px 时展开，避免双屏下出现三栏套娃挤压）
  const [splitDocOpen, setSplitDocOpen] = useState(false)
  const [canSplitDoc, setCanSplitDoc] = useState(true)
  const [splitDocRatio, setSplitDocRatio] = useState(0.56)
  const [selectedRecId, setSelectedRecId] = useState<string>('')
  const [selectedRecList, setSelectedRecList] = useState<string[]>([])
  const [openCardSignal, setOpenCardSignal] = useState<{ id: string; nonce: number } | null>(null)
  const [isShared, setIsShared] = useState(false)
  const splitBodyRef = useRef<HTMLElement>(null)
  const iconFileRef = useRef<HTMLInputElement>(null)

  const effectiveSplitDoc = splitDocOpen && canSplitDoc

  useLayoutEffect(() => {
    const el = splitBodyRef.current
    if (!el) return
    const update = () => setCanSplitDoc(el.clientWidth >= 960)
    const ro = new ResizeObserver(update)
    ro.observe(el)
    update()
    return () => ro.disconnect()
  }, [])

  const refreshShareBadge = useCallback(() => {
    if (!canRepoEdit) return () => {}
    let alive = true
    api
      .shares({ target_type: 'node', target_id: table.id })
      .then((list) => {
        if (!alive) return
        setIsShared(list.some((s) => s.enabled && (!s.expires_at || s.expires_at > Date.now())))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [table.id, canRepoEdit])

  useEffect(() => refreshShareBadge(), [refreshShareBadge])

  useEffect(() => {
    setTitle(table.title)
    titleRef.current = table.title
  }, [table.title])

  const viewParam = params.get('view') ?? undefined
  const [viewId, setViewId] = useState<string | undefined>(() => {
    if (viewParam && table.views.some((v) => v.id === viewParam)) return viewParam
    try {
      const saved = localStorage.getItem(lastViewKey(table.id))
      if (saved && table.views.some((v) => v.id === saved)) return saved
    } catch {
      /* ignore */
    }
    return table.views[0]?.id
  })
  const changeView = (id: string) => {
    setViewId(id)
    try {
      localStorage.setItem(lastViewKey(table.id), id)
    } catch {
      /* ignore */
    }
    if (!isSecondaryPane && params.has('view')) {
      const next = new URLSearchParams(params)
      next.delete('view')
      setRouterParams(next, { replace: true })
    }
  }

  const recordParam = params.get('record') ?? undefined
  const clearRecordParam = useCallback(() => {
    if (isSecondaryPane || !params.has('record')) return
    const next = new URLSearchParams(params)
    next.delete('record')
    setRouterParams(next, { replace: true })
  }, [isSecondaryPane, params, setRouterParams])

  useEffect(() => {
    if (!isSecondaryPane) setPageMeta({ title: `${table.title.trim() || '未命名表格'} - Cairn` })
  }, [table.title, isSecondaryPane])

  useEffect(() => {
    const disconnect = model.connectRealtime()
    void model.hydrateOutbox()
    const onUnload = (e: BeforeUnloadEvent) => {
      if (model.pending) {
        void model.flush()
        e.preventDefault()
      }
    }
    const onHide = () => {
      if (document.visibilityState === 'hidden') void model.flush()
    }
    window.addEventListener('beforeunload', onUnload)
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onHide)
    return () => {
      disconnect()
      window.removeEventListener('beforeunload', onUnload)
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onHide)
      void model.flush()
    }
  }, [model])

  const saveTitle = async () => {
    const t = title.trim()
    if (t === titleRef.current) return
    try {
      const n = await api.renameNode(table.id, t, { type: 'table', title: titleRef.current })
      titleRef.current = n.title
      model.setTitle(n.title)
      patchNode(table.id, { title: n.title })
    } catch (e: any) {
      toast(e.message)
    }
  }

  const updateTableIcon = async (nextIcon: string) => {
    try {
      await api.updateNodeConfig(table.id, { icon: nextIcon })
      model.setIcon(nextIcon)
      patchNode(table.id, { icon: nextIcon })
    } catch (e: any) {
      toast(e.message || '保存表格图标失败')
    }
  }

  const openTableIconPopover = (anchor: HTMLElement) => {
    openPopover(
      anchor,
      (close) => (
        <div className="flex flex-col gap-2 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-ink-2">多维表格图标</span>
            <div className="flex items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                icon={<IconUpload width={12} height={12} />}
                onClick={() => iconFileRef.current?.click()}
              >
                上传图片
              </Button>
              {table.icon && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void updateTableIcon('')
                    close()
                  }}
                >
                  移除
                </Button>
              )}
            </div>
          </div>
          <IconPicker
            value={table.icon ?? ''}
            onSelect={(v) => {
              void updateTableIcon(v)
              close()
            }}
          />
        </div>
      ),
      { width: 344, align: 'left' },
    )
  }

  useEffect(() => {
    persistViewTypes(table.id, table.views)
  }, [table.id, table.views])

  const active = table.views.find((v) => v.id === viewId) ?? table.views[0]
  // Only compute sorted `orderedRecords` when Left-Table-Right-Doc split mode is actually open!
  const orderedRecords = useMemo(
    () => (effectiveSplitDoc ? (active ? viewRecords(table, active, model.sticky) : table.records) : EMPTY_RECS),
    [effectiveSplitDoc, table, active, model.sticky],
  )

  useEffect(() => {
    if (!effectiveSplitDoc) return
    if (!selectedRecId || !tableLookup(table).recById.has(selectedRecId)) {
      const first = orderedRecords[0] ?? table.records[0]
      if (first) {
        setSelectedRecId(first.id)
        setSelectedRecList(orderedRecords.map((r) => r.id))
      }
    }
  }, [effectiveSplitDoc, selectedRecId, table, orderedRecords])

  const handleSelectRecord = useCallback((id: string, list: string[]) => {
    setSelectedRecId(id)
    if (list.length) setSelectedRecList(list)
  }, [])

  const startSplitDocResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !splitBodyRef.current) return
    e.preventDefault()
    const sash = e.currentTarget
    sash.setPointerCapture(e.pointerId)
    const rect = splitBodyRef.current.getBoundingClientRect()
    const onMove = (ev: PointerEvent) => {
      if (rect.width <= 0) return
      const r = Math.min(0.72, Math.max(0.32, (ev.clientX - rect.left) / rect.width))
      setSplitDocRatio(r)
    }
    const onEnd = () => {
      sash.removeEventListener('pointermove', onMove)
      sash.removeEventListener('pointerup', onEnd)
      sash.removeEventListener('pointercancel', onEnd)
    }
    sash.addEventListener('pointermove', onMove)
    sash.addEventListener('pointerup', onEnd)
    sash.addEventListener('pointercancel', onEnd)
  }

  const share = () =>
    openShareDialog(
      {
        target_type: 'node',
        target_id: table.id,
        node_type: 'table',
        title: table.title || '未命名表格',
        views: table.views.map((v) => ({ id: v.id, name: v.name })),
      },
      () => void refreshShareBadge(),
    )

  const openCollab = () =>
    openNodeMembersDialog(
      {
        id: table.id,
        repo_id: repoId,
        type: 'table',
        title: title.trim() || '未命名表格',
        repo_accessible: isRepoAccessible,
      },
      {
        onChanged: () => {
          onReload().catch(() => {})
          loadTree(repoId).catch(() => {})
          loadSharedNodes().catch(() => {})
        },
        onLeft: () => {
          loadSharedNodes().catch(() => {})
          if (!isRepoAccessible) navigate('/shared')
          else onReload().catch(() => {})
        },
      },
    )

  const more = (el: HTMLElement) =>
    openMenu(el, [
      {
        label: isPinned ? '取消收藏置顶' : '收藏置顶',
        icon: <IconStar fill={isPinned ? 'currentColor' : 'none'} />,
        onClick: async () => {
          const on = await togglePin(table.id)
          toast(on ? '已加入收藏置顶' : '已取消收藏置顶')
        },
      },
      {
        label: '在右侧分屏打开',
        icon: <IconSplit />,
        hidden: Boolean(isSecondaryPane),
        onClick: () => {
          const target = `/r/${repoId}/t/${table.id}`
          if (ws) ws.openSplit(target)
          else emitAppEvent('qj-split-open', target)
        },
      },
      {
        label: table.member_count && table.member_count > 0 ? `协作成员 (${table.member_count})` : '协作成员',
        icon: <IconUsers />,
        divider: true,
        onClick: openCollab,
      },
      { label: '分享表格', icon: <IconShare />, hidden: !canRepoEdit, onClick: share },
      {
        label: '创建副本',
        icon: <IconCopyPlus />,
        hidden: !canStructureEdit,
        onClick: async () => {
          await model.flush()
          const copy = await api.duplicateNode(table.id)
          await loadTree(repoId)
          loadRepos().catch(() => {})
          toast(`已创建副本「${nodeTitle(copy)}」`)
          navigate(nodePath(copy))
        },
      },
      {
        label: '另存为多维表格模板…',
        icon: <IconSparkles />,
        divider: true,
        hidden: isViewer,
        onClick: async () => {
          await model.flush()
          openSaveAsTemplateDialog({
            fromNodeId: table.id,
            kind: 'table',
            defaultTitle: table.title.trim() || '未命名表格模板',
            repoId: canRepoEdit ? repoId : undefined,
          })
        },
      },
      {
        label: table.default_template_id ? '设置新建记录默认正文模板（已启用）…' : '设置新建记录默认正文模板…',
        icon: <IconDoc />,
        hidden: isViewer,
        onClick: () =>
          openDefaultRecordTemplateDialog({
            tableId: table.id,
            currentTemplateId: table.default_template_id,
            repoId: canRepoEdit ? repoId : undefined,
            onSaved: (tplId) => model.setDefaultTemplateId(tplId),
          }),
      },
      {
        label: '导出当前视图 (Excel)',
        icon: <IconDownload />,
        divider: true,
        onClick: () =>
          import('../table/xlsx')
            .then((m) => m.exportXLSX(model.data, active))
            .catch((e) => toast('导出失败：' + e.message)),
      },
      { label: '导出当前视图 (CSV)', icon: <IconDownload />, onClick: () => exportCSV(model.data, active) },
      {
        label: '导入 Excel / CSV',
        icon: <IconUpload />,
        hidden: isViewer,
        onClick: async () => {
          const [file] = await pickFiles(false)
          if (!file) return
          const xlsx = /\.xlsx$/i.test(file.name)
          const run = xlsx ? import('../table/xlsx').then((m) => m.importXLSX(model, file, active.id)) : importCSV(model, file, active.id)
          run.catch((e) => toast('导入失败：' + (xlsx && /zip|central directory/i.test(e.message) ? '不是有效的 .xlsx 文件（旧版 .xls 请先另存为 .xlsx）' : e.message)))
        },
      },
      {
        label: '删除表格',
        icon: <IconTrash />,
        danger: true,
        divider: true,
        hidden: !canStructureEdit,
        onClick: async () => {
          if (hasChildren && !(await confirmDialog('确定删除这个多维表格及其子节点吗？可在回收站中恢复。', { danger: true, okText: '删除' }))) return
          const deletedTitle = table.title.trim() || '未命名表格'
          await model.flush()
          await api.deleteNode(table.id)
          await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
          if (isRepoAccessible) navigate(`/r/${repoId}`)
          else if (parentTreeNode) navigate(nodePath(parentTreeNode))
          else navigate('/shared')
          toast(`已将「${deletedTitle}」移入回收站`, {
            ms: 4800,
            action: canRepoEdit
              ? {
                  label: '撤销',
                  onClick: async () => {
                    await api.restoreTrash('node', table.id)
                    await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
                    toast('已恢复表格')
                    navigate(`/r/${repoId}/t/${table.id}`)
                  },
                }
              : undefined,
          })
        },
      },
    ])

  const status =
    sync === 'saving'
      ? '保存中…'
      : sync === 'offline'
        ? '离线已暂存，联网后自动同步'
        : sync === 'error'
          ? '保存失败'
          : `已保存 · ${formatTime(table.updated_at)}`

  return (
    <div className="page table-page">
      <input
        ref={iconFileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (f) {
            uploadFile(f)
              .then((att) => updateTableIcon(att.url))
              .catch((err: any) => toast(err.message || '图标上传失败'))
          }
        }}
      />
      <PageHeader>
        <Crumbs>
          {isRepoAccessible && repo ? (
            <Crumb to={`/r/${repoId}`} icon={<RepoMark repo={repo} size={18} />}>
              {repo.name}
            </Crumb>
          ) : (
            <Crumb to="/shared" icon={<IconUsers width={15} height={15} />}>
              与我共享
            </Crumb>
          )}
          <AncestorCrumbs repoId={repoId} parentId={table.parent_id} />
          {isViewer ? (
            <>
              <span className="grid size-7 shrink-0 place-items-center rounded-md text-accent">
                <NodeIcon icon={table.icon} type="table" size={16} />
              </span>
              <span className="max-w-[160px] truncate px-1 text-[14px] font-semibold text-ink @xl:max-w-[260px] @3xl:max-w-[380px]">
                {title.trim() || '未命名表格'}
              </span>
              <Badge tone="neutral">只读</Badge>
            </>
          ) : (
            <>
              <button
                type="button"
                title="点击更换多维表格图标"
                aria-label="更换多维表格图标"
                onClick={(e) => openTableIconPopover(e.currentTarget)}
                className="grid size-7 shrink-0 place-items-center rounded-md text-accent transition-colors hover:bg-hover"
              >
                <NodeIcon icon={table.icon} type="table" size={16} />
              </button>
              <input
                className="h-7.5 max-w-[160px] min-w-[4.5rem] truncate rounded-md border border-transparent bg-transparent px-1.5 text-[14px] font-semibold text-ink transition-[background-color,border-color,box-shadow] [field-sizing:content] outline-none placeholder:text-ink-4 hover:border-line-subtle hover:bg-hover focus:border-accent focus:bg-surface focus:shadow-[0_0_0_3px_var(--accent-softer)] focus-visible:outline-none @xl:max-w-[260px] @3xl:max-w-[380px]"
                value={title}
                title="点击重命名表格"
                aria-label="表格名称"
                placeholder="未命名表格"
                onChange={(e) => setTitle(e.target.value)}
                onBlur={saveTitle}
                onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && (e.target as HTMLInputElement).blur()}
              />
              <span
                className="ml-1 inline-flex shrink-0 items-center gap-1.5 text-[11.5px] whitespace-nowrap text-ink-4"
                role="status"
                aria-live="polite"
                title={status}
              >
                <span
                  className={cn(
                    'size-1.5 rounded-full',
                    sync === 'saving'
                      ? 'animate-pulse bg-accent'
                      : sync === 'offline'
                        ? 'animate-pulse bg-warning'
                        : sync === 'error'
                          ? 'bg-danger'
                          : 'bg-success',
                  )}
                />
                {sync !== 'saved' && (
                  <span className={cn('@max-xl:hidden', sync === 'offline' && 'font-medium text-warning', sync === 'error' && 'font-medium text-danger')}>
                    {status}
                  </span>
                )}
              </span>
            </>
          )}
        </Crumbs>
        {canSplitDoc && (
          <IconButton
            label={effectiveSplitDoc ? '关闭左表右文分屏' : '左表右文联动分屏'}
            active={effectiveSplitDoc}
            className="@max-5xl:hidden"
            onClick={() => setSplitDocOpen((v) => !v)}
          >
            <IconDoc width={15} height={15} />
          </IconButton>
        )}
        <IconButton
          label={isPinned ? '取消收藏置顶' : '收藏置顶'}
          className={cn('@max-sm:hidden', isPinned && 'text-warning hover:text-warning')}
          onClick={async () => {
            const on = await togglePin(table.id)
            toast(on ? '已加入收藏置顶' : '已取消收藏置顶')
          }}
        >
          <IconStar width={15} height={15} fill={isPinned ? 'currentColor' : 'none'} />
        </IconButton>
        {!isSecondaryPane && (!ws?.splitPath) && (
          <IconButton
            label="在右侧分屏打开 (Ctrl+Shift+\\)"
            className="@max-3xl:hidden"
            onClick={() => ws?.openSplit(`/r/${repoId}/t/${table.id}`)}
          >
            <IconSplit width={15} height={15} />
          </IconButton>
        )}
        {backlinks.length > 0 && (
          <IconButton
            label={`反向链接 (${backlinks.length})`}
            badge={backlinks.length}
            onClick={(e) =>
              openPopover(
                e.currentTarget,
                (close) => (
                  <div className="p-3">
                    <div className="mb-2.5 flex items-center gap-2 text-[13px] font-semibold text-ink-2">
                      <IconLink width={14} height={14} className="text-ink-3" />
                      <span>反向链接</span>
                      <span className="tabular rounded-full bg-active px-1.5 py-px text-[11px] font-medium text-ink-3">{backlinks.length}</span>
                    </div>
                    <BacklinkList list={backlinks} repoId={repoId} onOpen={close} />
                  </div>
                ),
                { width: 380, align: 'right' },
              )
            }
          >
            <IconLink width={15} height={15} />
          </IconButton>
        )}
        <IconButton
          label={table.member_count && table.member_count > 0 ? `页面协作成员 (${table.member_count})` : '页面协作成员'}
          badge={table.member_count && table.member_count > 0 ? table.member_count : undefined}
          className={cn('@max-lg:hidden', Boolean(table.member_count && table.member_count > 0) && 'text-accent')}
          onClick={openCollab}
        >
          <IconUsers width={15.5} height={15.5} />
        </IconButton>
        <IconButton
          label="导入与导出"
          className="@max-md:hidden"
          onClick={(e) =>
            openMenu(
              e.currentTarget,
              [
                {
                  label: '导出 Excel (.xlsx)',
                  icon: <IconDownload />,
                  onClick: () =>
                    import('../table/xlsx')
                      .then((m) => m.exportXLSX(model.data, active))
                      .catch((err) => toast('导出失败：' + err.message)),
                },
                { label: '导出 CSV (.csv)', icon: <IconDownload />, onClick: () => exportCSV(model.data, active) },
                {
                  label: '导入 Excel / CSV',
                  icon: <IconUpload />,
                  divider: true,
                  hidden: isViewer,
                  onClick: async () => {
                    const [file] = await pickFiles(false)
                    if (!file) return
                    const xlsx = /\.xlsx$/i.test(file.name)
                    const run = xlsx ? import('../table/xlsx').then((m) => m.importXLSX(model, file, active.id)) : importCSV(model, file, active.id)
                    run.catch((err) => toast('导入失败：' + (xlsx && /zip|central directory/i.test(err.message) ? '不是有效的 .xlsx 文件' : err.message)))
                  },
                },
              ],
              { align: 'right', width: 184 },
            )
          }
        >
          <IconDownload width={15} height={15} />
        </IconButton>
        {canRepoEdit && (
          <IconButton
            label={isShared ? '公开分享中（点击管理链接）' : '分享表格'}
            active={isShared}
            badge={isShared ? '' : undefined}
            className="@max-sm:hidden"
            onClick={share}
          >
            <IconShare width={15} height={15} />
          </IconButton>
        )}
        <IconButton label="更多操作" onClick={(e) => more(e.currentTarget)}>
          <IconMore width={16} height={16} />
        </IconButton>
      </PageHeader>
      <main
        ref={splitBodyRef}
        id={isSecondaryPane ? undefined : 'main-content'}
        data-table-id={table.id}
        className="flex min-h-0 flex-1"
      >
        <div
          style={effectiveSplitDoc ? ({ '--tbl-left-w': `${(splitDocRatio * 100).toFixed(2)}%` } as React.CSSProperties) : undefined}
          className={cn(
            'flex min-h-0 min-w-0 flex-col',
            effectiveSplitDoc ? 'w-full lg:w-(--tbl-left-w) lg:shrink-0' : 'flex-1',
          )}
        >
          <TableView
            model={model}
            readOnly={isViewer}
            viewId={active?.id}
            openRecordId={recordParam}
            onRecordClosed={clearRecordParam}
            onViewChange={changeView}
            splitRecordMode={effectiveSplitDoc}
            selectedRecordId={selectedRecId}
            onSelectRecord={handleSelectRecord}
            openCardSignal={openCardSignal}
          />
        </div>

        {effectiveSplitDoc && (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="拖拽调整左表右文宽度（双击恢复默认）"
              title="拖拽调整左表右文宽度 · 双击恢复默认"
              onPointerDown={startSplitDocResize}
              onDoubleClick={() => setSplitDocRatio(0.56)}
              className="hidden w-[7px] shrink-0 cursor-col-resize select-none items-center justify-center bg-transparent before:h-full before:w-px before:bg-line-subtle hover:before:w-[2px] hover:before:bg-accent lg:flex"
            />
            <LinkedRecordDocPane
              model={model}
              repoId={repoId}
              readOnly={isViewer}
              recordId={selectedRecId}
              recordList={selectedRecList.length ? selectedRecList : orderedRecords.map((r) => r.id)}
              onNavigate={setSelectedRecId}
              onOpenFullCard={(id) => setOpenCardSignal({ id, nonce: Date.now() })}
              onClose={() => setSplitDocOpen(false)}
            />
          </>
        )}
      </main>
    </div>
  )
}

function LinkedRecordDocPane({
  model,
  repoId,
  readOnly = false,
  recordId,
  recordList,
  onNavigate,
  onOpenFullCard,
  onClose,
}: {
  model: TableModel
  repoId: string
  readOnly?: boolean
  recordId: string
  recordList: string[]
  onNavigate: (id: string) => void
  onOpenFullCard: (id: string) => void
  onClose: () => void
}) {
  const table = useTable(model)
  const rec = tableLookup(table).recById.get(recordId) ?? table.records[0]
  const primary = primaryField(table)
  const listIndexMap = useMemo(() => {
    const m = new Map<string, number>()
    for (let i = 0; i < recordList.length; i++) m.set(recordList[i], i)
    return m
  }, [recordList])
  const idx = rec ? (listIndexMap.get(rec.id) ?? -1) : -1
  const prevId = idx > 0 ? recordList[idx - 1] : undefined
  const nextId = idx >= 0 && idx < recordList.length - 1 ? recordList[idx + 1] : undefined
  const recTitle = rec && primary ? displayText(primary, cellValue(rec, primary)) : ''
  const rawPrimaryText = rec && primary && typeof rec.data[primary.id] === 'string' ? rec.data[primary.id] : ''

  const [draftTitle, setDraftTitle] = useState(rawPrimaryText)
  const draftTimerRef = useRef(0)
  const pendingTitleRef = useRef<{ recId: string; fieldId: string; value: string } | null>(null)

  const flushPendingTitle = useCallback(() => {
    clearTimeout(draftTimerRef.current)
    const p = pendingTitleRef.current
    if (!p) return
    pendingTitleRef.current = null
    const curRec = tableLookup(model.state).recById.get(p.recId)
    const curVal = curRec && typeof curRec.data[p.fieldId] === 'string' ? curRec.data[p.fieldId] : ''
    if (curRec && p.value !== curVal) {
      model.setCells([{ rec: p.recId, field: p.fieldId, value: p.value }])
    }
  }, [model])

  useEffect(() => {
    flushPendingTitle()
    setDraftTitle(rawPrimaryText)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rec?.id, primary?.id])

  useEffect(() => {
    if (!pendingTitleRef.current) setDraftTitle(rawPrimaryText)
  }, [rawPrimaryText])

  useEffect(() => () => flushPendingTitle(), [flushPendingTitle])

  return (
    <aside
      aria-label="左表右文记录文档面板"
      className="hidden h-full min-w-0 flex-1 flex-col border-t border-line-subtle bg-editor lg:flex"
    >
      {/* Synced Record Header Bar */}
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-line-subtle bg-surface/80 px-3.5 text-[12.5px] backdrop-blur-md">
        <IconDoc width={14} height={14} className="shrink-0 text-accent" />
        <span className="truncate font-semibold text-ink">{recTitle || '未命名记录'}</span>
        {recordList.length > 0 && idx >= 0 && (
          <span className="tabular ml-1 rounded-full bg-inset px-2 py-0.5 text-[11px] text-ink-3">
            {idx + 1} / {recordList.length}
          </span>
        )}
        <span className="flex-1" />
        {rec && (
          <>
            <IconButton
              label="上一条记录"
              size="sm"
              disabled={!prevId}
              onClick={() => prevId && onNavigate(prevId)}
            >
              <IconUp width={14} height={14} />
            </IconButton>
            <IconButton
              label="下一条记录"
              size="sm"
              disabled={!nextId}
              onClick={() => nextId && onNavigate(nextId)}
            >
              <IconDown width={14} height={14} />
            </IconButton>
            <IconButton
              label="打开完整属性卡片"
              size="sm"
              onClick={() => onOpenFullCard(rec.id)}
            >
              <IconCards width={14} height={14} />
            </IconButton>
          </>
        )}
        <IconButton label="关闭分屏正文" size="sm" onClick={onClose}>
          <IconClose width={14} height={14} />
        </IconButton>
      </div>

      {/* Synced Record Markdown Document */}
      <div className="min-h-0 flex-1 overflow-y-auto py-6 pr-6 pl-8">
        {!rec ? (
          <div className="py-16 text-center text-[13px] text-ink-3">暂无记录</div>
        ) : (
          <div className="mx-auto max-w-[720px]">
            {!readOnly && primary && primary.type === 'text' ? (
              <input
                type="text"
                aria-label="记录标题"
                value={draftTitle}
                placeholder="输入记录标题…"
                onChange={(e) => {
                  const v = e.target.value
                  setDraftTitle(v)
                  pendingTitleRef.current = { recId: rec.id, fieldId: primary.id, value: v }
                  clearTimeout(draftTimerRef.current)
                  draftTimerRef.current = window.setTimeout(flushPendingTitle, 180)
                }}
                onBlur={flushPendingTitle}
                onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
                className="mb-4 w-full border-0 bg-transparent p-0 text-[26px] font-bold tracking-tight text-ink outline-none placeholder:text-ink-4 focus-visible:outline-none"
              />
            ) : (
              <h2 className="mt-0 mb-4 text-[26px] font-bold tracking-tight text-ink">{recTitle || '未命名记录'}</h2>
            )}

            <Suspense fallback={<div className="py-6 text-[12.5px] text-ink-3">加载记录文档中…</div>}>
              <RecordDocSection
                key={rec.id}
                tableId={table.id}
                repoId={repoId}
                recordId={rec.id}
                recordTitle={recTitle || '未命名记录'}
                docId={rec.doc_id}
                readOnly={readOnly}
                onDocInitialized={(newDocId) => model.patchRecordDocId(rec.id, newDocId)}
              />
            </Suspense>
          </div>
        )}
      </div>
    </aside>
  )
}
