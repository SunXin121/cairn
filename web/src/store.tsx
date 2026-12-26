import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, type RecentDoc, type Repo, type SharedNodeItem, type TreeNode, type UserInfo } from './api'
import { onDocUpdated, onTreeChanged } from './sync/realtime'

let currentUserSnapshot: UserInfo | null = null
export function getCurrentUserSnapshot(): UserInfo | null {
  return currentUserSnapshot
}
export function setCurrentUserSnapshot(u: UserInfo | null) {
  currentUserSnapshot = u
}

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

export interface StoreActions {
  setCurrentUser: (u: UserInfo | null) => void
  refreshMe: () => Promise<void>
  loadRepos: () => Promise<void>
  loadSharedNodes: () => Promise<void>
  loadPins: () => Promise<void>
  togglePin: (nodeId: string) => Promise<boolean>
  loadTree: (repoId: string) => Promise<void>
  reloadTreeIfActive: (repoId: string) => void
  patchNode: (id: string, patch: Partial<TreeNode>) => void
  setSidebarOpen: (v: boolean) => void
  setSidebarCollapsed: (v: boolean) => void
  toggleSidebarCollapsed: () => void
  setSidebarWidth: (w: number, persist?: boolean) => void
  setSearchOpen: (v: boolean) => void
}

interface Store extends StoreActions {
  currentUser: UserInfo | null
  isSysAdmin: boolean
  repos: Repo[]
  sharedNodes: SharedNodeItem[]
  pins: RecentDoc[]
  pinnedIds: Set<string>
  tree: TreeNode[]
  treeRepoId: string | null
  treeById: Map<string, TreeNode>
  treeChildrenMap: Map<string | null, TreeNode[]>
}

interface TreeState {
  repoId: string | null
  nodes: TreeNode[]
  byId: Map<string, TreeNode>
  kids: Map<string | null, TreeNode[]>
}

const EMPTY_TREE: TreeNode[] = []
const EMPTY_BY_ID = new Map<string, TreeNode>()
const EMPTY_KIDS = new Map<string | null, TreeNode[]>()

function tagsEqual(a?: string[], b?: string[]): boolean {
  const al = a?.length ?? 0
  const bl = b?.length ?? 0
  if (al !== bl) return false
  for (let i = 0; i < al; i++) {
    if (a![i] !== b![i]) return false
  }
  return true
}

function compareSiblings<T extends { sort: number; created_at?: number }>(a: T, b: T): number {
  return a.sort - b.sort || (a.created_at ?? 0) - (b.created_at ?? 0)
}

function hasDisplayOrTopologyChange(prev: TreeNode, patch: Partial<TreeNode>): boolean {
  if (patch.title !== undefined && patch.title !== prev.title) return true
  if (patch.icon !== undefined && (patch.icon ?? '') !== (prev.icon ?? '')) return true
  if (patch.parent_id !== undefined && patch.parent_id !== prev.parent_id) return true
  if (patch.sort !== undefined && patch.sort !== prev.sort) return true
  if (patch.type !== undefined && patch.type !== prev.type) return true
  if (patch.role !== undefined && patch.role !== prev.role) return true
  if (patch.member_count !== undefined && patch.member_count !== prev.member_count) return true
  if (patch.can_edit_subtree !== undefined && patch.can_edit_subtree !== prev.can_edit_subtree) return true
  if (patch.tags !== undefined && !tagsEqual(prev.tags, patch.tags)) return true
  return false
}

function buildById(nodes: TreeNode[]): Map<string, TreeNode> {
  const map = new Map<string, TreeNode>()
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    map.set(n.id, n)
  }
  return map
}

const Ctx = createContext<Store>(null!)
const ActionsCtx = createContext<StoreActions>(null!)
const UICtx = createContext<{ sidebarOpen: boolean; sidebarCollapsed: boolean; sidebarWidth: number; sidebarResizing: boolean; searchOpen: boolean }>(null!)

export function StoreProvider({
  currentUser: externalUser = null,
  fallbackAdmin = false,
  onUserChange,
  onRefreshMe,
  children,
}: {
  currentUser?: UserInfo | null
  fallbackAdmin?: boolean
  onUserChange?: (u: UserInfo | null) => void
  onRefreshMe?: () => Promise<void>
  children: ReactNode
}) {
  const [internalUser, setInternalUser] = useState<UserInfo | null>(externalUser)
  useEffect(() => {
    setInternalUser(externalUser)
    setCurrentUserSnapshot(externalUser)
  }, [externalUser])

  const setCurrentUser = useCallback(
    (u: UserInfo | null) => {
      setCurrentUserSnapshot(u)
      setInternalUser(u)
      onUserChange?.(u)
    },
    [onUserChange],
  )

  const refreshMe = useCallback(async () => {
    if (onRefreshMe) {
      await onRefreshMe()
      return
    }
    try {
      const r = await api.me()
      setCurrentUser(r.user ?? null)
    } catch {
      /* ignore */
    }
  }, [onRefreshMe, setCurrentUser])

  const currentUser = internalUser
  const isSysAdmin = currentUser ? currentUser.role === 'admin' : Boolean(fallbackAdmin)

  const [repos, setRepos] = useState<Repo[]>([])
  const [sharedNodes, setSharedNodes] = useState<SharedNodeItem[]>([])
  const [pins, setPins] = useState<RecentDoc[]>([])
  const [treeState, setTreeState] = useState<TreeState>({
    repoId: null,
    nodes: EMPTY_TREE,
    byId: EMPTY_BY_ID,
    kids: EMPTY_KIDS,
  })
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsedState] = useState(loadCollapsed)
  const [sidebarWidth, setSidebarWidthState] = useState(loadSidebarWidth)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const treeRequest = useRef(0)
  const treeRepoIdRef = useRef<string | null>(null)
  treeRepoIdRef.current = treeState.repoId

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
  const loadSharedNodes = useCallback(async () => {
    try {
      setSharedNodes(await api.sharedWithMe())
    } catch {
      /* ignore */
    }
  }, [])
  const loadPins = useCallback(async () => {
    try {
      setPins(await api.pins())
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    loadPins()
    loadSharedNodes()
  }, [loadPins, loadSharedNodes])

  const pinnedIds = useMemo(() => new Set(pins.map((p) => p.id)), [pins])
  const pinnedIdsRef = useRef(pinnedIds)
  pinnedIdsRef.current = pinnedIds

  const togglePin = useCallback(
    async (nodeId: string) => {
      const wasPinned = pinnedIdsRef.current.has(nodeId)
      if (wasPinned) {
        await api.removePin(nodeId)
      } else {
        await api.addPin(nodeId)
      }
      await loadPins()
      return !wasPinned
    },
    [loadPins],
  )

  const loadTree = useCallback(async (repoId: string) => {
    const request = ++treeRequest.current
    const nodes = await api.tree(repoId)
    if (request !== treeRequest.current) return
    setTreeState({
      repoId,
      nodes,
      byId: buildById(nodes),
      kids: childrenMap(nodes),
    })
  }, [])

  const reloadTreeIfActive = useCallback(
    (repoId: string) => {
      if (repoId && repoId === treeRepoIdRef.current) {
        void loadTree(repoId).catch(() => {})
      }
    },
    [loadTree],
  )

  const patchNode = useCallback((id: string, patch: Partial<TreeNode>) => {
    setTreeState((prevState) => {
      const prev = prevState.byId.get(id)
      if (!prev) return prevState
      if (!hasDisplayOrTopologyChange(prev, patch)) {
        if (patch.updated_at !== undefined && patch.updated_at !== prev.updated_at) {
          prev.updated_at = patch.updated_at
        }
        return prevState
      }

      const nextNode: TreeNode = { ...prev, ...patch }
      const nextById = new Map(prevState.byId)
      nextById.set(id, nextNode)

      const nextNodes = prevState.nodes.map((n) => (n.id === id ? nextNode : n))
      const nextKids = new Map(prevState.kids)
      const oldParent = prev.parent_id ?? null
      const newParent = nextNode.parent_id ?? null

      if (oldParent === newParent) {
        const oldBucket = prevState.kids.get(oldParent)
        if (oldBucket) {
          const updatedBucket = oldBucket.map((n) => (n.id === id ? nextNode : n))
          if (nextNode.sort !== prev.sort) updatedBucket.sort(compareSiblings)
          nextKids.set(oldParent, updatedBucket)
        }
      } else {
        const oldBucket = prevState.kids.get(oldParent)
        if (oldBucket) {
          const filtered = oldBucket.filter((n) => n.id !== id)
          if (filtered.length) nextKids.set(oldParent, filtered)
          else nextKids.delete(oldParent)
        }
        const targetBucket = [...(prevState.kids.get(newParent) ?? []), nextNode]
        targetBucket.sort(compareSiblings)
        nextKids.set(newParent, targetBucket)
      }

      return {
        repoId: prevState.repoId,
        nodes: nextNodes,
        byId: nextById,
        kids: nextKids,
      }
    })

    if (patch.title !== undefined) {
      setPins((p) => (p.some((x) => x.id === id && x.title !== patch.title) ? p.map((x) => (x.id === id ? { ...x, title: patch.title! } : x)) : p))
      setSharedNodes((s) =>
        s.some((x) => x.id === id && x.title !== patch.title) ? s.map((x) => (x.id === id ? { ...x, title: patch.title! } : x)) : s,
      )
    }
    if (patch.icon !== undefined) {
      setSharedNodes((s) =>
        s.some((x) => x.id === id && x.icon !== patch.icon) ? s.map((x) => (x.id === id ? { ...x, icon: patch.icon } : x)) : s,
      )
    }
  }, [])

  // Live SSE & cross-tab synchronization for sidebar tree, repo counts, and remote doc renames.
  // Burst `tree.changed` events (e.g. multi-file import) are coalesced into a 40ms micro-batch.
  useEffect(() => {
    let batchTimer = 0
    let pendingActiveRepoReload = false
    const flushTreeSync = () => {
      batchTimer = 0
      const reloadActive = pendingActiveRepoReload
      pendingActiveRepoReload = false
      loadRepos().catch(() => {})
      loadPins().catch(() => {})
      loadSharedNodes().catch(() => {})
      if (reloadActive && treeRepoIdRef.current) {
        loadTree(treeRepoIdRef.current).catch(() => {})
      }
    }
    const offTree = onTreeChanged((ev) => {
      if (ev.repo_id && ev.repo_id === treeRepoIdRef.current) {
        pendingActiveRepoReload = true
      }
      if (!batchTimer) {
        batchTimer = window.setTimeout(flushTreeSync, 40)
      }
    })
    const offDoc = onDocUpdated((ev) => {
      if (ev.title !== undefined) {
        patchNode(ev.doc_id, { title: ev.title, ...(ev.updated_at ? { updated_at: ev.updated_at } : {}) })
      }
    })
    return () => {
      if (batchTimer) clearTimeout(batchTimer)
      offTree()
      offDoc()
    }
  }, [loadRepos, loadPins, loadSharedNodes, loadTree, patchNode])

  const actions = useMemo<StoreActions>(
    () => ({
      setCurrentUser,
      refreshMe,
      loadRepos,
      loadSharedNodes,
      loadPins,
      togglePin,
      loadTree,
      reloadTreeIfActive,
      patchNode,
      setSidebarOpen,
      setSidebarCollapsed,
      toggleSidebarCollapsed,
      setSidebarWidth,
      setSearchOpen,
    }),
    [
      setCurrentUser,
      refreshMe,
      loadRepos,
      loadSharedNodes,
      loadPins,
      togglePin,
      loadTree,
      reloadTreeIfActive,
      patchNode,
      setSidebarCollapsed,
      toggleSidebarCollapsed,
      setSidebarWidth,
    ],
  )

  const value = useMemo<Store>(
    () => ({
      ...actions,
      currentUser,
      isSysAdmin,
      repos,
      sharedNodes,
      pins,
      pinnedIds,
      tree: treeState.nodes,
      treeRepoId: treeState.repoId,
      treeById: treeState.byId,
      treeChildrenMap: treeState.kids,
    }),
    [actions, currentUser, isSysAdmin, repos, sharedNodes, pins, pinnedIds, treeState],
  )
  const ui = useMemo(
    () => ({ sidebarOpen, sidebarCollapsed, sidebarWidth, sidebarResizing, searchOpen }),
    [sidebarOpen, sidebarCollapsed, sidebarWidth, sidebarResizing, searchOpen],
  )
  return (
    <ActionsCtx.Provider value={actions}>
      <Ctx.Provider value={value}>
        <UICtx.Provider value={ui}>{children}</UICtx.Provider>
      </Ctx.Provider>
    </ActionsCtx.Provider>
  )
}

export const useStore = () => useContext(Ctx)
export const useStoreActions = () => useContext(ActionsCtx)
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
