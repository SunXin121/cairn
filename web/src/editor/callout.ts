// Callout (提示块) and fold (折叠块) blocks.
//
// They are stored as plain blockquotes using the Obsidian / GitHub "alert" syntax, so the
// markdown stays portable:
//
//   > [!INFO]            > [!FOLD]- 标题
//   >                    >
//   > 内容                > 折叠的内容
//
// Rendering is purely a decoration layer on top of the blockquote node: the marker is
// hidden unless the cursor is in the title line, and a `-` / `+` suffix (or the FOLD
// type) makes the block collapsible. Collapse state is per-view and never saved.

import type { Ctx } from '@milkdown/kit/ctx'
import { commandsCtx, editorViewCtx } from '@milkdown/kit/core'
import { clearTextInCurrentBlockCommand } from '@milkdown/kit/preset/commonmark'
import type { Node as PMNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey, Selection, TextSelection } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'

export type CalloutStyle = 'info' | 'warn' | 'success' | 'error' | 'fold'

const STYLE_OF: Record<string, CalloutStyle> = {}
const alias = (style: CalloutStyle, ...names: string[]) => names.forEach((n) => (STYLE_OF[n] = style))
alias('info', 'INFO', 'NOTE', 'ABSTRACT', 'SUMMARY', 'TLDR', 'TODO', 'QUESTION', 'HELP', 'FAQ', 'IMPORTANT', 'EXAMPLE', 'QUOTE', 'CITE')
alias('warn', 'WARN', 'WARNING', 'ATTENTION')
alias('success', 'SUCCESS', 'TIP', 'HINT', 'CHECK', 'DONE')
alias('error', 'ERROR', 'DANGER', 'CAUTION', 'FAILURE', 'FAIL', 'MISSING', 'BUG')
alias('fold', 'FOLD', 'DETAILS', 'COLLAPSE')

export const CALLOUT_LABEL: Record<CalloutStyle, string> = {
  info: '信息',
  warn: '警告',
  success: '成功',
  error: '错误',
  fold: '折叠块',
}

const ICON: Record<CalloutStyle, string> = {
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  success: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  fold: '',
}

const MARKER = /^\[!([A-Za-z]+)\]([+-]?)[ \t]*/

interface Parsed {
  style: CalloutStyle
  markerLen: number
  foldable: boolean
  collapsedByDefault: boolean
  hasTitle: boolean
  /** Length of the first line inside the first paragraph when followed by a hardbreak, or null. */
  firstLineLen: number | null
}

function parseCallout(node: PMNode): Parsed | null {
  const first = node.firstChild
  if (!first || first.type.name !== 'paragraph') return null
  let firstLineText = ''
  let firstLineLen: number | null = null
  let offset = 0
  for (let i = 0; i < first.childCount; i++) {
    const ch = first.child(i)
    if (ch.type.name === 'hardbreak') {
      firstLineLen = offset
      break
    }
    firstLineText += ch.textContent
    offset += ch.nodeSize
  }
  const m = MARKER.exec(firstLineText)
  if (!m) return null
  // the marker must be plain text at the start of the paragraph
  const lead = first.firstChild
  if (!lead?.isText || !lead.text!.startsWith(m[0].trimEnd())) return null
  const style = STYLE_OF[m[1].toUpperCase()] ?? 'info'
  const foldable = style === 'fold' || m[2] !== ''
  return {
    style,
    markerLen: m[0].length,
    foldable,
    collapsedByDefault: foldable && m[2] !== '+',
    hasTitle: firstLineText.length > m[0].length,
    firstLineLen,
  }
}

interface CalloutState {
  /** positions (blockquote start) whose collapse state differs from its default */
  toggled: Set<number>
  /** position (blockquote start) of a foldable callout whose title is being edited, or null */
  editingTitle: number | null
  decos: DecorationSet
}

type CalloutMeta = { toggle?: number; editTitle?: number | null }

export const calloutKey = new PluginKey<CalloutState>('ink-callout')

function eventTargetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target
  if (target instanceof Node) return target.parentElement
  return null
}

function isCalloutCollapsed(p: Parsed, pos: number, toggled: Set<number>): boolean {
  return p.foldable && p.collapsedByDefault !== toggled.has(pos)
}

function findEnclosingCallout($pos: ReturnType<PMNode['resolve']>): { node: PMNode; pos: number; depth: number; parsed: Parsed } | null {
  for (let d = $pos.depth; d > 0; d--) {
    const n = $pos.node(d)
    if (n.type.name !== 'blockquote') continue
    const parsed = parseCallout(n)
    if (parsed) return { node: n, pos: $pos.before(d), depth: d, parsed }
  }
  return null
}

function resolveCalloutFromWidget(view: EditorView, getPos: () => number | undefined): number | null {
  const widgetPos = getPos()
  if (widgetPos === undefined) return null
  const enc = findEnclosingCallout(view.state.doc.resolve(widgetPos))
  return enc ? enc.pos : null
}

function resolveCalloutFromTitleDom(view: EditorView, titleEl: HTMLElement): { pos: number; parsed: Parsed } | null {
  if (!view.dom.contains(titleEl)) return null
  try {
    const pos = view.posAtDOM(titleEl, 0)
    const enc = findEnclosingCallout(view.state.doc.resolve(pos))
    return enc ? { pos: enc.pos, parsed: enc.parsed } : null
  } catch {
    return null
  }
}

function selectionFoldableTitlePos(sel: Selection): number | null {
  const { $from } = sel
  if ($from.parent.type.name !== 'paragraph' || $from.depth < 2) return null
  const parent = $from.node($from.depth - 1)
  if (parent.type.name !== 'blockquote' || $from.index($from.depth - 1) !== 0) return null
  const parsed = parseCallout(parent)
  if (!parsed?.foldable) return null
  return $from.before($from.depth - 1)
}

function expandForSelection(sel: Selection, toggled: Set<number>): Set<number> {
  const $pos = sel.$from
  let next = toggled
  for (let d = $pos.depth; d > 0; d--) {
    const n = $pos.node(d)
    if (n.type.name !== 'blockquote') continue
    const parsed = parseCallout(n)
    if (!parsed?.foldable) continue
    const pos = $pos.before(d)
    const titleEnd = pos + 1 + n.firstChild!.nodeSize
    if (sel.from >= titleEnd && isCalloutCollapsed(parsed, pos, next)) {
      if (next === toggled) next = new Set(toggled)
      if (next.has(pos)) next.delete(pos)
      else next.add(pos)
    }
  }
  return next
}

function toggleCallout(view: EditorView, pos: number) {
  const { state } = view
  const node = state.doc.nodeAt(pos)
  if (!node || node.type.name !== 'blockquote') return
  const parsed = parseCallout(node)
  if (!parsed?.foldable) return
  const prev = calloutKey.getState(state)
  const collapsing = prev ? !isCalloutCollapsed(parsed, pos, prev.toggled) : !parsed.collapsedByDefault
  let tr = state.tr.setMeta(calloutKey, { toggle: pos } as CalloutMeta)
  if (collapsing && view.editable) {
    const titleEnd = pos + 1 + node.firstChild!.nodeSize
    const bqEnd = pos + node.nodeSize
    const { from, to } = state.selection
    if (to > titleEnd && from < bqEnd) {
      tr = tr.setSelection(TextSelection.create(state.doc, titleEnd - 1))
    }
    const active = document.activeElement as HTMLElement | null
    const bqDom = view.nodeDOM(pos) as HTMLElement | null
    if (active && bqDom?.contains(active) && !active.closest('.ink-callout-title')) {
      active.blur()
    }
  }
  view.dispatch(tr)
}

function focusCalloutTitleForEdit(view: EditorView, pos: number) {
  if (!view.editable) return
  const { state } = view
  const node = state.doc.nodeAt(pos)
  if (!node || node.type.name !== 'blockquote') return
  const parsed = parseCallout(node)
  if (!parsed?.foldable) return
  const titlePos = pos + 1
  const endOffset = parsed.firstLineLen !== null ? titlePos + 1 + parsed.firstLineLen : titlePos + node.firstChild!.nodeSize - 1
  const tr = state.tr
    .setSelection(TextSelection.create(state.doc, endOffset))
    .setMeta(calloutKey, { editTitle: pos } as CalloutMeta)
  view.dispatch(tr)
  view.focus()
}

function headWidget(p: Parsed) {
  return (view: EditorView, getPos: () => number | undefined) => {
    const el = document.createElement('span')
    el.className = 'ink-callout-head'
    el.contentEditable = 'false'
    if (p.foldable) {
      const initialPos = resolveCalloutFromWidget(view, getPos)
      const initialToggled = calloutKey.getState(view.state)?.toggled ?? new Set<number>()
      const collapsed = initialPos !== null ? isCalloutCollapsed(p, initialPos, initialToggled) : p.collapsedByDefault

      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'ink-callout-toggle'
      btn.title = collapsed ? '展开' : '收起'
      btn.setAttribute('aria-expanded', String(!collapsed))
      btn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>'
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
      })
      btn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        const pos = resolveCalloutFromWidget(view, getPos)
        if (pos !== null) toggleCallout(view, pos)
      })
      el.appendChild(btn)
    }
    if (ICON[p.style]) {
      const icon = document.createElement('span')
      icon.className = 'ink-callout-icon'
      icon.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICON[p.style]}</svg>`
      el.appendChild(icon)
    }
    if (!p.hasTitle) {
      const label = document.createElement('span')
      label.className = 'ink-callout-label'
      label.textContent = CALLOUT_LABEL[p.style]
      if (p.foldable) {
        label.addEventListener('mousedown', (e) => {
          e.preventDefault()
          e.stopPropagation()
        })
        label.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          const pos = resolveCalloutFromWidget(view, getPos)
          if (pos !== null) toggleCallout(view, pos)
        })
      }
      el.appendChild(label)
    }
    if (p.foldable) {
      const editBtn = document.createElement('button')
      editBtn.type = 'button'
      editBtn.className = 'ink-callout-edit'
      editBtn.title = '编辑标题'
      editBtn.setAttribute('aria-label', '编辑标题')
      editBtn.innerHTML =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 113 3L7 19l-4 1 1-4z"/></svg>'
      editBtn.addEventListener('mousedown', (e) => {
        e.preventDefault()
        e.stopPropagation()
      })
      editBtn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        const pos = resolveCalloutFromWidget(view, getPos)
        if (pos !== null) focusCalloutTitleForEdit(view, pos)
      })
      el.appendChild(editBtn)
    }
    return el
  }
}

/** Decorations of the callouts inside [from, to) (whole top-level blocks). */
function blockDecorations(
  doc: PMNode,
  selection: { from: number; to: number },
  toggled: Set<number>,
  editingTitle: number | null,
  from: number,
  to: number,
): Decoration[] {
  const decos: Decoration[] = []
  doc.nodesBetween(from, to, (node: PMNode, pos: number) => {
    if (node.isTextblock || node.type.name === 'code_block') return false
    if (node.type.name !== 'blockquote') return true
    const p = parseCallout(node)
    if (!p) return true
    const collapsed = isCalloutCollapsed(p, pos, toggled)
    const titlePos = pos + 1 // the first paragraph
    const titleEnd = titlePos + node.firstChild!.nodeSize
    const inTitle = selection.from > titlePos && selection.to <= titleEnd
    const editingThisTitle = p.foldable && editingTitle === pos
    const editingMarker = p.foldable ? editingThisTitle && inTitle : inTitle
    const titleClasses = ['ink-callout-title']
    if (!p.hasTitle) titleClasses.push('no-title')
    if (p.firstLineLen !== null) titleClasses.push('has-inline-body')
    if (editingThisTitle) titleClasses.push('is-editing')
    decos.push(
      Decoration.node(pos, pos + node.nodeSize, {
        class: `ink-callout ink-callout-${p.style}` + (p.foldable ? ' ink-foldable' : '') + (collapsed ? ' ink-collapsed' : ''),
      }),
      Decoration.node(titlePos, titleEnd, { class: titleClasses.join(' ') }),
      Decoration.inline(titlePos + 1, titlePos + 1 + p.markerLen, { class: 'ink-callout-marker' + (editingMarker ? ' editing' : '') }),
      Decoration.widget(titlePos + 1, headWidget(p), {
        side: -1,
        ignoreSelection: true,
        stopEvent: (event) => /^(?:mouse|pointer|touch|click|dblclick)/.test(event.type),
        key: `callout-${p.style}-${p.foldable}-${p.hasTitle}`,
      }),
    )
    if (p.firstLineLen !== null && p.hasTitle && p.firstLineLen > p.markerLen) {
      decos.push(
        Decoration.inline(titlePos + 1 + p.markerLen, titlePos + 1 + p.firstLineLen, {
          class: 'ink-callout-title-text',
        }),
      )
    }
    return true // callouts can nest
  })
  return decos
}

/** [from, to) widened to whole top-level blocks. */
function topLevelSpan(doc: PMNode, from: number, to: number): [number, number] {
  const a = doc.resolve(Math.max(0, Math.min(from, doc.content.size)))
  const b = doc.resolve(Math.max(0, Math.min(to, doc.content.size)))
  return [a.depth > 0 ? a.before(1) : a.pos, b.depth > 0 ? b.after(1) : b.pos]
}

// The decorations live in the plugin state and are updated incrementally: rebuilding them
// for the whole document on every keystroke made typing in long documents sluggish. After
// a transaction only the top-level blocks touched by its changes or by the old / new
// selection (the marker shows while the cursor is in the title) are rebuilt.
export const calloutPlugin = $prose(() => {
  let pressedCalloutPos: number | null = null

  return new Plugin<CalloutState>({
    key: calloutKey,
    state: {
      init: (_, state) => ({
        toggled: new Set(),
        editingTitle: null,
        decos: DecorationSet.create(state.doc, blockDecorations(state.doc, state.selection, new Set(), null, 0, state.doc.content.size)),
      }),
      apply(tr, prev, oldState, newState) {
        const doc = newState.doc
        let toggled = prev.toggled
        if (tr.docChanged && toggled.size) {
          toggled = new Set()
          for (const p of prev.toggled) {
            const r = tr.mapping.mapResult(p, 1)
            if (!r.deleted && doc.nodeAt(r.pos)?.type.name === 'blockquote') toggled.add(r.pos)
          }
        }
        let editingTitle = prev.editingTitle
        if (tr.docChanged && editingTitle !== null) {
          const r = tr.mapping.mapResult(editingTitle, 1)
          editingTitle = !r.deleted && doc.nodeAt(r.pos)?.type.name === 'blockquote' ? r.pos : null
        }

        const meta = tr.getMeta(calloutKey) as CalloutMeta | undefined
        if (meta?.toggle !== undefined) {
          toggled = new Set(toggled)
          if (toggled.has(meta.toggle)) toggled.delete(meta.toggle)
          else toggled.add(meta.toggle)
          if (meta.editTitle !== undefined) {
            editingTitle = meta.editTitle
          } else {
            const selTitlePos = selectionFoldableTitlePos(newState.selection)
            if (editingTitle !== null && selTitlePos !== editingTitle) editingTitle = null
          }
          return {
            toggled,
            editingTitle,
            decos: DecorationSet.create(doc, blockDecorations(doc, newState.selection, toggled, editingTitle, 0, doc.content.size)),
          }
        }
        if (meta?.editTitle !== undefined) {
          editingTitle = meta.editTitle
          return {
            toggled,
            editingTitle,
            decos: DecorationSet.create(doc, blockDecorations(doc, newState.selection, toggled, editingTitle, 0, doc.content.size)),
          }
        }

        let editingChanged = false
        if (tr.docChanged || !oldState.selection.eq(newState.selection)) {
          const selTitlePos = selectionFoldableTitlePos(newState.selection)
          if (selTitlePos !== editingTitle) {
            editingTitle = selTitlePos
            editingChanged = true
          }
          const expanded = expandForSelection(newState.selection, toggled)
          if (expanded !== toggled) {
            return {
              toggled: expanded,
              editingTitle,
              decos: DecorationSet.create(doc, blockDecorations(doc, newState.selection, expanded, editingTitle, 0, doc.content.size)),
            }
          }
        }

        if (!tr.docChanged && oldState.selection.eq(newState.selection)) {
          if (editingChanged) {
            return {
              toggled,
              editingTitle,
              decos: DecorationSet.create(doc, blockDecorations(doc, newState.selection, toggled, editingTitle, 0, doc.content.size)),
            }
          }
          return toggled === prev.toggled && editingTitle === prev.editingTitle ? prev : { ...prev, toggled, editingTitle }
        }

        // ranges to rebuild, in the new document's coordinates
        const ranges: [number, number][] = []
        tr.mapping.maps.forEach((map, i) => {
          const rest = tr.mapping.slice(i + 1)
          map.forEach((_os, _oe, ns, ne) => ranges.push([rest.map(ns, -1), rest.map(ne, 1)]))
        })
        const oldSel = oldState.selection
        ranges.push([tr.mapping.map(oldSel.from, -1), tr.mapping.map(oldSel.to, 1)], [newState.selection.from, newState.selection.to])
        if (editingChanged) {
          if (prev.editingTitle !== null) {
            const mapped = tr.mapping.map(prev.editingTitle, 1)
            ranges.push([mapped, mapped])
          }
          if (editingTitle !== null) ranges.push([editingTitle, editingTitle])
        }

        let decos = prev.decos.map(tr.mapping, doc)
        const spans = ranges.map(([a, b]) => topLevelSpan(doc, Math.min(a, b), Math.max(a, b))).sort((x, y) => x[0] - y[0])
        for (let i = 0; i < spans.length; i++) {
          const from = spans[i][0]
          let to = spans[i][1]
          while (i + 1 < spans.length && spans[i + 1][0] <= to) to = Math.max(to, spans[++i][1])
          const stale = decos.find(from, to).filter((d) => d.from >= from && d.to <= to)
          decos = decos.remove(stale).add(doc, blockDecorations(doc, newState.selection, toggled, editingTitle, from, to))
        }
        return { toggled, editingTitle, decos }
      },
    },
    view(editorView) {
      const syncToggleAttrs = () => {
        editorView.dom.querySelectorAll<HTMLElement>('blockquote.ink-callout.ink-foldable').forEach((box) => {
          const collapsed = box.classList.contains('ink-collapsed')
          const btn = box.querySelector<HTMLButtonElement>(':scope > .ink-callout-title > .ink-callout-head > .ink-callout-toggle')
          if (!btn) return
          const expanded = String(!collapsed)
          if (btn.getAttribute('aria-expanded') !== expanded) btn.setAttribute('aria-expanded', expanded)
          const title = collapsed ? '展开' : '收起'
          if (btn.title !== title) btn.title = title
        })
      }
      syncToggleAttrs()
      return {
        update(view, prevState) {
          if (calloutKey.getState(view.state) !== calloutKey.getState(prevState)) syncToggleAttrs()
        },
      }
    },
    props: {
      decorations: (state) => calloutKey.getState(state)?.decos,
      handleDOMEvents: {
        mousedown(view, event) {
          pressedCalloutPos = null
          if (event.button !== 0) return false
          const target = eventTargetElement(event.target)
          if (target?.closest('a[href], .ink-callout-head')) return false
          const titleEl = target?.closest('.ink-callout-title') as HTMLElement | null
          if (!titleEl) return false
          const resolved = resolveCalloutFromTitleDom(view, titleEl)
          if (!resolved?.parsed.foldable) return false
          const pluginState = calloutKey.getState(view.state)
          if (view.editable && view.hasFocus() && pluginState?.editingTitle === resolved.pos) return false
          pressedCalloutPos = resolved.pos
          event.preventDefault()
          return true
        },
        click(view, event) {
          const pressed = pressedCalloutPos
          pressedCalloutPos = null
          const target = eventTargetElement(event.target)
          if (target?.closest('a[href], .ink-callout-head')) return false
          const titleEl = target?.closest('.ink-callout-title') as HTMLElement | null
          if (!titleEl) return false
          const resolved = resolveCalloutFromTitleDom(view, titleEl)
          if (!resolved?.parsed.foldable) return false
          const pluginState = calloutKey.getState(view.state)
          if (view.editable && view.hasFocus() && pluginState?.editingTitle === resolved.pos) return false
          if (pressed !== null) {
            if (pressed !== resolved.pos) return false
          } else if (!view.state.selection.empty) {
            return false
          }
          event.preventDefault()
          toggleCallout(view, resolved.pos)
          return true
        },
        blur(view) {
          pressedCalloutPos = null
          const pluginState = calloutKey.getState(view.state)
          if (pluginState?.editingTitle !== null) {
            view.dispatch(view.state.tr.setMeta(calloutKey, { editTitle: null } as CalloutMeta))
          }
          return false
        },
      },
      handleKeyDown(view, event) {
        if (!view.editable || event.key !== 'Escape') return false
        const pluginState = calloutKey.getState(view.state)
        if (pluginState?.editingTitle === null) return false
        event.preventDefault()
        view.dispatch(view.state.tr.setMeta(calloutKey, { editTitle: null } as CalloutMeta))
        return true
      },
    },
  })
})

/** Slash-menu action: replace the current empty block with a callout / fold block. */
export function insertCallout(ctx: Ctx, type: 'INFO' | 'WARNING' | 'SUCCESS' | 'ERROR' | 'FOLD') {
  ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key)
  const view = ctx.get(editorViewCtx)
  const { state } = view
  const { schema } = state
  const { $from } = state.selection
  const fold = type === 'FOLD'
  const marker = fold ? '[!FOLD]- ' : `[!${type}]`
  const title = fold ? '折叠标题' : ''
  const bq = schema.nodes.blockquote.create(null, [
    schema.nodes.paragraph.create(null, schema.text(marker + title)),
    schema.nodes.paragraph.create(),
  ])
  const start = $from.before()
  const tr = state.tr.replaceWith(start, $from.after(), bq)
  if (fold) {
    // select the placeholder title and keep the new block expanded while editing
    const from = start + 2 + marker.length
    tr.setSelection(TextSelection.create(tr.doc, from, from + title.length))
    tr.setMeta(calloutKey, { toggle: start, editTitle: start } as CalloutMeta)
  } else {
    tr.setSelection(TextSelection.create(tr.doc, start + 1 + bq.child(0).nodeSize + 1))
  }
  view.dispatch(tr.scrollIntoView())
  view.focus()
}

/** remark escapes the leading `[` of callout markers; undo that so the markdown stays readable. */
export function normalizeCalloutMarkdown(md: string) {
  return md.replace(/^((?:>[ \t]?)+)\\\[!([A-Za-z]+)\]/gm, '$1[!$2]')
}
