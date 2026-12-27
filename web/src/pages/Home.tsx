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
  IconFolderPlus,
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
import { Badge, IconButton, Segmented, Spinner } from '../components/ui'
import { emitAppEvent } from '../events'
import { nodeTitle, useStore } from '../store'

export default function Home() {
  const { currentUser, repos, sharedNodes, loadSharedNodes, pins, togglePin, loadPins, loadRepos, loadTree, setSearchOpen } = useStore()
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
  const userName = (currentUser?.display_name || currentUser?.username || '').trim()
  const docCount = repos.reduce((n, r) => n + r.doc_count, 0)

  const recentFilterOptions = useMemo(() => {
    const opts: { value: 'all' | 'doc' | 'table' | 'clipped'; icon: React.ReactNode; title: string }[] = [
      { value: 'all', icon: <IconClock width={13.5} height={13.5} />, title: '全部最近编辑' },
      { value: 'doc', icon: <IconDoc width={13.5} height={13.5} />, title: '仅看文档' },
    ]
    if (tableDocs.length > 0) {
      opts.push({ value: 'table', icon: <IconTable width={13.5} height={13.5} />, title: `多维表格 (${tableDocs.length})` })
    }
    if (clippedDocs.length > 0) {
      opts.push({ value: 'clipped', icon: <IconClipper width={13.5} height={13.5} />, title: `网页剪藏 (${clippedDocs.length})` })
    }
    return opts
  }, [tableDocs.length, clippedDocs.length])

  return (
    <div className="min-h-dvh bg-base">
      <PageHeader>
        <Crumbs>
          <Crumb>首页</Crumb>
        </Crumbs>
        <IconButton label="搜索与命令面板 (Ctrl+K)" tooltipSide="bottom" onClick={() => setSearchOpen(true)}>
          <IconSearch width={16} height={16} />
        </IconButton>
      </PageHeader>

      <PageBody>
        {/* Visual Center of Gravity: Display Hero + Tactile Icon Dock + Bento Metrics */}
        <section
          aria-label="工作台概览"
          className="relative overflow-hidden rounded-2xl border border-line-subtle bg-surface p-6 shadow-card md:p-8"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-24 -right-24 size-72 rounded-full bg-accent-softer opacity-70 blur-3xl"
          />
          <div className="relative flex flex-col flex-wrap gap-6 @2xl:flex-row @2xl:items-end @2xl:justify-between">
            <div className="min-w-0 flex-1 @2xl:min-w-[260px]">
              <div className="mb-2 text-[12px] font-medium tracking-wide text-ink-3">{today}</div>
              <h1 className="m-0 line-clamp-2 break-words text-[30px] leading-[1.12] font-bold tracking-[-0.028em] text-ink @2xl:text-[34px]">
                {greet}
                {userName ? `，${userName}` : ''}
              </h1>

              <div
                role="toolbar"
                aria-label="快捷新建与检索"
                className="glass-pill mt-5 inline-flex flex-wrap items-center gap-1 rounded-2xl border border-line-subtle bg-base/85 p-1.5 shadow-sm backdrop-blur-md"
              >
                {preferredRepo ? (
                  <>
                    <IconButton
                      variant="primary"
                      size="lg"
                      disabled={creatingNote}
                      label={`在「${preferredRepo.name}」新建文档`}
                      onClick={quickNote}
                    >
                      {creatingNote ? <Spinner size={15} /> : <IconDocPlus width={18} height={18} />}
                    </IconButton>
                    <IconButton
                      size="lg"
                      disabled={creatingTable}
                      label={`在「${preferredRepo.name}」新建多维表格`}
                      onClick={quickTable}
                    >
                      {creatingTable ? <Spinner size={15} /> : <IconTable width={17} height={17} className="text-accent" />}
                    </IconButton>
                    <IconButton
                      size="lg"
                      label="从模板新建页面"
                      onClick={() => openTemplateDialog({ repoId: preferredRepo.id, repos: writableRepos })}
                    >
                      <IconSparkles width={17} height={17} className="text-accent" />
                    </IconButton>
                    <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-line-subtle" />
                    <IconButton size="lg" label="新建知识库" onClick={createRepo}>
                      <IconFolderPlus width={17} height={17} />
                    </IconButton>
                  </>
                ) : repos.length > 0 ? (
                  <IconButton variant="primary" size="lg" label="新建知识库" onClick={createRepo}>
                    <IconFolderPlus width={18} height={18} />
                  </IconButton>
                ) : (
                  <>
                    <IconButton variant="primary" size="lg" label="新建知识库" onClick={createRepo}>
                      <IconFolderPlus width={18} height={18} />
                    </IconButton>
                    <IconButton
                      size="lg"
                      disabled={creatingSample}
                      label="一键生成示例知识库"
                      onClick={createSample}
                    >
                      {creatingSample ? <Spinner size={15} /> : <IconSparkles width={17} height={17} className="text-accent" />}
                    </IconButton>
                  </>
                )}
                <IconButton size="lg" label="搜索与命令 (Ctrl+K)" onClick={() => setSearchOpen(true)}>
                  <IconSearch width={17} height={17} />
                </IconButton>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2.5 sm:flex">
              {[
                { value: repos.length, label: '知识库' },
                { value: docCount, label: '页面' },
                { value: pins.length, label: '置顶' },
              ].map(({ value, label }) => (
                <div
                  key={label}
                  className="flex min-w-23 flex-col items-center justify-center rounded-2xl border border-line-subtle bg-base/80 px-4 py-3.5 text-center"
                >
                  <span className="tabular text-[26px] leading-none font-bold tracking-[-0.025em] text-ink md:text-[28px]">
                    {value}
                  </span>
                  <span className="mt-1.5 text-[11.5px] font-medium text-ink-3">{label}</span>
                </div>
              ))}
            </div>
          </div>
        </section>

        {pins.length > 0 && (
          <Section title="收藏置顶" icon={<IconStar className="text-warning" />} count={pins.length}>
            <div className="grid gap-3 @xl:grid-cols-2 @3xl:grid-cols-3">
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
                    className="group relative flex items-center gap-3 rounded-2xl border border-line-subtle bg-surface px-4 py-3.5 shadow-2xs transition-[border-color,background-color,box-shadow,transform] duration-(--dur-fast) hover:-translate-y-0.5 hover:border-line hover:bg-hover hover:shadow-card"
                  >
                    <RowIcon accent={p.type === 'table'}>
                      <NodeIcon icon={p.icon} type={p.type} />
                    </RowIcon>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px] font-semibold text-ink">{nodeTitle(p)}</div>
                      <div className="mt-0.5 truncate text-[11.5px] text-ink-4" title={loc}>
                        {loc}
                      </div>
                    </div>
                    <IconButton
                      label="取消收藏置顶"
                      size="sm"
                      className="text-warning opacity-75 hover:opacity-100"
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
          action={
            repos.length > 0 && (
              <IconButton label="新建知识库" size="sm" onClick={createRepo}>
                <IconPlus width={15} height={15} />
              </IconButton>
            )
          }
        >
          <div className="grid gap-3.5 @xl:grid-cols-2 @3xl:grid-cols-3">
            {repos.map((r) => {
              const collab = repoCollabBadge(r)
              return (
                <Link
                  key={r.id}
                  to={`/r/${r.id}`}
                  data-repo-id={r.id}
                  className="group relative flex flex-col justify-between gap-3.5 rounded-2xl border border-line-subtle bg-surface p-4.5 shadow-2xs transition-[border-color,background-color,box-shadow,transform] duration-(--dur-fast) hover:-translate-y-0.5 hover:border-line hover:bg-hover hover:shadow-card"
                >
                  <div className="flex items-start gap-3.5">
                    <RepoMark repo={r} size={38} className="mt-0.5 shadow-2xs" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[14.5px] font-semibold tracking-[-0.01em] text-ink">{r.name}</span>
                        {collab && <Badge tone={collab.isViewer ? 'neutral' : 'accent'}>{collab.label}</Badge>}
                      </div>
                      {r.description && (
                        <div className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-ink-3">{r.description}</div>
                      )}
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
                  <div className="flex items-center justify-between border-t border-line-subtle pt-3 text-[11.5px] text-ink-4">
                    <span className="tabular inline-flex items-center gap-1">
                      <IconDoc width={12} height={12} />
                      {r.doc_count}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      {formatTime(r.updated_at)}
                      <IconForward width={12} height={12} className="opacity-0 transition-opacity group-hover:opacity-75" />
                    </span>
                  </div>
                </Link>
              )
            })}
            {repos.length === 0 && (
              <div className="flex flex-col items-center justify-center gap-3.5 rounded-2xl border border-dashed border-line-strong bg-surface/60 px-5 py-10 text-center @xl:col-span-2 @3xl:col-span-3">
                <div className="text-[14px] font-semibold text-ink-2">暂无知识库</div>
                <div className="glass-pill inline-flex items-center gap-1 rounded-2xl border border-line-subtle bg-surface p-1.5 shadow-sm">
                  <IconButton variant="primary" size="lg" label="新建知识库" onClick={createRepo}>
                    <IconFolderPlus width={17} height={17} />
                  </IconButton>
                  <IconButton
                    size="lg"
                    disabled={creatingSample}
                    label="一键生成示例知识库"
                    onClick={createSample}
                  >
                    {creatingSample ? <Spinner size={15} /> : <IconSparkles width={17} height={17} className="text-accent" />}
                  </IconButton>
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
            action={
              sharedNodes.length > 6 && (
                <IconButton label="查看全部共享" size="sm" onClick={() => navigate('/shared')}>
                  <IconForward width={15} height={15} />
                </IconButton>
              )
            }
          >
            <div className="grid gap-3 @xl:grid-cols-2 @3xl:grid-cols-3">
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
                    className="group relative flex items-center gap-3 rounded-2xl border border-line-subtle bg-surface px-4 py-3.5 shadow-2xs transition-[border-color,background-color,box-shadow,transform] duration-(--dur-fast) hover:-translate-y-0.5 hover:border-line hover:bg-hover hover:shadow-card"
                  >
                    <RowIcon accent={it.type === 'table'}>
                      <NodeIcon icon={it.icon} type={it.type} />
                    </RowIcon>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px] font-semibold text-ink">{nodeTitle(it)}</div>
                      <div className="mt-0.5 truncate text-[11.5px] text-ink-4">
                        {ownerDisplay}
                        {it.include_subtree ? ' · 含子页' : ''}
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
                <Segmented<'all' | 'doc' | 'table' | 'clipped'>
                  label="筛选最近编辑类型"
                  size="sm"
                  value={recentTab}
                  onChange={setRecentTab}
                  options={recentFilterOptions}
                />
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
                    <span
                      title={loc}
                      className="max-w-48 shrink-0 truncate rounded-full bg-inset px-2.5 py-0.5 text-[11px] text-ink-3 max-sm:hidden"
                    >
                      {loc}
                    </span>
                    <span className="tabular w-24 shrink-0 text-right text-[11.5px] text-ink-4 max-sm:w-auto">
                      {formatTime(d.updated_at)}
                    </span>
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
