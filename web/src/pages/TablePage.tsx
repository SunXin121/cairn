import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { api, ApiError, formatTime, nodePath } from '../api'
import { BacklinkList, useBacklinks } from '../components/Backlinks'
import { confirmDialog, openMenu, openPopover, toast } from '../components/dialog'
import { IconCopyPlus, IconDoc, IconDownload, IconLink, IconMore, IconShare, IconSparkles, IconStar, IconTrash, IconUpload, RepoMark } from '../components/icons'
import { openDefaultRecordTemplateDialog, openSaveAsTemplateDialog } from '../components/TemplateDialog'
import { Crumb } from '../components/page'
import PageHeader, { AncestorCrumbs, Crumbs } from '../components/PageHeader'
import { openShareDialog } from '../components/ShareDialog'
import { Button, cn, EmptyState, IconButton, Loading } from '../components/ui'
import { setPageMeta } from '../seo'
import { nodeTitle, useStore } from '../store'
import { exportCSV, importCSV } from '../table/csv'
import { pickFiles } from '../table/editors'
import { TableModel, useSyncState, useTable } from '../table/model'
import TableView from '../table/TableView'
import '../table/table.css'

const lastViewKey = (id: string) => `qj.view.${id}`

export default function TablePage() {
  const { repoId, tableId } = useParams() as { repoId: string; tableId: string }
  const [model, setModel] = useState<TableModel | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const data = await api.table(tableId)
      setModel((m) => {
        if (m && m.state.id === data.id) {
          m.reset(data)
          return m
        }
        const next = new TableModel(data, { onReload: () => load(), fetchTable: (id) => api.table(id) })
        return next
      })
    } catch (e: any) {
      setError(e instanceof ApiError && e.status === 404 ? '表格不存在或已被删除' : e.message)
    }
  }, [tableId])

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
  return <TableScreen key={model.state.id} model={model} repoId={repoId} />
}

function TableScreen({ model, repoId }: { model: TableModel; repoId: string }) {
  const table = useTable(model)
  const sync = useSyncState(model)
  const { repos, tree, treeRepoId, patchNode, loadTree, loadRepos, pinnedIds, togglePin, loadPins } = useStore()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const [title, setTitle] = useState(table.title)
  const titleRef = useRef(table.title)
  const repo = repos.find((r) => r.id === repoId)
  const backlinks = useBacklinks(table.id)
  const isPinned = pinnedIds.has(table.id)
  const hasChildren = treeRepoId === repoId && tree.some((n) => n.parent_id === table.id)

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
    if (params.has('view')) {
      const next = new URLSearchParams(params)
      next.delete('view')
      setParams(next, { replace: true })
    }
  }

  const recordParam = params.get('record') ?? undefined
  const clearRecordParam = useCallback(() => {
    if (!params.has('record')) return
    const next = new URLSearchParams(params)
    next.delete('record')
    setParams(next, { replace: true })
  }, [params, setParams])

  useEffect(() => {
    setPageMeta({ title: `${table.title.trim() || '未命名表格'} - Cairn` })
  }, [table.title])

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

  const active = table.views.find((v) => v.id === viewId) ?? table.views[0]
  const share = () =>
    openShareDialog({
      target_type: 'node',
      target_id: table.id,
      node_type: 'table',
      title: table.title || '未命名表格',
      views: table.views.map((v) => ({ id: v.id, name: v.name })),
    })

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
      { label: '分享表格', icon: <IconShare />, onClick: share },
      {
        label: '创建副本',
        icon: <IconCopyPlus />,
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
        onClick: async () => {
          await model.flush()
          openSaveAsTemplateDialog({
            fromNodeId: table.id,
            kind: 'table',
            defaultTitle: table.title.trim() || '未命名表格模板',
            repoId,
          })
        },
      },
      {
        label: table.default_template_id ? '设置新建记录默认正文模板（已启用）…' : '设置新建记录默认正文模板…',
        icon: <IconDoc />,
        onClick: () =>
          openDefaultRecordTemplateDialog({
            tableId: table.id,
            currentTemplateId: table.default_template_id,
            repoId,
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
        onClick: async () => {
          if (hasChildren && !(await confirmDialog('确定删除这个多维表格及其子节点吗？可在回收站中恢复。', { danger: true, okText: '删除' }))) return
          const deletedTitle = table.title.trim() || '未命名表格'
          await model.flush()
          await api.deleteNode(table.id)
          await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
          navigate(`/r/${repoId}`)
          toast(`已将「${deletedTitle}」移入回收站`, {
            ms: 4800,
            action: {
              label: '撤销',
              onClick: async () => {
                await api.restoreTrash('node', table.id)
                await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
                toast('已恢复表格')
                navigate(`/r/${repoId}/t/${table.id}`)
              },
            },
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
      <PageHeader>
        <Crumbs>
          <Crumb to={`/r/${repoId}`} icon={repo && <RepoMark repo={repo} size={18} />}>
            {repo?.name}
          </Crumb>
          <AncestorCrumbs repoId={repoId} parentId={table.parent_id} />
          <input
            className="h-7.5 min-w-0 rounded-md border border-transparent bg-transparent px-2 text-[14px] font-semibold text-ink transition-[background-color,border-color,box-shadow] outline-none placeholder:text-ink-4 hover:border-line-subtle hover:bg-hover focus:border-accent focus:bg-surface focus:shadow-[0_0_0_3px_var(--accent-softer)] focus-visible:outline-none"
            value={title}
            title="点击重命名表格"
            aria-label="表格名称"
            placeholder="未命名表格"
            size={Math.max(8, Math.min(42, [...(title || '未命名表格')].length * 2 + 1))}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={saveTitle}
            onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && (e.target as HTMLInputElement).blur()}
          />
          <span className="ml-1 inline-flex shrink-0 items-center gap-1.5 text-[11.5px] whitespace-nowrap text-ink-4" role="status" aria-live="polite">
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
            <span className={cn('max-sm:hidden', sync === 'offline' && 'font-medium text-warning')}>{status}</span>
          </span>
        </Crumbs>
        <IconButton
          label={isPinned ? '取消收藏置顶' : '收藏置顶'}
          className={cn('max-sm:hidden', isPinned && 'text-warning hover:text-warning')}
          onClick={async () => {
            const on = await togglePin(table.id)
            toast(on ? '已加入收藏置顶' : '已取消收藏置顶')
          }}
        >
          <IconStar width={15} height={15} fill={isPinned ? 'currentColor' : 'none'} />
        </IconButton>
        {backlinks.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            title="链接到这个表格的文档"
            icon={<IconLink width={14} height={14} />}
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
            {backlinks.length}
          </Button>
        )}
        <IconButton label="分享表格" className="max-md:hidden" onClick={share}>
          <IconShare width={16} height={16} />
        </IconButton>
        <IconButton label="更多操作" onClick={(e) => more(e.currentTarget)}>
          <IconMore width={16} height={16} />
        </IconButton>
      </PageHeader>
      <main id="main-content" data-table-id={table.id} className="flex min-h-0 flex-1 flex-col">
        <TableView
          model={model}
          readOnly={false}
          viewId={active?.id}
          openRecordId={recordParam}
          onRecordClosed={clearRecordParam}
          onViewChange={changeView}
        />
      </main>
    </div>
  )
}
