import { useSyncExternalStore } from 'react'
import { emitAppEvent, onAppEvent } from './events'

/**
 * Theme & document width:
 * - Light / dark / system mode written to <html data-theme>; tokens.css keys on it.
 * - Typography (font, size, line-height, paragraph spacing) is fixed to Notion's defaults.
 * - Document width toggles between Notion's standard 708px column and 100% full width.
 */
export type ThemeMode = 'system' | 'light' | 'dark'

export const STANDARD_PROSE_WIDTH = 708

const KEY = 'qj.theme'
const FULL_WIDTH_KEY = 'qj.fullWidth'
const LEGACY_APPEARANCE_KEY = 'qj.appearance'

const THEME_COLOR = {
  light: '#f7f7f5',
  dark: '#202020',
} as const

const getMatchMedia = () => (typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined)

export function getThemeMode(): ThemeMode {
  try {
    const v = localStorage.getItem(KEY)
    if (v === 'light' || v === 'dark') return v
  } catch {
    /* storage unavailable: follow the system */
  }
  return 'system'
}

export function getFullWidth(): boolean {
  try {
    const v = localStorage.getItem(FULL_WIDTH_KEY)
    if (v === '1') return true
    if (v === '0') return false
    const legacy = localStorage.getItem(LEGACY_APPEARANCE_KEY)
    if (legacy) {
      const parsed = JSON.parse(legacy) as { proseWidth?: unknown }
      return parsed?.proseWidth === 'full'
    }
  } catch {
    /* ignore */
  }
  return false
}

const resolve = (mode: ThemeMode) => (mode === 'system' ? (getMatchMedia()?.matches ? 'dark' : 'light') : mode)

export const isDark = () => typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'

const LEGACY_PROSE_VARS = [
  '--prose-font',
  '--prose-size',
  '--prose-line',
  '--prose-tracking',
  '--prose-paragraph-space',
  '--prose-align',
  '--accent-custom',
  '--accent-contrast',
] as const

function clearLegacyOverrides(root: HTMLElement) {
  delete root.dataset.accent
  delete root.dataset.background
  delete root.dataset.proseHeading
  delete root.dataset.proseQuote
  delete root.dataset.proseEmphasis
  for (const prop of LEGACY_PROSE_VARS) root.style.removeProperty(prop)
}

function apply() {
  if (typeof document === 'undefined') return
  const theme = resolve(getThemeMode())
  const fullWidth = getFullWidth()
  const root = document.documentElement
  const themeChanged = root.dataset.theme !== theme
  root.dataset.theme = theme
  clearLegacyOverrides(root)
  root.style.setProperty('--prose-width', fullWidth ? '100%' : `${STANDARD_PROSE_WIDTH}px`)
  root.dataset.fullWidth = fullWidth ? '1' : '0'
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.remove())
  const meta = document.createElement('meta')
  meta.name = 'theme-color'
  meta.content = THEME_COLOR[theme]
  document.head.appendChild(meta)
  // drawings, diagrams and the table grid repaint for the new colours / layout
  emitAppEvent('qj-theme')
  if (themeChanged) emitAppEvent('qj-theme-mode')
}

export function setThemeMode(mode: ThemeMode) {
  try {
    if (mode === 'system') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, mode)
  } catch {
    /* ignore */
  }
  apply()
}

export function setFullWidth(full: boolean) {
  try {
    localStorage.setItem(FULL_WIDTH_KEY, full ? '1' : '0')
    localStorage.removeItem(LEGACY_APPEARANCE_KEY)
  } catch {
    /* ignore */
  }
  apply()
}

export function toggleFullWidth(): boolean {
  const next = !getFullWidth()
  setFullWidth(next)
  return next
}

/** Calls `fn` when light / dark flips. */
export function onThemeModeChange(fn: () => void) {
  return onAppEvent('qj-theme-mode', fn)
}

/** Calls `fn` whenever theme or document width changes; returns the unsubscribe function. */
export function onThemeChange(fn: () => void) {
  return onAppEvent('qj-theme', fn)
}

/** Reactive document full-width state across tabs and header controls. */
export function useFullWidth(): boolean {
  return useSyncExternalStore(onThemeChange, getFullWidth, () => false)
}

export function initTheme() {
  try {
    if (localStorage.getItem(FULL_WIDTH_KEY) === null && localStorage.getItem(LEGACY_APPEARANCE_KEY) !== null) {
      localStorage.setItem(FULL_WIDTH_KEY, getFullWidth() ? '1' : '0')
    }
    localStorage.removeItem(LEGACY_APPEARANCE_KEY)
  } catch {
    /* ignore */
  }
  apply()
  const mq = getMatchMedia()
  mq?.addEventListener('change', apply)
  window.addEventListener('storage', (e) => (e.key === KEY || e.key === FULL_WIDTH_KEY) && apply())
}
