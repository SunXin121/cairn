import { lazy, Suspense, useRef, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import ErrorBoundary from '../components/ErrorBoundary'
import { IconClose, IconExternal, IconSwap } from '../components/icons'
import { cn, EmptyState, IconButton, Loading } from '../components/ui'
import { normalizeSplitTarget, parseSplitRoute } from './workspaceState'
import { PaneContext, useWorkspace } from './WorkspaceContext'

const DocPage = lazy(() => import('../pages/DocPage'))
const TablePage = lazy(() => import('../pages/TablePage'))
const RepoHome = lazy(() => import('../pages/RepoHome'))

export default function SplitWorkspace({ children }: { children: ReactNode }) {
  const ws = useWorkspace()
  const containerRef = useRef<HTMLDivElement>(null)
  const leftScrollRef = useRef<HTMLDivElement>(null)
  const rightScrollRef = useRef<HTMLDivElement>(null)

  if (!ws || !ws.splitPath) {
    return <>{children}</>
  }

  const parsed = parseSplitRoute(ws.splitPath)

  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !containerRef.current) return
    e.preventDefault()
    const sash = e.currentTarget
    sash.setPointerCapture(e.pointerId)
    const rect = containerRef.current.getBoundingClientRect()
    const calc = (clientX: number) => (rect.width > 0 ? (clientX - rect.left) / rect.width : 0.5)
    let latest = calc(e.clientX)
    ws.updateRatio(latest, false)

    const onMove = (ev: PointerEvent) => {
      latest = calc(ev.clientX)
      ws.updateRatio(latest, false)
    }
    const onEnd = () => {
      sash.removeEventListener('pointermove', onMove)
      sash.removeEventListener('pointerup', onEnd)
      sash.removeEventListener('pointercancel', onEnd)
      ws.updateRatio(latest, true)
    }
    sash.addEventListener('pointermove', onMove)
    sash.addEventListener('pointerup', onEnd)
    sash.addEventListener('pointercancel', onEnd)
  }

  // Intercept clicks on internal `/r/...` links inside the secondary pane so navigation stays within the right pane!
  const handleSecondaryClickCapture = (e: MouseEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return
    const anchor = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null
    if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return
    const rawHref = anchor.getAttribute('href')
    const target = normalizeSplitTarget(rawHref)
    if (!target) return
    e.preventDefault()
    e.stopPropagation()
    ws.openSplit(target)
  }

  return (
    <div ref={containerRef} className="flex h-dvh min-w-0 flex-1 flex-col overflow-hidden">
      {/* Compact (< 1024px) Tab Switcher */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-line-subtle bg-sunken px-3 lg:hidden">
        <div className="inline-flex rounded-lg bg-inset p-0.5 text-[12px]">
          <button
            type="button"
            onClick={() => ws.setMobilePane('primary')}
            className={cn(
              'rounded-md px-2.5 py-1 font-medium transition-colors',
              ws.mobilePane === 'primary' ? 'bg-surface text-ink shadow-2xs' : 'text-ink-3 hover:text-ink',
            )}
          >
            左主面板
          </button>
          <button
            type="button"
            onClick={() => ws.setMobilePane('secondary')}
            className={cn(
              'rounded-md px-2.5 py-1 font-medium transition-colors',
              ws.mobilePane === 'secondary' ? 'bg-surface text-ink shadow-2xs' : 'text-ink-3 hover:text-ink',
            )}
          >
            右分屏面板
          </button>
        </div>
        <div className="flex items-center gap-1">
          <IconButton label="交换左右面板" size="sm" onClick={ws.swapPanes}>
            <IconSwap width={14} height={14} />
          </IconButton>
          <IconButton label="单屏打开右侧页面" size="sm" onClick={ws.promoteSecondary}>
            <IconExternal width={14} height={14} />
          </IconButton>
          <IconButton label="关闭分屏" size="sm" onClick={ws.closeSplit}>
            <IconClose width={14} height={14} />
          </IconButton>
        </div>
      </div>

      {/* Dual Pane Workspace */}
      <div className="flex min-h-0 min-w-0 flex-1">
        {/* Left Primary Pane */}
        <div
          ref={leftScrollRef}
          data-split-primary
          style={{ '--split-left-w': `${(ws.ratio * 100).toFixed(2)}%` } as React.CSSProperties}
          className={cn(
            '@container h-full min-w-0 overflow-y-auto bg-editor lg:w-(--split-left-w) lg:shrink-0',
            ws.mobilePane === 'primary' ? 'w-full' : 'max-lg:hidden',
            ws.resizing && 'select-none',
          )}
        >
          <PaneContext.Provider value={{ isSecondary: false, scrollContainerRef: leftScrollRef }}>
            {children}
          </PaneContext.Provider>
        </div>

        {/* Resizable Sash Divider (Desktop >= 1024px) */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整左右分屏比例（双击恢复 50%）"
          title="拖拽调整分屏宽度 · 双击恢复 50%"
          onPointerDown={startResize}
          onDoubleClick={ws.resetRatio}
          className={cn(
            'group relative z-25 hidden w-[7px] shrink-0 cursor-col-resize select-none items-center justify-center bg-transparent lg:flex',
            'before:h-full before:w-px before:bg-line-subtle before:transition-colors hover:before:w-[2px] hover:before:bg-accent',
            ws.resizing && 'before:w-[2px] before:bg-accent',
          )}
        />

        {/* Right Secondary Pane */}
        <div
          ref={rightScrollRef}
          data-split-secondary
          onClickCapture={handleSecondaryClickCapture}
          className={cn(
            '@container h-full min-w-0 flex-1 overflow-y-auto bg-editor',
            ws.mobilePane === 'secondary' ? 'w-full' : 'max-lg:hidden',
            ws.resizing && 'select-none',
          )}
        >
          <PaneContext.Provider value={{ isSecondary: true, scrollContainerRef: rightScrollRef }}>
            <ErrorBoundary resetKey={ws.splitPath}>
              <Suspense fallback={<Loading className="py-16" />}>
                {!parsed ? (
                  <EmptyState title="无法在分屏打开此路径">{ws.splitPath}</EmptyState>
                ) : parsed.kind === 'doc' ? (
                  <DocPage
                    key={`split:doc:${parsed.docId}`}
                    repoIdOverride={parsed.repoId}
                    docIdOverride={parsed.docId}
                    isSecondaryPane
                  />
                ) : parsed.kind === 'table' ? (
                  <TablePage
                    key={`split:tbl:${parsed.tableId}:${parsed.search}`}
                    repoIdOverride={parsed.repoId}
                    tableIdOverride={parsed.tableId}
                    initialSearch={parsed.search}
                    isSecondaryPane
                  />
                ) : (
                  <RepoHome key={`split:repo:${parsed.repoId}`} repoIdOverride={parsed.repoId} />
                )}
              </Suspense>
            </ErrorBoundary>
          </PaneContext.Provider>
        </div>
      </div>
    </div>
  )
}
