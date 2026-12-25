import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, formURL, type FormPublishInfo } from '../api'
import { confirmDialog, copyText, openPopover, toast } from '../components/dialog'
import {
  IconCheck,
  IconClose,
  IconCopy,
  IconDown,
  IconExternal,
  IconEye,
  IconEyeOff,
  IconGlobe,
  IconLock,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconUp,
} from '../components/icons'
import { Button, cn, Input } from '../components/ui'
import { defaultCondValue, filterOps } from './engine'
import {
  epochMsToHtmlDateTimeLocal,
  FORM_COVER_PRESETS,
  fromHtmlDateInput,
  htmlDateTimeLocalToEpochMs,
  resolveFormFields,
  serializeFormFields,
  toHtmlDateInput,
  type ResolvedFormField,
} from './formEngine'
import { FieldTypeIcon } from './icons'
import type { TableModel } from './model'
import {
  baseField,
  fieldTypeLabel,
  newId,
  ratingMax,
  type Field,
  type FilterCond,
  type FormShowIf,
  type FormViewConfig,
  type TableData,
  type View,
} from './types'

interface Props {
  model: TableModel
  table: TableData
  view: View
  readOnly: boolean
}

export default function FormView({ model, table, view, readOnly }: Props) {
  const formCfg: FormViewConfig = useMemo(() => view.config.form ?? {}, [view.config.form])
  const items = useMemo(() => resolveFormFields(table.fields, formCfg), [table.fields, formCfg])
  const visibleItems = useMemo(() => items.filter((it) => it.visible), [items])

  const [selectedId, setSelectedId] = useState<string>(() => items[0]?.field.id ?? '')
  useEffect(() => {
    if (!items.some((it) => it.field.id === selectedId)) {
      setSelectedId(items[0]?.field.id ?? '')
    }
  }, [items, selectedId])

  const selectedItem = items.find((it) => it.field.id === selectedId) ?? items[0]

  // Publish info state (`/api/tables/{id}/views/{vid}/form`)
  const [pub, setPub] = useState<FormPublishInfo | null>(null)
  const [pubLoading, setPubLoading] = useState(false)

  useEffect(() => {
    if (readOnly) return
    let alive = true
    setPubLoading(true)
    api
      .formInfo(table.id, view.id)
      .then((res) => {
        if (alive) setPub(res)
      })
      .catch(() => {
        if (alive) setPub({ exists: false, enabled: false, submit_count: 0, rate_limit_min: 10 })
      })
      .finally(() => {
        if (alive) setPubLoading(false)
      })
    return () => {
      alive = false
    }
  }, [table.id, view.id, readOnly])

  const patchFormConfig = useCallback(
    (patch: Partial<FormViewConfig>) => {
      if (readOnly) return
      const next: FormViewConfig = { ...formCfg, ...patch }
      model.updateView(view.id, { form: next })
    },
    [formCfg, model, readOnly, view.id],
  )

  const updateItems = useCallback(
    (updater: (prev: ResolvedFormField[]) => ResolvedFormField[]) => {
      if (readOnly) return
      const next = updater(items)
      patchFormConfig({ fields: serializeFormFields(next) })
    },
    [items, patchFormConfig, readOnly],
  )

  const patchFieldItem = useCallback(
    (fieldId: string, patch: Partial<Omit<ResolvedFormField, 'field'>>) => {
      updateItems((prev) => prev.map((it) => (it.field.id === fieldId ? { ...it, ...patch } : it)))
    },
    [updateItems],
  )

  const moveFieldItem = useCallback(
    (fieldId: string, delta: -1 | 1) => {
      updateItems((prev) => {
        const idx = prev.findIndex((it) => it.field.id === fieldId)
        const target = idx + delta
        if (idx < 0 || target < 0 || target >= prev.length) return prev
        const copy = [...prev]
        const [moved] = copy.splice(idx, 1)
        copy.splice(target, 0, moved)
        return copy
      })
    },
    [updateItems],
  )

  const togglePublish = async () => {
    if (readOnly) return
    setPubLoading(true)
    try {
      // Flush pending view config ops first so the server sees the latest form config!
      await model.flush()
      const nextEnabled = !pub?.enabled
      const updated = await api.updateForm(table.id, view.id, {
        enabled: nextEnabled,
        expires_at: pub?.expires_at ?? null,
        max_submissions: pub?.max_submissions ?? null,
        rate_limit_min: pub?.rate_limit_min || 10,
      })
      setPub(updated)
      toast(updated.enabled ? '已开启公开表单收集' : '已暂停公开表单收集')
    } catch (e: any) {
      toast(e.message || '更新表单发布状态失败')
    } finally {
      setPubLoading(false)
    }
  }

  const handleRegenerate = async () => {
    if (!pub?.exists || readOnly) return
    const ok = await confirmDialog('重置链接后，旧的公开表单链接将立即失效。确定重置吗？', {
      danger: true,
      okText: '重置链接',
    })
    if (!ok) return
    setPubLoading(true)
    try {
      const updated = await api.regenerateForm(table.id, view.id)
      setPub(updated)
      toast('已生成新的表单收集链接')
    } catch (e: any) {
      toast(e.message || '重置失败')
    } finally {
      setPubLoading(false)
    }
  }

  const openSecurityPopover = (el: HTMLElement) => {
    if (!pub || readOnly) return
    openPopover(
      el,
      (close) => (
        <FormSecurityPanel
          tableId={table.id}
          viewId={view.id}
          info={pub}
          onUpdated={(next) => {
            setPub(next)
            close()
          }}
        />
      ),
      { width: 360, align: 'right' },
    )
  }

  const cover = formCfg.cover_color || FORM_COVER_PRESETS[0].value
  const publicLink = pub?.token ? formURL(pub.token) : ''

  return (
    <div className="flex h-full min-h-0 flex-col bg-sunken/50">
      {/* Top Publish & Security Bar */}
      {!readOnly && (
        <div className="flex shrink-0 flex-wrap items-center gap-2.5 border-b border-line-subtle bg-surface px-4 py-2.5">
          <div className="flex items-center gap-2">
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-medium',
                pub?.enabled
                  ? 'bg-[color-mix(in_oklab,var(--success)_13%,transparent)] text-(--success)'
                  : 'bg-inset text-ink-3',
              )}
            >
              <span
                className={cn('size-1.5 rounded-full', pub?.enabled ? 'bg-(--success)' : 'bg-ink-4')}
              />
              {pub?.enabled ? '公开收集中' : '未开启公开收集'}
            </span>
            <span className="tabular rounded-full border border-line-subtle bg-inset px-2.5 py-0.5 text-[12px] text-ink-2">
              已收集 <strong>{pub?.submit_count ?? 0}</strong>
              {pub?.max_submissions ? ` / ${pub.max_submissions}` : ''} 份
            </span>
            {pub?.has_password && (
              <span className="inline-flex items-center gap-1 rounded-full bg-accent-softer px-2 py-0.5 text-[11.5px] text-accent">
                <IconLock width={11} height={11} /> 密码保护
              </span>
            )}
          </div>

          <span className="flex-1" />

          {pub?.enabled && publicLink && (
            <div className="flex max-w-full items-center gap-1 rounded-lg border border-line-subtle bg-inset px-2 py-1 text-[12px]">
              <IconGlobe width={13} height={13} className="shrink-0 text-accent" />
              <span className="max-w-[240px] truncate font-mono text-ink-2">{publicLink}</span>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-accent transition-colors hover:bg-accent-softer"
                onClick={() => {
                  const copyStr = pub.password ? `${publicLink}\n访问密码：${pub.password}` : publicLink
                  void copyText(copyStr, '已复制公开表单链接')
                }}
              >
                <IconCopy width={12} height={12} /> 复制
              </button>
              <a
                href={`/f/${encodeURIComponent(pub.token!)}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
                title="在新标签页预览公开表单"
              >
                <IconExternal width={12} height={12} />
              </a>
            </div>
          )}

          <Button
            size="sm"
            variant={pub?.enabled ? 'secondary' : 'primary'}
            loading={pubLoading}
            onClick={togglePublish}
          >
            {pub?.enabled ? '暂停收集' : '开启公开收集'}
          </Button>

          <Button
            size="sm"
            variant="ghost"
            icon={<IconSettings width={14} height={14} />}
            disabled={!pub}
            onClick={(e) => openSecurityPopover(e.currentTarget)}
          >
            安全与限额
          </Button>

          {pub?.exists && (
            <Button
              size="sm"
              variant="ghost"
              icon={<IconRefresh width={13} height={13} />}
              onClick={handleRegenerate}
              title="重置公开链接"
            >
              重置链接
            </Button>
          )}
        </div>
      )}

      {/* Main Three-Pane Visual Designer */}
      <div
        className={cn(
          'grid min-h-0 flex-1 grid-cols-1 overflow-y-auto',
          !readOnly && 'lg:grid-cols-[256px_minmax(0,1fr)_316px] lg:overflow-hidden',
        )}
      >
        {/* Left: Writable Field Checklist & Order */}
        {!readOnly && (
          <aside className="flex flex-col border-b border-line-subtle bg-surface lg:min-h-0 lg:overflow-y-auto lg:border-r lg:border-b-0">
            <div className="flex items-center justify-between border-b border-line-subtle px-3.5 py-2.5">
              <span className="text-[12.5px] font-semibold text-ink">题目清单 ({visibleItems.length}/{items.length})</span>
              <div className="flex items-center gap-1 text-[11.5px]">
                <button
                  type="button"
                  className="rounded px-1.5 py-0.5 text-ink-3 hover:bg-hover hover:text-ink"
                  onClick={() => updateItems((prev) => prev.map((x) => ({ ...x, visible: true })))}
                >
                  全显
                </button>
                <button
                  type="button"
                  className="rounded px-1.5 py-0.5 text-ink-3 hover:bg-hover hover:text-ink"
                  onClick={() => updateItems((prev) => prev.map((x, idx) => ({ ...x, visible: idx === 0 })))}
                >
                  仅首题
                </button>
              </div>
            </div>

            <div className="flex flex-col gap-0.5 p-2">
              {items.length === 0 && (
                <div className="px-2 py-6 text-center text-[12px] text-ink-3">
                  当前表格还没有可填写的基础字段。请先在表格视图中添加文本、单选、日期或附件字段。
                </div>
              )}
              {items.map((it, idx) => {
                const active = selectedItem?.field.id === it.field.id
                const condCount = it.show_if?.conds.length ?? 0
                return (
                  <div
                    key={it.field.id}
                    onClick={() => setSelectedId(it.field.id)}
                    className={cn(
                      'group flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-[12.5px] transition-colors',
                      active ? 'bg-accent-softer font-medium text-ink ring-1 ring-accent/35' : 'text-ink-2 hover:bg-hover hover:text-ink',
                      !it.visible && 'opacity-60',
                    )}
                  >
                    <button
                      type="button"
                      title={it.visible ? '在表单中隐藏此题' : '在表单中显示此题'}
                      aria-label={it.visible ? '隐藏此题' : '显示此题'}
                      className="grid size-5 shrink-0 place-items-center rounded text-ink-3 hover:bg-active hover:text-ink"
                      onClick={(e) => {
                        e.stopPropagation()
                        patchFieldItem(it.field.id, { visible: !it.visible })
                      }}
                    >
                      {it.visible ? <IconEye width={13} height={13} className="text-accent" /> : <IconEyeOff width={13} height={13} />}
                    </button>
                    <FieldTypeIcon type={it.field.type} size={13} className="shrink-0 text-ink-3" />
                    <span className="min-w-0 flex-1 truncate">{it.label || it.field.name}</span>
                    {it.required && <span className="text-[11px] font-semibold text-danger">*</span>}
                    {condCount > 0 && (
                      <span className="rounded bg-accent-soft px-1 py-px text-[10px] font-medium text-accent">
                        条件
                      </span>
                    )}
                    <span className="hidden items-center gap-0.5 group-hover:flex">
                      <button
                        type="button"
                        disabled={idx === 0}
                        aria-label="上移题目"
                        className="rounded p-0.5 text-ink-3 hover:bg-active hover:text-ink disabled:opacity-30"
                        onClick={(e) => {
                          e.stopPropagation()
                          moveFieldItem(it.field.id, -1)
                        }}
                      >
                        <IconUp width={12} height={12} />
                      </button>
                      <button
                        type="button"
                        disabled={idx === items.length - 1}
                        aria-label="下移题目"
                        className="rounded p-0.5 text-ink-3 hover:bg-active hover:text-ink disabled:opacity-30"
                        onClick={(e) => {
                          e.stopPropagation()
                          moveFieldItem(it.field.id, 1)
                        }}
                      >
                        <IconDown width={12} height={12} />
                      </button>
                    </span>
                  </div>
                )
              })}
            </div>

            <div className="mt-auto border-t border-line-subtle px-3.5 py-2.5 text-[11.5px] leading-relaxed text-ink-4">
              提示：公开收集链接严格<strong>只写不读</strong>，访客无法看到表格中任何已有数据；公式、自动编号与关联汇总字段会在提交后自动计算。
            </div>
          </aside>
        )}

        {/* Center: WYSIWYG Form Canvas */}
        <div className="min-h-0 overflow-y-auto px-4 py-6 md:px-8">
          <div className="mx-auto max-w-[620px] overflow-hidden rounded-2xl border border-line-subtle bg-surface shadow-card">
            {/* Cover Banner */}
            <div className="relative h-24 w-full transition-colors" style={{ background: cover }}>
              {!readOnly && (
                <div className="absolute right-3 bottom-2.5 flex items-center gap-1.5 rounded-full bg-black/35 px-2.5 py-1 backdrop-blur-sm">
                  {FORM_COVER_PRESETS.map((p) => (
                    <button
                      key={p.value}
                      type="button"
                      title={p.label}
                      aria-label={`封面配色：${p.label}`}
                      onClick={() => patchFormConfig({ cover_color: p.value })}
                      className={cn(
                        'size-4 rounded-full border border-white/60 transition-transform hover:scale-110',
                        cover === p.value && 'scale-110 ring-2 ring-white',
                      )}
                      style={{ background: p.value }}
                    />
                  ))}
                </div>
              )}
            </div>

            {/* Form Title & Description */}
            <div className="border-b border-line-subtle px-6 pt-6 pb-5 md:px-8">
              {readOnly ? (
                <>
                  <h2 className="m-0 text-[22px] font-bold text-ink">{formCfg.title?.trim() || table.title || '未命名表单'}</h2>
                  {formCfg.description && <p className="mt-2 mb-0 whitespace-pre-wrap text-[13.5px] text-ink-2">{formCfg.description}</p>}
                </>
              ) : (
                <>
                  <input
                    type="text"
                    aria-label="表单标题"
                    value={formCfg.title ?? ''}
                    placeholder={table.title || '输入公开表单标题…'}
                    onChange={(e) => patchFormConfig({ title: e.target.value })}
                    className="w-full border-0 bg-transparent p-0 text-[22px] font-bold text-ink outline-none placeholder:text-ink-4 focus-visible:outline-none"
                  />
                  <textarea
                    rows={2}
                    aria-label="表单说明"
                    value={formCfg.description ?? ''}
                    placeholder="添加表单填写说明、背景介绍或注意事项（可选）…"
                    onChange={(e) => patchFormConfig({ description: e.target.value })}
                    className="mt-2 w-full resize-none border-0 bg-transparent p-0 text-[13.5px] leading-relaxed text-ink-2 outline-none placeholder:text-ink-4 focus-visible:outline-none"
                  />
                </>
              )}
            </div>

            {/* Visible Questions Canvas */}
            <div className="flex flex-col gap-3 px-6 py-5 md:px-8">
              {visibleItems.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line-strong px-4 py-10 text-center text-[13px] text-ink-3">
                  还没有展示的表单题目，请在左侧勾选需要收集的字段。
                </div>
              ) : (
                visibleItems.map((it) => {
                  const isSel = !readOnly && selectedItem?.field.id === it.field.id
                  const displayLabel = it.label.trim() || it.field.name
                  const condCount = it.show_if?.conds.length ?? 0
                  return (
                    <div
                      key={it.field.id}
                      onClick={() => !readOnly && setSelectedId(it.field.id)}
                      className={cn(
                        'rounded-xl border p-4 transition-all',
                        readOnly
                          ? 'border-line-subtle bg-surface'
                          : isSel
                            ? 'cursor-pointer border-accent bg-accent-softer/35 ring-2 ring-accent/20'
                            : 'cursor-pointer border-line-subtle bg-surface hover:border-line',
                      )}
                    >
                      <div className="mb-1.5 flex items-center gap-1.5">
                        <span className="text-[14px] font-semibold text-ink">{displayLabel}</span>
                        {it.required && <span className="text-[14px] font-bold text-danger">*</span>}
                        <span className="ml-auto rounded bg-inset px-1.5 py-0.5 text-[11px] text-ink-3">
                          {fieldTypeLabel(it.field.type)}
                        </span>
                        {condCount > 0 && (
                          <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent">
                            满足 {condCount} 项条件时显示
                          </span>
                        )}
                      </div>
                      {it.help && <div className="mb-2 text-[12px] text-ink-3">{it.help}</div>}
                      <FieldPreviewControl item={it} />
                    </div>
                  )
                })
              )}

              {/* Submit Button & Thank-you Preview */}
              <div className="mt-3 border-t border-line-subtle pt-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="inline-flex h-10 items-center justify-center rounded-lg px-6 text-[14px] font-semibold text-white shadow-sm" style={{ background: cover.startsWith('linear') ? '#2383e2' : cover }}>
                    {formCfg.submit_text?.trim() || '提交'}
                  </span>
                  {!readOnly && (
                    <label className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] text-ink-2">
                      <input
                        type="checkbox"
                        checked={Boolean(formCfg.allow_resubmit)}
                        onChange={(e) => patchFormConfig({ allow_resubmit: e.target.checked })}
                      />
                      提交后允许「再填一份」
                    </label>
                  )}
                </div>

                {!readOnly && (
                  <div className="mt-4 grid gap-3 rounded-xl border border-line-subtle bg-inset/60 p-3.5 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11.5px] font-medium text-ink-3">提交按钮文案</label>
                      <Input
                        value={formCfg.submit_text ?? ''}
                        placeholder="提交"
                        onChange={(e) => patchFormConfig({ submit_text: e.target.value })}
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11.5px] font-medium text-ink-3">提交成功致谢语</label>
                      <Input
                        value={formCfg.thank_you_text ?? ''}
                        placeholder="感谢你的填写，数据已安全提交！"
                        onChange={(e) => patchFormConfig({ thank_you_text: e.target.value })}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Right: Selected Field Inspector & Conditional Visibility (`show_if`) */}
        {!readOnly && (
          <aside className="flex flex-col border-t border-line-subtle bg-surface lg:min-h-0 lg:overflow-y-auto lg:border-t-0 lg:border-l">
            <div className="border-b border-line-subtle px-4 py-2.5 text-[12.5px] font-semibold text-ink">
              题目属性与显隐逻辑
            </div>
            {!selectedItem ? (
              <div className="p-6 text-center text-[12.5px] text-ink-3">点击中间画布或左侧题目进行配置</div>
            ) : (
              <div className="flex flex-col gap-4 p-4">
                <div className="flex items-center gap-2 rounded-lg bg-inset px-3 py-2 text-[12.5px]">
                  <FieldTypeIcon type={selectedItem.field.type} size={14} className="text-accent" />
                  <span className="font-medium text-ink">{selectedItem.field.name}</span>
                  <span className="ml-auto text-[11.5px] text-ink-3">{fieldTypeLabel(selectedItem.field.type)}</span>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] font-medium text-ink">
                    <input
                      type="checkbox"
                      checked={selectedItem.visible}
                      onChange={(e) => patchFieldItem(selectedItem.field.id, { visible: e.target.checked })}
                    />
                    在表单中显示此题
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] font-medium text-ink">
                    <input
                      type="checkbox"
                      checked={selectedItem.required}
                      onChange={(e) => patchFieldItem(selectedItem.field.id, { required: e.target.checked })}
                    />
                    必填项
                  </label>
                </div>

                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink-2">自定义题目标题</label>
                  <Input
                    value={selectedItem.label}
                    placeholder={selectedItem.field.name}
                    onChange={(e) => patchFieldItem(selectedItem.field.id, { label: e.target.value })}
                  />
                </div>

                {selectedItem.field.type !== 'checkbox' &&
                  selectedItem.field.type !== 'rating' &&
                  selectedItem.field.type !== 'attachment' && (
                    <div>
                      <label className="mb-1 block text-[12px] font-medium text-ink-2">输入占位提示 (Placeholder)</label>
                      <Input
                        value={selectedItem.placeholder}
                        placeholder="请输入…"
                        onChange={(e) => patchFieldItem(selectedItem.field.id, { placeholder: e.target.value })}
                      />
                    </div>
                  )}

                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink-2">辅助说明文案</label>
                  <Input
                    value={selectedItem.help}
                    placeholder="显示在题目下方的填写提示…"
                    onChange={(e) => patchFieldItem(selectedItem.field.id, { help: e.target.value })}
                  />
                </div>

                <DefaultValueInput
                  field={selectedItem.field}
                  value={selectedItem.default_value}
                  onChange={(val) => patchFieldItem(selectedItem.field.id, { default_value: val })}
                />

                {/* Conditional Visibility (`show_if`) */}
                <div className="border-t border-line-subtle pt-4">
                  <ShowIfBuilder
                    currentField={selectedItem.field}
                    candidateFields={items.map((x) => x.field).filter((f) => f.id !== selectedItem.field.id)}
                    showIf={selectedItem.show_if}
                    onChange={(next) => patchFieldItem(selectedItem.field.id, { show_if: next })}
                  />
                </div>
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  )
}

function FieldPreviewControl({ item }: { item: ResolvedFormField }) {
  const { field, placeholder } = item
  switch (field.type) {
    case 'longtext':
      return (
        <div className="h-16 rounded-lg border border-line bg-inset/50 px-3 py-2 text-[12.5px] text-ink-4">
          {placeholder || '输入多行文本…'}
        </div>
      )
    case 'select':
    case 'multiselect':
      return (
        <div className="flex flex-wrap gap-1.5">
          {(field.options.choices ?? []).slice(0, 6).map((c) => (
            <span key={c.id} className={`bt-tag c${c.color % 10}`}>
              <span>{c.name}</span>
            </span>
          ))}
          {!(field.options.choices ?? []).length && <span className="text-[12px] text-ink-4">未配置选项</span>}
        </div>
      )
    case 'checkbox':
      return (
        <div className="inline-flex items-center gap-2 text-[13px] text-ink-2">
          <span className="grid size-4 place-items-center rounded border border-line-strong bg-surface" />
          <span>勾选确认</span>
        </div>
      )
    case 'rating':
      return (
        <div className="flex items-center gap-1 text-[18px] text-(--bt-star-off)">
          {Array.from({ length: ratingMax(field) }, (_, i) => (
            <span key={i}>★</span>
          ))}
        </div>
      )
    case 'progress':
      return (
        <div className="flex items-center gap-3">
          <div className="h-2 flex-1 rounded-full bg-inset">
            <div className="h-full w-1/3 rounded-full bg-accent" />
          </div>
          <span className="tabular text-[12px] text-ink-3">0% – 100%</span>
        </div>
      )
    case 'attachment':
      return (
        <div className="rounded-lg border border-dashed border-line-strong bg-inset/40 px-3 py-3 text-center text-[12px] text-ink-3">
          点击或拖拽文件上传附件（单文件上限 20 MB）
        </div>
      )
    default:
      return (
        <div className="flex h-9 items-center rounded-lg border border-line bg-inset/50 px-3 text-[12.5px] text-ink-4">
          {placeholder || (field.type === 'date' ? 'YYYY-MM-DD' : '请输入…')}
        </div>
      )
  }
}

function DefaultValueInput({
  field,
  value,
  onChange,
}: {
  field: Field
  value: any
  onChange: (val: any) => void
}) {
  if (field.type === 'attachment') return null
  if (field.type === 'checkbox') {
    return (
      <div>
        <label className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] text-ink-2">
          <input type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked ? true : undefined)} />
          默认设为已勾选
        </label>
      </div>
    )
  }
  if (field.type === 'select') {
    return (
      <div>
        <label className="mb-1 block text-[12px] font-medium text-ink-2">默认选中项</label>
        <select
          className="bt-input w-full"
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value || undefined)}
        >
          <option value="">无默认值</option>
          {(field.options.choices ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
    )
  }
  if (field.type === 'multiselect') return null
  if (field.type === 'number' || field.type === 'rating' || field.type === 'progress') {
    return (
      <div>
        <label className="mb-1 block text-[12px] font-medium text-ink-2">
          默认值{field.type === 'progress' ? ' (0–100%)' : ''}
        </label>
        <Input
          type="number"
          value={
            typeof value === 'number'
              ? String(field.type === 'progress' ? Math.round(value * 100) : value)
              : ''
          }
          placeholder="留空则无默认值"
          onChange={(e) => {
            const raw = e.target.value.trim()
            if (!raw) return onChange(undefined)
            const num = Number(raw)
            if (Number.isNaN(num)) return
            onChange(field.type === 'progress' ? Math.max(0, Math.min(1, num / 100)) : num)
          }}
        />
      </div>
    )
  }
  if (field.type === 'date') {
    return (
      <div>
        <label className="mb-1 block text-[12px] font-medium text-ink-2">默认日期</label>
        <input
          type={field.options.time ? 'datetime-local' : 'date'}
          className="bt-input w-full"
          value={toHtmlDateInput(value, field.options.time)}
          onChange={(e) => onChange(fromHtmlDateInput(e.target.value, field.options.time) || undefined)}
        />
      </div>
    )
  }
  return (
    <div>
      <label className="mb-1 block text-[12px] font-medium text-ink-2">默认文本</label>
      <Input
        value={typeof value === 'string' ? value : ''}
        placeholder="留空则无默认值"
        onChange={(e) => onChange(e.target.value || undefined)}
      />
    </div>
  )
}

function ShowIfBuilder({
  currentField,
  candidateFields,
  showIf,
  onChange,
}: {
  currentField: Field
  candidateFields: Field[]
  showIf: FormShowIf | undefined
  onChange: (next: FormShowIf | undefined) => void
}) {
  const rule = showIf ?? { conj: 'and' as const, conds: [] }

  const setConds = (conds: FilterCond[], conj: 'and' | 'or' = rule.conj) => {
    if (!conds.length) onChange(undefined)
    else onChange({ conj, conds })
  }

  const addCond = () => {
    const f = candidateFields[0]
    if (!f) return
    const bf = baseField(f)
    const firstOp = filterOps(bf.type)[0]?.op ?? 'is'
    setConds([
      ...rule.conds,
      {
        id: newId(),
        field: f.id,
        op: firstOp,
        value: defaultCondValue(bf.type),
      },
    ])
  }

  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <span className="text-[12px] font-semibold text-ink">条件显隐逻辑 (show_if)</span>
        {rule.conds.length > 0 && (
          <button
            type="button"
            className="text-[11.5px] text-ink-3 hover:text-danger"
            onClick={() => onChange(undefined)}
          >
            清空条件
          </button>
        )}
      </div>

      {rule.conds.length === 0 ? (
        <div className="mb-2.5 text-[12px] leading-relaxed text-ink-3">
          默认始终显示「{currentField.name}」。添加条件后，仅当访客在前面题目的回答满足规则时才会动态展示本题。
        </div>
      ) : (
        <div className="mb-2.5 flex flex-col gap-2">
          {rule.conds.length > 1 && (
            <div className="flex items-center gap-1.5 text-[12px] text-ink-2">
              <span>满足以下</span>
              <select
                className="bt-input sm"
                value={rule.conj}
                onChange={(e) => setConds(rule.conds, e.target.value as 'and' | 'or')}
              >
                <option value="and">所有条件 (且)</option>
                <option value="or">任一条件 (或)</option>
              </select>
              <span>时显示：</span>
            </div>
          )}

          {rule.conds.map((c, idx) => {
            const target = candidateFields.find((f) => f.id === c.field) ?? candidateFields[0]
            const bf = target ? baseField(target) : undefined
            const ops = bf ? filterOps(bf.type) : []
            const opDef = ops.find((o) => o.op === c.op)
            const patch = (p: Partial<FilterCond>) =>
              setConds(rule.conds.map((item, j) => (j === idx ? { ...item, ...p } : item)))

            return (
              <div key={c.id} className="flex flex-col gap-1.5 rounded-lg border border-line-subtle bg-inset/60 p-2.5">
                <div className="flex items-center gap-1.5">
                  <select
                    className="bt-input sm min-w-0 flex-1"
                    value={target?.id ?? ''}
                    onChange={(e) => {
                      const nf = candidateFields.find((x) => x.id === e.target.value)
                      if (!nf) return
                      const nbf = baseField(nf)
                      patch({
                        field: nf.id,
                        op: filterOps(nbf.type)[0]?.op ?? 'is',
                        value: defaultCondValue(nbf.type),
                      })
                    }}
                  >
                    {candidateFields.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                  <select
                    className="bt-input sm w-[92px]"
                    value={c.op}
                    onChange={(e) => patch({ op: e.target.value as FilterCond['op'] })}
                  >
                    {ops.map((o) => (
                      <option key={o.op} value={o.op}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    aria-label="删除条件"
                    className="grid size-6 shrink-0 place-items-center rounded text-ink-3 hover:bg-active hover:text-danger"
                    onClick={() => setConds(rule.conds.filter((_, j) => j !== idx))}
                  >
                    <IconClose width={13} height={13} />
                  </button>
                </div>

                {bf && !opDef?.unary && (
                  <ShowIfValueInput field={bf} value={c.value} onChange={(value) => patch({ value })} />
                )}
              </div>
            )
          })}
        </div>
      )}

      <Button
        size="sm"
        variant="ghost"
        disabled={candidateFields.length === 0}
        icon={<IconPlus width={13} height={13} />}
        onClick={addCond}
      >
        添加显隐条件
      </Button>
    </div>
  )
}

function ShowIfValueInput({
  field,
  value,
  onChange,
}: {
  field: Field
  value: any
  onChange: (val: any) => void
}) {
  if (field.type === 'checkbox') {
    return (
      <select className="bt-input sm w-full" value={value ? '1' : '0'} onChange={(e) => onChange(e.target.value === '1')}>
        <option value="1">已勾选</option>
        <option value="0">未勾选</option>
      </select>
    )
  }
  if (field.type === 'select' || field.type === 'multiselect') {
    const selected: string[] = Array.isArray(value) ? value : value ? [String(value)] : []
    const toggle = (id: string) => {
      const next = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]
      onChange(next)
    }
    return (
      <div className="flex flex-wrap gap-1 pt-0.5">
        {(field.options.choices ?? []).map((c) => {
          const on = selected.includes(c.id)
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => toggle(c.id)}
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11.5px] transition-all',
                on ? 'border-accent bg-accent-soft font-medium text-accent' : 'border-line-subtle bg-surface text-ink-2 hover:border-line',
              )}
            >
              {on && <IconCheck width={10} height={10} />}
              <span>{c.name}</span>
            </button>
          )
        })}
        {!(field.options.choices ?? []).length && <span className="text-[11.5px] text-ink-4">该字段暂无选项</span>}
      </div>
    )
  }
  if (field.type === 'number' || field.type === 'rating' || field.type === 'progress') {
    return (
      <input
        type="number"
        className="bt-input sm w-full"
        placeholder={field.type === 'progress' ? '输入百分比 (0–100)' : '输入数值'}
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value)}
      />
    )
  }
  if (field.type === 'date') {
    return (
      <input
        type="date"
        className="bt-input sm w-full"
        value={typeof value === 'string' && value !== 'today' ? value.slice(0, 10) : ''}
        onChange={(e) => onChange(e.target.value)}
      />
    )
  }
  return (
    <input
      type="text"
      className="bt-input sm w-full"
      placeholder="输入匹配值…"
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value)}
    />
  )
}

function FormSecurityPanel({
  tableId,
  viewId,
  info,
  onUpdated,
}: {
  tableId: string
  viewId: string
  info: FormPublishInfo
  onUpdated: (next: FormPublishInfo) => void
}) {
  const [password, setPassword] = useState(info.password ?? '')
  const [clearPwd, setClearPwd] = useState(false)
  const [expiresStr, setExpiresStr] = useState(() => epochMsToHtmlDateTimeLocal(info.expires_at))
  const [maxSub, setMaxSub] = useState(() => (info.max_submissions ? String(info.max_submissions) : ''))
  const [rateLimit, setRateLimit] = useState(() => String(info.rate_limit_min || 10))
  const [saving, setSaving] = useState(false)

  const save = async () => {
    setSaving(true)
    try {
      const expiresAt = htmlDateTimeLocalToEpochMs(expiresStr)
      const maxSubmissions = maxSub.trim() ? Math.max(1, Math.round(Number(maxSub))) : null
      const rateLimitMin = Math.max(1, Math.min(600, Math.round(Number(rateLimit) || 10)))
      const res = await api.updateForm(tableId, viewId, {
        enabled: info.enabled,
        ...(clearPwd ? { clear_password: true } : password.trim() ? { password: password.trim() } : {}),
        expires_at: expiresAt,
        max_submissions: maxSubmissions,
        rate_limit_min: rateLimitMin,
      })
      toast('已保存表单安全与限额设置')
      onUpdated(res)
    } catch (e: any) {
      toast(e.message || '保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-3.5 p-3.5 text-[12.5px]">
      <div className="font-semibold text-ink">表单访问安全与收集限额</div>

      <div>
        <div className="mb-1 flex items-center justify-between">
          <label className="font-medium text-ink-2">访问密码</label>
          {info.has_password && !clearPwd && (
            <button
              type="button"
              className="text-[11.5px] text-danger hover:underline"
              onClick={() => {
                setClearPwd(true)
                setPassword('')
              }}
            >
              清除密码
            </button>
          )}
        </div>
        <Input
          type="text"
          value={password}
          placeholder={clearPwd ? '保存后将移除访问密码' : info.has_password ? '已设密码（输入新密码可覆盖）' : '留空则无需密码即可填写'}
          onChange={(e) => {
            setClearPwd(false)
            setPassword(e.target.value)
          }}
        />
      </div>

      <div>
        <div className="mb-1 flex items-center justify-between">
          <label className="font-medium text-ink-2">收集截止时间</label>
          {expiresStr && (
            <button type="button" className="text-[11.5px] text-ink-3 hover:text-ink" onClick={() => setExpiresStr('')}>
              不限时间
            </button>
          )}
        </div>
        <input
          type="datetime-local"
          className="bt-input w-full"
          value={expiresStr}
          onChange={(e) => setExpiresStr(e.target.value)}
        />
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        <div>
          <label className="mb-1 block font-medium text-ink-2">收集份数上限</label>
          <Input
            type="number"
            min={1}
            value={maxSub}
            placeholder="不限份数"
            onChange={(e) => setMaxSub(e.target.value)}
          />
        </div>
        <div>
          <label className="mb-1 block font-medium text-ink-2">单 IP 限流 (次/分)</label>
          <Input
            type="number"
            min={1}
            max={600}
            value={rateLimit}
            onChange={(e) => setRateLimit(e.target.value)}
          />
        </div>
      </div>

      <div className="flex justify-end gap-2 border-t border-line-subtle pt-2.5">
        <Button size="sm" variant="primary" loading={saving} onClick={save}>
          保存设置
        </Button>
      </div>
    </div>
  )
}
