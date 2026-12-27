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
import { cn, IconButton } from './ui'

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

const HUD_ICON_BTN =
  'size-8 md:size-8 rounded-full text-white/85 hover:bg-white/16 hover:text-white active:scale-92'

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

  const [lightBackdrop, setLightBackdrop] = useState<boolean>(() => {
    if (cur?.svgMarkup) return !isDark()
    if (isVector) return true
    return !isDark()
  })

  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [rotation, setRotation] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [wheeling, setWheeling] = useState(false)
  const wheelTimerRef = useRef<number>(0)
  const [intrinsic, setIntrinsic] = useState<{ width: number; height: number }>({ width: 800, height: 520 })
  const [fetchedSvgText, setFetchedSvgText] = useState<string>('')
  const stageRef = useRef<HTMLDivElement>(null)
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: typeof window !== 'undefined' ? window.innerWidth : 1200,
    height: typeof window !== 'undefined' ? Math.max(240, window.innerHeight - 160) : 740,
  })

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

  useEffect(
    () => () => {
      if (wheelTimerRef.current) window.clearTimeout(wheelTimerRef.current)
    },
    [],
  )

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
    // Reserve breathing room for the floating top & bottom glass HUD capsules so media is never occluded
    const hudReserve = items.length > 1 ? 188 : 132
    const update = () =>
      setStageSize({
        width: Math.max(240, (el.clientWidth || 1000) - (items.length > 1 ? 72 : 16)),
        height: Math.max(220, (el.clientHeight || 700) - hudReserve),
      })
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [items.length])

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

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      setWheeling(true)
      if (wheelTimerRef.current) window.clearTimeout(wheelTimerRef.current)
      wheelTimerRef.current = window.setTimeout(() => setWheeling(false), 120)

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
    if ((e.target as HTMLElement).closest('button, a, [data-hud]')) return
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
      window.setTimeout(() => URL.revokeObjectURL(url), 5000)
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
      window.setTimeout(() => URL.revokeObjectURL(dlUrl), 5000)
      toast('已导出高清 PNG')
    } catch (err: any) {
      toast(err.message || '导出 PNG 失败')
    }
  }

  if (!cur) return null

  const zoomPct = Math.round(zoom * 100)
  const isAtFit = Math.abs(zoom - 1) < 0.04 && Math.abs(pan.x) < 4 && Math.abs(pan.y) < 4
  const springActive = !dragging && !wheeling

  // Vector SVGs scale via explicit layout dimensions so curves & glyphs remain razor-sharp at 800%
  const vectorWidth = Math.max(24, Math.round(fitted.width * zoom))
  const vectorHeight = Math.max(24, Math.round(fitted.height * zoom))

  return (
    <div
      data-modal
      role="dialog"
      aria-modal="true"
      aria-label={cur.title || '媒体灯箱预览'}
      className="fixed inset-0 z-[280] flex animate-fade flex-col bg-black/84 text-white select-none backdrop-blur-md"
    >
      {/* Floating Frosted-Glass Top HUD Capsules (zero collision on 390px mobile & 1440px desktop) */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2.5 px-3 pt-[calc(12px+var(--safe-t))] sm:px-5 sm:pt-4">
        {/* Top-Left Title & Counter Capsule */}
        <div
          data-hud
          className="pointer-events-auto flex max-w-[calc(100vw-156px)] min-w-0 items-center gap-2 rounded-full bg-white/10 px-3.5 py-1.5 shadow-[0_8px_28px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.16)] ring-1 ring-white/14 backdrop-blur-xl sm:max-w-[440px]"
        >
          <span className="truncate text-[12.5px] font-medium text-white/95">{cur.title || cur.alt || '预览'}</span>
          {items.length > 1 && (
            <span className="tabular shrink-0 rounded-full bg-white/14 px-2 py-0.5 font-mono text-[10.5px] text-white/80">
              {idx + 1}/{items.length}
            </span>
          )}
          {isVector && (
            <span className="shrink-0 rounded-full bg-[#2f89e8]/30 px-2 py-0.5 text-[10px] font-semibold tracking-wide text-blue-200 max-sm:hidden">
              SVG
            </span>
          )}
        </div>

        {/* Top-Right Export / Download / Close Capsule */}
        <div
          data-hud
          className="pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-full bg-white/10 p-1 shadow-[0_8px_28px_rgba(0,0,0,0.42),inset_0_1px_0_rgba(255,255,255,0.16)] ring-1 ring-white/14 backdrop-blur-xl"
        >
          <IconButton label="导出高清 PNG" tooltipSide="bottom" onClick={exportPng} className={HUD_ICON_BTN}>
            <IconImage width={15} height={15} />
          </IconButton>
          <IconButton
            label={isVector ? '下载 SVG 源文件' : '下载原图'}
            tooltipSide="bottom"
            onClick={downloadOriginal}
            className={HUD_ICON_BTN}
          >
            <IconDownload width={15} height={15} />
          </IconButton>
          <span aria-hidden className="mx-0.5 h-4 w-px bg-white/16" />
          <IconButton label="关闭 (Esc)" tooltipSide="bottom" onClick={onClose} className={HUD_ICON_BTN}>
            <IconClose width={16} height={16} />
          </IconButton>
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
        onClick={(e) => {
          if (e.target === e.currentTarget && isAtFit) onClose()
        }}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, a, [data-hud]')) return
          const rect = e.currentTarget.getBoundingClientRect()
          const cx = e.clientX - (rect.left + rect.width / 2)
          const cy = e.clientY - (rect.top + rect.height / 2)
          toggleFitOrActual(cx, cy)
        }}
      >
        {items.length > 1 && (
          <IconButton
            label="上一张 (←)"
            tooltipSide="right"
            onClick={(e) => {
              e.stopPropagation()
              setIdx((i) => (i - 1 + items.length) % items.length)
            }}
            className="absolute left-3 z-20 size-10 rounded-full bg-white/10 text-white/90 shadow-2xl ring-1 ring-white/16 backdrop-blur-xl hover:bg-white/20 hover:text-white md:size-10 sm:left-4"
          >
            <IconBack width={18} height={18} />
          </IconButton>
        )}

        <div
          data-modal-panel
          className={cn(
            'pointer-events-none flex items-center justify-center rounded-2xl shadow-[0_24px_70px_rgba(0,0,0,0.62)] ring-1',
            lightBackdrop ? 'bg-[#fbfbfa] p-3 text-[#191919] ring-black/10' : 'bg-[#17171a] p-3 text-white ring-white/12',
          )}
          style={{
            transform: isVector
              ? `translate3d(${pan.x}px, ${pan.y}px, 0) rotate(${rotation}deg)`
              : `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom}) rotate(${rotation}deg)`,
            transition: springActive
              ? 'transform 240ms var(--ease-spring), background-color 180ms var(--ease-out)'
              : 'background-color 180ms var(--ease-out)',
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
                transition: springActive ? 'width 240ms var(--ease-spring), height 240ms var(--ease-spring)' : undefined,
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
              className="block rounded-lg object-contain select-none"
            />
          )}
        </div>

        {items.length > 1 && (
          <IconButton
            label="下一张 (→)"
            tooltipSide="left"
            onClick={(e) => {
              e.stopPropagation()
              setIdx((i) => (i + 1) % items.length)
            }}
            className="absolute right-3 z-20 size-10 rounded-full bg-white/10 text-white/90 shadow-2xl ring-1 ring-white/16 backdrop-blur-xl hover:bg-white/20 hover:text-white md:size-10 sm:right-4"
          >
            <IconForward width={18} height={18} />
          </IconButton>
        )}
      </div>

      {/* Floating Frosted-Glass Bottom HUD Dock & Optional Filmstrip */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex flex-col items-center gap-2.5 px-3 pb-[calc(14px+var(--safe-b))] sm:pb-5">
        {/* Zoom / Fit / Rotate / Contrast Floating Capsule */}
        <div
          data-hud
          className="pointer-events-auto flex items-center gap-0.5 rounded-full bg-white/10 p-1 shadow-[0_12px_36px_rgba(0,0,0,0.5),inset_0_1px_0_rgba(255,255,255,0.16)] ring-1 ring-white/15 backdrop-blur-xl"
        >
          <IconButton
            label="缩小 (-)"
            tooltipSide="top"
            disabled={zoom <= MIN_ZOOM}
            onClick={() => stepZoom(0.8)}
            className={HUD_ICON_BTN}
          >
            <IconZoomOut width={15} height={15} />
          </IconButton>

          <button
            type="button"
            aria-label={isAtFit ? '切换到 1:1 原始比例' : '重置缩放 (0)'}
            onClick={() => toggleFitOrActual()}
            className="tabular h-7 min-w-12 rounded-full px-2 font-mono text-[11.5px] font-medium text-white/90 transition-[background-color,transform] duration-150 ease-spring hover:bg-white/14 hover:text-white active:scale-94"
          >
            {zoomPct}%
          </button>

          <IconButton
            label="放大 (+)"
            tooltipSide="top"
            disabled={zoom >= MAX_ZOOM}
            onClick={() => stepZoom(1.25)}
            className={HUD_ICON_BTN}
          >
            <IconZoomIn width={15} height={15} />
          </IconButton>

          <span aria-hidden className="mx-0.5 h-4 w-px bg-white/16" />

          <IconButton
            label={isAtFit ? '1:1 原始比例' : '适应屏幕 (0)'}
            tooltipSide="top"
            active={!isAtFit}
            onClick={() => toggleFitOrActual()}
            className={cn(HUD_ICON_BTN, !isAtFit && 'bg-white/20 text-white shadow-none')}
          >
            <IconMaximize width={14} height={14} />
          </IconButton>

          <IconButton
            label="顺时针旋转 90° (R)"
            tooltipSide="top"
            onClick={() => setRotation((r) => (r + 90) % 360)}
            className={HUD_ICON_BTN}
          >
            <IconRotateCw width={14} height={14} />
          </IconButton>

          <IconButton
            label="切换浅色/深色画布底色"
            tooltipSide="top"
            active={lightBackdrop}
            onClick={() => setLightBackdrop((v) => !v)}
            className={cn(HUD_ICON_BTN, lightBackdrop && 'bg-white/20 text-white shadow-none')}
          >
            <IconContrast width={14} height={14} />
          </IconButton>
        </div>

        {/* Floating Gallery Filmstrip Capsule when multiple items exist */}
        {items.length > 1 && (
          <div
            data-hud
            role="tablist"
            aria-label="文档媒体胶片导航"
            className="no-scrollbar pointer-events-auto flex max-w-[min(92vw,680px)] items-center gap-1.5 overflow-x-auto rounded-2xl bg-white/10 p-1.5 shadow-[0_12px_36px_rgba(0,0,0,0.5),inset_0_1px_0_rgba(255,255,255,0.14)] ring-1 ring-white/14 backdrop-blur-xl"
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
                  aria-label={it.title || `第 ${i + 1} 项`}
                  onClick={() => setIdx(i)}
                  className={cn(
                    'relative h-10 w-14 shrink-0 overflow-hidden rounded-lg border bg-white/92 p-0.5 transition-[transform,opacity,border-color] duration-150 ease-spring',
                    active ? 'scale-105 border-accent ring-2 ring-accent' : 'border-white/20 opacity-60 hover:opacity-100',
                  )}
                >
                  {thumbSrc && <img src={thumbSrc} alt="" className="size-full object-contain" loading="lazy" />}
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
