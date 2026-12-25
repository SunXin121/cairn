import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isDark } from '../theme'
import { mount, toast } from './dialog'
import {
  IconBack,
  IconClose,
  IconContrast,
  IconDownload,
  IconForward,
  IconImage,
  IconMaximize,
  IconRotateCw,
  IconZoomIn,
  IconZoomOut,
} from './icons'
import { cn } from './ui'

export interface LightboxItem {
  kind: 'image' | 'svg'
  /** URL for raster images or external `.svg` attachments (Excalidraw / draw.io) */
  src?: string
  /** Inline `<svg>` markup (e.g. Mermaid diagrams) */
  svgMarkup?: string
  title?: string
  alt?: string
}

export const MIN_ZOOM = 0.25
export const MAX_ZOOM = 8

export function clampZoom(z: number): number {
  if (!Number.isFinite(z)) return 1
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(z.toFixed(4))))
}

/**
 * Computes cursor-anchored pan after changing zoom from `prevZoom` to `nextZoom`.
 * `cursorX` / `cursorY` are coordinates relative to the stage center (0, 0).
 */
export function computeZoomAtPoint(
  prevZoom: number,
  nextZoom: number,
  cursorX: number,
  cursorY: number,
  panX: number,
  panY: number,
): { zoom: number; panX: number; panY: number } {
  const z = clampZoom(nextZoom)
  if (prevZoom <= 0 || z === prevZoom) return { zoom: z, panX, panY }
  const ratio = z / prevZoom
  return {
    zoom: z,
    panX: cursorX - (cursorX - panX) * ratio,
    panY: cursorY - (cursorY - panY) * ratio,
  }
}

/** Extracts intrinsic width & height from an `<svg>` string (`viewBox` or `width`/`height`). */
export function parseSvgIntrinsicSize(svgText: string): { width: number; height: number } {
  const head = svgText.slice(0, 1200)
  const vb = /\bviewBox\s*=\s*["']\s*([-\d.]+)[\s,]+([-\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(head)
  const vbW = vb ? Number(vb[3]) : 0
  const vbH = vb ? Number(vb[4]) : 0

  const wm = /\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(head)
  const hm = /\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(head)
  const attrW = wm ? Number(wm[1]) : 0
  const attrH = hm ? Number(hm[1]) : 0

  if (vbW > 0 && vbH > 0) return { width: vbW, height: vbH }
  if (attrW > 0 && attrH > 0) return { width: attrW, height: attrH }
  return { width: 800, height: 520 }
}

/** Fits `(intrinsicW, intrinsicH)` inside `(stageW, stageH)` without upscaling past 1.5x intrinsic. */
export function computeFittedBox(
  intrinsicW: number,
  intrinsicH: number,
  stageW: number,
  stageH: number,
): { width: number; height: number; fitScale: number } {
  const w = Math.max(1, intrinsicW)
  const h = Math.max(1, intrinsicH)
  const maxW = Math.max(160, stageW - 64)
  const maxH = Math.max(160, stageH - 64)
  const fitScale = Math.min(maxW / w, maxH / h, 1.5)
  return {
    width: Math.max(32, Math.round(w * fitScale)),
    height: Math.max(32, Math.round(h * fitScale)),
    fitScale,
  }
}

function svgToDataUrl(svgText: string): string {
  let normalized = svgText.trim()
  if (!/\bxmlns=/.test(normalized)) {
    normalized = normalized.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalized)}`
}

/** Collects all images, Mermaid diagrams, and Excalidraw/draw.io SVGs inside `root` in DOM order. */
export function collectDocumentMedia(root: HTMLElement, targetEl?: Element | null): { items: LightboxItem[]; index: number } {
  const items: LightboxItem[] = []
  let index = 0
  const candidates = root.querySelectorAll<HTMLElement>(
    '.ink-diagram svg, .ink-drawing img, .qj-image-block img, .ProseMirror img',
  )
  const seenNodes = new Set<Element>()

  candidates.forEach((el) => {
    if (seenNodes.has(el)) return
    if (el.closest('.bt-embed')) return
    seenNodes.add(el)

    let item: LightboxItem | null = null
    if (el.tagName.toLowerCase() === 'svg') {
      const clone = el.cloneNode(true) as SVGSVGElement
      const rect = el.getBoundingClientRect()
      if (!clone.getAttribute('viewBox') && rect.width > 0 && rect.height > 0) {
        clone.setAttribute('viewBox', `0 0 ${Math.round(rect.width)} ${Math.round(rect.height)}`)
      }
      item = {
        kind: 'svg',
        svgMarkup: new XMLSerializer().serializeToString(clone),
        title: 'Mermaid 图表',
      }
    } else if (el instanceof HTMLImageElement) {
      const src = el.getAttribute('src') || el.src
      if (!src) return
      const isSvg = /\.svg(?:[?#]|$)/i.test(src) || Boolean(el.closest('.ink-drawing'))
      const caption =
        el.closest('figure')?.querySelector('figcaption')?.textContent?.trim() ||
        el.getAttribute('alt')?.trim() ||
        (el.closest('.ink-drawing-excalidraw') ? 'Excalidraw 画板' : el.closest('.ink-drawing-drawio') ? 'draw.io 流程图' : '图片')
      item = {
        kind: isSvg ? 'svg' : 'image',
        src,
        title: caption,
        alt: el.alt,
      }
    }

    if (!item) return
    const curIdx = items.length
    items.push(item)
    if (targetEl && (el === targetEl || el.contains(targetEl) || targetEl.contains(el))) {
      index = curIdx
    }
  })

  return { items, index }
}

export function openMediaLightbox(items: LightboxItem[], initialIndex = 0) {
  if (!items.length) return
  mount((close) => <MediaLightbox items={items} initialIndex={initialIndex} onClose={close} />)
}

export default function MediaLightbox({
  items,
  initialIndex = 0,
  onClose,
}: {
  items: LightboxItem[]
  initialIndex?: number
  onClose: () => void
}) {
  const [idx, setIdx] = useState(() => Math.max(0, Math.min(items.length - 1, initialIndex)))
  const cur = items[idx]
  const isVector = cur?.kind === 'svg' || Boolean(cur?.src && /\.svg(?:[?#]|$)/i.test(cur.src))

  // Default backdrop: vector diagrams (Excalidraw, draw.io, transparent black-line SVGs) start on
  // a crisp light paper card when they come from drawings; Mermaid dark SVGs follow theme; users
  // can invert backdrop anytime with 1 click!
  const [lightBackdrop, setLightBackdrop] = useState<boolean>(() => {
    if (cur?.svgMarkup) return !isDark()
    if (isVector) return true
    return !isDark()
  })

  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [rotation, setRotation] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [intrinsic, setIntrinsic] = useState<{ width: number; height: number }>({ width: 800, height: 520 })
  const [fetchedSvgText, setFetchedSvgText] = useState<string>('')
  const stageRef = useRef<HTMLDivElement>(null)
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: typeof window !== 'undefined' ? window.innerWidth : 1200,
    height: typeof window !== 'undefined' ? window.innerHeight - 120 : 760,
  })

  // Active pointers for mouse drag & two-finger mobile pinch-to-zoom
  const pointers = useRef<Map<number, { x: number; y: number }>>(new Map())
  const gestureRef = useRef<{
    lastMidX: number
    lastMidY: number
    lastDist: number
  } | null>(null)

  const resetTransform = useCallback(() => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setRotation(0)
  }, [])

  useEffect(() => {
    resetTransform()
    setFetchedSvgText('')
    if (!cur) return
    if (cur.svgMarkup) {
      setIntrinsic(parseSvgIntrinsicSize(cur.svgMarkup))
      setLightBackdrop(!isDark())
    } else if (cur.src && /\.svg(?:[?#]|$)/i.test(cur.src)) {
      setLightBackdrop(true)
      let cancelled = false
      fetch(cur.src, { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.text() : ''))
        .then((txt) => {
          if (cancelled || !txt) return
          setFetchedSvgText(txt)
          setIntrinsic(parseSvgIntrinsicSize(txt))
        })
        .catch(() => {})
      return () => {
        cancelled = true
      }
    }
  }, [idx, cur, resetTransform])

  useEffect(() => {
    const el = stageRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => setStageSize({ width: el.clientWidth || 1000, height: el.clientHeight || 700 })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevOverflow
    }
  }, [])

  const fitted = useMemo(
    () => computeFittedBox(intrinsic.width, intrinsic.height, stageSize.width, stageSize.height),
    [intrinsic, stageSize],
  )

  const oneToOneZoom = useMemo(() => {
    const z = clampZoom(1 / (fitted.fitScale || 1))
    return Math.abs(z - 1) < 0.08 ? 2 : z
  }, [fitted.fitScale])

  const stepZoom = useCallback(
    (factor: number, cx = 0, cy = 0) => {
      setZoom((prevZ) => {
        const res = computeZoomAtPoint(prevZ, prevZ * factor, cx, cy, pan.x, pan.y)
        setPan({ x: res.panX, y: res.panY })
        return res.zoom
      })
    },
    [pan.x, pan.y],
  )

  const toggleFitOrActual = useCallback(
    (cx = 0, cy = 0) => {
      if (Math.abs(zoom - 1) > 0.04 || Math.abs(pan.x) > 4 || Math.abs(pan.y) > 4) {
        setZoom(1)
        setPan({ x: 0, y: 0 })
      } else {
        const res = computeZoomAtPoint(zoom, oneToOneZoom, cx, cy, pan.x, pan.y)
        setZoom(res.zoom)
        setPan({ x: res.panX, y: res.panY })
      }
    },
    [zoom, pan.x, pan.y, oneToOneZoom],
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      } else if (e.key === 'ArrowLeft' && items.length > 1) {
        e.preventDefault()
        setIdx((i) => (i - 1 + items.length) % items.length)
      } else if (e.key === 'ArrowRight' && items.length > 1) {
        e.preventDefault()
        setIdx((i) => (i + 1) % items.length)
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        stepZoom(1.25)
      } else if (e.key === '-') {
        e.preventDefault()
        stepZoom(0.8)
      } else if (e.key === '0') {
        e.preventDefault()
        resetTransform()
      } else if (e.key.toLowerCase() === 'r' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        setRotation((r) => (r + 90) % 360)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [items.length, onClose, stepZoom, resetTransform])

  // Non-passive wheel listener for smooth cursor-anchored zooming without scrolling the page
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const cx = e.clientX - (rect.left + rect.width / 2)
      const cy = e.clientY - (rect.top + rect.height / 2)
      const delta = -e.deltaY * (e.deltaMode === 1 ? 24 : 1)
      const factor = Math.exp(Math.max(-0.6, Math.min(0.6, delta * 0.0018)))
      setZoom((prevZ) => {
        setPan((prevPan) => {
          const res = computeZoomAtPoint(prevZ, prevZ * factor, cx, cy, prevPan.x, prevPan.y)
          return { x: res.panX, y: res.panY }
        })
        return clampZoom(prevZ * factor)
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const syncGestureSeed = () => {
    const pts = [...pointers.current.values()]
    if (pts.length === 1) {
      gestureRef.current = { lastMidX: pts[0].x, lastMidY: pts[0].y, lastDist: 0 }
    } else if (pts.length >= 2) {
      const [a, b] = pts
      gestureRef.current = {
        lastMidX: (a.x + b.x) / 2,
        lastMidY: (a.y + b.y) / 2,
        lastDist: Math.hypot(b.x - a.x, b.y - a.y),
      }
    } else {
      gestureRef.current = null
    }
  }

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a')) return
    e.currentTarget.setPointerCapture(e.pointerId)
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    setDragging(true)
    syncGestureSeed()
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const g = gestureRef.current
    if (!g) return
    const pts = [...pointers.current.values()]
    if (pts.length === 1) {
      const dx = pts[0].x - g.lastMidX
      const dy = pts[0].y - g.lastMidY
      g.lastMidX = pts[0].x
      g.lastMidY = pts[0].y
      setPan((p) => ({ x: p.x + dx, y: p.y + dy }))
    } else if (pts.length >= 2) {
      const [a, b] = pts
      const midX = (a.x + b.x) / 2
      const midY = (a.y + b.y) / 2
      const dist = Math.hypot(b.x - a.x, b.y - a.y)
      const dx = midX - g.lastMidX
      const dy = midY - g.lastMidY
      const rect = stageRef.current?.getBoundingClientRect()
      const cx = rect ? midX - (rect.left + rect.width / 2) : 0
      const cy = rect ? midY - (rect.top + rect.height / 2) : 0
      const factor = g.lastDist > 8 && dist > 8 ? dist / g.lastDist : 1
      g.lastMidX = midX
      g.lastMidY = midY
      g.lastDist = dist
      setZoom((prevZ) => {
        setPan((prevPan) => {
          const shifted = { x: prevPan.x + dx, y: prevPan.y + dy }
          const res = computeZoomAtPoint(prevZ, prevZ * factor, cx, cy, shifted.x, shifted.y)
          return { x: res.panX, y: res.panY }
        })
        return clampZoom(prevZ * factor)
      })
    }
  }

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId)
    if (pointers.current.size === 0) setDragging(false)
    syncGestureSeed()
  }

  const svgSourceUrl = useMemo(() => {
    if (!cur) return ''
    if (cur.svgMarkup) return svgToDataUrl(cur.svgMarkup)
    if (fetchedSvgText) return svgToDataUrl(fetchedSvgText)
    return cur.src ?? ''
  }, [cur, fetchedSvgText])

  const fileStem = useMemo(() => {
    const raw = (cur?.title || cur?.alt || 'cairn-media').replace(/[\\/:*?"<>|]+/g, '-').trim()
    return raw || 'cairn-media'
  }, [cur])

  const downloadOriginal = () => {
    if (!cur) return
    const a = document.createElement('a')
    if (cur.svgMarkup || fetchedSvgText) {
      const blob = new Blob([cur.svgMarkup || fetchedSvgText], { type: 'image/svg+xml;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      a.href = url
      a.download = fileStem.endsWith('.svg') ? fileStem : `${fileStem}.svg`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 5000)
      return
    }
    if (cur.src) {
      a.href = cur.src
      a.download = fileStem
      a.target = '_blank'
      a.rel = 'noreferrer'
      document.body.appendChild(a)
      a.click()
      a.remove()
    }
  }

  const exportPng = async () => {
    if (!cur) return
    try {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      const url = isVector ? svgSourceUrl : (cur.src ?? '')
      if (!url) return
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('无法加载图像进行 PNG 导出'))
        img.src = url
      })
      const scale = 2
      const baseW = Math.max(1, intrinsic.width || img.naturalWidth || 800)
      const baseH = Math.max(1, intrinsic.height || img.naturalHeight || 600)
      const rad = ((rotation % 360) * Math.PI) / 180
      const swapped = rotation % 180 !== 0
      const canvas = document.createElement('canvas')
      canvas.width = Math.round((swapped ? baseH : baseW) * scale)
      canvas.height = Math.round((swapped ? baseW : baseH) * scale)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('无法创建导出画布')
      ctx.fillStyle = lightBackdrop ? '#ffffff' : '#18181b'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.save()
      ctx.translate(canvas.width / 2, canvas.height / 2)
      ctx.rotate(rad)
      ctx.drawImage(img, (-baseW * scale) / 2, (-baseH * scale) / 2, baseW * scale, baseH * scale)
      ctx.restore()
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 编码失败'))), 'image/png'),
      )
      const dlUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = dlUrl
      a.download = `${fileStem.replace(/\.(svg|png|jpe?g|webp|gif)$/i, '')}.png`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(dlUrl), 5000)
      toast('已导出高清 PNG')
    } catch (err: any) {
      toast(err.message || '导出 PNG 失败')
    }
  }

  if (!cur) return null

  const zoomPct = Math.round(zoom * 100)
  const isAtFit = Math.abs(zoom - 1) < 0.04 && Math.abs(pan.x) < 4 && Math.abs(pan.y) < 4
  const toolBtn =
    'inline-flex h-8 items-center justify-center gap-1 rounded-lg px-2 text-[12px] font-medium text-white/85 transition-colors hover:bg-white/14 hover:text-white disabled:opacity-40'

  // Vector SVGs scale via explicit layout width & height (NOT GPU bitmap scale!) so glyphs and
  // vector lines remain razor-sharp at up to 800% zoom!
  const vectorWidth = Math.max(24, Math.round(fitted.width * zoom))
  const vectorHeight = Math.max(24, Math.round(fitted.height * zoom))

  return (
    <div
      data-modal
      role="dialog"
      aria-modal="true"
      aria-label={cur.title || '媒体灯箱预览'}
      className="fixed inset-0 z-[280] flex animate-fade flex-col bg-black/88 text-white select-none backdrop-blur-xs"
    >
      {/* Top Toolbar */}
      <div className="flex min-h-13 shrink-0 flex-wrap items-center gap-1 border-b border-white/10 bg-black/45 px-3 py-1.5 pt-[calc(6px+var(--safe-t))] md:px-4">
        <div className="flex min-w-0 items-center gap-2 pr-2">
          <span className="truncate text-[13px] font-medium text-white/95">{cur.title || cur.alt || '预览'}</span>
          {items.length > 1 && (
            <span className="tabular shrink-0 rounded-full bg-white/12 px-2 py-0.5 text-[11px] text-white/75">
              {idx + 1} / {items.length}
            </span>
          )}
          {isVector && <span className="shrink-0 rounded bg-accent/30 px-1.5 py-0.5 text-[10.5px] font-semibold text-blue-200 max-sm:hidden">矢量无损</span>}
        </div>

        <span className="flex-1" />

        <div className="flex flex-wrap items-center gap-0.5">
          <button type="button" className={toolBtn} title="缩小 (-)" aria-label="缩小" disabled={zoom <= MIN_ZOOM} onClick={() => stepZoom(0.8)}>
            <IconZoomOut width={15} height={15} />
          </button>
          <span className="tabular min-w-12 text-center font-mono text-[12px] text-white/85">{zoomPct}%</span>
          <button type="button" className={toolBtn} title="放大 (+)" aria-label="放大" disabled={zoom >= MAX_ZOOM} onClick={() => stepZoom(1.25)}>
            <IconZoomIn width={15} height={15} />
          </button>
          <button
            type="button"
            className={toolBtn}
            title={isAtFit ? '切换到 1:1 原始比例（或双击画面）' : '适应屏幕 (0)'}
            onClick={() => toggleFitOrActual()}
          >
            <IconMaximize width={14} height={14} />
            <span className="max-sm:hidden">{isAtFit ? '1:1' : '适应屏幕'}</span>
          </button>
          <button
            type="button"
            className={toolBtn}
            title="顺时针旋转 90° (R)"
            aria-label="旋转 90°"
            onClick={() => setRotation((r) => (r + 90) % 360)}
          >
            <IconRotateCw width={14} height={14} />
            <span className="max-md:hidden">旋转</span>
          </button>
          <button
            type="button"
            className={cn(toolBtn, lightBackdrop && 'bg-white/16 text-white')}
            title="切换画布浅色/深色底色（适配透明背景线条图）"
            onClick={() => setLightBackdrop((v) => !v)}
          >
            <IconContrast width={14} height={14} />
            <span className="max-md:hidden">底色反转</span>
          </button>
          <button type="button" className={toolBtn} title="导出高清 PNG 图片" onClick={exportPng}>
            <IconImage width={14} height={14} />
            <span className="max-lg:hidden">导出 PNG</span>
          </button>
          <button type="button" className={toolBtn} title={isVector ? '下载原始 SVG' : '下载原图'} onClick={downloadOriginal}>
            <IconDownload width={14} height={14} />
            <span className="max-lg:hidden">{isVector ? '下载 SVG' : '下载原图'}</span>
          </button>
          <span className="mx-1 h-4 w-px bg-white/15" />
          <button type="button" className={toolBtn} title="关闭 (Esc)" aria-label="关闭" onClick={onClose}>
            <IconClose width={17} height={17} />
          </button>
        </div>
      </div>

      {/* Interactive Pan & Zoom Stage */}
      <div
        ref={stageRef}
        className={cn(
          'relative flex min-h-0 flex-1 items-center justify-center overflow-hidden touch-none',
          dragging ? 'cursor-grabbing' : 'cursor-grab',
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, a')) return
          const rect = e.currentTarget.getBoundingClientRect()
          const cx = e.clientX - (rect.left + rect.width / 2)
          const cy = e.clientY - (rect.top + rect.height / 2)
          toggleFitOrActual(cx, cy)
        }}
      >
        {items.length > 1 && (
          <button
            type="button"
            aria-label="上一张"
            title="上一张 (←)"
            className="absolute left-3 z-10 grid size-10 place-items-center rounded-full bg-black/50 text-white/90 ring-1 ring-white/15 transition-colors hover:bg-black/75"
            onClick={(e) => {
              e.stopPropagation()
              setIdx((i) => (i - 1 + items.length) % items.length)
            }}
          >
            <IconBack width={18} height={18} />
          </button>
        )}

        <div
          className={cn(
            'pointer-events-none flex items-center justify-center rounded-xl shadow-2xl transition-colors duration-150',
            lightBackdrop ? 'bg-[#fbfbfa] p-3 text-[#191919]' : 'bg-[#18181b] p-3 text-white',
          )}
          style={{
            transform: isVector
              ? `translate3d(${pan.x}px, ${pan.y}px, 0) rotate(${rotation}deg)`
              : `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom}) rotate(${rotation}deg)`,
            willChange: isVector ? undefined : 'transform',
          }}
        >
          {isVector ? (
            <img
              src={svgSourceUrl}
              alt={cur.alt || cur.title || ''}
              draggable={false}
              style={{
                width: vectorWidth,
                height: vectorHeight,
                maxWidth: 'none',
                maxHeight: 'none',
              }}
              className="block select-none"
            />
          ) : (
            <img
              src={cur.src}
              alt={cur.alt || cur.title || ''}
              draggable={false}
              onLoad={(e) => {
                const im = e.currentTarget
                if (im.naturalWidth > 0 && im.naturalHeight > 0) {
                  setIntrinsic({ width: im.naturalWidth, height: im.naturalHeight })
                }
              }}
              style={{
                width: fitted.width,
                height: fitted.height,
              }}
              className="block rounded-md object-contain select-none"
            />
          )}
        </div>

        {items.length > 1 && (
          <button
            type="button"
            aria-label="下一张"
            title="下一张 (→)"
            className="absolute right-3 z-10 grid size-10 place-items-center rounded-full bg-black/50 text-white/90 ring-1 ring-white/15 transition-colors hover:bg-black/75"
            onClick={(e) => {
              e.stopPropagation()
              setIdx((i) => (i + 1) % items.length)
            }}
          >
            <IconForward width={18} height={18} />
          </button>
        )}
      </div>

      {/* Bottom Gallery Filmstrip */}
      {items.length > 1 && (
        <div
          role="tablist"
          aria-label="文档媒体胶片导航"
          className="no-scrollbar flex shrink-0 items-center justify-center gap-2 overflow-x-auto border-t border-white/10 bg-black/55 px-4 py-2 pb-[calc(8px+var(--safe-b))]"
        >
          {items.map((it, i) => {
            const thumbSrc = it.svgMarkup ? svgToDataUrl(it.svgMarkup) : it.src
            const active = i === idx
            return (
              <button
                key={i}
                type="button"
                role="tab"
                aria-selected={active}
                title={it.title || `第 ${i + 1} 项`}
                onClick={() => setIdx(i)}
                className={cn(
                  'relative h-11 w-16 shrink-0 overflow-hidden rounded-md border bg-white/90 p-0.5 transition-all',
                  active ? 'scale-105 border-accent ring-2 ring-accent' : 'border-white/20 opacity-65 hover:opacity-100',
                )}
              >
                {thumbSrc && <img src={thumbSrc} alt="" className="size-full object-contain" loading="lazy" />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
