import { toast } from '../components/dialog'
import { cellValue, choiceCollector, displayText, escapeCSVCell, parseCSV, parseText, viewRecords, visibleFields } from './engine'
import { choiceOps, type TableModel } from './model'
import { isComputed, type FieldType, type TableData, type View } from './types'

export function download(name: string, data: string | Blob, type = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(typeof data === 'string' ? new Blob([data], { type }) : data)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const safeName = (s: string) => s.replace(/[\\/:*?"<>|]+/g, '_').trim() || '表格'

const CSV_CHUNK_ROWS = 4000

/** Streams visible view records into a CSV Blob in 4,000-row chunks without building a 2D string[][] matrix. */
export function buildCSVBlob(t: TableData, v: View): Blob {
  const fields = visibleFields(t, v)
  const records = viewRecords(t, v)
  const fLen = fields.length
  const parts: BlobPart[] = []

  let chunk = '\uFEFF'
  for (let j = 0; j < fLen; j++) {
    if (j > 0) chunk += ','
    chunk += escapeCSVCell(fields[j].name)
  }

  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    chunk += '\r\n'
    for (let j = 0; j < fLen; j++) {
      if (j > 0) chunk += ','
      const f = fields[j]
      chunk += escapeCSVCell(displayText(f, cellValue(r, f)))
    }
    if ((i + 1) % CSV_CHUNK_ROWS === 0) {
      parts.push(chunk)
      chunk = ''
    }
  }
  chunk += '\r\n'
  if (chunk) parts.push(chunk)
  return new Blob(parts, { type: 'text/csv;charset=utf-8' })
}

/** Exports what the view shows: visible fields, filtered and sorted records. */
export function exportCSV(t: TableData, v: View) {
  download(`${safeName(t.title)}-${safeName(v.name)}.csv`, buildCSVBlob(t, v))
}

const NUM_RE = /^-?[\d,]*\.?\d+%?$/
const DATE_RE = /^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?([ T]\d{1,2}:\d{2}(:\d{2})?)?$/
const TIME_RE = /\d{1,2}:\d{2}/
const BOOL_RE = /^(true|false|是|否|✓)$/i
const URL_RE = /^https?:\/\/\S+$/

/** Single-pass column type & datetime heuristic over imported body rows (zero intermediate arrays). */
function analyzeImportedColumn(body: string[][], colIdx: number): { type: FieldType; datesWithTime: boolean } {
  let filledCount = 0
  let allNum = true
  let allDate = true
  let allBool = true
  let allUrl = true
  let hasNewline = false
  let datesWithTime = false

  for (let r = 0; r < body.length; r++) {
    const raw = body[r][colIdx] ?? ''
    if (!datesWithTime && TIME_RE.test(raw)) datesWithTime = true
    const v = raw.trim()
    if (!v) continue
    filledCount++
    if (allNum && !NUM_RE.test(v)) allNum = false
    if (allDate && !DATE_RE.test(v)) allDate = false
    if (allBool && !BOOL_RE.test(v)) allBool = false
    if (allUrl && !URL_RE.test(v)) allUrl = false
    if (!hasNewline && v.includes('\n')) hasNewline = true
  }

  if (!filledCount) return { type: 'text', datesWithTime: false }
  if (allNum) return { type: 'number', datesWithTime: false }
  if (allDate) return { type: 'date', datesWithTime }
  if (allBool) return { type: 'checkbox', datesWithTime: false }
  if (allUrl) return { type: 'url', datesWithTime: false }
  if (hasNewline) return { type: 'longtext', datesWithTime: false }
  return { type: 'text', datesWithTime: false }
}

/**
 * Appends the CSV rows as new records. Columns are matched to fields by name; unknown
 * columns become new fields (type guessed from their values). One undo step.
 */
export async function importCSV(model: TableModel, file: File, viewId?: string) {
  const rows = parseCSV(await file.text())
  if (rows.length < 2) return toast('CSV 文件没有数据行')
  importRows(model, rows, viewId)
}

/** Appends rows (header first) as records; see importCSV. */
export function importRows(model: TableModel, rows: string[][], viewId?: string) {
  const [header, ...body] = rows
  const t = model.state
  const byName = new Map(t.fields.map((f) => [f.name.trim().toLowerCase(), f]))
  let created = 0
  model.transact(() => {
    const cols = header.map((h, i) => {
      const name = h.trim() || `列 ${i + 1}`
      const existing = byName.get(name.toLowerCase())
      if (existing) return existing.id
      const { type, datesWithTime } = analyzeImportedColumn(body, i)
      created++
      const id = model.addField(name, type, type === 'date' && datesWithTime ? { time: true } : {}, { viewId, after: undefined })
      byName.set(name.toLowerCase(), model.field(id)!)
      return id
    })
    // fields with runtime info: link columns match record titles
    const fields = cols.map((id) => model.dataField(id)!)
    const col = choiceCollector(model.state.fields)
    const datas = new Array<Record<string, any>>(body.length)
    for (let rIdx = 0; rIdx < body.length; rIdx++) {
      const r = body[rIdx]
      const data: Record<string, any> = {}
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i]
        if (isComputed(f.type) || f.type === 'attachment') continue
        const v = parseText(f, r[i] ?? '', col.resolve)
        if (v !== undefined) data[f.id] = v
      }
      datas[rIdx] = data
    }
    const [fwd, inv] = choiceOps(model, col.added)
    model.addRecords(datas, undefined, fwd, inv)
  })
  toast(`已导入 ${body.length} 条记录${created ? `，新建 ${created} 个字段` : ''}`)
}
