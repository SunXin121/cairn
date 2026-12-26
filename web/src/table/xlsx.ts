// Excel (.xlsx) export and import — ZERO external dependencies (no jszip, no DOMParser).
// Uses built-in Web Streams CompressionStream/DecompressionStream ('deflate-raw') for ZIP
// packaging, sharedStrings.xml deduplication + chunked Uint8Array assembly on export, and
// a linear XML tag scanner on import (<5 MB RAM instead of a 3 GB DOM tree).

import { toast } from '../components/dialog'
import { cellValue, displayText, viewRecords, visibleFields } from './engine'
import { download, importRows, safeName } from './csv'
import type { TableModel } from './model'
import { baseField, type Field, type Rec, type TableData, type View } from './types'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

// ---------- Minimal PKZIP Writer & Reader (STORE + DEFLATE-RAW) ----------

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    tbl[i] = c >>> 0
  }
  return tbl
})()

function crc32Chunks(chunks: Uint8Array[]): number {
  let crc = 0xffffffff
  for (let c = 0; c < chunks.length; c++) {
    const buf = chunks[c]
    for (let i = 0; i < buf.length; i++) {
      crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

async function deflateRawChunks(chunks: Uint8Array[]): Promise<Uint8Array[] | null> {
  if (typeof CompressionStream === 'undefined') return null
  const cs = new CompressionStream('deflate-raw')
  const out: Uint8Array[] = []
  const writeTask = (async () => {
    const writer = cs.writable.getWriter()
    for (let i = 0; i < chunks.length; i++) {
      if (chunks[i].byteLength) await writer.write(chunks[i] as unknown as BufferSource)
    }
    await writer.close()
  })()
  const readTask = (async () => {
    const reader = cs.readable.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value?.byteLength) out.push(value)
    }
  })()
  await Promise.all([writeTask, readTask])
  return out
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not supported in this environment')
  }
  const ds = new DecompressionStream('deflate-raw')
  const chunks: Uint8Array[] = []
  let total = 0
  const writeTask = (async () => {
    const writer = ds.writable.getWriter()
    if (data.byteLength) await writer.write(data as unknown as BufferSource)
    await writer.close()
  })()
  const readTask = (async () => {
    const reader = ds.readable.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value?.byteLength) {
        chunks.push(value)
        total += value.byteLength
      }
    }
  })()
  await Promise.all([writeTask, readTask])
  if (chunks.length === 1) return chunks[0]
  const res = new Uint8Array(total)
  let off = 0
  for (let i = 0; i < chunks.length; i++) {
    res.set(chunks[i], off)
    off += chunks[i].byteLength
  }
  return res
}

interface ZipWriteEntry {
  name: string
  chunks: Uint8Array[]
}

async function writeZipBlob(entries: ZipWriteEntry[], mimeType: string): Promise<Blob> {
  const parts: BlobPart[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0
  let centralSize = 0

  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx]
    const nameBytes = ENC.encode(entry.name)
    let rawSize = 0
    for (let i = 0; i < entry.chunks.length; i++) rawSize += entry.chunks[i].byteLength
    const crc = crc32Chunks(entry.chunks)

    let method = 0
    let bodyChunks = entry.chunks
    let compSize = rawSize
    if (rawSize > 64) {
      const deflated = await deflateRawChunks(entry.chunks)
      if (deflated) {
        let dSize = 0
        for (let i = 0; i < deflated.length; i++) dSize += deflated[i].byteLength
        if (dSize < rawSize) {
          method = 8
          bodyChunks = deflated
          compSize = dSize
        }
      }
    }

    const localHeader = new Uint8Array(30 + nameBytes.byteLength)
    const ldv = new DataView(localHeader.buffer)
    ldv.setUint32(0, 0x04034b50, true)
    ldv.setUint16(4, 20, true) // version needed 2.0
    ldv.setUint16(6, 0x0800, true) // UTF-8 filename flag
    ldv.setUint16(8, method, true)
    ldv.setUint16(10, 0, true) // mod time
    ldv.setUint16(12, 0x0021, true) // mod date (1980-01-01)
    ldv.setUint32(14, crc, true)
    ldv.setUint32(18, compSize, true)
    ldv.setUint32(22, rawSize, true)
    ldv.setUint16(26, nameBytes.byteLength, true)
    ldv.setUint16(28, 0, true)
    localHeader.set(nameBytes, 30)

    const localOffset = offset
    parts.push(localHeader)
    offset += localHeader.byteLength
    for (let i = 0; i < bodyChunks.length; i++) {
      parts.push(bodyChunks[i] as unknown as BlobPart)
      offset += bodyChunks[i].byteLength
    }

    const cdHeader = new Uint8Array(46 + nameBytes.byteLength)
    const cdv = new DataView(cdHeader.buffer)
    cdv.setUint32(0, 0x02014b50, true)
    cdv.setUint16(4, 20, true) // version made by
    cdv.setUint16(6, 20, true) // version needed
    cdv.setUint16(8, 0x0800, true) // UTF-8 filename flag
    cdv.setUint16(10, method, true)
    cdv.setUint16(12, 0, true)
    cdv.setUint16(14, 0x0021, true)
    cdv.setUint32(16, crc, true)
    cdv.setUint32(20, compSize, true)
    cdv.setUint32(24, rawSize, true)
    cdv.setUint16(28, nameBytes.byteLength, true)
    cdv.setUint16(30, 0, true)
    cdv.setUint16(32, 0, true)
    cdv.setUint16(34, 0, true)
    cdv.setUint16(36, 0, true)
    cdv.setUint32(38, 0, true)
    cdv.setUint32(42, localOffset, true)
    cdHeader.set(nameBytes, 46)
    centralParts.push(cdHeader)
    centralSize += cdHeader.byteLength
  }

  for (let i = 0; i < centralParts.length; i++) parts.push(centralParts[i] as unknown as BlobPart)

  const eocd = new Uint8Array(22)
  const edv = new DataView(eocd.buffer)
  edv.setUint32(0, 0x06054b50, true)
  edv.setUint16(4, 0, true)
  edv.setUint16(6, 0, true)
  edv.setUint16(8, entries.length, true)
  edv.setUint16(10, entries.length, true)
  edv.setUint32(12, centralSize, true)
  edv.setUint32(16, offset, true)
  edv.setUint16(20, 0, true)
  parts.push(eocd)

  return new Blob(parts, { type: mimeType })
}

interface ZipEntryMeta {
  method: number
  compSize: number
  localOffset: number
}

function normalizeZipPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '')
}

function openZipDirectory(data: ArrayBuffer): { getText: (path: string) => Promise<string> } {
  const bytes = new Uint8Array(data)
  if (bytes.byteLength < 22) throw new Error('Invalid zip: central directory not found')
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  const minEocd = Math.max(0, bytes.byteLength - 65557)
  let eocdPos = -1
  for (let p = bytes.byteLength - 22; p >= minEocd; p--) {
    if (dv.getUint32(p, true) === 0x06054b50) {
      const commentLen = dv.getUint16(p + 20, true)
      if (p + 22 + commentLen <= bytes.byteLength) {
        eocdPos = p
        break
      }
    }
  }
  if (eocdPos < 0) throw new Error('Invalid zip: central directory not found')

  let totalEntries = dv.getUint16(eocdPos + 10, true)
  let cdOffset = dv.getUint32(eocdPos + 16, true)

  // ZIP64 End of Central Directory Locator support
  if ((cdOffset === 0xffffffff || totalEntries === 0xffff) && eocdPos >= 20 && dv.getUint32(eocdPos - 20, true) === 0x07064b50) {
    const z64Pos = Number(dv.getBigUint64(eocdPos - 12, true))
    if (z64Pos >= 0 && z64Pos + 56 <= bytes.byteLength && dv.getUint32(z64Pos, true) === 0x06064b50) {
      totalEntries = Number(dv.getBigUint64(z64Pos + 32, true))
      cdOffset = Number(dv.getBigUint64(z64Pos + 48, true))
    }
  }

  const exactMap = new Map<string, ZipEntryMeta>()
  const lowerMap = new Map<string, ZipEntryMeta>()
  let pos = cdOffset
  for (let i = 0; i < totalEntries && pos + 46 <= bytes.byteLength; i++) {
    if (dv.getUint32(pos, true) !== 0x02014b50) break
    const method = dv.getUint16(pos + 10, true)
    let compSize = dv.getUint32(pos + 20, true)
    const uncompSize = dv.getUint32(pos + 24, true)
    const nameLen = dv.getUint16(pos + 28, true)
    const extraLen = dv.getUint16(pos + 30, true)
    const commentLen = dv.getUint16(pos + 32, true)
    let localOffset = dv.getUint32(pos + 42, true)

    const name = normalizeZipPath(DEC.decode(bytes.subarray(pos + 46, pos + 46 + nameLen)))
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      let ep = pos + 46 + nameLen
      const eEnd = ep + extraLen
      while (ep + 4 <= eEnd && ep + 4 <= bytes.byteLength) {
        const headerId = dv.getUint16(ep, true)
        const dataSize = dv.getUint16(ep + 2, true)
        if (headerId === 0x0001) {
          let zp = ep + 4
          if (uncompSize === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
            zp += 8
          }
          if (compSize === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
            compSize = Number(dv.getBigUint64(zp, true))
            zp += 8
          }
          if (localOffset === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
            localOffset = Number(dv.getBigUint64(zp, true))
          }
          break
        }
        ep += 4 + dataSize
      }
    }

    const meta: ZipEntryMeta = { method, compSize, localOffset }
    exactMap.set(name, meta)
    lowerMap.set(name.toLowerCase(), meta)
    pos += 46 + nameLen + extraLen + commentLen
  }

  return {
    async getText(rawPath: string): Promise<string> {
      const norm = normalizeZipPath(rawPath)
      const meta = exactMap.get(norm) ?? lowerMap.get(norm.toLowerCase())
      if (!meta) return ''
      const lo = meta.localOffset
      if (lo + 30 > bytes.byteLength || dv.getUint32(lo, true) !== 0x04034b50) {
        throw new Error('Invalid zip: corrupt local file header')
      }
      const lNameLen = dv.getUint16(lo + 26, true)
      const lExtraLen = dv.getUint16(lo + 28, true)
      const dataStart = lo + 30 + lNameLen + lExtraLen
      const slice = bytes.subarray(dataStart, dataStart + meta.compSize)
      if (meta.method === 0) return DEC.decode(slice)
      if (meta.method === 8) return DEC.decode(await inflateRaw(slice))
      throw new Error(`Unsupported zip compression method: ${meta.method}`)
    },
  }
}

// ---------- Export (sharedStrings.xml + chunked Uint8Array worksheet assembly) ----------

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

function escXML(s: string): string {
  let needs = false
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 38 || c === 60 || c === 62 || c === 34 || (c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 0xfffe || c === 0xffff) {
      needs = true
      break
    }
  }
  if (!needs) return s
  let out = ''
  let last = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    let rep: string | null = null
    if (c === 38) rep = '&amp;'
    else if (c === 60) rep = '&lt;'
    else if (c === 62) rep = '&gt;'
    else if (c === 34) rep = '&quot;'
    else if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 0xfffe || c === 0xffff) rep = ''
    if (rep !== null) {
      if (i > last) out += s.slice(last, i)
      out += rep
      last = i + 1
    }
  }
  if (last < s.length) out += s.slice(last)
  return out
}

function colName(i: number) {
  let s = ''
  for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s
  return s
}

// style ids in styles.xml below
const S_HEADER = 1
const S_DATE = 2
const S_DATETIME = 3
const S_PERCENT = 4
const S_WRAP = 5

/** Excel serial date (days since 1899-12-30) of a local date string / timestamp. */
function serial(v: string | number): number | undefined {
  let y: number
  let mo: number
  let day: number
  let hr = 0
  let mi = 0
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return undefined
    const d = new Date(v)
    y = d.getFullYear()
    mo = d.getMonth()
    day = d.getDate()
    hr = d.getHours()
    mi = d.getMinutes()
  } else if (typeof v === 'string' && v.length >= 10 && v.charCodeAt(4) === 45 && v.charCodeAt(7) === 45) {
    y = +v.slice(0, 4)
    mo = +v.slice(5, 7) - 1
    day = +v.slice(8, 10)
    if (v.length >= 16 && (v.charCodeAt(10) === 32 || v.charCodeAt(10) === 84) && v.charCodeAt(13) === 58) {
      hr = +v.slice(11, 13)
      mi = +v.slice(14, 16)
      if (v.length > 16) return undefined
    } else if (v.length !== 10) {
      return undefined
    }
    if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(day) || !Number.isFinite(hr) || !Number.isFinite(mi)) {
      return undefined
    }
  } else {
    return undefined
  }
  const utc = Date.UTC(y, mo, day, hr, mi)
  return utc / 86_400_000 + 25569
}

function cellXML(ref: string, f: Field, b: Field, r: Rec, internString: (s: string) => number): string {
  const v = cellValue(r, f)
  if (v === undefined || v === null || v === '') return ''
  const num = (n: number, s?: number) => `<c r="${ref}"${s ? ` s="${s}"` : ''}><v>${n}</v></c>`
  const str = (t: string, s?: number) =>
    t === '' ? '' : `<c r="${ref}" t="s"${s ? ` s="${s}"` : ''}><v>${internString(t)}</v></c>`
  switch (b.type) {
    case 'number':
    case 'rating':
      return typeof v === 'number' && isFinite(v) ? num(v) : str(displayText(f, v))
    case 'autonumber':
      return num(r.seq)
    case 'progress':
      return typeof v === 'number' && isFinite(v) ? num(v, S_PERCENT) : ''
    case 'checkbox':
      return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`
    case 'date':
    case 'created_time':
    case 'modified_time': {
      const n = serial(v)
      const time = b.type !== 'date' || !!b.options.time
      return n === undefined ? str(displayText(f, v)) : num(n, time ? S_DATETIME : S_DATE)
    }
    case 'longtext':
      return str(displayText(f, v), S_WRAP)
    default:
      return str(displayText(f, v))
  }
}

const STYLES = `${XML}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="6">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>
</cellXfs>
</styleSheet>`

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const SHEET_ROW_CHUNK = 2000
const SST_ITEM_CHUNK = 2000

/** Builds the .xlsx Blob in memory using sharedStrings deduplication and chunked Uint8Array buffers. */
export async function buildXLSXBlob(t: TableData, v: View): Promise<Blob> {
  const fields = visibleFields(t, v)
  const bases = fields.map((f) => baseField(f))
  const colNames = fields.map((_, i) => colName(i))
  const records = viewRecords(t, v)
  const widths = fields.map((f) => (f.type === 'longtext' ? 40 : f.type === 'checkbox' ? 8 : 18))

  const sstMap = new Map<string, number>()
  const sstList: string[] = []
  let sstTotalCount = 0
  const internString = (raw: string): number => {
    sstTotalCount++
    let idx = sstMap.get(raw)
    if (idx === undefined) {
      idx = sstList.length
      sstMap.set(raw, idx)
      sstList.push(raw)
    }
    return idx
  }

  const sheetChunks: Uint8Array[] = []
  let buf = `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths
    .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
    .join('')}</cols><sheetData>`

  // Header row (row 1)
  buf += '<row r="1">'
  for (let i = 0; i < fields.length; i++) {
    buf += `<c r="${colNames[i]}1" t="s" s="${S_HEADER}"><v>${internString(fields[i].name)}</v></c>`
  }
  buf += '</row>'

  // Data rows (streamed into Uint8Array chunks every 2,000 rows)
  for (let k = 0; k < records.length; k++) {
    const r = records[k]
    const n = k + 2
    buf += `<row r="${n}">`
    for (let i = 0; i < fields.length; i++) {
      const cXml = cellXML(colNames[i] + n, fields[i], bases[i], r, internString)
      if (cXml) buf += cXml
    }
    buf += '</row>'
    if ((k + 1) % SHEET_ROW_CHUNK === 0) {
      sheetChunks.push(ENC.encode(buf))
      buf = ''
    }
  }
  buf += '</sheetData></worksheet>'
  sheetChunks.push(ENC.encode(buf))

  // Build sharedStrings.xml in chunks
  const sstChunks: Uint8Array[] = []
  let sstBuf = `${XML}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sstTotalCount}" uniqueCount="${sstList.length}">`
  for (let i = 0; i < sstList.length; i++) {
    sstBuf += `<si><t xml:space="preserve">${escXML(sstList[i])}</t></si>`
    if ((i + 1) % SST_ITEM_CHUNK === 0) {
      sstChunks.push(ENC.encode(sstBuf))
      sstBuf = ''
    }
  }
  sstBuf += '</sst>'
  sstChunks.push(ENC.encode(sstBuf))

  const sheetName = escXML((v.name || 'Sheet1').replace(/[\\/?*[\]:]/g, ' ').slice(0, 31))

  return writeZipBlob(
    [
      {
        name: '[Content_Types].xml',
        chunks: [
          ENC.encode(
            `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
          ),
        ],
      },
      {
        name: '_rels/.rels',
        chunks: [
          ENC.encode(
            `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
          ),
        ],
      },
      {
        name: 'xl/workbook.xml',
        chunks: [
          ENC.encode(
            `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
          ),
        ],
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        chunks: [
          ENC.encode(
            `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
          ),
        ],
      },
      { name: 'xl/styles.xml', chunks: [ENC.encode(STYLES)] },
      { name: 'xl/sharedStrings.xml', chunks: sstChunks },
      { name: 'xl/worksheets/sheet1.xml', chunks: sheetChunks },
    ],
    XLSX_MIME,
  )
}

/** Exports what the view shows (visible fields, filtered and sorted records) as .xlsx. */
export async function exportXLSX(t: TableData, v: View) {
  const blob = await buildXLSXBlob(t, v)
  download(`${safeName(t.title)}-${safeName(v.name)}.xlsx`, blob)
}

// ---------- Import (Zero-DOMParser Linear XML Scanner) ----------

const BUILTIN_DATE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57])

function unescapeXML(s: string): string {
  if (s.indexOf('&') === -1) return s
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (full, ent: string) => {
    switch (ent) {
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'amp':
        return '&'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default: {
        const cp = ent.charCodeAt(1) === 120 || ent.charCodeAt(1) === 88 ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
      }
    }
  })
}

function isTagBoundary(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47 || ch === 62 // space, tab, LF, CR, '/', '>'
}

/** Finds an attribute value inside a single opening XML tag slice `<tag ...>`. */
function readAttr(tag: string, name: string): string | undefined {
  const nLen = name.length
  let pos = 1
  while (pos < tag.length) {
    const idx = tag.indexOf(name, pos)
    if (idx < 0) return undefined
    const prev = tag.charCodeAt(idx - 1)
    const afterIdx = idx + nLen
    if (prev === 32 || prev === 9 || prev === 10 || prev === 13) {
      let eq = afterIdx
      while (eq < tag.length && (tag.charCodeAt(eq) === 32 || tag.charCodeAt(eq) === 9)) eq++
      if (tag.charCodeAt(eq) === 61) {
        let qPos = eq + 1
        while (qPos < tag.length && (tag.charCodeAt(qPos) === 32 || tag.charCodeAt(qPos) === 9)) qPos++
        const q = tag.charCodeAt(qPos)
        if (q === 34 || q === 39) {
          const end = tag.indexOf(q === 34 ? '"' : "'", qPos + 1)
          if (end >= 0) return unescapeXML(tag.slice(qPos + 1, end))
        }
      }
    }
    pos = afterIdx
  }
  return undefined
}

/** Finds next opening tag `<localName` or `<ns:localName` starting at `from`. */
function findNextTag(xml: string, localName: string, from: number): { start: number; headEnd: number; selfClosing: boolean; prefix: string } | null {
  const len = xml.length
  let pos = from
  while (pos < len) {
    const lt = xml.indexOf('<', pos)
    if (lt < 0 || lt + 1 >= len) return null
    const c1 = xml.charCodeAt(lt + 1)
    if (c1 === 47 || c1 === 33 || c1 === 63) {
      // '</', '<!', '<?'
      const gt = xml.indexOf('>', lt + 2)
      if (gt < 0) return null
      pos = gt + 1
      continue
    }
    // Match optional `prefix:` + `localName`
    let nameStart = lt + 1
    let prefix = ''
    if (xml.startsWith(localName, nameStart) && isTagBoundary(xml.charCodeAt(nameStart + localName.length))) {
      // unprefixed match
    } else {
      const colon = xml.indexOf(':', nameStart)
      const gtProbe = xml.indexOf('>', nameStart)
      if (colon > nameStart && (gtProbe < 0 || colon < gtProbe)) {
        let validPrefix = true
        for (let k = nameStart; k < colon; k++) {
          if (isTagBoundary(xml.charCodeAt(k))) {
            validPrefix = false
            break
          }
        }
        if (validPrefix && xml.startsWith(localName, colon + 1) && isTagBoundary(xml.charCodeAt(colon + 1 + localName.length))) {
          prefix = xml.slice(nameStart, colon + 1)
          nameStart = colon + 1
        } else {
          pos = lt + 1
          continue
        }
      } else {
        pos = lt + 1
        continue
      }
    }
    // Find end of opening tag `>`, respecting quoted attribute values
    let p = nameStart + localName.length
    let quote = 0
    while (p < len) {
      const ch = xml.charCodeAt(p)
      if (quote) {
        if (ch === quote) quote = 0
      } else if (ch === 34 || ch === 39) {
        quote = ch
      } else if (ch === 62) {
        break
      }
      p++
    }
    if (p >= len) return null
    const selfClosing = xml.charCodeAt(p - 1) === 47
    return { start: lt, headEnd: p + 1, selfClosing, prefix }
  }
  return null
}

function findCloseTag(xml: string, prefix: string, localName: string, from: number): { closeStart: number; afterClose: number } | null {
  const needle = `</${prefix}${localName}`
  let pos = from
  while (pos < xml.length) {
    const idx = xml.indexOf(needle, pos)
    if (idx < 0) return null
    const afterName = idx + needle.length
    const ch = xml.charCodeAt(afterName)
    if (ch === 62) return { closeStart: idx, afterClose: afterName + 1 }
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      const gt = xml.indexOf('>', afterName)
      if (gt >= 0) return { closeStart: idx, afterClose: gt + 1 }
    }
    pos = afterName
  }
  return null
}

/** Extracts concatenated `<t>...</t>` text inside `<si>` or `<is>`, skipping `<rPh>...</rPh>` phonetic runs. */
function extractRichTextT(fragment: string): string {
  // Strip phonetic ruby runs <rPh>...</rPh> if present
  let src = fragment
  if (src.indexOf('rPh') >= 0) {
    src = src.replace(/<(?:[A-Za-z0-9_.-]+:)?rPh\b[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?rPh>/g, '')
  }
  let out = ''
  let pos = 0
  for (;;) {
    const tOpen = findNextTag(src, 't', pos)
    if (!tOpen) break
    if (tOpen.selfClosing) {
      pos = tOpen.headEnd
      continue
    }
    const tClose = findCloseTag(src, tOpen.prefix, 't', tOpen.headEnd)
    if (!tClose) break
    out += unescapeXML(src.slice(tOpen.headEnd, tClose.closeStart))
    pos = tClose.afterClose
  }
  return out
}

function parseSharedStrings(xml: string): string[] {
  if (!xml) return []
  const shared: string[] = []
  let pos = 0
  for (;;) {
    const si = findNextTag(xml, 'si', pos)
    if (!si) break
    if (si.selfClosing) {
      shared.push('')
      pos = si.headEnd
      continue
    }
    const close = findCloseTag(xml, si.prefix, 'si', si.headEnd)
    if (!close) break
    shared.push(extractRichTextT(xml.slice(si.headEnd, close.closeStart)))
    pos = close.afterClose
  }
  return shared
}

function parseDateStyles(xml: string): ('date' | 'datetime' | null)[] {
  if (!xml) return []
  const custom = new Map<number, string>()
  let pos = 0
  for (;;) {
    const nf = findNextTag(xml, 'numFmt', pos)
    if (!nf) break
    const tag = xml.slice(nf.start, nf.headEnd)
    const id = Number(readAttr(tag, 'numFmtId'))
    const code = readAttr(tag, 'formatCode') ?? ''
    if (Number.isFinite(id)) custom.set(id, code)
    pos = nf.headEnd
  }

  const cellXfsOpen = findNextTag(xml, 'cellXfs', 0)
  if (!cellXfsOpen || cellXfsOpen.selfClosing) return []
  const cellXfsClose = findCloseTag(xml, cellXfsOpen.prefix, 'cellXfs', cellXfsOpen.headEnd)
  if (!cellXfsClose) return []

  const xfsXml = xml.slice(cellXfsOpen.headEnd, cellXfsClose.closeStart)
  const dateStyle: ('date' | 'datetime' | null)[] = []
  let xPos = 0
  for (;;) {
    const xf = findNextTag(xfsXml, 'xf', xPos)
    if (!xf) break
    const tag = xfsXml.slice(xf.start, xf.headEnd)
    const id = Number(readAttr(tag, 'numFmtId') ?? 0)
    if (BUILTIN_DATE.has(id)) {
      dateStyle.push(id === 22 ? 'datetime' : 'date')
    } else {
      const code = (custom.get(id) ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '').toLowerCase()
      dateStyle.push(!/[yd]/.test(code) ? null : /h/.test(code) ? 'datetime' : 'date')
    }
    if (xf.selfClosing) {
      xPos = xf.headEnd
    } else {
      const xfClose = findCloseTag(xfsXml, xf.prefix, 'xf', xf.headEnd)
      xPos = xfClose ? xfClose.afterClose : xf.headEnd
    }
  }
  return dateStyle
}

function resolveFirstWorksheetPath(wbXml: string, relsXml: string): string {
  const sheet = findNextTag(wbXml, 'sheet', 0)
  if (!sheet) throw new Error('工作簿中没有工作表')
  const sheetTag = wbXml.slice(sheet.start, sheet.headEnd)
  // Support `r:id="..."` or any `ns:id="..."` (distinct from `sheetId="..."`)
  let rid = readAttr(sheetTag, 'r:id')
  if (!rid) {
    const m = /\s[A-Za-z0-9_.-]+:id\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(sheetTag)
    if (m) rid = unescapeXML(m[1] ?? m[2] ?? '')
  }

  let target = 'worksheets/sheet1.xml'
  if (rid && relsXml) {
    let pos = 0
    for (;;) {
      const rel = findNextTag(relsXml, 'Relationship', pos)
      if (!rel) break
      const relTag = relsXml.slice(rel.start, rel.headEnd)
      if (readAttr(relTag, 'Id') === rid) {
        const t = readAttr(relTag, 'Target')
        if (t) target = t
        break
      }
      pos = rel.headEnd
    }
  }
  if (target.startsWith('/')) return target.slice(1)
  if (target.startsWith('xl/')) return target
  return 'xl/' + target
}

/** Column index of a cell reference such as "AB12". */
function colIndex(ref: string): number {
  let n = 0
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i)
    if (c >= 65 && c <= 90) n = n * 26 + (c - 64)
    else if (c >= 97 && c <= 122) n = n * 26 + (c - 96)
    else break
  }
  return n - 1
}

function fromSerial(n: number, withTime: boolean): string {
  const ms = Math.round((n - 25569) * 86_400_000)
  const d = new Date(ms)
  const p = (x: number) => (x < 10 ? '0' + x : String(x))
  const day = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
  return withTime && (d.getUTCHours() || d.getUTCMinutes()) ? `${day} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` : day
}

/** Rows of the first sheet as text (dates as YYYY-MM-DD [HH:mm]). */
export async function readXLSX(data: ArrayBuffer): Promise<string[][]> {
  const zip = openZipDirectory(data)
  const [wbXml, relsXml, sstXml, stylesXml] = await Promise.all([
    zip.getText('xl/workbook.xml'),
    zip.getText('xl/_rels/workbook.xml.rels'),
    zip.getText('xl/sharedStrings.xml'),
    zip.getText('xl/styles.xml'),
  ])
  const target = resolveFirstWorksheetPath(wbXml, relsXml)
  const shared = parseSharedStrings(sstXml)
  const dateStyle = parseDateStyles(stylesXml)
  const sheetXml = await zip.getText(target)

  // Locate <sheetData> if present to avoid scanning headers/margins/drawings
  let scanStart = 0
  let scanEnd = sheetXml.length
  const sdOpen = findNextTag(sheetXml, 'sheetData', 0)
  if (sdOpen) {
    if (sdOpen.selfClosing) return []
    scanStart = sdOpen.headEnd
    const sdClose = findCloseTag(sheetXml, sdOpen.prefix, 'sheetData', scanStart)
    if (sdClose) scanEnd = sdClose.closeStart
  }

  const parsedRows: { order: number; cols: string[] }[] = []
  let outOfOrder = false
  let lastOrder = 0
  let fallbackOrder = 0
  let pos = scanStart

  while (pos < scanEnd) {
    const rowOpen = findNextTag(sheetXml, 'row', pos)
    if (!rowOpen || rowOpen.start >= scanEnd) break
    fallbackOrder++
    const rowTag = sheetXml.slice(rowOpen.start, rowOpen.headEnd)
    const rAttr = readAttr(rowTag, 'r')
    const rNum = rAttr ? Number(rAttr) : 0
    const order = rNum > 0 ? rNum : fallbackOrder

    if (rowOpen.selfClosing) {
      pos = rowOpen.headEnd
      continue
    }
    const rowClose = findCloseTag(sheetXml, rowOpen.prefix, 'row', rowOpen.headEnd)
    if (!rowClose) break
    pos = rowClose.afterClose

    const out: string[] = []
    let next = 0
    let nonEmpty = false
    let cPos = rowOpen.headEnd
    const rowEnd = rowClose.closeStart

    while (cPos < rowEnd) {
      const cOpen = findNextTag(sheetXml, 'c', cPos)
      if (!cOpen || cOpen.start >= rowEnd) break
      const cTag = sheetXml.slice(cOpen.start, cOpen.headEnd)
      const ref = readAttr(cTag, 'r')
      const i = ref ? colIndex(ref) : next
      next = i + 1

      if (cOpen.selfClosing) {
        cPos = cOpen.headEnd
        continue
      }
      const cClose = findCloseTag(sheetXml, cOpen.prefix, 'c', cOpen.headEnd)
      if (!cClose) break
      cPos = cClose.afterClose

      const t = readAttr(cTag, 't')
      const cInner = sheetXml.slice(cOpen.headEnd, cClose.closeStart)

      let s: string
      if (t === 'inlineStr') {
        s = extractRichTextT(cInner)
      } else {
        let v = ''
        const vOpen = findNextTag(cInner, 'v', 0)
        if (vOpen && !vOpen.selfClosing) {
          const vClose = findCloseTag(cInner, vOpen.prefix, 'v', vOpen.headEnd)
          if (vClose) v = unescapeXML(cInner.slice(vOpen.headEnd, vClose.closeStart))
        }
        if (t === 's') s = shared[Number(v)] ?? ''
        else if (t === 'b') s = v === '1' ? 'TRUE' : ''
        else if (t === 'str' || t === 'e') s = t === 'e' ? '' : v
        else {
          const sAttr = readAttr(cTag, 's')
          const ds = sAttr ? dateStyle[Number(sAttr)] : null
          const nVal = v !== '' ? Number(v) : NaN
          s = ds && v !== '' && Number.isFinite(nVal) ? fromSerial(nVal, ds === 'datetime') : v
        }
      }

      // Skip empty cells so sparse high-column formatting (e.g. XFD1) never allocates thousands of empty cells
      if (s === '') continue
      if (s.trim() !== '') nonEmpty = true
      // Guard against corrupt huge column indices beyond Excel's 16,384 column limit
      if (i < 0 || i >= 16384) continue
      while (out.length < i) out.push('')
      out[i] = s
    }

    if (!nonEmpty) continue
    if (order < lastOrder) outOfOrder = true
    lastOrder = order
    parsedRows.push({ order, cols: out })
  }

  if (outOfOrder) parsedRows.sort((a, b) => a.order - b.order)
  return parsedRows.map((x) => x.cols)
}

export async function importXLSX(model: TableModel, file: File, viewId?: string) {
  const rows = await readXLSX(await file.arrayBuffer())
  if (rows.length < 2) return toast('Excel 文件没有数据行')
  // Loop instead of Math.max(...rows): spreading >65k rows overflows the JS call stack
  let width = 0
  for (let i = 0; i < rows.length; i++) if (rows[i].length > width) width = rows[i].length
  importRows(
    model,
    rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? '')),
    viewId,
  )
}
