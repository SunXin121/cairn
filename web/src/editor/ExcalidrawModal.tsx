// Externalized on-demand Excalidraw Whiteboard Modal (0 bytes embedded in Go binary!).
// Loads Excalidraw + stylesheet dynamically at runtime from configurable `cfg.excalidraw_url`
// or default CDN (`esm.sh` + `cdn.jsdelivr.net`, whitelisted in `pageCSP()`), mounting via a
// pinned React runtime from the same ESM origin so hooks never collide with Cairn's React 19
// instance, while preserving 100% lossless `.excalidraw` scene + `.svg` preview round-trip.

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { getConfig, uploadFile } from '../api'
import { confirmDialog, toast } from '../components/dialog'
import { IconCheck, IconClose, IconEdit } from '../components/icons'
import { IconButton, Loading, Spinner } from '../components/ui'
import { parseDrawing, prefersDark } from './previews'

interface RemoteExcalidrawBundle {
  Excalidraw: any
  exportToSvg: (opts: any) => Promise<SVGSVGElement>
  serializeAsJSON: (elements: readonly any[], appState: any, files: any, type: 'local' | 'database') => string
  createElement: (type: any, props: any, ...children: any[]) => any
  createRoot: (container: Element) => { render: (node: any) => void; unmount: () => void }
}

const DEFAULT_EXCALIDRAW_ASSET_CDN = 'https://cdn.jsdelivr.net/npm/@excalidraw/excalidraw@0.18.1/dist/prod/'
const DEFAULT_EXCALIDRAW_CSS_URL = 'https://cdn.jsdelivr.net/npm/@excalidraw/excalidraw@0.18.1/dist/prod/index.css'
const DEFAULT_EXCALIDRAW_ESM_URL =
  'https://esm.sh/@excalidraw/excalidraw@0.18.1?deps=react@18.3.1,react-dom@18.3.1'
const DEFAULT_REACT_ESM_URL = 'https://esm.sh/react@18.3.1'
const DEFAULT_REACT_DOM_ESM_URL = 'https://esm.sh/react-dom@18.3.1/client'

// Bypass Vite static import analysis so `@excalidraw/excalidraw` is never bundled.
const importRemoteEsm = new Function('u', 'return import(u)') as (url: string) => Promise<any>

function ensureStylesheet(href: string): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve()
  const existing = document.querySelector<HTMLLinkElement>(`link[data-qj-excalidraw-css="${href}"]`)
  if (existing) return Promise.resolve()
  return new Promise((resolve) => {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = href
    link.crossOrigin = 'anonymous'
    link.setAttribute('data-qj-excalidraw-css', href)
    link.onload = () => resolve()
    link.onerror = () => resolve()
    document.head.appendChild(link)
  })
}

function resolveExcalidrawUrls(configuredUrl?: string): {
  assetPath: string
  cssUrl: string
  esmUrl: string
  customModule: boolean
} {
  const raw = configuredUrl?.trim()
  if (!raw) {
    return {
      assetPath: DEFAULT_EXCALIDRAW_ASSET_CDN,
      cssUrl: DEFAULT_EXCALIDRAW_CSS_URL,
      esmUrl: DEFAULT_EXCALIDRAW_ESM_URL,
      customModule: false,
    }
  }
  if (/\.(?:m?js)(?:[?#]|$)/i.test(raw) || raw.includes('esm.sh/')) {
    const slash = raw.lastIndexOf('/')
    const baseDir = slash > 8 ? raw.slice(0, slash + 1) : DEFAULT_EXCALIDRAW_ASSET_CDN
    const isEsmSh = raw.includes('esm.sh/')
    return {
      assetPath: isEsmSh ? DEFAULT_EXCALIDRAW_ASSET_CDN : baseDir,
      cssUrl: isEsmSh ? DEFAULT_EXCALIDRAW_CSS_URL : `${baseDir}index.css`,
      esmUrl: raw,
      customModule: !isEsmSh,
    }
  }
  const base = raw.endsWith('/') ? raw : `${raw}/`
  return {
    assetPath: base,
    cssUrl: `${base}index.css`,
    esmUrl: DEFAULT_EXCALIDRAW_ESM_URL,
    customModule: false,
  }
}

let bundlePromise: Promise<RemoteExcalidrawBundle> | null = null

async function loadExcalidraw(): Promise<RemoteExcalidrawBundle> {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      let configuredUrl: string | undefined
      try {
        const cfg = await getConfig()
        configuredUrl = cfg.excalidraw_url
      } catch {
        /* use default CDN */
      }
      const { assetPath, cssUrl, esmUrl, customModule } = resolveExcalidrawUrls(configuredUrl)
      ;(window as any).EXCALIDRAW_ASSET_PATH = assetPath

      const [mod, reactMod, reactDomMod] = await Promise.all([
        importRemoteEsm(esmUrl),
        customModule ? Promise.resolve(null) : importRemoteEsm(DEFAULT_REACT_ESM_URL),
        customModule ? Promise.resolve(null) : importRemoteEsm(DEFAULT_REACT_DOM_ESM_URL),
        ensureStylesheet(cssUrl),
      ])

      const createElement = mod.createElement ?? reactMod?.createElement ?? (await import('react')).createElement
      const createRoot =
        mod.createRoot ?? reactDomMod?.createRoot ?? (await import('react-dom/client')).createRoot

      return {
        Excalidraw: mod.Excalidraw ?? mod.default?.Excalidraw,
        exportToSvg: mod.exportToSvg ?? mod.default?.exportToSvg,
        serializeAsJSON: mod.serializeAsJSON ?? mod.default?.serializeAsJSON,
        createElement,
        createRoot,
      }
    })().catch((err) => {
      bundlePromise = null
      throw err
    })
  }
  return bundlePromise
}

const sceneSignature = (elements: readonly any[]) =>
  elements
    .filter((e) => !e.isDeleted)
    .map((e) => `${e.id}:${e.version}`)
    .join(',')

interface Props {
  content: string
  onSave: (newContent: string) => void
  onClose: () => void
}

export default function ExcalidrawModal({ content, onSave, onClose }: Props) {
  const [bundle, setBundle] = useState<RemoteExcalidrawBundle | null>(null)
  const [initial, setInitial] = useState<any>(undefined)
  const [saving, setSaving] = useState(false)
  const canvasHostRef = useRef<HTMLDivElement>(null)
  const apiRef = useRef<any>(null)
  const baseline = useRef<string | null>(null)
  const dirty = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    let alive = true
    const ref = parseDrawing(content)
    Promise.all([
      loadExcalidraw(),
      ref.scene
        ? fetch(`/files/${ref.scene}/scene.excalidraw`).then((r) => (r.ok ? r.json() : null))
        : Promise.resolve(null),
    ])
      .then(([b, scene]) => {
        if (!alive) return
        setInitial(
          scene
            ? {
                elements: scene.elements ?? [],
                appState: { ...(scene.appState ?? {}), collaborators: new Map() },
                files: scene.files ?? {},
              }
            : { elements: [], appState: {} },
        )
        setBundle(b)
      })
      .catch((e) => {
        if (!alive) return
        toast('画板加载失败：' + (e?.message || e))
        onCloseRef.current()
      })
    return () => {
      alive = false
    }
  }, [content])

  useEffect(() => {
    const host = canvasHostRef.current
    if (!bundle || !bundle.Excalidraw || !initial || !host) return
    const root = bundle.createRoot(host)
    root.render(
      bundle.createElement(bundle.Excalidraw, {
        initialData: initial,
        excalidrawAPI: (api: any) => {
          apiRef.current = api
        },
        onChange: (elements: readonly any[]) => {
          const sig = sceneSignature(elements)
          if (baseline.current === null) baseline.current = sig
          else if (sig !== baseline.current) dirty.current = true
        },
        langCode: 'zh-CN',
        theme: prefersDark() ? 'dark' : 'light',
        UIOptions: { canvasActions: { loadScene: false, saveToActiveFile: false, export: false } },
      }),
    )
    return () => {
      apiRef.current = null
      queueMicrotask(() => root.unmount())
    }
  }, [bundle, initial])

  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [])

  const close = useCallback(async () => {
    if (dirty.current && !(await confirmDialog('画板有未保存的修改，确定放弃吗？', { danger: true, okText: '放弃' })))
      return
    onCloseRef.current()
  }, [])

  const save = useCallback(async () => {
    const api = apiRef.current
    if (!api || !bundle || saving) return
    setSaving(true)
    try {
      const elements = api.getSceneElements()
      const appState = api.getAppState()
      const files = api.getFiles()
      const svg = await bundle.exportToSvg({
        elements,
        appState: { ...appState, exportBackground: true, exportWithDarkMode: false },
        files,
        exportPadding: 16,
      })
      const svgText = new XMLSerializer().serializeToString(svg)
      const json = bundle.serializeAsJSON(elements, appState, files, 'local')
      const [scene, image] = await Promise.all([
        uploadFile(new Blob([json], { type: 'application/json' }), 'scene.excalidraw'),
        uploadFile(new Blob([svgText], { type: 'image/svg+xml' }), 'drawing.svg'),
      ])
      dirty.current = false
      onSave(JSON.stringify({ scene: scene.id, svg: image.id }))
      onCloseRef.current()
    } catch (e: any) {
      toast('保存失败：' + e.message)
    } finally {
      setSaving(false)
    }
  }, [bundle, onSave, saving])

  const ready = Boolean(bundle?.Excalidraw && initial)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        e.stopPropagation()
        if (ready && !saving) void save()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [ready, saving, save])

  return createPortal(
    <div className="ink-board-modal" role="dialog" aria-modal="true" aria-label="Excalidraw 手绘画板">
      <div className="ink-board-bar">
        <span className="ink-board-title">
          <IconEdit width={14} height={14} className="text-accent" />
          <span className="font-mono text-[12px]">Excalidraw</span>
        </span>
        <span className="spacer" />
        <div className="flex items-center gap-1.5">
          <IconButton
            variant="primary"
            label="保存并关闭 (Ctrl+S)"
            disabled={saving || !ready}
            onClick={() => void save()}
          >
            {saving ? <Spinner size={14} /> : <IconCheck width={16} height={16} />}
          </IconButton>
          <IconButton label="放弃并关闭" disabled={saving} onClick={() => void close()}>
            <IconClose width={16} height={16} />
          </IconButton>
        </div>
      </div>
      <div className="ink-board-canvas">
        {!ready && <Loading className="h-full" label="Excalidraw…" />}
        <div ref={canvasHostRef} style={{ width: '100%', height: '100%', display: ready ? 'block' : 'none' }} />
      </div>
    </div>,
    document.body,
  )
}
