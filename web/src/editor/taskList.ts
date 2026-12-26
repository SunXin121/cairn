// Interactive GFM task-list checkboxes (`- [ ]` / `- [x]`) for headless Milkdown.
// Updates decorations incrementally on touched top-level blocks (`O(1)` per keystroke instead
// of walking the entire ProseMirror document via `doc.descendants` on every character typed).

import type { Node as PMNode } from '@milkdown/prose/model'
import { Plugin, PluginKey } from '@milkdown/prose/state'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view'
import { $prose } from '@milkdown/utils'

const taskListKey = new PluginKey<DecorationSet>('qj-task-list')

function taskDecorationsInRange(doc: PMNode, from: number, to: number): Decoration[] {
  const decos: Decoration[] = []
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isTextblock || node.type.name === 'code_block') return false
    if (node.type.name === 'list_item' && typeof node.attrs.checked === 'boolean') {
      const checked = Boolean(node.attrs.checked)
      decos.push(
        Decoration.node(pos, pos + node.nodeSize, {
          class: 'qj-task-item' + (checked ? ' is-checked' : ''),
          'data-item-type': 'task',
          'data-checked': String(checked),
        }),
        Decoration.widget(
          pos + 1,
          (view: EditorView, getPos: () => number | undefined) => {
            const box = document.createElement('span')
            box.className = 'qj-task-box'
            box.contentEditable = 'false'
            const input = document.createElement('input')
            input.type = 'checkbox'
            input.checked = checked
            input.disabled = !view.editable
            input.tabIndex = -1
            input.setAttribute('aria-label', checked ? '已完成任务' : '待办任务')
            input.addEventListener('mousedown', (e) => {
              e.preventDefault()
              e.stopPropagation()
            })
            input.addEventListener('click', (e) => {
              e.preventDefault()
              e.stopPropagation()
              if (!view.editable) return
              const widgetPos = getPos()
              if (widgetPos === undefined) return
              const itemPos = widgetPos - 1
              const itemNode = view.state.doc.nodeAt(itemPos)
              if (!itemNode || itemNode.type.name !== 'list_item') return
              const nextChecked = !itemNode.attrs.checked
              view.dispatch(
                view.state.tr.setNodeMarkup(itemPos, undefined, {
                  ...itemNode.attrs,
                  checked: nextChecked,
                }),
              )
            })
            box.appendChild(input)
            return box
          },
          {
            side: -1,
            ignoreSelection: true,
            key: `task-${checked}`,
          },
        ),
      )
    }
    return true
  })
  return decos
}

function topLevelSpan(doc: PMNode, from: number, to: number): [number, number] {
  const a = doc.resolve(Math.max(0, Math.min(from, doc.content.size)))
  const b = doc.resolve(Math.max(0, Math.min(to, doc.content.size)))
  return [a.depth > 0 ? a.before(1) : a.pos, b.depth > 0 ? b.after(1) : b.pos]
}

export const taskListPlugin = $prose(
  () =>
    new Plugin<DecorationSet>({
      key: taskListKey,
      state: {
        init: (_, state) =>
          DecorationSet.create(state.doc, taskDecorationsInRange(state.doc, 0, state.doc.content.size)),
        apply(tr, prev, _oldState, newState) {
          if (!tr.docChanged) return prev
          const doc = newState.doc
          const ranges: [number, number][] = []
          tr.mapping.maps.forEach((map, i) => {
            const rest = tr.mapping.slice(i + 1)
            map.forEach((_os, _oe, ns, ne) => ranges.push([rest.map(ns, -1), rest.map(ne, 1)]))
          })
          if (ranges.length === 0) return prev.map(tr.mapping, doc)

          let decos = prev.map(tr.mapping, doc)
          const spans = ranges
            .map(([a, b]) => topLevelSpan(doc, Math.min(a, b), Math.max(a, b)))
            .sort((x, y) => x[0] - y[0])
          for (let i = 0; i < spans.length; i++) {
            const from = spans[i][0]
            let to = spans[i][1]
            while (i + 1 < spans.length && spans[i + 1][0] <= to) to = Math.max(to, spans[++i][1])
            const stale = decos.find(from, to).filter((d) => d.from >= from && d.to <= to)
            decos = decos.remove(stale).add(doc, taskDecorationsInRange(doc, from, to))
          }
          return decos
        },
      },
      props: {
        decorations(state) {
          return taskListKey.getState(state)
        },
      },
    }),
)
