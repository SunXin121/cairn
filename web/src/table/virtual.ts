// Lightweight 1D list & 2D responsive grid viewport windowing hooks for Bitable views
// (Kanban columns, Gallery cards, MobileRecordCards, Calendar popovers, Chart DrillDownDrawer).

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

function isScrollableY(el: HTMLElement): boolean {
  const oy = getComputedStyle(el).overflowY
  return oy === 'auto' || oy === 'scroll' || oy === 'overlay'
}

function findScrollContainer(el: HTMLElement | null): { scroller: HTMLElement | null; self: boolean } {
  if (!el) return { scroller: null, self: false }
  if (isScrollableY(el)) return { scroller: el, self: true }
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (isScrollableY(p)) return { scroller: p, self: false }
  }
  return { scroller: null, self: false }
}

/**
 * Virtualizes a 1D vertical list of `count` items using an estimated item pitch (auto-calibrated
 * from rendered `[data-vrow]` elements when available), exposing `[start..end)` plus `before` and
 * `after` pixel offsets (usable as wrapper `paddingTop`/`paddingBottom` or spacer divs).
 */
export function useVirtualList<T extends HTMLElement>(count: number, estimateHeight: number, overscan = 8) {
  const [container, containerRef] = useState<T | null>(null)
  const [pitch, setPitch] = useState(estimateHeight)
  const [range, setRange] = useState<[number, number]>(() => [0, Math.min(count, 32)])
  const pitchRef = useRef(pitch)
  pitchRef.current = pitch
  const countRef = useRef(count)
  countRef.current = count

  const recompute = useCallback(() => {
    const n = countRef.current
    if (!container || typeof window === 'undefined') {
      setRange((prev) => {
        const end = Math.min(n, 32)
        return prev[0] === 0 && prev[1] === end ? prev : [0, end]
      })
      return
    }
    const { scroller, self } = findScrollContainer(container)
    let relTop: number
    let viewH: number
    if (self && scroller) {
      relTop = -scroller.scrollTop
      viewH = scroller.clientHeight
    } else if (scroller) {
      relTop = container.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      viewH = scroller.clientHeight
    } else {
      relTop = container.getBoundingClientRect().top
      viewH = window.innerHeight
    }
    const h = Math.max(12, pitchRef.current)
    const start = Math.max(0, Math.min(n, Math.floor(-relTop / h) - overscan))
    const end = Math.max(start, Math.min(n, Math.ceil((viewH - relTop) / h) + overscan))
    setRange((prev) => (prev[0] === start && prev[1] === end ? prev : [start, end]))
  }, [container, overscan])

  useEffect(() => {
    if (!container || typeof window === 'undefined') return
    const { scroller } = findScrollContainer(container)
    const target: HTMLElement | Window = scroller ?? window
    let raf = 0
    const onScroll = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(recompute)
    }
    target.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      cancelAnimationFrame(raf)
      target.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
    }
  }, [container, recompute])

  useLayoutEffect(recompute, [recompute, count, pitch])

  useLayoutEffect(() => {
    if (!container || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const first = container.querySelector<HTMLElement>('[data-vrow]')
      if (!first) return
      const second = first.nextElementSibling as HTMLElement | null
      let h = 0
      if (second && second.hasAttribute('data-vrow')) {
        h = second.getBoundingClientRect().top - first.getBoundingClientRect().top
      }
      if (h <= 4) {
        const cs = getComputedStyle(first)
        const parentGap = parseFloat(getComputedStyle(container).rowGap) || 0
        h = first.getBoundingClientRect().height + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0) + parentGap
      }
      if (h > 8 && Math.abs(h - pitchRef.current) > 1) {
        setPitch(h)
      }
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(container)
    return () => ro.disconnect()
  }, [container, count])

  const start = Math.min(range[0], count)
  const end = Math.min(Math.max(start, range[1]), count)
  return {
    containerRef,
    start,
    end,
    before: Math.max(0, start * pitch),
    after: Math.max(0, (count - end) * pitch),
  }
}

/**
 * Virtualizes a responsive multi-column CSS grid (`repeat(auto-fill, minmax(minColW, 1fr))`)
 * by measuring available width -> column count -> virtualized row window `[start..end)`.
 */
export function useVirtualGrid<T extends HTMLElement>(
  count: number,
  opts: { minColWidth: number; gap: number; estimateRowHeight: number; overscanRows?: number },
) {
  const { minColWidth, gap, estimateRowHeight, overscanRows = 3 } = opts
  const [container, containerRef] = useState<T | null>(null)
  const [cols, setCols] = useState(4)
  const [rowPitch, setRowPitch] = useState(estimateRowHeight + gap)
  const [rowRange, setRowRange] = useState<[number, number]>([0, 10])

  const colsRef = useRef(cols)
  colsRef.current = cols
  const pitchRef = useRef(rowPitch)
  pitchRef.current = rowPitch
  const countRef = useRef(count)
  countRef.current = count

  const recompute = useCallback(() => {
    const c = Math.max(1, colsRef.current)
    const totalRows = Math.ceil(countRef.current / c)
    if (!container || typeof window === 'undefined') {
      setRowRange((prev) => {
        const endR = Math.min(totalRows, 10)
        return prev[0] === 0 && prev[1] === endR ? prev : [0, endR]
      })
      return
    }
    const { scroller, self } = findScrollContainer(container)
    let relTop: number
    let viewH: number
    if (self && scroller) {
      relTop = -scroller.scrollTop
      viewH = scroller.clientHeight
    } else if (scroller) {
      relTop = container.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      viewH = scroller.clientHeight
    } else {
      relTop = container.getBoundingClientRect().top
      viewH = window.innerHeight
    }
    const h = Math.max(24, pitchRef.current)
    const r0 = Math.max(0, Math.min(totalRows, Math.floor(-relTop / h) - overscanRows))
    const r1 = Math.max(r0, Math.min(totalRows, Math.ceil((viewH - relTop) / h) + overscanRows))
    setRowRange((prev) => (prev[0] === r0 && prev[1] === r1 ? prev : [r0, r1]))
  }, [container, overscanRows])

  useLayoutEffect(() => {
    if (!container || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const cs = getComputedStyle(container)
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
      const innerW = Math.max(1, container.clientWidth - padX)
      const isPhone = typeof window !== 'undefined' && window.innerWidth <= 600
      const activeGap = isPhone ? 10 : gap
      const nextCols = isPhone ? 2 : Math.max(1, Math.floor((innerW + activeGap) / (minColWidth + activeGap)))
      if (nextCols !== colsRef.current) {
        colsRef.current = nextCols
        setCols(nextCols)
      }
      const card = container.querySelector<HTMLElement>('[data-vcard]')
      if (card) {
        const h = card.getBoundingClientRect().height + activeGap
        if (h > 24 && Math.abs(h - pitchRef.current) > 2) {
          pitchRef.current = h
          setRowPitch(h)
        }
      }
      recompute()
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(container)
    return () => ro.disconnect()
  }, [container, minColWidth, gap, recompute, count])

  useEffect(() => {
    if (!container || typeof window === 'undefined') return
    const { scroller } = findScrollContainer(container)
    const target: HTMLElement | Window = scroller ?? window
    let raf = 0
    const onScroll = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(recompute)
    }
    target.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      cancelAnimationFrame(raf)
      target.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
    }
  }, [container, recompute])

  useLayoutEffect(recompute, [recompute, count, cols, rowPitch])

  const totalRows = Math.ceil(count / Math.max(1, cols))
  const startRow = Math.min(rowRange[0], totalRows)
  const endRow = Math.min(Math.max(startRow, rowRange[1]), totalRows)
  const start = Math.min(count, startRow * cols)
  const end = Math.min(count, endRow * cols)
  return {
    containerRef,
    cols,
    gap,
    start,
    end,
    before: Math.max(0, startRow * rowPitch),
    after: Math.max(0, (totalRows - endRow) * rowPitch),
  }
}
