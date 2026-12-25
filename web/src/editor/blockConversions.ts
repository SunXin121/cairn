// Shared block conversion & file insertion helpers for Editor, SlashMenu, BubbleToolbar, and BlockHandle.

import { lift, setBlockType, wrapIn } from '@milkdown/prose/commands'
import type { Node as PMNode } from '@milkdown/prose/model'
import { wrapInList } from '@milkdown/prose/schema-list'
import { TextSelection } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'
import { uploadFile } from '../api'
import { openMenu, toast } from '../components/dialog'

export type TurnTarget =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'quote'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'code'
  | 'callout-INFO'
  | 'callout-WARNING'
  | 'callout-SUCCESS'
  | 'callout-ERROR'
  | 'callout-FOLD'

export function convertBlock(view: EditorView, target: TurnTarget) {
  const { schema } = view.state
  const liftOutOfQuote = () => {
    for (let guard = 0; guard < 3; guard++) {
      const { $from } = view.state.selection
      let inQuote = false
      for (let d = $from.depth; d > 0; d--) {
        if ($from.node(d).type.name === 'blockquote') inQuote = true
      }
      if (!inQuote || !lift(view.state, view.dispatch)) break
    }
  }

  if (target === 'paragraph') {
    liftOutOfQuote()
    if (schema.nodes.paragraph) setBlockType(schema.nodes.paragraph)(view.state, view.dispatch)
  } else if (/^h[1-6]$/.test(target)) {
    liftOutOfQuote()
    const level = Number(target.slice(1))
    const cur = view.state.selection.$from.parent
    if (cur.type.name === 'heading' && cur.attrs.level === level && schema.nodes.paragraph) {
      setBlockType(schema.nodes.paragraph)(view.state, view.dispatch)
    } else if (schema.nodes.heading) {
      setBlockType(schema.nodes.heading, { level })(view.state, view.dispatch)
    }
  } else if (target === 'quote') {
    if (schema.nodes.blockquote) wrapIn(schema.nodes.blockquote)(view.state, view.dispatch)
  } else if (target === 'bullet') {
    if (schema.nodes.bullet_list) wrapInList(schema.nodes.bullet_list)(view.state, view.dispatch)
  } else if (target === 'ordered') {
    if (schema.nodes.ordered_list) wrapInList(schema.nodes.ordered_list)(view.state, view.dispatch)
  } else if (target === 'task') {
    if (schema.nodes.bullet_list) wrapInList(schema.nodes.bullet_list)(view.state, view.dispatch)
    const { state } = view
    const { from, to } = state.selection
    let changed = false
    const tr = state.tr
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.type.name === 'list_item' && 'checked' in node.attrs && node.attrs.checked === null) {
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: false })
        changed = true
      }
    })
    if (changed) view.dispatch(tr)
  } else if (target === 'code') {
    const { state } = view
    const { $from, $to } = state.selection
    if ($from.depth >= 1 && schema.nodes.code_block) {
      const start = $from.before(1)
      const end = $to.after(1)
      const text = state.doc.textBetween(start, end, '\n')
      const node = schema.nodes.code_block.create({ language: '' }, text ? schema.text(text) : undefined)
      const tr = state.tr.replaceWith(start, end, node)
      tr.setSelection(TextSelection.create(tr.doc, start + 1))
      view.dispatch(tr.scrollIntoView())
    }
  } else if (target.startsWith('callout-')) {
    const kind = target.slice('callout-'.length)
    const { state } = view
    const { $from, $to } = state.selection
    if ($from.depth >= 1 && schema.nodes.blockquote && schema.nodes.paragraph) {
      const start = $from.before(1)
      const end = $to.after(1)
      const rawText = state.doc
        .textBetween(start, end, '\n')
        .replace(/^\[![A-Za-z]+\][+-]?[ \t]*[^\n]*\n?/, '')
        .trim()
      const header = kind === 'FOLD' ? '[!FOLD]- 折叠说明' : `[!${kind}] `
      const headNode = schema.nodes.paragraph.create(null, schema.text(header))
      const bodyNode = schema.nodes.paragraph.create(null, rawText ? schema.text(rawText) : undefined)
      const bq = schema.nodes.blockquote.create(null, [headNode, bodyNode])
      const tr = state.tr.replaceWith(start, end, bq)
      const cursorAt = rawText ? start + 1 + headNode.nodeSize + 1 + rawText.length : start + 1 + headNode.nodeSize + 1
      tr.setSelection(TextSelection.create(tr.doc, Math.min(cursorAt, tr.doc.content.size)))
      view.dispatch(tr.scrollIntoView())
    }
  }
  view.focus()
}

export function openTurnIntoMenu(view: EditorView, anchorEl?: HTMLElement | null) {
  const c = view.coordsAtPos(view.state.selection.from)
  const anchor = anchorEl ?? { left: c.left, right: c.right, top: c.top, bottom: c.bottom }
  openMenu(
    anchor,
    [
      { label: '正文段落', onClick: () => convertBlock(view, 'paragraph') },
      { label: '一级标题 (H1)', divider: true, onClick: () => convertBlock(view, 'h1') },
      { label: '二级标题 (H2)', onClick: () => convertBlock(view, 'h2') },
      { label: '三级标题 (H3)', onClick: () => convertBlock(view, 'h3') },
      { label: '待办任务列表', divider: true, onClick: () => convertBlock(view, 'task') },
      { label: '无序列表', onClick: () => convertBlock(view, 'bullet') },
      { label: '有序列表', onClick: () => convertBlock(view, 'ordered') },
      { label: '引用块', divider: true, onClick: () => convertBlock(view, 'quote') },
      { label: '代码块', onClick: () => convertBlock(view, 'code') },
      { label: '提示块：信息', divider: true, onClick: () => convertBlock(view, 'callout-INFO') },
      { label: '提示块：警告', onClick: () => convertBlock(view, 'callout-WARNING') },
      { label: '提示块：成功', onClick: () => convertBlock(view, 'callout-SUCCESS') },
      { label: '可折叠块', onClick: () => convertBlock(view, 'callout-FOLD') },
    ],
    { align: 'left', width: 176 },
  )
}

export function pickFiles(accept = '*/*', multiple = true): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.multiple = multiple
    input.style.display = 'none'
    document.body.appendChild(input)
    input.onchange = () => {
      resolve(Array.from(input.files ?? []))
      input.remove()
    }
    input.addEventListener('cancel', () => input.remove())
    input.click()
  })
}

export async function uploadWithToast(file: File) {
  try {
    return await uploadFile(file)
  } catch (e: any) {
    toast(`「${file.name}」上传失败：${e.message}`)
    throw e
  }
}

export async function insertUploadedFiles(view: EditorView, files: File[]) {
  for (const file of files) {
    let att
    try {
      att = await uploadWithToast(file)
    } catch {
      continue
    }
    if (view.isDestroyed) return
    const { state } = view
    const { schema } = state
    const isImage = file.type.startsWith('image/')
    let insertedNode: PMNode
    if (isImage && schema.nodes['image-block']) {
      insertedNode = schema.nodes['image-block'].create({ src: att.url, caption: '', ratio: 1 })
    } else if (isImage && schema.nodes.image) {
      insertedNode = schema.nodes.image.create({ src: att.url, alt: file.name })
    } else if (schema.nodes.paragraph && schema.marks.link) {
      insertedNode = schema.nodes.paragraph.create(null, [
        schema.text(`📎 ${att.name}`, [schema.marks.link.create({ href: att.url })]),
      ])
    } else {
      insertedNode = schema.text(`📎 ${att.name}`)
    }
    const tr = state.tr.replaceSelectionWith(insertedNode, false).scrollIntoView()
    view.dispatch(tr)
    view.focus()
  }
}
