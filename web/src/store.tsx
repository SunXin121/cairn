import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, type RecentDoc, type Repo, type TreeNode } from './api'
import { onDocUpdated, onTreeChanged } from './sync/realtime'

const COLLAPSED_KEY = 'qj.sidebarCollapsed'
const WIDTH_KEY = 'qj.sidebarWidth'
export const DEFAULT_SIDEBAR_W = 256
export const MIN_SIDEBAR_W = 220
export const MAX_SIDEBAR_W = 420

function loadCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

function loadSidebarWidth(): number {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY))
    if (Number.isFinite(v) && v >= MIN_SIDEBAR_W && v <= MAX_SIDEBAR_W) return Math.round(v)
  } catch {
    /* ignore */
  }
  return DEFAULT_SIDEBAR_W
}

interface Store {
  repos: Repo[]
  loadRepos: () => Promise<void>
  pins: RecentDoc[]
  pinnedIds: Set<string>
  loadPins: () => Promise<void>
  togglePin: (nodeId: string) => Promise<boolean>
  tree: TreeNode[]
  treeRepoId: string | null
  loadTree: (repoId: string) => Promise<void>
  patchNode: (id: string, patch: Partial<TreeNode>) => void
  setSidebarOpen: (v: boolean) => void
  setSidebarCollapsed: (v: boolean) => void
  toggleSidebarCollapsed: () => void
  setSidebarWidth: (w: number, persist?: boolean) => void
  setSearchOpen: (v: boolean) => void
}

const Ctx = createContext<Store>(null!)
const UICtx = createContext<{ sidebarOpen: boolean; sidebarCollapsed: boolean; sidebarWidth: number; sidebarResizing: boolean; searchOpen: boolean }>(null!)

export function StoreProvider({ children }: { children: ReactNode }) {
  const [repos, setRepos] = useState<Repo[]>([])
  const [pins, setPins] = useState<RecentDoc[]>([])
  const [tree, setTree] = useState<TreeNode[]>([])
  const [treeRepoId, setTreeRepoId] = useState<string | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsedState] = useState(loadCollapsed)
  const [sidebarWidth, setSidebarWidthState] = useState(loadSidebarWidth)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const treeRequest = useRef(0)
  const treeRepoIdRef = useRef<string | null>(null)
  treeRepoIdRef.current = treeRepoId

  useEffect(() => {
    document.documentElement.style.setProperty('--side-w', `${sidebarWidth}px`)
  }, [sidebarWidth])

  const setSidebarWidth = useCallback((w: number, persist = true) => {
    const clamped = Math.max(MIN_SIDEBAR_W, Math.min(MAX_SIDEBAR_W, Math.round(w)))
    setSidebarWidthState(clamped)
    setSidebarResizing(!persist)
    if (persist) {
      try {
        localStorage.setItem(WIDTH_KEY, String(clamped))
      } catch {
        /* ignore */
      }
    }
  }, [])

  const setSidebarCollapsed = useCallback((v: boolean) => {
    setSidebarCollapsedState(v)
    try {
      if (v) localStorage.setItem(COLLAPSED_KEY, '1')
      else localStorage.removeItem(COLLAPSED_KEY)
    } catch {
      /* ignore */
    }
  }, [])

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsedState((prev) => {
      const next = !prev
      try {
        if (next) localStorage.setItem(COLLAPSED_KEY, '1')
        else localStorage.removeItem(COLLAPSED_KEY)
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  const loadRepos = useCallback(async () => setRepos(await api.repos()), [])
  const loadPins = useCallback(async () => {
    try {
      setPins(await api.pins())
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    loadPins()
  }, [loadPins])

  const pinnedIds = useMemo(() => new Set(pins.map((p) => p.id)), [pins])

  const togglePin = useCallback(
    async (nodeId: string) => {
      const wasPinned = pinnedIds.has(nodeId)
      if (wasPinned) {
        await api.removePin(nodeId)
      } else {
        await api.addPin(nodeId)
      }
      await loadPins()
      return !wasPinned
    },
    [pinnedIds, loadPins],
  )

  const loadTree = useCallback(async (repoId: string) => {
    const request = ++treeRequest.current
    const nodes = await api.tree(repoId)
    if (request !== treeRequest.current) return
    setTreeRepoId(repoId)
    setTree(nodes)
  }, [])
  const patchNode = useCallback((id: string, patch: Partial<TreeNode>) => {
    setTree((t) => t.map((n) => (n.id === id ? { ...n, ...patch } : n)))
    if (patch.title !== undefined) {
      setPins((p) => p.map((x) => (x.id === id ? { ...x, title: patch.title! } : x)))
    }
  }, [])

  // Live SSE & cross-tab synchronization for sidebar tree, repo counts, and remote doc renames
  useEffect(() => {
    const offTree = onTreeChanged((ev) => {
      loadRepos().catch(() => {})
      loadPins().catch(() => {})
      if (ev.repo_id && ev.repo_id === treeRepoIdRef.current) {
        loadTree(ev.repo_id).catch(() => {})
      }
    })
    const offDoc = onDocUpdated((ev) => {
      if (ev.title !== undefined) {
        patchNode(ev.doc_id, { title: ev.title, ...(ev.updated_at ? { updated_at: ev.updated_at } : {}) })
      }
    })
    return () => {
      offTree()
      offDoc()
    }
  }, [loadRepos, loadPins, loadTree, patchNode])

  const value = useMemo(
    () => ({
      repos,
      loadRepos,
      pins,
      pinnedIds,
      loadPins,
      togglePin,
      tree,
      treeRepoId,
      loadTree,
      patchNode,
      setSidebarOpen,
      setSidebarCollapsed,
      toggleSidebarCollapsed,
      setSidebarWidth,
      setSearchOpen,
    }),
    [repos, loadRepos, pins, pinnedIds, loadPins, togglePin, tree, treeRepoId, loadTree, patchNode, setSidebarCollapsed, toggleSidebarCollapsed, setSidebarWidth],
  )
  const ui = useMemo(
    () => ({ sidebarOpen, sidebarCollapsed, sidebarWidth, sidebarResizing, searchOpen }),
    [sidebarOpen, sidebarCollapsed, sidebarWidth, sidebarResizing, searchOpen],
  )
  return (
    <Ctx.Provider value={value}>
      <UICtx.Provider value={ui}>{children}</UICtx.Provider>
    </Ctx.Provider>
  )
}

export const useStore = () => useContext(Ctx)
export const useStoreUI = () => useContext(UICtx)

export function childrenMap<T extends { parent_id: string | null; sort: number; created_at?: number }>(nodes: T[]) {
  const map = new Map<string | null, T[]>()
  for (const n of nodes) {
    const k = n.parent_id
    if (!map.has(k)) map.set(k, [])
    map.get(k)!.push(n)
  }
  for (const list of map.values()) list.sort((a, b) => a.sort - b.sort || (a.created_at ?? 0) - (b.created_at ?? 0))
  return map
}

export const untitled = (t: string) => t.trim() || '无标题文档'

export function nodeTitle(n: { type: string; title: string }) {
  if (n.type === 'table') return n.title.trim() || '未命名表格'
  return untitled(n.title)
}
