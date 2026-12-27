// Document Hero Header & Whisper-Quiet Metadata Strip (`DocMetaBar.tsx`):
// 1. Zone A: Page icon tile (or zero-noise hover-only icon micro-buttons when empty)
// 2. Zone B: Undisputed visual anchor — Document Title (`children`)
// 3. Zone C: Below-title `#tag` chips (with `GET /api/tags` autocomplete) + collapsible
//    borderless 2-column key/value properties with icon-driven controls.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { api, uploadFile, type TagCount } from '../api'
import { openPopover, toast } from './dialog'
import IconPicker from './IconPicker'
import {
  IconChevron,
  IconClose,
  IconList,
  IconPalette,
  IconPlus,
  IconTag,
  IconTrash,
  IconUpload,
  NodeIcon,
} from './icons'
import { cn, IconButton } from './ui'

export interface DocMetadataPatch {
  icon?: string
  tags?: string[]
  properties?: Record<string, any>
}

const COLLAPSE_PROP_THRESHOLD = 4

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
  const hiddenPropCount =
    !propsExpanded && propEntries.length > COLLAPSE_PROP_THRESHOLD
      ? propEntries.length - COLLAPSE_PROP_THRESHOLD
      : 0
  const shownProps = hiddenPropCount > 0 ? propEntries.slice(0, COLLAPSE_PROP_THRESHOLD) : propEntries

  const openIconPopover = () => {
    const anchor = iconBtnRef.current
    if (!anchor) return
    openPopover(
      anchor,
      (close) => (
        <div className="flex flex-col gap-2 p-2.5">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-ink-3">
              <IconPalette width={13} height={13} />
            </span>
            <div className="flex items-center gap-0.5">
              <IconButton
                size="sm"
                label="上传自定义图标"
                onClick={() => fileInputRef.current?.click()}
              >
                <IconUpload width={13.5} height={13.5} />
              </IconButton>
              {icon && (
                <IconButton
                  size="sm"
                  variant="danger-ghost"
                  label="移除页面图标"
                  onClick={() => {
                    onUpdate({ icon: '' })
                    close()
                  }}
                >
                  <IconTrash width={13.5} height={13.5} />
                </IconButton>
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
    <div className={cn('group/hero', hasBelowMeta ? 'mb-7' : 'mb-6')}>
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

      {/* Zone A: Page Icon & Whisper-Quiet Icon-Only Hover Strip */}
      {icon ? (
        <div className="mb-3.5 flex items-end gap-2">
          {readOnly ? (
            <span className="inline-flex size-12 items-center justify-center rounded-2xl border border-line-subtle bg-surface/85 text-ink shadow-2xs">
              <NodeIcon icon={icon} type="doc" size={28} />
            </span>
          ) : (
            <button
              ref={iconBtnRef}
              type="button"
              aria-label="更换文档图标"
              title="更换文档图标"
              onClick={openIconPopover}
              className="inline-flex size-12 items-center justify-center rounded-2xl border border-line-subtle bg-surface/85 text-ink shadow-2xs transition-[border-color,background-color,transform] duration-(--dur-fast) hover:border-line hover:bg-hover active:scale-95"
            >
              <NodeIcon icon={icon} type="doc" size={28} />
            </button>
          )}
          {!readOnly && (!tags.length || !propEntries.length) && (
            <div className="qj-no-print mb-0.5 flex items-center gap-0.5 opacity-0 transition-opacity duration-(--dur-fast) group-hover/hero:opacity-100 focus-within:opacity-100 touch:opacity-75">
              {tags.length === 0 && !addingTag && (
                <IconButton size="sm" label="添加标签" onClick={() => setAddingTag(true)}>
                  <IconTag width={13} height={13} />
                </IconButton>
              )}
              {propEntries.length === 0 && (
                <IconButton size="sm" label="添加属性" onClick={addPropertyRow}>
                  <IconList width={13} height={13} />
                </IconButton>
              )}
            </div>
          )}
        </div>
      ) : !readOnly ? (
        <div className="qj-no-print mb-1.5 flex min-h-6 items-center gap-0.5 opacity-0 transition-opacity duration-(--dur-fast) group-hover/hero:opacity-100 focus-within:opacity-100 touch:opacity-75">
          <IconButton ref={iconBtnRef} size="sm" label="添加页面图标" onClick={openIconPopover}>
            <IconPalette width={13.5} height={13.5} />
          </IconButton>
          {tags.length === 0 && !addingTag && (
            <IconButton size="sm" label="添加标签" onClick={() => setAddingTag(true)}>
              <IconTag width={13} height={13} />
            </IconButton>
          )}
          {propEntries.length === 0 && (
            <IconButton size="sm" label="添加属性" onClick={addPropertyRow}>
              <IconList width={13} height={13} />
            </IconButton>
          )}
        </div>
      ) : null}

      {/* Zone B: Primary Visual Focal Point — Document Title */}
      {children}

      {/* Zone C: Whisper-Quiet Below-Title Tags & Collapsible Properties */}
      {hasBelowMeta && (
        <div className="mt-3.5 flex flex-col gap-2 border-b border-line-subtle pb-3.5">
          {(tags.length > 0 || (!readOnly && addingTag)) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {tags.map((t) => (
                <span
                  key={t}
                  className="inline-flex h-5.5 items-center gap-1 rounded-full bg-accent-softer px-2.5 text-[11.5px] font-medium text-accent"
                >
                  <span>#{t}</span>
                  {!readOnly && (
                    <button
                      type="button"
                      aria-label={`移除标签 ${t}`}
                      onClick={() => removeTag(t)}
                      className="qj-no-print -mr-0.5 rounded-full p-0.5 opacity-60 transition-opacity hover:bg-accent/15 hover:opacity-100"
                    >
                      <IconClose width={9.5} height={9.5} />
                    </button>
                  )}
                </span>
              ))}

              {!readOnly &&
                (addingTag ? (
                  <div className="qj-no-print relative inline-flex items-center">
                    <input
                      autoFocus
                      aria-label="输入标签名"
                      value={tagDraft}
                      placeholder="#标签…"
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
                      className="h-5.5 w-28 rounded-full border border-accent bg-surface px-2.5 text-[11.5px] text-ink outline-none"
                    />
                    {tagSuggestions.length > 0 && (
                      <div className="absolute top-full left-0 z-50 mt-1 flex min-w-36 flex-col rounded-xl border border-(--glass-border,var(--border-default)) bg-(--glass-bg-strong,color-mix(in_oklab,var(--bg-overlay)_88%,transparent)) p-1 shadow-pop backdrop-blur-xl animate-pop">
                        {tagSuggestions.map((sug) => (
                          <button
                            key={sug}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault()
                              commitTag(sug)
                            }}
                            className="flex h-7 items-center gap-1.5 rounded-lg px-2 text-left text-[12px] text-ink-2 hover:bg-hover hover:text-ink"
                          >
                            <IconTag width={11.5} height={11.5} className="text-ink-4" />
                            <span className="truncate">#{sug}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <IconButton
                    size="sm"
                    label="添加标签"
                    className="qj-no-print size-5.5 rounded-full"
                    onClick={() => setAddingTag(true)}
                  >
                    <IconPlus width={11.5} height={11.5} />
                  </IconButton>
                ))}

              {!readOnly && propEntries.length === 0 && (
                <IconButton
                  size="sm"
                  label="添加属性"
                  className="qj-no-print size-5.5 rounded-full opacity-0 group-hover/hero:opacity-100 focus:opacity-100"
                  onClick={addPropertyRow}
                >
                  <IconList width={11.5} height={11.5} />
                </IconButton>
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
                <div className="qj-no-print mt-0.5 flex items-center gap-1">
                  {!readOnly && (
                    <IconButton size="sm" label="添加属性" onClick={addPropertyRow}>
                      <IconPlus width={12.5} height={12.5} />
                    </IconButton>
                  )}
                  {propEntries.length > COLLAPSE_PROP_THRESHOLD && (
                    <button
                      type="button"
                      aria-label={propsExpanded ? '收起部分属性' : `展开其余 ${hiddenPropCount} 项属性`}
                      title={propsExpanded ? '收起部分属性' : `展开其余 ${hiddenPropCount} 项属性`}
                      onClick={() => setPropsExpanded((v) => !v)}
                      className="inline-flex h-6 items-center gap-1 rounded-full bg-inset px-2 text-[11px] font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                    >
                      <IconChevron
                        width={11.5}
                        height={11.5}
                        className={cn('transition-transform duration-(--dur-fast)', propsExpanded ? '-rotate-90' : 'rotate-90')}
                      />
                      {!propsExpanded && <span className="tabular">+{hiddenPropCount}</span>}
                    </button>
                  )}
                  {!readOnly && tags.length === 0 && !addingTag && (
                    <IconButton
                      size="sm"
                      label="添加标签"
                      className="opacity-0 group-hover/hero:opacity-100 focus:opacity-100"
                      onClick={() => setAddingTag(true)}
                    >
                      <IconTag width={12} height={12} />
                    </IconButton>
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
        <div className="flex w-28 shrink-0 items-center gap-1 text-ink-3 @sm:w-34">
          <IconList width={12} height={12} className="shrink-0 text-ink-4" />
          <span className="truncate px-1 font-medium text-ink-3">{propKey}</span>
        </div>
        <span className="min-w-0 flex-1 truncate px-1.5 text-ink">{propValue || '—'}</span>
      </div>
    )
  }

  return (
    <div className="group/prop flex items-center gap-1.5 rounded-lg py-0.5 text-[12.5px]">
      <div className="flex w-28 shrink-0 items-center gap-1 text-ink-3 @sm:w-34">
        <IconList width={12} height={12} className="shrink-0 text-ink-4" />
        <input
          value={k}
          aria-label="属性名"
          onChange={(e) => setK(e.target.value)}
          onBlur={() => onRenameKey(k)}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
          className="h-6.5 min-w-0 flex-1 truncate rounded-md border border-transparent bg-transparent px-1.5 font-medium text-ink-3 outline-none transition-colors hover:bg-hover focus:border-line focus:bg-surface focus:text-ink"
        />
      </div>
      <input
        value={v}
        aria-label={`属性 ${propKey} 的值`}
        placeholder="—"
        onChange={(e) => setV(e.target.value)}
        onBlur={() => onChangeValue(v)}
        onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
        className="h-6.5 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-2 text-ink outline-none transition-colors placeholder:text-ink-4 hover:bg-hover focus:border-line focus:bg-surface"
      />
      <IconButton
        size="sm"
        variant="danger-ghost"
        label={`删除属性 ${propKey}`}
        onClick={onDelete}
        className="qj-no-print opacity-0 group-hover/prop:opacity-100 focus:opacity-100"
      >
        <IconClose width={12} height={12} />
      </IconButton>
    </div>
  )
}
