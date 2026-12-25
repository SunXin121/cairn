import { describe, expect, it } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkStringify from 'remark-stringify'
import { Clock, Container, Ctx } from '@milkdown/ctx'
import { commands, config, editorState, init, keymap, parser, parserCtx, pasteRule, schema, serializer, serializerCtx } from '@milkdown/core'
import { commonmark } from '@milkdown/preset-commonmark'
import { gfm } from '@milkdown/preset-gfm'
import { detailsPlugins } from './details'
import { htmlCompatPlugins, remarkHtmlCompat, sanitizeStyle } from './htmlCompat'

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

function makeProcessor() {
  return unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(() => (tree: any) => {
      wrapBlockHtmlLikeMilkdown(tree)
    })
    .use(remarkHtmlCompat)
    .use(remarkStringify)
}

async function createMilkdownHarness() {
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
  ].flat()
  const runners = plugins.map((p) => p(ctx))
  await Promise.all(runners.map((r) => r()))

  return {
    parse: ctx.get(parserCtx),
    serialize: ctx.get(serializerCtx),
    cleanup: () => {
      g.addEventListener = prevAdd
      g.removeEventListener = prevRem
      g.dispatchEvent = prevDisp
    },
  }
}

describe('sanitizeStyle', () => {
  it('keeps safe inline CSS properties and strips dangerous values', () => {
    expect(sanitizeStyle('color: #e11d48; background-color: #fef2f2; position: fixed; background-image: url(https://evil.com/x)')).toBe(
      'color: #e11d48; background-color: #fef2f2',
    )
    expect(sanitizeStyle('color: expression(alert(1)); font-weight: 600')).toBe('font-weight: 600')
    expect(sanitizeStyle('display: fixed; text-align: center', true)).toBe('text-align: center')
  })
})

describe('htmlCompat remark plugin', () => {
  it('converts and round-trips editable inline HTML marks', () => {
    const proc = makeProcessor()
    const md =
      '按 <kbd>Ctrl</kbd> + <kbd>C</kbd>，<mark>高亮</mark>、<u>下划线</u>、<ins>插入</ins>、H<sub>2</sub>O、2<sup>10</sup>、<small>注</small>。\n'
    const ast = proc.runSync(proc.parse(md)) as any
    const kids = ast.children[0].children
    expect(kids.some((n: any) => n.type === 'htmlKbd')).toBe(true)
    expect(kids.some((n: any) => n.type === 'htmlMark')).toBe(true)
    expect(kids.some((n: any) => n.type === 'htmlUnderline' && n.tag === 'u')).toBe(true)
    expect(kids.some((n: any) => n.type === 'htmlUnderline' && n.tag === 'ins')).toBe(true)
    expect(kids.some((n: any) => n.type === 'htmlSub')).toBe(true)
    expect(kids.some((n: any) => n.type === 'htmlSup')).toBe(true)
    expect(kids.some((n: any) => n.type === 'htmlSmall')).toBe(true)
    expect(proc.stringify(ast)).toBe(md)
  })

  it('normalizes <span style> and <font color> into editable htmlStyle marks', () => {
    const proc = makeProcessor()
    const md = '这是 <span style="color: #e11d48; background-color: #fef2f2">红字</span> 和 <font color="blue" size="4">蓝字</font>。\n'
    const ast = proc.runSync(proc.parse(md)) as any
    expect(proc.stringify(ast)).toBe(
      '这是 <span style="color: #e11d48; background-color: #fef2f2">红字</span> 和 <span style="color: blue; font-size: 1.125em">蓝字</span>。\n',
    )
  })

  it('converts bare native inline tags and standalone <hr/> into Markdown equivalents', () => {
    const proc = makeProcessor()
    const md = '<b>粗体</b>、<em>斜体</em>、<del>删除</del>、<code>code</code>、<a href="https://example.com">链接</a>\n\n<hr/>\n'
    const ast = proc.runSync(proc.parse(md)) as any
    expect(ast.children[1].type).toBe('thematicBreak')
    expect(proc.stringify(ast)).toBe('**粗体**、*斜体*、~~删除~~、`code`、[链接](https://example.com)\n\n***\n')
  })

  it('blocks javascript: URLs on <a> tags', () => {
    const proc = makeProcessor()
    const ast = proc.runSync(proc.parse('<a href="javascript:alert(1)">bad</a>')) as any
    expect(ast.children[0].children.some((n: any) => n.type === 'link')).toBe(false)
  })

  it('pairs complex inline HTML (<ruby>, <abbr>, <a href><img/></a>) into single html nodes and preserves <br> in tables', () => {
    const proc = makeProcessor()
    const rubyAst = proc.runSync(proc.parse('<ruby>青<rt>qīng</rt></ruby> 和 <abbr title="Markdown">MD</abbr>')) as any
    expect(rubyAst.children[0].children).toEqual([
      { type: 'html', value: '<ruby>青<rt>qīng</rt></ruby>' },
      expect.objectContaining({ type: 'text', value: ' 和 ' }),
      { type: 'html', value: '<abbr title="Markdown">MD</abbr>' },
    ])

    const tableMd = '| 列1 | 列2 |\n| --- | --- |\n| 第一行<br>第二行 | B |\n'
    const tableAst = proc.runSync(proc.parse(tableMd)) as any
    const cellKids = tableAst.children[0].children[1].children[0].children
    expect(cellKids[1]).toMatchObject({ type: 'html', value: '<br>' })
    expect(proc.stringify(tableAst)).toContain('第一行<br>第二行')
  })

  it('converts and round-trips aligned blocks (<div align>, <center>, <p align>, <h1 align>)', () => {
    const proc = makeProcessor()

    const h1 = '<h1 align="center">青简 Qingjian</h1>\n'
    const h1Ast = proc.runSync(proc.parse(h1)) as any
    expect(h1Ast.children[0]).toMatchObject({ type: 'htmlAlign', align: 'center', tag: 'h1' })
    expect(proc.stringify(h1Ast)).toBe(h1)

    const p = '<p align="center">个人自托管知识库</p>\n'
    const pAst = proc.runSync(proc.parse(p)) as any
    expect(pAst.children[0]).toMatchObject({ type: 'htmlAlign', align: 'center', tag: 'p' })
    expect(proc.stringify(pAst)).toBe(p)

    const div = '<div align="center">\n\n### 标题\n\n一些 **加粗** 文本\n\n</div>\n'
    const divAst = proc.runSync(proc.parse(div)) as any
    expect(divAst.children[0]).toMatchObject({ type: 'htmlAlign', align: 'center', tag: 'div' })
    expect(divAst.children[0].children[0]).toMatchObject({ type: 'heading', depth: 3 })
    expect(proc.stringify(divAst)).toBe(div)

    const center = '<center>\n\n居中段落\n\n</center>\n'
    const centerAst = proc.runSync(proc.parse(center)) as any
    expect(centerAst.children[0]).toMatchObject({ type: 'htmlAlign', align: 'center', tag: 'center' })
    expect(proc.stringify(centerAst)).toBe(center)
  })

  it('turns HTML <table>, <figure>, <video> and comments into lossless htmlBlock nodes', () => {
    const proc = makeProcessor()
    const table = '<table>\n  <tr><th colspan="2">合并表头</th></tr>\n  <tr><td>A</td><td>B</td></tr>\n</table>\n'
    const tAst = proc.runSync(proc.parse(table)) as any
    expect(tAst.children[0]).toEqual({ type: 'htmlBlock', value: table.trim() })
    expect(proc.stringify(tAst)).toBe(table)

    const figure = '<figure>\n  <img src="https://example.com/a.png" alt="demo" />\n  <figcaption>图 1</figcaption>\n</figure>\n'
    const fAst = proc.runSync(proc.parse(figure)) as any
    expect(fAst.children[0].type).toBe('htmlBlock')
    expect(proc.stringify(fAst)).toBe(figure)

    const video = '<video src="demo.mp4" controls width="400"></video>\n'
    const vAst = proc.runSync(proc.parse(video)) as any
    expect(vAst.children[0]).toEqual({ type: 'htmlBlock', value: video.trim() })
    expect(proc.stringify(vAst)).toBe(video)

    const comment = '<!-- 内部备注 -->\n'
    const cAst = proc.runSync(proc.parse(comment)) as any
    expect(cAst.children[0]).toEqual({ type: 'htmlBlock', value: '<!-- 内部备注 -->' })
    expect(proc.stringify(cAst)).toBe(comment)
  })

  it('round-trips through Milkdown schema, parser and serializer (including nested marks and details)', async () => {
    const { parse, serialize, cleanup } = await createMilkdownHarness()
    try {
      const md = [
        '<div align="center">',
        '',
        '### 居中标题',
        '',
        '按 <kbd>Ctrl</kbd>+<kbd>S</kbd> 保存，<mark>**重要**内容</mark> 与 H<sub>2</sub>O / 2<sup>10</sup> 和 <span style="color: #e11d48">红色提示</span>。',
        '',
        '</div>',
        '',
        '<details>',
        '<summary>查看 <u>HTML 表格</u></summary>',
        '',
        '<table>',
        '  <tr><th colspan="2">合并列</th></tr>',
        '  <tr><td>1</td><td>2</td></tr>',
        '</table>',
        '',
        '</details>',
        '',
        '<!-- 隐藏注释 -->',
        '',
      ].join('\n')

      const doc = parse(md)
      expect(doc.child(0).type.name).toBe('html_align')
      expect(doc.child(1).type.name).toBe('details')
      expect(doc.child(1).child(1).type.name).toBe('html_block')
      expect(doc.child(2).type.name).toBe('html_block')
      const out = serialize(doc)
      expect(out).toContain('<div align="center">')
      expect(out).toContain('<kbd>Ctrl</kbd>+<kbd>S</kbd>')
      expect(out).toContain('H<sub>2</sub>O / 2<sup>10</sup>')
      expect(out).toContain('<span style="color: #e11d48">红色提示</span>')
      expect(out).toContain('<summary>查看 <u>HTML 表格</u></summary>')
      expect(out).toContain('<tr><th colspan="2">合并列</th></tr>')
      expect(out).toContain('<!-- 隐藏注释 -->')
      // Semantically identical and idempotent across round-trips
      expect(parse(out).eq(doc)).toBe(true)
      expect(serialize(parse(out))).toBe(out)
    } finally {
      cleanup()
    }
  })
})
