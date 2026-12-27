// Shared UI primitives (Tailwind + Spatial Glass tokens).
// Colours, radii, frosted surfaces, and spring motion flow from styles/tokens.css & styles/app.css.
import { clsx, type ClassValue } from 'clsx'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type JSX,
  type ReactNode,
  type Ref,
  type TextareaHTMLAttributes,
} from 'react'
import { createPortal } from 'react-dom'
import { twMerge } from 'tailwind-merge'
import { IconCheck, IconChevronDown } from './icons'

export const cn = (...v: ClassValue[]) => twMerge(clsx(v))

export type TooltipSide = 'top' | 'bottom' | 'left' | 'right'

function setRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return
  if (typeof ref === 'function') ref(value)
  else (ref as { current: T | null }).current = value
}

function computeTooltipCoords(
  rect: DOMRect,
  tipW: number,
  tipH: number,
  preferred: TooltipSide,
): { left: number; top: number } {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const gap = 7
  const pad = 8

  let side = preferred
  if (side === 'top' && rect.top - gap - tipH < pad && rect.bottom + gap + tipH <= vh - pad) side = 'bottom'
  else if (side === 'bottom' && rect.bottom + gap + tipH > vh - pad && rect.top - gap - tipH >= pad) side = 'top'
  else if (side === 'left' && rect.left - gap - tipW < pad && rect.right + gap + tipW <= vw - pad) side = 'right'
  else if (side === 'right' && rect.right + gap + tipW > vw - pad && rect.left - gap - tipW >= pad) side = 'left'

  let left = rect.left + rect.width / 2 - tipW / 2
  let top = rect.top - gap - tipH

  if (side === 'bottom') {
    top = rect.bottom + gap
  } else if (side === 'left') {
    left = rect.left - gap - tipW
    top = rect.top + rect.height / 2 - tipH / 2
  } else if (side === 'right') {
    left = rect.right + gap
    top = rect.top + rect.height / 2 - tipH / 2
  }

  return {
    left: Math.max(pad, Math.min(Math.round(left), vw - tipW - pad)),
    top: Math.max(pad, Math.min(Math.round(top), vh - tipH - pad)),
  }
}

/**
 * Non-occluding portaled micro-tooltip (`z-[350]`, `pointer-events-none`, 180ms hover delay,
 * instant dismissal on click / scroll / leave / wheel / keydown).
 */
function useMicroTooltip(label: ReactNode, enabled: boolean, side: TooltipSide = 'top') {
  const anchorRef = useRef<HTMLElement | null>(null)
  const tipRef = useRef<HTMLDivElement | null>(null)
  const timerRef = useRef<number>(0)
  const [open, setOpen] = useState(false)

  const hide = useCallback(() => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current)
      timerRef.current = 0
    }
    setOpen(false)
  }, [])

  const scheduleShow = useCallback(() => {
    if (!enabled || !label) return
    if (typeof window !== 'undefined' && window.matchMedia?.('(hover: none)')?.matches) return
    if (timerRef.current) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = 0
      if (anchorRef.current?.isConnected) setOpen(true)
    }, 180)
  }, [enabled, label])

  useEffect(() => {
    if (!enabled) hide()
  }, [enabled, hide])

  useEffect(() => () => hide(), [hide])

  useEffect(() => {
    if (!open) return
    const dismiss = () => hide()
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('wheel', dismiss, { passive: true, capture: true })
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('keydown', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('wheel', dismiss, true)
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('keydown', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [open, hide])

  useLayoutEffect(() => {
    if (!open) return
    const anchor = anchorRef.current
    const tipEl = tipRef.current
    if (!anchor || !tipEl) return
    const { left, top } = computeTooltipCoords(anchor.getBoundingClientRect(), tipEl.offsetWidth, tipEl.offsetHeight, side)
    tipEl.style.left = `${left}px`
    tipEl.style.top = `${top}px`
    tipEl.style.visibility = 'visible'
  }, [open, label, side])

  const portal =
    open && enabled && label && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            style={{ left: 0, top: 0, visibility: 'hidden' }}
            className="glass-popover pointer-events-none fixed z-[350] max-w-[260px] truncate rounded-lg px-2.5 py-1 text-[11.5px] leading-snug font-medium text-ink select-none animate-[qj-tip-in_130ms_var(--ease-spring)_both]"
          >
            {label}
          </div>,
          document.body,
        )
      : null

  return { anchorRef, scheduleShow, hide, portal }
}

type Variant = 'primary' | 'secondary' | 'ghost' | 'subtle' | 'danger' | 'danger-ghost'
type Size = 'sm' | 'md' | 'lg'

const VARIANTS: Record<Variant, string> = {
  primary:
    'bg-accent text-accent-contrast hover:bg-accent-hover shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_1px_3px_rgb(0_0_0/0.16)]',
  secondary: 'border border-line bg-surface text-ink shadow-sm hover:bg-hover hover:border-line-strong',
  ghost: 'text-ink-2 hover:bg-hover hover:text-ink',
  subtle: 'bg-active text-ink hover:bg-[color-mix(in_oklab,var(--bg-active)_100%,var(--bg-hover))]',
  danger: 'bg-danger text-white hover:brightness-110 shadow-[inset_0_1px_0_rgb(255_255_255/0.18),0_1px_3px_rgb(0_0_0/0.16)]',
  'danger-ghost': 'text-danger hover:bg-[color-mix(in_oklab,var(--danger)_10%,transparent)]',
}

const SIZES: Record<Size, string> = {
  sm: 'h-8 px-2.5 text-[12px] gap-1.5 rounded-sm md:h-7',
  md: 'h-9 px-3 text-[13px] gap-1.5 rounded-md md:h-8',
  lg: 'h-11 px-4 text-[14px] gap-2 rounded-md md:h-10',
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant
  size?: Size
  icon?: ReactNode
  trailing?: ReactNode
  block?: boolean
  loading?: boolean
  ref?: Ref<HTMLButtonElement>
}

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  trailing,
  block,
  loading,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap select-none',
        'transition-[background-color,border-color,color,opacity,transform,box-shadow] duration-(--dur-fast) ease-spring',
        'active:scale-[0.97] active:translate-y-[0.5px] disabled:pointer-events-none disabled:opacity-45',
        VARIANTS[variant],
        SIZES[size],
        block && 'w-full',
        className,
      )}
    >
      {loading ? <Spinner size={size === 'lg' ? 15 : 13} /> : icon}
      {children != null && children !== false && <span className="truncate">{children}</span>}
      {trailing}
    </button>
  )
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> {
  label: string
  size?: Size
  variant?: Variant
  active?: boolean
  /** show the label as an instant non-occluding micro-tooltip (default true) */
  tip?: boolean
  /** optional compact dot (`true`) or count/chip indicator when text labels are omitted */
  badge?: ReactNode
  /** preferred micro-tooltip side (auto-flips near viewport edges) */
  tooltipSide?: TooltipSide
  ref?: Ref<HTMLButtonElement>
}

export function IconButton({
  label,
  size = 'md',
  variant = 'ghost',
  active,
  tip = true,
  badge,
  tooltipSide = 'top',
  className,
  children,
  disabled,
  type = 'button',
  ref,
  onMouseEnter,
  onMouseLeave,
  onPointerDown,
  onClick,
  onFocus,
  onBlur,
  ...rest
}: IconButtonProps) {
  const { anchorRef, scheduleShow, hide, portal } = useMicroTooltip(label, Boolean(tip && !disabled), tooltipSide)
  const mergedRef = useCallback(
    (node: HTMLButtonElement | null) => {
      anchorRef.current = node
      setRef(ref, node)
    },
    [anchorRef, ref],
  )

  const hasBadge = badge !== undefined && badge !== null && badge !== false
  const isDotBadge = badge === true || badge === ''

  return (
    <>
      <button
        {...rest}
        ref={mergedRef}
        type={type}
        disabled={disabled}
        aria-label={label}
        onMouseEnter={(e) => {
          scheduleShow()
          onMouseEnter?.(e)
        }}
        onMouseLeave={(e) => {
          hide()
          onMouseLeave?.(e)
        }}
        onPointerDown={(e) => {
          hide()
          onPointerDown?.(e)
        }}
        onClick={(e) => {
          hide()
          onClick?.(e)
        }}
        onFocus={(e) => {
          if (e.currentTarget.matches?.(':focus-visible')) scheduleShow()
          onFocus?.(e)
        }}
        onBlur={(e) => {
          hide()
          onBlur?.(e)
        }}
        className={cn(
          'relative inline-flex shrink-0 items-center justify-center overflow-visible rounded-md select-none',
          'transition-[background-color,color,transform,box-shadow] duration-(--dur-fast) ease-spring',
          'active:scale-[0.92] disabled:pointer-events-none disabled:opacity-40',
          size === 'sm' ? 'size-8 rounded-sm md:size-6.5' : size === 'lg' ? 'size-10 md:size-9' : 'size-9 md:size-7.5',
          active
            ? 'bg-accent-soft text-accent shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--accent)_22%,transparent)]'
            : variant === 'ghost'
              ? 'text-ink-3 hover:bg-hover hover:text-ink'
              : VARIANTS[variant],
          className,
        )}
      >
        {children}
        {hasBadge &&
          (isDotBadge ? (
            <span
              aria-hidden
              className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-accent ring-2 ring-surface"
            />
          ) : (
            <span
              aria-hidden
              className="tabular pointer-events-none absolute -top-1 -right-1 inline-flex h-[15px] min-w-[15px] items-center justify-center rounded-full bg-accent px-1 text-[9.5px] leading-none font-semibold text-accent-contrast shadow-xs ring-2 ring-editor"
            >
              {badge}
            </span>
          ))}
      </button>
      {portal}
    </>
  )
}

export function Spinner({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn('shrink-0 animate-spin', className)} aria-hidden>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.5" opacity="0.2" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  )
}

export function Kbd({ keys, className }: { keys: string[]; className?: string }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-[3px]', className)}>
      {keys.map((k, i) => (
        <kbd
          key={k + i}
          className="inline-flex h-[19px] min-w-[19px] items-center justify-center rounded-[5px] border border-line bg-raised px-[5px] text-[10.5px] leading-none font-medium text-ink-3 shadow-[0_1px_0_var(--border-subtle)]"
        >
          {k}
        </kbd>
      ))}
    </span>
  )
}

interface SegmentedItemProps {
  active: boolean
  size: 'sm' | 'md'
  icon?: ReactNode
  label?: ReactNode
  title?: string
  hasPill: boolean
  onSelect: () => void
  registerBtn: (el: HTMLButtonElement | null) => void
}

function SegmentedItem({ active, size, icon, label, title, hasPill, onSelect, registerBtn }: SegmentedItemProps) {
  const { anchorRef, scheduleShow, hide, portal } = useMicroTooltip(title, Boolean(title), 'top')
  const setBtnRef = useCallback(
    (node: HTMLButtonElement | null) => {
      anchorRef.current = node
      registerBtn(node)
    },
    [anchorRef, registerBtn],
  )
  const iconOnly = Boolean(icon && (label === undefined || label === null || label === ''))
  const ariaLabel = title || (typeof label === 'string' ? label : undefined)

  return (
    <>
      <button
        ref={setBtnRef}
        type="button"
        role="radio"
        aria-checked={active}
        aria-label={ariaLabel}
        onMouseEnter={scheduleShow}
        onMouseLeave={hide}
        onPointerDown={hide}
        onFocus={(e) => {
          if (e.currentTarget.matches?.(':focus-visible')) scheduleShow()
        }}
        onBlur={hide}
        onClick={() => {
          hide()
          onSelect()
        }}
        className={cn(
          'relative z-[1] inline-flex items-center justify-center gap-1.5 rounded-[6px] font-medium whitespace-nowrap select-none',
          'transition-[color,transform,background-color,box-shadow] duration-(--dur-fast) ease-spring active:scale-[0.96]',
          size === 'sm'
            ? cn('h-7 text-[12px] md:h-6', iconOnly ? 'px-2' : 'px-2.5')
            : cn('h-8 text-[12.5px] md:h-7', iconOnly ? 'px-2.5' : 'px-3'),
          active
            ? cn('text-ink', !hasPill && 'bg-raised shadow-[0_1px_3px_rgb(0_0_0/0.1),0_0_0_1px_var(--border-subtle)]')
            : 'text-ink-3 hover:text-ink',
        )}
      >
        {icon}
        {label}
      </button>
      {portal}
    </>
  )
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className,
  size = 'md',
  label,
}: {
  value: T
  options: { value: T; label?: ReactNode; icon?: ReactNode; title?: string }[]
  onChange: (v: T) => void
  className?: string
  size?: 'sm' | 'md'
  label?: string
}) {
  const trackRef = useRef<HTMLDivElement>(null)
  const btnMapRef = useRef<Map<T, HTMLButtonElement>>(new Map())
  const [pill, setPill] = useState<{ left: number; width: number; ready: boolean }>({ left: 0, width: 0, ready: false })

  const measure = useCallback(() => {
    const activeBtn = btnMapRef.current.get(value)
    if (!activeBtn || activeBtn.offsetWidth <= 0) return
    setPill({ left: activeBtn.offsetLeft, width: activeBtn.offsetWidth, ready: true })
  }, [value])

  useLayoutEffect(() => {
    measure()
  }, [measure, options.length, size])

  useEffect(() => {
    const el = trackRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => measure())
    ro.observe(el)
    return () => ro.disconnect()
  }, [measure])

  return (
    <div
      ref={trackRef}
      role="radiogroup"
      aria-label={label}
      className={cn(
        'relative inline-flex shrink-0 items-center gap-0.5 rounded-md border border-line-subtle bg-inset p-0.5',
        className,
      )}
    >
      {pill.ready && (
        <span
          aria-hidden
          style={{
            width: pill.width,
            transform: `translate3d(${pill.left}px, 0, 0)`,
          }}
          className="pointer-events-none absolute top-0.5 bottom-0.5 left-0 rounded-[6px] bg-raised shadow-[0_1px_3px_rgb(0_0_0/0.1),0_0_0_1px_var(--border-subtle)] transition-[transform,width] duration-(--dur-base) ease-spring dark:shadow-[0_1px_3px_rgb(0_0_0/0.5),inset_0_1px_0_rgb(255_255_255/0.07)]"
        />
      )}
      {options.map((o) => (
        <SegmentedItem
          key={o.value}
          active={o.value === value}
          size={size}
          icon={o.icon}
          label={o.label}
          title={o.title}
          hasPill={pill.ready}
          onSelect={() => onChange(o.value)}
          registerBtn={(node) => {
            if (node) btnMapRef.current.set(o.value, node)
            else btnMapRef.current.delete(o.value)
          }}
        />
      ))}
    </div>
  )
}

export interface SelectOption<T extends string = string> {
  value: T
  label: ReactNode
  icon?: ReactNode
  description?: string
  disabled?: boolean
}

export interface SelectProps<T extends string = string> {
  value: T
  options: SelectOption<T>[]
  onChange: (value: T) => void
  placeholder?: string
  size?: 'sm' | 'md'
  align?: 'left' | 'right'
  width?: number
  disabled?: boolean
  className?: string
  'aria-label'?: string
}

const SELECT_EXIT_MS = 130

export function Select<T extends string = string>({
  value,
  options,
  onChange,
  placeholder = '请选择',
  size = 'md',
  align = 'left',
  width,
  disabled,
  className,
  'aria-label': ariaLabel,
}: SelectProps<T>): JSX.Element {
  const listboxId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const exitTimerRef = useRef<number>(0)

  const [mounted, setMounted] = useState(false)
  const [closing, setClosing] = useState(false)
  const isOpen = mounted && !closing

  const selectedIndex = options.findIndex((o) => o.value === value)
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined
  const [highlightIdx, setHighlightIdx] = useState<number>(() => (selectedIndex >= 0 ? selectedIndex : 0))

  const closeMenu = useCallback((restoreFocus = false) => {
    setClosing(true)
    if (exitTimerRef.current) window.clearTimeout(exitTimerRef.current)
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
    exitTimerRef.current = window.setTimeout(
      () => {
        exitTimerRef.current = 0
        setMounted(false)
        setClosing(false)
      },
      reduced ? 10 : SELECT_EXIT_MS,
    )
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
  }, [])

  const openMenu = useCallback(
    (initialIdx?: number) => {
      if (disabled || options.length === 0) return
      if (exitTimerRef.current) {
        window.clearTimeout(exitTimerRef.current)
        exitTimerRef.current = 0
      }
      const fallbackIdx =
        initialIdx !== undefined
          ? initialIdx
          : selectedIndex >= 0 && !options[selectedIndex]?.disabled
            ? selectedIndex
            : options.findIndex((o) => !o.disabled)
      setHighlightIdx(Math.max(0, fallbackIdx))
      setClosing(false)
      setMounted(true)
    },
    [disabled, options, selectedIndex],
  )

  useEffect(
    () => () => {
      if (exitTimerRef.current) window.clearTimeout(exitTimerRef.current)
    },
    [],
  )

  useEffect(() => {
    if (disabled && isOpen) closeMenu(false)
  }, [disabled, isOpen, closeMenu])

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    const menu = menuRef.current
    if (!trigger || !menu) return
    const rect = trigger.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const pad = 8
    const gap = 6

    const menuW = Math.min(vw - pad * 2, width ?? Math.max(Math.round(rect.width), 160))
    const rawLeft = align === 'right' ? rect.right - menuW : rect.left
    const left = Math.max(pad, Math.min(Math.round(rawLeft), vw - menuW - pad))

    // Temporarily lift maxHeight constraint to read true content scrollHeight
    const naturalH = Math.min(320, menu.scrollHeight)
    const spaceBelow = vh - rect.bottom - gap - pad
    const spaceAbove = rect.top - gap - pad
    const placeAbove = naturalH > spaceBelow && spaceAbove > spaceBelow

    const maxH = Math.min(320, Math.max(108, placeAbove ? spaceAbove : spaceBelow))
    const actualH = Math.min(naturalH, maxH)
    const rawTop = placeAbove ? rect.top - gap - actualH : rect.bottom + gap
    const top = Math.max(pad, Math.min(Math.round(rawTop), vh - actualH - pad))

    menu.style.width = `${menuW}px`
    menu.style.left = `${left}px`
    menu.style.top = `${top}px`
    menu.style.maxHeight = `${maxH}px`
    menu.style.transformOrigin = `${placeAbove ? 'bottom' : 'top'} ${align === 'right' ? 'right' : 'left'}`
  }, [align, width])

  useLayoutEffect(() => {
    if (!mounted) return
    updatePosition()
    const menu = menuRef.current
    if (!menu) return
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => updatePosition()) : null
    ro?.observe(menu)
    const onScroll = (e: Event) => {
      if (menu.contains(e.target as Node)) return
      updatePosition()
    }
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [mounted, updatePosition, options.length])

  useEffect(() => {
    if (!isOpen) return
    const activeEl = menuRef.current?.querySelector<HTMLElement>(`[data-opt-idx="${highlightIdx}"]`)
    activeEl?.scrollIntoView?.({ block: 'nearest' })
  }, [isOpen, highlightIdx])

  useEffect(() => {
    if (!isOpen) return
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null
      if (t && (triggerRef.current?.contains(t) || menuRef.current?.contains(t))) return
      closeMenu(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const enabledIndices = options.map((o, i) => (!o.disabled ? i : -1)).filter((i) => i >= 0)
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeMenu(true)
        return
      }
      if (e.key === 'Tab') {
        closeMenu(false)
        return
      }
      if (!enabledIndices.length) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault()
        e.stopPropagation()
        setHighlightIdx((cur) => {
          const pos = enabledIndices.indexOf(cur)
          if (e.key === 'Home') return enabledIndices[0]
          if (e.key === 'End') return enabledIndices[enabledIndices.length - 1]
          if (e.key === 'ArrowDown') {
            return pos < 0 ? enabledIndices[0] : enabledIndices[(pos + 1) % enabledIndices.length]
          }
          return pos < 0
            ? enabledIndices[enabledIndices.length - 1]
            : enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length]
        })
        return
      }
      if (e.key === 'Enter' || e.key === ' ') {
        const picked = options[highlightIdx]
        if (picked && !picked.disabled) {
          e.preventDefault()
          e.stopPropagation()
          onChange(picked.value)
          closeMenu(true)
        }
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [isOpen, options, highlightIdx, onChange, closeMenu])

  const onTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || isOpen) return
    const enabledIndices = options.map((o, i) => (!o.disabled ? i : -1)).filter((i) => i >= 0)
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      openMenu()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      openMenu(enabledIndices.length ? enabledIndices[enabledIndices.length - 1] : 0)
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-activedescendant={isOpen ? `${listboxId}-opt-${highlightIdx}` : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        onKeyDown={onTriggerKeyDown}
        onClick={() => (isOpen ? closeMenu(true) : openMenu())}
        className={cn(
          'inline-flex shrink-0 items-center justify-between gap-2 border border-line bg-surface text-left font-medium text-ink shadow-sm select-none',
          'transition-[background-color,border-color,box-shadow,transform] duration-(--dur-fast) ease-out',
          'hover:border-line-strong hover:bg-hover active:scale-[0.985]',
          'focus-visible:border-[color-mix(in_oklab,var(--accent)_55%,var(--border-strong))] focus-visible:shadow-[0_0_0_3px_var(--accent-softer)] focus-visible:outline-none',
          'disabled:pointer-events-none disabled:opacity-50',
          isOpen && 'border-[color-mix(in_oklab,var(--accent)_55%,var(--border-strong))] shadow-[0_0_0_3px_var(--accent-softer)]',
          size === 'sm' ? 'h-8 rounded-sm px-2.5 text-[12px] md:h-7' : 'h-9 rounded-md px-3 text-[13px] md:h-8',
          className,
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {selectedOption?.icon && (
            <span className="inline-flex shrink-0 text-ink-2 [&_svg]:size-3.5">{selectedOption.icon}</span>
          )}
          <span className={cn('truncate', !selectedOption && 'font-normal text-ink-4')}>
            {selectedOption ? selectedOption.label : placeholder}
          </span>
        </span>
        <IconChevronDown
          width={14}
          height={14}
          className={cn(
            'shrink-0 text-ink-3 transition-transform duration-200 ease-spring',
            isOpen && 'rotate-180 text-ink',
          )}
        />
      </button>

      {mounted &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            data-floating-panel
            data-floating-open={closing ? undefined : '1'}
            data-closing={closing ? '1' : undefined}
            onMouseDown={(e) => e.stopPropagation()}
            className={cn(
              'glass-popover fixed z-[260] overflow-y-auto overscroll-contain rounded-xl p-1 outline-none',
              closing
                ? 'pointer-events-none animate-[qj-pop-exit_130ms_var(--ease-out)_forwards]'
                : 'animate-[qj-spring-pop_175ms_var(--ease-spring)_both]',
            )}
          >
            {options.map((opt, i) => {
              const isSelected = opt.value === value
              const isHighlighted = i === highlightIdx
              return (
                <div
                  key={String(opt.value) + i}
                  id={`${listboxId}-opt-${i}`}
                  data-opt-idx={i}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={opt.disabled || undefined}
                  onMouseEnter={() => {
                    if (!opt.disabled) setHighlightIdx(i)
                  }}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (opt.disabled) return
                    onChange(opt.value)
                    closeMenu(true)
                  }}
                  className={cn(
                    'group flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors duration-100 select-none',
                    opt.description ? 'min-h-10 items-start py-2' : 'min-h-8',
                    opt.disabled
                      ? 'pointer-events-none opacity-40'
                      : isHighlighted
                        ? 'bg-hover text-ink'
                        : 'text-ink hover:bg-hover',
                    isSelected && 'font-medium',
                  )}
                >
                  {opt.icon && (
                    <span
                      className={cn(
                        'inline-flex shrink-0 [&_svg]:size-[15px]',
                        opt.description && 'mt-0.5',
                        isSelected ? 'text-accent' : 'text-ink-3 group-hover:text-ink-2',
                      )}
                    >
                      {opt.icon}
                    </span>
                  )}
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate leading-snug">{opt.label}</span>
                    {opt.description && (
                      <span className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug font-normal text-ink-3">
                        {opt.description}
                      </span>
                    )}
                  </span>
                  <span className={cn('inline-flex size-4 shrink-0 items-center justify-center', opt.description && 'mt-0.5')}>
                    {isSelected && (
                      <IconCheck
                        width={14}
                        height={14}
                        className="text-accent animate-[qj-spring-pop_180ms_var(--ease-spring)_both]"
                      />
                    )}
                  </span>
                </div>
              )
            })}
          </div>,
          document.body,
        )}
    </>
  )
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
  className,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  label: string
  disabled?: boolean
  className?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-[19px] w-[32px] shrink-0 items-center rounded-full transition-colors duration-(--dur-base) ease-out disabled:opacity-45',
        checked ? 'bg-accent' : 'bg-line-strong',
        className,
      )}
    >
      <span
        className={cn(
          'absolute left-[2px] size-[15px] rounded-full bg-white shadow-[0_1px_2px_rgb(0_0_0/0.25)] transition-transform duration-(--dur-base) ease-spring',
          checked && 'translate-x-[13px]',
        )}
      />
    </button>
  )
}

export const inputClass = cn(
  'w-full rounded-md border border-line bg-surface px-3 text-[13px] text-ink shadow-[inset_0_1px_1px_rgb(0_0_0/0.02)]',
  'transition-[border-color,box-shadow,background-color] duration-(--dur-fast) ease-out placeholder:text-ink-4',
  'hover:border-line-strong focus:border-[color-mix(in_oklab,var(--accent)_55%,var(--border-strong))] focus:shadow-[0_0_0_3px_var(--accent-softer)] focus:outline-none',
  'disabled:opacity-60',
)

export function Input({ className, ref, ...rest }: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) {
  return <input ref={ref} {...rest} className={cn(inputClass, 'h-10 md:h-8.5', className)} />
}

export function Textarea({
  className,
  ref,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { ref?: Ref<HTMLTextAreaElement> }) {
  return <textarea ref={ref} {...rest} className={cn(inputClass, 'min-h-20 resize-y py-2 leading-relaxed', className)} />
}

/** A labelled form control. */
export function Field({ label, hint, children, className }: { label?: ReactNode; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={cn('flex flex-col gap-1.5', className)}>
      {label && <span className="text-[12px] font-medium text-ink-2">{label}</span>}
      {children}
      {hint && <span className="text-[11.5px] leading-relaxed text-ink-3">{hint}</span>}
    </label>
  )
}

/** Small section caption (sidebar groups, settings sections). */
export function Caption({ children, className, action }: { children: ReactNode; className?: string; action?: ReactNode }) {
  return (
    <div className={cn('flex h-7 items-center justify-between gap-2 px-2 text-[11.5px] font-medium tracking-wide text-ink-4', className)}>
      <span className="truncate">{children}</span>
      {action}
    </div>
  )
}

/** Empty / loading / error placeholder for a page or panel. */
export function EmptyState({
  icon,
  title,
  children,
  action,
  className,
}: {
  icon?: ReactNode
  title: ReactNode
  children?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex animate-rise flex-col items-center justify-center gap-2 px-6 py-16 text-center', className)}>
      {icon && <div className="mb-1 grid size-11 place-items-center rounded-xl bg-inset text-ink-3 [&_svg]:size-5">{icon}</div>}
      <div className="text-[14px] font-semibold text-ink">{title}</div>
      {children && <div className="max-w-sm text-[12.5px] leading-relaxed text-ink-3">{children}</div>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  )
}

export function Loading({ className, label = '加载中…' }: { className?: string; label?: string }) {
  return (
    <div className={cn('flex animate-fade items-center justify-center gap-2 py-24 text-[12.5px] text-ink-3 [animation-delay:180ms]', className)}>
      <Spinner size={14} />
      {label}
    </div>
  )
}

export type Tone = 'accent' | 'neutral' | 'warn' | 'success' | 'danger'
const TONES: Record<Tone, string> = {
  accent: 'bg-accent-soft text-accent',
  neutral: 'bg-active text-ink-3',
  warn: 'bg-[color-mix(in_oklab,var(--warning)_14%,transparent)] text-warning',
  success: 'bg-[color-mix(in_oklab,var(--success)_13%,transparent)] text-success',
  danger: 'bg-[color-mix(in_oklab,var(--danger)_11%,transparent)] text-danger',
}

export function Badge({ tone = 'neutral', children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] leading-none font-medium whitespace-nowrap',
        TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  )
}
