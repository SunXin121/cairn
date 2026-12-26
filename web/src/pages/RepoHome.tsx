import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { api, formatTime, nodePath, type Doc, type NodeType, type Repo, type TreeNode } from '../api'
import { openMenu, toast } from '../components/dialog'
import {
  IconChevron,
  IconClose,
  IconDoc,
  IconDocPlus,
  IconEdit,
  IconHome,
  IconList,
  IconMore,
  IconPlus,
  IconSearch,
  IconShare,
  IconSparkles,
  IconSplit,
  IconStar,
  IconTable,
  IconUpload,
  IconUsers,
  NodeIcon,
  RepoMark,
} from '../components/icons'
import { pickImport, runImport } from '../components/ImportDialog'
import { Crumb, PageBody, RowIcon, Section } from '../components/page'
import PageHeader, { Crumbs } from '../components/PageHeader'
import { repoMenu } from '../components/RepoDialog'
import { openNodeMembersDialog } from '../components/NodeMembersDialog'
import { openRepoMembersDialog, repoCollabBadge } from '../components/RepoMembersDialog'
import { openShareDialog } from '../components/ShareDialog'
import { openTemplateDialog } from '../components/TemplateDialog'
import { Badge, Button, cn, EmptyState, IconButton, Loading } from '../components/ui'
import { useWindowed } from '../components/useWindowed'
import { emitAppEvent } from '../events'
import { setPageMeta } from '../seo'
import { nodeTitle, useStore } from '../store'

const ShareMarkdownView = lazy(() => import('../components/ShareMarkdownView'))
const EMPTY_NODES: TreeNode[] = []
const EMPTY_BY_ID = new Map<string, TreeNode>()
const EMPTY_KIDS = new Map<string | null, TreeNode[]>()

export default function RepoHome({ repoIdOverride }: { repoIdOverride?: string } = {}) {
  const params = useParams() as { repoId?: string }
  const repoId = repoIdOverride ?? params.repoId ?? ''
  const { tree, treeRepoId, treeById, treeChildrenMap, loadTree, loadRepos, repos, pinnedIds } = useStore()
  const [repo, setRepo] = useState<Repo | null>(null)
  const [homeDoc, setHomeDoc] = useState<Doc | null>(null)
  const [filter, setFilter] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const listed = repos.find((r) => r.id === repoId)
  useEffect(() => {
    if (listed) setRepo((r) => (r && r.id === listed.id ? { ...r, ...listed } : r))
  }, [listed])
  const [error, setError] = useState('')
  const navigate = useNavigate()

  const reload = () =>
    api
      .repo(repoId)
      .then(setRepo)
      .catch((e) => setError(e.message))
  useEffect(() => {
    setRepo(null)
    setHomeDoc(null)
    setFilter('')
    setCollapsed(new Set())
    reload()
    if (treeRepoId !== repoId) loadTree(repoId).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoId])

  useEffect(() => {
    const homeId = repo?.home_doc_id
    if (!homeId) {
      setHomeDoc(null)
      return
    }
    let alive = true
    api
      .doc(homeId)
      .then((d) => {
        if (alive) setHomeDoc(d)
      })
      .catch(() => {
        if (alive) setHomeDoc(null)
      })
    return () => {
      alive = false
    }
  }, [repo?.home_doc_id])

  useEffect(() => {
    if (repo) setPageMeta({ title: `${repo.name} - Cairn`, description: repo.description })
  }, [repo])

  const nodes = treeRepoId === repoId ? tree : EMPTY_NODES
  const kids = treeRepoId === repoId ? treeChildrenMap : EMPTY_KIDS
  const byId = treeRepoId === repoId ? treeById : EMPTY_BY_ID
  const { hasAnyNested, docCount, tableCount } = useMemo(() => {
    let nested = false
    let docs = 0
    let tables = 0
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      if (n.parent_id !== null) nested = true
      if (n.type === 'table') tables++
      else docs++
    }
    return { hasAnyNested: nested, docCount: docs, tableCount: tables }
  }, [nodes])

  const createIn = async (parentId: string | null, type: NodeType) => {
    const title = type === 'table' ? '未命名表格' : ''
    const n = await api.createNode(repoId, parentId, type, title)
    await loadTree(repoId)
    loadRepos().catch(() => {})
    navigate(nodePath(n))
  }

  const newDoc = () => createIn(null, 'doc')
  const newTable = () => createIn(null, 'table')

  const setAsHomeDoc = async (docId: string) => {
    try {
      const updated = await api.updateRepo(repoId, { home_doc_id: docId })
      setRepo(updated)
      await loadRepos()
      toast(docId ? '已更新知识库导读首页' : '已取消导读首页')
    } catch (e: any) {
      toast(e.message)
    }
  }

  const importFrom = async (folder: boolean) => {
    const picked = await pickImport(folder)
    if (!picked) return
    const res = await runImport(repoId, null, picked)
    if (!res) return
    await loadTree(repoId)
    loadRepos().catch(() => {})
    reload()
    if (res.docs === 1 && res.first) navigate(nodePath(res.first))
  }

  const toggleExpand = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const trimmed = filter.trim().toLowerCase()
  const flat = useMemo(() => {
    const keep = trimmed ? new Set<string>() : null
    if (keep) {
      for (const n of nodes) {
        const matchTitle = nodeTitle(n).toLowerCase().includes(trimmed)
        const matchTag = (n.tags ?? []).some((t) => `#${t.toLowerCase()}`.includes(trimmed))
        if (matchTitle || matchTag) {
          let cur: TreeNode | undefined = n
          while (cur) {
            keep.add(cur.id)
            cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
          }
        }
      }
    }
    const out: { n: TreeNode; depth: number }[] = []
    const walk = (parent: string | null, depth: number) => {
      for (const n of kids.get(parent) ?? []) {
        if (keep && !keep.has(n.id)) continue
        out.push({ n, depth })
        if (keep || !collapsed.has(n.id)) walk(n.id, depth + 1)
      }
    }
    walk(null, 0)
    return out
  }, [kids, nodes, byId, trimmed, collapsed])

  const win = useWindowed<HTMLDivElement>(flat.length, 46)
  const isViewer = repo?.role === 'viewer'
  const collab = repoCollabBadge(repo)
  const writableRepos = useMemo(() => repos.filter((r) => r.role !== 'viewer'), [repos])

  const renderRow = ({ n, depth }: { n: TreeNode; depth: number }) => {
    const childCount = (kids.get(n.id) ?? []).length
    const isOpen = Boolean(trimmed) || !collapsed.has(n.id)
    const pinned = pinnedIds.has(n.id)
    const isHome = repo?.home_doc_id === n.id
    return (
      <div
        key={n.id}
        data-row
        className="group flex h-[46px] items-center gap-1.5 border-b border-line-subtle pr-3 text-[13px] text-ink transition-colors duration-(--dur-fast) last:border-b-0 hover:bg-hover"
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
            onClick={() => toggleExpand(n.id)}
          >
            <IconChevron width={14} height={14} />
          </button>
        )}
        <Link
          to={nodePath(n)}
          onClick={(e) => {
            if (e.altKey) {
              e.preventDefault()
              emitAppEvent('qj-split-open', nodePath(n))
            }
          }}
          className="flex min-w-0 flex-1 items-center gap-3 self-stretch pr-2"
        >
          <RowIcon accent={n.type === 'table'}>
            <NodeIcon icon={n.icon} type={n.type} />
          </RowIcon>
          <span className="min-w-0 flex-1 truncate font-medium group-hover:text-accent">{nodeTitle(n)}</span>
          {isHome && (
            <Badge tone="accent" className="max-sm:hidden">
              导读首页
            </Badge>
          )}
          {(n.tags ?? []).slice(0, 2).map((t) => (
            <span key={t} className="shrink-0 rounded-full bg-accent-softer px-2 py-0.5 text-[11px] text-accent max-md:hidden">
              #{t}
            </span>
          ))}
          {pinned && <IconStar width={12} height={12} fill="currentColor" className="shrink-0 text-warning opacity-85" />}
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
        {!isViewer && (
          <IconButton
            label="操作"
            size="sm"
            className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 touch:opacity-100"
            onClick={(e) => {
              e.stopPropagation()
              openMenu(
                e.currentTarget,
                [
                  { label: '在右侧分屏打开', icon: <IconSplit />, onClick: () => emitAppEvent('qj-split-open', nodePath(n)) },
                  { label: '新建子文档', icon: <IconDocPlus />, divider: true, onClick: () => createIn(n.id, 'doc') },
                  { label: '新建子多维表格', icon: <IconTable />, onClick: () => createIn(n.id, 'table') },
                  {
                    label: n.member_count && n.member_count > 0 ? `页面协作成员 (${n.member_count})` : '页面协作成员',
                    icon: <IconUsers />,
                    divider: true,
                    onClick: () =>
                      openNodeMembersDialog(
                        { id: n.id, repo_id: repoId, type: n.type, title: n.title, repo_accessible: true },
                        { onChanged: () => void loadTree(repoId) },
                      ),
                  },
                  {
                    label: isHome ? '取消设为导读首页' : '设为知识库导读首页',
                    icon: <IconHome />,
                    hidden: n.type !== 'doc',
                    onClick: () => setAsHomeDoc(isHome ? '' : n.id),
                  },
                ],
                { align: 'right', width: 184 },
              )
            }}
          >
            <IconPlus width={14} height={14} />
          </IconButton>
        )}
      </div>
    )
  }

  if (error)
    return (
      <div className="min-h-full bg-base">
        <PageHeader />
        <PageBody>
          <EmptyState title="打不开这个知识库">{error}</EmptyState>
        </PageBody>
      </div>
    )

  const refreshRepoAndList = () => {
    reload()
    loadRepos()
  }

  return (
    <div className="min-h-full bg-base">
      <PageHeader>
        <Crumbs>
          <Crumb to="/">首页</Crumb>
          <Crumb current>{repo?.name}</Crumb>
          {collab && <Badge tone={collab.isViewer ? 'neutral' : 'accent'}>{collab.label}</Badge>}
        </Crumbs>
        {repo && (
          <>
            <IconButton
              label="协作成员"
              className="max-sm:hidden"
              onClick={() => openRepoMembersDialog(repo, refreshRepoAndList)}
            >
              <IconUsers width={16} height={16} />
            </IconButton>
            {!isViewer && (
              <IconButton
                label="分享知识库"
                className="max-sm:hidden"
                onClick={() => openShareDialog({ target_type: 'repo', target_id: repo.id, title: repo.name })}
              >
                <IconShare width={16} height={16} />
              </IconButton>
            )}
            <IconButton
              label="知识库设置"
              onClick={(e) =>
                repoMenu(
                  e.currentTarget,
                  repo,
                  refreshRepoAndList,
                  () => navigate('/'),
                  isViewer ? undefined : importFrom,
                )
              }
            >
              <IconMore width={16} height={16} />
            </IconButton>
          </>
        )}
      </PageHeader>
      {!repo ? (
        <Loading />
      ) : (
        <PageBody>
          <section className="rounded-2xl border border-line-subtle bg-surface p-5 shadow-card md:p-6">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
              <RepoMark repo={repo} size={54} className="shadow-sm" />
              <div className="min-w-0 flex-1">
                <h1 className="m-0 truncate text-[22px] leading-tight font-semibold tracking-[-0.015em] text-ink md:text-[25px]">{repo.name}</h1>
                {repo.description && <p className="mt-1 mb-0 line-clamp-2 text-[13px] leading-relaxed text-ink-2">{repo.description}</p>}
                <div className="tabular mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-4">
                  <span>{docCount} 篇文档</span>
                  {tableCount > 0 && <span>· {tableCount} 个表格</span>}
                  <span>· {formatTime(repo.updated_at)}更新</span>
                </div>
              </div>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line-subtle pt-4">
              {!isViewer && (
                <>
                  <Button variant="primary" size="sm" icon={<IconDocPlus width={14} height={14} />} onClick={newDoc}>
                    新建文档
                  </Button>
                  <Button size="sm" icon={<IconTable width={14} height={14} />} onClick={newTable}>
                    新建表格
                  </Button>
                  <Button
                    size="sm"
                    icon={<IconSparkles width={14} height={14} className="text-accent" />}
                    onClick={() => openTemplateDialog({ repoId, parentId: null, repos: writableRepos })}
                  >
                    从模板新建…
                  </Button>
                  <Button size="sm" variant="ghost" icon={<IconUpload width={14} height={14} />} onClick={() => importFrom(false)}>
                    导入
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<IconShare width={14} height={14} />}
                    onClick={() => openShareDialog({ target_type: 'repo', target_id: repo.id, title: repo.name })}
                  >
                    分享
                  </Button>
                </>
              )}
              <Button
                size="sm"
                variant={isViewer ? 'secondary' : 'ghost'}
                icon={<IconUsers width={14} height={14} />}
                onClick={() => openRepoMembersDialog(repo, refreshRepoAndList)}
              >
                协作成员{(repo.member_count ?? 1) > 1 ? ` (${repo.member_count})` : ''}
              </Button>
            </div>
          </section>

          {homeDoc && (
            <Section
              title={homeDoc.title.trim() || '导读首页'}
              icon={<NodeIcon icon={homeDoc.icon} type="doc" size={15} />}
              className="mt-8"
              action={
                !isViewer && (
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<IconEdit width={13} height={13} />}
                      onClick={() => navigate(`/r/${repoId}/d/${homeDoc.id}`)}
                    >
                      编辑导读
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setAsHomeDoc('')}>
                      取消置顶导读
                    </Button>
                  </div>
                )
              }
            >
              <div className="rounded-2xl border border-line-subtle bg-surface p-5 shadow-card md:p-8">
                <Suspense fallback={<Loading />}>
                  <ShareMarkdownView markdown={homeDoc.markdown} />
                </Suspense>
              </div>
            </Section>
          )}

          <Section
            title="目录"
            icon={<IconList />}
            count={flat.length}
            className="mt-8"
            action={
              nodes.length > 5 && (
                <div className="flex h-8 w-48 items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 text-[12.5px] focus-within:border-accent sm:w-56">
                  <IconSearch width={13} height={13} className="shrink-0 text-ink-4" />
                  <input
                    value={filter}
                    aria-label="在目录中搜索"
                    placeholder="筛选标题或 #标签…"
                    className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-4 focus-visible:outline-none"
                    onChange={(e) => setFilter(e.target.value)}
                    onKeyDown={(e) => e.key === 'Escape' && setFilter('')}
                  />
                  {filter && (
                    <button type="button" aria-label="清空" className="text-ink-4 hover:text-ink" onClick={() => setFilter('')}>
                      <IconClose width={12} height={12} />
                    </button>
                  )}
                </div>
              )
            }
          >
            <div className="overflow-hidden rounded-xl border border-line-subtle bg-surface shadow-card" ref={win.listRef}>
              <div style={{ height: win.before }} />
              {flat.slice(win.start, win.end).map(renderRow)}
              <div style={{ height: win.after }} />
              {nodes.length === 0 && (
                <EmptyState
                  icon={<IconDoc />}
                  title="知识库还是空的"
                  className="py-14"
                  action={
                    !isViewer && (
                      <Button variant="primary" icon={<IconDocPlus width={15} height={15} />} onClick={newDoc}>
                        新建第一篇文档
                      </Button>
                    )
                  }
                />
              )}
              {nodes.length > 0 && flat.length === 0 && <EmptyState title="没有匹配的目录项" className="py-10" />}
            </div>
          </Section>
        </PageBody>
      )}
    </div>
  )
}
