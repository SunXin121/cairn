import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { api, ApiError, formatTime, nodePath, type Doc, type NodeType, type TreeNode } from '../api'
import Backlinks from '../components/Backlinks'
import { confirmDialog, copyText, Modal, ModalActions, ModalBody, mount, openMenu, toast } from '../components/dialog'
import { exportMarkdown } from '../components/ExportDialog'
import {
  IconCamera,
  IconCards,
  IconCopy,
  IconCopyPlus,
  IconDoc,
  IconDocPlus,
  IconDownload,
  IconForward,
  IconFullWidth,
  IconHistory,
  IconList,
  IconMore,
  IconShare,
  IconStandardWidth,
  IconStar,
  IconTable,
  IconTrash,
  RepoMark,
} from '../components/icons'
import Outline, { parseHeadings, type Heading } from '../components/Outline'
import { Crumb, RowIcon } from '../components/page'
import PageHeader, { AncestorCrumbs, Crumbs } from '../components/PageHeader'
import { openShareDialog } from '../components/ShareDialog'
import { Badge, Button, cn, EmptyState, IconButton, Loading } from '../components/ui'
import VersionsPanel from '../components/VersionsPanel'
import { makeLineDelta, utf8ByteLength } from '../delta'
import Editor from '../editor/Editor'
import { setPageMeta } from '../seo'
import { childrenMap, nodeTitle, useStore } from '../store'
import { onThemeModeChange, toggleFullWidth, useFullWidth } from '../theme'

const DiffView = lazy(() => import('../components/DiffView'))

type Status = 'saved' | 'dirty' | 'saving' | 'error' | 'conflict'

export default function DocPage() {
  const { repoId, docId } = useParams() as { repoId: string; docId: string }
  return <DocPageInstance key={docId} repoId={repoId} docId={docId} />
}

function DocPageInstance({ repoId, docId }: { repoId: string; docId: string }) {
  const { patchNode, repos, tree, treeRepoId, loadTree, loadRepos, pinnedIds, togglePin, loadPins } = useStore()
  const navigate = useNavigate()
  const [doc, setDoc] = useState<Doc | null>(null)
  const [error, setError] = useState('')
  const [title, setTitle] = useState('')
  const [status, setStatusState] = useState<Status>('saved')
  const statusRef = useRef<Status>('saved')
  const setStatus = useCallback((s: Status) => {
    statusRef.current = s
    setStatusState(s)
  }, [])
  const [savedAt, setSavedAt] = useState(0)
  const [headings, setHeadings] = useState<Heading[]>([])
  const [stats, setStats] = useState('')
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [versionsOpen, setVersionsOpen] = useState(false)
  const [mountKey, setMountKey] = useState(0)

  const md = useRef('')
  const getMd = useRef<() => string>(() => md.current)
  const savedMd = useRef('')
  const savedTitle = useRef('')
  const titleRef = useRef('')
  const base = useRef(0)
  const dirty = useRef(false)
  const saving = useRef<Promise<void> | null>(null)
  const timer = useRef<number>(0)
  const titleEl = useRef<HTMLTextAreaElement>(null)
  const active = useRef(true)
  const loadRequest = useRef(0)
  const deleted = useRef(false)

  useEffect(() => {
    if (treeRepoId !== repoId) loadTree(repoId).catch(() => {})
  }, [repoId, treeRepoId, loadTree])

  const kids = useMemo(() => (treeRepoId === repoId ? childrenMap(tree) : new Map<string | null, TreeNode[]>()), [tree, treeRepoId, repoId])
  const childNodes = useMemo(() => kids.get(docId) ?? [], [kids, docId])
  const hasChildren = childNodes.length > 0
  const isEmptyDoc = !stats.trim()
  const isPinned = pinnedIds.has(docId)
  const fullWidth = useFullWidth()

  useLayoutEffect(() => {
    active.current = true
    return () => {
      active.current = false
      if (deleted.current) return
      const markdown = getMd.current()
      md.current = markdown
      getMd.current = () => markdown
      if (markdown !== savedMd.current || titleRef.current !== savedTitle.current) dirty.current = true
    }
  }, [])

  const load = useCallback(async () => {
    if (!active.current) return
    const request = ++loadRequest.current
    setError('')
    try {
      const d = await api.doc(docId)
      if (!active.current || request !== loadRequest.current) return
      setDoc(d)
      setTitle(d.title)
      titleRef.current = d.title
      md.current = d.markdown
      getMd.current = () => d.markdown
      savedMd.current = d.markdown
      savedTitle.current = d.title
      base.current = d.content_updated_at
      dirty.current = false
      setStatus('saved')
      setSavedAt(d.content_updated_at)
      setHeadings(parseHeadings(d.markdown))
      setStats(d.markdown)
      setMountKey((k) => k + 1)
    } catch (e: any) {
      if (!active.current || request !== loadRequest.current) return
      setError(e instanceof ApiError && e.status === 404 ? '文档不存在或已被删除' : e.message)
    }
  }, [docId, setStatus])

  useEffect(() => {
    setDoc(null)
    setVersionsOpen(false)
    load()
  }, [load])

  const save = useCallback(
    async (opts: { force?: boolean; snapshot?: boolean } = {}) => {
      while (saving.current) await saving.current
      if (deleted.current || (statusRef.current === 'conflict' && !opts.force)) return
      if (!dirty.current && !opts.snapshot) return
      clearTimeout(timer.current)
      dirty.current = false
      const markdown = (md.current = getMd.current())
      const title = titleRef.current
      setHeadings(parseHeadings(markdown))
      setStats(markdown)
      if (markdown === savedMd.current && title === savedTitle.current && !opts.snapshot && !opts.force) {
        setStatus('saved')
        return
      }
      setStatus('saving')
      const sendSave = async () => {
        if (!opts.force && base.current > 0 && savedMd.current.length >= 4096 && markdown !== savedMd.current) {
          const delta = makeLineDelta(savedMd.current, markdown)
          if (delta.length < markdown.length * 0.5) {
            try {
              return await api.saveDoc(docId, {
                delta,
                delta_base_len: utf8ByteLength(savedMd.current),
                delta_target_len: utf8ByteLength(markdown),
                title,
                base_updated_at: base.current,
                ...opts,
              })
            } catch (e) {
              // 412 indicates delta precondition mismatch; fall back to sending full markdown
              if (!(e instanceof ApiError && e.status === 412)) throw e
            }
          }
        }
        return api.saveDoc(docId, { markdown, title, base_updated_at: base.current, ...opts })
      }
      const p = sendSave()
        .then((r) => {
          savedMd.current = markdown
          savedTitle.current = title
          base.current = r.updated_at
          setSavedAt(r.updated_at)
          patchNode(docId, { title: r.title, updated_at: r.updated_at })
          setStatus(dirty.current ? 'dirty' : 'saved')
        })
        .catch((e) => {
          dirty.current = true
          if (e instanceof ApiError && e.status === 409) setStatus('conflict')
          else {
            setStatus('error')
            timer.current = window.setTimeout(() => save(), 5000)
          }
        })
        .finally(() => {
          saving.current = null
        })
      saving.current = p
      await p
    },
    [docId, patchNode, setStatus],
  )

  const schedule = useCallback(() => {
    dirty.current = true
    if (statusRef.current === 'conflict') return
    setStatus('dirty')
    clearTimeout(timer.current)
    const delay = md.current.length > 200_000 ? 3000 : 1000
    timer.current = window.setTimeout(() => {
      if (statusRef.current !== 'conflict') save()
    }, delay)
  }, [save, setStatus])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        save({ snapshot: true }).then(() => toast('已保存'))
      }
    }
    const onUnload = (e: BeforeUnloadEvent) => {
      if (dirty.current || saving.current) e.preventDefault()
    }
    const onHide = () => {
      if (document.visibilityState === 'hidden' && dirty.current && statusRef.current !== 'conflict') save()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('beforeunload', onUnload)
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onHide)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('beforeunload', onUnload)
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onHide)
      clearTimeout(timer.current)
      if (dirty.current && statusRef.current !== 'conflict') save()
    }
  }, [save])

  useEffect(() => {
    if (doc) setPageMeta({ title: `${title.trim() || '无标题文档'} - Cairn` })
  }, [title, doc])

  useEffect(
    () =>
      onThemeModeChange(() => {
        if (statusRef.current !== 'conflict') save().then(load)
      }),
    [save, load],
  )

  useEffect(() => {
    const el = titleEl.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = el.scrollHeight + 'px'
    }
  }, [title, doc])

  const onChange = useCallback(
    (get: () => string) => {
      getMd.current = get
      schedule()
    },
    [schedule],
  )

  const createSubpage = async (type: NodeType) => {
    try {
      await save()
      const child = await api.createNode(repoId, docId, type, type === 'table' ? '未命名表格' : '')
      await loadTree(repoId)
      loadRepos().catch(() => {})
      navigate(nodePath(child))
    } catch (e: any) {
      toast(e.message)
    }
  }

  const showConflictDiff = async () => {
    try {
      const remote = await api.doc(docId)
      const local = getMd.current()
      mount((close) => (
        <Modal title="与服务器上的版本对比" onClose={close} wide className="sm:max-w-[880px]">
          <ModalBody className="max-h-[min(60vh,560px)] overflow-auto p-0">
            <Suspense fallback={<Loading />}>
              <DiffView oldText={remote.markdown} newText={local} oldLabel="服务器上的版本" newLabel="当前窗口的内容" />
            </Suspense>
          </ModalBody>
          <ModalActions>
            <Button onClick={close}>关闭</Button>
          </ModalActions>
        </Modal>
      ))
    } catch (e: any) {
      toast(e.message)
    }
  }
  const repo = repos.find((r) => r.id === repoId)

  const share = () => openShareDialog({ target_type: 'node', target_id: docId, title: titleRef.current || '无标题文档' })

  const copyMarkdown = () => {
    const heading = titleRef.current.trim() || '无标题文档'
    const body = getMd.current().trim()
    void copyText(body ? `# ${heading}\n\n${body}\n` : `# ${heading}\n`, '已复制 Markdown 原文')
  }

  const more = (el: HTMLElement) =>
    openMenu(el, [
      {
        label: isPinned ? '取消收藏置顶' : '收藏置顶',
        icon: <IconStar fill={isPinned ? 'currentColor' : 'none'} />,
        onClick: async () => {
          const on = await togglePin(docId)
          toast(on ? '已加入收藏置顶' : '已取消收藏置顶')
        },
      },
      {
        label: fullWidth ? '切换为标准宽度' : '切换为全宽显示',
        icon: fullWidth ? <IconStandardWidth /> : <IconFullWidth />,
        onClick: () => {
          toggleFullWidth()
        },
      },
      { label: '分享文档', icon: <IconShare />, onClick: share },
      { label: '复制 Markdown 原文', icon: <IconCopy />, onClick: copyMarkdown },
      {
        label: '导出 Markdown 文件',
        icon: <IconDownload />,
        onClick: async () => {
          await save()
          await exportMarkdown('doc', docId)
        },
      },
      {
        label: '创建副本',
        icon: <IconCopyPlus />,
        onClick: async () => {
          await save()
          const copy = await api.duplicateNode(docId)
          await loadTree(repoId)
          loadRepos().catch(() => {})
          toast(`已创建副本「${nodeTitle(copy)}」`)
          navigate(nodePath(copy))
        },
      },
      { label: '保存版本快照', icon: <IconCamera />, onClick: () => save({ snapshot: true }).then(() => toast('已保存快照')) },
      {
        label: '删除文档',
        icon: <IconTrash />,
        danger: true,
        divider: true,
        onClick: async () => {
          if (hasChildren && !(await confirmDialog('确定删除这篇文档及其子页面吗？可在回收站中恢复。', { danger: true, okText: '删除' }))) return
          const deletedTitle = titleRef.current.trim() || '无标题文档'
          await save()
          dirty.current = false
          await api.deleteNode(docId)
          deleted.current = true
          await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
          navigate(`/r/${repoId}`)
          toast(`已将「${deletedTitle}」移入回收站`, {
            ms: 4800,
            action: {
              label: '撤销',
              onClick: async () => {
                await api.restoreTrash('node', docId)
                await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
                toast('已恢复文档')
                navigate(`/r/${repoId}/d/${docId}`)
              },
            },
          })
        },
      },
    ])

  if (error) {
    return (
      <div>
        <PageHeader />
        <main id="main-content">
          <EmptyState title="打不开这篇文档">{error}</EmptyState>
        </main>
      </div>
    )
  }
  if (!doc)
    return (
      <div>
        <PageHeader />
        <main id="main-content">
          <Loading />
        </main>
      </div>
    )

  const statusText: Record<Status, string> = {
    saved: savedAt ? `已保存 · ${formatTime(savedAt)}` : '已保存',
    dirty: '编辑中…',
    saving: '保存中…',
    error: '保存失败，稍后重试',
    conflict: '存在冲突',
  }

  return (
    <div className="flex min-h-dvh flex-col">
      <PageHeader>
        <Crumbs>
          <Crumb to={`/r/${repoId}`} icon={repo && <RepoMark repo={repo} size={18} />}>
            {repo?.name}
          </Crumb>
          <AncestorCrumbs repoId={repoId} parentId={doc.parent_id} />
          <Crumb current>{title.trim() || '无标题文档'}</Crumb>
          <SaveState status={status} label={statusText[status]} />
        </Crumbs>
        <IconButton
          label={isPinned ? '取消收藏置顶' : '收藏置顶'}
          className={cn('max-sm:hidden', isPinned && 'text-warning hover:text-warning')}
          onClick={async () => {
            const on = await togglePin(docId)
            toast(on ? '已加入收藏置顶' : '已取消收藏置顶')
          }}
        >
          <IconStar width={15} height={15} fill={isPinned ? 'currentColor' : 'none'} />
        </IconButton>
        {headings.length > 0 && (
          <IconButton label="文档大纲" className="xl:hidden" active={outlineOpen} onClick={() => setOutlineOpen((v) => !v)}>
            <IconList width={16} height={16} />
          </IconButton>
        )}
        <IconButton
          label={fullWidth ? '切换为标准宽度' : '切换为全宽显示'}
          className="max-sm:hidden"
          active={fullWidth}
          onClick={toggleFullWidth}
        >
          {fullWidth ? <IconStandardWidth width={15} height={15} /> : <IconFullWidth width={15} height={15} />}
        </IconButton>
        <IconButton label="复制 Markdown" className="max-md:hidden" onClick={copyMarkdown}>
          <IconCopy width={15} height={15} />
        </IconButton>
        <IconButton label="分享文档" className="max-md:hidden" onClick={share}>
          <IconShare width={16} height={16} />
        </IconButton>
        <IconButton
          label="历史版本"
          onClick={async () => {
            await save()
            setVersionsOpen(true)
          }}
        >
          <IconHistory width={16} height={16} />
        </IconButton>
        <IconButton label="更多操作" onClick={(e) => more(e.currentTarget)}>
          <IconMore width={16} height={16} />
        </IconButton>
      </PageHeader>

      {status === 'conflict' && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 border-b border-[color-mix(in_oklab,var(--warning)_35%,transparent)] bg-[color-mix(in_oklab,var(--warning)_10%,var(--bg-editor))] px-4 py-2.5 text-[12.5px] text-ink md:px-6"
        >
          <span className="mr-auto font-medium">这篇文档在其他窗口或设备上被修改过。</span>
          <Button size="sm" onClick={showConflictDiff}>
            查看差异
          </Button>
          <Button size="sm" onClick={load}>
            放弃本地修改并加载最新
          </Button>
          <Button size="sm" variant="danger" onClick={() => save({ force: true })}>
            用当前内容覆盖
          </Button>
        </div>
      )}

      <div className="flex flex-1 items-start">
        <main id="main-content" data-doc-id={doc.id} data-save-status={status} className="doc-main min-w-0 flex-1">
          <article className="mx-auto w-full max-w-[calc(var(--prose-width)+128px)] px-5 pt-8 pb-[30vh] md:px-16 md:pt-14">
            <textarea
              ref={titleEl}
              aria-label="文档标题"
              className="mb-4 block w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-[30px] leading-[1.2] font-bold tracking-[-0.01em] text-ink outline-none placeholder:text-ink-4 focus-visible:outline-none md:mb-6 md:text-[40px]"
              style={{ fontFamily: 'var(--prose-font)' }}
              rows={1}
              value={title}
              placeholder="无标题文档"
              onChange={(e) => {
                const v = e.target.value.replace(/\n/g, '')
                setTitle(v)
                titleRef.current = v
                schedule()
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  ;(document.querySelector('.doc-main .ProseMirror') as HTMLElement | null)?.focus()
                }
              }}
            />
            <Editor
              key={doc.id + ':' + mountKey}
              value={doc.markdown}
              compact={hasChildren && isEmptyDoc}
              onChange={onChange}
              onReady={({ getMarkdown }) => {
                getMd.current = getMarkdown
              }}
            />
            {hasChildren && (
              <SubpagesSection
                items={childNodes}
                kids={kids}
                pinnedIds={pinnedIds}
                prominent={isEmptyDoc}
                onNewDoc={() => createSubpage('doc')}
                onNewTable={() => createSubpage('table')}
              />
            )}
            <Backlinks nodeId={doc.id} repoId={repoId} />
          </article>
        </main>
        <Outline headings={headings} open={outlineOpen} onClose={() => setOutlineOpen(false)} />
      </div>

      <DocStats markdown={stats} headingCount={headings.length} updatedAt={savedAt} />

      {versionsOpen && (
        <VersionsPanel
          docId={docId}
          current={{ title: titleRef.current, markdown: getMd.current() }}
          onClose={() => setVersionsOpen(false)}
          onRestored={() => {
            setVersionsOpen(false)
            load()
          }}
        />
      )}
    </div>
  )
}

function SubpagesSection({
  items,
  kids,
  pinnedIds,
  prominent,
  onNewDoc,
  onNewTable,
}: {
  items: TreeNode[]
  kids: Map<string | null, TreeNode[]>
  pinnedIds: Set<string>
  prominent: boolean
  onNewDoc: () => void
  onNewTable: () => void
}) {
  return (
    <section
      aria-label="子页面目录"
      className={cn(
        'border-t border-line-subtle',
        prominent ? 'mt-4 pt-5' : 'mt-14 pt-6',
      )}
    >
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <IconCards width={14} height={14} className="shrink-0 text-ink-3" />
        <h2 className="m-0 text-[13px] font-semibold text-ink-2">子页面</h2>
        <span className="tabular rounded-full bg-active px-1.5 py-px text-[11px] font-medium text-ink-3">{items.length}</span>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" icon={<IconDocPlus width={13} height={13} />} onClick={onNewDoc}>
          新建子文档
        </Button>
        <Button size="sm" variant="ghost" icon={<IconTable width={13} height={13} />} onClick={onNewTable}>
          新建子表格
        </Button>
      </div>
      <div className="grid gap-2.5 sm:grid-cols-2">
        {items.map((child) => {
          const subCount = (kids.get(child.id) ?? []).length
          const pinned = pinnedIds.has(child.id)
          return (
            <Link
              key={child.id}
              to={nodePath(child)}
              className="group flex items-center gap-3 rounded-xl border border-line-subtle bg-surface px-3.5 py-3 transition-[border-color,background-color,box-shadow] duration-(--dur-fast) hover:border-line hover:bg-hover hover:shadow-card"
            >
              <RowIcon accent={child.type === 'table'}>{child.type === 'table' ? <IconTable /> : <IconDoc />}</RowIcon>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[13.5px] font-medium text-ink group-hover:text-accent">{nodeTitle(child)}</span>
                  {pinned && <IconStar width={11} height={11} fill="currentColor" className="shrink-0 text-warning opacity-85" />}
                </div>
                <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-ink-4">
                  {child.type === 'table' && <Badge tone="accent">表格</Badge>}
                  {subCount > 0 && <span className="tabular">{subCount} 个子项</span>}
                  <span className="tabular">{formatTime(child.updated_at)}</span>
                </div>
              </div>
              <IconForward width={13} height={13} className="shrink-0 text-ink-4 opacity-0 transition-opacity group-hover:opacity-80" />
            </Link>
          )
        })}
      </div>
    </section>
  )
}

function SaveState({ status, label }: { status: Status; label: string }) {
  const tone =
    status === 'saved' ? 'bg-success' : status === 'conflict' || status === 'error' ? 'bg-danger' : status === 'saving' ? 'bg-accent animate-pulse' : 'bg-warning'
  return (
    <span className="ml-2 inline-flex shrink-0 items-center gap-1.5 text-[11.5px] whitespace-nowrap text-ink-4" role="status" aria-live="polite">
      <span className={cn('size-1.5 rounded-full transition-colors duration-(--dur-base)', tone)} />
      <span className="max-sm:hidden">{label}</span>
    </span>
  )
}

function countWords(md: string) {
  const text = md
    .replace(/```(excalidraw|drawio)\n[\s\S]*?\n```/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/<[^>]+>/g, '')
    .replace(/[#>*_`~|[\]-]/g, ' ')
  const cjk = text.match(/[\u3400-\u9fff\uf900-\ufaff]/g)?.length ?? 0
  const latin = text.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9\u00C0-\u024F]+(?:['’.-][A-Za-z0-9]+)*/g)?.length ?? 0
  const chars = text.replace(/\s/g, '').length
  return { words: cjk + latin, chars }
}

function DocStats({ markdown, headingCount, updatedAt }: { markdown: string; headingCount: number; updatedAt: number }) {
  const { words, chars } = useMemo(() => countWords(markdown), [markdown])
  const minutes = Math.max(1, Math.round(words / 400))
  return (
    <footer
      aria-label="文档统计信息"
      className="tabular sticky bottom-0 z-15 flex h-[calc(var(--statusbar-h)+var(--safe-b))] items-center gap-4 border-t border-line-subtle bg-[color-mix(in_oklab,var(--bg-editor)_88%,transparent)] px-4 pb-(--safe-b) text-[11.5px] whitespace-nowrap text-ink-4 backdrop-blur-md md:px-5"
    >
      <span>{words.toLocaleString()} 字</span>
      <span>{chars.toLocaleString()} 字符</span>
      <span>约 {minutes} 分钟读完</span>
      {headingCount > 0 && <span className="max-sm:hidden">{headingCount} 节</span>}
      <span className="flex-1" />
      {updatedAt > 0 && <span className="max-md:hidden">更新于 {new Date(updatedAt).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}</span>}
    </footer>
  )
}
