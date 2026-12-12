import { describe, expect, it } from 'vitest'
import { Clock, Container, Ctx } from '@milkdown/kit/ctx'
import { commands, config, editorState, init, keymap, parser, parserCtx, pasteRule, schema, schemaCtx, serializer, serializerCtx } from '@milkdown/kit/core'
import { commonmark } from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { detailsPlugins } from './details'
import { htmlCompatPlugins } from './htmlCompat'
import { softBreakPlugins } from './softBreak'

async function createHarness() {
  const et = new EventTarget()
  const g = globalThis as any
  const prevAdd = g.addEventListener
  const prevRem = g.removeEventListener
  const prevDisp = g.dispatchEvent
  g.addEventListener = et.addEventListener.bind(et)
  g.removeEventListener = et.removeEventListener.bind(et)
  g.dispatchEvent = et.dispatchEvent.bind(et)

  const ctx = new Ctx(new Container(), new Clock())
  const plugins = [
    init({} as any),
    config(() => {}),
    schema,
    parser,
    serializer,
    commands,
    keymap,
    pasteRule,
    editorState,
    ...commonmark,
    ...gfm,
    ...detailsPlugins,
    ...htmlCompatPlugins,
    ...softBreakPlugins,
  ].flat()
  const runners = plugins.map((p) => p(ctx))
  await Promise.all(runners.map((r) => r()))

  return {
    parse: ctx.get(parserCtx),
    serialize: ctx.get(serializerCtx),
    schema: ctx.get(schemaCtx),
    cleanup: () => {
      g.addEventListener = prevAdd
      g.removeEventListener = prevRem
      g.dispatchEvent = prevDisp
    },
  }
}

describe('softBreakPlugins', () => {
  it('renders single-newline soft breaks as <br> and round-trips cleanly without backslashes', async () => {
    const { parse, serialize, schema: pmSchema, cleanup } = await createHarness()
    try {
      const md = ['A. `2`', 'B. `6`', 'C. `9`', 'D. `12`', ''].join('\n')
      const doc = parse(md)
      expect(doc.childCount).toBe(1)

      const para = doc.firstChild!
      const breaks: { isInline: boolean; domTag: string; domAttrs: Record<string, unknown> }[] = []
      para.forEach((child) => {
        if (child.type.name === 'hardbreak') {
          const dom = pmSchema.nodes.hardbreak.spec.toDOM!(child) as unknown as [string, Record<string, unknown>]
          breaks.push({ isInline: Boolean(child.attrs.isInline), domTag: dom[0], domAttrs: dom[1] })
        }
      })

      expect(breaks).toHaveLength(3)
      for (const b of breaks) {
        expect(b.isInline).toBe(true)
        expect(b.domTag).toBe('br')
        expect(b.domAttrs['data-type']).toBe('hardbreak')
        expect(b.domAttrs['data-is-inline']).toBe(true)
      }

      expect(serialize(doc)).toBe(md)
    } finally {
      cleanup()
    }
  })

  it('keeps explicit hard breaks distinct from soft breaks', async () => {
    const { parse, serialize, schema: pmSchema, cleanup } = await createHarness()
    try {
      const md = '第一行\\\n第二行\n第三行\n'
      const doc = parse(md)
      const breaks: { isInline: boolean; domTag: string }[] = []
      doc.firstChild!.forEach((child) => {
        if (child.type.name === 'hardbreak') {
          const dom = pmSchema.nodes.hardbreak.spec.toDOM!(child) as unknown as [string]
          breaks.push({ isInline: Boolean(child.attrs.isInline), domTag: dom[0] })
        }
      })

      expect(breaks).toEqual([
        { isInline: false, domTag: 'br' },
        { isInline: true, domTag: 'br' },
      ])
      expect(serialize(doc)).toBe(md)
    } finally {
      cleanup()
    }
  })

  it('converts soft breaks inside compact <details> and aligned HTML containers', async () => {
    const { parse, cleanup } = await createHarness()
    try {
      const md = [
        '<details>',
        '<summary>选项</summary>',
        'A. `2`',
        'B. `6`',
        '</details>',
        '',
        '<div align="center">',
        '第一行',
        '第二行',
        '</div>',
        '',
      ].join('\n')

      const doc = parse(md)
      expect(doc.childCount).toBe(2)

      const detailsBodyPara = doc.child(0).child(1)
      let detailsBreaks = 0
      detailsBodyPara.forEach((n) => {
        if (n.type.name === 'hardbreak' && n.attrs.isInline) detailsBreaks++
      })
      expect(detailsBreaks).toBe(1)

      const alignPara = doc.child(1).child(0)
      let alignBreaks = 0
      alignPara.forEach((n) => {
        if (n.type.name === 'hardbreak' && n.attrs.isInline) alignBreaks++
      })
      expect(alignBreaks).toBe(1)
    } finally {
      cleanup()
    }
  })

  it('does not double-break when <br> is followed by a newline, and preserves soft breaks inside inline HTML marks', async () => {
    const { parse, serialize, cleanup } = await createHarness()
    try {
      const brMd = 'A. `2`<br>\nB. `6`<br/>\nC. `9`<br><br>\nD. `12`\n'
      const brDoc = parse(brMd)
      let hardbreakCount = 0
      const htmlValues: string[] = []
      brDoc.firstChild!.forEach((n) => {
        if (n.type.name === 'hardbreak') hardbreakCount++
        if (n.type.name === 'html') htmlValues.push(String(n.attrs.value))
      })
      expect(hardbreakCount).toBe(0)
      expect(htmlValues).toEqual(['<br>\n', '<br/>\n', '<br>', '<br>\n'])
      expect(serialize(brDoc)).toBe(brMd)

      const markMd = '<mark>第一行\n第二行</mark>\n\n<p align="center">\n居中一\n居中二\n</p>\n'
      const markDoc = parse(markMd)
      let markBreaks = 0
      markDoc.child(0).forEach((n) => {
        if (n.type.name === 'hardbreak' && n.attrs.isInline && n.marks.some((m) => m.type.name === 'html_mark')) {
          markBreaks++
        }
      })
      expect(markBreaks).toBe(1)

      let alignPBreaks = 0
      markDoc.child(1).child(0).forEach((n) => {
        if (n.type.name === 'hardbreak' && n.attrs.isInline) alignPBreaks++
      })
      expect(alignPBreaks).toBe(1)
    } finally {
      cleanup()
    }
  })
})
