import { describe, expect, it } from 'vitest'
import { buildCSVBlob } from './csv'
import { parseCSV } from './engine'
import { buildXLSXBlob, readXLSX } from './xlsx'
import type { Field, Rec, TableData, View } from './types'

const encoder = new TextEncoder()

/** Minimal uncompressed PKZIP builder for crafting synthetic external OOXML test archives. */
function makeStoredZip(files: Record<string, string>): ArrayBuffer {
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  let cdSize = 0
  const names = Object.keys(files)
  for (const name of names) {
    const nameBytes = encoder.encode(name)
    const body = encoder.encode(files[name])
    const local = new Uint8Array(30 + nameBytes.length + body.length)
    const ldv = new DataView(local.buffer)
    ldv.setUint32(0, 0x04034b50, true)
    ldv.setUint16(4, 20, true)
    ldv.setUint16(6, 0x0800, true)
    ldv.setUint16(8, 0, true)
    ldv.setUint32(18, body.length, true)
    ldv.setUint32(22, body.length, true)
    ldv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    local.set(body, 30 + nameBytes.length)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cdv = new DataView(cd.buffer)
    cdv.setUint32(0, 0x02014b50, true)
    cdv.setUint16(4, 20, true)
    cdv.setUint16(6, 20, true)
    cdv.setUint16(8, 0x0800, true)
    cdv.setUint16(10, 0, true)
    cdv.setUint32(20, body.length, true)
    cdv.setUint32(24, body.length, true)
    cdv.setUint16(28, nameBytes.length, true)
    cdv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)

    parts.push(local)
    offset += local.byteLength
    central.push(cd)
    cdSize += cd.byteLength
  }
  const eocd = new Uint8Array(22)
  const edv = new DataView(eocd.buffer)
  edv.setUint32(0, 0x06054b50, true)
  edv.setUint16(8, names.length, true)
  edv.setUint16(10, names.length, true)
  edv.setUint32(12, cdSize, true)
  edv.setUint32(16, offset, true)

  const total = offset + cdSize + 22
  const out = new Uint8Array(total)
  let pos = 0
  for (const p of [...parts, ...central, eocd]) {
    out.set(p, pos)
    pos += p.byteLength
  }
  return out.buffer
}

describe('zero-jszip / zero-DOMParser XLSX & streaming CSV engine', () => {
  it('round-trips CJK sharedStrings, XML entities, numbers, dates, datetimes, booleans and multi-chunk sheets', async () => {
    const fields: Field[] = [
      { id: 'f_title', name: '项目 & <标题>', type: 'text', options: {}, sort: 0 },
      { id: 'f_dept', name: '部门', type: 'select', options: { choices: [{ id: 'c1', name: '研发部', color: 0 }, { id: 'c2', name: '市场部', color: 1 }] }, sort: 1 },
      { id: 'f_amt', name: '金额', type: 'number', options: { precision: 2 }, sort: 2 },
      { id: 'f_done', name: '已完成', type: 'checkbox', options: {}, sort: 3 },
      { id: 'f_date', name: '截止日', type: 'date', options: {}, sort: 4 },
      { id: 'f_dt', name: '更新时间', type: 'date', options: { time: true }, sort: 5 },
      { id: 'f_prog', name: '进度', type: 'progress', options: {}, sort: 6 },
    ]
    const records: Rec[] = Array.from({ length: 2105 }, (_, idx) => ({
      id: `r_${idx}`,
      seq: idx + 1,
      sort: idx + 1,
      created_at: 1000,
      updated_at: 1000,
      data: {
        f_title: idx === 0 ? 'Alpha <"1"> & \'Beta\'' : `条目 ${idx % 17}`,
        f_dept: idx % 2 === 0 ? 'c1' : 'c2',
        f_amt: idx === 0 ? 1234.5 : idx * 10,
        f_done: idx % 2 === 0,
        f_date: '2026-05-20',
        f_dt: '2026-05-20 14:35',
        f_prog: 0.75,
      },
    }))
    const view: View = { id: 'v1', name: '全部记录', type: 'grid', config: {}, sort: 0 }
    const table: TableData = { id: 't1', title: '年度台账', updated_at: 0, fields, records, views: [view] }

    const blob = await buildXLSXBlob(table, view)
    expect(blob.size).toBeGreaterThan(200)
    const rows = await readXLSX(await blob.arrayBuffer())

    expect(rows).toHaveLength(2106)
    expect(rows[0]).toEqual(['项目 & <标题>', '部门', '金额', '已完成', '截止日', '更新时间', '进度'])
    expect(rows[1]).toEqual(['Alpha <"1"> & \'Beta\'', '研发部', '1234.5', 'TRUE', '2026-05-20', '2026-05-20 14:35', '0.75'])
    expect(rows[2]).toEqual(['条目 1', '市场部', '10', '', '2026-05-20', '2026-05-20 14:35', '0.75'])
    expect(rows[2105][0]).toBe(`条目 ${2104 % 17}`)

    // Streaming CSV Blob export writes raw UTF-8 BOM bytes [0xef, 0xbb, 0xbf] and round-trips through parseCSV
    const csvBlob = buildCSVBlob(table, view)
    const csvBytes = new Uint8Array(await csvBlob.arrayBuffer())
    expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf])
    const csvText = await csvBlob.text()
    const csvRows = parseCSV(csvText)
    expect(csvRows).toHaveLength(2106)
    expect(csvRows[0][0]).toBe('项目 & <标题>')
    expect(csvRows[1][0]).toBe('Alpha <"1"> & \'Beta\'')
  })

  it('parses namespace-prefixed OOXML, phonetic <rPh> ruby tags, out-of-order rows, and rejects non-zip buffers', async () => {
    await expect(readXLSX(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).buffer)).rejects.toThrow(
      /zip|central directory/i,
    )

    const archive = makeStoredZip({
      'xl/workbook.xml':
        '<x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="S1" sheetId="1" r:id="rId7"/></x:sheets></x:workbook>',
      'xl/_rels/workbook.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId7" Target="worksheets/custom.xml"/></Relationships>',
      'xl/sharedStrings.xml':
        '<x:sst xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:si><x:t>东京</x:t><x:rPh sb="0" eb="2"><x:t>トウキョウ</x:t></x:rPh></x:si><x:si><x:r><x:t>富文本</x:t></x:r><x:r><x:t>A&amp;B</x:t></x:r></x:si></x:sst>',
      'xl/styles.xml':
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
      'xl/worksheets/custom.xml':
        '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>' +
        '<x:row r="3"><x:c r="A3" t="s"><x:v>1</x:v></x:c><x:c r="C3" s="1"><x:v>46023</x:v></x:c><x:c r="XFD3"/></x:row>' +
        '<x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>城市</x:t></x:is></x:c><x:c r="B1" t="str"><x:v>备注</x:v></x:c><x:c r="C1" t="inlineStr"><x:is><x:t>日期</x:t></x:is></x:c></x:row>' +
        '<x:row r="2"><x:c r="A2" t="s"><x:v>0</x:v></x:c></x:row>' +
        '</x:sheetData></x:worksheet>',
    })

    const rows = await readXLSX(archive)
    expect(rows).toEqual([
      ['城市', '备注', '日期'],
      ['东京'],
      ['富文本A&B', '', '2026-01-01'],
    ])
  })
})
