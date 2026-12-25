import { describe, expect, it } from 'vitest'
import {
  clampZoom,
  computeFittedBox,
  computeZoomAtPoint,
  MAX_ZOOM,
  MIN_ZOOM,
  parseSvgIntrinsicSize,
} from './MediaLightbox'

describe('MediaLightbox math & SVG vector helpers', () => {
  it('clamps zoom safely within [0.25x, 8x]', () => {
    expect(clampZoom(0.05)).toBe(MIN_ZOOM)
    expect(clampZoom(1)).toBe(1)
    expect(clampZoom(25)).toBe(MAX_ZOOM)
    expect(clampZoom(Number.NaN)).toBe(1)
  })

  it('keeps the focal point stationary during cursor-anchored wheel/pinch zoom', () => {
    const prevZoom = 1
    const nextZoom = 2.5
    const cursorX = 120
    const cursorY = -80
    const panX = 20
    const panY = -10

    const next = computeZoomAtPoint(prevZoom, nextZoom, cursorX, cursorY, panX, panY)
    expect(next.zoom).toBe(2.5)
    // Scene coordinate under cursor before zoom: (cursor - pan) / prevZoom
    const sceneXBefore = (cursorX - panX) / prevZoom
    const sceneYBefore = (cursorY - panY) / prevZoom
    // Scene coordinate under cursor after zoom: (cursor - next.pan) / next.zoom
    const sceneXAfter = (cursorX - next.panX) / next.zoom
    const sceneYAfter = (cursorY - next.panY) / next.zoom
    expect(sceneXAfter).toBeCloseTo(sceneXBefore, 5)
    expect(sceneYAfter).toBeCloseTo(sceneYBefore, 5)
  })

  it('parses intrinsic dimensions from SVG viewBox or width/height attributes', () => {
    expect(parseSvgIntrinsicSize('<svg viewBox="0 0 1280 720" xmlns="http://www.w3.org/2000/svg"></svg>')).toEqual({
      width: 1280,
      height: 720,
    })
    expect(parseSvgIntrinsicSize('<svg width="640px" height="480px"></svg>')).toEqual({
      width: 640,
      height: 480,
    })
    expect(parseSvgIntrinsicSize('<svg></svg>')).toEqual({
      width: 800,
      height: 520,
    })
  })

  it('computes fitted stage box without upscaling tiny diagrams past 1.5x', () => {
    const large = computeFittedBox(2400, 1200, 1064, 864)
    expect(large.width).toBeLessThanOrEqual(1000)
    expect(large.height).toBeLessThanOrEqual(800)
    expect(large.width / large.height).toBeCloseTo(2, 1)

    const tiny = computeFittedBox(100, 80, 1200, 900)
    expect(tiny.fitScale).toBe(1.5)
    expect(tiny.width).toBe(150)
    expect(tiny.height).toBe(120)
  })
})
