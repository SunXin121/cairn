import { Maximize2, Minimize2 } from 'lucide-react'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import {
  api,
  nodePath,
  type Doc,
  type Repo,
  type TemplateDetail,
  type TemplateKind,
  type TemplateSummary,
  type TreeNode,
} from '../api'
import { emitAppEvent } from '../events'
import {
  IconBoard,
  IconCalendar,
  IconChart,
  IconForm,
  IconGallery,
  IconGantt,
  IconGrid,
} from '../table/icons'
import { fieldTypeLabel, type ViewType } from '../table/types'
import { confirmDialog, Modal, ModalActions, ModalBody, mount, openPopover, toast } from './dialog'
import IconPicker from './IconPicker'
import {
  IconCheck,
  IconClose,
  IconDoc,
  IconEye,
  IconGlobe,
  IconLibrary,
  IconSearch,
  IconSparkles,
  IconTable,
  IconTrash,
  NodeIcon,
  RepoMark,
} from './icons'
import { Badge, Button, cn, IconButton, Input, Loading, Segmented, Select, type SelectOption } from './ui'

const LazyShareMarkdownView = lazy(() => import('./ShareMarkdownView'))

function tplViewIcon(t: ViewType) {
  return t === 'kanban' ? (
    <IconBoard width={14} height={14} />
  ) : t === 'gallery' ? (
    <IconGallery width={14} height={14} />
  ) : t === 'calendar' ? (
    <IconCalendar width={14} height={14} />
  ) : t === 'gantt' ? (
    <IconGantt width={14} height={14} />
  ) : t === 'form' ? (
    <IconForm width={14} height={14} />
  ) : t === 'chart' ? (
    <IconChart width={14} height={14} />
  ) : (
    <IconGrid width={14} height={14} />
  )
}

type GalleryTab = 'all' | TemplateKind

export interface OpenTemplateDialogOptions {
  repoId?: string
  parentId?: string | null
  defaultKind?: GalleryTab
  /** When set, applies a `doc` / `record_doc` template onto an existing doc instead of creating a new node */
  targetDocId?: string
  repos?: Repo[]
  onApplied?: (res: { node: TreeNode; doc?: Doc }) => void
}

export function openTemplateDialog(opts: OpenTemplateDialogOptions = {}) {
  mount((close) => <TemplateGalleryModal {...opts} onClose={close} />)
}

export function openSaveAsTemplateDialog(opts: {
  fromNodeId: string
  kind: TemplateKind
  defaultTitle: string
  defaultIcon?: string
  repoId?: string
}) {
  mount((close) => <SaveAsTemplateModal {...opts} onClose={close} />)
}

export function openDefaultRecordTemplateDialog(opts: {
  tableId: string
  currentTemplateId?: string
  repoId?: string
  onSaved?: (templateId: string | undefined) => void
}) {
  mount((close) => <DefaultRecordTemplateModal {...opts} onClose={close} />)
}

const KIND_LABELS: Record<TemplateKind, string> = {
  doc: '文档',
  table: '多维表格',
  record_doc: '记录模板',
}

function TemplateGalleryModal({
  repoId,
  parentId = null,
  defaultKind = 'all',
  targetDocId,
  repos: initialRepos,
  onApplied,
  onClose,
}: OpenTemplateDialogOptions & { onClose: () => void }) {
  const [tab, setTab] = useState<GalleryTab>(targetDocId && defaultKind === 'all' ? 'doc' : defaultKind)
  const [q, setQ] = useState('')
  const [repos, setRepos] = useState<Repo[]>(initialRepos ?? [])
  const [chosenRepoId, setChosenRepoId] = useState<string>(repoId ?? initialRepos?.[0]?.id ?? '')
  const [customTitle, setCustomTitle] = useState('')
  const [list, setList] = useState<TemplateSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [selectedId, setSelectedId] = useState<string>('')
  const [details, setDetails] = useState<Record<string, TemplateDetail>>({})
  const [detailLoading, setDetailLoading] = useState(false)
  const [applying, setApplying] = useState(false)
  const [zenPreview, setZenPreview] = useState(false)
  const [mobilePreview, setMobilePreview] = useState(false)

  useEffect(() => {
    if (!initialRepos?.length && !targetDocId) {
      api
        .repos()
        .then((rs) => {
          setRepos(rs)
          if (!chosenRepoId && rs[0]) setChosenRepoId(rs[0].id)
        })
        .catch(() => {})
    }
  }, [initialRepos, targetDocId, chosenRepoId])

  useEffect(() => {
    let alive = true
    setLoading(true)
    api
      .templates({ repo_id: chosenRepoId || repoId })
      .then((items) => {
        if (!alive) return
        setList(items)
        if (items.length && !items.some((x) => x.id === selectedId)) {
          const firstMatching =
            items.find((x) => (targetDocId ? x.kind !== 'table' : tab === 'all' || x.kind === tab)) ?? items[0]
          setSelectedId(firstMatching?.id ?? '')
        }
      })
      .catch((e: any) => {
        if (alive) toast(e?.message || '加载模板列表失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosenRepoId, repoId])

  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase()
    return list.filter((t) => {
      if (targetDocId && t.kind === 'table') return false
      if (tab !== 'all' && t.kind !== tab) return false
      if (kw && !(t.title + ' ' + t.description).toLowerCase().includes(kw)) return false
      return true
    })
  }, [list, tab, q, targetDocId])

  useEffect(() => {
    if (filtered.length > 0 && !filtered.some((t) => t.id === selectedId)) {
      setSelectedId(filtered[0].id)
    }
  }, [filtered, selectedId])

  const selectedSummary = filtered.find((t) => t.id === selectedId) ?? list.find((t) => t.id === selectedId)
  const selectedDetail = selectedId ? details[selectedId] : undefined

  useEffect(() => {
    if (!selectedId || details[selectedId]) return
    let alive = true
    setDetailLoading(true)
    api
      .template(selectedId)
      .then((d) => {
        if (alive) setDetails((prev) => ({ ...prev, [selectedId]: d }))
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setDetailLoading(false)
      })
    return () => {
      alive = false
    }
  }, [selectedId, details])

  const handleDelete = async (tpl: TemplateSummary) => {
    if (tpl.builtin) return
    const ok = await confirmDialog(`确定删除自定义模板「${tpl.title}」吗？`, {
      danger: true,
      okText: '删除',
    })
    if (!ok) return
    try {
      await api.deleteTemplate(tpl.id)
      setList((prev) => prev.filter((x) => x.id !== tpl.id))
      toast(`已删除模板「${tpl.title}」`)
    } catch (e: any) {
      toast(e?.message || '删除模板失败')
    }
  }

  const handleApply = async (overrideTpl?: TemplateSummary) => {
    const tpl = overrideTpl ?? selectedSummary
    if (!tpl) return
    if (!targetDocId && !chosenRepoId) {
      toast('请先选择目标知识库')
      return
    }
    setApplying(true)
    try {
      if (targetDocId) {
        const res = await api.applyTemplate(tpl.id, {
          target_doc_id: targetDocId,
          ...(customTitle.trim() ? { title: customTitle.trim() } : {}),
        })
        toast(`已应用模板「${tpl.title}」`)
        onApplied?.(res)
        onClose()
        return
      }

      let res: { node: TreeNode; doc?: Doc }
      if (tpl.kind === 'record_doc') {
        const created = await api.createNode(
          chosenRepoId,
          parentId ?? null,
          'doc',
          customTitle.trim() || tpl.title,
        )
        res = await api.applyTemplate(tpl.id, {
          target_doc_id: created.id,
          title: customTitle.trim() || tpl.title,
        })
      } else {
        res = await api.applyTemplate(tpl.id, {
          repo_id: chosenRepoId,
          parent_id: parentId ?? null,
          ...(customTitle.trim() ? { title: customTitle.trim() } : {}),
        })
      }

      emitAppEvent('qj-tree-changed', chosenRepoId)
      toast(`已从模板创建「${res.node?.title || tpl.title}」`)
      if (onApplied) {
        onApplied(res)
      } else if (res.node) {
        emitAppEvent('qj-nav', nodePath(res.node))
      }
      onClose()
    } catch (e: any) {
      toast(e?.message || '应用模板失败')
    } finally {
      setApplying(false)
    }
  }

  const tabOptions = useMemo(() => {
    const items: { value: GalleryTab; label: string }[] = [
      { value: 'all', label: '全部' },
      { value: 'doc', label: '文档' },
      ...(!targetDocId ? [{ value: 'table' as GalleryTab, label: '多维表格' }] : []),
      { value: 'record_doc', label: '记录' },
    ]
    return items
  }, [targetDocId])

  const repoOptions = useMemo<SelectOption[]>(
    () =>
      repos.map((r) => ({
        value: r.id,
        label: r.name,
        icon: <RepoMark repo={r} size={14} />,
      })),
    [repos],
  )

  return (
    <Modal
      title={
        <span className="inline-flex items-center gap-2">
          <span className="grid size-6 place-items-center rounded-md bg-accent-soft text-accent">
            <IconSparkles width={14} height={14} />
          </span>
          <span>模板中心</span>
        </span>
      }
      onClose={onClose}
      wide
      className="sm:max-w-[960px]"
    >
      <ModalBody className="flex flex-col p-0">
        {/* Top Filter + Search + Preview Toggle Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-5 py-2.5">
          <Segmented
            size="sm"
            label="模板分类"
            value={tab}
            options={tabOptions}
            onChange={(next) => {
              setTab(next)
              setMobilePreview(false)
            }}
          />

          <div className="flex items-center gap-1.5">
            <label className="flex h-7.5 w-48 items-center gap-1.5 rounded-lg border border-line-subtle bg-inset/60 px-2.5 text-[12.5px] transition-[border-color,background-color,box-shadow] focus-within:border-accent focus-within:bg-surface focus-within:shadow-[0_0_0_3px_var(--accent-softer)] sm:w-56">
              <IconSearch width={13} height={13} className="shrink-0 text-ink-4" />
              <input
                value={q}
                placeholder="搜索模板…"
                aria-label="搜索模板"
                onChange={(e) => setQ(e.target.value)}
                className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-4"
              />
              {q && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setQ('')}
                  className="grid size-4 place-items-center rounded-full text-ink-4 hover:bg-active hover:text-ink"
                >
                  <IconClose width={10.5} height={10.5} />
                </button>
              )}
            </label>

            <IconButton
              size="sm"
              active={mobilePreview}
              label={mobilePreview ? '返回模板列表' : '预览模板内容'}
              onClick={() => setMobilePreview((v) => !v)}
              className="md:hidden"
            >
              <IconEye width={14.5} height={14.5} />
            </IconButton>

            <IconButton
              size="sm"
              active={zenPreview}
              label={zenPreview ? '显示模板目录' : '全宽沉浸预览'}
              onClick={() => setZenPreview((v) => !v)}
              className="max-md:hidden"
            >
              {zenPreview ? <Minimize2 width={14} height={14} /> : <Maximize2 width={14} height={14} />}
            </IconButton>
          </div>
        </div>

        {/* Split Visual Gallery + Live Preview */}
        <div
          className={cn(
            'grid h-[min(60vh,510px)] grid-cols-1 overflow-hidden',
            !zenPreview && 'md:grid-cols-[300px_minmax(0,1fr)]',
          )}
        >
          {/* Left Visual Gallery */}
          {!zenPreview && (
            <div
              className={cn(
                'flex flex-col gap-1 overflow-y-auto border-line-subtle p-2.5 md:border-r',
                mobilePreview && 'max-md:hidden',
              )}
            >
              {loading ? (
                <Loading className="py-12" />
              ) : filtered.length === 0 ? (
                <div className="px-3 py-12 text-center text-[12.5px] text-ink-3">未找到匹配模板</div>
              ) : (
                filtered.map((tpl) => {
                  const active = tpl.id === selectedSummary?.id
                  return (
                    <div
                      key={tpl.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedId(tpl.id)}
                      onDoubleClick={() => void handleApply(tpl)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setSelectedId(tpl.id)
                        }
                      }}
                      className={cn(
                        'group relative flex cursor-pointer items-start gap-3 rounded-xl px-3 py-2.5 text-left outline-none',
                        'transition-[background-color,box-shadow,transform] duration-(--dur-fast) ease-out',
                        active
                          ? 'bg-accent-softer shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--accent)_32%,transparent)]'
                          : 'hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent-ring',
                      )}
                    >
                      <div
                        className={cn(
                          'mt-0.5 grid size-9 shrink-0 place-items-center rounded-xl border transition-colors',
                          active
                            ? 'border-accent/30 bg-surface text-accent shadow-xs'
                            : 'border-line-subtle bg-surface text-ink-2 shadow-2xs',
                        )}
                      >
                        <NodeIcon
                          icon={tpl.icon}
                          type={tpl.kind === 'table' ? 'table' : 'doc'}
                          size={17}
                        />
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
                            {tpl.title}
                          </span>
                        </div>
                        <div className="mt-0.5 line-clamp-1 text-[11.5px] text-ink-3">
                          {tpl.description || KIND_LABELS[tpl.kind]}
                        </div>
                      </div>

                      {!tpl.builtin && (
                        <IconButton
                          size="sm"
                          variant="danger-ghost"
                          label={`删除模板 ${tpl.title}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleDelete(tpl)
                          }}
                          className="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 touch:opacity-100"
                        >
                          <IconTrash width={13} height={13} />
                        </IconButton>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          )}

          {/* Right Live Preview Canvas */}
          <div
            className={cn(
              'min-h-0 overflow-y-auto bg-sunken/45 p-5 md:p-6',
              !mobilePreview && 'max-md:hidden',
            )}
          >
            {!selectedSummary ? (
              <div className="py-20 text-center text-[13px] text-ink-3">选择左侧模板预览</div>
            ) : detailLoading && !selectedDetail ? (
              <Loading className="py-20" />
            ) : (
              <TemplatePreviewPane summary={selectedSummary} detail={selectedDetail} />
            )}
          </div>
        </div>
      </ModalBody>

      <ModalActions className="flex-wrap justify-between gap-2 border-t border-line-subtle pt-3">
        <div className="flex flex-wrap items-center gap-2">
          {!targetDocId && repos.length > 1 && (
            <Select
              size="sm"
              aria-label="选择目标知识库"
              value={chosenRepoId}
              options={repoOptions}
              onChange={setChosenRepoId}
            />
          )}
          {!targetDocId && (
            <Input
              className="h-8 w-44 text-[12.5px] sm:w-52"
              value={customTitle}
              aria-label="自定义标题"
              placeholder={selectedSummary ? selectedSummary.title : '自定义标题（可选）'}
              onChange={(e) => setCustomTitle(e.target.value)}
            />
          )}
        </div>

        <Button
          variant="primary"
          disabled={!selectedSummary}
          loading={applying}
          icon={<IconSparkles width={14} height={14} />}
          onClick={() => void handleApply()}
        >
          {targetDocId ? '套用模板' : '使用模板'}
        </Button>
      </ModalActions>
    </Modal>
  )
}

function TemplatePreviewPane({
  summary,
  detail,
}: {
  summary: TemplateSummary
  detail?: TemplateDetail
}) {
  const payload = detail?.payload

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-3.5">
        <div className="grid size-12 shrink-0 place-items-center rounded-2xl border border-line-subtle bg-surface text-accent shadow-xs">
          <NodeIcon icon={summary.icon} type={summary.kind === 'table' ? 'table' : 'doc'} size={24} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 text-[19px] leading-snug font-bold tracking-[-0.02em] text-ink">
              {summary.title}
            </h3>
            <Badge tone="accent">{KIND_LABELS[summary.kind]}</Badge>
            {summary.builtin && <Badge tone="neutral">内置</Badge>}
          </div>
          {summary.description && (
            <p className="mt-1 mb-0 text-[12.5px] leading-relaxed text-ink-3">{summary.description}</p>
          )}
        </div>
      </div>

      {summary.kind === 'table' ? (
        <div className="flex flex-col gap-4 rounded-2xl border border-line-subtle bg-surface p-5 shadow-card">
          <div>
            <div className="mb-2 text-[11.5px] font-semibold tracking-wide text-ink-3">
              视图 · {payload?.views?.length ?? 0}
            </div>
            <div className="flex flex-wrap gap-2">
              {(payload?.views ?? []).map((v, idx) => (
                <span
                  key={v.id || idx}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line-subtle bg-inset/55 px-2.5 py-1.5 text-[12.5px] font-medium text-ink"
                >
                  <span className="text-accent">{tplViewIcon((v.type || 'grid') as ViewType)}</span>
                  <span>{v.name}</span>
                </span>
              ))}
            </div>
          </div>

          <div>
            <div className="mb-2 text-[11.5px] font-semibold tracking-wide text-ink-3">
              字段 · {payload?.fields?.length ?? 0}
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {(payload?.fields ?? []).map((f, idx) => (
                <div
                  key={f.id || idx}
                  className="flex items-center justify-between rounded-xl border border-line-subtle bg-inset/35 px-3 py-2 text-[12.5px]"
                >
                  <span className="truncate font-medium text-ink">{f.name}</span>
                  <Badge tone="neutral">{fieldTypeLabel(f.type)}</Badge>
                </div>
              ))}
            </div>
          </div>

          {payload?.sample_records && payload.sample_records.length > 0 && (
            <div className="text-[12px] text-ink-3">
              预置 <strong className="text-ink">{payload.sample_records.length}</strong> 条示例记录
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-2xl border border-line-subtle bg-surface p-5 shadow-card md:p-6">
          {payload?.tags && payload.tags.length > 0 && (
            <div className="mb-3.5 flex flex-wrap gap-1.5">
              {payload.tags.map((t) => (
                <span key={t} className="rounded-full bg-accent-softer px-2 py-0.5 text-[11px] font-medium text-accent">
                  #{t}
                </span>
              ))}
            </div>
          )}
          {payload?.markdown ? (
            <Suspense fallback={<Loading className="py-8" />}>
              <LazyShareMarkdownView markdown={payload.markdown} />
            </Suspense>
          ) : (
            <div className="py-10 text-center text-[12.5px] text-ink-4">空白正文</div>
          )}
        </div>
      )}
    </div>
  )
}

const SAVE_KIND_OPTIONS: SelectOption<TemplateKind>[] = [
  { value: 'doc', label: '通用文档模板', icon: <IconDoc width={14} height={14} /> },
  { value: 'record_doc', label: '表格记录模板', icon: <IconTable width={14} height={14} /> },
]

const SCOPE_OPTIONS: SelectOption<'global' | 'repo'>[] = [
  { value: 'global', label: '全局可用', icon: <IconGlobe width={14} height={14} /> },
  { value: 'repo', label: '仅当前知识库', icon: <IconLibrary width={14} height={14} /> },
]

function SaveAsTemplateModal({
  fromNodeId,
  kind,
  defaultTitle,
  defaultIcon = '',
  repoId,
  onClose,
}: {
  fromNodeId: string
  kind: TemplateKind
  defaultTitle: string
  defaultIcon?: string
  repoId?: string
  onClose: () => void
}) {
  const [title, setTitle] = useState(defaultTitle)
  const [description, setDescription] = useState('')
  const [icon, setIcon] = useState(defaultIcon)
  const [targetKind, setTargetKind] = useState<TemplateKind>(kind)
  const [scope, setScope] = useState<'global' | 'repo'>('global')
  const [saving, setSaving] = useState(false)

  const handleSave = async () => {
    if (!title.trim()) {
      toast('请输入模板名称')
      return
    }
    setSaving(true)
    try {
      await api.createTemplate({
        from_node_id: fromNodeId,
        kind: targetKind,
        repo_id: scope === 'repo' && repoId ? repoId : null,
        title: title.trim(),
        description: description.trim(),
        icon,
      })
      toast(`已将「${title.trim()}」存为模板`)
      onClose()
    } catch (e: any) {
      toast(e?.message || '保存模板失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal title="另存为模板" onClose={onClose} className="sm:max-w-[430px]">
      <ModalBody className="flex flex-col gap-3">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            aria-label="选择模板图标"
            onClick={(e) =>
              openPopover(
                e.currentTarget,
                (close) => (
                  <div className="p-2">
                    <IconPicker
                      value={icon}
                      onSelect={(v) => {
                        setIcon(v)
                        close()
                      }}
                    />
                  </div>
                ),
                { width: 336, align: 'left' },
              )
            }
            className="grid size-10 shrink-0 cursor-pointer place-items-center rounded-xl border border-line bg-surface transition-[transform,background-color] duration-150 ease-spring hover:scale-105 hover:bg-hover active:scale-95"
          >
            <NodeIcon icon={icon} type={kind === 'table' ? 'table' : 'doc'} size={20} />
          </button>
          <Input
            autoFocus
            value={title}
            aria-label="模板名称"
            placeholder="模板名称"
            onChange={(e) => setTitle(e.target.value)}
            className="h-10 font-semibold"
          />
        </div>

        <Input
          value={description}
          aria-label="模板简介"
          placeholder="简介（可选）"
          onChange={(e) => setDescription(e.target.value)}
        />

        {kind !== 'table' && (
          <div className="flex items-center justify-between gap-3 pt-1">
            <span className="text-[12.5px] font-medium text-ink-2">模板类型</span>
            <Select
              size="sm"
              align="right"
              aria-label="模板类型"
              value={targetKind}
              options={SAVE_KIND_OPTIONS}
              onChange={setTargetKind}
            />
          </div>
        )}

        {repoId && (
          <div className="flex items-center justify-between gap-3 pt-0.5">
            <span className="text-[12.5px] font-medium text-ink-2">可见范围</span>
            <Select
              size="sm"
              align="right"
              aria-label="可见范围"
              value={scope}
              options={SCOPE_OPTIONS}
              onChange={setScope}
            />
          </div>
        )}
      </ModalBody>

      <ModalActions>
        <Button
          variant="primary"
          loading={saving}
          icon={<IconCheck width={14} height={14} />}
          onClick={handleSave}
        >
          保存模板
        </Button>
      </ModalActions>
    </Modal>
  )
}

function DefaultRecordTemplateModal({
  tableId,
  currentTemplateId,
  repoId,
  onSaved,
  onClose,
}: {
  tableId: string
  currentTemplateId?: string
  repoId?: string
  onSaved?: (templateId: string | undefined) => void
  onClose: () => void
}) {
  const [templates, setTemplates] = useState<TemplateSummary[]>([])
  const [selected, setSelected] = useState<string>(currentTemplateId ?? '')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    api
      .templates({ repo_id: repoId })
      .then((all) => {
        const eligible = all
          .filter((t) => t.kind === 'record_doc' || t.kind === 'doc')
          .sort((a, b) => (a.kind === 'record_doc' ? -1 : 1) - (b.kind === 'record_doc' ? -1 : 1))
        setTemplates(eligible)
      })
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [repoId])

  const handleSave = async () => {
    setSaving(true)
    try {
      await api.updateNodeConfig(tableId, { default_template_id: selected || '' })
      onSaved?.(selected || undefined)
      toast(selected ? '已设置默认记录模板' : '已恢复空白记录正文')
      onClose()
    } catch (e: any) {
      toast(e?.message || '保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal title="默认记录正文模板" onClose={onClose} className="sm:max-w-[440px]">
      <ModalBody className="flex flex-col gap-2">
        {loading ? (
          <Loading className="py-8" />
        ) : (
          <div className="flex max-h-[320px] flex-col gap-1.5 overflow-y-auto pr-0.5">
            <button
              type="button"
              onClick={() => setSelected('')}
              className={cn(
                'flex cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors',
                selected === ''
                  ? 'border-accent bg-accent-softer font-semibold text-ink'
                  : 'border-line-subtle bg-surface text-ink-2 hover:border-line hover:bg-hover',
              )}
            >
              <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-inset text-ink-3">
                <IconDoc width={15} height={15} />
              </span>
              <div className="min-w-0 flex-1 text-[13px]">空白正文</div>
              {selected === '' && <IconCheck width={15} height={15} className="text-accent" />}
            </button>

            {templates.map((tpl) => {
              const on = selected === tpl.id
              return (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => setSelected(tpl.id)}
                  className={cn(
                    'flex cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors',
                    on
                      ? 'border-accent bg-accent-softer font-semibold text-ink'
                      : 'border-line-subtle bg-surface text-ink-2 hover:border-line hover:bg-hover',
                  )}
                >
                  <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-inset text-ink-2">
                    <NodeIcon icon={tpl.icon} type="doc" size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[13px]">
                      <span className="truncate">{tpl.title}</span>
                      {tpl.kind === 'record_doc' && <Badge tone="accent">记录</Badge>}
                    </div>
                    {tpl.description && (
                      <div className="truncate text-[11.5px] font-normal text-ink-4">{tpl.description}</div>
                    )}
                  </div>
                  {on && <IconCheck width={15} height={15} className="text-accent" />}
                </button>
              )
            })}
          </div>
        )}
      </ModalBody>

      <ModalActions>
        <Button
          variant="primary"
          loading={saving}
          icon={<IconCheck width={14} height={14} />}
          onClick={handleSave}
        >
          保存
        </Button>
      </ModalActions>
    </Modal>
  )
}
