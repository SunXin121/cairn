import { describe, expect, it } from 'vitest'
import { merge3 } from './diff3'

describe('3-way line-level merge (merge3)', () => {
  it('auto-merges non-overlapping edits in separate paragraphs without conflict', () => {
    const base = [
      '# 架构设计',
      '',
      '第一段：前端采用 React 19。',
      '',
      '第二段：存储采用 SQLite WAL。',
      '',
      '第三段：搜索采用 FTS5。',
    ].join('\n')

    const local = [
      '# 架构设计',
      '',
      '第一段：前端采用 React 19 + Headless Milkdown。',
      '',
      '第二段：存储采用 SQLite WAL。',
      '',
      '第三段：搜索采用 FTS5。',
    ].join('\n')

    const remote = [
      '# 架构设计',
      '',
      '第一段：前端采用 React 19。',
      '',
      '第二段：存储采用 SQLite WAL。',
      '',
      '第三段：搜索采用 CJK Bigram FTS5 + 行级多维表格索引。',
    ].join('\n')

    const res = merge3(base, local, remote)
    expect(res.conflict).toBe(false)
    expect(res.merged).toBe(
      [
        '# 架构设计',
        '',
        '第一段：前端采用 React 19 + Headless Milkdown。',
        '',
        '第二段：存储采用 SQLite WAL。',
        '',
        '第三段：搜索采用 CJK Bigram FTS5 + 行级多维表格索引。',
      ].join('\n'),
    )
  })

  it('auto-merges adjacent-line edits and multi-hunk insertions cleanly', () => {
    const base = ['行 1', '行 2', '行 3', '行 4'].join('\n')
    const local = ['行 1（本地修改）', '行 2', '行 3', '行 4', '行 5（本地追加）'].join('\n')
    const remote = ['行 1', '行 2（远端修改）', '行 3', '行 4'].join('\n')

    const res = merge3(base, local, remote)
    expect(res.conflict).toBe(false)
    expect(res.merged).toBe(['行 1（本地修改）', '行 2（远端修改）', '行 3', '行 4', '行 5（本地追加）'].join('\n'))
  })

  it('deduplicates identical edits and identical insertions made on both sides', () => {
    const base = ['标题', '旧内容', '结尾'].join('\n')
    const both = ['标题', '相同的新内容', '新增行', '结尾'].join('\n')

    const res = merge3(base, both, both)
    expect(res.conflict).toBe(false)
    expect(res.merged).toBe(both)

    // Also when an overlapping hunk matches while another hunk differs non-overlappingly
    const local = ['标题', '共同修正', '结尾', '本地尾巴'].join('\n')
    const remote = ['头部新增', '标题', '共同修正', '结尾'].join('\n')
    const res2 = merge3(base, local, remote)
    expect(res2.conflict).toBe(false)
    expect(res2.merged).toBe(['头部新增', '标题', '共同修正', '结尾', '本地尾巴'].join('\n'))
  })

  it('detects true same-line conflicting modifications and marks conflict: true', () => {
    const base = ['# 计划', '截止日期：周五', '负责人：待定'].join('\n')
    const local = ['# 计划', '截止日期：周四', '负责人：待定'].join('\n')
    const remote = ['# 计划', '截止日期：下周一', '负责人：待定'].join('\n')

    const res = merge3(base, local, remote)
    expect(res.conflict).toBe(true)
    expect(res.merged).toContain('<<<<<<< 当前窗口')
    expect(res.merged).toContain('截止日期：周四')
    expect(res.merged).toContain('截止日期：下周一')
    expect(res.merged).toContain('>>>>>>> 服务器更新')
  })

  it('normalizes CRLF line endings without spurious conflicts', () => {
    const base = '第一行\r\n第二行\r\n第三行'
    const local = '第一行（改）\n第二行\n第三行'
    const remote = '第一行\r\n第二行\r\n第三行（改）'
    const res = merge3(base, local, remote)
    expect(res.conflict).toBe(false)
    expect(res.merged).toBe('第一行（改）\n第二行\n第三行（改）')
  })

  it('merges 30,000-line documents with prefix/suffix trimming and >4,000-edit linear anchor fallback quickly', () => {
    const baseArr = Array.from({ length: 30_000 }, (_, i) => `paragraph-line-${i}`)
    const localArr = baseArr.slice()
    const remoteArr = baseArr.slice()
    localArr[10] = 'paragraph-line-10-local'
    remoteArr[29_990] = 'paragraph-line-29990-remote'
    const fastRes = merge3(baseArr.join('\n'), localArr.join('\n'), remoteArr.join('\n'))
    expect(fastRes.conflict).toBe(false)
    expect(fastRes.merged).toContain('paragraph-line-10-local')
    expect(fastRes.merged).toContain('paragraph-line-29990-remote')

    // Exceeds MAX_MYERS_EDIT_LENGTH (3,500) on one side while preserving unique anchors
    const bigBase = Array.from({ length: 6_000 }, (_, i) => `anchor-${i}`)
    const bigLocal = bigBase.map((line, i) => (i >= 500 && i < 4_800 ? `rewritten-${i}` : line))
    const bigRemote = bigBase.slice()
    bigRemote[5_900] = 'remote-tail-edit'
    const fallbackRes = merge3(bigBase.join('\n'), bigLocal.join('\n'), bigRemote.join('\n'))
    expect(fallbackRes.conflict).toBe(false)
    expect(fallbackRes.merged).toContain('rewritten-2500')
    expect(fallbackRes.merged).toContain('remote-tail-edit')
  })
})
