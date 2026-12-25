// Document Icon, `#标签` Pills (with `GET /api/tags` autocomplete), and YAML Key/Value
// Properties Bar for `DocPage.tsx`.

import { useEffect, useRef, useState } from 'react'
import { api, uploadFile, type TagCount } from '../api'
import { openPopover, toast } from './dialog'
import IconPicker from './IconPicker'
import { IconClose, IconPlus, IconTag, IconUpload, NodeIcon } from './icons'
import { Button, cn } from './ui'

export interface DocMetadataPatch {
  icon?: string
  tags?: string[]
  properties?: Record<string, any>
}

export default function DocMetaBar({
  repoId,
  icon,
  tags,
  properties,
  onUpdate,
}: {
  repoId: string
  icon: string
  tags: string[]
  properties: Record<string, any>
  onUpdate: (patch: DocMetadataPatch) => void
}) {
  const [addingTag, setAddingTag] = useState(false)
  const [tagDraft, setTagDraft] = useState('')
  const [knownTags, setKnownTags] = useState<TagCount[]>([])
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
  const hasAnyMeta = Boolean(icon) || tags.length > 0 || propEntries.length > 0 || addingTag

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
    <div className="qj-no-print group/meta mb-3">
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

      {/* Quick action pills (subtle until hovered when doc has no metadata yet) */}
      <div
        className={cn(
          'mb-2 flex flex-wrap items-center gap-1.5 transition-opacity',
          hasAnyMeta ? 'opacity-100' : 'opacity-60 hover:opacity-100 focus-within:opacity-100',
        )}
      >
        <button
          ref={iconBtnRef}
          type="button"
          onClick={openIconPopover}
          title={icon ? '点击更换文档图标' : '添加文档图标'}
          className={cn(
            'inline-flex items-center justify-center rounded-lg transition-colors hover:bg-hover',
            icon
              ? 'size-11 border border-line-subtle bg-surface text-ink shadow-2xs'
              : 'h-6.5 gap-1 px-2 text-[12px] text-ink-3 hover:text-ink',
          )}
        >
          {icon ? (
            <NodeIcon icon={icon} type="doc" size={26} />
          ) : (
            <>
              <span className="text-[13px]">☺</span>
              <span>添加图标</span>
            </>
          )}
        </button>

        {/* Tags */}
        {tags.map((t) => (
          <span
            key={t}
            className="inline-flex h-6.5 items-center gap-1 rounded-full bg-accent-soft px-2.5 text-[12px] font-medium text-accent"
          >
            <span>#{t}</span>
            <button
              type="button"
              aria-label={`移除标签 ${t}`}
              onClick={() => removeTag(t)}
              className="ml-0.5 rounded-full p-0.5 opacity-70 hover:bg-accent/15 hover:opacity-100"
            >
              <IconClose width={10} height={10} />
            </button>
          </span>
        ))}

        {addingTag ? (
          <div className="relative inline-flex items-center">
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
              className="h-6.5 w-34 rounded-full border border-accent bg-surface px-2.5 text-[12px] text-ink outline-none"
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
            className="inline-flex h-6.5 items-center gap-1 rounded-md px-2 text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          >
            <IconTag width={12} height={12} />
            <span>{tags.length ? '标签' : '添加标签'}</span>
          </button>
        )}

        <button
          type="button"
          onClick={addPropertyRow}
          className="inline-flex h-6.5 items-center gap-1 rounded-md px-2 text-[12px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
        >
          <IconPlus width={12} height={12} />
          <span>添加属性</span>
        </button>
      </div>

      {/* Custom YAML Properties Key/Value Table */}
      {propEntries.length > 0 && (
        <div className="mt-2 mb-4 divide-y divide-line-subtle rounded-xl border border-line-subtle bg-surface/65 px-3 py-1">
          {propEntries.map(([k, v]) => (
            <PropertyRow
              key={k}
              propKey={k}
              propValue={typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? '')}
              onRenameKey={(nextK) => renamePropertyKey(k, nextK)}
              onChangeValue={(nextV) => updatePropertyValue(k, nextV)}
              onDelete={() => deletePropertyKey(k)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function PropertyRow({
  propKey,
  propValue,
  onRenameKey,
  onChangeValue,
  onDelete,
}: {
  propKey: string
  propValue: string
  onRenameKey: (nextKey: string) => void
  onChangeValue: (nextVal: string) => void
  onDelete: () => void
}) {
  const [k, setK] = useState(propKey)
  const [v, setV] = useState(propValue)

  useEffect(() => setK(propKey), [propKey])
  useEffect(() => setV(propValue), [propValue])

  return (
    <div className="group/prop flex items-center gap-2 py-1.5 text-[12.5px]">
      <input
        value={k}
        aria-label="属性名"
        onChange={(e) => setK(e.target.value)}
        onBlur={() => onRenameKey(k)}
        onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
        className="h-7 w-28 shrink-0 truncate rounded-md px-1.5 font-medium text-ink-3 transition-colors hover:bg-hover focus:bg-surface focus:text-ink sm:w-36"
      />
      <input
        value={v}
        aria-label={`属性 ${propKey} 的值`}
        placeholder="空"
        onChange={(e) => setV(e.target.value)}
        onBlur={() => onChangeValue(v)}
        onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && e.currentTarget.blur()}
        className="h-7 min-w-0 flex-1 rounded-md px-2 text-ink transition-colors placeholder:text-ink-4 hover:bg-hover focus:bg-surface"
      />
      <button
        type="button"
        title="删除属性"
        aria-label={`删除属性 ${propKey}`}
        onClick={onDelete}
        className="grid size-6 shrink-0 place-items-center rounded-md text-ink-4 opacity-0 transition-opacity group-hover/prop:opacity-100 hover:bg-hover hover:text-danger focus:opacity-100"
      >
        <IconClose width={12} height={12} />
      </button>
    </div>
  )
}
