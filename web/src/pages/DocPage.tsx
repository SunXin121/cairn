import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { api, ApiError, formatTime, nodePath, type Doc, type NodeType, type TemplateSummary, type TreeNode } from '../api'
import Backlinks from '../components/Backlinks'
import { confirmDialog, copyText, Modal, ModalBody, mount, openMenu, toast } from '../components/dialog'
import DocMetaBar, { type DocMetadataPatch } from '../components/DocMetaBar'
import { exportMarkdown } from '../components/ExportDialog'
import { openSaveAsTemplateDialog, openTemplateDialog } from '../components/TemplateDialog'
import {
  IconCamera,
  IconCards,
  IconCheck,
  IconClock,
  IconCode,
  IconCopy,
  IconCopyPlus,
  IconDocPlus,
  IconDownload,
  IconEdit,
  IconEye,
  IconForward,
  IconFullWidth,
  IconHistory,
  IconHome,
  IconList,
  IconMore,
  IconPrinter,
  IconRefresh,
  IconShare,
  IconSparkles,
  IconSplit,
  IconStandardWidth,
  IconStar,
  IconTable,
  IconTrash,
  IconUsers,
  NodeIcon,
  RepoMark,
} from '../components/icons'
import { openNodeMembersDialog } from '../components/NodeMembersDialog'
import Outline, { parseHeadings, type Heading } from '../components/Outline'
import { Crumb, RowIcon } from '../components/page'
import PageHeader, { AncestorCrumbs, Crumbs } from '../components/PageHeader'
import { openShareDialog } from '../components/ShareDialog'
import ShareMarkdownView from '../components/ShareMarkdownView'
import { Badge, Button, cn, EmptyState, IconButton, Loading, Segmented } from '../components/ui'
import { useWindowed } from '../components/useWindowed'
import VersionsPanel from '../components/VersionsPanel'
import { makeLineDelta, utf8ByteLength } from '../delta'
import Editor, { type EditorHandle } from '../editor/Editor'
import {
  blockIndexForSourceLine,
  extractBlockLineOffsets,
  sourceLineForBlockIndex,
} from '../editor/lineSync'
import SourceEditor, { type SourceEditorHandle } from '../editor/SourceEditor'
import { setPageMeta } from '../seo'
import { nodeTitle, useStore } from '../store'
import { merge3 } from '../sync/diff3'
import { onDocUpdated } from '../sync/realtime'
import { toggleFullWidth, useFullWidth } from '../theme'
import { emitAppEvent } from '../events'
import { usePaneContext, useWorkspace } from '../workspace/WorkspaceContext'

const DiffView = lazy(() => import('../components/DiffView'))
const EMPTY_KIDS = new Map<string | null, TreeNode[]>()

type Status = 'saved' | 'dirty' | 'saving' | 'error' | 'conflict'
type EditMode = 'wysiwyg' | 'split' | 'source'

export default function DocPage({
  repoIdOverride,
  docIdOverride,
  isSecondaryPane,
}: {
  repoIdOverride?: string
  docIdOverride?: string
  isSecondaryPane?: boolean
} = {}) {
  const params = useParams() as { repoId?: string; docId?: string }
  const repoId = repoIdOverride ?? params.repoId ?? ''
  const docId = docIdOverride ?? params.docId ?? ''
  return <DocPageInstance key={docId} repoId={repoId} docId={docId} isSecondaryPane={isSecondaryPane} />
}

function DocPageInstance({
  repoId,
  docId,
  isSecondaryPane,
}: {
  repoId: string
  docId: string
  isSecondaryPane?: boolean
}) {
  const { patchNode, repos, loadSharedNodes, treeRepoId, treeById, treeChildrenMap, loadTree, loadRepos, pinnedIds, togglePin, loadPins } = useStore()
  const navigate = useNavigate()
  const ws = useWorkspace()
  const { scrollContainerRef } = usePaneContext()
  const paneRootRef = useRef<HTMLDivElement>(null)
  const docMainRef = useRef<HTMLElement>(null)
  const [doc, setDoc] = useState<Doc | null>(null)
  const [error, setError] = useState('')
  const [title, setTitle] = useState('')
  const [docIcon, setDocIcon] = useState('')
  const [docTags, setDocTags] = useState<string[]>([])
  const [docProps, setDocProps] = useState<Record<string, any>>({})

  const [editMode, setEditMode] = useState<EditMode>('wysiwyg')
  const [syncBlockIndex, setSyncBlockIndex] = useState(0)
  const [syncSourceLine, setSyncSourceLine] = useState(1)
  const [livePreviewMd, setLivePreviewMd] = useState('')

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
  const [isShared, setIsShared] = useState(false)
  const [quickTemplates, setQuickTemplates] = useState<TemplateSummary[]>([])
  const [applyingQuickTpl, setApplyingQuickTpl] = useState<string | null>(null)

  const editorHandleRef = useRef<EditorHandle | null>(null)
  const sourceHandleRef = useRef<SourceEditorHandle | null>(null)
  const md = useRef('')
  const getMd = useRef<() => string>(() => md.current)
  const savedMd = useRef('')
  const savedTitle = useRef('')
  const titleRef = useRef('')
  const metaRef = useRef<{ icon: string; tags: string[]; properties: Record<string, any> }>({
    icon: '',
    tags: [],
    properties: {},
  })
  const base = useRef(0)
  const dirty = useRef(false)
  const saving = useRef<Promise<void> | null>(null)
  const timer = useRef<number>(0)
  const previewTimer = useRef<number>(0)
  const titleEl = useRef<HTMLTextAreaElement>(null)
  const active = useRef(true)
  const loadRequest = useRef(0)
  const deleted = useRef(false)

  useEffect(() => {
    if (treeRepoId !== repoId) loadTree(repoId).catch(() => {})
  }, [repoId, treeRepoId, loadTree])

  const kids = treeRepoId === repoId ? treeChildrenMap : EMPTY_KIDS
  const childNodes = useMemo(() => kids.get(docId) ?? [], [kids, docId])
  const hasChildren = childNodes.length > 0
  const isEmptyDoc = !stats.trim()
  const isPinned = pinnedIds.has(docId)
  const fullWidth = useFullWidth()
  const repo = repos.find((r) => r.id === repoId)
  const effectiveRole = doc?.role ?? repo?.role ?? 'owner'
  const isViewer = effectiveRole === 'viewer'
  const isRepoAccessible = doc ? Boolean(doc.repo_accessible ?? repo) : Boolean(repo)
  const canRepoEdit = Boolean(repo && repo.role !== 'viewer')
  const parentTreeNode = doc?.parent_id && treeRepoId === repoId ? treeById.get(doc.parent_id) : undefined
  const canStructureEdit = canRepoEdit || Boolean(parentTreeNode?.can_edit_subtree)
  const isHomeDoc = Boolean(repo && repo.home_doc_id === docId)
  const showEmptyTemplateBar = Boolean(!isViewer && isRepoAccessible && doc && doc.markdown.trim() === '' && isEmptyDoc && status === 'saved')

  useEffect(() => {
    if (!showEmptyTemplateBar) return
    let alive = true
    api
      .templates({ kind: 'doc', repo_id: repoId })
      .then((list) => {
        if (alive) setQuickTemplates(list.slice(0, 3))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [showEmptyTemplateBar, repoId])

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
      const nextIcon = d.icon ?? ''
      const nextTags = d.tags ?? []
      const nextProps = d.properties ?? {}
      setDocIcon(nextIcon)
      setDocTags(nextTags)
      setDocProps(nextProps)
      metaRef.current = { icon: nextIcon, tags: nextTags, properties: nextProps }

      md.current = d.markdown
      getMd.current = () => d.markdown
      savedMd.current = d.markdown
      savedTitle.current = d.title
      setLivePreviewMd(d.markdown)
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

  const refreshShareBadge = useCallback(() => {
    if (!canRepoEdit) return () => {}
    let alive = true
    api
      .shares({ target_type: 'node', target_id: docId })
      .then((list) => {
        if (!alive) return
        setIsShared(list.some((s) => s.enabled && (!s.expires_at || s.expires_at > Date.now())))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [docId, canRepoEdit])

  useEffect(() => refreshShareBadge(), [refreshShareBadge])

  const save = useCallback(
    async (opts: { force?: boolean; snapshot?: boolean } = {}) => {
      while (saving.current) await saving.current
      if (deleted.current || (statusRef.current === 'conflict' && !opts.force)) return
      if (!dirty.current && !opts.snapshot) return
      clearTimeout(timer.current)
      dirty.current = false
      const markdown = (md.current = getMd.current())
      const curTitle = titleRef.current
      const curMeta = metaRef.current
      setHeadings(parseHeadings(markdown))
      setStats(markdown)
      if (markdown === savedMd.current && curTitle === savedTitle.current && !opts.snapshot && !opts.force) {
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
                title: curTitle,
                icon: curMeta.icon,
                tags: curMeta.tags,
                properties: curMeta.properties,
                base_updated_at: base.current,
                force: opts.force,
                snapshot: opts.snapshot,
              })
            } catch (e) {
              if (!(e instanceof ApiError && e.status === 412)) throw e
            }
          }
        }
        return api.saveDoc(docId, {
          markdown,
          title: curTitle,
          icon: curMeta.icon,
          tags: curMeta.tags,
          properties: curMeta.properties,
          base_updated_at: base.current,
          force: opts.force,
          snapshot: opts.snapshot,
        })
      }
      const p = sendSave()
        .then((r) => {
          savedMd.current = markdown
          savedTitle.current = curTitle
          base.current = r.updated_at
          setSavedAt(r.updated_at)
          patchNode(docId, {
            title: r.title,
            icon: r.icon ?? curMeta.icon,
            tags: r.tags ?? curMeta.tags,
            updated_at: r.updated_at,
          })
          setStatus(dirty.current ? 'dirty' : 'saved')
        })
        .catch(async (e) => {
          dirty.current = true
          if (e instanceof ApiError && e.status === 409) {
            try {
              const remote = await api.doc(docId)
              if (!active.current) return
              const m = merge3(savedMd.current, getMd.current(), remote.markdown)
              if (!m.conflict) {
                savedMd.current = remote.markdown
                savedTitle.current = remote.title
                base.current = remote.content_updated_at
                md.current = m.merged
                getMd.current = () => m.merged
                setLivePreviewMd(m.merged)
                setHeadings(parseHeadings(m.merged))
                setStats(m.merged)
                setMountKey((k) => k + 1)
                dirty.current = m.merged !== remote.markdown || titleRef.current !== remote.title
                toast('已自动合并外部更新')
                if (dirty.current) {
                  timer.current = window.setTimeout(() => void save(), 150)
                } else {
                  setStatus('saved')
                }
                return
              }
            } catch {
              /* fall through to conflict banner */
            }
            setStatus('conflict')
          } else {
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
    if (statusRef.current !== 'dirty') setStatus('dirty')
    clearTimeout(timer.current)
    const delay = md.current.length > 200_000 ? 3000 : 1000
    timer.current = window.setTimeout(() => {
      if (statusRef.current !== 'conflict') save()
    }, delay)
  }, [save, setStatus])

  const handleMetaUpdate = useCallback(
    (patch: DocMetadataPatch) => {
      const next = {
        icon: patch.icon !== undefined ? patch.icon : metaRef.current.icon,
        tags: patch.tags !== undefined ? patch.tags : metaRef.current.tags,
        properties: patch.properties !== undefined ? patch.properties : metaRef.current.properties,
      }
      metaRef.current = next
      setDocIcon(next.icon)
      setDocTags(next.tags)
      setDocProps(next.properties)
      patchNode(docId, { icon: next.icon, tags: next.tags })
      if (dirty.current) {
        schedule()
        return
      }
      // Metadata-only update: preserves backend `content_updated_at` so `base.current` never races with prose autosaves
      api
        .saveDoc(docId, patch)
        .then((r) => {
          patchNode(docId, {
            icon: r.icon ?? next.icon,
            tags: r.tags ?? next.tags,
            updated_at: r.updated_at,
          })
        })
        .catch((e: any) => toast(e.message || '保存文档属性失败'))
    },
    [docId, patchNode, schedule],
  )

  // Bidirectional `< 16ms` mode switch with top-level block <-> source line synchronization
  const switchEditMode = useCallback(
    (nextMode: EditMode) => {
      if (nextMode === editMode) return
      const currentMarkdown = getMd.current()
      md.current = currentMarkdown
      getMd.current = () => currentMarkdown
      setLivePreviewMd(currentMarkdown)
      setHeadings(parseHeadings(currentMarkdown))
      setStats(currentMarkdown)

      const offsets = extractBlockLineOffsets(currentMarkdown)
      if (editMode === 'wysiwyg' && (nextMode === 'source' || nextMode === 'split')) {
        const bIdx = editorHandleRef.current?.getActiveBlockIndex() ?? 0
        setSyncBlockIndex(bIdx)
        setSyncSourceLine(sourceLineForBlockIndex(offsets, bIdx))
        editorHandleRef.current = null
      } else if ((editMode === 'source' || editMode === 'split') && nextMode === 'wysiwyg') {
        const lineNo = sourceHandleRef.current?.getActiveLine() ?? syncSourceLine
        setSyncSourceLine(lineNo)
        setSyncBlockIndex(blockIndexForSourceLine(offsets, lineNo))
        sourceHandleRef.current = null
      }
      setEditMode(nextMode)
    },
    [editMode, syncSourceLine],
  )

  useEffect(() => {
    if (isViewer) return
    const ownsShortcut = () => {
      const activeEl = document.activeElement
      if (paneRootRef.current?.contains(activeEl)) return true
      if (!isSecondaryPane && (!activeEl || activeEl === document.body)) return true
      return false
    }
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (!ownsShortcut()) return
        e.preventDefault()
        save({ snapshot: true }).then(() => toast('已保存'))
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === '/') {
        if (!ownsShortcut()) return
        e.preventDefault()
        switchEditMode(editMode === 'wysiwyg' ? 'source' : 'wysiwyg')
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
      clearTimeout(previewTimer.current)
      if (dirty.current && statusRef.current !== 'conflict') save()
    }
  }, [isViewer, save, editMode, switchEditMode, isSecondaryPane])

  // Live SSE / Cross-tab `doc.updated` subscription with 3-way line merge (`merge3`)
  useEffect(() => {
    return onDocUpdated(async (ev) => {
      if (ev.doc_id !== docId || !active.current || deleted.current) return
      if (ev.updated_at && ev.updated_at <= base.current && !dirty.current) return
      while (saving.current) await saving.current
      if (!active.current || deleted.current) return

      try {
        const remote = await api.doc(docId)
        if (!active.current || deleted.current) return

        // Sync metadata if changed externally
        if (remote.icon !== undefined && remote.icon !== metaRef.current.icon) {
          setDocIcon(remote.icon)
          metaRef.current.icon = remote.icon
        }
        if (remote.tags && JSON.stringify(remote.tags) !== JSON.stringify(metaRef.current.tags)) {
          setDocTags(remote.tags)
          metaRef.current.tags = remote.tags
        }
        if (remote.properties && JSON.stringify(remote.properties) !== JSON.stringify(metaRef.current.properties)) {
          setDocProps(remote.properties)
          metaRef.current.properties = remote.properties
        }

        if (!dirty.current) {
          if (remote.markdown === savedMd.current && remote.title === savedTitle.current) {
            base.current = remote.content_updated_at
            return
          }
          const scrollY = window.scrollY
          setDoc(remote)
          setTitle(remote.title)
          titleRef.current = remote.title
          md.current = remote.markdown
          getMd.current = () => remote.markdown
          savedMd.current = remote.markdown
          savedTitle.current = remote.title
          base.current = remote.content_updated_at
          setSavedAt(remote.content_updated_at)
          setLivePreviewMd(remote.markdown)
          setHeadings(parseHeadings(remote.markdown))
          setStats(remote.markdown)
          setMountKey((k) => k + 1)
          requestAnimationFrame(() => window.scrollTo(0, scrollY))
          return
        }

        // Local has unsaved edits: run 3-way line merge against `savedMd.current`
        const localNow = getMd.current()
        const m = merge3(savedMd.current, localNow, remote.markdown)
        if (!m.conflict) {
          const scrollY = window.scrollY
          savedMd.current = remote.markdown
          savedTitle.current = remote.title
          base.current = remote.content_updated_at
          if (titleRef.current === doc?.title && remote.title !== titleRef.current) {
            setTitle(remote.title)
            titleRef.current = remote.title
          }
          md.current = m.merged
          getMd.current = () => m.merged
          setLivePreviewMd(m.merged)
          setHeadings(parseHeadings(m.merged))
          setStats(m.merged)
          if (m.merged !== localNow) {
            setMountKey((k) => k + 1)
            requestAnimationFrame(() => window.scrollTo(0, scrollY))
          }
          dirty.current = m.merged !== remote.markdown || titleRef.current !== remote.title
          toast('已自动合并外部更新')
          if (dirty.current) {
            void save()
          } else {
            setStatus('saved')
          }
        } else {
          setStatus('conflict')
        }
      } catch {
        /* ignore transient fetch failure */
      }
    })
  }, [docId, doc?.title, save, setStatus])

  useEffect(() => {
    if (doc && !isSecondaryPane) setPageMeta({ title: `${title.trim() || '无标题文档'} - Cairn` })
  }, [title, doc, isSecondaryPane])

  useEffect(() => {
    const el = titleEl.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = el.scrollHeight + 'px'
    }
  }, [title, doc])

  const onWysiwygChange = useCallback(
    (get: () => string) => {
      getMd.current = get
      if (isEmptyDoc) {
        const handle = editorHandleRef.current
        const nonEmpty = handle?.isEmpty ? !handle.isEmpty() : Boolean(get().trim())
        if (nonEmpty) setStats('·')
      }
      schedule()
    },
    [schedule, isEmptyDoc],
  )

  const onSourceChange = useCallback(
    (get: () => string) => {
      getMd.current = get
      if (isEmptyDoc) {
        const handle = sourceHandleRef.current
        const nonEmpty = handle?.isEmpty ? !handle.isEmpty() : Boolean(get().trim())
        if (nonEmpty) setStats('·')
      }
      schedule()
      if (editMode === 'split') {
        clearTimeout(previewTimer.current)
        previewTimer.current = window.setTimeout(() => {
          setLivePreviewMd(get())
        }, 90)
      }
    },
    [schedule, editMode, isEmptyDoc],
  )

  const applyQuickTemplate = async (tpl: TemplateSummary) => {
    setApplyingQuickTpl(tpl.id)
    try {
      await api.applyTemplate(tpl.id, {
        target_doc_id: docId,
        ...(titleRef.current.trim() ? { title: titleRef.current.trim() } : {}),
      })
      await Promise.all([load(), loadTree(repoId)])
      toast(`已应用模板「${tpl.title}」`)
    } catch (e: any) {
      toast(e?.message || '应用模板失败')
    } finally {
      setApplyingQuickTpl(null)
    }
  }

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

  const toggleHomeDoc = async () => {
    try {
      const nextHomeId = isHomeDoc ? '' : docId
      await api.updateRepo(repoId, { home_doc_id: nextHomeId })
      await loadRepos()
      toast(nextHomeId ? '已设为知识库导读首页' : '已取消导读首页')
    } catch (e: any) {
      toast(e.message)
    }
  }

  const showConflictDiff = async () => {
    try {
      const remote = await api.doc(docId)
      const local = getMd.current()
      mount((close) => (
        <Modal title="版本差异对比" onClose={close} wide className="sm:max-w-[880px]">
          <ModalBody className="max-h-[min(68vh,620px)] overflow-auto p-0">
            <Suspense fallback={<Loading />}>
              <DiffView oldText={remote.markdown} newText={local} oldLabel="服务器" newLabel="本地" />
            </Suspense>
          </ModalBody>
        </Modal>
      ))
    } catch (e: any) {
      toast(e.message)
    }
  }

  const share = () =>
    openShareDialog(
      { target_type: 'node', target_id: docId, title: titleRef.current || '无标题文档' },
      () => void refreshShareBadge(),
    )

  const copyMarkdown = () => {
    const heading = titleRef.current.trim() || '无标题文档'
    const body = getMd.current().trim()
    void copyText(body ? `# ${heading}\n\n${body}\n` : `# ${heading}\n`, '已复制 Markdown 原文')
  }

  const exportPdfDocument = () => {
    const currentMarkdown = getMd.current()
    void import('../components/PdfExportDialog').then((m) =>
      m.openPdfExportDialog({
        title: titleRef.current.trim() || '无标题文档',
        markdown: currentMarkdown,
        icon: metaRef.current.icon,
        tags: metaRef.current.tags,
        properties: metaRef.current.properties,
        updatedAt: savedAt || doc?.updated_at,
      }),
    )
  }

  const openCollab = () =>
    openNodeMembersDialog(
      {
        id: docId,
        repo_id: repoId,
        type: 'doc',
        title: titleRef.current || '无标题文档',
        repo_accessible: isRepoAccessible,
      },
      {
        onChanged: () => {
          load().catch(() => {})
          loadTree(repoId).catch(() => {})
          loadSharedNodes().catch(() => {})
        },
        onLeft: () => {
          loadSharedNodes().catch(() => {})
          if (!isRepoAccessible) navigate('/shared')
          else load().catch(() => {})
        },
      },
    )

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
        label: '在右侧分屏打开',
        icon: <IconSplit />,
        hidden: Boolean(isSecondaryPane),
        onClick: () => {
          const target = `/r/${repoId}/d/${docId}`
          if (ws) ws.openSplit(target)
          else emitAppEvent('qj-split-open', target)
        },
      },
      {
        label: isHomeDoc ? '取消设为导读首页' : '设为知识库导读首页',
        icon: <IconHome />,
        hidden: !canRepoEdit,
        onClick: toggleHomeDoc,
      },
      {
        label: fullWidth ? '切换为标准宽度' : '切换为全宽显示',
        icon: fullWidth ? <IconStandardWidth /> : <IconFullWidth />,
        onClick: () => {
          toggleFullWidth()
        },
      },
      {
        label: doc?.member_count && doc.member_count > 0 ? `协作成员 (${doc.member_count})` : '协作成员',
        icon: <IconUsers />,
        divider: true,
        onClick: openCollab,
      },
      { label: '分享文档', icon: <IconShare />, hidden: !canRepoEdit, onClick: share },
      { label: '复制 Markdown 原文', icon: <IconCopy />, divider: true, onClick: copyMarkdown },
      {
        label: '导出 PDF…',
        icon: <IconPrinter />,
        onClick: exportPdfDocument,
      },
      {
        label: '导出 Markdown (.zip)',
        icon: <IconDownload />,
        onClick: async () => {
          if (!isViewer) await save()
          await exportMarkdown('doc', docId)
        },
      },
      {
        label: '另存为文档模板…',
        icon: <IconSparkles />,
        divider: true,
        hidden: isViewer,
        onClick: async () => {
          await save()
          openSaveAsTemplateDialog({
            fromNodeId: docId,
            kind: 'doc',
            defaultTitle: titleRef.current.trim() || '未命名文档模板',
            defaultIcon: docIcon,
            repoId: canRepoEdit ? repoId : undefined,
          })
        },
      },
      {
        label: '创建副本',
        icon: <IconCopyPlus />,
        hidden: !canStructureEdit,
        onClick: async () => {
          await save()
          const copy = await api.duplicateNode(docId)
          await loadTree(repoId)
          loadRepos().catch(() => {})
          toast(`已创建副本「${nodeTitle(copy)}」`)
          navigate(nodePath(copy))
        },
      },
      {
        label: '保存版本快照',
        icon: <IconCamera />,
        hidden: isViewer,
        onClick: () => save({ snapshot: true }).then(() => toast('已保存快照')),
      },
      {
        label: '删除文档',
        icon: <IconTrash />,
        danger: true,
        divider: true,
        hidden: !canStructureEdit,
        onClick: async () => {
          if (hasChildren && !(await confirmDialog('确定删除这篇文档及其子页面吗？可在回收站中恢复。', { danger: true, okText: '删除' }))) return
          const deletedTitle = titleRef.current.trim() || '无标题文档'
          await save()
          dirty.current = false
          await api.deleteNode(docId)
          deleted.current = true
          await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
          if (isRepoAccessible) navigate(`/r/${repoId}`)
          else if (parentTreeNode) navigate(nodePath(parentTreeNode))
          else navigate('/shared')
          toast(`已将「${deletedTitle}」移入回收站`, {
            ms: 4800,
            action: canRepoEdit
              ? {
                  label: '撤销',
                  onClick: async () => {
                    await api.restoreTrash('node', docId)
                    await Promise.all([loadTree(repoId), loadRepos(), loadPins()])
                    toast('已恢复文档')
                    navigate(`/r/${repoId}/d/${docId}`)
                  },
                }
              : undefined,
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
    <div ref={paneRootRef} className={cn('flex flex-col bg-editor', isSecondaryPane ? 'min-h-full' : 'min-h-dvh')}>
      <PageHeader className="backdrop-blur-xl backdrop-saturate-180 bg-(--glass-bg,color-mix(in_oklab,var(--bg-editor)_82%,transparent))">
        <Crumbs>
          {isRepoAccessible && repo ? (
            <Crumb to={`/r/${repoId}`} icon={<RepoMark repo={repo} size={18} />}>
              {repo.name}
            </Crumb>
          ) : (
            <Crumb to="/shared" icon={<IconUsers width={15} height={15} />}>
              与我共享
            </Crumb>
          )}
          <AncestorCrumbs repoId={repoId} parentId={doc.parent_id} />
          <Crumb current icon={docIcon ? <NodeIcon icon={docIcon} type="doc" size={15} /> : undefined}>
            {title.trim() || '无标题文档'}
          </Crumb>
          {isHomeDoc && (
            <span
              title="知识库导读首页"
              aria-label="知识库导读首页"
              className="inline-grid size-5 shrink-0 place-items-center rounded-full bg-accent-soft text-accent @max-2xl:hidden"
            >
              <IconHome width={11.5} height={11.5} />
            </span>
          )}
          {isViewer ? (
            <span
              title="只读权限"
              aria-label="只读权限"
              className="inline-grid size-5 shrink-0 place-items-center rounded-full bg-active text-ink-3"
            >
              <IconEye width={11.5} height={11.5} />
            </span>
          ) : (
            <SaveState status={status} label={statusText[status]} />
          )}
        </Crumbs>

        {!isViewer && (
          <Segmented<EditMode>
            size="sm"
            label="编辑模式切换 (Ctrl+/)"
            className="@max-sm:hidden"
            value={editMode}
            onChange={switchEditMode}
            options={[
              {
                value: 'wysiwyg',
                icon: <IconEdit width={13.5} height={13.5} />,
                title: '所见即所得编辑 (Ctrl+/)',
              },
              {
                value: 'split',
                icon: <IconSplit width={13.5} height={13.5} />,
                title: '分栏实时预览',
              },
              {
                value: 'source',
                icon: <IconCode width={13.5} height={13.5} />,
                title: 'Markdown 源码 (Ctrl+/)',
              },
            ]}
          />
        )}

        <IconButton
          tooltipSide="bottom"
          label={isPinned ? '取消收藏置顶' : '收藏置顶'}
          className={cn('@max-sm:hidden', isPinned && 'text-warning hover:text-warning')}
          onClick={async () => {
            const on = await togglePin(docId)
            toast(on ? '已加入收藏置顶' : '已取消收藏置顶')
          }}
        >
          <IconStar width={15} height={15} fill={isPinned ? 'currentColor' : 'none'} />
        </IconButton>

        <IconButton
          tooltipSide="bottom"
          label={fullWidth ? '切换为标准宽度' : '切换为全宽显示'}
          className="@max-lg:hidden"
          active={fullWidth}
          onClick={toggleFullWidth}
        >
          {fullWidth ? <IconStandardWidth width={15} height={15} /> : <IconFullWidth width={15} height={15} />}
        </IconButton>

        {headings.length > 0 && (
          <IconButton
            tooltipSide="bottom"
            label="文档大纲"
            active={outlineOpen}
            onClick={() => setOutlineOpen((v) => !v)}
          >
            <IconList width={15.5} height={15.5} />
          </IconButton>
        )}

        {!isSecondaryPane && !ws?.splitPath && (
          <IconButton
            tooltipSide="bottom"
            label="在右侧分屏打开 (Ctrl+Shift+\\)"
            className="@max-3xl:hidden"
            onClick={() => ws?.openSplit(`/r/${repoId}/d/${docId}`)}
          >
            <IconSplit width={15} height={15} />
          </IconButton>
        )}

        <IconButton
          tooltipSide="bottom"
          label={doc.member_count && doc.member_count > 0 ? `协作成员 (${doc.member_count})` : '协作成员'}
          badge={doc.member_count && doc.member_count > 0 ? doc.member_count : undefined}
          className={cn('@max-lg:hidden', Boolean(doc.member_count && doc.member_count > 0) && 'text-accent')}
          onClick={openCollab}
        >
          <IconUsers width={15.5} height={15.5} />
        </IconButton>

        {canRepoEdit && (
          <IconButton
            tooltipSide="bottom"
            label={isShared ? '公开分享已开启（点击管理链接）' : '分享文档'}
            active={isShared}
            badge={isShared ? true : undefined}
            className="@max-md:hidden"
            onClick={share}
          >
            <IconShare width={15} height={15} />
          </IconButton>
        )}

        <IconButton
          tooltipSide="bottom"
          label="导出文档"
          className="@max-xl:hidden"
          onClick={(e) =>
            openMenu(e.currentTarget, [
              {
                label: '导出 PDF…',
                icon: <IconPrinter />,
                onClick: exportPdfDocument,
              },
              {
                label: '导出 Markdown (.zip)',
                icon: <IconDownload />,
                onClick: async () => {
                  if (!isViewer) await save()
                  await exportMarkdown('doc', docId)
                },
              },
              {
                label: '复制 Markdown 原文',
                icon: <IconCopy />,
                divider: true,
                onClick: copyMarkdown,
              },
            ])
          }
        >
          <IconDownload width={15} height={15} />
        </IconButton>

        <IconButton
          tooltipSide="bottom"
          label="历史版本"
          onClick={async () => {
            if (!isViewer) await save()
            setVersionsOpen(true)
          }}
        >
          <IconHistory width={15.5} height={15.5} />
        </IconButton>

        <IconButton tooltipSide="bottom" label="更多操作" onClick={(e) => more(e.currentTarget)}>
          <IconMore width={16} height={16} />
        </IconButton>
      </PageHeader>

      {status === 'conflict' && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-1.5 border-b border-[color-mix(in_oklab,var(--warning)_35%,transparent)] bg-[color-mix(in_oklab,var(--warning)_10%,var(--bg-editor))] px-4 py-2 text-[12px] text-ink backdrop-blur-md md:px-6"
        >
          <span className="mr-auto font-medium">检测到外部版本冲突</span>
          <Button size="sm" icon={<IconEye width={13} height={13} />} onClick={showConflictDiff}>
            差异
          </Button>
          <Button size="sm" icon={<IconRefresh width={13} height={13} />} onClick={load}>
            加载最新
          </Button>
          <Button size="sm" variant="danger" icon={<IconCheck width={13} height={13} />} onClick={() => save({ force: true })}>
            覆盖
          </Button>
        </div>
      )}

      <div className="flex flex-1 items-start">
        <main
          ref={docMainRef}
          id={isSecondaryPane ? undefined : 'main-content'}
          data-doc-id={doc.id}
          data-save-status={status}
          className="doc-main min-w-0 flex-1"
        >
          <article
            className={cn(
              'mx-auto w-full px-5 pt-8 pb-[26vh] @2xl:px-10 @2xl:pt-11 @4xl:pt-13',
              !isViewer && editMode === 'split'
                ? 'max-w-[1520px] @4xl:px-8'
                : 'max-w-[calc(var(--prose-width)+128px)] @4xl:px-16',
            )}
          >
            <DocMetaBar
              repoId={repoId}
              icon={docIcon}
              tags={docTags}
              properties={docProps}
              readOnly={isViewer}
              onUpdate={handleMetaUpdate}
            >
              {isViewer ? (
                <h1
                  className="m-0 block w-full break-words text-[30px] leading-[1.18] font-bold tracking-[-0.028em] text-ink @2xl:text-[36px] @4xl:text-[40px]"
                  style={{ fontFamily: 'var(--prose-font)' }}
                >
                  {title.trim() || '无标题文档'}
                </h1>
              ) : (
                <textarea
                  ref={titleEl}
                  aria-label="文档标题"
                  className="block w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-[30px] leading-[1.18] font-bold tracking-[-0.028em] text-ink outline-none placeholder:text-ink-4 focus-visible:outline-none @2xl:text-[36px] @4xl:text-[40px]"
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
                      if (editMode === 'wysiwyg') {
                        docMainRef.current?.querySelector<HTMLElement>('.ProseMirror')?.focus()
                      } else {
                        sourceHandleRef.current?.focus()
                      }
                    }
                  }}
                />
              )}
            </DocMetaBar>

            {showEmptyTemplateBar && quickTemplates.length > 0 && (
              <div
                aria-label="快速应用模板"
                className="qj-no-print mb-6 inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-2xl border border-line-subtle bg-surface/70 px-2.5 py-1.5 text-[12px] text-ink-3 backdrop-blur-md"
              >
                <span className="inline-grid size-6 place-items-center rounded-lg bg-accent-softer text-accent" aria-hidden>
                  <IconSparkles width={13} height={13} />
                </span>
                {quickTemplates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    disabled={applyingQuickTpl !== null}
                    onClick={() => void applyQuickTemplate(tpl)}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-line-subtle bg-editor px-2.5 py-1 text-[12px] font-medium text-ink-2 transition-colors hover:border-accent hover:bg-accent-softer hover:text-ink disabled:opacity-50"
                  >
                    <NodeIcon icon={tpl.icon} type="doc" size={13} />
                    <span>{tpl.title}</span>
                  </button>
                ))}
                <IconButton
                  size="sm"
                  label="浏览全部模板"
                  onClick={() =>
                    openTemplateDialog({
                      repoId,
                      defaultKind: 'doc',
                      targetDocId: doc.id,
                      onApplied: () => {
                        void load()
                        loadTree(repoId).catch(() => {})
                      },
                    })
                  }
                >
                  <IconMore width={13.5} height={13.5} />
                </IconButton>
              </div>
            )}

            {isViewer ? (
              <Editor
                key={doc.id + ':readonly:' + mountKey}
                value={md.current}
                readonly
                compact={hasChildren && isEmptyDoc}
              />
            ) : editMode === 'wysiwyg' ? (
              <Editor
                key={doc.id + ':wysiwyg:' + mountKey}
                value={md.current}
                initialBlockIndex={syncBlockIndex}
                compact={hasChildren && isEmptyDoc}
                onChange={onWysiwygChange}
                onReady={(handle) => {
                  editorHandleRef.current = handle
                  getMd.current = handle.getMarkdown
                }}
              />
            ) : editMode === 'source' ? (
              <SourceEditor
                key={doc.id + ':source:' + mountKey}
                value={md.current}
                initialLine={syncSourceLine}
                onChange={onSourceChange}
                onReady={(handle) => {
                  sourceHandleRef.current = handle
                  getMd.current = handle.getMarkdown
                }}
              />
            ) : (
              <div className="grid grid-cols-1 items-start gap-6 @4xl:grid-cols-2">
                <div className="min-w-0">
                  <SourceEditor
                    key={doc.id + ':split:' + mountKey}
                    value={md.current}
                    initialLine={syncSourceLine}
                    onChange={onSourceChange}
                    onReady={(handle) => {
                      sourceHandleRef.current = handle
                      getMd.current = handle.getMarkdown
                    }}
                  />
                </div>
                <div className="min-w-0 rounded-2xl border border-line-subtle bg-surface/45 p-5 md:p-7">
                  <ShareMarkdownView markdown={livePreviewMd} />
                </div>
              </div>
            )}

            {hasChildren && (
              <SubpagesSection
                items={childNodes}
                kids={kids}
                pinnedIds={pinnedIds}
                prominent={isEmptyDoc}
                readOnly={isViewer}
                onNewDoc={() => createSubpage('doc')}
                onNewTable={() => createSubpage('table')}
              />
            )}
            <Backlinks nodeId={doc.id} repoId={repoId} />
          </article>
        </main>
        <Outline
          headings={headings}
          open={outlineOpen}
          onClose={() => setOutlineOpen(false)}
          containerRef={docMainRef}
          scrollRef={scrollContainerRef}
          onJumpToLine={(line) => sourceHandleRef.current?.scrollToLine(line)}
        />
      </div>

      <DocStats markdown={stats} headingCount={headings.length} updatedAt={savedAt} />

      {versionsOpen && (
        <VersionsPanel
          docId={docId}
          current={{ title: titleRef.current, markdown: getMd.current() }}
          readOnly={isViewer}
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
  readOnly,
  onNewDoc,
  onNewTable,
}: {
  items: TreeNode[]
  kids: Map<string | null, TreeNode[]>
  pinnedIds: Set<string>
  prominent: boolean
  readOnly?: boolean
  onNewDoc: () => void
  onNewTable: () => void
}) {
  const useVirtual = items.length > 60
  const pairCount = useVirtual ? Math.ceil(items.length / 2) : 0
  const win = useWindowed<HTMLDivElement>(pairCount, 76, 6)

  const renderCard = (child: TreeNode) => {
    const subCount = (kids.get(child.id) ?? []).length
    const pinned = pinnedIds.has(child.id)
    return (
      <Link
        key={child.id}
        to={nodePath(child)}
        onClick={(e) => {
          if (e.altKey) {
            e.preventDefault()
            emitAppEvent('qj-split-open', nodePath(child))
          }
        }}
        className="group flex items-center gap-3 rounded-xl border border-line-subtle bg-surface px-3.5 py-3 transition-[border-color,background-color,box-shadow] duration-(--dur-fast) hover:border-line hover:bg-hover hover:shadow-card"
      >
        <RowIcon accent={child.type === 'table'}>
          <NodeIcon icon={child.icon} type={child.type} />
        </RowIcon>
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
  }

  return (
    <section
      aria-label="子页面目录"
      className={cn(
        'qj-no-print border-t border-line-subtle',
        prominent ? 'mt-4 pt-5' : 'mt-14 pt-6',
      )}
    >
      <div className="mb-2.5 flex items-center gap-1.5">
        <IconCards width={13.5} height={13.5} className="shrink-0 text-ink-4" />
        <span className="tabular rounded-full bg-active px-1.5 py-px text-[11px] font-medium text-ink-3">{items.length}</span>
        <span className="flex-1" />
        {!readOnly && (
          <div className="flex items-center gap-0.5">
            <IconButton size="sm" label="新建子文档" onClick={onNewDoc}>
              <IconDocPlus width={14} height={14} />
            </IconButton>
            <IconButton size="sm" label="新建子表格" onClick={onNewTable}>
              <IconTable width={14} height={14} />
            </IconButton>
          </div>
        )}
      </div>
      {useVirtual ? (
        <div ref={win.listRef}>
          <div style={{ height: win.before }} />
          {Array.from({ length: win.end - win.start }, (_, offset) => {
            const rowIdx = win.start + offset
            const first = items[rowIdx * 2]
            const second = items[rowIdx * 2 + 1]
            return (
              <div key={first.id} data-row className="mb-2.5 grid gap-2.5 @xl:grid-cols-2 last:mb-0">
                {renderCard(first)}
                {second && renderCard(second)}
              </div>
            )
          })}
          <div style={{ height: win.after }} />
        </div>
      ) : (
        <div className="grid gap-2.5 @xl:grid-cols-2">{items.map(renderCard)}</div>
      )}
    </section>
  )
}

function SaveState({ status, label }: { status: Status; label: string }) {
  const tone =
    status === 'saved'
      ? 'bg-success/80'
      : status === 'conflict' || status === 'error'
        ? 'bg-danger'
        : status === 'saving'
          ? 'bg-accent animate-pulse'
          : 'bg-warning'
  const showAlertLabel = status === 'error' || status === 'conflict'
  return (
    <span
      className={cn(
        'ml-1.5 inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] whitespace-nowrap',
        showAlertLabel ? 'bg-[color-mix(in_oklab,var(--danger)_12%,transparent)] font-medium text-danger' : 'text-ink-4',
      )}
      role="status"
      aria-live="polite"
      aria-label={label}
      title={label}
    >
      <span className={cn('size-1.5 rounded-full transition-colors duration-(--dur-base)', tone)} />
      {showAlertLabel && <span>{status === 'conflict' ? '冲突' : '重试中'}</span>}
    </span>
  )
}

function isAsciiAlnum(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
}

function isLatinWordCode(c: number): boolean {
  return isAsciiAlnum(c) || (c >= 0x00c0 && c <= 0x024f)
}

function isCjkCode(c: number): boolean {
  return (c >= 0x3400 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff)
}

function isSpaceOrMdSyntax(c: number): boolean {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13)
  if (
    c === 35 || // #
    c === 42 || // *
    c === 45 || // -
    c === 62 || // >
    c === 91 || // [
    c === 93 || // ]
    c === 95 || // _
    c === 96 || // `
    c === 124 || // |
    c === 126 // ~
  ) {
    return true
  }
  return c === 160 || c === 0x3000 || c === 0xfeff || (c >= 0x2000 && c <= 0x200a)
}

/**
 * Zero-allocation `O(N)` `charCodeAt` word/character counter.
 * Avoids 7 intermediate full-document `String.replace` copies and 240k+ `.match()` array allocations on 1 MB docs.
 */
function countWords(md: string) {
  const len = md.length
  let cjk = 0
  let latin = 0
  let chars = 0
  let inLatin = false

  for (let i = 0; i < len; i++) {
    const c = md.charCodeAt(i)

    // Skip ```excalidraw\n...\n``` and ```drawio\n...\n``` drawing payload fences
    if (c === 96 && md.charCodeAt(i + 1) === 96 && md.charCodeAt(i + 2) === 96) {
      let fenceBodyStart = -1
      if (md.startsWith('excalidraw\n', i + 3)) fenceBodyStart = i + 14
      else if (md.startsWith('excalidraw\r\n', i + 3)) fenceBodyStart = i + 15
      else if (md.startsWith('drawio\n', i + 3)) fenceBodyStart = i + 10
      else if (md.startsWith('drawio\r\n', i + 3)) fenceBodyStart = i + 11
      if (fenceBodyStart !== -1) {
        const closeIdx = md.indexOf('\n```', fenceBodyStart - 1)
        if (closeIdx !== -1) {
          i = closeIdx + 3
          inLatin = false
          continue
        }
      }
    }

    // Skip `![alt](url)` image embeds
    if (c === 33 && md.charCodeAt(i + 1) === 91) {
      const closeBracket = md.indexOf(']', i + 2)
      if (closeBracket !== -1 && md.charCodeAt(closeBracket + 1) === 40) {
        const closeParen = md.indexOf(')', closeBracket + 2)
        if (closeParen !== -1) {
          i = closeParen
          continue
        }
      }
    }

    // Skip `](url)` link target while treating `]` as markdown delimiter whitespace
    if (c === 93 && md.charCodeAt(i + 1) === 40) {
      const closeParen = md.indexOf(')', i + 2)
      if (closeParen !== -1) {
        inLatin = false
        i = closeParen
        continue
      }
    }

    // Skip `<tag...>` inline HTML tags
    if (c === 60) {
      const closeAngle = md.indexOf('>', i + 1)
      if (closeAngle > i + 1) {
        i = closeAngle
        continue
      }
    }

    if (isSpaceOrMdSyntax(c)) {
      inLatin = false
      continue
    }

    chars++

    if (isCjkCode(c)) {
      cjk++
      inLatin = false
      continue
    }

    if (isLatinWordCode(c)) {
      if (!inLatin) {
        latin++
        inLatin = true
      }
      continue
    }

    if (inLatin && (c === 39 || c === 0x2019 || c === 46) && i + 1 < len && isAsciiAlnum(md.charCodeAt(i + 1))) {
      continue
    }

    inLatin = false
  }

  return { words: cjk + latin, chars }
}

function DocStats({ markdown, headingCount, updatedAt }: { markdown: string; headingCount: number; updatedAt: number }) {
  const { words, chars } = useMemo(() => countWords(markdown), [markdown])
  const minutes = Math.max(1, Math.round(words / 400))
  const updatedLabel = updatedAt > 0 ? formatTime(updatedAt) : ''
  return (
    <footer
      aria-label="文档统计信息"
      className="qj-no-print pointer-events-none sticky bottom-2.5 z-15 mt-auto flex justify-end px-3 pb-(--safe-b) @max-md:hidden"
    >
      <div
        title={[`${words.toLocaleString()} 字`, `${chars.toLocaleString()} 字符`, headingCount ? `${headingCount} 节` : '', updatedLabel]
          .filter(Boolean)
          .join(' · ')}
        className="tabular group/stats pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-(--glass-border,var(--border-subtle)) bg-(--glass-bg,color-mix(in_oklab,var(--bg-surface)_80%,transparent)) px-2.5 py-1 text-[11px] whitespace-nowrap text-ink-4 shadow-2xs backdrop-blur-xl transition-[opacity,border-color,color,box-shadow] duration-(--dur-fast) opacity-65 hover:border-line hover:text-ink-2 hover:opacity-100 hover:shadow-card"
      >
        <span>{words.toLocaleString()} 字</span>
        <span className="text-line-strong">·</span>
        <span>{minutes}m</span>
        <span className="hidden items-center gap-1.5 group-hover/stats:inline-flex">
          <span className="text-line-strong">·</span>
          <span>{chars.toLocaleString()} 字符</span>
          {headingCount > 0 && (
            <>
              <span className="text-line-strong">·</span>
              <span>{headingCount} 节</span>
            </>
          )}
          {updatedLabel && (
            <>
              <span className="text-line-strong @max-2xl:hidden">·</span>
              <span className="inline-flex items-center gap-1 @max-2xl:hidden">
                <IconClock width={10.5} height={10.5} />
                <span>{updatedLabel}</span>
              </span>
            </>
          )}
        </span>
      </div>
    </footer>
  )
}
