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
  IconDoc,
  IconSearch,
  IconSparkles,
  IconTable,
  IconTrash,
  NodeIcon,
} from './icons'
import { Badge, Button, cn, Input, Loading } from './ui'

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
  doc: '文档模板',
  table: '多维表格模板',
  record_doc: '记录正文模板',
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

  const loadList = async () => {
    setLoading(true)
    try {
      const items = await api.templates({ repo_id: chosenRepoId || repoId })
      setList(items)
      if (items.length && !items.some((x) => x.id === selectedId)) {
        const firstMatching =
          items.find((x) => (targetDocId ? x.kind !== 'table' : tab === 'all' || x.kind === tab)) ?? items[0]
        setSelectedId(firstMatching?.id ?? '')
      }
    } catch (e: any) {
      toast(e?.message || '加载模板列表失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadList()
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

  const handleApply = async () => {
    if (!selectedSummary) return
    if (!targetDocId && !chosenRepoId) {
      toast('请先选择或创建一个目标知识库')
      return
    }
    setApplying(true)
    try {
      if (targetDocId) {
        const res = await api.applyTemplate(selectedSummary.id, {
          target_doc_id: targetDocId,
          ...(customTitle.trim() ? { title: customTitle.trim() } : {}),
        })
        toast(`已应用模板「${selectedSummary.title}」`)
        onApplied?.(res)
        onClose()
        return
      }

      // Creating a brand-new node from template
      let res: { node: TreeNode; doc?: Doc }
      if (selectedSummary.kind === 'record_doc') {
        // Record-doc template applied at repo level: create a doc node and populate from template
        const created = await api.createNode(
          chosenRepoId,
          parentId ?? null,
          'doc',
          customTitle.trim() || selectedSummary.title,
        )
        res = await api.applyTemplate(selectedSummary.id, {
          target_doc_id: created.id,
          title: customTitle.trim() || selectedSummary.title,
        })
      } else {
        res = await api.applyTemplate(selectedSummary.id, {
          repo_id: chosenRepoId,
          parent_id: parentId ?? null,
          ...(customTitle.trim() ? { title: customTitle.trim() } : {}),
        })
      }

      emitAppEvent('qj-tree-changed', chosenRepoId)
      toast(`已从模板创建「${res.node?.title || selectedSummary.title}」`)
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

  const tabs: { id: GalleryTab; label: string; hidden?: boolean }[] = [
    { id: 'all', label: '全部' },
    { id: 'doc', label: '文档模板' },
    { id: 'table', label: '多维表格模板', hidden: Boolean(targetDocId) },
    { id: 'record_doc', label: '记录正文模板' },
  ]

  return (
    <Modal title="模板中心" onClose={onClose} wide className="sm:max-w-[920px]">
      <ModalBody className="flex flex-col gap-3 p-0">
        {/* Top Filter & Search Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line-subtle px-5 py-3">
          <div className="flex flex-wrap items-center gap-1">
            {tabs
              .filter((t) => !t.hidden)
              .map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={cn(
                    'cursor-pointer rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors',
                    tab === t.id ? 'bg-active text-ink' : 'text-ink-3 hover:bg-hover hover:text-ink',
                  )}
                >
                  {t.label}
                </button>
              ))}
          </div>

          <div className="flex h-8 w-56 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-[12.5px] focus-within:border-accent">
            <IconSearch width={13} height={13} className="shrink-0 text-ink-4" />
            <input
              value={q}
              placeholder="搜索模板…"
              onChange={(e) => setQ(e.target.value)}
              className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-4"
            />
          </div>
        </div>

        {/* Split Gallery List + Live Preview */}
        <div className="grid h-[min(58vh,480px)] grid-cols-1 overflow-hidden md:grid-cols-[290px_minmax(0,1fr)]">
          {/* Left Template List */}
          <div className="flex flex-col gap-1 overflow-y-auto border-b border-line-subtle p-2.5 md:border-r md:border-b-0">
            {loading ? (
              <Loading className="py-12" />
            ) : filtered.length === 0 ? (
              <div className="px-3 py-10 text-center text-[12.5px] text-ink-3">没有匹配的模板</div>
            ) : (
              filtered.map((tpl) => {
                const active = tpl.id === selectedSummary?.id
                return (
                  <div
                    key={tpl.id}
                    onClick={() => setSelectedId(tpl.id)}
                    className={cn(
                      'group flex cursor-pointer items-start gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors',
                      active ? 'bg-accent-softer ring-1 ring-accent/30' : 'hover:bg-hover',
                    )}
                  >
                    <div className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-surface text-ink-2 shadow-xs">
                      <NodeIcon
                        icon={tpl.icon}
                        type={tpl.kind === 'table' ? 'table' : 'doc'}
                        size={16}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-semibold text-ink">{tpl.title}</span>
                        {tpl.builtin && (
                          <span className="shrink-0 rounded bg-inset px-1.5 py-px text-[10px] text-ink-3">
                            内置
                          </span>
                        )}
                      </div>
                      {tpl.description && (
                        <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-ink-3">
                          {tpl.description}
                        </div>
                      )}
                    </div>
                    {!tpl.builtin && (
                      <button
                        type="button"
                        title="删除自定义模板"
                        aria-label={`删除模板 ${tpl.title}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleDelete(tpl)
                        }}
                        className="hidden size-6 shrink-0 place-items-center rounded text-ink-4 hover:bg-active hover:text-danger group-hover:grid"
                      >
                        <IconTrash width={13} height={13} />
                      </button>
                    )}
                  </div>
                )
              })
            )}
          </div>

          {/* Right Live Preview */}
          <div className="min-h-0 overflow-y-auto bg-sunken/35 p-5">
            {!selectedSummary ? (
              <div className="py-16 text-center text-[13px] text-ink-3">请从左侧选择一个模板预览</div>
            ) : detailLoading && !selectedDetail ? (
              <Loading className="py-16" />
            ) : (
              <TemplatePreviewPane summary={selectedSummary} detail={selectedDetail} />
            )}
          </div>
        </div>
      </ModalBody>

      <ModalActions className="flex-wrap justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {!targetDocId && repos.length > 1 && (
            <select
              aria-label="选择目标知识库"
              className="bt-input h-8 text-[12.5px]"
              value={chosenRepoId}
              onChange={(e) => setChosenRepoId(e.target.value)}
            >
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  存入：{r.name}
                </option>
              ))}
            </select>
          )}
          {!targetDocId && (
            <Input
              className="h-8 w-48 text-[12.5px]"
              value={customTitle}
              placeholder={selectedSummary ? `标题（默认：${selectedSummary.title}）` : '自定义标题（可选）'}
              onChange={(e) => setCustomTitle(e.target.value)}
            />
          )}
        </div>

        <div className="flex items-center gap-2">
          <Button onClick={onClose}>取消</Button>
          <Button
            variant="primary"
            disabled={!selectedSummary}
            loading={applying}
            icon={<IconSparkles width={14} height={14} />}
            onClick={handleApply}
          >
            {targetDocId ? '套用至当前文档' : '使用此模板'}
          </Button>
        </div>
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
      <div className="flex items-start gap-3 border-b border-line-subtle pb-3.5">
        <div className="grid size-10 shrink-0 place-items-center rounded-xl border border-line-subtle bg-surface shadow-xs">
          <NodeIcon icon={summary.icon} type={summary.kind === 'table' ? 'table' : 'doc'} size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 text-[16px] font-bold text-ink">{summary.title}</h3>
            <Badge tone="accent">{KIND_LABELS[summary.kind]}</Badge>
          </div>
          {summary.description && (
            <p className="mt-1 mb-0 text-[12.5px] leading-relaxed text-ink-3">{summary.description}</p>
          )}
        </div>
      </div>

      {summary.kind === 'table' ? (
        <div className="flex flex-col gap-4">
          {/* Table Views Preview */}
          <div>
            <div className="mb-2 text-[12px] font-semibold text-ink-2">
              预设视图 ({payload?.views?.length ?? 0})
            </div>
            <div className="flex flex-wrap gap-2">
              {(payload?.views ?? []).map((v, idx) => (
                <span
                  key={v.id || idx}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line-subtle bg-surface px-2.5 py-1.5 text-[12.5px] font-medium text-ink shadow-2xs"
                >
                  {tplViewIcon((v.type || 'grid') as ViewType)}
                  <span>{v.name}</span>
                </span>
              ))}
            </div>
          </div>

          {/* Table Fields Preview */}
          <div>
            <div className="mb-2 text-[12px] font-semibold text-ink-2">
              字段结构 ({payload?.fields?.length ?? 0})
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {(payload?.fields ?? []).map((f, idx) => (
                <div
                  key={f.id || idx}
                  className="flex items-center justify-between rounded-lg border border-line-subtle bg-surface px-3 py-2 text-[12.5px]"
                >
                  <span className="truncate font-medium text-ink">{f.name}</span>
                  <span className="shrink-0 rounded bg-inset px-1.5 py-0.5 text-[11px] text-ink-3">
                    {fieldTypeLabel(f.type)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {payload?.sample_records && payload.sample_records.length > 0 && (
            <div className="rounded-xl border border-line-subtle bg-surface px-3.5 py-2.5 text-[12px] text-ink-3">
              包含 <strong className="text-ink">{payload.sample_records.length}</strong> 条开箱即用的示例数据，创建后可直接编辑或清空。
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-line-subtle bg-surface p-4 shadow-2xs md:p-6">
          {payload?.tags && payload.tags.length > 0 && (
            <div className="mb-3 flex flex-wrap gap-1.5">
              {payload.tags.map((t) => (
                <span key={t} className="rounded-full bg-accent-softer px-2 py-0.5 text-[11px] text-accent">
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
            <div className="py-8 text-center text-[12.5px] text-ink-4">空白模板正文</div>
          )}
        </div>
      )}
    </div>
  )
}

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
      toast(`已将「${title.trim()}」保存到模板中心`)
      onClose()
    } catch (e: any) {
      toast(e?.message || '保存模板失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal title={kind === 'table' ? '另存为多维表格模板' : '另存为文档模板'} onClose={onClose}>
      <ModalBody className="flex flex-col gap-3.5">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            title="选择模板图标"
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
                { width: 328, align: 'left' },
              )
            }
            className="grid size-10 shrink-0 cursor-pointer place-items-center rounded-xl border border-line bg-surface hover:bg-hover"
          >
            <NodeIcon icon={icon} type={kind === 'table' ? 'table' : 'doc'} size={20} />
          </button>
          <div className="min-w-0 flex-1">
            <label className="mb-1 block text-[12px] font-medium text-ink-2">模板名称</label>
            <Input
              autoFocus
              value={title}
              placeholder="输入模板名称…"
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
        </div>

        <div>
          <label className="mb-1 block text-[12px] font-medium text-ink-2">模板简介（可选）</label>
          <Input
            value={description}
            placeholder="简述模板适用场景…"
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        {kind !== 'table' && (
          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-2">模板分类</label>
            <select
              className="bt-input h-9 w-full"
              value={targetKind}
              onChange={(e) => setTargetKind(e.target.value as TemplateKind)}
            >
              <option value="doc">通用文档模板（支持在知识库与空白页调用）</option>
              <option value="record_doc">多维表格记录正文模板（专用于表格记录子文档）</option>
            </select>
          </div>
        )}

        {repoId && (
          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-2">可见范围</label>
            <select
              className="bt-input h-9 w-full"
              value={scope}
              onChange={(e) => setScope(e.target.value as 'global' | 'repo')}
            >
              <option value="global">全局可用（所有知识库均可使用）</option>
              <option value="repo">仅当前知识库可用</option>
            </select>
          </div>
        )}

        <div className="rounded-lg bg-inset px-3 py-2 text-[12px] leading-relaxed text-ink-3">
          {kind === 'table'
            ? '提示：将完整保存当前多维表格的所有字段结构、公式、全部视图配置（含看板/甘特/表单/统计图表）以及前 20 条示例记录。'
            : '提示：可在正文中使用 {{date}}、{{time}}、{{weekday}}、{{title}} 动态变量，应用模板时将自动展开。'}
        </div>
      </ModalBody>

      <ModalActions>
        <Button onClick={onClose}>取消</Button>
        <Button variant="primary" loading={saving} onClick={handleSave}>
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
      toast(selected ? '已设置新建记录默认正文模板' : '已恢复为空白记录正文')
      onClose()
    } catch (e: any) {
      toast(e?.message || '保存默认模板设置失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal title="新建记录默认正文模板" onClose={onClose}>
      <ModalBody className="flex flex-col gap-3">
        <div className="text-[12.5px] leading-relaxed text-ink-3">
          设置后，每当在此多维表格中展开记录正文或通过公开表单收到新提交时，将自动按所选模板初始化该记录的 Markdown 文档（支持 <code>{'{{date}}'}</code>、<code>{'{{title}}'}</code> 变量）。
        </div>

        {loading ? (
          <Loading className="py-8" />
        ) : (
          <div className="flex max-h-[320px] flex-col gap-1.5 overflow-y-auto pr-1">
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
              <IconDoc width={16} height={16} className="shrink-0 text-ink-3" />
              <div className="min-w-0 flex-1">
                <div className="text-[13px]">无默认模板（空白正文）</div>
                <div className="text-[11.5px] font-normal text-ink-4">按需点击「撰写记录详细文档」从空白开始</div>
              </div>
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
                  <NodeIcon icon={tpl.icon} type="doc" size={16} className="shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[13px]">
                      <span className="truncate">{tpl.title}</span>
                      {tpl.kind === 'record_doc' && <Badge tone="accent">记录模板</Badge>}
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

        {!loading && templates.length === 0 && (
          <div className="flex items-center gap-2 rounded-lg bg-inset px-3 py-2 text-[12px] text-ink-3">
            <IconTable width={14} height={14} />
            <span>可在任意文档右上角「更多操作 → 另存为文档模板」创建自定义记录模板。</span>
          </div>
        )}
      </ModalBody>

      <ModalActions>
        <Button onClick={onClose}>取消</Button>
        <Button variant="primary" loading={saving} onClick={handleSave}>
          保存设置
        </Button>
      </ModalActions>
    </Modal>
  )
}
