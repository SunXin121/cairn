import { describe, expect, it } from 'vitest'
import { Clock, Container, Ctx } from '@milkdown/kit/ctx'
import { commands, config, editorState, init, keymap, parser, parserCtx, pasteRule, prosePluginsCtx, schema, serializer } from '@milkdown/kit/core'
import { commonmark } from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { EditorState, TextSelection } from '@milkdown/kit/prose/state'
import { calloutKey, calloutPlugin } from './callout'
import { softBreakPlugins } from './softBreak'

async function createCalloutHarness() {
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
    ...softBreakPlugins,
    calloutPlugin,
  ].flat()
  const runners = plugins.map((p) => p(ctx))
  await Promise.all(runners.map((r) => r()))

  const parse = ctx.get(parserCtx)
  const pmPlugins = ctx.get(prosePluginsCtx).filter((p) => p.spec.key === calloutKey)

  return {
    parse,
    pmPlugins,
    cleanup: () => {
      g.addEventListener = prevAdd
      g.removeEventListener = prevRem
      g.dispatchEvent = prevDisp
    },
  }
}

describe('calloutPlugin', () => {
  it('tracks foldable callout toggle and title edit state across edits above and body auto-expand', async () => {
    const { parse, pmPlugins, cleanup } = await createCalloutHarness()
    try {
      const doc = parse('前缀段落\n\n> [!FOLD]- 折叠标题\n>\n> 折叠正文内容\n')
      let state = EditorState.create({ doc, plugins: pmPlugins })

      const findCalloutPos = (d: typeof state.doc) => {
        let found = -1
        d.descendants((node, pos) => {
          if (found < 0 && node.type.name === 'blockquote') found = pos
          return found < 0
        })
        return found
      }

      const pos0 = findCalloutPos(state.doc)
      expect(pos0).toBeGreaterThan(0)
      expect(calloutKey.getState(state)!.toggled.has(pos0)).toBe(false)
      expect(calloutKey.getState(state)!.editingTitle).toBeNull()

      // Toggle open
      state = state.apply(state.tr.setMeta(calloutKey, { toggle: pos0 }))
      expect(calloutKey.getState(state)!.toggled.has(pos0)).toBe(true)

      // Edit paragraph before callout -> toggled maps cleanly to the shifted blockquote position
      state = state.apply(state.tr.insertText('新增文本', 1))
      const pos1 = findCalloutPos(state.doc)
      expect(pos1).toBe(pos0 + 4)
      expect(calloutKey.getState(state)!.toggled.has(pos1)).toBe(true)
      expect(calloutKey.getState(state)!.toggled.has(pos0)).toBe(false)

      // Collapse while moving caret out of body -> does not lock into editingTitle
      const bq = state.doc.nodeAt(pos1)!
      const titleEnd = pos1 + 1 + bq.firstChild!.nodeSize
      state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, titleEnd + 2)))
      state = state.apply(
        state.tr
          .setSelection(TextSelection.create(state.doc, titleEnd - 1))
          .setMeta(calloutKey, { toggle: pos1 }),
      )
      expect(calloutKey.getState(state)!.toggled.has(pos1)).toBe(false)
      expect(calloutKey.getState(state)!.editingTitle).toBeNull()

      // Moving selection back into collapsed body auto-expands the callout
      state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, titleEnd + 2)))
      expect(calloutKey.getState(state)!.toggled.has(pos1)).toBe(true)

      // Explicitly entering and leaving title editing mode
      state = state.apply(
        state.tr
          .setSelection(TextSelection.create(state.doc, titleEnd - 1))
          .setMeta(calloutKey, { editTitle: pos1 }),
      )
      expect(calloutKey.getState(state)!.editingTitle).toBe(pos1)

      state = state.apply(state.tr.setMeta(calloutKey, { editTitle: null }))
      expect(calloutKey.getState(state)!.editingTitle).toBeNull()
    } finally {
      cleanup()
    }
  })

  it('handles single-newline callouts without misclassifying body lines as title', async () => {
    const { parse, pmPlugins, cleanup } = await createCalloutHarness()
    try {
      const noTitleDoc = parse('> [!NOTE]\n> 第一行正文\n> 第二行正文\n')
      const s1 = EditorState.create({ doc: noTitleDoc, plugins: pmPlugins })
      const decos1 = calloutKey.getState(s1)!.decos.find()
      const titleDeco1 = decos1.find((d) => String((d as any).type?.attrs?.class ?? '').includes('ink-callout-title'))
      expect(String((titleDeco1 as any)?.type?.attrs?.class)).toContain('no-title')
      expect(String((titleDeco1 as any)?.type?.attrs?.class)).toContain('has-inline-body')

      const titledDoc = parse('> [!INFO] 自定义标题\n> 第一行正文\n')
      const s2 = EditorState.create({ doc: titledDoc, plugins: pmPlugins })
      const decos2 = calloutKey.getState(s2)!.decos.find()
      const titleDeco2 = decos2.find((d) => String((d as any).type?.attrs?.class ?? '').includes('ink-callout-title'))
      expect(String((titleDeco2 as any)?.type?.attrs?.class)).not.toContain('no-title')
      expect(String((titleDeco2 as any)?.type?.attrs?.class)).toContain('has-inline-body')
      const inlineTitleDeco = decos2.find((d) => String((d as any).type?.attrs?.class ?? '').includes('ink-callout-title-text'))
      expect(inlineTitleDeco).toBeDefined()
    } finally {
      cleanup()
    }
  })
})
