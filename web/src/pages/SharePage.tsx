import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import {
  ApiError,
  formatTime,
  shareApi,
  type PublicDoc,
  type PublicNode,
  type PublicSearchHit,
  type ShareInfo,
} from '../api'
import { copyText, toast } from '../components/dialog'
import {
  IconBack,
  IconCards,
  IconChevron,
  IconClock,
  IconClose,
  IconCopy,
  IconDoc,
  IconForward,
  IconFullWidth,
  IconList,
  IconLock,
  IconMenu,
  IconMoon,
  IconPrinter,
  IconSearch,
  IconSidebarClose,
  IconSidebarOpen,
  IconStandardWidth,
  IconSun,
  Logo,
  NodeIcon,
  RepoMark,
} from '../components/icons'
import Outline, { parseHeadings } from '../components/Outline'
import ShareMarkdownView from '../components/ShareMarkdownView'
import { Crumb, RowIcon } from '../components/page'
import { Crumbs } from '../components/PageHeader'
import { Badge, Button, cn, EmptyState, IconButton, Input, Kbd, Loading, Spinner } from '../components/ui'
import { useWindowed } from '../components/useWindowed'
import { onAppEvent } from '../events'
import { plainExcerpt, setPageMeta } from '../seo'
import { childrenMap, nodeTitle, untitled } from '../store'
import { isDark, onThemeModeChange, setThemeMode, toggleFullWidth, useFullWidth } from '../theme'

const SharedTable = lazy(() => import('../table/SharedTable'))

const reInternalDoc = /^\/r\/[^/]+\/[dt]\/([0-9a-z]+)\/?$/

function PublicSnippet({ text }: { text: string }) {
  const parts = text.replace(/\s+/g, ' ').split(/(\x01[^\x02]*\x02)/)
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('\x01') ? (
          <mark key={i} className="rounded-[3px] bg-accent-soft px-0.5 text-accent">
            {p.slice(1, -1)}
          </mark>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  )
}

function ShareSearchModal({
  token,
  repoName,
  onClose,
}: {
  token: string
  repoName: string
  onClose: () => void
}) {
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<PublicSearchHit[]>([])
  const [loading, setLoading] = useState(false)
  const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const navigate = useNavigate()

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    const query = q.trim()
    if (!query) {
      setHits([])
      setLoading(false)
      return
    }
    setLoading(true)
    let cancelled = false
    const t = window.setTimeout(() => {
      shareApi
        .search(token, query)
        .then((res) => {
          if (cancelled) return
          setHits(res)
          setSel(0)
        })
        .catch(() => !cancelled && setHits([]))
        .finally(() => !cancelled && setLoading(false))
    }, 150)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [token, q])

  const openHit = (h: PublicSearchHit) => {
    onClose()
    const targetNodeId = h.table_id || h.id
    const path = h.record_id
      ? `/s/${token}/${targetNodeId}?record=${encodeURIComponent(h.record_id)}`
      : `/s/${token}/${h.id}`
    navigate(path)
  }

  const safeSel = Math.min(sel, Math.max(0, hits.length - 1))

  return (
    <div
      data-modal
      className="fixed inset-0 z-[200] flex animate-fade justify-center bg-scrim sm:items-start sm:px-4 sm:pt-[10vh]"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`搜索「${repoName}」`}
        className="flex w-full animate-modal flex-col overflow-hidden border border-(--glass-border,var(--border-subtle)) bg-(--glass-bg-strong,color-mix(in_oklab,var(--bg-overlay)_90%,transparent)) pt-(--safe-t) shadow-modal backdrop-blur-xl sm:max-h-[72vh] sm:max-w-[580px] sm:rounded-2xl sm:pt-0"
      >
        <div className="flex h-12.5 shrink-0 items-center gap-2.5 border-b border-line-subtle px-4">
          {loading ? <Spinner size={16} className="text-ink-3" /> : <IconSearch width={16.5} height={16.5} className="shrink-0 text-ink-3" />}
          <input
            ref={inputRef}
            autoFocus
            aria-label={`搜索「${repoName}」`}
            value={q}
            placeholder={`搜索「${repoName}」…`}
            className="h-full min-w-0 flex-1 border-0 bg-transparent text-[14.5px] text-ink outline-none placeholder:text-ink-4"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose()
              else if (e.key === 'ArrowDown') {
                e.preventDefault()
                setSel((i) => Math.min(i + 1, Math.max(0, hits.length - 1)))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setSel((i) => Math.max(i - 1, 0))
              } else if (e.key === 'Enter' && hits[safeSel] && !e.nativeEvent.isComposing) {
                e.preventDefault()
                openHit(hits[safeSel])
              }
            }}
          />
          <Kbd keys={['Esc']} className="max-sm:hidden" />
          <IconButton label="关闭搜索" size="sm" className="sm:hidden" onClick={onClose}>
            <IconClose width={15} height={15} />
          </IconButton>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {!q.trim() ? (
            <div className="px-4 py-8 text-center text-[12px] text-ink-4">输入关键词检索文档与表格记录</div>
          ) : !loading && hits.length === 0 ? (
            <div className="px-4 py-8 text-center text-[12px] text-ink-4">无匹配结果</div>
          ) : (
            hits.map((h, i) => {
              const active = i === safeSel
              const heading = h.record_id
                ? `${nodeTitle(h)} › ${h.record_title?.trim() || '记录详情'}`
                : nodeTitle(h)
              return (
                <button
                  key={h.record_id ? `${h.id}:${h.record_id}` : h.id}
                  type="button"
                  onMouseEnter={() => setSel(i)}
                  onClick={() => openHit(h)}
                  className={cn(
                    'flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors',
                    active ? 'bg-active' : 'hover:bg-hover',
                  )}
                >
                  <NodeIcon icon={h.icon} type={h.type} size={15} className="mt-0.5 shrink-0 text-ink-3" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{heading}</span>
                      <span className="tabular shrink-0 text-[11px] text-ink-4">{formatTime(h.updated_at)}</span>
                    </span>
                    {h.snippet && (
                      <span className="mt-0.5 line-clamp-2 block text-[12px] leading-relaxed text-ink-3">
                        <PublicSnippet text={h.snippet} />
                      </span>
                    )}
                  </span>
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}

export default function SharePage() {
  const { token = '' } = useParams()
  const [info, setInfo] = useState<ShareInfo | null>(null)
  const [state, setState] = useState<'loading' | 'password' | 'error' | 'ready'>('loading')
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      const i = await shareApi.info(token)
      setInfo(i)
      setState('ready')
    } catch (e: any) {
      if (e instanceof ApiError && e.status === 401) {
        setState('password')
        setPageMeta({ title: '受密码保护的分享 - Cairn' })
      } else {
        setError(e.message)
        setState('error')
        setPageMeta({ title: '无法访问分享 - Cairn' })
      }
    }
  }, [token])

  useEffect(() => {
    load()
  }, [load])

  if (state === 'loading') return <Loading className="min-h-dvh" />
  if (state === 'error')
    return (
      <main id="main-content" className="flex min-h-dvh flex-col items-center justify-center gap-2 bg-base p-6 text-center">
        <img src="/favicon.svg" alt="" width="44" height="44" className="mb-2 rounded-xl shadow-card" />
        <h1 className="m-0 text-[18px] font-semibold text-ink">无法访问</h1>
        <p className="m-0 text-[13px] text-ink-3">{error || '链接不存在或已失效'}</p>
      </main>
    )
  if (state === 'password') return <PasswordGate token={token} onDone={load} />
  if (info!.type === 'repo' || info!.has_children || info!.share_subtree) return <SharedRepo token={token} info={info!} />
  if (info!.node_type === 'table')
    return (
      <div className="page share-page table-page">
        <a href="#main-content" className="skip-link">
          跳转到主要内容
        </a>
        <Suspense fallback={<Loading />}>
          <SharedTable token={token} tableId={info!.doc_id!} header={(extra) => <ShareHeader token={token}>{extra}</ShareHeader>} />
        </Suspense>
      </div>
    )
  return (
    <div className="@container flex min-h-dvh flex-col bg-editor">
      <a href="#main-content" className="skip-link">
        跳转到主要内容
      </a>
      <SharedDoc
        token={token}
        docId={info!.doc_id!}
        allowIndexing={Boolean(info!.allow_indexing)}
        isCollection={false}
        header={(extra, onExportPdf) => (
          <ShareHeader token={token} onExportPdf={onExportPdf}>
            {extra}
          </ShareHeader>
        )}
      />
    </div>
  )
}

function ShareHeader({
  children,
  token,
  docId,
  onMenu,
  sidebarCollapsed,
  onExpandSidebar,
  onOpenSearch,
  onExportPdf,
}: {
  children: React.ReactNode
  token: string
  docId?: string
  onMenu?: () => void
  sidebarCollapsed?: boolean
  onExpandSidebar?: () => void
  onOpenSearch?: () => void
  onExportPdf?: () => void
}) {
  const [dark, setDark] = useState(isDark)
  const [copying, setCopying] = useState(false)
  useEffect(() => onThemeModeChange(() => setDark(isDark())), [])

  const copyMd = async () => {
    if (copying) return
    setCopying(true)
    try {
      const md = await shareApi.markdown(token, docId)
      await copyText(md, '已复制 Markdown')
    } catch (e: any) {
      toast(e.message || '复制失败')
    } finally {
      setCopying(false)
    }
  }

  return (
    <header className="glass-bar sticky top-0 z-20 flex h-[calc(var(--header-h)+var(--safe-t))] shrink-0 items-center gap-1 border-b border-line-subtle bg-(--glass-bg,color-mix(in_oklab,var(--bg-editor)_82%,transparent)) px-2 pt-(--safe-t) backdrop-blur-xl backdrop-saturate-180 md:gap-1.5 md:px-4">
      {onMenu && (
        <IconButton tooltipSide="bottom" label="打开目录" className="md:hidden" onClick={onMenu}>
          <IconMenu width={18} height={18} />
        </IconButton>
      )}
      {sidebarCollapsed && onExpandSidebar && (
        <IconButton tooltipSide="bottom" label="展开侧边栏" className="max-md:hidden" onClick={onExpandSidebar}>
          <IconSidebarOpen width={17} height={17} />
        </IconButton>
      )}
      {children}
      {onOpenSearch && (
        <IconButton tooltipSide="bottom" label="全文搜索 (Ctrl+K)" onClick={onOpenSearch}>
          <IconSearch width={15} height={15} />
        </IconButton>
      )}
      <IconButton
        tooltipSide="bottom"
        label={onExportPdf ? '导出 PDF' : '打印 / 导出 PDF'}
        className="max-sm:hidden"
        onClick={() => (onExportPdf ? onExportPdf() : window.print())}
      >
        <IconPrinter width={15} height={15} />
      </IconButton>
      <IconButton tooltipSide="bottom" label="复制 Markdown" disabled={copying} onClick={copyMd}>
        <IconCopy width={15} height={15} />
      </IconButton>
      <IconButton
        tooltipSide="bottom"
        label={dark ? '浅色模式' : '深色模式'}
        onClick={() => {
          const next = isDark() ? 'light' : 'dark'
          setThemeMode(next)
          setDark(next === 'dark')
        }}
      >
        {dark ? <IconSun width={15} height={15} /> : <IconMoon width={15} height={15} />}
      </IconButton>
    </header>
  )
}

function PasswordGate({ token, onDone }: { token: string; onDone: () => void }) {
  const [pw, setPw] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <main id="main-content" className="relative flex min-h-dvh items-center justify-center bg-base p-4">
      <form
        aria-label="输入分享访问密码"
        className="relative flex w-full max-w-[350px] animate-rise flex-col items-center rounded-xl border border-line-subtle bg-surface px-6 py-8 shadow-card"
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          setErr('')
          try {
            await shareApi.auth(token, pw)
            onDone()
          } catch (e: any) {
            setErr(e.message)
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="grid size-14 place-items-center rounded-2xl border border-line-subtle bg-inset text-accent">
          <IconLock width={24} height={24} />
        </div>
        <h1 className="mt-4 mb-5 text-[18px] font-semibold text-ink">输入访问密码</h1>
        <Input
          type="password"
          autoFocus
          autoComplete="off"
          placeholder="访问密码"
          aria-label="访问密码"
          className="h-11 text-[14px] md:h-10"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
        />
        {err && (
          <div role="alert" className="mt-2.5 w-full rounded-md bg-[color-mix(in_oklab,var(--danger)_10%,transparent)] px-3 py-1.5 text-[12.5px] text-danger">
            {err}
          </div>
        )}
        <Button type="submit" variant="primary" size="lg" block loading={busy} disabled={!pw} className="mt-3.5">
          {busy ? '验证中…' : '访问'}
        </Button>
      </form>
    </main>
  )
}

interface AdjacentLink {
  id: string
  title: string
}

function SharedDoc({
  token,
  docId,
  repoHomeTitle,
  allowIndexing,
  isCollection,
  childNodes,
  kids,
  prevDoc,
  nextDoc,
  header,
  onInternalLink,
}: {
  token: string
  docId: string
  repoHomeTitle?: string
  allowIndexing?: boolean
  isCollection?: boolean
  childNodes?: PublicNode[]
  kids?: Map<string | null, PublicNode[]>
  prevDoc?: AdjacentLink | null
  nextDoc?: AdjacentLink | null
  header: (extra: React.ReactNode, onExportPdf?: () => void) => React.ReactNode
  onInternalLink?: (docId: string) => boolean
}) {
  const [doc, setDoc] = useState<PublicDoc | null>(null)
  const [error, setError] = useState('')
  const [outlineOpen, setOutlineOpen] = useState(false)
  const fullWidth = useFullWidth()

  useEffect(() => {
    setDoc(null)
    setError('')
    shareApi
      .doc(token, docId)
      .then((d) => {
        setDoc(d)
        const title = untitled(d.title)
        const path = isCollection ? `/s/${token}/${docId}` : `/s/${token}`
        setPageMeta({
          title: repoHomeTitle ? `${title} · ${repoHomeTitle} - Cairn` : `${title} - Cairn`,
          description: plainExcerpt(d.markdown) || `${title} — Cairn 分享文档。`,
          robots: allowIndexing ? 'index, follow' : 'noindex, nofollow',
          canonical: `${location.origin}${path}`,
          markdownAlternate: `${path}.md`,
        })
      })
      .catch((e) => setError(e.message))
    window.scrollTo(0, 0)
  }, [token, docId, repoHomeTitle, allowIndexing, isCollection])

  const headings = useMemo(() => (doc ? parseHeadings(doc.markdown) : []), [doc])

  const onClick = (e: MouseEvent) => {
    const a = (e.target as Element).closest?.('a')
    if (!a || !onInternalLink) return
    const href = a.getAttribute('href') || ''
    let u: URL
    try {
      u = new URL(href, location.href)
    } catch {
      return
    }
    const m = u.origin === location.origin && reInternalDoc.exec(u.pathname)
    if (m && onInternalLink(m[1])) e.preventDefault()
  }

  const hasChildren = Boolean(childNodes && childNodes.length > 0)
  const isEmptyDoc = Boolean(doc && !doc.markdown.trim())

  const exportPdf = doc
    ? () => {
        void import('../components/PdfExportDialog').then((m) =>
          m.openPdfExportDialog({
            title: untitled(doc.title),
            markdown: doc.markdown,
            icon: doc.icon,
            tags: doc.tags,
            updatedAt: doc.updated_at,
            shareToken: token,
          }),
        )
      }
    : undefined

  return (
    <>
      {header(
        <>
          <Crumbs>
            {repoHomeTitle && <Crumb to={`/s/${token}`}>{repoHomeTitle}</Crumb>}
            <Crumb current={Boolean(repoHomeTitle)}>{doc ? untitled(doc.title) : ''}</Crumb>
          </Crumbs>
          {headings.length > 0 && (
            <IconButton tooltipSide="bottom" label="文档大纲" active={outlineOpen} onClick={() => setOutlineOpen((v) => !v)}>
              <IconList width={15.5} height={15.5} />
            </IconButton>
          )}
          <IconButton
            tooltipSide="bottom"
            label={fullWidth ? '切换为标准宽度' : '切换为全宽显示'}
            className="max-sm:hidden"
            active={fullWidth}
            onClick={toggleFullWidth}
          >
            {fullWidth ? <IconStandardWidth width={15} height={15} /> : <IconFullWidth width={15} height={15} />}
          </IconButton>
        </>,
        exportPdf,
      )}
      {error ? (
        <main id="main-content">
          <EmptyState title="打不开这篇文档">{error}</EmptyState>
        </main>
      ) : !doc ? (
        <main id="main-content">
          <Loading />
        </main>
      ) : (
        <div className="flex flex-1 items-start">
          <main id="main-content" className="doc-main min-w-0 flex-1" onClickCapture={onClick}>
            <article className="mx-auto w-full max-w-[calc(var(--prose-width)+128px)] animate-rise px-5 pt-8 pb-24 @2xl:px-10 @2xl:pt-11 @4xl:px-16 @4xl:pt-13">
              {doc.icon && (
                <div className="mb-3.5 inline-flex size-12 items-center justify-center rounded-2xl border border-line-subtle bg-surface/85 shadow-2xs">
                  <NodeIcon icon={doc.icon} type="doc" size={28} />
                </div>
              )}
              <h1
                className="mt-0 mb-3 text-[30px] leading-[1.18] font-bold tracking-[-0.028em] text-ink md:text-[40px]"
                style={{ fontFamily: 'var(--prose-font)' }}
              >
                {untitled(doc.title)}
              </h1>
              <div className="mb-8 flex flex-wrap items-center gap-2 text-[11.5px] text-ink-4">
                <span className="inline-flex items-center gap-1 rounded-full bg-inset/80 px-2.5 py-0.5 text-ink-3">
                  <IconClock width={11.5} height={11.5} className="text-ink-4" />
                  <time className="tabular" dateTime={new Date(doc.updated_at).toISOString()}>
                    {formatTime(doc.updated_at)}
                  </time>
                </span>
                {(doc.tags ?? []).map((t) => (
                  <span key={t} className="rounded-full bg-accent-softer px-2.5 py-0.5 text-[11.5px] font-medium text-accent">
                    #{t}
                  </span>
                ))}
              </div>
              {(!isEmptyDoc || !hasChildren) && <ShareMarkdownView key={doc.id} markdown={doc.markdown} shareToken={token} />}

              {hasChildren && (
                <section
                  aria-label="子页面目录"
                  className={cn('qj-no-print', isEmptyDoc ? 'mt-2' : 'mt-14 border-t border-line-subtle pt-5')}
                >
                  <div className="mb-2.5 flex items-center gap-1.5">
                    <IconCards width={13.5} height={13.5} className="shrink-0 text-ink-4" />
                    <span className="tabular rounded-full bg-active px-1.5 py-px text-[11px] font-medium text-ink-3">{childNodes!.length}</span>
                  </div>
                  <div className="grid gap-2.5 @xl:grid-cols-2">
                    {childNodes!.map((child) => {
                      const subCount = (kids?.get(child.id) ?? []).length
                      return (
                        <Link
                          key={child.id}
                          to={`/s/${token}/${child.id}`}
                          className="group flex items-center gap-3 rounded-xl border border-line-subtle bg-surface px-3.5 py-3 transition-[border-color,background-color,box-shadow] duration-(--dur-fast) hover:border-line hover:bg-hover hover:shadow-card"
                        >
                          <RowIcon accent={child.type === 'table'}>
                            <NodeIcon icon={child.icon} type={child.type} />
                          </RowIcon>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[13.5px] font-medium text-ink group-hover:text-accent">{nodeTitle(child)}</div>
                            <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-ink-4">
                              {child.type === 'table' && <Badge tone="accent">表格</Badge>}
                              {subCount > 0 && <span className="tabular">{subCount}</span>}
                              <span className="tabular">{formatTime(child.updated_at)}</span>
                            </div>
                          </div>
                          <IconForward width={13} height={13} className="shrink-0 text-ink-4 opacity-0 transition-opacity group-hover:opacity-80" />
                        </Link>
                      )
                    })}
                  </div>
                </section>
              )}

              {(prevDoc || nextDoc) && (
                <nav aria-label="上下篇文档导航" className="qj-no-print mt-14 grid gap-2.5 border-t border-line-subtle pt-5 sm:grid-cols-2">
                  {prevDoc ? (
                    <Link
                      to={`/s/${token}/${prevDoc.id}`}
                      aria-label={`上一篇：${prevDoc.title}`}
                      className="group flex items-center gap-3 rounded-xl border border-line-subtle bg-surface/75 px-3.5 py-3 transition-[border-color,background-color,box-shadow] hover:border-line hover:bg-hover hover:shadow-card"
                    >
                      <IconBack width={15} height={15} className="shrink-0 text-ink-4 transition-transform group-hover:-translate-x-0.5 group-hover:text-accent" />
                      <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink group-hover:text-accent">{prevDoc.title}</span>
                    </Link>
                  ) : (
                    <div className="max-sm:hidden" />
                  )}
                  {nextDoc && (
                    <Link
                      to={`/s/${token}/${nextDoc.id}`}
                      aria-label={`下一篇：${nextDoc.title}`}
                      className="group flex items-center justify-end gap-3 rounded-xl border border-line-subtle bg-surface/75 px-3.5 py-3 text-right transition-[border-color,background-color,box-shadow] hover:border-line hover:bg-hover hover:shadow-card"
                    >
                      <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink group-hover:text-accent">{nextDoc.title}</span>
                      <IconForward width={15} height={15} className="shrink-0 text-ink-4 transition-transform group-hover:translate-x-0.5 group-hover:text-accent" />
                    </Link>
                  )}
                </nav>
              )}
            </article>
          </main>
          <Outline headings={headings} open={outlineOpen} onClose={() => setOutlineOpen(false)} />
        </div>
      )}
    </>
  )
}

function SharedRepo({ token, info }: { token: string; info: ShareInfo }) {
  const { docId: paramDocId } = useParams()
  const navigate = useNavigate()
  const [nodes, setNodes] = useState<PublicNode[] | null>(null)
  const [homeDoc, setHomeDoc] = useState<PublicDoc | null>(null)
  const [error, setError] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [tocCollapsed, setTocCollapsed] = useState<Set<string>>(new Set())
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [filter, setFilter] = useState('')

  useEffect(() => {
    shareApi
      .tree(token)
      .then(setNodes)
      .catch((e) => setError(e.message))
  }, [token])

  useEffect(() => {
    const homeId = info.home_doc_id || info.repo?.home_doc_id
    if (!homeId) {
      setHomeDoc(null)
      return
    }
    let alive = true
    shareApi
      .doc(token, homeId)
      .then((d) => {
        if (alive) setHomeDoc(d)
      })
      .catch(() => {
        if (alive) setHomeDoc(null)
      })
    return () => {
      alive = false
    }
  }, [token, info.home_doc_id, info.repo?.home_doc_id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const repoName = info.repo?.name ?? (info.title || (info.type === 'repo' ? '未命名知识库' : '无标题文档'))
  const allowIndexing = Boolean(info.allow_indexing)

  const kids = useMemo(() => childrenMap(nodes ?? []), [nodes])
  const byId = useMemo(() => new Map((nodes ?? []).map((n) => [n.id, n])), [nodes])
  const ids = useMemo(() => new Set((nodes ?? []).map((n) => n.id)), [nodes])
  const hasAnyNested = useMemo(() => (nodes ?? []).some((n) => n.parent_id !== null), [nodes])
  const base = `/s/${token}`
  const rootNodeId = info.type === 'node' ? info.doc_id : undefined
  const effectiveDocId = paramDocId ?? rootNodeId
  const isRootTarget = Boolean(rootNodeId && effectiveDocId === rootNodeId && !ids.has(rootNodeId))
  const current = isRootTarget
    ? ({ id: rootNodeId!, parent_id: null, type: info.node_type === 'table' ? 'table' : 'doc', title: repoName, sort: 0, updated_at: 0 } as PublicNode)
    : effectiveDocId
      ? nodes?.find((n) => n.id === effectiveDocId)
      : undefined

  useEffect(() => {
    setSidebarOpen(false)
    if (!effectiveDocId) {
      setPageMeta({
        title: `${repoName} - Cairn`,
        description: info.repo?.description || `${repoName} — Cairn 分享目录。`,
        robots: allowIndexing ? 'index, follow' : 'noindex, nofollow',
        canonical: `${location.origin}/s/${token}`,
        markdownAlternate: `/s/${token}.md`,
      })
    }
  }, [effectiveDocId, repoName, info.repo?.description, allowIndexing, token])

  useEffect(() => {
    import('../table/embed').then((m) =>
      m.setEmbedSource(
        (id, viewId) => shareApi.table(token, id, viewId),
        (t, view) => (ids.has(t.id) ? `${base}/${t.id}?view=${view}` : null),
      ),
    )
    return onAppEvent('qj-nav', (path) => navigate(path))
  }, [token, ids, base, navigate])

  const toggle = (id: string) => {
    const s = new Set(collapsed)
    if (s.has(id)) s.delete(id)
    else s.add(id)
    setCollapsed(s)
  }

  const toggleToc = (id: string) => {
    setTocCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const trimmedFilter = filter.trim().toLowerCase()
  const flatten = (skip: (id: string) => boolean, filterSet?: Set<string> | null) => {
    const out: { n: PublicNode; depth: number }[] = []
    const walk = (parent: string | null, depth: number) => {
      for (const n of kids.get(parent) ?? []) {
        if (filterSet && !filterSet.has(n.id)) continue
        out.push({ n, depth })
        if (!skip(n.id)) walk(n.id, depth + 1)
      }
    }
    walk(null, 0)
    return out
  }

  const treeRows = useMemo(() => {
    if (!trimmedFilter) return flatten((id) => collapsed.has(id))
    const keep = new Set<string>()
    for (const n of nodes ?? []) {
      if (nodeTitle(n).toLowerCase().includes(trimmedFilter)) {
        let cur: PublicNode | undefined = n
        while (cur) {
          keep.add(cur.id)
          cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
        }
      }
    }
    return flatten(() => false, keep)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kids, collapsed, trimmedFilter, nodes, byId])

  const allRows = useMemo(() => flatten(() => false), [kids]) // eslint-disable-line react-hooks/exhaustive-deps
  const tocRows = useMemo(() => flatten((id) => tocCollapsed.has(id)), [kids, tocCollapsed]) // eslint-disable-line react-hooks/exhaustive-deps
  const readableSeq = useMemo(
    () => allRows.map((r) => ({ id: r.n.id, title: nodeTitle(r.n) })),
    [allRows],
  )
  const curSeqIdx = effectiveDocId ? readableSeq.findIndex((x) => x.id === effectiveDocId) : -1
  const prevDoc = curSeqIdx > 0 ? readableSeq[curSeqIdx - 1] : null
  const nextDoc = curSeqIdx >= 0 && curSeqIdx < readableSeq.length - 1 ? readableSeq[curSeqIdx + 1] : null

  const treeWin = useWindowed<HTMLDivElement>(treeRows.length, 33)
  const tocWin = useWindowed<HTMLDivElement>(tocRows.length, 46)

  const renderTreeRow = ({ n, depth }: { n: PublicNode; depth: number }) => {
    const children = kids.get(n.id) ?? []
    const open = Boolean(trimmedFilter) || !collapsed.has(n.id)
    const active = n.id === effectiveDocId
    return (
      <div
        key={n.id}
        data-row
        role="treeitem"
        tabIndex={0}
        aria-level={depth + 1}
        aria-expanded={children.length > 0 ? open : undefined}
        aria-selected={active}
        className={cn(
          'mb-px flex h-8 cursor-pointer items-center gap-1 rounded-md pr-1 text-[13px] transition-colors duration-(--dur-fast) outline-none select-none focus-visible:ring-2 focus-visible:ring-accent-ring touch:h-10',
          active ? 'bg-active font-medium text-ink' : 'text-ink-2 hover:bg-hover hover:text-ink',
        )}
        style={{ paddingLeft: 6 + depth * 16 }}
        onClick={() => navigate(`${base}/${n.id}`)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            navigate(`${base}/${n.id}`)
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
            'grid size-5 shrink-0 place-items-center rounded-[4px] text-ink-4 transition-transform duration-(--dur-fast) hover:bg-active',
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
        <NodeIcon icon={n.icon} type={n.type} size={15} className={cn('shrink-0', active ? 'text-ink' : 'text-ink-3')} />
        <span className="min-w-0 flex-1 truncate pl-1">{nodeTitle(n)}</span>
      </div>
    )
  }

  const renderTocRow = ({ n, depth }: { n: PublicNode; depth: number }) => {
    const childCount = (kids.get(n.id) ?? []).length
    const isOpen = !tocCollapsed.has(n.id)
    return (
      <div
        key={n.id}
        data-row
        className="group flex h-[46px] items-center gap-1.5 border-b border-line-subtle pr-4 text-[13px] text-ink transition-colors last:border-b-0 hover:bg-hover"
        style={{ paddingLeft: (hasAnyNested ? 10 : 16) + depth * 22 }}
      >
        {hasAnyNested && (
          <button
            type="button"
            aria-label={isOpen ? '折叠子页面' : '展开子页面'}
            className={cn(
              'grid size-6 shrink-0 place-items-center rounded-md text-ink-4 transition-[transform,background-color,color] duration-(--dur-fast) hover:bg-active hover:text-ink-2',
              isOpen && 'rotate-90',
              childCount === 0 && 'invisible',
            )}
            onClick={() => toggleToc(n.id)}
          >
            <IconChevron width={14} height={14} />
          </button>
        )}
        <Link to={`${base}/${n.id}`} className="flex min-w-0 flex-1 items-center gap-3 self-stretch">
          <NodeIcon icon={n.icon} type={n.type} size={15} className="shrink-0 text-ink-3" />
          <span className="min-w-0 flex-1 truncate font-medium group-hover:text-accent">{nodeTitle(n)}</span>
          {childCount > 0 && (
            <span className="tabular shrink-0 rounded-full bg-inset px-2 py-0.5 text-[11px] font-normal text-ink-3 max-sm:hidden">
              {childCount} 项
            </span>
          )}
          {n.type === 'table' && (
            <Badge tone="accent" className="max-sm:hidden">
              表格
            </Badge>
          )}
          <span className="tabular shrink-0 text-[11.5px] text-ink-4">{formatTime(n.updated_at)}</span>
        </Link>
      </div>
    )
  }

  const header = (extra: React.ReactNode, onExportPdf?: () => void) => (
    <ShareHeader
      token={token}
      docId={effectiveDocId}
      onMenu={() => setSidebarOpen(true)}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={() => setSidebarCollapsed(false)}
      onOpenSearch={() => setSearchOpen(true)}
      onExportPdf={onExportPdf}
    >
      {extra}
    </ShareHeader>
  )

  return (
    <div className="share-shell flex min-h-dvh bg-editor">
      <a href="#main-content" className="skip-link">
        跳转到主要内容
      </a>
      <aside
        aria-label="分享目录导航"
        className={cn(
          'fixed inset-y-0 left-0 z-30 flex w-(--side-w) flex-col border-r border-line-subtle bg-sunken pt-(--safe-t)',
          'transition-transform duration-(--dur-base) ease-out',
          'max-md:w-[min(300px,84vw)] max-md:-translate-x-full',
          sidebarOpen && 'max-md:translate-x-0 max-md:shadow-modal',
          sidebarCollapsed && 'md:-translate-x-full',
        )}
      >
        <div className="flex h-12 shrink-0 items-center justify-between gap-1 px-3">
          <Link to={base} className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-[13.5px] font-semibold text-ink transition-colors hover:bg-hover">
            <RepoMark repo={{ id: token, name: repoName }} size={20} />
            <span className="truncate">{repoName}</span>
          </Link>
          <IconButton label="收起侧边栏" size="sm" className="max-md:hidden" onClick={() => setSidebarCollapsed(true)}>
            <IconSidebarClose width={15} height={15} />
          </IconButton>
        </div>

        <button
          type="button"
          onClick={() => setSearchOpen(true)}
          className="mx-2.5 mb-2 flex h-8 shrink-0 items-center gap-2 rounded-lg border border-line-subtle bg-[color-mix(in_oklab,var(--bg-surface)_76%,transparent)] px-2.5 text-[12px] text-ink-3 transition-colors hover:border-line hover:bg-surface hover:text-ink"
        >
          <IconSearch width={13} height={13} className="shrink-0 text-ink-4" />
          <span className="flex-1 text-left">全文搜索…</span>
          <Kbd keys={['Ctrl', 'K']} className="max-md:hidden" />
        </button>

        {(nodes?.length ?? 0) > 5 && (
          <div className="mx-2.5 mb-2 flex h-7.5 shrink-0 items-center gap-1.5 rounded-md border border-line-subtle bg-[color-mix(in_oklab,var(--bg-surface)_65%,transparent)] px-2 text-[12px] focus-within:border-line-strong focus-within:bg-surface">
            <IconDoc width={12} height={12} className="shrink-0 text-ink-4" />
            <input
              value={filter}
              aria-label="筛选分享目录"
              placeholder="筛选目录…"
              className="min-w-0 flex-1 border-0 bg-transparent text-[12px] text-ink outline-none placeholder:text-ink-4 focus-visible:outline-none"
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && setFilter('')}
            />
            {filter && (
              <button type="button" aria-label="清空筛选" className="text-ink-4 hover:text-ink" onClick={() => setFilter('')}>
                <IconClose width={11} height={11} />
              </button>
            )}
          </div>
        )}

        <div role="tree" aria-label={`${repoName}目录树`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2">
          <div ref={treeWin.listRef}>
            <div style={{ height: treeWin.before }} />
            {treeRows.slice(treeWin.start, treeWin.end).map(renderTreeRow)}
            <div style={{ height: treeWin.after }} />
          </div>
          {nodes?.length === 0 && <div className="px-3 py-6 text-center text-[12.5px] text-ink-3">暂无文档</div>}
          {(nodes?.length ?? 0) > 0 && trimmedFilter && treeRows.length === 0 && (
            <div className="px-3 py-6 text-center text-[12px] text-ink-4">没有匹配的文档</div>
          )}
        </div>
        <div className="flex h-10 shrink-0 items-center justify-center gap-1.5 border-t border-line-subtle pb-(--safe-b) text-[11.5px] text-ink-4">
          <Logo size={14} className="rounded-[4px]" /> Cairn · 只读
        </div>
      </aside>
      <div className={cn('fixed inset-0 z-[25] hidden animate-fade bg-scrim md:hidden', sidebarOpen && 'block')} onClick={() => setSidebarOpen(false)} />
      <div className={cn('qj-app-main @container flex min-w-0 flex-1 flex-col transition-[margin] duration-(--dur-base) ease-out', !sidebarCollapsed && 'md:ml-(--side-w)')}>
        {effectiveDocId ? (
          !isRootTarget && ids.size > 0 && !ids.has(effectiveDocId) ? (
            <>
              {header(null)}
              <main id="main-content">
                <EmptyState title="文档不存在" />
              </main>
            </>
          ) : current?.type === 'table' ? (
            <div className="table-page">
              <Suspense fallback={<Loading />}>
                <SharedTable key={effectiveDocId} token={token} tableId={effectiveDocId} header={header} />
              </Suspense>
            </div>
          ) : (
            <SharedDoc
              token={token}
              docId={effectiveDocId}
              repoHomeTitle={paramDocId ? repoName : undefined}
              allowIndexing={allowIndexing}
              isCollection={Boolean(paramDocId)}
              childNodes={isRootTarget ? (kids.get(null) ?? []) : (kids.get(effectiveDocId) ?? [])}
              kids={kids}
              prevDoc={prevDoc}
              nextDoc={nextDoc}
              header={header}
              onInternalLink={(id) => {
                if (id === rootNodeId) {
                  navigate(base)
                  return true
                }
                if (!ids.has(id)) return false
                navigate(`${base}/${id}`)
                return true
              }}
            />
          )
        ) : (
          <div className="min-h-dvh bg-base">
            {header(
              <Crumbs>
                <Crumb>{repoName}</Crumb>
              </Crumbs>,
            )}
            <main id="main-content" className="mx-auto w-full max-w-[940px] animate-rise px-4 pt-6 pb-24 md:px-8 md:pt-10">
              <section className="rounded-2xl border border-line-subtle bg-surface p-5 shadow-card md:p-6">
                <div className="flex items-center gap-4">
                  <RepoMark repo={{ id: token, name: repoName }} size={54} className="shadow-sm" />
                  <div className="min-w-0 flex-1">
                    <h1 className="m-0 truncate text-[22px] leading-tight font-semibold tracking-[-0.015em] text-ink md:text-[25px]">{repoName}</h1>
                    {info.repo?.description && <p className="mt-1 mb-0 text-[13px] leading-relaxed text-ink-2">{info.repo.description}</p>}
                  </div>
                </div>
              </section>

              {homeDoc && (
                <section aria-label="知识库导读首页" className="mt-8 rounded-2xl border border-line-subtle bg-surface p-5 shadow-card md:p-8">
                  <div className="mb-4 flex items-center justify-between gap-2 border-b border-line-subtle pb-3">
                    <div className="flex items-center gap-2">
                      <NodeIcon icon={homeDoc.icon} type="doc" size={16} className="text-accent" />
                      <h2 className="m-0 text-[15px] font-semibold text-ink">{untitled(homeDoc.title)}</h2>
                    </div>
                    <Link to={`${base}/${homeDoc.id}`} className="text-[12px] text-accent hover:underline">
                      单独打开 →
                    </Link>
                  </div>
                  <ShareMarkdownView markdown={homeDoc.markdown} shareToken={token} />
                </section>
              )}

              <h2 className="mt-8 mb-3 text-[13.5px] font-semibold text-ink">目录</h2>
              {error && <EmptyState title="目录加载失败">{error}</EmptyState>}
              <div className="overflow-hidden rounded-xl border border-line-subtle bg-surface shadow-card" ref={tocWin.listRef}>
                <div style={{ height: tocWin.before }} />
                {tocRows.slice(tocWin.start, tocWin.end).map(renderTocRow)}
                <div style={{ height: tocWin.after }} />
                {nodes?.length === 0 && <EmptyState title="暂无文档" className="py-12" />}
              </div>
            </main>
          </div>
        )}
      </div>

      {searchOpen && <ShareSearchModal token={token} repoName={repoName} onClose={() => setSearchOpen(false)} />}
    </div>
  )
}
