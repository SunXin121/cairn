import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { IconCheck, IconClose } from './icons'
import { Button, cn, IconButton, inputClass } from './ui'

// Imperative dialogs (confirm / prompt), frosted menus/popovers, and Dynamic-Island toasts.

export function mount(render: (close: () => void) => ReactNode) {
  const host = document.createElement('div')
  host.dataset.mountHost = '1'
  document.body.appendChild(host)
  const root = createRoot(host)
  let closed = false
  const finalize = () => {
    try {
      root.unmount()
    } catch {}
    host.remove()
  }
  const close = () => {
    if (closed) return
    closed = true
    const isFloating = Boolean(host.querySelector('[data-floating-panel]'))
    const isModal = Boolean(host.querySelector('[data-modal]'))
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
    if (!reduced && (isFloating || isModal)) {
      host.dataset.closing = '1'
      host.querySelectorAll<HTMLElement>('[data-floating-open]').forEach((el) => el.removeAttribute('data-floating-open'))
      window.setTimeout(finalize, isFloating ? 130 : 155)
    } else {
      finalize()
    }
  }
  root.render(render(close))
}

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

/**
 * Keeps keyboard focus inside `ref` while it is mounted (Tab wraps around) and gives it
 * back to whatever had it before once the element goes away.
 */
export function useFocusTrap(ref: { current: HTMLElement | null }) {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const before = document.activeElement as HTMLElement | null
    if (!el.contains(document.activeElement)) el.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null)
      if (!items.length) return e.preventDefault()
      const first = items[0]
      const last = items[items.length - 1]
      const cur = document.activeElement
      if (e.shiftKey && (cur === first || !el.contains(cur))) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && (cur === last || !el.contains(cur))) {
        e.preventDefault()
        first.focus()
      }
    }
    el.addEventListener('keydown', onKey)
    return () => {
      el.removeEventListener('keydown', onKey)
      if (before?.isConnected) before.focus({ preventScroll: true })
    }
  }, [ref])
}

export function Modal({
  title,
  children,
  onClose,
  wide,
  className,
}: {
  title?: ReactNode
  children: ReactNode
  onClose: () => void
  wide?: boolean
  className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const exitTimerRef = useRef<number>(0)
  const [localClosing, setLocalClosing] = useState(false)
  const titleId = useId()
  useFocusTrap(ref)

  const handleClose = useCallback(() => {
    if (localClosing) return
    // Imperative `mount()` already orchestrates the animated exit for the entire mount host
    if (ref.current?.closest('[data-mount-host]')) {
      onClose()
      return
    }
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
    if (reduced) {
      onClose()
      return
    }
    setLocalClosing(true)
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = 0
      onClose()
    }, 155)
  }, [localClosing, onClose])

  useEffect(
    () => () => {
      if (exitTimerRef.current) window.clearTimeout(exitTimerRef.current)
    },
    [],
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (ref.current?.closest('[data-closing="1"]') || localClosing) return
      // Let active z-[260] dropdowns / menus / popovers consume Escape first without closing the modal
      if (document.querySelector('[data-floating-open="1"]')) return
      e.stopPropagation()
      handleClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleClose, localClosing])

  return (
    <div
      data-modal
      data-closing={localClosing ? '1' : undefined}
      className="fixed inset-0 z-[200] flex animate-fade items-end justify-center bg-scrim p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
      onMouseDown={(e) => e.target === e.currentTarget && handleClose()}
    >
      <div
        ref={ref}
        data-modal-panel
        className={cn(
          'relative flex max-h-[calc(100dvh-20px)] w-full animate-modal flex-col overflow-hidden rounded-t-[20px] border border-glass-line bg-overlay shadow-[var(--glass-highlight),var(--shadow-modal)] sm:max-h-[calc(100dvh-48px)] sm:rounded-2xl',
          wide ? 'sm:max-w-[660px]' : 'sm:max-w-[432px]',
          className,
        )}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        tabIndex={-1}
        style={{ outline: 'none' }}
      >
        {title && (
          <div className="flex shrink-0 items-center gap-3 px-6 pt-5 pb-1.5">
            <div className="min-w-0 flex-1 truncate text-[16.5px] leading-snug font-semibold tracking-[-0.015em] text-ink" id={titleId}>
              {title}
            </div>
            <IconButton label="关闭" size="sm" tooltipSide="bottom" onClick={handleClose} className="-mr-1.5">
              <IconClose width={16} height={16} />
            </IconButton>
          </div>
        )}
        {children}
      </div>
    </div>
  )
}

/** Scrollable body of a modal. */
export function ModalBody({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('min-h-0 flex-1 overflow-y-auto px-6 py-3.5 text-[13.5px] leading-relaxed text-ink-2', className)}>{children}</div>
}

/** Button row at the bottom of a modal. */
export function ModalActions({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('flex shrink-0 flex-wrap items-center justify-end gap-2 px-6 pt-2.5 pb-[calc(18px+var(--safe-b))] sm:pb-5', className)}>
      {children}
    </div>
  )
}

interface ConfirmOpts {
  okText?: string
  danger?: boolean
  title?: string
}

export function confirmDialog(message: ReactNode, opts: ConfirmOpts = {}): Promise<boolean> {
  return new Promise((resolve) => {
    mount((close) => {
      let settled = false
      const done = (v: boolean) => {
        if (settled) return
        settled = true
        close()
        resolve(v)
      }
      return (
        <Modal title={opts.title ?? '请确认'} onClose={() => done(false)}>
          <ModalBody>{message}</ModalBody>
          <ModalActions>
            <Button variant="ghost" onClick={() => done(false)}>
              取消
            </Button>
            <Button
              variant={opts.danger ? 'danger' : 'primary'}
              icon={opts.danger ? undefined : <IconCheck width={14} height={14} />}
              autoFocus
              onClick={() => done(true)}
            >
              {opts.okText ?? '确定'}
            </Button>
          </ModalActions>
        </Modal>
      )
    })
  })
}

interface PromptField {
  name: string
  label: string
  value?: string
  placeholder?: string
  multiline?: boolean
  required?: boolean
}

function PromptForm({
  title,
  fields,
  okText,
  onDone,
}: {
  title: string
  fields: PromptField[]
  okText: string
  onDone: (v: Record<string, string> | null) => void
}) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.name, f.value ?? ''])),
  )
  const first = useRef<HTMLInputElement>(null)
  useEffect(() => {
    first.current?.focus()
    first.current?.select()
  }, [])
  const valid = fields.every((f) => !f.required || values[f.name].trim())
  return (
    <Modal title={title} onClose={() => onDone(null)}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (valid) onDone(values)
        }}
      >
        <ModalBody className="flex flex-col gap-3.5">
          {fields.map((f, i) => (
            <label key={f.name} className="flex flex-col gap-1.5">
              {f.label && <span className="text-[12px] font-medium text-ink-2">{f.label}</span>}
              {f.multiline ? (
                <textarea
                  rows={3}
                  className={cn(inputClass, 'resize-y py-2 leading-relaxed')}
                  value={values[f.name]}
                  placeholder={f.placeholder}
                  onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
                />
              ) : (
                <input
                  ref={i === 0 ? first : undefined}
                  className={cn(inputClass, 'h-10 md:h-9')}
                  value={values[f.name]}
                  placeholder={f.placeholder}
                  onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
                />
              )}
            </label>
          ))}
        </ModalBody>
        <ModalActions>
          <Button variant="ghost" onClick={() => onDone(null)}>
            取消
          </Button>
          <Button type="submit" variant="primary" icon={<IconCheck width={14} height={14} />} disabled={!valid}>
            {okText}
          </Button>
        </ModalActions>
      </form>
    </Modal>
  )
}

export function promptForm(title: string, fields: PromptField[], okText = '确定'): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    mount((close) => {
      let settled = false
      return (
        <PromptForm
          title={title}
          fields={fields}
          okText={okText}
          onDone={(v) => {
            if (settled) return
            settled = true
            close()
            resolve(v)
          }}
        />
      )
    })
  })
}

export async function promptText(title: string, value = '', placeholder = ''): Promise<string | null> {
  const r = await promptForm(title, [{ name: 'v', label: '', value, placeholder, required: true }])
  return r ? r.v.trim() : null
}

export interface ToastOptions {
  ms?: number
  action?: { label: string; onClick: () => void }
}

let toastHost: HTMLDivElement | null = null

/** Dynamic-Island style floating toast capsule (`z-[320]`). */
export function toast(message: string, opts: number | ToastOptions = 2600) {
  const ms = typeof opts === 'number' ? opts : (opts.ms ?? (opts.action ? 4500 : 2600))
  const action = typeof opts === 'object' ? opts.action : undefined
  if (!toastHost || !toastHost.isConnected) {
    toastHost = document.createElement('div')
    toastHost.className =
      'pointer-events-none fixed bottom-[calc(24px+var(--safe-b))] left-1/2 z-[320] flex -translate-x-1/2 flex-col-reverse items-center gap-2'
    toastHost.setAttribute('role', 'status')
    toastHost.setAttribute('aria-live', 'polite')
    document.body.appendChild(toastHost)
  }

  const isWarnOrErr = /(失败|错误|无权|冲突|无效|异常|error|fail)/i.test(message)
  const el = document.createElement('div')
  el.className =
    'max-w-[min(460px,calc(100vw-28px))] animate-[qj-island-in_260ms_var(--ease-spring)_both] flex items-center gap-2.5 rounded-full ' +
    'border border-white/12 bg-[rgba(22,22,26,0.9)] px-4 py-2 text-[12.5px] leading-snug font-medium text-white ' +
    'shadow-[0_14px_34px_-6px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.14)] backdrop-blur-xl ' +
    'transition-[opacity,transform,filter] duration-200 ease-out' +
    (action ? ' pointer-events-auto pr-2' : '')

  const dot = document.createElement('span')
  dot.setAttribute('aria-hidden', 'true')
  dot.className = isWarnOrErr
    ? 'size-2 shrink-0 rounded-full bg-[#ff7369] shadow-[0_0_8px_rgba(255,115,105,0.75)]'
    : 'size-2 shrink-0 rounded-full bg-[#3898ff] shadow-[0_0_8px_rgba(56,152,255,0.75)]'
  el.appendChild(dot)

  const span = document.createElement('span')
  span.className = 'truncate'
  span.textContent = message
  el.appendChild(span)

  let closed = false
  const dismiss = () => {
    if (closed) return
    closed = true
    el.style.opacity = '0'
    el.style.transform = 'translateY(8px) scale(0.92)'
    el.style.filter = 'blur(2px)'
    window.setTimeout(() => el.remove(), 210)
  }

  if (action) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = action.label
    btn.className =
      'ml-0.5 shrink-0 rounded-full bg-white/16 px-2.5 py-1 text-[11.5px] font-semibold text-white transition-[background-color,transform] hover:bg-white/26 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50'
    btn.onclick = () => {
      dismiss()
      action.onClick()
    }
    el.appendChild(btn)
  }

  toastHost.appendChild(el)
  window.setTimeout(dismiss, ms)
}

/** Frosted dropdown menu anchored to a trigger element (`z-[260]`, above Modals). */
export interface MenuItem {
  label: string
  onClick: () => void
  icon?: ReactNode
  danger?: boolean
  hidden?: boolean
  /** draw a separator line above this item */
  divider?: boolean
  /** show a check mark (for option lists) */
  checked?: boolean
  disabled?: boolean
}

export type Anchor = HTMLElement | { left: number; top: number; right: number; bottom: number }

const anchorRect = (a: Anchor) => (a instanceof HTMLElement ? a.getBoundingClientRect() : a)

function positionFloatingPanel(
  el: HTMLElement,
  rect: { left: number; right: number; top: number; bottom: number },
  desiredWidth: number,
  align: 'left' | 'right',
) {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const pad = 8
  const gap = 6

  const width = Math.min(desiredWidth, vw - pad * 2)
  const rawLeft = align === 'left' ? rect.left : rect.right - width
  const left = Math.max(pad, Math.min(Math.round(rawLeft), vw - width - pad))

  // Read full content height without previous maxHeight clipping
  el.style.maxHeight = ''
  const naturalH = el.scrollHeight || el.offsetHeight || 180
  const spaceBelow = vh - rect.bottom - gap - pad
  const spaceAbove = rect.top - gap - pad
  const placeAbove = naturalH > spaceBelow && spaceAbove > spaceBelow

  const maxH = Math.max(100, placeAbove ? spaceAbove : spaceBelow)
  const actualH = Math.min(naturalH, maxH)
  const rawTop = placeAbove ? rect.top - gap - actualH : rect.bottom + gap
  const top = Math.max(pad, Math.min(Math.round(rawTop), vh - actualH - pad))

  el.style.width = `${width}px`
  el.style.left = `${left}px`
  el.style.top = `${top}px`
  el.style.maxHeight = `${Math.max(100, vh - top - pad)}px`
  el.style.transformOrigin = `${placeAbove ? 'bottom' : 'top'} ${align}`
}

export function openMenu(anchor: Anchor, items: MenuItem[], opts: { align?: 'left' | 'right'; width?: number } = {}) {
  const rect = anchorRect(anchor)
  mount((close) => <MenuFrame rect={rect} items={items.filter((i) => !i.hidden)} opts={opts} close={close} />)
}

function MenuFrame({
  rect,
  items,
  opts,
  close,
}: {
  rect: { left: number; right: number; top: number; bottom: number }
  items: MenuItem[]
  opts: { align?: 'left' | 'right'; width?: number }
  close: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const desiredWidth = opts.width ?? 204
  const align = opts.align === 'left' ? 'left' : 'right'

  const update = useCallback(() => {
    const el = ref.current
    if (!el) return
    positionFloatingPanel(el, rect, desiredWidth, align)
  }, [rect, desiredWidth, align])

  useLayoutEffect(() => {
    update()
    const el = ref.current
    if (!el) return
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => update()) : null
    ro?.observe(el)
    window.addEventListener('resize', update)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [update, items.length])

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    ref.current?.focus({ preventScroll: true })
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }
    window.addEventListener('keydown', onEsc, true)
    return () => {
      window.removeEventListener('keydown', onEsc, true)
      if (before?.isConnected) before.focus({ preventScroll: true })
    }
  }, [close])

  const onKeyDown = (e: React.KeyboardEvent) => {
    const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>('[data-menu-item]:not(:disabled)') ?? [])]
    const cur = buttons.indexOf(document.activeElement as HTMLButtonElement)
    let next: number
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault()
      e.stopPropagation()
      return close()
    } else if (e.key === 'ArrowDown') next = cur < 0 ? 0 : (cur + 1) % buttons.length
    else if (e.key === 'ArrowUp') next = cur < 0 ? buttons.length - 1 : (cur - 1 + buttons.length) % buttons.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = buttons.length - 1
    else return
    e.preventDefault()
    buttons[next]?.focus()
  }

  return (
    <div
      data-floating-backdrop
      className="fixed inset-0 z-[260]"
      onMouseDown={close}
      onTouchStart={(e) => e.target === e.currentTarget && close()}
      onContextMenu={(e) => {
        e.preventDefault()
        close()
      }}
    >
      <div
        ref={ref}
        data-floating-panel
        data-floating-open="1"
        className="glass-popover fixed animate-pop overflow-y-auto overscroll-contain rounded-xl p-1 outline-none"
        role="menu"
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        {items.map((it, i) => (
          <Fragment key={it.label + i}>
            {it.divider && i > 0 && <div className="mx-1.5 my-1 h-px bg-line-subtle" role="separator" />}
            <button
              type="button"
              data-menu-item
              className={cn(
                'group flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] outline-none md:h-8',
                'transition-[background-color,color,transform] duration-100 active:scale-[0.985] disabled:pointer-events-none disabled:opacity-45',
                it.danger
                  ? 'text-danger hover:bg-[color-mix(in_oklab,var(--danger)_11%,transparent)] focus-visible:bg-[color-mix(in_oklab,var(--danger)_11%,transparent)]'
                  : 'text-ink hover:bg-hover focus-visible:bg-hover',
              )}
              role={it.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
              aria-checked={it.checked !== undefined ? !!it.checked : undefined}
              disabled={it.disabled}
              onClick={() => {
                close()
                it.onClick()
              }}
            >
              {it.icon && (
                <span className={cn('inline-flex shrink-0 [&_svg]:size-[15px]', it.danger ? 'text-danger' : 'text-ink-3 group-hover:text-ink-2')}>
                  {it.icon}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate">{it.label}</span>
              {it.checked && <IconCheck width={14} height={14} className="shrink-0 text-accent" />}
            </button>
          </Fragment>
        ))}
      </div>
    </div>
  )
}

/** A frosted floating panel anchored to an element (`z-[260]`, above Modals); closes on outside click or Escape. */
export function openPopover(
  anchor: Anchor,
  render: (close: () => void) => ReactNode,
  opts: { width?: number; align?: 'left' | 'right'; className?: string; onClose?: () => void } = {},
) {
  const rect = anchorRect(anchor)
  mount((unmount) => {
    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      unmount()
      opts.onClose?.()
    }
    return (
      <PopoverFrame rect={rect} opts={opts} close={close}>
        {render(close)}
      </PopoverFrame>
    )
  })
}

function PopoverFrame({
  rect,
  opts,
  close,
  children,
}: {
  rect: { left: number; right: number; top: number; bottom: number }
  opts: { width?: number; align?: 'left' | 'right'; className?: string }
  close: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const desiredWidth = opts.width ?? 320
  const align = opts.align === 'right' ? 'right' : 'left'

  const update = useCallback(() => {
    const el = ref.current
    if (!el) return
    positionFloatingPanel(el, rect, desiredWidth, align)
  }, [rect, desiredWidth, align])

  useLayoutEffect(() => {
    update()
    const el = ref.current
    if (!el) return
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => update()) : null
    ro?.observe(el)
    window.addEventListener('resize', update)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [update])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [close])

  return (
    <div
      data-floating-backdrop
      className="fixed inset-0 z-[260]"
      onMouseDown={(e) => e.target === e.currentTarget && close()}
      onTouchStart={(e) => e.target === e.currentTarget && close()}
    >
      <div
        ref={ref}
        data-floating-panel
        data-floating-open="1"
        className={cn('popover glass-popover fixed animate-pop overflow-y-auto overscroll-contain rounded-2xl outline-none', opts.className)}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  )
}

/** Copy text to the clipboard; falls back to execCommand on plain-HTTP origins. */
export async function copyText(text: string, done = '已复制') {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    if (!ok) return toast('复制失败，请手动复制')
  }
  toast(done)
}
