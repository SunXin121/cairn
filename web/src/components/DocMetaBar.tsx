// Document Hero Header & Metadata Bar (`DocMetaBar.tsx`):
// 1. Top: Large page icon (or zero-noise hover-only quick-add strip when empty)
// 2. Center: Primary visual anchor — Document Title (`children`)
// 3. Below Title: `#标签` pills (with `GET /api/tags` autocomplete) + Notion-style borderless
//    2-column YAML Key/Value properties (collapsible when > 5 rows).

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { api, uploadFile, type TagCount } from '../api'
import { openPopover, toast } from './dialog'
import IconPicker from './IconPicker'
import { IconChevron, IconClose, IconList, IconPlus, IconTag, IconUpload, NodeIcon } from './icons'
import { Button, cn } from './ui'

export interface DocMetadataPatch {
  icon?: string
  tags?: string[]
  properties?: Record<string, any>
}

const COLLAPSE_PROP_THRESHOLD = 5

export default function DocMetaBar({
  repoId,
  icon,
  tags,
  properties,
  readOnly = false,
  onUpdate,
  children,
}: {
  repoId: string
  icon: string
  tags: string[]
  properties: Record<string, any>
  readOnly?: boolean
  onUpdate: (patch: DocMetadataPatch) => void
  children?: ReactNode
}) {
  const [addingTag, setAddingTag] = useState(false)
  const [tagDraft, setTagDraft] = useState('')
  const [knownTags, setKnownTags] = useState<TagCount[]>([])
  const [propsExpanded, setPropsExpanded] = useState(false)
  const iconBtnRef = useRef<HTMLButtonElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!addingTag) return
    let alive = true
    api
      .tags(repoId)
      .then((list) => {
        if (alive) setKnownTags(list)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [addingTag, repoId])

  const propEntries = Object.entries(properties ?? {})
  const hasBelowMeta = tags.length > 0 || propEntries.length > 0 || (!readOnly && addingTag)
  const hiddenPropCount = !propsExpanded && propEntries.length > COLLAPSE_PROP_THRESHOLD ? propEntries.length - COLLAPSE_PROP_THRESHOLD : 0
  const shownProps = hiddenPropCount > 0 ? propEntries.slice(0, COLLAPSE_PROP_THRESHOLD) : propEntries

  const openIconPopover = () => {
    const anchor = iconBtnRef.current
    if (!anchor) return
    openPopover(
      anchor,
      (close) => (
        <div className="flex flex-col gap-2 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-ink-2">页面图标</span>
            <div className="flex items-center gap-1">
              <Button
                size="sm"
                variant="ghost"
                icon={<IconUpload width={12} height={12} />}
                onClick={() => fileInputRef.current?.click()}
              >
                上传图片
              </Button>
              {icon && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    onUpdate({ icon: '' })
                    close()
                  }}
                >
                  移除
                </Button>
              )}
            </div>
          </div>
          <IconPicker
            value={icon}
            onSelect={(v) => {
              onUpdate({ icon: v })
              close()
            }}
          />
        </div>
      ),
      { width: 344, align: 'left' },
    )
  }

  const onUploadCustomIcon = async (file: File) => {
    try {
      const att = await uploadFile(file)
      onUpdate({ icon: att.url })
    } catch (e: any) {
      toast(e.message || '图标上传失败')
    }
  }

  const commitTag = (raw: string) => {
    const cleaned = raw.replace(/^#+/, '').trim()
    setTagDraft('')
    if (!cleaned) {
      setAddingTag(false)
      return
    }
    if (!tags.includes(cleaned)) {
      onUpdate({ tags: [...tags, cleaned] })
    }
    setAddingTag(false)
  }

  const removeTag = (t: string) => {
    onUpdate({ tags: tags.filter((x) => x !== t) })
  }

  const addPropertyRow = () => {
    let idx = propEntries.length + 1
    let key = `属性${idx}`
    while (key in (properties ?? {})) {
      idx++
      key = `属性${idx}`
    }
    setPropsExpanded(true)
    onUpdate({ properties: { ...(properties ?? {}), [key]: '' } })
  }

  const renamePropertyKey = (oldKey: string, nextRawKey: string) => {
    const nextKey = nextRawKey.trim()
    if (!nextKey || nextKey === oldKey) return
    if (nextKey in (properties ?? {})) {
      toast(`属性「${nextKey}」已存在`)
      return
    }
    const next: Record<string, any> = {}
    for (const [k, v] of Object.entries(properties ?? {})) {
      next[k === oldKey ? nextKey : k] = v
    }
    onUpdate({ properties: next })
  }

  const updatePropertyValue = (key: string, nextVal: string) => {
    if (String((properties ?? {})[key] ?? '') === nextVal) return
    onUpdate({ properties: { ...(properties ?? {}), [key]: nextVal } })
  }

  const deletePropertyKey = (key: string) => {
    const next = { ...(properties ?? {}) }
    delete next[key]
    onUpdate({ properties: next })
  }

  const tagSuggestions = knownTags
    .map((t) => t.tag)
    .filter((t) => !tags.includes(t) && (!tagDraft.trim() || t.toLowerCase().includes(tagDraft.replace(/^#+/, '').trim().toLowerCase())))
    .slice(0, 8)

  return (
    <div className="group/hero mb-5">
      {!readOnly && (
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (f) void onUploadCustomIcon(f)
          }}
        />
      )}

      {/* Zone A: Page Icon & Zero-Noise Hover Quick Actions */}
      {icon ? (
        <div className="mb-3 flex items-end gap-2">
          {readOnly ? (
            <span className="inline-flex size-12 items-center justify-center rounded-xl border border-line-subtle bg-surface text-ink shadow-2xs">
              <NodeIcon icon={icon} type="doc" size={28} />
            </span>
          ) : (
            <button
              ref={iconBtnRef}
              type="button"
              onClick={openIconPopover}
              title="点击更换文档图标"
              className="inline-flex size-12 items-center justify-center rounded-xl border border-line-subtle bg-surface text-ink shadow-2xs transition-colors hover:border-line hover:bg-hover"
            >
              <NodeIcon icon={icon} type="doc" size={28} />
            </button>
          )}
          {!readOnly && (!tags.length || !propEntries.length) && (
            <div className="qj-no-print mb-0.5 flex items-center gap-1 opacity-0 transition-opacity duration-(--dur-fast) group-hover/hero:opacity-100 focus-within:opacity-100 touch:opacity-75">
              {tags.length === 0 && !addingTag && (
                <button
                  type="button"
                  onClick={() => setAddingTag(true)}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconTag width={12} height={12} />
                  <span>添加标签</span>
                </button>
              )}
              {propEntries.length === 0 && (
                <button
                  type="button"
                  onClick={addPropertyRow}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                >
                  <IconPlus width={12} height={12} />
                  <span>添加属性</span>
                </button>
              )}
            </div>
          )}
        </div>
      ) : !readOnly ? (
        <div className="qj-no-print mb-1.5 flex min-h-6 flex-wrap items-center gap-1 opacity-0 transition-opacity duration-(--dur-fast) group-hover/hero:opacity-100 focus-within:opacity-100 touch:opacity-75">
          <button
            ref={iconBtnRef}
            type="button"
            onClick={openIconPopover}
            title="添加文档图标"
            className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          >
            <span className="text-[13px] leading-none">☺</span>
            <span>添加图标</span>
          </button>
          {tags.length === 0 && !addingTag && (
            <button
              type="button"
              onClick={() => setAddingTag(true)}
              className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
            >
              <IconTag width={12} height={12} />
              <span>添加标签</span>
            </button>
          )}
          {propEntries.length === 0 && (
            <button
              type="button"
              onClick={addPropertyRow}
              className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
            >
              <IconPlus width={12} height={12} />
              <span>添加属性</span>
            </button>
          )}
        </div>
      ) : null}

      {/* Zone B: Primary Visual Focal Point — Document Title */}
      {children}

      {/* Zone C: Below-Title Tags & Borderless Notion-Style Properties */}
      {hasBelowMeta && (
        <div className="mt-3 flex flex-col gap-2 border-b border-line-subtle pb-3.5">
          {(tags.length > 0 || (!readOnly && addingTag)) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {tags.map((t) => (
                <span
                  key={t}
                  className="inline-flex h-6 items-center gap-1 rounded-full bg-accent-softer px-2.5 text-[12px] font-medium text-accent"
                >
                  <span>#{t}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      aria-label={`移除标签 ${t}`}
                      onClick={() => removeTag(t)}
                      className="qj-no-print ml-0.5 rounded-full p-0.5 opacity-65 hover:bg-accent/15 hover:opacity-100"
                    >
                      <IconClose width={10} height={10} />
                    </button>
                  )}
                </span>
              ))}

              {!readOnly &&
                (addingTag ? (
                  <div className="qj-no-print relative inline-flex items-center">
                    <input
                      autoFocus
                      value={tagDraft}
                      placeholder="输入标签名回车…"
                      onChange={(e) => setTagDraft(e.target.value)}
                      onBlur={() => commitTag(tagDraft)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return
                        if (e.key === 'Enter' || e.key === ',') {
                          e.preventDefault()
                          commitTag(tagDraft)
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          setTagDraft('')
                          setAddingTag(false)
                        }
                      }}
                      className="h-6 w-34 rounded-full border border-accent bg-surface px-2.5 text-[12px] text-ink outline-none"
                    />
                    {tagSuggestions.length > 0 && (
                      <div className="absolute top-full left-0 z-30 mt-1 flex min-w-36 flex-col rounded-lg border border-line bg-overlay p-1 shadow-pop">
                        {tagSuggestions.map((sug) => (
                          <button
                            key={sug}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault()
                              commitTag(sug)
                            }}
                            className="flex h-7 items-center gap-1.5 rounded-md px-2 text-left text-[12px] text-ink-2 hover:bg-hover hover:text-ink"
                          >
                            <IconTag width={12} height={12} className="text-ink-4" />
                            <span className="truncate">#{sug}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setAddingTag(true)}
                    className="qj-no-print inline-flex h-6 items-center gap-1 rounded-full px-2 text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                  >
                    <IconPlus width={11} height={11} />
                    <span>标签</span>
                  </button>
                ))}

              {!readOnly && propEntries.length === 0 && (
                <button
                  type="button"
                  onClick={addPropertyRow}
                  className="qj-no-print inline-flex h-6 items-center gap-1 rounded-full px-2 text-[12px] text-ink-3 opacity-0 transition-opacity group-hover/hero:opacity-100 hover:bg-hover hover:text-ink focus:opacity-100"
                >
                  <IconPlus width={11} height={11} />
                  <span>添加属性</span>
                </button>
              )}
            </div>
          )}

          {propEntries.length > 0 && (
            <div className="flex flex-col gap-0.5">
              {shownProps.map(([k, v]) => (
                <PropertyRow
                  key={k}
                  propKey={k}
                  propValue={typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? '')}
                  readOnly={readOnly}
                  onRenameKey={(nextK) => renamePropertyKey(k, nextK)}
                  onChangeValue={(nextV) => updatePropertyValue(k, nextV)}
                  onDelete={() => deletePropertyKey(k)}
                />
              ))}

              {(!readOnly || propEntries.length > COLLAPSE_PROP_THRESHOLD) && (
                <div className="qj-no-print mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px]">
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={addPropertyRow}
                      className="inline-flex h-6.5 items-center gap-1 rounded-md px-1.5 text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                    >
                      <IconPlus width={12} height={12} />
                      <span>添加属性</span>
                    </button>
                  )}
                  {propEntries.length > COLLAPSE_PROP_THRESHOLD && (
                    <button
                      type="button"
                      onClick={() => setPropsExpanded((v) => !v)}
                      className="inline-flex h-6.5 items-center gap-1 rounded-md px-1.5 text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                    >
                      <IconChevron
                        width={12}
                        height={12}
                        className={cn('transition-transform', propsExpanded ? '-rotate-90' : 'rotate-90')}
                      />
                      <span>{propsExpanded ? '收起部分属性' : `展开其余 ${hiddenPropCount} 项属性`}</span>
                    </button>
                  )}
                  {!readOnly && tags.length === 0 && !addingTag && (
                    <button
                      type="button"
                      onClick={() => setAddingTag(true)}
                      className="inline-flex h-6.5 items-center gap-1 rounded-md px-1.5 text-ink-3 opacity-0 transition-opacity group-hover/hero:opacity-100 hover:bg-hover hover:text-ink focus:opacity-100"
                    >
                      <IconTag width={12} height={12} />
                      <span>添加标签</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function PropertyRow({
  propKey,
  propValue,
  readOnly,
  onRenameKey,
  onChangeValue,
  onDelete,
}: {
  propKey: string
  propValue: string
  readOnly?: boolean
  onRenameKey: (nextKey: string) => void
  onChangeValue: (nextVal: string) => void
  onDelete: () => void
}) {
  const [k, setK] = useState(propKey)
  const [v, setV] = useState(propValue)

  useEffect(() => setK(propKey), [propKey])
  useEffect(() => setV(propValue), [propValue])

  if (readOnly) {
    return (
      <div className="flex items-center gap-2 rounded-md py-0.5 text-[12.5px]">
        <div className="flex w-28 shrink-0 items-center gap-1 text-ink-3 @sm:w-36">
          <IconList width={12.5} height={12.5} className="shrink-0 text-ink-4" />
          <span className="truncate px-1.5 font-medium text-ink-3">{propKey}</span>
        </div>
        <span className="min-w-0 flex-1 truncate px-2 text-ink">{propValue || '—'}</span>
      </div>
    )
  }

  return (
    <div className="group/prop flex items-center gap-2 rounded-md py-0.5 text-[12.5px]">
      <div className="flex w-28 shrink-0 items-center gap-1 text-ink-3 @sm:w-36">
        <IconList width={12.5} height={12.5} className="shrink-0 text-ink-4" />
        <input
          value={k}
          aria-label="属性名"
          onChange={(e) => setK(e.target.value)}
          onBlur={() => onRenameKey(k)}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
          className="h-7 min-w-0 flex-1 truncate rounded-md bg-transparent px-1.5 font-medium text-ink-3 transition-colors hover:bg-hover focus:bg-surface focus:text-ink"
        />
      </div>
      <input
        value={v}
        aria-label={`属性 ${propKey} 的值`}
        placeholder="空"
        onChange={(e) => setV(e.target.value)}
        onBlur={() => onChangeValue(v)}
        onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
        className="h-7 min-w-0 flex-1 rounded-md bg-transparent px-2 text-ink transition-colors placeholder:text-ink-4 hover:bg-hover focus:bg-surface"
      />
      <button
        type="button"
        title="删除属性"
        aria-label={`删除属性 ${propKey}`}
        onClick={onDelete}
        className="qj-no-print grid size-6 shrink-0 place-items-center rounded-md text-ink-4 opacity-0 transition-opacity group-hover/prop:opacity-100 hover:bg-hover hover:text-danger focus:opacity-100"
      >
        <IconClose width={12} height={12} />
      </button>
    </div>
  )
}
