import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router'
import { api, authEvents, type UserInfo } from './api'
import ErrorBoundary from './components/ErrorBoundary'
import Sidebar from './components/Sidebar'
import { cn, Loading } from './components/ui'
import { onAppEvent } from './events'
import { setPageMeta } from './seo'
import { setCurrentUserSnapshot, StoreProvider, useStoreActions, useStoreUI } from './store'
import { startRealtimeStream, stopRealtimeStream } from './sync/realtime'
import { useWorkspace, WorkspaceProvider } from './workspace/WorkspaceContext'
import { readSplitFromSearch, withSplitSearchParam } from './workspace/workspaceState'

const Home = lazy(() => import('./pages/Home'))
const Login = lazy(() => import('./pages/Login'))
const RepoHome = lazy(() => import('./pages/RepoHome'))
const Trash = lazy(() => import('./pages/Trash'))
const DocPage = lazy(() => import('./pages/DocPage'))
const TablePage = lazy(() => import('./pages/TablePage'))
const SharePage = lazy(() => import('./pages/SharePage'))
const FormPage = lazy(() => import('./pages/FormPage'))
const Shares = lazy(() => import('./pages/Shares'))
const SharedWithMe = lazy(() => import('./pages/SharedWithMe'))
const Settings = lazy(() => import('./pages/Settings'))
const OAuthConsent = lazy(() => import('./pages/OAuthConsent'))
const SplitWorkspace = lazy(() => import('./workspace/SplitWorkspace'))
const SearchDialog = lazy(() => import('./components/SearchDialog'))

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"], .cm-editor, .ProseMirror'))
}

function SearchDialogHost() {
  const { searchOpen } = useStoreUI()
  const [everOpened, setEverOpened] = useState(searchOpen)
  useEffect(() => {
    if (searchOpen && !everOpened) setEverOpened(true)
  }, [searchOpen, everOpened])
  if (!everOpened && !searchOpen) return null
  return (
    <Suspense fallback={null}>
      <SearchDialog />
    </Suspense>
  )
}

function Shell() {
  const { setSidebarOpen, toggleSidebarCollapsed, setSearchOpen, reloadTreeIfActive } = useStoreActions()
  const { sidebarOpen, sidebarCollapsed, sidebarResizing } = useStoreUI()
  const ws = useWorkspace()
  const location = useLocation()
  const navigate = useNavigate()

  useEffect(() => setSidebarOpen(false), [location.pathname, setSidebarOpen])

  useEffect(() => {
    const p = location.pathname
    if (p === '/') setPageMeta({ title: '首页 - Cairn' })
    else if (p === '/shared') setPageMeta({ title: '与我共享 - Cairn' })
    else if (p === '/shares') setPageMeta({ title: '分享管理 - Cairn' })
    else if (p === '/trash') setPageMeta({ title: '回收站 - Cairn' })
    else if (p === '/settings') setPageMeta({ title: '设置 - Cairn' })
  }, [location.pathname])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen(true)
        return
      }
      if ((e.ctrlKey || e.metaKey) && e.key === '\\') {
        e.preventDefault()
        if (window.matchMedia('(min-width: 768px)').matches) toggleSidebarCollapsed()
        else setSidebarOpen(!sidebarOpen)
        return
      }
      if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (isEditableTarget(e.target) || document.querySelector('[data-modal], .ink-board-modal')) return
        e.preventDefault()
        void import('./components/ShortcutsDialog').then((m) => m.openShortcutsDialog())
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggleSidebarCollapsed, setSidebarOpen, setSearchOpen, sidebarOpen])

  useEffect(() => {
    return onAppEvent('qj-nav', (path) => {
      const currentSplit = readSplitFromSearch(location.search)
      if (!currentSplit) {
        navigate(path)
        return
      }
      const qIdx = path.indexOf('?')
      const p = qIdx >= 0 ? path.slice(0, qIdx) : path
      const s = qIdx >= 0 ? path.slice(qIdx) : ''
      navigate(`${p}${withSplitSearchParam(s, currentSplit)}`)
    })
  }, [navigate, location.search])

  useEffect(() => {
    return onAppEvent('qj-tree-changed', (repo) => {
      reloadTreeIfActive(repo)
    })
  }, [reloadTreeIfActive])

  return (
    <div className="flex min-h-dvh bg-editor">
      <a href="#main-content" className="skip-link">
        跳转到主要内容
      </a>
      <Sidebar />
      <div
        aria-hidden="true"
        className={cn(
          'fixed inset-0 z-[35] hidden animate-fade bg-scrim backdrop-blur-[2px] md:hidden',
          sidebarOpen && 'block',
        )}
        onClick={() => setSidebarOpen(false)}
      />
      <div
        className={cn(
          'qj-app-main @container min-w-0 flex-1',
          !sidebarResizing && 'transition-[margin] duration-(--dur-base) ease-out',
          !sidebarCollapsed && 'md:ml-(--side-w)',
        )}
      >
        <ErrorBoundary resetKey={location.pathname}>
          <Suspense fallback={<Loading />}>
            {ws?.splitPath ? (
              <SplitWorkspace>
                <Outlet />
              </SplitWorkspace>
            ) : (
              <Outlet />
            )}
          </Suspense>
        </ErrorBoundary>
      </div>
      <SearchDialogHost />
    </div>
  )
}

function AuthGate() {
  const [state, setState] = useState<'loading' | 'in' | 'out'>('loading')
  const [currentUser, setCurrentUser] = useState<UserInfo | null>(null)
  const [adminFlag, setAdminFlag] = useState(false)
  const [allowRegister, setAllowRegister] = useState(false)
  const navigate = useNavigate()
  const location = useLocation()

  const refreshMe = useCallback(async () => {
    try {
      const r = await api.me()
      const signedIn = Boolean(r.authenticated ?? r.admin)
      setAllowRegister(Boolean(r.allow_register))
      setAdminFlag(Boolean(r.admin))
      const u = signedIn ? (r.user ?? null) : null
      setCurrentUser(u)
      setCurrentUserSnapshot(u)
      setState(signedIn ? 'in' : 'out')
    } catch {
      setCurrentUser(null)
      setCurrentUserSnapshot(null)
      setState('out')
    }
  }, [])

  useEffect(() => {
    void refreshMe()
    const onUnauth = () => {
      setCurrentUser(null)
      setCurrentUserSnapshot(null)
      setState('out')
    }
    authEvents.addEventListener('unauthorized', onUnauth)
    return () => authEvents.removeEventListener('unauthorized', onUnauth)
  }, [refreshMe])

  useEffect(() => {
    if (state === 'in') {
      startRealtimeStream()
      return () => stopRealtimeStream()
    }
    stopRealtimeStream()
  }, [state])

  if (state === 'loading') return <Loading className="min-h-dvh" />
  if (location.pathname === '/login') {
    const nextUrl = new URLSearchParams(location.search).get('next') || '/'
    return state === 'in' ? (
      <Navigate to={nextUrl} replace />
    ) : (
      <Suspense fallback={<Loading className="min-h-dvh" />}>
        <Login
          initialAllowRegister={allowRegister}
          onLogin={(user) => {
            if (user) {
              setCurrentUser(user)
              setCurrentUserSnapshot(user)
              setAdminFlag(user.role === 'admin')
            } else {
              void refreshMe()
            }
            setState('in')
            navigate(nextUrl, { replace: true })
          }}
        />
      </Suspense>
    )
  }
  if (state === 'out') return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />
  return (
    <StoreProvider
      currentUser={currentUser}
      fallbackAdmin={adminFlag}
      onUserChange={setCurrentUser}
      onRefreshMe={refreshMe}
    >
      <Routes>
        <Route
          path="oauth/authorize"
          element={
            <ErrorBoundary>
              <Suspense fallback={<Loading className="min-h-dvh" />}>
                <OAuthConsent />
              </Suspense>
            </ErrorBoundary>
          }
        />
        <Route
          element={
            <WorkspaceProvider>
              <Shell />
            </WorkspaceProvider>
          }
        >
          <Route index element={<Home />} />
          <Route path="shared" element={<SharedWithMe />} />
          <Route path="trash" element={<Trash />} />
          <Route path="shares" element={<Shares />} />
          <Route path="settings" element={<Settings />} />
          <Route path="r/:repoId" element={<RepoHome />} />
          <Route path="r/:repoId/d/:docId" element={<DocPage />} />
          <Route path="r/:repoId/t/:tableId" element={<TablePage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </StoreProvider>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route
          path="s/:token/:docId?"
          element={
            <ErrorBoundary>
              <Suspense fallback={<Loading />}>
                <SharePage />
              </Suspense>
            </ErrorBoundary>
          }
        />
        <Route
          path="f/:token"
          element={
            <ErrorBoundary>
              <Suspense fallback={<Loading className="min-h-dvh" />}>
                <FormPage />
              </Suspense>
            </ErrorBoundary>
          }
        />
        <Route path="*" element={<AuthGate />} />
      </Routes>
    </BrowserRouter>
  )
}
