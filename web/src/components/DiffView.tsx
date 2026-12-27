import { diffChars, diffLines, type Change } from 'diff'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { IconCheck, IconChevronsUpDown } from './icons'
import { cn } from './ui'

type Row =
  | { kind: 'same' | 'add' | 'del'; text: string; oldNo?: number; newNo?: number; inline?: ReactNode }
  | { kind: 'fold'; id: number; count: number; rows: Row[] }

const CONTEXT = 3
const MAX_LINE_EDIT_DISTANCE = 2500
const MAX_INLINE_HUNK_LINES = 120
const MAX_INLINE_CHARS = 1200
const INITIAL_RENDER_ROWS = 400
const RENDER_STEP_ROWS = 400

function splitLines(v: string) {
  if (!v) return []
  const lines = v.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** Linear O(N) anchor fallback when edit distance exceeds Myers' maxEditLength budget on huge documents. */
function fastFallbackDiff(oldText: string, newText: string): Change[] {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  let head = 0
  const minLen = Math.min(a.length, b.length)
  while (head < minLen && a[head] === b[head]) head++
  let tailA = a.length - 1
  let tailB = b.length - 1
  while (tailA >= head && tailB >= head && a[tailA] === b[tailB]) {
    tailA--
    tailB--
  }
  const out: Change[] = []
  const push = (value: string, added?: boolean, removed?: boolean) => {
    if (!value) return
    out.push({ value, count: 0, added: !!added, removed: !!removed })
  }
  if (head > 0) push(a.slice(0, head).join('\n') + '\n')

  const freqA = new Map<string, number>()
  const posA = new Map<string, number>()
  for (let i = head; i <= tailA; i++) {
    freqA.set(a[i], (freqA.get(a[i]) ?? 0) + 1)
    posA.set(a[i], i)
  }
  const freqB = new Map<string, number>()
  for (let j = head; j <= tailB; j++) freqB.set(b[j], (freqB.get(b[j]) ?? 0) + 1)

  let curA = head
  let curB = head
  for (let j = head; j <= tailB; j++) {
    const line = b[j]
    if (freqA.get(line) === 1 && freqB.get(line) === 1) {
      const i = posA.get(line)!
      if (i >= curA) {
        if (i > curA) push(a.slice(curA, i).join('\n') + '\n', false, true)
        if (j > curB) push(b.slice(curB, j).join('\n') + '\n', true, false)
        let run = 1
        while (i + run <= tailA && j + run <= tailB && a[i + run] === b[j + run]) run++
        push(a.slice(i, i + run).join('\n') + '\n')
        curA = i + run
        curB = j + run
        j = curB - 1
      }
    }
  }
  if (curA <= tailA) push(a.slice(curA, tailA + 1).join('\n') + '\n', false, true)
  if (curB <= tailB) push(b.slice(curB, tailB + 1).join('\n') + '\n', true, false)
  if (tailA + 1 < a.length) push(a.slice(tailA + 1).join('\n') + '\n')
  return out
}

/** Character-level highlight for a removed/added line pair (works for CJK text without spaces). */
function inlinePair(a: string, b: string): [ReactNode, ReactNode] | null {
  if (a.length + b.length > MAX_INLINE_CHARS) return null
  const parts = diffChars(a, b, { maxEditLength: 350 })
  if (!parts) return null
  const same = parts.filter((p) => !p.added && !p.removed).reduce((n, p) => n + p.value.length, 0)
  if (same < Math.min(a.length, b.length) * 0.3) return null
  const markCls = (side: 'del' | 'add') =>
    side === 'add'
      ? 'rounded-[3px] bg-(--c-add-mark) px-0.5 text-inherit'
      : 'rounded-[3px] bg-(--c-del-mark) px-0.5 text-inherit line-through decoration-current/40'
  const render = (side: 'del' | 'add') =>
    parts.map((p, i) => {
      if (p.added && side === 'del') return null
      if (p.removed && side === 'add') return null
      return p.added || p.removed ? (
        <mark key={i} className={markCls(side)}>
          {p.value}
        </mark>
      ) : (
        <span key={i}>{p.value}</span>
      )
    })
  return [render('del'), render('add')]
}

function buildRows(oldText: string, newText: string): { rows: Row[]; added: number; removed: number } {
  const parts = diffLines(oldText, newText, { maxEditLength: MAX_LINE_EDIT_DISTANCE }) ?? fastFallbackDiff(oldText, newText)
  const flat: Row[] = []
  let o = 1
  let n = 1
  let added = 0
  let removed = 0
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    const lines = splitLines(p.value)
    if (p.removed && parts[i + 1]?.added) {
      const next = splitLines(parts[i + 1].value)
      const canInline = lines.length <= MAX_INLINE_HUNK_LINES && next.length <= MAX_INLINE_HUNK_LINES
      const dels: Row[] = []
      const adds: Row[] = []
      lines.forEach((t, k) => {
        const pair = canInline && next[k] !== undefined ? inlinePair(t, next[k]) : null
        dels.push({ kind: 'del', text: t, oldNo: o++, inline: pair?.[0] })
        if (pair) adds[k] = { kind: 'add', text: next[k], inline: pair[1] }
      })
      next.forEach((t, k) => {
        adds[k] = { ...(adds[k] ?? { kind: 'add', text: t }), newNo: n++ } as Row
      })
      removed += lines.length
      added += next.length
      flat.push(...dels, ...adds)
      i++
      continue
    }
    for (const t of lines) {
      if (p.added) {
        flat.push({ kind: 'add', text: t, newNo: n++ })
        added++
      } else if (p.removed) {
        flat.push({ kind: 'del', text: t, oldNo: o++ })
        removed++
      } else flat.push({ kind: 'same', text: t, oldNo: o++, newNo: n++ })
    }
  }

  const rows: Row[] = []
  let run: Row[] = []
  let foldId = 0
  const flush = (atStart: boolean, atEnd: boolean) => {
    const keepHead = atStart ? 0 : CONTEXT
    const keepTail = atEnd ? 0 : CONTEXT
    if (run.length > keepHead + keepTail + 2) {
      rows.push(...run.slice(0, keepHead))
      const hidden = run.slice(keepHead, run.length - keepTail)
      rows.push({ kind: 'fold', id: foldId++, count: hidden.length, rows: hidden })
      rows.push(...run.slice(run.length - keepTail))
    } else rows.push(...run)
    run = []
  }
  let seenChange = false
  for (const r of flat) {
    if (r.kind === 'same') run.push(r)
    else {
      flush(!seenChange, false)
      seenChange = true
      rows.push(r)
    }
  }
  flush(!seenChange, true)
  return { rows, added, removed }
}

const foldBtnClass =
  'flex w-full cursor-pointer items-center gap-1.5 border-y border-line-subtle bg-inset/75 px-3 py-1 text-left font-sans text-[11.5px] text-ink-3 transition-colors hover:bg-hover hover:text-accent'

export default function DiffView({
  oldText,
  newText,
  oldLabel,
  newLabel,
}: {
  oldText: string
  newText: string
  oldLabel: string
  newLabel: string
}) {
  const { rows, added, removed } = useMemo(() => buildRows(oldText, newText), [oldText, newText])
  const [open, setOpen] = useState<Set<number>>(new Set())
  const [visibleCount, setVisibleCount] = useState(INITIAL_RENDER_ROWS)
  const sentinelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setOpen(new Set())
    setVisibleCount(INITIAL_RENDER_ROWS)
  }, [oldText, newText])

  useEffect(() => {
    const el = sentinelRef.current
    if (!el || visibleCount >= rows.length || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setVisibleCount((c) => Math.min(rows.length, c + RENDER_STEP_ROWS))
      },
      { rootMargin: '600px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [visibleCount, rows.length])

  const renderRow = (r: Row, key: string | number): ReactNode => {
    if (r.kind === 'fold') {
      if (open.has(r.id)) return r.rows.map((x, i) => renderRow(x, `${key}-${i}`))
      return (
        <button
          key={key}
          type="button"
          aria-label={`展开 ${r.count} 行未变化内容`}
          className={foldBtnClass}
          onClick={() => setOpen(new Set([...open, r.id]))}
        >
          <IconChevronsUpDown width={12.5} height={12.5} className="shrink-0 opacity-75" />
          <span className="tabular font-mono text-[11px]">+{r.count}</span>
        </button>
      )
    }
    return (
      <div
        key={key}
        className={cn('flex min-w-0', r.kind === 'add' && 'bg-(--c-add-bg)', r.kind === 'del' && 'bg-(--c-del-bg)')}
      >
        <span className="tabular w-8 shrink-0 pr-1 text-right text-[11.5px] text-ink-4 select-none md:w-11 md:pr-2">
          {r.oldNo ?? ''}
        </span>
        <span className="tabular w-8 shrink-0 pr-1 text-right text-[11.5px] text-ink-4 select-none md:w-11 md:pr-2">
          {r.newNo ?? ''}
        </span>
        <span
          className={cn(
            'w-4 shrink-0 select-none',
            r.kind === 'add' ? 'text-success' : r.kind === 'del' ? 'text-danger' : 'text-ink-4',
          )}
        >
          {r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ' '}
        </span>
        <span className="min-w-0 flex-1 pr-3 whitespace-pre-wrap break-words">{r.inline ?? (r.text || ' ')}</span>
      </div>
    )
  }

  const shown = visibleCount < rows.length ? rows.slice(0, visibleCount) : rows

  return (
    <div className="mx-auto max-w-[1000px] px-2.5 pt-2 pb-16 md:px-6 md:pt-4 md:pb-20">
      <div className="sticky top-0 z-10 mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-line-subtle bg-(--glass-bg,color-mix(in_oklab,var(--bg-editor)_84%,transparent)) px-3 py-2 text-[12px] text-ink-2 backdrop-blur-xl">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-(--c-del-bg) px-2 py-0.5 text-[11.5px] font-medium text-danger">
          <span>−</span>
          <span className="truncate">{oldLabel}</span>
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-full bg-(--c-add-bg) px-2 py-0.5 text-[11.5px] font-medium text-success">
          <span>+</span>
          <span className="truncate">{newLabel}</span>
        </span>
        <span className="flex-1" />
        <span className="tabular inline-flex items-center gap-2 font-mono text-[11.5px] font-semibold">
          <span className="text-success">+{added}</span>
          <span className="text-danger">−{removed}</span>
        </span>
      </div>

      {added === 0 && removed === 0 ? (
        <div className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-line-subtle bg-surface/60 px-4 py-12 text-center text-[12.5px] text-ink-3">
          <IconCheck width={18} height={18} className="text-success" />
          <span>无差异</span>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-line-subtle bg-surface/50 font-mono text-[12.8px] leading-[1.62] shadow-2xs">
          {shown.map((r, i) => renderRow(r, i))}
          {visibleCount < rows.length && (
            <div ref={sentinelRef}>
              <button
                type="button"
                aria-label={`继续加载其余 ${rows.length - visibleCount} 行差异`}
                className={foldBtnClass}
                onClick={() => setVisibleCount((c) => Math.min(rows.length, c + RENDER_STEP_ROWS))}
              >
                <IconChevronsUpDown width={12.5} height={12.5} />
                <span className="tabular font-mono text-[11px]">+{rows.length - visibleCount}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
