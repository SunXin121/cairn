import { Component, type ErrorInfo, type ReactNode } from 'react'
import { IconRefresh, IconRestore } from './icons'
import { IconButton } from './ui'

interface Props {
  children: ReactNode
  /** Changing this value (the route) clears a shown error, so navigating away recovers. */
  resetKey?: string
}

/**
 * Catches render errors of a page so a failing editor, diagram or table view leaves the
 * sidebar usable instead of blanking the whole app.
 */
export default class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('page crashed:', error, info.componentStack)
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null })
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    const stale = /dynamically imported module|Importing a module script failed|Failed to fetch/i.test(error.message)
    return (
      <div className="flex min-h-[70dvh] flex-col items-center justify-center px-6 py-16 text-center" role="alert">
        <div className="max-w-md rounded-2xl border border-line-subtle bg-surface p-6 shadow-card">
          <strong className="block text-[18px] font-bold tracking-[-0.02em] text-ink">
            {stale ? '应用版本已更新' : '页面渲染异常'}
          </strong>
          {!stale && (
            <pre className="mt-3.5 max-h-32 overflow-auto rounded-xl border border-line-subtle bg-inset p-3 text-left font-mono text-[11.5px] whitespace-pre-wrap break-words text-ink-2">
              {error.message}
            </pre>
          )}
          <div className="mt-5 inline-flex items-center gap-1.5 rounded-xl border border-line-subtle bg-inset/60 p-1">
            {!stale && (
              <IconButton label="重试当前页面" size="md" variant="secondary" onClick={() => this.setState({ error: null })}>
                <IconRestore width={15} height={15} />
              </IconButton>
            )}
            <IconButton label="重新加载应用" size="md" variant="primary" onClick={() => location.reload()}>
              <IconRefresh width={15} height={15} />
            </IconButton>
          </div>
        </div>
      </div>
    )
  }
}
