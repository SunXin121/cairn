import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { onAppEvent } from '../events'
import {
  clampSplitRatio,
  DEFAULT_SPLIT_RATIO,
  loadSplitRatio,
  normalizeSplitTarget,
  readSplitFromSearch,
  saveSplitRatio,
  swapWorkspacePaths,
  withSplitSearchParam,
} from './workspaceState'

export interface WorkspaceContextValue {
  splitPath: string | null
  ratio: number
  resizing: boolean
  mobilePane: 'primary' | 'secondary'
  setMobilePane: (pane: 'primary' | 'secondary') => void
  openSplit: (targetPath: string) => void
  closeSplit: () => void
  toggleSplit: () => void
  swapPanes: () => void
  promoteSecondary: () => void
  updateRatio: (nextRatio: number, commit: boolean) => void
  resetRatio: () => void
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null)

export interface PaneContextValue {
  isSecondary: boolean
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>
}

export const PaneContext = createContext<PaneContextValue>({ isSecondary: false })

export function usePaneContext(): PaneContextValue {
  return useContext(PaneContext)
}

export function useWorkspace(): WorkspaceContextValue | null {
  return useContext(WorkspaceContext)
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const location = useLocation()
  const navigate = useNavigate()

  const splitPath = useMemo(() => readSplitFromSearch(location.search), [location.search])
  const [ratio, setRatio] = useState<number>(loadSplitRatio)
  const [resizing, setResizing] = useState(false)
  const [mobilePane, setMobilePane] = useState<'primary' | 'secondary'>('primary')
  const lastSplitRef = useRef<string | null>(null)

  useEffect(() => {
    if (splitPath) {
      lastSplitRef.current = splitPath
    } else {
      setMobilePane('primary')
    }
  }, [splitPath])

  const openSplit = useCallback(
    (targetPath: string) => {
      const clean = normalizeSplitTarget(targetPath)
      if (!clean) return
      lastSplitRef.current = clean
      setMobilePane('secondary')
      const nextSearch = withSplitSearchParam(location.search, clean)
      navigate(`${location.pathname}${nextSearch}`, { replace: Boolean(splitPath) })
    },
    [location.pathname, location.search, navigate, splitPath],
  )

  const closeSplit = useCallback(() => {
    if (!splitPath) return
    const nextSearch = withSplitSearchParam(location.search, null)
    navigate(`${location.pathname}${nextSearch}`, { replace: true })
  }, [location.pathname, location.search, navigate, splitPath])

  const toggleSplit = useCallback(() => {
    if (splitPath) {
      closeSplit()
      return
    }
    const candidate =
      lastSplitRef.current ??
      normalizeSplitTarget(location.pathname + withSplitSearchParam(location.search, null))
    if (candidate) openSplit(candidate)
  }, [splitPath, closeSplit, location.pathname, location.search, openSplit])

  const swapPanes = useCallback(() => {
    if (!splitPath) return
    const { nextPrimary } = swapWorkspacePaths(location.pathname, location.search, splitPath)
    navigate(nextPrimary, { replace: true })
  }, [location.pathname, location.search, navigate, splitPath])

  const promoteSecondary = useCallback(() => {
    if (!splitPath) return
    navigate(splitPath)
  }, [navigate, splitPath])

  const updateRatio = useCallback((nextRatio: number, commit: boolean) => {
    const clamped = clampSplitRatio(nextRatio)
    setRatio(clamped)
    setResizing(!commit)
    if (commit) saveSplitRatio(clamped)
  }, [])

  const resetRatio = useCallback(() => {
    setRatio(DEFAULT_SPLIT_RATIO)
    setResizing(false)
    saveSplitRatio(DEFAULT_SPLIT_RATIO)
  }, [])

  useEffect(() => {
    return onAppEvent('qj-split-open', (path) => openSplit(path))
  }, [openSplit])

  useEffect(() => {
    return onAppEvent('qj-split-toggle', () => toggleSplit())
  }, [toggleSplit])

  // Keyboard shortcuts: `Ctrl/Cmd + Shift + \` or `Alt + \` toggles the right split pane
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const isCtrlShiftBackslash = (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === '\\' || e.key === '|')
      const isAltBackslash = e.altKey && !e.ctrlKey && !e.metaKey && e.key === '\\'
      if (!isCtrlShiftBackslash && !isAltBackslash) return
      e.preventDefault()
      toggleSplit()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggleSplit])

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      splitPath,
      ratio,
      resizing,
      mobilePane,
      setMobilePane,
      openSplit,
      closeSplit,
      toggleSplit,
      swapPanes,
      promoteSecondary,
      updateRatio,
      resetRatio,
    }),
    [
      splitPath,
      ratio,
      resizing,
      mobilePane,
      openSplit,
      closeSplit,
      toggleSplit,
      swapPanes,
      promoteSecondary,
      updateRatio,
      resetRatio,
    ],
  )

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
}
