// Shared spatial layout primitives for workspace & settings pages:
// bold display gravity at top, quiet metadata, breathable cards/lists, and header breadcrumbs.
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { IconChevron } from './icons'
import { cn } from './ui'

export function PageBody({ children, className, wide }: { children: ReactNode; className?: string; wide?: boolean }) {
  return (
    <main
      id="main-content"
      tabIndex={-1}
      className={cn(
        'mx-auto w-full animate-rise px-5 pt-7 pb-28 outline-none md:px-10 md:pt-11',
        wide ? 'max-w-[1120px]' : 'max-w-[960px]',
        className,
      )}
    >
      {children}
    </main>
  )
}

export function PageTitle({ children, sub, action, className }: { children: ReactNode; sub?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn('mb-8 flex flex-wrap items-end justify-between gap-4', className)}>
      <div className="min-w-0 flex-1">
        <h1 className="m-0 text-[28px] leading-[1.14] font-bold tracking-[-0.028em] text-ink md:text-[33px]">{children}</h1>
        {sub && <p className="mt-1.5 mb-0 max-w-xl text-[12px] leading-relaxed text-ink-3">{sub}</p>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-1.5">{action}</div>}
    </div>
  )
}

export function Section({ title, icon, count, action, children, className }: { title: ReactNode; icon?: ReactNode; count?: number; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('mt-10 first:mt-0', className)}>
      <div className="mb-3.5 flex min-h-7 flex-wrap items-center gap-2">
        {icon && <span className="flex shrink-0 text-ink-3 [&_svg]:size-4">{icon}</span>}
        <h2 className="m-0 text-[13px] leading-5 font-semibold tracking-[0.01em] text-ink-2">{title}</h2>
        {!!count && (
          <span className="tabular rounded-full bg-active px-2 py-0.5 text-[11px] leading-none font-medium text-ink-3">
            {count}
          </span>
        )}
        <span className="flex-1" />
        {action}
      </div>
      {children}
    </section>
  )
}

/** Elevated list container for breathable rows (recent documents, trash, shares, shared nodes). */
export function RowList({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('overflow-hidden rounded-2xl border border-line-subtle bg-surface shadow-card', className)}>{children}</div>
}

export const rowClass = cn(
  'group flex min-h-[54px] items-center gap-3.5 px-4 py-3 text-[13.5px] text-ink transition-colors duration-(--dur-fast)',
  'border-b border-line-subtle last:border-b-0 hover:bg-hover',
)

/** Tactile icon tile at the start of a row or card. */
export function RowIcon({ children, accent }: { children: ReactNode; accent?: boolean }) {
  return (
    <span
      className={cn(
        'grid size-8.5 shrink-0 place-items-center rounded-xl transition-[background-color,color,transform] duration-(--dur-fast) group-hover:scale-[1.03] [&_svg]:size-[15.5px]',
        accent ? 'bg-accent-softer text-accent' : 'bg-inset text-ink-3 group-hover:bg-active group-hover:text-ink-2',
      )}
    >
      {children}
    </span>
  )
}

/** Header breadcrumbs: links for ancestors, crisp bold label for current page. */
export function Crumb({ to, icon, children, current }: { to?: string; icon?: ReactNode; children: ReactNode; current?: boolean }) {
  const inner = (
    <>
      {icon}
      <span className="truncate">{children}</span>
    </>
  )
  if (to)
    return (
      <>
        <Link
          to={to}
          className="-ml-1 inline-flex max-w-[32vw] min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-ink-2 transition-colors duration-(--dur-fast) hover:bg-hover hover:text-ink @xl:max-w-[190px]"
        >
          {inner}
        </Link>
        <IconChevron width={13} height={13} className="shrink-0 text-ink-4 @max-lg:hidden" />
      </>
    )
  return (
    <span
      aria-current={current ? 'page' : undefined}
      className={cn(
        'inline-flex min-w-0 items-center gap-1.5 truncate px-0.5',
        current ? 'max-w-[156px] font-semibold text-ink @2xl:max-w-[260px] @max-lg:hidden' : 'font-semibold text-ink',
      )}
    >
      {inner}
    </span>
  )
}
