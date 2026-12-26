// Pure form configuration, conditional visibility (`show_if`), and submission validation
// shared by the in-table visual builder (`FormView.tsx`) and standalone `/f/:token` (`FormPage.tsx`).

import type { PublicFormField } from '../api'
import { fmtDateTime, makeMatcher } from './engine'
import type {
  Field,
  FieldType,
  FilterCond,
  FormFieldConfig,
  FormShowIf,
  FormViewConfig,
  Rec,
  TableData,
  View,
} from './types'

export const WRITABLE_FORM_FIELD_TYPES: ReadonlySet<FieldType> = new Set<FieldType>([
  'text',
  'longtext',
  'number',
  'select',
  'multiselect',
  'date',
  'checkbox',
  'url',
  'attachment',
  'rating',
  'progress',
  'phone',
  'email',
])

export function isWritableFormFieldType(t: FieldType): boolean {
  return WRITABLE_FORM_FIELD_TYPES.has(t)
}

export function isWritableFormField(f: Field): boolean {
  return WRITABLE_FORM_FIELD_TYPES.has(f.type)
}

export const FORM_COVER_PRESETS: { value: string; label: string }[] = [
  { value: '#2383e2', label: '海盐蓝' },
  { value: '#0f7b6c', label: '松石绿' },
  { value: '#6940a5', label: '鸢尾紫' },
  { value: '#cb912f', label: '琥珀金' },
  { value: '#9f6b53', label: '陶土棕' },
  { value: '#e03e3e', label: '朱砂红' },
  { value: '#37352f', label: '炭墨黑' },
  { value: 'linear-gradient(135deg, #2383e2 0%, #6940a5 100%)', label: '极光渐变' },
  { value: 'linear-gradient(135deg, #0f7b6c 0%, #2383e2 100%)', label: '青岚渐变' },
]

export interface ResolvedFormField {
  field: Field
  visible: boolean
  required: boolean
  label: string
  placeholder: string
  help: string
  default_value?: any
  show_if?: FormShowIf
}

export function normalizeShowIf(raw: FormShowIf | FilterCond | null | undefined): FormShowIf | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  if ('conds' in raw && Array.isArray(raw.conds)) {
    return {
      conj: raw.conj === 'or' ? 'or' : 'and',
      conds: raw.conds,
    }
  }
  if ('op' in raw && typeof raw.op === 'string') {
    return {
      conj: 'and',
      conds: [raw],
    }
  }
  return undefined
}

/** Merges writable table fields with `ViewConfig.form.fields` preserving configured order & defaults. */
export function resolveFormFields(tableFields: Field[], formCfg?: FormViewConfig): ResolvedFormField[] {
  const writable = tableFields.filter(isWritableFormField)
  const byId = new Map(writable.map((f) => [f.id, f]))
  const configured = formCfg?.fields ?? []
  const hasExplicitList = configured.length > 0

  const seen = new Set<string>()
  const out: ResolvedFormField[] = []

  for (const item of configured) {
    const f = byId.get(item.field_id)
    if (!f || seen.has(f.id)) continue
    seen.add(f.id)
    out.push({
      field: f,
      visible: item.visible ?? true,
      required: Boolean(item.required),
      label: item.label ?? '',
      placeholder: item.placeholder ?? '',
      help: item.help ?? '',
      default_value: item.default_value,
      show_if: normalizeShowIf(item.show_if),
    })
  }

  for (const f of writable) {
    if (seen.has(f.id)) continue
    out.push({
      field: f,
      // When `form.fields` was never configured yet, default all writable fields to visible
      visible: !hasExplicitList ? true : true,
      required: false,
      label: '',
      placeholder: '',
      help: '',
    })
  }

  return out
}

/** Serializes resolved form fields back into `FormFieldConfig[]` for `ViewConfig.form.fields`. */
export function serializeFormFields(items: ResolvedFormField[]): FormFieldConfig[] {
  return items.map((it) => {
    const cleanShowIf = it.show_if && it.show_if.conds.length > 0 ? it.show_if : undefined
    return {
      field_id: it.field.id,
      visible: it.visible,
      ...(it.required ? { required: true } : {}),
      ...(it.label.trim() ? { label: it.label.trim() } : {}),
      ...(it.placeholder.trim() ? { placeholder: it.placeholder.trim() } : {}),
      ...(it.help.trim() ? { help: it.help.trim() } : {}),
      ...(it.default_value !== undefined && it.default_value !== '' ? { default_value: it.default_value } : {}),
      ...(cleanShowIf ? { show_if: cleanShowIf } : {}),
    }
  })
}

/**
 * Pre-compiles `show_if` visibility matchers once per schema change (`O(F)`) so typing in
 * public forms evaluates each field in `O(1)` without rebuilding `TableData` on every keystroke.
 */
export function compileFormShowIfMap(
  fields: (Pick<Field, 'id' | 'name' | 'type' | 'options'> & { show_if?: FormShowIf | FilterCond | null })[],
): Map<string, (answers: Record<string, any>) => boolean> {
  const out = new Map<string, (answers: Record<string, any>) => boolean>()
  const hasAny = fields.some((f) => {
    const norm = normalizeShowIf(f.show_if)
    return Boolean(norm && norm.conds.length > 0)
  })
  if (!hasAny) return out

  const fullFields: Field[] = fields.map((f, idx) => ({
    id: f.id,
    name: f.name,
    type: f.type,
    options: f.options ?? {},
    sort: idx,
  }))
  const tempRec: Rec = {
    id: 'form_draft',
    seq: 1,
    data: {},
    sort: 1,
    created_at: 0,
    updated_at: 0,
  }
  const baseTable: TableData = {
    id: 'tbl_form_eval',
    title: 'form',
    updated_at: 0,
    fields: fullFields,
    views: [],
    records: [tempRec],
  }

  for (const f of fields) {
    const norm = normalizeShowIf(f.show_if)
    if (!norm || norm.conds.length === 0) continue
    const tempView: View = {
      id: `v_form_${f.id}`,
      name: 'form',
      type: 'form',
      config: { filter: norm },
      sort: 0,
    }
    const match = makeMatcher(baseTable, tempView)
    out.set(f.id, (answers: Record<string, any>) => {
      tempRec.data = answers
      return match(tempRec)
    })
  }
  return out
}

/** Evaluates a field's `show_if` rule live against the respondent's current form answers. */
export function evalFormShowIf(
  showIf: FormShowIf | FilterCond | null | undefined,
  fields: Pick<Field, 'id' | 'name' | 'type' | 'options'>[],
  answers: Record<string, any>,
): boolean {
  const norm = normalizeShowIf(showIf)
  if (!norm || norm.conds.length === 0) return true

  const fullFields: Field[] = fields.map((f, idx) => ({
    id: f.id,
    name: f.name,
    type: f.type,
    options: f.options ?? {},
    sort: idx,
  }))
  const tempRec: Rec = {
    id: 'form_draft',
    seq: 1,
    data: answers,
    sort: 1,
    created_at: Date.now(),
    updated_at: Date.now(),
  }
  const tempView: View = {
    id: 'v_form_eval',
    name: 'form',
    type: 'form',
    config: { filter: norm },
    sort: 0,
  }
  const tempTable: TableData = {
    id: 'tbl_form_eval',
    title: 'form',
    updated_at: 0,
    fields: fullFields,
    views: [tempView],
    records: [tempRec],
  }
  const match = makeMatcher(tempTable, tempView)
  return match(tempRec)
}

export function isFormAnswerEmpty(type: FieldType, val: any): boolean {
  if (val === undefined || val === null) return true
  switch (type) {
    case 'checkbox':
      return val !== true
    case 'number':
    case 'progress':
      return typeof val !== 'number' || Number.isNaN(val)
    case 'rating':
      return typeof val !== 'number' || Number.isNaN(val) || val < 1
    case 'multiselect':
    case 'attachment':
      return !Array.isArray(val) || val.length === 0
    default:
      return String(val).trim() === ''
  }
}

export function initialFormAnswers(fields: PublicFormField[]): Record<string, any> {
  const init: Record<string, any> = {}
  for (const f of fields) {
    if (f.default_value !== undefined && f.default_value !== null && f.default_value !== '') {
      init[f.id] = f.default_value
    } else if (f.type === 'checkbox') {
      init[f.id] = false
    } else if (f.type === 'multiselect' || f.type === 'attachment') {
      init[f.id] = []
    }
  }
  return init
}

/**
 * Validates active visible fields (dropping hidden `show_if === false` fields and skipping
 * their `required` check, matching server-side `POST /api/f/{token}/submit` semantics).
 */
export function validateFormSubmission(
  fields: PublicFormField[],
  answers: Record<string, any>,
): { ok: true; data: Record<string, any> } | { ok: false; errors: Record<string, string>; firstError: string } {
  const data: Record<string, any> = {}
  const errors: Record<string, string> = {}
  const matchers = compileFormShowIfMap(fields)

  for (const f of fields) {
    const shown = matchers.get(f.id)?.(answers) ?? true
    if (!shown) continue

    const displayLabel = f.label?.trim() || f.name
    const rawVal = answers[f.id]
    const empty = isFormAnswerEmpty(f.type, rawVal)

    if (empty) {
      if (f.required) {
        errors[f.id] = `请填写必填项：${displayLabel}`
      } else if (f.type === 'checkbox') {
        data[f.id] = false
      }
      continue
    }

    if (f.type === 'email' && typeof rawVal === 'string') {
      const trimmed = rawVal.trim()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        errors[f.id] = `请输入有效的邮箱地址：${displayLabel}`
        continue
      }
      data[f.id] = trimmed
      continue
    }

    data[f.id] = typeof rawVal === 'string' ? rawVal.trim() : rawVal
  }

  const errKeys = Object.keys(errors)
  if (errKeys.length > 0) {
    return { ok: false, errors, firstError: errors[errKeys[0]] }
  }
  return { ok: true, data }
}

/** Converts `<input type="date" | "datetime-local">` value to Cairn's `YYYY-MM-DD[ HH:mm]` format. */
export function fromHtmlDateInput(raw: string, withTime?: boolean): string {
  const s = raw.trim()
  if (!s) return ''
  return withTime ? s.replace('T', ' ').slice(0, 16) : s.slice(0, 10)
}

/** Converts Cairn's `YYYY-MM-DD[ HH:mm]` value to `<input type="date" | "datetime-local">` value. */
export function toHtmlDateInput(stored: unknown, withTime?: boolean): string {
  if (typeof stored !== 'string' || !stored.trim()) return ''
  const s = stored.trim()
  if (!withTime) return s.slice(0, 10)
  if (s.includes('T')) return s.slice(0, 16)
  if (s.includes(' ')) return s.replace(' ', 'T').slice(0, 16)
  return `${s.slice(0, 10)}T00:00`
}

/** Formats a Unix millisecond timestamp into local `YYYY-MM-DDTHH:mm` for `<input type="datetime-local">`. */
export function epochMsToHtmlDateTimeLocal(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  return toHtmlDateInput(fmtDateTime(ms, true), true)
}

/** Parses a local `YYYY-MM-DDTHH:mm` string from `<input type="datetime-local">` back into Unix ms without UTC drift. */
export function htmlDateTimeLocalToEpochMs(raw: string): number | null {
  const s = raw.trim()
  if (!s) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(s)
  if (m) {
    const dt = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      m[4] ? Number(m[4]) : 0,
      m[5] ? Number(m[5]) : 0,
      0,
      0,
    )
    const t = dt.getTime()
    return Number.isNaN(t) ? null : t
  }
  const fallback = new Date(s).getTime()
  return Number.isNaN(fallback) ? null : fallback
}
