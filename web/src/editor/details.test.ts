import { describe, expect, it } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkStringify from 'remark-stringify'
import { Clock, Container, Ctx } from '@milkdown/kit/ctx'
import { commands, config, editorState, init, keymap, parser, parserCtx, pasteRule, prosePluginsCtx, schema, serializer, serializerCtx } from '@milkdown/kit/core'
import { commonmark } from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { EditorState, TextSelection } from '@milkdown/kit/prose/state'
import { convertDetails, detailsKey, detailsPlugins, remarkDetails } from './details'
import { htmlCompatPlugins } from './htmlCompat'
import { convertHtmlImages } from './htmlImages'

function wrapBlockHtmlLikeMilkdown(node: any) {
  const containers = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition'])
  if (!node.children) return node
  const isContainer = containers.has(node.type)
  node.children = node.children.map((child: any) => {
    if (isContainer && child.type === 'html') return { type: 'paragraph', children: [child] }
    return wrapBlockHtmlLikeMilkdown(child)
  })
  return node
}

function makeProcessor(simulateHtmlTransformer = false) {
  const proc = unified().use(remarkParse).use(remarkGfm)
  if (simulateHtmlTransformer) {
    proc.use(() => (tree: any) => {
      wrapBlockHtmlLikeMilkdown(tree)
    })
  }
  proc.use(remarkDetails)
  proc.use(remarkStringify)
  return proc
}

describe('details remark plugin', () => {
  it('parses and round-trips standard details with summary and fenced code block', () => {
    const md = [
      '<details>',
      '<summary>👉 点击查看实践 2 参考代码</summary>',
      '',
      '```python',
      '# 文件名: my_intro.py',
      'print("大家好，我叫林小夏！")',
      '```',
      '',
      '</details>',
      '',
    ].join('\n')

    for (const wrapped of [false, true]) {
      const proc = makeProcessor(wrapped)
      const ast = proc.runSync(proc.parse(md)) as any
      expect(ast.children).toHaveLength(1)
      expect(ast.children[0]).toMatchObject({
        type: 'details',
        open: false,
        children: [
          { type: 'detailsSummary', children: [{ type: 'text', value: '👉 点击查看实践 2 参考代码' }] },
          { type: 'code', lang: 'python', value: '# 文件名: my_intro.py\nprint("大家好，我叫林小夏！")' },
        ],
      })
      expect(proc.stringify(ast)).toBe(md)
    }
  })

  it('preserves open attribute and inline markdown / html formatting inside summary', () => {
    const md = [
      '<details open>',
      '<summary>1. 查看 <b>加粗</b> 和 `代码`</summary>',
      '',
      '第一段',
      '',
      '</details>',
      '',
    ].join('\n')

    const proc = makeProcessor(true)
    const ast = proc.runSync(proc.parse(md)) as any
    const details = ast.children[0]
    expect(details.type).toBe('details')
    expect(details.open).toBe(true)
    expect(details.children[0].children).toEqual([
      expect.objectContaining({ type: 'text', value: '1. 查看 ' }),
      expect.objectContaining({ type: 'strong', children: [expect.objectContaining({ type: 'text', value: '加粗' })] }),
      expect.objectContaining({ type: 'text', value: ' 和 ' }),
      expect.objectContaining({ type: 'inlineCode', value: '代码' }),
    ])
    expect(proc.stringify(ast)).toBe('<details open>\n<summary>1. 查看 **加粗** 和 `代码`</summary>\n\n第一段\n\n</details>\n')
  })

  it('handles blank line between details and summary, and single-block html without blank lines', () => {
    const cases = [
      '<details>\n\n<summary>空行分隔</summary>\n\n正文\n\n</details>',
      '<details>\n<summary>紧凑文本</summary>\n正文\n</details>',
      '<details><summary>单行</summary>正文</details>',
      '<details>\n<summary>紧凑代码</summary>\n```js\n1 + 1\n```\n</details>',
    ]
    const proc = makeProcessor(true)
    for (const md of cases) {
      const ast = proc.runSync(proc.parse(md)) as any
      expect(ast.children).toHaveLength(1)
      expect(ast.children[0].type).toBe('details')
      expect(ast.children[0].children).toHaveLength(2)
      expect(ast.children[0].children[0].type).toBe('detailsSummary')
    }
    const codeAst = proc.runSync(proc.parse(cases[3])) as any
    expect(codeAst.children[0].children[1]).toMatchObject({ type: 'code', lang: 'js', value: '1 + 1' })
  })

  it('handles adjacent details blocks and closing tag attached to a paragraph', () => {
    const adjacent = '<details>\n<summary>一</summary>\n\n内容 1\n\n</details>\n<details>\n<summary>二</summary>\n\n内容 2\n\n</details>'
    const proc = makeProcessor(true)
    const ast1 = proc.runSync(proc.parse(adjacent)) as any
    expect(ast1.children).toHaveLength(2)
    expect(ast1.children[0].type).toBe('details')
    expect(ast1.children[1].type).toBe('details')

    const trailingClose = '<details>\n<summary>标题</summary>\n\n最后一段</details>'
    const ast2 = proc.runSync(proc.parse(trailingClose)) as any
    expect(ast2.children).toHaveLength(1)
    expect(ast2.children[0].type).toBe('details')
    expect(ast2.children[0].children[1]).toMatchObject({
      type: 'paragraph',
      children: [{ type: 'text', value: '最后一段' }],
    })
  })

  it('handles nested details and details inside blockquotes and lists', () => {
    const nested = [
      '<details>',
      '<summary>外层</summary>',
      '',
      '外层文本',
      '',
      '<details>',
      '<summary>内层</summary>',
      '',
      '内层文本',
      '',
      '</details>',
      '',
      '</details>',
    ].join('\n')
    const proc = makeProcessor(true)
    const ast = proc.runSync(proc.parse(nested)) as any
    expect(ast.children).toHaveLength(1)
    const outer = ast.children[0]
    expect(outer.type).toBe('details')
    expect(outer.children[2].type).toBe('details')
    expect(proc.stringify(ast)).toBe(nested + '\n')

    const inQuote = '> <details>\n> <summary>引用内</summary>\n>\n> 内容\n>\n> </details>'
    const qAst = proc.runSync(proc.parse(inQuote)) as any
    expect(qAst.children[0].type).toBe('blockquote')
    expect(qAst.children[0].children[0].type).toBe('details')

    const inList = '- 列表项\n\n  <details>\n  <summary>列表内</summary>\n\n  内容\n\n  </details>'
    const lAst = proc.runSync(proc.parse(inList)) as any
    expect(lAst.children[0].children[0].children[1].type).toBe('details')
  })

  it('handles missing summary, empty body, and leaves unclosed tags untouched', () => {
    const proc = makeProcessor(true)

    const noSummary = proc.runSync(proc.parse('<details>\n\n无标题\n\n</details>')) as any
    expect(noSummary.children[0]).toMatchObject({
      type: 'details',
      children: [
        { type: 'detailsSummary', children: [] },
        { type: 'paragraph', children: [{ type: 'text', value: '无标题' }] },
      ],
    })
    expect(proc.stringify(noSummary)).toBe('<details>\n\n无标题\n\n</details>\n')

    const emptyBody = proc.runSync(proc.parse('<details><summary>空</summary></details>')) as any
    expect(emptyBody.children[0].children).toHaveLength(2)
    expect(emptyBody.children[0].children[1]).toEqual({ type: 'paragraph', children: [] })
    expect(proc.stringify(emptyBody)).toBe('<details>\n<summary>空</summary>\n\n</details>\n')

    const unclosed = '<details>\n<summary>未闭合</summary>\n\n正文'
    const uAst = proc.runSync(proc.parse(unclosed)) as any
    expect(uAst.children.every((c: any) => c.type !== 'details')).toBe(true)
  })

  it('allows htmlImages to convert img tags inside details into image-blocks', () => {
    const base = unified().use(remarkParse).use(remarkGfm)
    const tree = wrapBlockHtmlLikeMilkdown(
      base.parse('<details>\n<summary>图片</summary>\n\n<img src="https://example.com/a.png" alt="a" />\n\n</details>'),
    )
    convertDetails(tree as any, (md) => base.parse(md) as any)
    convertHtmlImages(tree as any)
    expect((tree as any).children[0].type).toBe('details')
    expect((tree as any).children[0].children[1]).toEqual({
      type: 'image-block',
      url: 'https://example.com/a.png',
      alt: '',
      title: '',
    })
  })

  it('round-trips through Milkdown schema, parser and serializer', async () => {
    const et = new EventTarget()
    const g = globalThis as any
    const prevAdd = g.addEventListener
    const prevRem = g.removeEventListener
    const prevDisp = g.dispatchEvent
    g.addEventListener = et.addEventListener.bind(et)
    g.removeEventListener = et.removeEventListener.bind(et)
    g.dispatchEvent = et.dispatchEvent.bind(et)
    try {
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
      ].flat()
      const runners = plugins.map((p) => p(ctx))
      await Promise.all(runners.map((r) => r()))

      const parse = ctx.get(parserCtx)
      const serialize = ctx.get(serializerCtx)

      const sample = [
        '<details>',
        '<summary>👉 点击查看实践 2 参考代码</summary>',
        '',
        '```python',
        '# 文件名: my_intro.py',
        'print("大家好，我叫林小夏！")',
        '```',
        '',
        '</details>',
        '',
      ].join('\n')

      const doc = parse(sample)
      expect(doc.childCount).toBe(1)
      expect(doc.firstChild!.type.name).toBe('details')
      expect(doc.firstChild!.attrs.open).toBe(false)
      expect(doc.firstChild!.child(0).type.name).toBe('details_summary')
      expect(doc.firstChild!.child(0).textContent).toBe('👉 点击查看实践 2 参考代码')
      expect(doc.firstChild!.child(1).type.name).toBe('code_block')
      expect(doc.firstChild!.child(1).attrs.language).toBe('python')
      expect(serialize(doc)).toBe(sample)

      const openSample = '<details open>\n<summary>展开的 **标题**</summary>\n\n* A\n* B\n\n</details>\n'
      const openDoc = parse(openSample)
      expect(openDoc.firstChild!.attrs.open).toBe(true)
      expect(serialize(openDoc)).toBe(openSample)
    } finally {
      g.addEventListener = prevAdd
      g.removeEventListener = prevRem
      g.dispatchEvent = prevDisp
    }
  })

  it('handles details inside aligned div and keeps details inside HTML table blocks intact', async () => {
    const et = new EventTarget()
    const g = globalThis as any
    const prevAdd = g.addEventListener
    const prevRem = g.removeEventListener
    const prevDisp = g.dispatchEvent
    g.addEventListener = et.addEventListener.bind(et)
    g.removeEventListener = et.removeEventListener.bind(et)
    g.dispatchEvent = et.dispatchEvent.bind(et)
    try {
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
      ].flat()
      const runners = plugins.map((p) => p(ctx))
      await Promise.all(runners.map((r) => r()))

      const parse = ctx.get(parserCtx)

      const alignedDetails = parse('<div align="center">\n<details>\n<summary>居中</summary>\n内容\n</details>\n</div>\n')
      expect(alignedDetails.childCount).toBe(1)
      expect(alignedDetails.child(0).type.name).toBe('html_align')
      expect(alignedDetails.child(0).childCount).toBe(1)
      expect(alignedDetails.child(0).child(0).type.name).toBe('details')

      const tableWithDetails = parse('<table>\n<tr><td><details><summary>表内</summary>内容</details></td></tr>\n</table>\n')
      expect(tableWithDetails.childCount).toBe(1)
      expect(tableWithDetails.child(0).type.name).toBe('html_block')

      const detailsWithTableNoBlank = parse('<details>\n<summary>含表</summary>\n\n<table>\n<tr><td>1</td></tr>\n</table>\n</details>\n')
      expect(detailsWithTableNoBlank.childCount).toBe(1)
      expect(detailsWithTableNoBlank.child(0).type.name).toBe('details')
      expect(detailsWithTableNoBlank.child(0).child(1).type.name).toBe('html_block')
    } finally {
      g.addEventListener = prevAdd
      g.removeEventListener = prevRem
      g.dispatchEvent = prevDisp
    }
  })

  it('tracks collapse and summary edit state across toggles, edits above details, and body collapse', async () => {
    const et = new EventTarget()
    const g = globalThis as any
    const prevAdd = g.addEventListener
    const prevRem = g.removeEventListener
    const prevDisp = g.dispatchEvent
    g.addEventListener = et.addEventListener.bind(et)
    g.removeEventListener = et.removeEventListener.bind(et)
    g.dispatchEvent = et.dispatchEvent.bind(et)
    try {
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
      ].flat()
      const runners = plugins.map((p) => p(ctx))
      await Promise.all(runners.map((r) => r()))

      const parse = ctx.get(parserCtx)
      const pmPlugins = ctx.get(prosePluginsCtx).filter((p) => p.spec.key === detailsKey)
      expect(pmPlugins).toHaveLength(1)

      const doc = parse('第一段\n\n<details>\n<summary>点击查看答案</summary>\n\n答案内容\n\n</details>\n')
      let state = EditorState.create({ doc, plugins: pmPlugins })

      const findDetailsPos = (d: typeof state.doc) => {
        let found = -1
        d.descendants((node, pos) => {
          if (found < 0 && node.type.name === 'details') found = pos
          return found < 0
        })
        return found
      }

      const pos0 = findDetailsPos(state.doc)
      expect(pos0).toBeGreaterThan(0)
      expect(detailsKey.getState(state)!.toggled.has(pos0)).toBe(false)
      expect(detailsKey.getState(state)!.editingSummary).toBeNull()

      // Toggle open
      state = state.apply(state.tr.setMeta(detailsKey, { toggle: pos0 }))
      expect(detailsKey.getState(state)!.toggled.has(pos0)).toBe(true)

      // Insert text in paragraph before details: toggled position maps to new details pos
      state = state.apply(state.tr.insertText('新增前缀', 1))
      const pos1 = findDetailsPos(state.doc)
      expect(pos1).toBe(pos0 + 4)
      expect(detailsKey.getState(state)!.toggled.has(pos1)).toBe(true)
      expect(detailsKey.getState(state)!.toggled.has(pos0)).toBe(false)

      // Toggle closed at mapped pos while selection moves out of body: does not lock into editingSummary
      const detailsNode = state.doc.nodeAt(pos1)!
      const summaryEnd = pos1 + 1 + detailsNode.firstChild!.nodeSize
      state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, summaryEnd + 2)))
      state = state.apply(
        state.tr
          .setSelection(TextSelection.create(state.doc, summaryEnd - 1))
          .setMeta(detailsKey, { toggle: pos1 }),
      )
      expect(detailsKey.getState(state)!.toggled.has(pos1)).toBe(false)
      expect(detailsKey.getState(state)!.editingSummary).toBeNull()

      // Explicitly entering summary edit mode sets editingSummary and Escape/blur clears it
      state = state.apply(
        state.tr
          .setSelection(TextSelection.create(state.doc, summaryEnd - 1))
          .setMeta(detailsKey, { editSummary: pos1 }),
      )
      expect(detailsKey.getState(state)!.editingSummary).toBe(pos1)

      state = state.apply(state.tr.setMeta(detailsKey, { editSummary: null }))
      expect(detailsKey.getState(state)!.editingSummary).toBeNull()
    } finally {
      g.addEventListener = prevAdd
      g.removeEventListener = prevRem
      g.dispatchEvent = prevDisp
    }
  })
})
