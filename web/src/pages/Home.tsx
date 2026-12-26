import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { api, formatTime, nodePath, type RecentDoc } from '../api'
import { toast } from '../components/dialog'
import { editRepoDialog, repoMenu } from '../components/RepoDialog'
import { repoCollabBadge } from '../components/RepoMembersDialog'
import { openTemplateDialog } from '../components/TemplateDialog'
import {
  IconClipper,
  IconClock,
  IconDoc,
  IconDocPlus,
  IconForward,
  IconLibrary,
  IconMore,
  IconPlus,
  IconSearch,
  IconSparkles,
  IconStar,
  IconTable,
  IconUsers,
  NodeIcon,
  RepoMark,
} from '../components/icons'
import { Crumb, PageBody, RowIcon, RowList, rowClass, Section } from '../components/page'
import PageHeader, { Crumbs } from '../components/PageHeader'
import { Badge, Button, cn, IconButton, Kbd } from '../components/ui'
import { emitAppEvent } from '../events'
import { nodeTitle, useStore } from '../store'

export default function Home() {
  const { repos, sharedNodes, loadSharedNodes, pins, togglePin, loadPins, loadRepos, loadTree, setSearchOpen } = useStore()
  const [recent, setRecent] = useState<RecentDoc[]>([])
  const [recentTab, setRecentTab] = useState<'all' | 'doc' | 'table' | 'clipped'>('all')
  const [creatingNote, setCreatingNote] = useState(false)
  const [creatingTable, setCreatingTable] = useState(false)
  const [creatingSample, setCreatingSample] = useState(false)
  const navigate = useNavigate()

  useEffect(() => {
    loadRepos().catch(() => {})
    loadPins().catch(() => {})
    loadSharedNodes().catch(() => {})
    api.recent().then(setRecent).catch(() => {})
  }, [loadRepos, loadPins, loadSharedNodes])

  const createRepo = async () => {
    const v = await editRepoDialog()
    if (!v) return
    const r = await api.createRepo(v.name, v.description, v.icon)
    await loadRepos()
    navigate(`/r/${r.id}`)
  }

  const createSample = async () => {
    setCreatingSample(true)
    try {
      const { createSampleKnowledgeBase } = await import('../onboarding')
      const { repoId, welcomeDocId } = await createSampleKnowledgeBase()
      await Promise.all([loadRepos(), loadPins()])
      toast('已创建示例知识库')
      navigate(`/r/${repoId}/d/${welcomeDocId}`)
    } catch (e: any) {
      toast(e.message || '创建示例知识库失败')
    } finally {
      setCreatingSample(false)
    }
  }

  const writableRepos = useMemo(() => repos.filter((r) => r.role !== 'viewer'), [repos])
  const preferredRepo = useMemo(() => {
    if (!writableRepos.length) return null
    return [...writableRepos].sort((a, b) => b.updated_at - a.updated_at)[0]
  }, [writableRepos])

  const quickNote = async () => {
    if (!preferredRepo) return createRepo()
    setCreatingNote(true)
    try {
      const n = await api.createNode(preferredRepo.id, null, 'doc')
      await loadTree(preferredRepo.id)
      navigate(nodePath(n))
    } finally {
      setCreatingNote(false)
    }
  }

  const quickTable = async () => {
    if (!preferredRepo) return createRepo()
    setCreatingTable(true)
    try {
      const n = await api.createNode(preferredRepo.id, null, 'table', '未命名表格')
      await loadTree(preferredRepo.id)
      navigate(nodePath(n))
    } finally {
      setCreatingTable(false)
    }
  }

  const clippedDocs = useMemo(() => recent.filter((d) => d.clipped), [recent])
  const tableDocs = useMemo(() => recent.filter((d) => d.type === 'table'), [recent])
  const shownRecent = useMemo(() => {
    if (recentTab === 'clipped' && clippedDocs.length > 0) return clippedDocs
    if (recentTab === 'table' && tableDocs.length > 0) return tableDocs
    if (recentTab === 'doc') return recent.filter((d) => d.type === 'doc')
    return recent
  }, [recent, recentTab, clippedDocs, tableDocs])

  const hour = new Date().getHours()
  const today = new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })
  const greet = hour < 6 ? '夜深了' : hour < 12 ? '早上好' : hour < 18 ? '下午好' : '晚上好'
  const docCount = repos.reduce((n, r) => n + r.doc_count, 0)

  return (
    <div className="min-h-dvh bg-base">
      <PageHeader>
        <Crumbs>
          <Crumb>首页</Crumb>
        </Crumbs>
        <button
          type="button"
          onClick={() => setSearchOpen(true)}
          className="inline-flex h-8 items-center gap-2 rounded-md border border-line-subtle bg-surface px-2.5 text-[12px] text-ink-3 shadow-sm transition-colors hover:border-line hover:text-ink max-sm:hidden"
        >
          <IconSearch width={13} height={13} />
          <span>搜索</span>
          <Kbd keys={['Ctrl', 'K']} />
        </button>
      </PageHeader>

      <PageBody>
        <section
          aria-label="概览与快捷操作"
          className="relative overflow-hidden rounded-xl border border-line-subtle bg-surface p-5 shadow-card md:p-7"
        >
          <div className="relative flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
            <div className="min-w-0 flex-1">
              <div className="mb-2 text-[12px] font-medium text-ink-3">{today}</div>
              <h1 className="m-0 text-[26px] leading-tight font-semibold tracking-[-0.02em] text-ink md:text-[30px]">{greet}</h1>
              <div className="mt-4 flex flex-wrap items-center gap-2">
                {preferredRepo ? (
                  <>
                    <Button
                      variant="primary"
                      loading={creatingNote}
                      icon={<IconDocPlus width={15} height={15} />}
                      onClick={quickNote}
                      title={`在「${preferredRepo.name}」新建文档`}
                    >
                      新建笔记
                    </Button>
                    <Button
                      loading={creatingTable}
                      icon={<IconTable width={15} height={15} className="text-accent" />}
                      onClick={quickTable}
                      title={`在「${preferredRepo.name}」新建多维表格`}
                    >
                      新建多维表格
                    </Button>
                    <Button
                      icon={<IconSparkles width={15} height={15} className="text-accent" />}
                      onClick={() => openTemplateDialog({ repoId: preferredRepo.id, repos: writableRepos })}
                    >
                      从模板新建
                    </Button>
                    <Button variant="ghost" icon={<IconPlus width={15} height={15} />} onClick={createRepo}>
                      新建知识库
                    </Button>
                  </>
                ) : repos.length > 0 ? (
                  <Button variant="primary" icon={<IconPlus width={15} height={15} />} onClick={createRepo}>
                    新建知识库
                  </Button>
                ) : (
                  <>
                    <Button variant="primary" icon={<IconPlus width={15} height={15} />} onClick={createRepo}>
                      新建知识库
                    </Button>
                    <Button loading={creatingSample} icon={<IconSparkles width={15} height={15} className="text-accent" />} onClick={createSample}>
                      一键生成示例知识库
                    </Button>
                  </>
                )}
                <Button variant="ghost" icon={<IconSearch width={15} height={15} />} className="sm:hidden" onClick={() => setSearchOpen(true)}>
                  搜索
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2.5 sm:flex">
              {[
                { value: repos.length, label: '知识库' },
                { value: docCount, label: '页面' },
                { value: pins.length, label: '收藏置顶' },
              ].map(({ value, label }) => (
                <div
                  key={label}
                  className="flex min-w-22 flex-col items-center justify-center rounded-xl border border-line-subtle bg-base/80 px-3.5 py-3 text-center"
                >
                  <span className="tabular text-[22px] leading-none font-semibold tracking-tight text-ink">{value}</span>
                  <span className="mt-1.5 text-[11.5px] font-medium text-ink-3">{label}</span>
                </div>
              ))}
            </div>
          </div>
        </section>

        {pins.length > 0 && (
          <Section title="收藏置顶" icon={<IconStar className="text-warning" />} count={pins.length} className="mt-8">
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {pins.map((p) => {
                const loc = p.path ? `${p.repo_name} / ${p.path}` : p.repo_name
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
                    className="group relative flex items-center gap-3 rounded-lg border border-line-subtle bg-surface px-3.5 py-3 transition-colors duration-(--dur-fast) hover:border-line hover:bg-hover"
                  >
                    <RowIcon accent={p.type === 'table'}>
                      <NodeIcon icon={p.icon} type={p.type} />
                    </RowIcon>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-medium text-ink">{nodeTitle(p)}</div>
                      <div className="mt-0.5 truncate text-[11.5px] text-ink-4" title={loc}>
                        {loc}
                      </div>
                    </div>
                    <IconButton
                      label="取消收藏置顶"
                      size="sm"
                      className="text-warning opacity-80 hover:opacity-100"
                      onClick={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        togglePin(p.id).then(() => toast('已取消收藏置顶'))
                      }}
                    >
                      <IconStar width={14} height={14} fill="currentColor" />
                    </IconButton>
                  </Link>
                )
              })}
            </div>
          </Section>
        )}

        <Section
          title="知识库"
          icon={<IconLibrary />}
          count={repos.length}
          className="mt-9"
          action={
            repos.length > 0 && (
              <Button size="sm" variant="ghost" icon={<IconPlus width={14} height={14} />} onClick={createRepo}>
                新建
              </Button>
            )
          }
        >
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {repos.map((r) => {
              const collab = repoCollabBadge(r)
              return (
                <Link
                  key={r.id}
                  to={`/r/${r.id}`}
                  data-repo-id={r.id}
                  className="group relative flex flex-col justify-between gap-3 rounded-lg border border-line-subtle bg-surface p-4 transition-colors duration-(--dur-fast) hover:border-line hover:bg-hover"
                >
                  <div className="flex items-start gap-3">
                    <RepoMark repo={r} size={36} className="mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[14px] font-semibold text-ink">{r.name}</span>
                        {collab && (
                          <Badge tone={collab.isViewer ? 'neutral' : 'accent'}>
                            {collab.label}
                          </Badge>
                        )}
                      </div>
                      {r.description && <div className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-ink-3">{r.description}</div>}
                    </div>
                    <IconButton
                      label={`知识库「${r.name}」菜单`}
                      size="sm"
                      className="-mt-1 -mr-1.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 touch:opacity-100"
                      onClick={(e) => {
                        e.preventDefault()
                        repoMenu(e.currentTarget, r, loadRepos)
                      }}
                    >
                      <IconMore width={15} height={15} />
                    </IconButton>
                  </div>
                  <div className="flex items-center justify-between border-t border-line-subtle pt-2.5 text-[11.5px] text-ink-4">
                    <span className="tabular inline-flex items-center gap-1">
                      <IconDoc width={12} height={12} />
                      {r.doc_count} 篇
                    </span>
                    <span className="inline-flex items-center gap-1">
                      {formatTime(r.updated_at)}
                      <IconForward width={12} height={12} className="opacity-0 transition-opacity group-hover:opacity-70" />
                    </span>
                  </div>
                </Link>
              )
            })}
            {repos.length === 0 && (
              <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-line-strong bg-surface/50 px-5 py-8 text-center sm:col-span-2 lg:col-span-3">
                <div className="text-[13.5px] font-medium text-ink-2">暂无知识库</div>
                <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
                  <Button variant="primary" icon={<IconPlus width={15} height={15} />} onClick={createRepo}>
                    新建第一个知识库
                  </Button>
                  <Button loading={creatingSample} icon={<IconSparkles width={15} height={15} className="text-accent" />} onClick={createSample}>
                    生成示例知识库体验
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Section>

        {sharedNodes.length > 0 && (
          <Section
            title="与我共享"
            icon={<IconUsers />}
            count={sharedNodes.length}
            className="mt-8"
            action={
              sharedNodes.length > 6 && (
                <Button size="sm" variant="ghost" onClick={() => navigate('/shared')}>
                  查看全部
                </Button>
              )
            }
          >
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {sharedNodes.slice(0, 6).map((it) => {
                const ownerDisplay = it.owner_name || it.owner_username || '所有者'
                return (
                  <Link
                    key={it.id}
                    to={nodePath(it)}
                    onClick={(e) => {
                      if (e.altKey) {
                        e.preventDefault()
                        emitAppEvent('qj-split-open', nodePath(it))
                      }
                    }}
                    className="group relative flex items-center gap-3 rounded-lg border border-line-subtle bg-surface px-3.5 py-3 transition-colors duration-(--dur-fast) hover:border-line hover:bg-hover"
                  >
                    <RowIcon accent={it.type === 'table'}>
                      <NodeIcon icon={it.icon} type={it.type} />
                    </RowIcon>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-medium text-ink">{nodeTitle(it)}</div>
                      <div className="mt-0.5 truncate text-[11.5px] text-ink-4">
                        来自 {ownerDisplay}
                        {it.include_subtree ? ' · 含子页面' : ''}
                      </div>
                    </div>
                    <Badge tone={it.role === 'editor' ? 'accent' : 'neutral'}>
                      {it.role === 'editor' ? '可编辑' : '只读'}
                    </Badge>
                  </Link>
                )
              })}
            </div>
          </Section>
        )}

        {recent.length > 0 && (
          <Section
            title="最近编辑"
            icon={<IconClock />}
            count={shownRecent.length}
            action={
              (tableDocs.length > 0 || clippedDocs.length > 0) && (
                <div className="inline-flex items-center gap-0.5 rounded-lg border border-line-subtle bg-inset p-0.5 text-[12px]">
                  <button
                    type="button"
                    onClick={() => setRecentTab('all')}
                    className={cn(
                      'rounded-md px-2.5 py-0.5 font-medium transition-colors',
                      recentTab === 'all' ? 'bg-surface text-ink shadow-xs' : 'text-ink-3 hover:text-ink',
                    )}
                  >
                    全部
                  </button>
                  <button
                    type="button"
                    onClick={() => setRecentTab('doc')}
                    className={cn(
                      'rounded-md px-2.5 py-0.5 font-medium transition-colors',
                      recentTab === 'doc' ? 'bg-surface text-ink shadow-xs' : 'text-ink-3 hover:text-ink',
                    )}
                  >
                    文档
                  </button>
                  {tableDocs.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setRecentTab('table')}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-md px-2.5 py-0.5 font-medium transition-colors',
                        recentTab === 'table' ? 'bg-surface text-accent shadow-xs' : 'text-ink-3 hover:text-ink',
                      )}
                    >
                      <IconTable width={12} height={12} />
                      表格 ({tableDocs.length})
                    </button>
                  )}
                  {clippedDocs.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setRecentTab('clipped')}
                      className={cn(
                        'inline-flex items-center gap-1 rounded-md px-2.5 py-0.5 font-medium transition-colors',
                        recentTab === 'clipped' ? 'bg-surface text-accent shadow-xs' : 'text-ink-3 hover:text-ink',
                      )}
                    >
                      <IconClipper width={12} height={12} />
                      剪藏 ({clippedDocs.length})
                    </button>
                  )}
                </div>
              )
            }
          >
            <RowList>
              {shownRecent.map((d) => {
                const loc = d.path ? `${d.repo_name} / ${d.path}` : d.repo_name
                return (
                  <Link
                    key={d.id}
                    to={nodePath(d)}
                    onClick={(e) => {
                      if (e.altKey) {
                        e.preventDefault()
                        emitAppEvent('qj-split-open', nodePath(d))
                      }
                    }}
                    className={rowClass}
                  >
                    <RowIcon accent={d.type === 'table'}>
                      <NodeIcon icon={d.icon} type={d.type} />
                    </RowIcon>
                    <span className="min-w-0 flex-1 truncate font-medium group-hover:text-accent">{nodeTitle(d)}</span>
                    {d.clipped && (
                      <Badge tone="neutral" className="max-sm:hidden">
                        <IconClipper width={11} height={11} /> 剪藏
                      </Badge>
                    )}
                    {d.type === 'table' && (
                      <Badge tone="accent" className="max-sm:hidden">
                        表格
                      </Badge>
                    )}
                    <span title={loc} className="max-w-48 shrink-0 truncate rounded-full bg-inset px-2.5 py-0.5 text-[11px] text-ink-3 max-sm:hidden">
                      {loc}
                    </span>
                    <span className="tabular w-24 shrink-0 text-right text-[11.5px] text-ink-4 max-sm:w-auto">{formatTime(d.updated_at)}</span>
                  </Link>
                )
              })}
            </RowList>
          </Section>
        )}
      </PageBody>
    </div>
  )
}
