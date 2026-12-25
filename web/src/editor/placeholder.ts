// Block-level placeholder decoration for empty editable paragraphs in headless Milkdown.

import { Plugin, PluginKey } from '@milkdown/prose/state'
import { Decoration, DecorationSet } from '@milkdown/prose/view'
import { $prose } from '@milkdown/utils'

const placeholderKey = new PluginKey('qj-placeholder')
const PLACEHOLDER_TEXT = '输入 / 唤起菜单，支持 Markdown 语法'

export const placeholderPlugin = $prose(
  () =>
    new Plugin({
      key: placeholderKey,
      props: {
        decorations(state) {
          const { doc, selection } = state
          if (!selection.empty) return DecorationSet.empty
          const { $from } = selection
          const parent = $from.parent
          if (parent.type.name !== 'paragraph' || parent.content.size > 0) return DecorationSet.empty
          // Skip placeholders inside table cells or nested tight list items unless top-level
          for (let d = $from.depth - 1; d > 0; d--) {
            const anc = $from.node(d).type.name
            if (anc === 'table_cell' || anc === 'table_header') return DecorationSet.empty
          }
          const pos = $from.before()
          return DecorationSet.create(doc, [
            Decoration.node(pos, pos + parent.nodeSize, {
              class: 'qj-empty-block',
              'data-placeholder': PLACEHOLDER_TEXT,
            }),
          ])
        },
      },
    }),
)
