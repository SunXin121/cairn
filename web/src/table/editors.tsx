import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { formatSize, uploadFile } from '../api'
import { openPopover, toast } from '../components/dialog'
import { IconCheck, IconClose, IconDoc, IconLink, IconPlus, IconUpload } from '../components/icons'
import { openMediaLightbox } from '../components/MediaLightbox'
import { IconButton } from '../components/ui'
import { DateField } from './DatePicker'
import { cellValue, choiceCollector, choiceOf, displayText, formatProgress, isEmptyValue, parseText } from './engine'
import { FieldTypeIcon } from './icons'
import type { TableModel } from './model'
import type { AttachmentValue, Choice, Field, Rec } from './types'
import { baseField, isComputed, ratingMax } from './types'

export function Tag({ choice, onRemove }: { choice: Choice; onRemove?: () => void }) {
  return (
    <span className={`bt-tag c${choice.color % 10}`}>
      <span className="ellipsis">{choice.name || ' '}</span>
      {onRemove && (
        <button
          type="button"
          aria-label={`移除 ${choice.name}`}
          className="bt-tag-x"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            onRemove()
          }}
        >
          ×
        </button>
      )}
    </span>
  )
}

export function Tags({ field, value }: { field: Field; value: any }) {
  const ids: string[] = field.type === 'select' ? (value ? [value] : []) : Array.isArray(value) ? value : []
  const choices = ids.map((id) => choiceOf(field, id)).filter(Boolean) as Choice[]
  return (
    <span className="bt-tags">
      {choices.map((c) => (
        <Tag key={c.id} choice={c} />
      ))}
    </span>
  )
}

/** Searchable option list for single / multi select, can create new options. */
export function ChoicePicker({
  field,
  value,
  onChange,
  onCreate,
  onDone,
  initialQuery = '',
  readOnly,
}: {
  field: Field
  value: any
  onChange: (v: any) => void
  onCreate?: (name: string) => string
  onDone?: () => void
  initialQuery?: string
  readOnly?: boolean
}) {
  const multi = field.type === 'multiselect'
  const [q, setQ] = useState(initialQuery)
  const [hi, setHi] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const focus = () => {
      const el = inputRef.current
      if (el && document.activeElement !== el) {
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
      }
    }
    const raf = requestAnimationFrame(focus)
    const t = setTimeout(focus, 60)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(t)
    }
  }, [])
  const selected: string[] = multi ? (Array.isArray(value) ? value : []) : value ? [value] : []
  const choices = field.options.choices ?? []
  const query = q.trim().toLowerCase()
  const list = query ? choices.filter((c) => c.name.toLowerCase().includes(query)) : choices
  const canCreate = !!onCreate && !readOnly && query !== '' && !choices.some((c) => c.name.toLowerCase() === query)
  const total = list.length + (canCreate ? 1 : 0)

  const pick = (id: string) => {
    if (multi) {
      onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id])
      setQ('')
    } else {
      onChange(selected[0] === id ? undefined : id)
      onDone?.()
    }
  }
  const create = () => {
    if (!onCreate) return
    const id = onCreate(q.trim())
    if (multi) {
      onChange([...selected, id])
      setQ('')
    } else {
      onChange(id)
      onDone?.()
    }
  }

  return (
    <div className="bt-picker" onMouseDown={(e) => e.target instanceof HTMLInputElement || e.preventDefault()}>
      {multi && selected.length > 0 && (
        <div className="bt-picker-selected">
          {selected.map((id) => {
            const c = choiceOf(field, id)
            return c ? <Tag key={id} choice={c} onRemove={readOnly ? undefined : () => pick(id)} /> : null
          })}
        </div>
      )}
      <input
        ref={inputRef}
        className="bt-picker-input"
        autoFocus
        value={q}
        placeholder={onCreate ? '搜索或回车新建选项…' : '搜索选项…'}
        onChange={(e) => {
          setQ(e.target.value)
          setHi(0)
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setHi((h) => Math.min(total - 1, h + 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setHi((h) => Math.max(0, h - 1))
          } else if (e.key === 'Enter') {
            e.preventDefault()
            e.stopPropagation()
            if (hi < list.length) pick(list[hi].id)
            else if (canCreate) create()
            else onDone?.()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onDone?.()
          } else if (e.key === 'Backspace' && !q && multi && selected.length) {
            onChange(selected.slice(0, -1))
          }
        }}
      />
      <div className="bt-picker-list">
        {list.map((c, i) => (
          <button key={c.id} className={'bt-picker-item' + (i === hi ? ' hi' : '')} onMouseEnter={() => setHi(i)} onClick={() => !readOnly && pick(c.id)}>
            <Tag choice={c} />
            <span className="spacer" />
            {selected.includes(c.id) && <IconCheck width={14} height={14} className="bt-check" />}
          </button>
        ))}
        {canCreate && (
          <button className={'bt-picker-item create' + (hi === list.length ? ' hi' : '')} onMouseEnter={() => setHi(list.length)} onClick={create}>
            <IconPlus width={14} height={14} /> 创建选项 <Tag choice={{ id: '', name: q.trim(), color: choices.length % 10 }} />
          </button>
        )}
        {!list.length && !canCreate && <div className="bt-picker-empty">{choices.length ? '没有匹配的选项' : '还没有选项，输入名称回车创建'}</div>}
      </div>
    </div>
  )
}

const isImage = (a: AttachmentValue) => a.mime.startsWith('image/')

/** Full-screen GPU vector & image lightbox for Bitable attachments (`GalleryView` & `AttachmentList`). */
export function openImageLightbox(images: AttachmentValue[], initialIndex = 0) {
  if (!images.length) return
  openMediaLightbox(
    images.map((a) => ({
      kind: a.mime === 'image/svg+xml' || /\.svg(?:[?#]|$)/i.test(a.url) ? 'svg' : 'image',
      src: a.url,
      title: a.size > 0 ? `${a.name} · ${formatSize(a.size)}` : a.name,
      alt: a.name,
    })),
    initialIndex,
  )
}

export function pickFiles(multiple = true): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = multiple
    input.style.display = 'none'
    document.body.appendChild(input)
    input.onchange = () => {
      resolve(Array.from(input.files ?? []))
      input.remove()
    }
    input.addEventListener('cancel', () => input.remove())
    input.click()
  })
}

export async function uploadAll(files: File[], onProgress?: (text: string) => void): Promise<AttachmentValue[]> {
  const out: AttachmentValue[] = []
  for (const [i, file] of files.entries()) {
    try {
      const a = await uploadFile(file, undefined, (r) => onProgress?.(`上传中 ${i + 1}/${files.length} · ${Math.round(r * 100)}%`))
      out.push({ id: a.id, name: a.name, url: a.url, mime: a.mime, size: a.size })
    } catch (e: any) {
      toast(`「${file.name}」上传失败：${e.message}`)
    }
  }
  onProgress?.('')
  return out
}

export function AttachmentList({ value, onChange, readOnly }: { value: AttachmentValue[] | undefined; onChange: (v: AttachmentValue[]) => void; readOnly?: boolean }) {
  const list = useMemo(() => value ?? [], [value])
  const images = useMemo(() => list.filter(isImage), [list])
  const [progress, setProgress] = useState('')
  const [over, setOver] = useState(false)
  const add = async (files: File[]) => {
    if (!files.length) return
    const added = await uploadAll(files, setProgress)
    if (added.length) onChange([...list, ...added])
  }
  const onPreview = (e: React.MouseEvent, a: AttachmentValue) => {
    if (!isImage(a)) return
    e.preventDefault()
    const i = images.findIndex((x) => x.id === a.id && x.url === a.url)
    openImageLightbox(images, Math.max(0, i))
  }
  return (
    <div
      className={'bt-files' + (over ? ' over' : '')}
      onDragOver={(e) => {
        if (readOnly || !e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (readOnly) return
        e.preventDefault()
        setOver(false)
        add(Array.from(e.dataTransfer.files))
      }}
    >
      {list.map((a, i) => (
        <div key={a.id + i} className="bt-file">
          <a href={a.url} target="_blank" rel="noreferrer" className="bt-file-thumb" onClick={(e) => onPreview(e, a)}>
            {isImage(a) ? <img src={a.url} alt="" loading="lazy" /> : <IconDoc width={20} height={20} />}
          </a>
          <a href={a.url} target="_blank" rel="noreferrer" className="bt-file-name ellipsis" title={a.name} onClick={(e) => onPreview(e, a)}>
            {a.name}
          </a>
          <span className="bt-file-size">{formatSize(a.size)}</span>
          {!readOnly && (
            <IconButton size="sm" label={`移除附件 ${a.name}`} onClick={() => onChange(list.filter((_, j) => j !== i))}>
              <IconClose width={13.5} height={13.5} />
            </IconButton>
          )}
        </div>
      ))}
      {!readOnly && (
        <button className="btn sm bt-file-add" disabled={!!progress} onClick={async () => add(await pickFiles())}>
          <IconUpload width={14} height={14} /> {progress || '点击或拖拽上传文件'}
        </button>
      )}
      {readOnly && !list.length && <span className="muted">无附件</span>}
    </div>
  )
}

export const contactHref = (type: string, v: string) => (type === 'phone' ? 'tel:' + v.replace(/[^\d+]/g, '') : 'mailto:' + v.trim())

/** Stars; clicking the current score clears it. */
export function Rating({ field, value, onChange, small }: { field: Field; value: any; onChange?: (v: number | undefined) => void; small?: boolean }) {
  const [hover, setHover] = useState(0)
  const n = typeof value === 'number' ? value : 0
  const shown = hover || n
  return (
    <span className={'bt-rating' + (small ? ' sm' : '') + (onChange ? ' editable' : '')} onMouseLeave={() => setHover(0)}>
      {Array.from({ length: ratingMax(field) }, (_, i) => (
        <span
          key={i}
          className={'bt-star' + (i < shown ? ' on' : '')}
          onMouseEnter={() => onChange && setHover(i + 1)}
          onClick={(e) => {
            if (!onChange) return
            e.stopPropagation()
            onChange(n === i + 1 ? undefined : i + 1)
          }}
        >
          ★
        </span>
      ))}
    </span>
  )
}

export function ProgressBar({ field, value }: { field: Field; value: any }) {
  if (typeof value !== 'number') return null
  const pct = Math.max(0, Math.min(1, value)) * 100
  return (
    <span className="bt-progress">
      <span className="bt-progress-track">
        <span className={'bt-progress-fill' + (value >= 1 ? ' done' : '')} style={{ width: pct + '%' }} />
      </span>
      <span className="bt-progress-text">{formatProgress(field, value)}</span>
    </span>
  )
}

/** Text input that commits on blur / Enter. */
function CommitInput({
  value,
  onCommit,
  multiline,
  readOnly,
  inputMode,
  placeholder,
}: {
  value: string
  onCommit: (s: string) => void
  multiline?: boolean
  readOnly?: boolean
  inputMode?: 'decimal' | 'url' | 'tel' | 'email'
  placeholder?: string
}) {
  const [v, setV] = useState(value)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => setV(value), [value])
  useEffect(() => {
    const el = ref.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = Math.min(el.scrollHeight + 2, 320) + 'px'
    }
  }, [v])
  const commit = () => v !== value && onCommit(v)
  if (multiline)
    return <textarea ref={ref} className="bt-input" rows={2} value={v} readOnly={readOnly} placeholder={placeholder} onChange={(e) => setV(e.target.value)} onBlur={commit} />
  return (
    <input
      className="bt-input"
      value={v}
      readOnly={readOnly}
      inputMode={inputMode}
      placeholder={placeholder}
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && (e.target as HTMLInputElement).blur()}
    />
  )
}

/** Editor for one field of one record (record card). */
export function FieldInput({ model, field, rec, readOnly }: { model: TableModel; field: Field; rec: Rec; readOnly?: boolean }) {
  const v = cellValue(rec, field)
  const set = (value: any) => model.setCells([{ rec: rec.id, field: field.id, value }])
  const parse = (s: string) => {
    const col = choiceCollector([field])
    return parseText(field, s, col.resolve)
  }
  const ro = readOnly || model.readOnly
  if (isComputed(field.type)) {
    if (field.rt?.error) return <div className="bt-static bt-field-error">{field.rt.error}</div>
    const b = baseField(field)
    if (b.type === 'checkbox') return <input type="checkbox" className="bt-checkbox" checked={!!v} disabled />
    if (b.type === 'progress') return <div className="bt-static">{typeof v === 'number' ? <ProgressBar field={b} value={v} /> : <span className="muted">—</span>}</div>
    return <div className="bt-static bt-static-wrap">{displayText(field, v) || <span className="muted">—</span>}</div>
  }
  switch (field.type) {
    case 'link':
      return <LinkField model={model} field={field} value={v} onChange={set} readOnly={ro} />
    case 'text':
      return <CommitInput value={v ?? ''} readOnly={ro} onCommit={(s) => set(s.trim())} placeholder={ro ? '' : '输入文本…'} />
    case 'longtext':
      return <CommitInput multiline value={v ?? ''} readOnly={ro} onCommit={(s) => set(s)} placeholder={ro ? '' : '输入多行文本…'} />
    case 'number':
      return <CommitInput value={displayText(field, v)} readOnly={ro} inputMode="decimal" onCommit={(s) => set(parse(s))} placeholder={ro ? '' : '输入数字…'} />
    case 'url':
      return (
        <div className="bt-url">
          <CommitInput value={v ?? ''} readOnly={ro} inputMode="url" onCommit={(s) => set(s.trim())} placeholder={ro ? '' : 'https://'} />
          {v && (
            <a className="icon-btn" href={safeHref(v)} target="_blank" rel="noreferrer" title="打开链接" aria-label="打开链接">
              <IconLink width={15} height={15} />
            </a>
          )}
        </div>
      )
    case 'phone':
    case 'email':
      return (
        <div className="bt-url">
          <CommitInput
            value={v ?? ''}
            readOnly={ro}
            inputMode={field.type === 'phone' ? 'tel' : 'email'}
            onCommit={(s) => set(s.trim())}
            placeholder={ro ? '' : field.type === 'phone' ? '输入电话号码' : 'name@example.com'}
          />
          {v && (
            <a
              className="icon-btn"
              href={contactHref(field.type, v)}
              title={field.type === 'phone' ? '拨打电话' : '发送邮件'}
              aria-label={field.type === 'phone' ? '拨打电话' : '发送邮件'}
            >
              <IconLink width={15} height={15} />
            </a>
          )}
        </div>
      )
    case 'rating':
      return <Rating field={field} value={v} onChange={ro ? undefined : set} />
    case 'progress':
      return (
        <div className="bt-progress-input">
          {!ro ? (
            <input
              type="range"
              className="bt-progress-range"
              min={0}
              max={100}
              step={1}
              value={typeof v === 'number' ? Math.round(Math.max(0, Math.min(1, v)) * 100) : 0}
              onChange={(e) => set(Number(e.target.value) / 100)}
            />
          ) : (
            <ProgressBar field={field} value={v} />
          )}
          <CommitInput
            value={typeof v === 'number' ? String(Math.round(v * 1e6) / 1e4) : ''}
            readOnly={ro}
            inputMode="decimal"
            onCommit={(s) => set(parse(s))}
            placeholder={ro ? '' : '0'}
          />
          <span className="muted">%</span>
        </div>
      )
    case 'checkbox':
      return <input type="checkbox" className="bt-checkbox" checked={!!v} disabled={ro} onChange={(e) => set(e.target.checked)} />
    case 'date':
      return <DateField value={typeof v === 'string' ? v : undefined} withTime={!!field.options.time} onChange={set} readOnly={ro} />
    case 'select':
    case 'multiselect':
      return <ChoiceField model={model} field={field} value={v} onChange={set} readOnly={ro} />
    case 'attachment':
      return <AttachmentList value={v} onChange={set} readOnly={ro} />
  }
  return null
}

export function safeHref(url: string) {
  const u = url.trim()
  if (/^(https?:|mailto:|tel:|\/)/i.test(u)) return u
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return '#'
  return 'https://' + u
}

function ChoiceField({ model, field, value, onChange, readOnly }: { model: TableModel; field: Field; value: any; onChange: (v: any) => void; readOnly?: boolean }) {
  const ref = useRef<HTMLButtonElement>(null)
  const open = () => {
    if (readOnly || !ref.current) return
    openPopover(
      ref.current,
      (close) => <LivePicker model={model} fieldId={field.id} initial={value} onChange={onChange} onDone={close} />,
      { width: 280 },
    )
  }
  return (
    <button ref={ref} className="bt-input bt-choice-field" onClick={open} disabled={readOnly}>
      <Tags field={field} value={value} />
      {(value === undefined || (Array.isArray(value) && !value.length)) && <span className="muted">{readOnly ? '—' : '请选择…'}</span>}
    </button>
  )
}

/** ChoicePicker that follows the live field (new options appear immediately). */
export function LivePicker({ model, fieldId, initial, onChange, onDone, initialQuery }: { model: TableModel; fieldId: string; initial: any; onChange: (v: any) => void; onDone: () => void; initialQuery?: string }) {
  const [, force] = useState(0)
  const [value, setValue] = useState(initial)
  useEffect(() => model.subscribe(() => force((n) => n + 1)), [model])
  const field = model.field(fieldId)
  if (!field) return null
  return (
    <ChoicePicker
      field={field}
      value={value}
      initialQuery={initialQuery}
      onChange={(v) => {
        setValue(v)
        onChange(v)
      }}
      onCreate={model.readOnly ? undefined : (name) => model.addChoice(fieldId, name)}
      onDone={onDone}
    />
  )
}

/** Record titles of a link value as chips. */
export function LinkChips({ field, value, onRemove }: { field: Field; value: any; onRemove?: (id: string) => void }) {
  const titles = field.rt?.titles
  const ids = (Array.isArray(value) ? value : []).filter((id) => titles?.has(id))
  return (
    <span className="bt-tags">
      {ids.map((id) => (
        <span key={id} className="bt-tag bt-link-chip">
          <span className="ellipsis">{titles!.get(id)}</span>
          {onRemove && (
            <button
              type="button"
              aria-label="移除关联记录"
              className="bt-tag-x"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation()
                onRemove(id)
              }}
            >
              ×
            </button>
          )}
        </span>
      ))}
    </span>
  )
}

/** Searchable list of the linked table's records; toggles links. */
export function LinkPicker({ field, value, onChange, onDone, initialQuery = '' }: { field: Field; value: any; onChange: (v: string[] | undefined) => void; onDone?: () => void; initialQuery?: string }) {
  const [q, setQ] = useState(initialQuery)
  const [hi, setHi] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const focus = () => inputRef.current && document.activeElement !== inputRef.current && inputRef.current.focus()
    const raf = requestAnimationFrame(focus)
    const t = setTimeout(focus, 60)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(t)
    }
  }, [])
  const multi = field.options.multiple !== false
  const titles = field.rt?.titles
  const selected: string[] = (Array.isArray(value) ? value : []).filter((id: string) => titles?.has(id))
  const query = q.trim().toLowerCase()
  const list = useMemo(() => {
    const out: [string, string][] = []
    if (!titles) return out
    for (const [id, t] of titles) {
      if (query && !t.toLowerCase().includes(query)) continue
      out.push([id, t])
      if (out.length >= 200) break
    }
    return out
  }, [titles, query])
  if (field.rt?.error || !titles) return <div className="bt-picker-empty">{field.rt?.error ?? '关联的表格加载中…'}</div>
  const toggle = (id: string) => {
    if (!multi) {
      onChange(selected[0] === id ? undefined : [id])
      onDone?.()
      return
    }
    const next = selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]
    onChange(next.length ? next : undefined)
  }
  return (
    <div className="bt-picker" onMouseDown={(e) => e.target instanceof HTMLInputElement || e.preventDefault()}>
      {selected.length > 0 && (
        <div className="bt-picker-selected">
          <LinkChips field={field} value={selected} onRemove={toggle} />
        </div>
      )}
      <input
        ref={inputRef}
        className="bt-picker-input"
        value={q}
        placeholder={`搜索「${field.rt?.table?.title.trim() || '未命名表格'}」中的记录`}
        onChange={(e) => {
          setQ(e.target.value)
          setHi(0)
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setHi((h) => Math.min(list.length - 1, h + 1))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setHi((h) => Math.max(0, h - 1))
          } else if (e.key === 'Enter') {
            e.preventDefault()
            e.stopPropagation()
            if (list[hi]) toggle(list[hi][0])
            else onDone?.()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onDone?.()
          }
        }}
      />
      <div className="bt-picker-list">
        {list.map(([id, t], i) => (
          <button key={id} className={'bt-picker-item' + (i === hi ? ' hi' : '')} onMouseEnter={() => setHi(i)} onClick={() => toggle(id)}>
            <span className="ellipsis">{t}</span>
            <span className="spacer" />
            {selected.includes(id) && <IconCheck width={14} height={14} className="bt-check" />}
          </button>
        ))}
        {!list.length && <div className="bt-picker-empty">{titles.size ? '没有匹配的记录' : '关联的表格还没有记录'}</div>}
      </div>
      {multi && onDone && (
        <div className="bt-overlay-foot">
          <button className="btn sm primary" onClick={onDone}>
            完成
          </button>
        </div>
      )}
    </div>
  )
}

/** LinkPicker following the live field (titles change as the linked table loads). */
export function LiveLinkPicker({ model, fieldId, initial, onChange, onDone, initialQuery }: { model: TableModel; fieldId: string; initial: any; onChange: (v: any) => void; onDone: () => void; initialQuery?: string }) {
  const [, force] = useState(0)
  const [value, setValue] = useState(initial)
  useEffect(() => model.subscribe(() => force((n) => n + 1)), [model])
  const field = model.dataField(fieldId)
  useEffect(() => {
    if (field?.options.table) model.ensureLinked(field.options.table).catch(() => {})
  }, [model, field?.options.table])
  if (!field) return null
  return (
    <LinkPicker
      field={field}
      value={value}
      initialQuery={initialQuery}
      onChange={(v) => {
        setValue(v)
        onChange(v)
      }}
      onDone={onDone}
    />
  )
}

function LinkField({ model, field, value, onChange, readOnly }: { model: TableModel; field: Field; value: any; onChange: (v: any) => void; readOnly?: boolean }) {
  const ref = useRef<HTMLButtonElement>(null)
  if (field.rt?.error) return <div className="bt-static bt-field-error">{field.rt.error}</div>
  const has = Array.isArray(value) && value.some((id) => field.rt?.titles?.has(id))
  const open = () => {
    if (readOnly || !ref.current) return
    openPopover(ref.current, (close) => <LiveLinkPicker model={model} fieldId={field.id} initial={value} onChange={onChange} onDone={close} />, { width: 320 })
  }
  return (
    <button ref={ref} className="bt-input bt-choice-field" onClick={open} disabled={readOnly}>
      <LinkChips field={field} value={value} />
      {!has && <span className="muted">{readOnly ? '—' : '选择关联记录…'}</span>}
    </button>
  )
}

/** Compact read-only rendering of a value (kanban cards, embeds in React). */
export function ValueView({ field, rec }: { field: Field; rec: Rec }): ReactNode {
  const v = cellValue(rec, field)
  if (field.type === 'link') return <LinkChips field={field} value={v} />
  field = baseField(field)
  switch (field.type) {
    case 'select':
    case 'multiselect':
      return <Tags field={field} value={v} />
    case 'checkbox':
      return <input type="checkbox" className="bt-checkbox sm" checked={!!v} readOnly disabled />
    case 'attachment':
      return <AttachmentChips value={v} />
    case 'url':
      return v ? (
        <a href={safeHref(v)} target="_blank" rel="noreferrer" className="bt-link" onClick={(e) => e.stopPropagation()}>
          {v}
        </a>
      ) : null
    case 'phone':
    case 'email':
      return v ? (
        <a href={contactHref(field.type, v)} className="bt-link" onClick={(e) => e.stopPropagation()}>
          {v}
        </a>
      ) : null
    case 'rating':
      return v ? <Rating field={field} value={v} small /> : null
    case 'progress':
      return <ProgressBar field={field} value={v} />
    default:
      return displayText(field, v) || null
  }
}

function AttachmentChips({ value }: { value: AttachmentValue[] | undefined }) {
  const list = useMemo(() => value ?? [], [value])
  const images = list.filter(isImage)
  return (
    <span className="bt-chips">
      {images.slice(0, 3).map((a, idx) => (
        <img
          key={a.id}
          className="bt-chip-img"
          src={a.url}
          alt=""
          loading="lazy"
          onClick={(e) => {
            e.stopPropagation()
            openImageLightbox(images, idx)
          }}
        />
      ))}
      {list
        .filter((a) => !isImage(a))
        .slice(0, 2)
        .map((a) => (
          <span key={a.id} className="bt-chip ellipsis">
            {a.name}
          </span>
        ))}
    </span>
  )
}

export function LoadMore({ rest, onLoad }: { rest: number; onLoad: () => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  const load = useRef(onLoad)
  load.current = onLoad
  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && load.current(), { rootMargin: '300px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [])
  return (
    <button ref={ref} className="bt-col-more" onClick={() => load.current()}>
      还有 {rest} 条记录，继续加载
    </button>
  )
}

export function CardLine({ field, rec }: { field: Field; rec: Rec }) {
  if (isEmptyValue(cellValue(rec, field))) return null
  const content = ValueView({ field, rec })
  return (
    <div className="bt-card-line">
      <span className="bt-card-label" title={field.name}>
        <FieldTypeIcon type={field.type} size={12} />
        <span className="ellipsis">{field.name}</span>
      </span>
      <span className="bt-card-value">{content}</span>
    </div>
  )
}
