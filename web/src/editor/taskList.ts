// Interactive GFM task-list checkboxes (`- [ ]` / `- [x]`) for headless Milkdown.
// Replaces Crepe's Vue-based list-item block view with lightweight ProseMirror decorations.

import type { Node as PMNode } from '@milkdown/prose/model'
import { Plugin, PluginKey } from '@milkdown/prose/state'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view'
import { $prose } from '@milkdown/utils'

const taskListKey = new PluginKey<DecorationSet>('qj-task-list')

function buildTaskDecorations(doc: PMNode): DecorationSet {
  const decos: Decoration[] = []
  doc.descendants((node, pos) => {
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
  return DecorationSet.create(doc, decos)
}

export const taskListPlugin = $prose(
  () =>
    new Plugin<DecorationSet>({
      key: taskListKey,
      state: {
        init: (_, state) => buildTaskDecorations(state.doc),
        apply(tr, prev, _oldState, newState) {
          if (!tr.docChanged) return prev
          return buildTaskDecorations(newState.doc)
        },
      },
      props: {
        decorations(state) {
          return taskListKey.getState(state)
        },
      },
    }),
)
