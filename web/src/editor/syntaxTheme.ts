// 0ms CSS-variable syntax highlighting & CodeMirror 6 chrome shared across SourceEditor and
// codeBlockView. Pure static Lezer highlighting & curated language descriptors live in
// `codeHighlight.ts` so read-only pages never pull in `@codemirror/view`.

import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

export {
  codeLanguages,
  findLanguageDescription,
  getCachedHighlightHtml,
  highlightCodeToHtml,
} from './codeHighlight'

export const cairnHighlightStyle = HighlightStyle.define([
  { tag: t.meta, color: 'var(--syn-comment)' },
  { tag: t.link, textDecoration: 'underline', color: 'var(--syn-property)' },
  { tag: t.heading, fontWeight: '600', color: 'var(--syn-heading)' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strong, fontWeight: '600' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], color: 'var(--syn-keyword)' },
  { tag: [t.atom, t.bool, t.url, t.contentSeparator, t.labelName], color: 'var(--syn-atom)' },
  { tag: [t.number, t.integer, t.float, t.literal, t.inserted], color: 'var(--syn-number)' },
  { tag: [t.string, t.deleted, t.character], color: 'var(--syn-string)' },
  { tag: [t.regexp, t.escape, t.special(t.string)], color: 'var(--syn-regexp)' },
  { tag: [t.definition(t.variableName), t.function(t.variableName)], color: 'var(--syn-variable)' },
  { tag: t.local(t.variableName), color: 'var(--syn-variable)' },
  { tag: [t.typeName, t.namespace, t.className, t.tagName], color: 'var(--syn-type)' },
  { tag: [t.special(t.variableName), t.macroName], color: 'var(--syn-type)' },
  { tag: [t.propertyName, t.attributeName, t.definition(t.propertyName)], color: 'var(--syn-property)' },
  { tag: t.comment, color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: t.invalid, color: 'var(--syn-invalid)' },
])

export const cairnSyntaxHighlighting = syntaxHighlighting(cairnHighlightStyle)

export const cairnEditorChrome = EditorView.theme({
  '&': {
    backgroundColor: 'var(--c-code-bg)',
    color: 'var(--c-text)',
  },
  '.cm-content': {
    caretColor: 'var(--c-primary)',
    fontFamily: 'var(--font-mono)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--c-primary)',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--selection) !important',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--c-code-bg)',
    color: 'var(--c-text-3)',
    border: 'none',
  },
  '.cm-activeLine, .cm-activeLineGutter': {
    backgroundColor: 'transparent',
  },
  '&.cm-focused .cm-activeLine': {
    backgroundColor: 'var(--c-hover)',
  },
})
