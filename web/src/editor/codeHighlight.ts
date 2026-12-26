// Zero-`@codemirror/view` / zero-`@codemirror/language-data` curated language registry &
// 512-entry LRU static Lezer syntax highlighter.
//
// Replaces `@codemirror/language-data` (which bundled 120+ esoteric grammars like Brainfuck,
// COBOL, MUMPS, Z80, TiddlyWiki = 456 KB gz) with ~28 practical developer languages loaded
// dynamically on demand, and keeps `@codemirror/view` out of read-only Share/Preview pages.

import { LanguageDescription, LanguageSupport, StreamLanguage, type StreamParser } from '@codemirror/language'
import { highlightTree, tagHighlighter, tags as t } from '@lezer/highlight'

function legacy(parser: StreamParser<unknown>): LanguageSupport {
  return new LanguageSupport(StreamLanguage.define(parser))
}

export const codeLanguages: readonly LanguageDescription[] = [
  LanguageDescription.of({
    name: 'TypeScript',
    alias: ['ts'],
    extensions: ['ts', 'mts', 'cts'],
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true })),
  }),
  LanguageDescription.of({
    name: 'TSX',
    extensions: ['tsx'],
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true, typescript: true })),
  }),
  LanguageDescription.of({
    name: 'JavaScript',
    alias: ['js', 'ecmascript', 'node', 'mjs', 'cjs'],
    extensions: ['js', 'mjs', 'cjs'],
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript()),
  }),
  LanguageDescription.of({
    name: 'JSX',
    extensions: ['jsx'],
    load: () => import('@codemirror/lang-javascript').then((m) => m.javascript({ jsx: true })),
  }),
  LanguageDescription.of({
    name: 'Python',
    alias: ['py'],
    extensions: ['py', 'pyw'],
    load: () => import('@codemirror/lang-python').then((m) => m.python()),
  }),
  LanguageDescription.of({
    name: 'Go',
    alias: ['golang'],
    extensions: ['go'],
    load: () => import('@codemirror/lang-go').then((m) => m.go()),
  }),
  LanguageDescription.of({
    name: 'Rust',
    alias: ['rs'],
    extensions: ['rs'],
    load: () => import('@codemirror/lang-rust').then((m) => m.rust()),
  }),
  LanguageDescription.of({
    name: 'SQL',
    alias: ['postgres', 'postgresql', 'mysql', 'sqlite'],
    extensions: ['sql'],
    load: () => import('@codemirror/lang-sql').then((m) => m.sql()),
  }),
  LanguageDescription.of({
    name: 'JSON',
    alias: ['json5', 'jsonc'],
    extensions: ['json', 'map'],
    load: () => import('@codemirror/lang-json').then((m) => m.json()),
  }),
  LanguageDescription.of({
    name: 'YAML',
    alias: ['yml'],
    extensions: ['yaml', 'yml'],
    load: () => import('@codemirror/lang-yaml').then((m) => m.yaml()),
  }),
  LanguageDescription.of({
    name: 'HTML',
    alias: ['xhtml', 'vue', 'svelte'],
    extensions: ['html', 'htm'],
    load: () => import('@codemirror/lang-html').then((m) => m.html()),
  }),
  LanguageDescription.of({
    name: 'CSS',
    alias: ['scss', 'less'],
    extensions: ['css', 'scss', 'less'],
    load: () => import('@codemirror/lang-css').then((m) => m.css()),
  }),
  LanguageDescription.of({
    name: 'Shell',
    alias: ['bash', 'sh', 'zsh', 'console'],
    extensions: ['sh', 'bash', 'zsh'],
    load: () => import('@codemirror/legacy-modes/mode/shell').then((m) => legacy(m.shell)),
  }),
  LanguageDescription.of({
    name: 'Markdown',
    alias: ['md'],
    extensions: ['md', 'markdown'],
    load: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  }),
  LanguageDescription.of({
    name: 'C',
    extensions: ['c', 'h'],
    load: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  }),
  LanguageDescription.of({
    name: 'C++',
    alias: ['cpp', 'cxx', 'cc'],
    extensions: ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx'],
    load: () => import('@codemirror/lang-cpp').then((m) => m.cpp()),
  }),
  LanguageDescription.of({
    name: 'Java',
    extensions: ['java'],
    load: () => import('@codemirror/lang-java').then((m) => m.java()),
  }),
  LanguageDescription.of({
    name: 'C#',
    alias: ['csharp', 'cs', 'dotnet'],
    extensions: ['cs'],
    load: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.csharp)),
  }),
  LanguageDescription.of({
    name: 'Kotlin',
    alias: ['kt', 'kts'],
    extensions: ['kt', 'kts'],
    load: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.kotlin)),
  }),
  LanguageDescription.of({
    name: 'Scala',
    extensions: ['scala'],
    load: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.scala)),
  }),
  LanguageDescription.of({
    name: 'Dart',
    extensions: ['dart'],
    load: () => import('@codemirror/legacy-modes/mode/clike').then((m) => legacy(m.dart)),
  }),
  LanguageDescription.of({
    name: 'PHP',
    extensions: ['php'],
    load: () => import('@codemirror/lang-php').then((m) => m.php()),
  }),
  LanguageDescription.of({
    name: 'Ruby',
    alias: ['rb'],
    extensions: ['rb'],
    load: () => import('@codemirror/legacy-modes/mode/ruby').then((m) => legacy(m.ruby)),
  }),
  LanguageDescription.of({
    name: 'Swift',
    extensions: ['swift'],
    load: () => import('@codemirror/legacy-modes/mode/swift').then((m) => legacy(m.swift)),
  }),
  LanguageDescription.of({
    name: 'XML',
    alias: ['svg', 'plist', 'xsd'],
    extensions: ['xml', 'svg', 'xsl', 'xsd'],
    load: () => import('@codemirror/lang-xml').then((m) => m.xml()),
  }),
  LanguageDescription.of({
    name: 'Dockerfile',
    alias: ['docker'],
    load: () => import('@codemirror/legacy-modes/mode/dockerfile').then((m) => legacy(m.dockerFile)),
  }),
  LanguageDescription.of({
    name: 'TOML',
    alias: ['ini', 'conf'],
    extensions: ['toml', 'ini'],
    load: () => import('@codemirror/legacy-modes/mode/toml').then((m) => legacy(m.toml)),
  }),
  LanguageDescription.of({
    name: 'PowerShell',
    alias: ['pwsh', 'ps1'],
    extensions: ['ps1', 'psm1', 'psd1'],
    load: () => import('@codemirror/legacy-modes/mode/powershell').then((m) => legacy(m.powerShell)),
  }),
  LanguageDescription.of({
    name: 'Lua',
    extensions: ['lua'],
    load: () => import('@codemirror/legacy-modes/mode/lua').then((m) => legacy(m.lua)),
  }),
  LanguageDescription.of({
    name: 'LaTeX',
    alias: ['tex', 'stex'],
    extensions: ['tex', 'ltx'],
    load: () => import('@codemirror/legacy-modes/mode/stex').then((m) => legacy(m.stex)),
  }),
  LanguageDescription.of({
    name: 'Diff',
    alias: ['patch'],
    extensions: ['diff', 'patch'],
    load: () => import('@codemirror/legacy-modes/mode/diff').then((m) => legacy(m.diff)),
  }),
]

export function findLanguageDescription(name: string): LanguageDescription | null {
  const q = name.trim().toLowerCase()
  if (!q) return null
  return LanguageDescription.matchLanguageName(codeLanguages, q, true)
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

const MAX_HIGHLIGHT_CACHE = 512
const highlightCache = new Map<string, string>()

function fnv1aKey(lang: string, code: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < code.length; i++) {
    const c = code.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x5bd1e995)
  }
  return `${lang}:${(a >>> 0).toString(36)}_${(b >>> 0).toString(36)}_${code.length}`
}

function rememberHighlight(key: string, html: string): string {
  if (highlightCache.has(key)) highlightCache.delete(key)
  highlightCache.set(key, html)
  if (highlightCache.size > MAX_HIGHLIGHT_CACHE) {
    const oldest = highlightCache.keys().next().value
    if (oldest !== undefined) highlightCache.delete(oldest)
  }
  return html
}

function highlightWithSupport(support: LanguageSupport, code: string): string {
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
}

/** Synchronous O(1) lookup (or sync highlight if grammar is already loaded) for 0ms flicker-free rendering. */
export function getCachedHighlightHtml(code: string, langName?: string): string | null {
  if (!langName || code.length > 80_000) return escHtml(code)
  const desc = findLanguageDescription(langName)
  if (!desc) return escHtml(code)
  const key = fnv1aKey(desc.name, code)
  const hit = highlightCache.get(key)
  if (hit !== undefined) return hit
  if (!desc.support) return null
  try {
    return rememberHighlight(key, highlightWithSupport(desc.support, code))
  } catch {
    return escHtml(code)
  }
}

/**
 * Highlights a static code block using CodeMirror 6's Lezer parser into `.syn-*` spans backed
 * by `--syn-*` CSS variables (0ms light/dark hot-switch), memoized in a 512-entry LRU cache.
 */
export async function highlightCodeToHtml(code: string, langName?: string): Promise<string> {
  const sync = getCachedHighlightHtml(code, langName)
  if (sync !== null) return sync
  const desc = findLanguageDescription(langName!)
  if (!desc) return escHtml(code)
  const key = fnv1aKey(desc.name, code)
  try {
    const support = desc.support ?? (await desc.load())
    const hit = highlightCache.get(key)
    if (hit !== undefined) return hit
    return rememberHighlight(key, highlightWithSupport(support, code))
  } catch {
    return escHtml(code)
  }
}
