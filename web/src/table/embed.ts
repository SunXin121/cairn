// A view of a table embedded in a document: ```table {"table":"<id>","view":"<id>"}```.
// Rendered as static HTML inside the editor preview (and on share pages), so it stays
// light: no canvas grid, a capped number of rows, and a link to the full table.

import { api, type TableSummary } from '../api'
import { renderChartDashboardHTML } from './charts/chartEngine'
import {
  cellValue,
  choiceOf,
  displayText,
  KANBAN_EMPTY,
  kanbanField,
  kanbanLayout,
  primaryField,
  viewRecords,
  visibleFields,
  type KanbanColumn,
} from './engine'
import { isWritableFormField, resolveFormFields } from './formEngine'
import type { AttachmentValue, Field, Rec, TableData, ValueKind } from './types'
import { baseField, isDerived, ratingMax } from './types'
import { derive, ROLLUP_AGGS } from './compute'
import './table.css'

export interface EmbedRef {
  table?: string
  view?: string
}

type Fetcher = (id: string, viewId?: string) => Promise<TableData>
type LinkFn = (t: TableData, viewId: string) => string | null

const MAX_ROWS = 50
const KANBAN_EMBED_LIMIT = 600
const CHART_EMBED_LIMIT = 5000

interface PreQueriedMeta {
  total: number
  viewId: string
}

const preQueriedTables = new WeakMap<TableData, PreQueriedMeta>()

function inferKindFromSample(v: unknown): ValueKind | undefined {
  if (v === undefined || v === null || v === '') return undefined
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const k = inferKindFromSample(v[i])
      if (k) return k
    }
    return undefined
  }
  if (typeof v === 'number') return 'number'
  if (typeof v === 'boolean') return 'checkbox'
  if (typeof v === 'string') {
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(v)) return 'datetime'
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return 'date'
    return 'text'
  }
  return 'text'
}

function syntheticBaseForKind(f: Field, kind: ValueKind | undefined): Field {
  switch (kind) {
    case 'number':
      return {
        ...f,
        type: 'number',
        options: { precision: f.options.precision, thousands: f.options.thousands },
      }
    case 'date':
    case 'datetime':
      return { ...f, type: 'date', options: { time: kind === 'datetime' } }
    case 'checkbox':
      return { ...f, type: 'checkbox', options: {} }
    default:
      return { ...f, type: 'text', options: {} }
  }
}

/**
 * Windowed embed loader: fetches schema-only (`?records=0`) + server-filtered/sorted window via `api.queryTable`
 * instead of downloading & deriving 100k rows just to `.slice(0, 50)`.
 */
async function defaultWindowedFetch(id: string, viewId?: string): Promise<TableData> {
  const schema = await api.table(id, { records: 0 })
  const view = schema.views.find((v) => v.id === viewId) ?? schema.views[0]
  if (!view) return schema

  const limit =
    view.type === 'form'
      ? 1
      : view.type === 'kanban'
        ? KANBAN_EMBED_LIMIT
        : view.type === 'chart'
          ? CHART_EMBED_LIMIT
          : MAX_ROWS

  const res = await api.queryTable(id, { view_id: view.id, limit })
  const computedMap = res.computed ?? {}
  const records: Rec[] = res.records.map((r) => {
    const comp = computedMap[r.id]
    return comp ? { ...r, data: { ...r.data, ...comp } } : r
  })

  const fields: Field[] = schema.fields.map((f) => {
    if (f.type === 'link') {
      const targetId = f.options.table
      const lt = targetId === schema.id ? { ...schema, records } : targetId ? schema.linked?.[targetId] : undefined
      if (!lt) return f
      const titles = new Map<string, string>()
      const pf = lt.fields[0]
      for (const lr of lt.records) titles.set(lr.id, (pf ? displayText(pf, cellValue(lr, pf)) : '') || '未命名记录')
      return { ...f, rt: { table: lt, titles } }
    }
    if (!isDerived(f.type)) return f
    let kind: ValueKind | undefined
    if (f.type === 'rollup') {
      const agg = f.options.agg ?? 'sum'
      kind = (ROLLUP_AGGS.find((a) => a.agg === agg) ?? ROLLUP_AGGS[0]).kind
    }
    for (let i = 0; i < records.length; i++) {
      const sample = inferKindFromSample(records[i].data[f.id])
      if (sample) {
        if (!kind || (kind === 'date' && sample === 'datetime')) kind = sample
        if (kind !== 'date') break
      }
    }
    return { ...f, rt: { kind, base: syntheticBaseForKind(f, kind) } }
  })

  const out: TableData = { ...schema, fields, records }
  preQueriedTables.set(out, { total: res.total, viewId: view.id })
  return out
}

const defaultLinkFor: LinkFn = (t, v) => (t.repo_id ? `/r/${t.repo_id}/t/${t.id}?view=${v}` : null)

let fetcher: Fetcher = defaultWindowedFetch
let linkFor: LinkFn = defaultLinkFor

/** Share pages read tables through the share token and link inside the share. */
export function setEmbedSource(f: Fetcher, link: LinkFn) {
  fetcher = f
  linkFor = link
  cache.clear()
}
export function resetEmbedSource() {
  setEmbedSource(defaultWindowedFetch, defaultLinkFor)
}

const cache = new Map<string, { at: number; p: Promise<TableData> }>()
function load(id: string, viewId?: string) {
  const key = `${id}:${viewId ?? ''}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < 8000) return hit.p
  const p = fetcher(id, viewId)
  cache.set(key, { at: Date.now(), p })
  p.catch(() => {
    if (cache.get(key)?.p === p) cache.delete(key)
  })
  return p
}

export function parseEmbed(content: string): EmbedRef {
  try {
    const v = JSON.parse(content)
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const TABLE_ICON =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2.5"/><path d="M3 9h18M3 15h18M9 3v18"/></svg>'

const OPEN_ICON =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>'

function safeURL(u: string) {
  const s = u.trim()
  if (/^(https?:|mailto:|\/)/i.test(s)) return s
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return '#'
  return 'https://' + s
}

function cellHTML(f: Field, r: Rec): string {
  const v = cellValue(r, f)
  if (f.type === 'link')
    return (Array.isArray(v) ? v : [])
      .map((id) => f.rt?.titles?.get(id))
      .filter((x) => x !== undefined)
      .map((x) => `<span class="bt-tag bt-link-chip"><span>${esc(x!)}</span></span>`)
      .join('')
  f = baseField(f)
  switch (f.type) {
    case 'select':
    case 'multiselect': {
      const ids: string[] = f.type === 'select' ? (v ? [v] : []) : Array.isArray(v) ? v : []
      return ids
        .map((id) => choiceOf(f, id))
        .filter(Boolean)
        .map((c) => `<span class="bt-tag c${c!.color % 10}"><span>${esc(c!.name)}</span></span>`)
        .join('')
    }
    case 'checkbox':
      return v ? '<span class="bt-embed-check">✓</span>' : ''
    case 'attachment':
      return ((v as AttachmentValue[] | undefined) ?? []).map((a) => `<a href="${esc(a.url)}" target="_blank" rel="noreferrer" class="bt-chip">${esc(a.name)}</a>`).join(' ')
    case 'url':
      return v ? `<a href="${esc(safeURL(v))}" target="_blank" rel="noreferrer">${esc(v)}</a>` : ''
    case 'phone':
    case 'email':
      return v ? `<a href="${esc(f.type === 'phone' ? 'tel:' + String(v).replace(/[^\d+]/g, '') : 'mailto:' + String(v).trim())}">${esc(v)}</a>` : ''
    case 'rating':
      return typeof v === 'number' ? `<span class="bt-rating sm">${Array.from({ length: ratingMax(f) }, (_, i) => `<span class="bt-star${i < v ? ' on' : ''}">★</span>`).join('')}</span>` : ''
    case 'progress':
      return typeof v === 'number'
        ? `<span class="bt-progress"><span class="bt-progress-track"><span class="bt-progress-fill${v >= 1 ? ' done' : ''}" style="width:${Math.max(0, Math.min(1, v)) * 100}%"></span></span><span class="bt-progress-text">${esc(displayText(f, v))}</span></span>`
        : ''
    case 'longtext':
      return esc(displayText(f, v)).replace(/\n/g, '<br>')
    default:
      return esc(displayText(f, v))
  }
}

export function embedHTML(t: TableData, viewId?: string): string {
  const pre = preQueriedTables.get(t)
  if (!pre) t = derive(t)
  const view = t.views.find((v) => v.id === viewId) ?? t.views[0]
  if (!view) return hint('表格没有视图')
  const fields = visibleFields(t, view)
  const isPreForView = pre !== undefined && pre.viewId === view.id
  const records = isPreForView ? t.records : viewRecords(t, view)
  const totalCount = isPreForView ? pre.total : records.length
  const link = linkFor(t, view.id)
  const head = `<div class="bt-embed-head">${TABLE_ICON}<span class="bt-embed-title">${esc(t.title.trim() || '未命名表格')}</span><span class="bt-embed-view">${esc(view.name)}</span><span class="spacer"></span>${
    link ? `<a class="bt-embed-open" href="${esc(link)}" aria-label="打开完整表格" title="打开完整表格" data-qj-nav>${OPEN_ICON}</a>` : ''
  }</div>`
  let body: string
  if (view.type === 'chart') {
    body = renderChartDashboardHTML(t, view, isPreForView ? records : undefined)
  } else if (view.type === 'form') {
    const resolved = resolveFormFields(t.fields, view.config.form).filter((x) => x.visible)
    const formTitle = view.config.form?.title?.trim() || t.title.trim() || '公开收集表单'
    const formDesc = view.config.form?.description?.trim() || ''
    body = `<div class="bt-embed-form"><div class="bt-embed-form-head"><strong>${esc(formTitle)}</strong>${
      formDesc ? `<div class="muted">${esc(formDesc)}</div>` : ''
    }</div><div class="bt-embed-form-fields">${resolved
      .map(
        (it) =>
          `<span class="bt-chip">${esc(it.label || it.field.name)}${it.required ? ' *' : ''}</span>`,
      )
      .join(' ')}${!resolved.length && t.fields.filter(isWritableFormField).length === 0 ? '<span class="muted">暂无可填写字段</span>' : ''}</div></div>`
  } else if (view.type === 'kanban') {
    const groupField = kanbanField(t, view)
    const primary = primaryField(t)
    if (!groupField) body = hint('看板还没有选择分组字段')
    else {
      const { columns, byColumn } = kanbanLayout(groupField, records)
      const head = (c: KanbanColumn) =>
        c.choice ? `<span class="bt-tag c${c.choice.color % 10}"><span>${esc(c.choice.name)}</span></span>` : c.key === KANBAN_EMPTY ? '<span class="muted">未分组</span>' : `<strong>${esc(c.label)}</strong>`
      const others = fields.filter((f) => f.id !== primary.id && f.id !== groupField.id)
      body = `<div class="bt-embed-kanban">${columns
        .filter((c) => c.key !== KANBAN_EMPTY || byColumn.get(c.key)!.length)
        .slice(0, 30)
        .map((c) => {
          const list = byColumn.get(c.key)!
          return `<div class="bt-embed-col"><div class="bt-embed-col-head">${head(c)}<span class="muted">${list.length}</span></div>${list
            .slice(0, 20)
            .map(
              (r) =>
                `<div class="bt-embed-card"><div class="bt-embed-card-title">${esc(displayText(primary, cellValue(r, primary)) || '未命名记录')}</div>${others
                  .map((f) => {
                    const h = cellHTML(f, r)
                    return h ? `<div class="bt-embed-card-line"><span class="muted">${esc(f.name)}</span> ${h}</div>` : ''
                  })
                  .join('')}</div>`,
            )
            .join('')}${list.length > 20 ? `<div class="muted bt-embed-more">还有 ${list.length - 20} 条</div>` : ''}</div>`
        })
        .join('')}</div>`
    }
  } else {
    const rows = records.slice(0, MAX_ROWS)
    body = `<div class="bt-embed-scroll"><table><thead><tr>${fields.map((f) => `<th>${esc(f.name)}</th>`).join('')}</tr></thead><tbody>${rows
      .map((r) => `<tr>${fields.map((f) => `<td class="t-${f.type}">${cellHTML(f, r)}</td>`).join('')}</tr>`)
      .join('')}</tbody></table></div>`
  }
  const foot = `<div class="bt-embed-foot">共 ${totalCount} 条记录${view.type === 'grid' && totalCount > MAX_ROWS ? `，显示前 ${MAX_ROWS} 条` : ''}</div>`
  return `<div class="bt-embed" contenteditable="false">${head}${body}${foot}</div>`
}

const hint = (text: string) => `<div class="ink-preview-hint">${esc(text)}</div>`

/** renderPreview hook for ```table blocks. */
export function renderTableEmbed(content: string, apply: (v: string) => void): string | undefined {
  const ref = parseEmbed(content)
  if (!ref.table) return hint('未选择表格')
  load(ref.table, ref.view)
    .then((t) => apply(embedHTML(t, ref.view)))
    .catch((e) => apply(hint(e?.status === 404 ? '表格不存在或已被删除' : '表格加载失败：' + (e?.message ?? e))))
  return undefined
}

export function invalidateEmbed(id: string) {
  for (const key of cache.keys()) {
    if (key.startsWith(`${id}:`)) cache.delete(key)
  }
}

export type { TableSummary }
