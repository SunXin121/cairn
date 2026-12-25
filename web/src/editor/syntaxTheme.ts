// 0ms CSS-variable syntax highlighting shared across all CodeMirror 6 blocks, SourceEditor,
// and read-only ShareMarkdownView code blocks. Toggling light <-> dark updates `--syn-*` on
// `:root` in tokens.css with ZERO JS re-mount, ZERO ProseMirror transactions, and ZERO flicker.

import { HighlightStyle, LanguageDescription, syntaxHighlighting } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { EditorView } from '@codemirror/view'
import { highlightTree, tagHighlighter, tags as t } from '@lezer/highlight'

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

export { languages as codeLanguages }

export function findLanguageDescription(name: string): LanguageDescription | null {
  const q = name.trim().toLowerCase()
  if (!q) return null
  return LanguageDescription.matchLanguageName(languages, q, true)
}

const staticHighlighter = tagHighlighter([
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], class: 'syn-kw' },
  { tag: [t.atom, t.bool, t.url, t.contentSeparator, t.labelName], class: 'syn-atom' },
  { tag: [t.number, t.integer, t.float, t.literal, t.inserted], class: 'syn-num' },
  { tag: [t.string, t.deleted, t.character], class: 'syn-str' },
  { tag: [t.regexp, t.escape, t.special(t.string)], class: 'syn-rx' },
  { tag: [t.definition(t.variableName), t.function(t.variableName), t.local(t.variableName)], class: 'syn-var' },
  { tag: [t.typeName, t.namespace, t.className, t.tagName, t.special(t.variableName), t.macroName], class: 'syn-type' },
  { tag: [t.propertyName, t.attributeName, t.definition(t.propertyName)], class: 'syn-prop' },
  { tag: [t.comment, t.meta], class: 'syn-cmt' },
  { tag: t.heading, class: 'syn-hd' },
  { tag: t.invalid, class: 'syn-err' },
])

const escHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/**
 * Highlights a static code block using CodeMirror 6's Lezer parser into `.syn-*` spans backed
 * by `--syn-*` CSS variables (0ms light/dark hot-switch). Falls back to escaped plain text.
 */
export async function highlightCodeToHtml(code: string, langName?: string): Promise<string> {
  if (!langName || code.length > 80_000) return escHtml(code)
  const desc = findLanguageDescription(langName)
  if (!desc) return escHtml(code)
  try {
    const support = desc.support ?? (await desc.load())
    const tree = support.language.parser.parse(code)
    let out = ''
    let pos = 0
    highlightTree(tree, staticHighlighter, (from, to, classes) => {
      if (from > pos) out += escHtml(code.slice(pos, from))
      out += `<span class="${classes}">${escHtml(code.slice(from, to))}</span>`
      pos = to
    })
    if (pos < code.length) out += escHtml(code.slice(pos))
    return out
  } catch {
    return escHtml(code)
  }
}
