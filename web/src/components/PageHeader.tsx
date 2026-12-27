import { useEffect, useMemo, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { nodePath, type TreeNode } from '../api'
import { nodeTitle, useStore, useStoreActions, useStoreUI } from '../store'
import { openMenu } from './dialog'
import { IconChevron, IconClose, IconDoc, IconExternal, IconMenu, IconMore, IconSidebarOpen, IconSwap, IconTable } from './icons'
import { Crumb } from './page'
import { cn, IconButton } from './ui'
import { usePaneContext, useWorkspace } from '../workspace/WorkspaceContext'

/** Sticky floating glass page header; carries mobile drawer toggle, desktop sidebar expand trigger, and secondary split capsule. */
export default function PageHeader({ children, className }: { children?: ReactNode; className?: string }) {
  const { setSidebarOpen, setSidebarCollapsed } = useStoreActions()
  const { sidebarCollapsed } = useStoreUI()
  const { isSecondary } = usePaneContext()
  const ws = useWorkspace()
  return (
    <header
      className={cn(
        'glass-bar sticky top-0 z-20 flex h-[calc(var(--header-h)+var(--safe-t))] shrink-0 items-center gap-1.5 border-b border-line-subtle px-2.5 pt-(--safe-t) md:gap-2 md:px-4',
        'bg-[var(--glass-bg,color-mix(in_oklab,var(--bg-editor)_80%,transparent))] backdrop-blur-xl backdrop-saturate-180',
        className,
      )}
    >
      {!isSecondary && (
        <>
          <IconButton label="打开导航菜单" tooltipSide="bottom" className="md:hidden" onClick={() => setSidebarOpen(true)}>
            <IconMenu width={18} height={18} />
          </IconButton>
          {sidebarCollapsed && (
            <IconButton label="展开侧边栏 (Ctrl+\\)" tooltipSide="bottom" className="max-md:hidden" onClick={() => setSidebarCollapsed(false)}>
              <IconSidebarOpen width={17} height={17} />
            </IconButton>
          )}
        </>
      )}
      {children}
      {isSecondary && ws && (
        <div className="glass-pill ml-1 flex shrink-0 items-center gap-0.5 rounded-lg border border-line-subtle bg-[var(--glass-bg,color-mix(in_oklab,var(--bg-surface)_75%,transparent))] p-0.5 shadow-2xs max-lg:hidden">
          <IconButton label="交换左右面板" size="sm" tooltipSide="bottom" onClick={ws.swapPanes}>
            <IconSwap width={14} height={14} />
          </IconButton>
          <IconButton label="单屏全宽打开" size="sm" tooltipSide="bottom" onClick={ws.promoteSecondary}>
            <IconExternal width={14} height={14} />
          </IconButton>
          <IconButton label="关闭右侧分屏 (Ctrl+Shift+\\)" size="sm" tooltipSide="bottom" onClick={ws.closeSplit}>
            <IconClose width={14} height={14} />
          </IconButton>
        </div>
      )}
    </header>
  )
}

/** Breadcrumb trail for the page header: earlier items link back, the last one is current. */
export function Crumbs({ children }: { children: ReactNode }) {
  return (
    <nav aria-label="面包屑导航" className="flex min-w-0 flex-1 items-center gap-1 text-[13px]">
      {children}
    </nav>
  )
}

/**
 * Shared ancestor breadcrumb trail for both DocPage and TablePage.
 * Collapses deep outer ancestors (> 2 levels) into an interactive `…` dropdown menu
 * and links every ancestor page directly to its document or table route.
 */
export function AncestorCrumbs({ repoId, parentId }: { repoId: string; parentId?: string | null }) {
  const { treeById, treeRepoId } = useStore()
  const { loadTree } = useStoreActions()
  const navigate = useNavigate()

  useEffect(() => {
    if (treeRepoId !== repoId) loadTree(repoId).catch(() => {})
  }, [repoId, treeRepoId, loadTree])

  const chain = useMemo(() => {
    if (treeRepoId !== repoId || !parentId) return []
    const out: TreeNode[] = []
    let cur = treeById.get(parentId)
    while (cur && out.length < 16) {
      out.unshift(cur)
      cur = cur.parent_id ? treeById.get(cur.parent_id) : undefined
    }
    return out
  }, [treeById, treeRepoId, repoId, parentId])

  if (!chain.length) return null
  const collapsed = chain.length > 2 ? chain.slice(0, -2) : []
  const visible = chain.slice(-2)

  return (
    <span className="contents @max-3xl:hidden">
      {collapsed.length > 0 && (
        <>
          <IconButton
            label="查看上层页面路径"
            size="sm"
            tooltipSide="bottom"
            onClick={(e) =>
              openMenu(
                e.currentTarget,
                collapsed.map((anc) => ({
                  label: nodeTitle(anc),
                  icon: anc.type === 'table' ? <IconTable /> : <IconDoc />,
                  onClick: () => navigate(nodePath(anc)),
                })),
                { align: 'left', width: 210 },
              )
            }
          >
            <IconMore width={14} height={14} />
          </IconButton>
          <IconChevron width={13} height={13} className="shrink-0 text-ink-4" />
        </>
      )}
      {visible.map((anc) => (
        <Crumb key={anc.id} to={nodePath(anc)}>
          {nodeTitle(anc)}
        </Crumb>
      ))}
    </span>
  )
}
