// Pure zero-Milkdown callout definitions & Markdown normalization helpers shared by both
// Headless Milkdown (`callout.ts`) and the read-only compiler (`markdownCompiler.ts`).

export type CalloutStyle = 'info' | 'warn' | 'success' | 'error' | 'fold'

export const CALLOUT_STYLE_OF: Record<string, CalloutStyle> = {}
const alias = (style: CalloutStyle, ...names: string[]) => names.forEach((n) => (CALLOUT_STYLE_OF[n] = style))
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

export const CALLOUT_ICON: Record<CalloutStyle, string> = {
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>',
  success: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  fold: '',
}

/** remark escapes the leading `[` of callout markers; undo that so the markdown stays readable. */
export function normalizeCalloutMarkdown(md: string) {
  return md.replace(/^((?:>[ \t]?)+)\\\[!([A-Za-z]+)\]/gm, '$1[!$2]')
}
