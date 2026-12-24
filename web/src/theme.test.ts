import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getFullWidth, getThemeMode, initTheme, setFullWidth, setThemeMode, STANDARD_PROSE_WIDTH, toggleFullWidth } from './theme'

describe('Notion theme and document width', () => {
  let store: Map<string, string>
  let dataset: Record<string, string>
  let inlineStyles: Map<string, string>

  beforeEach(() => {
    store = new Map()
    dataset = {
      accent: 'fjord',
      background: 'paper',
      proseHeading: 'bar',
    }
    inlineStyles = new Map([
      ['--prose-font', 'Custom Font'],
      ['--prose-size', '24px'],
      ['--prose-line', '2.2'],
      ['--prose-paragraph-space', '18px'],
    ])

    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v))
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    })
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })
    vi.stubGlobal('document', {
      documentElement: {
        dataset,
        style: {
          setProperty: (k: string, v: string) => inlineStyles.set(k, v),
          removeProperty: (k: string) => inlineStyles.delete(k),
        },
      },
      head: { appendChild: vi.fn() },
      querySelectorAll: () => [],
      createElement: () => ({ name: '', content: '' }),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('defaults to system theme and Notion standard 708px width while stripping legacy typography overrides', () => {
    initTheme()
    expect(getThemeMode()).toBe('system')
    expect(getFullWidth()).toBe(false)
    expect(dataset.theme).toBe('light')
    expect(dataset.accent).toBeUndefined()
    expect(dataset.background).toBeUndefined()
    expect(dataset.proseHeading).toBeUndefined()
    expect(inlineStyles.has('--prose-size')).toBe(false)
    expect(inlineStyles.has('--prose-line')).toBe(false)
    expect(inlineStyles.has('--prose-paragraph-space')).toBe(false)
    expect(inlineStyles.get('--prose-width')).toBe(`${STANDARD_PROSE_WIDTH}px`)
  })

  it('migrates legacy full-width preference once and drops legacy appearance storage', () => {
    store.set('qj.appearance', JSON.stringify({ proseWidth: 'full', proseSize: 22, accent: 'wisteria' }))
    initTheme()
    expect(getFullWidth()).toBe(true)
    expect(inlineStyles.get('--prose-width')).toBe('100%')
    expect(store.has('qj.appearance')).toBe(false)

    expect(toggleFullWidth()).toBe(false)
    expect(getFullWidth()).toBe(false)
    expect(inlineStyles.get('--prose-width')).toBe(`${STANDARD_PROSE_WIDTH}px`)
  })

  it('switches between light, dark and system modes', () => {
    setThemeMode('dark')
    expect(getThemeMode()).toBe('dark')
    expect(dataset.theme).toBe('dark')

    setFullWidth(true)
    expect(inlineStyles.get('--prose-width')).toBe('100%')

    setThemeMode('system')
    expect(getThemeMode()).toBe('system')
    expect(store.has('qj.theme')).toBe(false)
  })
})
