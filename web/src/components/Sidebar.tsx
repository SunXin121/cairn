import { memo, useEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { Link, NavLink, useMatch, useNavigate } from 'react-router'
import { api, nodePath, type NodeType, type TreeNode } from '../api'
import { emitAppEvent } from '../events'
import { DEFAULT_SIDEBAR_W, nodeTitle, useStore, useStoreActions, useStoreUI } from '../store'
import { isDark, onThemeModeChange, setThemeMode } from '../theme'
import { useWorkspace } from '../workspace/WorkspaceContext'
import { parseSplitRoute } from '../workspace/workspaceState'
import { confirmDialog, Modal, ModalActions, ModalBody, mount, openMenu, toast, type MenuItem } from './dialog'
import { canPickFolder, droppedEntries, isFileDrag, pickImport, runImport } from './ImportDialog'
import { editRepoDialog, repoMenu } from './RepoDialog'
import { openNodeMembersDialog } from './NodeMembersDialog'
import { repoCollabBadge } from './RepoMembersDialog'
import { openShareDialog } from './ShareDialog'
import { openShortcutsDialog } from './ShortcutsDialog'
import { openTemplateDialog } from './TemplateDialog'
import { Caption, cn, IconButton } from './ui'
import { useWindowed } from './useWindowed'
import {
  IconChevron,
  IconChevronsUpDown,
  IconClose,
  IconCollapseAll,
  IconCopyPlus,
  IconDoc,
  IconDocPlus,
  IconDown,
  IconEdit,
  IconFolder,
  IconFolderInput,
  IconHome,
  IconIndent,
  IconKeyboard,
  IconLocate,
  IconLogout,
  IconMoon,
  IconMore,
  IconOutdent,
  IconPlus,
  IconSearch,
  IconSettings,
  IconShare,
  IconSidebarClose,
  IconSparkles,
  IconSplit,
  IconStar,
  IconSun,
  IconTable,
  IconTrash,
  IconUp,
  IconUpload,
  IconUsers,
  Logo,
  NodeIcon,
  RepoMark,
  UserAvatar,
} from './icons'

const EXPAND_KEY = 'qj.expanded'
function loadExpanded(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(EXPAND_KEY) || '[]'))
  } catch {
    return new Set()
  }
}

export default function Sidebar() {
  const { currentUser, repos, sharedNodes, pins } = useStore()
  const { togglePin, loadRepos, setSidebarOpen, setSidebarCollapsed, setSidebarWidth, setSearchOpen } = useStoreActions()
  const { sidebarOpen, sidebarCollapsed, sidebarResizing } = useStoreUI()
  const repoMatch = useMatch('/r/:repoId/*')
  const repoId = repoMatch?.params.repoId
  const navigate = useNavigate()
  const [dark, setDark] = useState(isDark)
  const [pinsOpen, setPinsOpen] = useState(true)

  useEffect(() => {
    loadRepos().catch(() => {})
  }, [loadRepos])

  useEffect(() => onThemeModeChange(() => setDark(isDark())), [])

  const logout = async () => {
    await api.logout()
    location.href = '/login'
  }

  const newRepo = async () => {
    const value = await editRepoDialog()
    if (!value) return
    const r = await api.createRepo(value.name, value.description, value.icon)
    await loadRepos()
    navigate(`/r/${r.id}`)
  }

  const toggleTheme = () => {
    const next = isDark() ? 'light' : 'dark'
    setThemeMode(next)
    setDark(next === 'dark')
  }

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    let latest = e.clientX
    setSidebarWidth(latest, false)
    const onMove = (ev: PointerEvent) => {
      latest = ev.clientX
      setSidebarWidth(latest, false)
    }
    const onEnd = () => {
      target.removeEventListener('pointermove', onMove)
      target.removeEventListener('pointerup', onEnd)
      target.removeEventListener('pointercancel', onEnd)
      setSidebarWidth(latest, true)
    }
    target.addEventListener('pointermove', onMove)
    target.addEventListener('pointerup', onEnd)
    target.addEventListener('pointercancel', onEnd)
  }

  return (
    <aside
      aria-label="主导航侧边栏"
      className={cn(
        'fixed inset-y-0 left-0 z-40 flex w-(--side-w) flex-col border-r border-line-subtle pt-(--safe-t)',
        'bg-[var(--glass-bg-strong,color-mix(in_oklab,var(--bg-sunken)_88%,transparent))] backdrop-blur-xl backdrop-saturate-160',
        !sidebarResizing && 'transition-transform duration-(--dur-base) ease-out',
        'max-md:w-[min(304px,85vw)] max-md:-translate-x-full max-md:bg-[color-mix(in_oklab,var(--bg-sunken)_95%,var(--bg-surface))]',
        sidebarOpen && 'max-md:translate-x-0 max-md:shadow-modal',
        sidebarCollapsed && 'md:-translate-x-full',
      )}
      onClick={(e) => (e.target as Element).closest('a') && setSidebarOpen(false)}
    >
      <div className="flex h-12 shrink-0 items-center justify-between px-3">
        <Link
          to="/"
          aria-label="返回 Cairn 首页"
          className="-ml-1 flex items-center gap-2.5 rounded-lg px-1.5 py-1 transition-colors duration-(--dur-fast) hover:bg-hover"
        >
          <Logo size={24} className="rounded-[6px] shadow-sm" />
          <span className="text-[16px] font-bold tracking-[-0.025em] text-ink">Cairn</span>
        </Link>
        <div className="flex items-center gap-0.5">
          <IconButton
            data-agent-action="open-search"
            label="搜索与命令面板 (Ctrl+K)"
            size="sm"
            tooltipSide="bottom"
            onClick={() => setSearchOpen(true)}
          >
            <IconSearch width={15} height={15} />
          </IconButton>
          {repoId && (
            <IconButton label="返回首页" size="sm" tooltipSide="bottom" onClick={() => navigate('/')}>
              <IconHome width={15} height={15} />
            </IconButton>
          )}
          <IconButton
            label="收起侧边栏 (Ctrl+\\)"
            size="sm"
            tooltipSide="bottom"
            className="max-md:hidden"
            onClick={() => setSidebarCollapsed(true)}
          >
            <IconSidebarClose width={15} height={15} />
          </IconButton>
        </div>
      </div>

      {repoId ? (
        <RepoTree repoId={repoId} onNewRepo={newRepo} />
      ) : (
        <>
          <nav aria-label="全局页面" className="mt-1 flex flex-col gap-0.5 px-2">
            <SideLink to="/" end icon={<IconHome />}>
              首页
            </SideLink>
            <SideLink to="/shared" icon={<IconUsers />} count={sharedNodes.length || undefined}>
              与我共享
            </SideLink>
            <SideLink to="/shares" icon={<IconShare />}>
              分享管理
            </SideLink>
            <SideLink to="/trash" icon={<IconTrash />}>
              回收站
            </SideLink>
          </nav>

          {pins.length > 0 && (
            <div className="mt-3.5 px-2">
              <button
                type="button"
                aria-expanded={pinsOpen}
                className="flex h-6 w-full items-center gap-1 rounded-md px-2 text-[11.5px] font-medium tracking-wide text-ink-4 transition-colors hover:text-ink-2"
                onClick={() => setPinsOpen((v) => !v)}
              >
                <IconChevron
                  width={12}
                  height={12}
                  className={cn('transition-transform duration-(--dur-base) ease-spring', pinsOpen && 'rotate-90')}
                />
                <span>收藏置顶</span>
                <span className="tabular ml-auto text-[11px]">{pins.length}</span>
              </button>
              {pinsOpen && (
                <div className="mt-0.5 flex max-h-40 flex-col gap-0.5 overflow-y-auto">
                  {pins.map((p) => (
                    <div
                      key={p.id}
                      className="group/pin flex items-center gap-0.5 rounded-lg pr-0.5 transition-colors duration-(--dur-fast) hover:bg-hover"
                    >
                      <SideLink
                        to={nodePath(p)}
                        title={`${p.repo_name}${p.path ? ' / ' + p.path : ''} / ${nodeTitle(p)}`}
                        icon={p.type === 'table' ? <IconTable /> : <IconDoc />}
                        className="min-w-0 flex-1 hover:bg-transparent"
                      >
                        {nodeTitle(p)}
                      </SideLink>
                      <IconButton
                        label="取消收藏置顶"
                        size="sm"
                        className="hidden shrink-0 text-warning opacity-85 hover:bg-active hover:opacity-100 group-hover/pin:inline-flex focus-visible:inline-flex touch:inline-flex"
                        onClick={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          togglePin(p.id).then(() => toast('已取消收藏置顶'))
                        }}
                      >
                        <IconStar width={12.5} height={12.5} fill="currentColor" />
                      </IconButton>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <Caption
            className="mt-3.5 px-4"
            action={
              <IconButton label="新建知识库" size="sm" onClick={newRepo} className="-mr-1">
                <IconPlus width={14} height={14} />
              </IconButton>
            }
          >
            知识库
          </Caption>
          <nav aria-label="知识库列表" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2">
            {repos.map((r) => {
              const collab = repoCollabBadge(r)
              return (
                <SideLink
                  key={r.id}
                  to={`/r/${r.id}`}
                  title={r.name}
                  icon={<RepoMark repo={r} size={18} />}
                  badge={collab?.label}
                  count={r.doc_count || undefined}
                >
                  {r.name}
                </SideLink>
              )
            })}
            {repos.length === 0 && (
              <div className="flex justify-center py-4">
                <IconButton label="新建知识库" variant="secondary" size="md" onClick={newRepo}>
                  <IconPlus width={15} height={15} />
                </IconButton>
              </div>
            )}
          </nav>
        </>
      )}

      <div className="flex shrink-0 items-center gap-0.5 border-t border-line-subtle px-2 pt-2 pb-[calc(8px+var(--safe-b))]">
        <NavLink
          to="/settings"
          aria-label="账号与系统设置"
          className={({ isActive }) =>
            cn(
              'flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-[13px] transition-colors duration-(--dur-fast) md:h-8',
              isActive
                ? 'bg-active font-medium text-ink shadow-[inset_0_0_0_1px_var(--border-subtle)]'
                : 'text-ink-2 hover:bg-hover hover:text-ink',
            )
          }
        >
          {currentUser ? (
            <UserAvatar user={currentUser} size={20} />
          ) : (
            <IconSettings width={15} height={15} className="shrink-0 opacity-85" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {currentUser ? currentUser.display_name || currentUser.username : '设置'}
          </span>
        </NavLink>
        <IconButton label={dark ? '切换到浅色模式' : '切换到深色模式'} size="sm" tooltipSide="top" onClick={toggleTheme}>
          {dark ? <IconSun width={15} height={15} /> : <IconMoon width={15} height={15} />}
        </IconButton>
        <IconButton label="键盘快捷键 (?)" size="sm" tooltipSide="top" className="max-md:hidden" onClick={openShortcutsDialog}>
          <IconKeyboard width={15} height={15} />
        </IconButton>
        <IconButton label="退出登录" size="sm" tooltipSide="top" onClick={logout}>
          <IconLogout width={15} height={15} />
        </IconButton>
      </div>

      {/* Desktop drag-to-resize handle (double-click resets width) */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整侧边栏宽度（双击恢复默认）"
        title="拖拽调整宽度 · 双击恢复默认"
        className={cn(
          'absolute inset-y-0 -right-[3px] z-40 w-[6px] cursor-col-resize select-none max-md:hidden',
          'after:absolute after:inset-y-0 after:left-[2px] after:w-[2px] after:transition-colors hover:after:bg-accent/55',
          sidebarResizing && 'after:bg-accent',
        )}
        onPointerDown={startResize}
        onDoubleClick={() => setSidebarWidth(DEFAULT_SIDEBAR_W, true)}
      />
    </aside>
  )
}

/** A navigation row in the sidebar. */
function SideLink({
  to,
  end,
  icon,
  badge,
  count,
  title,
  className,
  children,
}: {
  to: string
  end?: boolean
  icon: React.ReactNode
  badge?: string
  count?: number
  title?: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <NavLink
      to={to}
      end={end}
      title={title}
      className={({ isActive }) =>
        cn(
          'group relative flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-[13px] transition-[background-color,color,box-shadow] duration-(--dur-fast) md:h-8 touch:h-10',
          '[&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:transition-transform [&>svg]:duration-(--dur-fast) group-hover:[&>svg]:scale-[1.05]',
          isActive
            ? 'bg-active font-medium text-ink shadow-[inset_2px_0_0_var(--accent)] [&>svg]:text-ink'
            : 'text-ink-2 hover:bg-hover hover:text-ink [&>svg]:text-ink-3',
          className,
        )
      }
      onClick={(e) => {
        if (e.altKey && to.startsWith('/r/')) {
          e.preventDefault()
          emitAppEvent('qj-split-open', to)
        }
      }}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {badge && (
        <span className="shrink-0 rounded-md bg-active px-1.5 py-0.5 text-[10.5px] leading-none font-medium text-ink-3">
          {badge}
        </span>
      )}
      {count !== undefined && <span className="tabular shrink-0 pl-1 text-[11.5px] text-ink-4">{count}</span>}
    </NavLink>
  )
}

type DropPos = 'before' | 'after' | 'inside'

function pickMoveRepoDialog(repos: { id: string; name: string; icon?: string; role?: string }[], currentRepoId: string, nodeName: string): Promise<string | null> {
  const targets = repos.filter((r) => r.id !== currentRepoId && r.role !== 'viewer')
  if (!targets.length) return Promise.resolve(null)
  return new Promise((resolve) => {
    mount((close) => {
      const done = (id: string | null) => {
        close()
        resolve(id)
      }
      return (
        <Modal title={`移动「${nodeName}」`} onClose={() => done(null)}>
          <ModalBody className="flex flex-col gap-1.5">
            {targets.map((r) => (
              <button
                key={r.id}
                type="button"
                className="flex h-10 w-full items-center gap-2.5 rounded-xl border border-line-subtle bg-surface px-3 text-left text-[13px] font-medium text-ink transition-colors hover:border-accent hover:bg-accent-softer"
                onClick={() => done(r.id)}
              >
                <RepoMark repo={r} size={20} />
                <span className="min-w-0 flex-1 truncate">{r.name}</span>
              </button>
            ))}
          </ModalBody>
          <ModalActions>
            <IconButton label="取消" variant="secondary" size="md" onClick={() => done(null)}>
              <IconClose width={15} height={15} />
            </IconButton>
          </ModalActions>
        </Modal>
      )
    })
  })
}

const EMPTY_NODES: TreeNode[] = []
const EMPTY_BY_ID = new Map<string, TreeNode>()
const EMPTY_KIDS = new Map<string | null, TreeNode[]>()

const RepoTree = memo(function RepoTree({ repoId, onNewRepo }: { repoId: string; onNewRepo: () => void }) {
  const { repos, sharedNodes, loadSharedNodes, pins, pinnedIds, togglePin, loadPins, tree, treeRepoId, treeById, treeChildrenMap, loadTree, patchNode, loadRepos, setSidebarOpen } = useStore()
  const ws = useWorkspace()
  const navigate = useNavigate()
  const docMatch = useMatch('/r/:repoId/d/:docId')
  const tableMatch = useMatch('/r/:repoId/t/:tableId')
  const activeId = docMatch?.params.docId ?? tableMatch?.params.tableId
  const secondaryActiveId = useMemo(() => {
    const parsed = parseSplitRoute(ws?.splitPath ?? null)
    if (!parsed || parsed.repoId !== repoId) return undefined
    return parsed.kind === 'doc' ? parsed.docId : parsed.kind === 'table' ? parsed.tableId : undefined
  }, [ws?.splitPath, repoId])
  const [expanded, setExpanded] = useState<Set<string>>(loadExpanded)
  const [filter, setFilter] = useState('')
  const [pinsOpen, setPinsOpen] = useState(true)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameText, setRenameText] = useState('')
  const [drag, setDrag] = useState<{ id: string; over?: string; pos?: DropPos } | null>(null)
  const [fileDrop, setFileDrop] = useState<string | null | false>(false)
  const treeScrollRef = useRef<HTMLDivElement>(null)
  const repo = repos.find((r) => r.id === repoId)
  const isNodeOnlyScope = !repo
  const isViewer = repo ? repo.role === 'viewer' : false
  const repoCollab = repoCollabBadge(repo)
  const writableRepos = useMemo(() => repos.filter((r) => r.role !== 'viewer'), [repos])
  const canMoveToOtherRepo = useMemo(
    () => repos.some((r) => r.id !== repoId && r.role !== 'viewer'),
    [repos, repoId],
  )
  const repoPins = useMemo(() => pins.filter((p) => p.repo_id === repoId), [pins, repoId])

  useEffect(() => {
    setFilter('')
    setRenamingId(null)
    loadTree(repoId).catch((e) => toast(e.message))
  }, [repoId, loadTree])

  const nodes = treeRepoId === repoId ? tree : EMPTY_NODES
  const kids = treeRepoId === repoId ? treeChildrenMap : EMPTY_KIDS
  const byId = treeRepoId === repoId ? treeById : EMPTY_BY_ID
  const hasExpandable = useMemo(() => {
    for (const [k, list] of kids) {
      if (k !== null && list.length > 0) return true
    }
    return false
  }, [kids])
  const hasExpandedInRepo = useMemo(() => {
    for (const id of expanded) {
      if ((kids.get(id)?.length ?? 0) > 0) return true
    }
    return false
  }, [expanded, kids])

  useEffect(() => {
    if (!activeId) return
    let cur = byId.get(activeId)
    const add: string[] = []
    while (cur?.parent_id) {
      add.push(cur.parent_id)
      cur = byId.get(cur.parent_id)
    }
    if (add.some((id) => !expanded.has(id))) setExpandedPersist(new Set([...expanded, ...add]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, byId])

  function setExpandedPersist(s: Set<string>) {
    setExpanded(s)
    try {
      localStorage.setItem(EXPAND_KEY, JSON.stringify([...s].slice(-500)))
    } catch {
      /* ignore */
    }
  }
  const toggle = (id: string) => {
    const s = new Set(expanded)
    if (s.has(id)) s.delete(id)
    else s.add(id)
    setExpandedPersist(s)
  }

  const collapseAll = () => {
    const next = new Set<string>()
    for (const id of expanded) {
      if (!byId.has(id)) next.add(id)
    }
    setExpandedPersist(next)
  }

  const locateActive = () => {
    if (!activeId) return
    let cur = byId.get(activeId)
    const add: string[] = []
    while (cur?.parent_id) {
      add.push(cur.parent_id)
      cur = byId.get(cur.parent_id)
    }
    if (add.length) setExpandedPersist(new Set([...expanded, ...add]))
    if (filter) setFilter('')
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = treeScrollRef.current?.querySelector<HTMLElement>(`[data-node-id="${activeId}"]`)
        if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      })
    })
  }

  const startInlineRename = (n: TreeNode) => {
    setRenamingId(n.id)
    setRenameText(n.title)
  }

  const commitInlineRename = async (n: TreeNode) => {
    if (renamingId !== n.id) return
    const next = renameText.trim()
    setRenamingId(null)
    if (next === n.title) return
    try {
      const updated = await api.renameNode(n.id, next, { type: n.type, title: n.title })
      patchNode(n.id, { title: updated.title, updated_at: updated.updated_at })
      await loadTree(repoId)
    } catch (e: any) {
      toast(e.message)
    }
  }

  const create = async (parent: string | null, type: NodeType) => {
    const title = type === 'table' ? '未命名表格' : ''
    const n = await api.createNode(repoId, parent, type, title)
    if (parent) setExpandedPersist(new Set([...expanded, parent]))
    await loadTree(repoId)
    loadRepos().catch(() => {})
    navigate(nodePath(n))
    setSidebarOpen(false)
  }

  const duplicate = async (n: TreeNode) => {
    try {
      const copy = await api.duplicateNode(n.id)
      await loadTree(repoId)
      loadRepos().catch(() => {})
      toast(`已创建副本「${nodeTitle(copy)}」`)
      navigate(nodePath(copy))
      setSidebarOpen(false)
    } catch (e: any) {
      toast(e.message)
    }
  }

  const moveToRepo = async (n: TreeNode) => {
    const targetRepoId = await pickMoveRepoDialog(repos, repoId, nodeTitle(n))
    if (!targetRepoId) return
    try {
      await api.moveNode(n.id, null, undefined, targetRepoId)
      await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
      const targetName = repos.find((r) => r.id === targetRepoId)?.name ?? '目标知识库'
      const dest = nodePath({ id: n.id, repo_id: targetRepoId, type: n.type })
      toast(`已移动到「${targetName}」`, {
        action: {
          label: '前往查看',
          onClick: () => navigate(dest),
        },
      })
      if (activeId && (activeId === n.id || isDescendant(byId, activeId, n.id))) {
        navigate(dest)
      }
    } catch (e: any) {
      toast(e.message)
    }
  }

  const removeNode = async (n: TreeNode) => {
    const hasKids = (kids.get(n.id) ?? []).length > 0
    const title = nodeTitle(n)
    if (hasKids) {
      const ok = await confirmDialog(`确定删除「${title}」及其所有子节点吗？可在回收站中恢复。`, { danger: true, okText: '删除' })
      if (!ok) return
    }
    const wasActive = Boolean(activeId && (activeId === n.id || isDescendant(byId, activeId, n.id)))
    await api.deleteNode(n.id)
    await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
    if (wasActive) navigate(`/r/${repoId}`)
    toast(`已将「${title}」移入回收站`, {
      ms: 4800,
      action: {
        label: '撤销',
        onClick: async () => {
          try {
            await api.restoreTrash('node', n.id)
            await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
            toast('已恢复')
            if (wasActive) navigate(nodePath(n))
          } catch (e: any) {
            toast(e.message)
          }
        },
      },
    })
  }

  const importInto = async (parent: string | null, picked: Awaited<ReturnType<typeof pickImport>>) => {
    if (!picked) return
    const res = await runImport(repoId, parent, picked)
    if (!res) return
    if (parent) setExpandedPersist(new Set([...expanded, parent]))
    await loadTree(repoId)
    loadRepos().catch(() => {})
    if (res.docs === 1 && res.first) {
      navigate(nodePath(res.first))
      setSidebarOpen(false)
    }
  }
  const importItems = (parent: string | null): MenuItem[] => [
    { label: '导入 Markdown / zip', icon: <IconUpload />, divider: true, onClick: async () => importInto(parent, await pickImport(false)) },
    { label: '导入文件夹', icon: <IconFolder />, hidden: !canPickFolder, onClick: async () => importInto(parent, await pickImport(true)) },
  ]
  const fileTarget = (n: TreeNode) => (n.type === 'table' ? n.parent_id : n.id)

  const move = async (node: TreeNode, parent: string | null, sort: number) => {
    try {
      await api.moveNode(node.id, parent, sort)
      if (parent) setExpandedPersist(new Set([...expanded, parent]))
    } catch (e: any) {
      toast(e.message)
    }
    await loadTree(repoId)
  }

  const placement = (target: TreeNode, pos: DropPos): [string | null, number] => {
    if (pos === 'inside') {
      const list = kids.get(target.id) ?? []
      return [target.id, (list.at(-1)?.sort ?? 0) + 1]
    }
    const siblings = kids.get(target.parent_id) ?? []
    const i = siblings.findIndex((s) => s.id === target.id)
    if (pos === 'before') {
      const prev = siblings[i - 1]
      return [target.parent_id, prev ? (prev.sort + target.sort) / 2 : target.sort - 1]
    }
    const next = siblings[i + 1]
    return [target.parent_id, next ? (target.sort + next.sort) / 2 : target.sort + 1]
  }

  const openSwitcher = (el: HTMLElement) => {
    openMenu(
      el,
      [
        ...(repo
          ? [{ label: '知识库目录主页', icon: <RepoMark repo={repo} size={16} />, onClick: () => navigate(`/r/${repoId}`) }]
          : [{ label: '前往「与我共享」列表', icon: <IconUsers />, onClick: () => navigate('/shared') }]),
        { label: '返回首页', icon: <IconHome />, divider: true, onClick: () => navigate('/') },
        { label: sharedNodes.length > 0 ? `与我共享 (${sharedNodes.length})` : '与我共享', icon: <IconUsers />, onClick: () => navigate('/shared') },
        { label: '分享管理', icon: <IconShare />, onClick: () => navigate('/shares') },
        { label: '回收站', icon: <IconTrash />, onClick: () => navigate('/trash') },
        ...repos.map((r, idx) => {
          const cb = repoCollabBadge(r)
          return {
            label: cb ? `${r.name} · ${cb.label}` : r.name,
            icon: <RepoMark repo={r} size={16} />,
            divider: idx === 0,
            checked: r.id === repoId,
            onClick: () => navigate(`/r/${r.id}`),
          }
        }),
        { label: '新建知识库…', icon: <IconPlus />, divider: true, onClick: onNewRepo },
      ],
      { align: 'left', width: 224 },
    )
  }

  const nodeMenu = (anchor: HTMLElement | { left: number; top: number; right: number; bottom: number }, n: TreeNode) => {
    const siblings = kids.get(n.parent_id) ?? []
    const i = siblings.findIndex((s) => s.id === n.id)
    const parent = n.parent_id ? byId.get(n.parent_id) : undefined
    const pinned = pinnedIds.has(n.id)
    const isHomeDoc = Boolean(repo && n.type === 'doc' && repo.home_doc_id === n.id)
    const nodeIsViewer = (n.role ?? repo?.role) === 'viewer'
    const canCreateSub = repo ? !nodeIsViewer && (n.can_edit_subtree ?? true) : Boolean(n.can_edit_subtree)
    const canStructureEdit = Boolean(repo && repo.role !== 'viewer') || Boolean(parent?.can_edit_subtree)
    const canRepoLevelAction = Boolean(repo && repo.role !== 'viewer')
    const openCollab = () =>
      openNodeMembersDialog(
        { id: n.id, repo_id: repoId, type: n.type, title: n.title, repo_accessible: Boolean(repo) },
        {
          onChanged: () => {
            loadTree(repoId).catch(() => {})
            loadSharedNodes().catch(() => {})
          },
          onLeft: () => {
            loadSharedNodes().catch(() => {})
            if (!repo) navigate('/shared')
            else loadTree(repoId).catch(() => {})
          },
        },
      )

    if (nodeIsViewer) {
      openMenu(
        anchor,
        [
          {
            label: '在右侧分屏打开',
            icon: <IconSplit />,
            onClick: () => {
              emitAppEvent('qj-split-open', nodePath(n))
              setSidebarOpen(false)
            },
          },
          {
            label: pinned ? '取消收藏置顶' : '收藏置顶',
            icon: <IconStar fill={pinned ? 'currentColor' : 'none'} />,
            divider: true,
            onClick: async () => {
              const on = await togglePin(n.id)
              toast(on ? '已加入收藏置顶' : '已取消收藏置顶')
            },
          },
          {
            label: '协作成员',
            icon: <IconUsers />,
            onClick: openCollab,
          },
        ],
        { align: 'left', width: 184 },
      )
      return
    }
    openMenu(
      anchor,
      [
        {
          label: '在右侧分屏打开',
          icon: <IconSplit />,
          onClick: () => {
            emitAppEvent('qj-split-open', nodePath(n))
            setSidebarOpen(false)
          },
        },
        { label: '新建子文档', icon: <IconDocPlus />, divider: true, hidden: !canCreateSub, onClick: () => create(n.id, 'doc') },
        { label: '新建子多维表格', icon: <IconTable />, hidden: !canCreateSub, onClick: () => create(n.id, 'table') },
        {
          label: '从模板新建子页面…',
          icon: <IconSparkles />,
          hidden: !canCreateSub,
          onClick: () => openTemplateDialog({ repoId, parentId: n.id, repos: repo ? writableRepos : [] }),
        },
        ...(canRepoLevelAction ? importItems(n.id) : []),
        {
          label: pinned ? '取消收藏置顶' : '收藏置顶',
          icon: <IconStar fill={pinned ? 'currentColor' : 'none'} />,
          divider: true,
          onClick: async () => {
            const on = await togglePin(n.id)
            toast(on ? '已加入收藏置顶' : '已取消收藏置顶')
          },
        },
        {
          label: isHomeDoc ? '取消设为导读首页' : '设为知识库导读首页',
          icon: <IconHome />,
          hidden: !canRepoLevelAction || n.type !== 'doc',
          onClick: async () => {
            await api.updateRepo(repoId, { home_doc_id: isHomeDoc ? '' : n.id })
            await loadRepos()
            toast(isHomeDoc ? '已取消导读首页' : `已将「${nodeTitle(n)}」设为导读首页`)
          },
        },
        {
          label: '重命名 (F2)',
          icon: <IconEdit />,
          onClick: () => startInlineRename(n),
        },
        {
          label: '创建副本',
          icon: <IconCopyPlus />,
          hidden: !canStructureEdit,
          onClick: () => duplicate(n),
        },
        {
          label: '移动到其他知识库…',
          icon: <IconFolderInput />,
          hidden: !canRepoLevelAction || !canMoveToOtherRepo,
          onClick: () => moveToRepo(n),
        },
        {
          label: n.member_count && n.member_count > 0 ? `协作成员 (${n.member_count})` : '协作成员',
          icon: <IconUsers />,
          onClick: openCollab,
        },
        {
          label: n.type === 'table' ? '分享表格' : '分享文档',
          icon: <IconShare />,
          hidden: !canRepoLevelAction,
          onClick: () => openShareDialog({ target_type: 'node', target_id: n.id, node_type: n.type, title: nodeTitle(n) }),
        },
        { label: '上移', icon: <IconUp />, divider: true, hidden: !canStructureEdit || i <= 0, onClick: () => move(n, ...placement(siblings[i - 1], 'before')) },
        { label: '下移', icon: <IconDown />, hidden: !canStructureEdit || i >= siblings.length - 1, onClick: () => move(n, ...placement(siblings[i + 1], 'after')) },
        { label: '移入上一项', icon: <IconIndent />, hidden: !canStructureEdit || i <= 0 || !(siblings[i - 1]?.can_edit_subtree ?? Boolean(repo)), onClick: () => move(n, ...placement(siblings[i - 1], 'inside')) },
        { label: '移出到上一级', icon: <IconOutdent />, hidden: !canStructureEdit || !parent || (!repo && !parent.parent_id), onClick: () => parent && move(n, ...placement(parent, 'after')) },
        {
          label: '删除',
          icon: <IconTrash />,
          danger: true,
          divider: true,
          hidden: !canStructureEdit,
          onClick: () => removeNode(n),
        },
      ],
      { align: 'left', width: 204 },
    )
  }

  const onDragOver = (e: DragEvent, n: TreeNode) => {
    if (!drag && isFileDrag(e.dataTransfer)) {
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'copy'
      if (fileDrop !== fileTarget(n)) setFileDrop(fileTarget(n))
      return
    }
    if (!drag || drag.id === n.id) return
    if (isDescendant(byId, n.id, drag.id)) return
    e.preventDefault()
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const y = (e.clientY - r.top) / r.height
    const pos: DropPos = y < 0.28 ? 'before' : y > 0.72 ? 'after' : 'inside'
    if (drag.over !== n.id || drag.pos !== pos) setDrag({ ...drag, over: n.id, pos })
  }
  const onFileDrop = (e: DragEvent, target: string | null) => {
    e.preventDefault()
    e.stopPropagation()
    setFileDrop(false)
    droppedEntries(e.dataTransfer)
      .then((picked) => importInto(target, picked))
      .catch((err) => toast(err.message))
  }
  const onDrop = (e: DragEvent, n: TreeNode) => {
    if (!drag && isFileDrag(e.dataTransfer)) return onFileDrop(e, fileTarget(n))
    e.preventDefault()
    if (!drag?.pos || drag.id === n.id) return setDrag(null)
    const node = byId.get(drag.id)
    const pos = drag.pos
    setDrag(null)
    if (node) move(node, ...placement(n, pos))
  }

  const trimmedFilter = filter.trim().toLowerCase()
  const flat = useMemo(() => {
    if (trimmedFilter) {
      const keep = new Set<string>()
      for (const n of nodes) {
        if (nodeTitle(n).toLowerCase().includes(trimmedFilter)) {
          let cur: TreeNode | undefined = n
          while (cur) {
            keep.add(cur.id)
            cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
          }
        }
      }
      const out: { n: TreeNode; depth: number }[] = []
      const walk = (parent: string | null, depth: number) => {
        for (const n of kids.get(parent) ?? []) {
          if (!keep.has(n.id)) continue
          out.push({ n, depth })
          walk(n.id, depth + 1)
        }
      }
      walk(null, 0)
      return out
    }
    const out: { n: TreeNode; depth: number }[] = []
    const walk = (parent: string | null, depth: number) => {
      for (const n of kids.get(parent) ?? []) {
        out.push({ n, depth })
        if (expanded.has(n.id)) walk(n.id, depth + 1)
      }
    }
    walk(null, 0)
    return out
  }, [kids, expanded, trimmedFilter, nodes, byId])
  const win = useWindowed<HTMLDivElement>(flat.length, 33)

  const renderRow = ({ n, depth }: { n: TreeNode; depth: number }) => {
    const children = kids.get(n.id) ?? []
    const open = Boolean(trimmedFilter) || expanded.has(n.id)
    const active = n.id === activeId
    const inSplit = n.id === secondaryActiveId
    const isRenaming = renamingId === n.id
    const isPinned = pinnedIds.has(n.id)
    const rowIsViewer = (n.role ?? repo?.role) === 'viewer'
    const rowCanCreateSub = repo ? !rowIsViewer && (n.can_edit_subtree ?? true) : Boolean(n.can_edit_subtree)
    const rowCanDrag = Boolean(repo && repo.role !== 'viewer') || Boolean(n.parent_id && byId.get(n.parent_id)?.can_edit_subtree)
    const dropInside = (drag?.over === n.id && drag.pos === 'inside') || fileDrop === n.id
    const label = nodeTitle(n)
    const hasTrailingBadges = inSplit || Boolean(n.member_count && n.member_count > 0) || isPinned
    const activate = (altSplit = false) => {
      if (isRenaming) return
      if (altSplit) {
        emitAppEvent('qj-split-open', nodePath(n))
      } else {
        navigate(nodePath(n))
      }
      setSidebarOpen(false)
    }
    return (
      <div
        key={n.id}
        data-row
        data-node-id={n.id}
        data-node-type={n.type}
        data-split-active={inSplit || undefined}
        role="treeitem"
        tabIndex={0}
        title={isRenaming ? undefined : inSplit && !active ? `${label}（右侧分屏中）` : label}
        aria-level={depth + 1}
        aria-expanded={children.length > 0 ? open : undefined}
        aria-selected={active}
        className={cn(
          'group relative mb-px flex h-8 cursor-pointer items-center gap-1 rounded-lg pr-1 text-[13px] outline-none select-none touch:h-10',
          'transition-[background-color,color,box-shadow] duration-(--dur-fast) focus-visible:ring-2 focus-visible:ring-accent-ring',
          active
            ? 'bg-active font-medium text-ink shadow-[inset_2px_0_0_var(--accent)]'
            : inSplit
              ? 'bg-accent-softer/75 font-medium text-ink ring-1 ring-inset ring-accent/25'
              : 'text-ink-2 hover:bg-hover hover:text-ink',
          dropInside && 'bg-accent-soft shadow-[inset_0_0_0_1px_var(--accent)]',
          drag?.id === n.id && 'opacity-40',
          drag?.over === n.id && drag.pos === 'before' && 'before:absolute before:inset-x-2 before:-top-px before:h-0.5 before:rounded-full before:bg-accent',
          drag?.over === n.id && drag.pos === 'after' && 'after:absolute after:inset-x-2 after:-bottom-px after:h-0.5 after:rounded-full after:bg-accent',
        )}
        style={{ paddingLeft: 6 + depth * 15 }}
        draggable={rowCanDrag && !trimmedFilter && !isRenaming}
        onDragStart={(e) => {
          if (!rowCanDrag) return
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', n.id)
          setDrag({ id: n.id })
        }}
        onDragEnd={() => setDrag(null)}
        onDragOver={(e) => !isNodeOnlyScope && !isViewer && onDragOver(e, n)}
        onDrop={(e) => !isNodeOnlyScope && !isViewer && onDrop(e, n)}
        onClick={(e) => activate(e.altKey)}
        onDoubleClick={(e) => {
          if (rowIsViewer) return
          e.stopPropagation()
          startInlineRename(n)
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          nodeMenu({ left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY }, n)
        }}
        onKeyDown={(e) => {
          if (isRenaming) return
          if (e.key === 'F2' && !rowIsViewer) {
            e.preventDefault()
            startInlineRename(n)
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            activate()
          } else if (e.key === 'ArrowRight' && children.length > 0 && !open) {
            e.preventDefault()
            toggle(n.id)
          } else if (e.key === 'ArrowLeft' && children.length > 0 && open) {
            e.preventDefault()
            toggle(n.id)
          }
        }}
      >
        <button
          type="button"
          className={cn(
            'grid size-5 shrink-0 place-items-center rounded-[5px] text-ink-4 transition-[transform,background-color,color] duration-(--dur-base) ease-spring hover:bg-active hover:text-ink-2',
            open && 'rotate-90',
            !children.length && 'invisible',
          )}
          tabIndex={-1}
          aria-label={open ? '折叠' : '展开'}
          onClick={(e) => {
            e.stopPropagation()
            toggle(n.id)
          }}
        >
          <IconChevron width={13} height={13} />
        </button>
        <NodeIcon icon={n.icon} type={n.type} size={15} className={cn('shrink-0', active ? 'text-ink' : inSplit ? 'text-accent' : 'text-ink-3')} />
        {isRenaming ? (
          <input
            autoFocus
            aria-label="重命名节点"
            value={renameText}
            placeholder={n.type === 'table' ? '未命名表格' : '无标题文档'}
            className="ml-1 h-6 min-w-0 flex-1 rounded-sm border border-accent bg-surface px-1.5 text-[12.5px] font-normal text-ink outline-none"
            onClick={(e) => e.stopPropagation()}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setRenameText(e.target.value)}
            onBlur={() => commitInlineRename(n)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter') {
                e.preventDefault()
                e.stopPropagation()
                commitInlineRename(n)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setRenamingId(null)
              }
            }}
          />
        ) : (
          <span className="min-w-0 flex-1 truncate pl-1">{label}</span>
        )}
        {!isRenaming && hasTrailingBadges && (
          <span className="flex shrink-0 items-center gap-1 pr-1 group-hover:hidden group-focus-within:hidden touch:hidden">
            {inSplit && (
              <span title="已在右侧分屏打开" className="inline-flex text-accent opacity-85">
                <IconSplit width={11.5} height={11.5} />
              </span>
            )}
            {Boolean(n.member_count && n.member_count > 0) && (
              <span title={`${n.member_count} 位页面协作者`} className="inline-flex text-accent opacity-80">
                <IconUsers width={11.5} height={11.5} />
              </span>
            )}
            {isPinned && <IconStar width={11} height={11} fill="currentColor" className="text-warning opacity-80" />}
          </span>
        )}
        {!isRenaming && (
          <span className="hidden shrink-0 items-center gap-0.5 pl-0.5 group-hover:inline-flex group-focus-within:inline-flex touch:inline-flex">
            {rowCanCreateSub && (
              <IconButton
                label="新建子文档"
                size="sm"
                className="hover:bg-active"
                onClick={(e) => {
                  e.stopPropagation()
                  create(n.id, 'doc')
                }}
              >
                <IconPlus width={13.5} height={13.5} />
              </IconButton>
            )}
            <IconButton
              label="更多操作"
              size="sm"
              className="hover:bg-active"
              onClick={(e) => {
                e.stopPropagation()
                nodeMenu(e.currentTarget, n)
              }}
            >
              <IconMore width={13.5} height={13.5} />
            </IconButton>
          </span>
        )}
      </div>
    )
  }

  return (
    <>
      <div className="flex shrink-0 items-center gap-0.5 px-2 pb-1.5">
        <button
          type="button"
          aria-label={repo ? `切换知识库（当前：${repo.name}）` : '切换知识库'}
          className="group/sw flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1 text-left text-[13.5px] font-semibold text-ink transition-colors hover:bg-hover"
          onClick={(e) => openSwitcher(e.currentTarget)}
        >
          {repo ? <RepoMark repo={repo} size={20} /> : <IconUsers width={16} height={16} className="shrink-0 text-accent" />}
          <span className="min-w-0 flex-1 truncate">{repo?.name ?? '与我共享'}</span>
          {repoCollab && (
            <span className="shrink-0 rounded-md bg-active px-1.5 py-0.5 text-[10.5px] leading-none font-medium text-ink-3">
              {repoCollab.label}
            </span>
          )}
          <IconChevronsUpDown width={13} height={13} className="shrink-0 text-ink-4 transition-colors group-hover/sw:text-ink-2" />
        </button>
        {repo && !isViewer && (
          <IconButton
            label="新建页面"
            size="sm"
            onClick={(e) =>
              openMenu(e.currentTarget, [
                { label: '新建文档', icon: <IconDocPlus />, onClick: () => create(null, 'doc') },
                { label: '新建多维表格', icon: <IconTable />, onClick: () => create(null, 'table') },
                {
                  label: '从模板新建…',
                  icon: <IconSparkles />,
                  divider: true,
                  onClick: () => openTemplateDialog({ repoId, parentId: null, repos: writableRepos }),
                },
              ])
            }
          >
            <IconPlus width={15} height={15} />
          </IconButton>
        )}
        {repo && (
          <IconButton
            label="知识库设置"
            size="sm"
            onClick={(e) =>
              repoMenu(
                e.currentTarget,
                repo,
                () => loadRepos().catch(() => {}),
                () => navigate('/'),
                isViewer ? undefined : (folder) => void pickImport(folder).then((picked) => importInto(null, picked)),
              )
            }
          >
            <IconMore width={15} height={15} />
          </IconButton>
        )}
      </div>

      {repoPins.length > 0 && !trimmedFilter && (
        <div className="mx-2 mb-1.5 rounded-xl border border-line-subtle bg-[color-mix(in_oklab,var(--bg-surface)_50%,transparent)] px-1.5 py-1">
          <button
            type="button"
            aria-expanded={pinsOpen}
            className="flex h-5 w-full items-center gap-1 px-1 text-[11px] font-medium text-ink-4 hover:text-ink-2"
            onClick={() => setPinsOpen((v) => !v)}
          >
            <IconStar width={11} height={11} fill="currentColor" className="text-warning" />
            <span>置顶</span>
            <span className="tabular ml-auto">{repoPins.length}</span>
            <IconChevron width={11} height={11} className={cn('transition-transform duration-(--dur-base) ease-spring', pinsOpen && 'rotate-90')} />
          </button>
          {pinsOpen && (
            <div className="mt-0.5 flex max-h-28 flex-col gap-px overflow-y-auto">
              {repoPins.map((p) => {
                const on = p.id === activeId
                const inSplit = p.id === secondaryActiveId
                return (
                  <Link
                    key={p.id}
                    to={nodePath(p)}
                    onClick={(e) => {
                      if (e.altKey) {
                        e.preventDefault()
                        emitAppEvent('qj-split-open', nodePath(p))
                      }
                    }}
                    title={p.path ? `${p.path} / ${nodeTitle(p)}` : nodeTitle(p)}
                    className={cn(
                      'flex h-7 items-center gap-1.5 rounded-md px-1.5 text-[12.5px] transition-colors',
                      on
                        ? 'bg-active font-medium text-ink'
                        : inSplit
                          ? 'bg-accent-softer/75 font-medium text-ink'
                          : 'text-ink-2 hover:bg-hover hover:text-ink',
                    )}
                  >
                    <NodeIcon icon={p.icon} type={p.type} size={13.5} className={cn('shrink-0', inSplit && !on && 'text-accent')} />
                    <span className="min-w-0 flex-1 truncate">{nodeTitle(p)}</span>
                    {inSplit && <IconSplit width={11} height={11} className="shrink-0 text-accent opacity-85" />}
                  </Link>
                )
              })}
            </div>
          )}
        </div>
      )}

      {nodes.length > 0 && (
        <div className="mx-2 mb-1.5 flex shrink-0 items-center gap-1">
          <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-line-subtle bg-[color-mix(in_oklab,var(--bg-surface)_60%,transparent)] px-2 text-[12px] transition-colors focus-within:border-line-strong focus-within:bg-surface">
            <IconSearch width={12} height={12} className="shrink-0 text-ink-4" />
            <input
              value={filter}
              aria-label="筛选目录"
              placeholder="筛选…"
              className="min-w-0 flex-1 border-0 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-4 focus-visible:outline-none"
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setFilter('')}
            />
            {filter && (
              <button
                type="button"
                aria-label="清除筛选"
                className="grid size-4 shrink-0 place-items-center rounded-xs text-ink-4 hover:text-ink"
                onClick={() => setFilter('')}
              >
                <IconClose width={11} height={11} />
              </button>
            )}
          </div>
          {activeId && (
            <IconButton label="定位当前页面" size="sm" onClick={locateActive}>
              <IconLocate width={13} height={13} />
            </IconButton>
          )}
          {hasExpandable && (
            <IconButton label="折叠全部目录" size="sm" disabled={!hasExpandedInRepo} onClick={collapseAll}>
              <IconCollapseAll width={14} height={14} />
            </IconButton>
          )}
        </div>
      )}

      <div
        ref={treeScrollRef}
        role="tree"
        aria-label={`${repo?.name ?? '知识库'}目录树`}
        className={cn(
          'min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2',
          fileDrop === null && 'rounded-lg bg-accent-softer shadow-[inset_0_0_0_1px_var(--accent-ring)]',
        )}
        onContextMenu={(e) => {
          if (isNodeOnlyScope || isViewer || (e.target as HTMLElement).closest('[data-row]')) return
          e.preventDefault()
          openMenu(
            { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY },
            [
              { label: '新建文档', icon: <IconDocPlus />, onClick: () => create(null, 'doc') },
              { label: '新建多维表格', icon: <IconTable />, onClick: () => create(null, 'table') },
              {
                label: '从模板新建…',
                icon: <IconSparkles />,
                onClick: () => openTemplateDialog({ repoId, parentId: null, repos: writableRepos }),
              },
              ...importItems(null),
            ],
            { align: 'left', width: 184 },
          )
        }}
        onDragOver={(e) => {
          if (isViewer || drag || !isFileDrag(e.dataTransfer)) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          if (fileDrop !== null) setFileDrop(null)
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFileDrop(false)
        }}
        onDrop={(e) => !isViewer && !drag && isFileDrag(e.dataTransfer) && onFileDrop(e, null)}
      >
        <div ref={win.listRef}>
          <div style={{ height: win.before }} />
          {flat.slice(win.start, win.end).map(renderRow)}
          <div style={{ height: win.after }} />
        </div>
        {nodes.length === 0 &&
          (isViewer ? (
            <div className="px-3 py-6 text-center text-[12px] text-ink-4">暂无内容</div>
          ) : (
            <div className="flex flex-col items-center py-6">
              <div className="glass-pill inline-flex items-center gap-1 rounded-xl border border-line-subtle bg-surface/80 p-1 shadow-sm">
                <IconButton label="新建文档" variant="primary" size="md" onClick={() => create(null, 'doc')}>
                  <IconDocPlus width={15} height={15} />
                </IconButton>
                <IconButton label="新建多维表格" size="md" onClick={() => create(null, 'table')}>
                  <IconTable width={15} height={15} />
                </IconButton>
                <IconButton
                  label="从模板新建"
                  size="md"
                  onClick={() => openTemplateDialog({ repoId, parentId: null, repos: writableRepos })}
                >
                  <IconSparkles width={15} height={15} />
                </IconButton>
              </div>
            </div>
          ))}
        {nodes.length > 0 && trimmedFilter && flat.length === 0 && (
          <div className="px-3 py-6 text-center text-[12px] text-ink-4">无匹配项</div>
        )}
        {!isViewer && (
          <div
            className="h-10"
            onDragOver={(e) => drag && e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              const node = drag && byId.get(drag.id)
              setDrag(null)
              const root = kids.get(null) ?? []
              if (node) move(node, null, (root.at(-1)?.sort ?? 0) + 1)
            }}
          />
        )}
      </div>
    </>
  )
})

function isDescendant(byId: Map<string, TreeNode>, id: string, ancestor: string) {
  let cur = byId.get(id)
  while (cur?.parent_id) {
    if (cur.parent_id === ancestor) return true
    cur = byId.get(cur.parent_id)
  }
  return false
}
