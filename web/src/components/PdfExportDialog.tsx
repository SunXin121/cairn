import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_PDF_EXPORT_OPTIONS,
  loadPdfExportOptions,
  paperWidthPx,
  PDF_MARGIN_MM,
  PDF_PAPER_SPECS,
  PDF_SCALE_PX,
  renderPdfToDocument,
  resolvePdfTheme,
  sanitizePdfFilename,
  savePdfExportOptions,
  type PdfDocumentSource,
  type PdfExportOptions,
  type PdfMarginOption,
  type PdfPaperOption,
  type PdfScaleOption,
  type PdfThemeOption,
} from '../editor/pdfExport'
import { parseHeadings } from './Outline'
import { Modal, ModalActions, ModalBody, mount, toast } from './dialog'
import {
  IconContrast,
  IconDoc,
  IconList,
  IconMoon,
  IconPrinter,
  IconRestore,
  IconSun,
  IconTag,
} from './icons'
import { Badge, Button, cn, Segmented, Select, Spinner, type SelectOption } from './ui'
import { isDark, onThemeModeChange } from '../theme'

const PAPER_OPTIONS: SelectOption<PdfPaperOption>[] = [
  {
    value: 'a4-portrait',
    label: 'A4 纵向',
    description: '210 × 297 mm · 标准文档纸张',
  },
  {
    value: 'a4-landscape',
    label: 'A4 横向',
    description: '297 × 210 mm · 适合宽表格与流程图',
  },
  {
    value: 'letter-portrait',
    label: 'Letter 纵向',
    description: '8.5 × 11 in · 北美信纸规格',
  },
  {
    value: 'letter-landscape',
    label: 'Letter 横向',
    description: '11 × 8.5 in · 宽幅横向信纸',
  },
]

function isDefaultOptions(opts: PdfExportOptions): boolean {
  return (
    opts.theme === DEFAULT_PDF_EXPORT_OPTIONS.theme &&
    opts.paper === DEFAULT_PDF_EXPORT_OPTIONS.paper &&
    opts.margin === DEFAULT_PDF_EXPORT_OPTIONS.margin &&
    opts.scale === DEFAULT_PDF_EXPORT_OPTIONS.scale &&
    opts.includeTitle === DEFAULT_PDF_EXPORT_OPTIONS.includeTitle &&
    opts.includeMeta === DEFAULT_PDF_EXPORT_OPTIONS.includeMeta &&
    opts.includeToc === DEFAULT_PDF_EXPORT_OPTIONS.includeToc
  )
}

function PdfExportModal({
  source,
  onClose,
}: {
  source: PdfDocumentSource
  onClose: () => void
}) {
  const [options, setOptions] = useState<PdfExportOptions>(loadPdfExportOptions)
  const [appDark, setAppDark] = useState<boolean>(() => isDark())
  const [ready, setReady] = useState(false)
  const [frameReady, setFrameReady] = useState(false)
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 580, h: 510 })

  const iframeRef = useRef<HTMLIFrameElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const restoreTitleRef = useRef<(() => void) | null>(null)

  const initialHeadingCount = useMemo(() => parseHeadings(source.markdown).length, [source.markdown])
  const [headingCount, setHeadingCount] = useState(initialHeadingCount)

  const hasMeta = useMemo(() => {
    const tagLen = (source.tags ?? []).filter((t) => t.trim()).length
    const propLen = Object.keys(source.properties ?? {}).filter((k) => k.trim()).length
    return tagLen > 0 || propLen > 0
  }, [source.tags, source.properties])

  const resolvedTheme = resolvePdfTheme(options.theme, appDark)
  const paperSpec = PDF_PAPER_SPECS[options.paper]
  const cleanFilename = useMemo(() => sanitizePdfFilename(source.title), [source.title])

  useEffect(() => onThemeModeChange(() => setAppDark(isDark())), [])

  useEffect(
    () => () => {
      restoreTitleRef.current?.()
    },
    [],
  )

  const patchOptions = useCallback((patch: Partial<PdfExportOptions>) => {
    setOptions((prev) => {
      const next = { ...prev, ...patch }
      savePdfExportOptions(next)
      return next
    })
  }, [])

  // Track preview viewport size so the physical paper sheet scales proportionally without horizontal clipping
  useLayoutEffect(() => {
    const el = stageRef.current
    if (!el) return
    const measure = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 40 && rect.height > 40) {
        setStageSize((prev) => {
          const w = Math.round(rect.width)
          const h = Math.round(rect.height)
          return prev.w === w && prev.h === h ? prev : { w, h }
        })
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Ensure iframe document is initialized and ready on mount across all engines
  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    if (iframe.contentDocument && iframe.contentDocument.readyState === 'complete') {
      setFrameReady(true)
      return
    }
    const onLoad = () => setFrameReady(true)
    iframe.addEventListener('load', onLoad, { once: true })
    return () => iframe.removeEventListener('load', onLoad)
  }, [])

  // Compile & hydrate standalone themed PDF document inside the isolated iframe whenever options change
  useEffect(() => {
    if (!frameReady) return
    const targetDoc = iframeRef.current?.contentDocument
    if (!targetDoc) return

    let cancelled = false
    setReady(false)

    renderPdfToDocument(targetDoc, source, options, {
      currentDark: appDark,
      isCancelled: () => cancelled,
    })
      .then((res) => {
        if (cancelled) return
        setHeadingCount(res.headingCount)
        setReady(true)
      })
      .catch((err: any) => {
        if (cancelled) return
        setReady(true)
        toast(err?.message || 'PDF 排版预览编译失败')
      })

    return () => {
      cancelled = true
    }
  }, [frameReady, source, options, appDark])

  const handleExport = useCallback(() => {
    const win = iframeRef.current?.contentWindow
    const doc = iframeRef.current?.contentDocument
    if (!win || !doc || !ready) return

    // Temporarily sync parent + iframe document.title so Save-as-PDF defaults to `<文档标题>.pdf`
    restoreTitleRef.current?.()
    const prevParentTitle = document.title
    doc.title = cleanFilename
    document.title = cleanFilename

    let restored = false
    const restore = () => {
      if (restored) return
      restored = true
      restoreTitleRef.current = null
      document.title = prevParentTitle
    }
    restoreTitleRef.current = restore

    win.addEventListener('afterprint', restore, { once: true })
    window.addEventListener('afterprint', restore, { once: true })
    window.addEventListener(
      'focus',
      () => {
        window.setTimeout(restore, 320)
      },
      { once: true },
    )

    try {
      win.focus()
      win.print()
    } catch (err: any) {
      restore()
      toast(err?.message || '无法唤起浏览器 PDF 导出')
    }
  }, [ready, cleanFilename])

  // Support Ctrl/Cmd + Enter shortcut inside the dialog to export immediately
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && ready) {
        e.preventDefault()
        handleExport()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ready, handleExport])

  // Proportional paper scaling math for the live preview stage (reserves 48px for studio mat + scrollbar)
  const virtualPaperW = paperWidthPx(options.paper) + 48
  const previewScale = Math.min(1, Math.max(0.28, stageSize.w / virtualPaperW))
  const scaledIframeW = Math.round(stageSize.w / previewScale)
  const scaledIframeH = Math.round(stageSize.h / previewScale)

  return (
    <Modal
      wide
      className="sm:max-w-[960px]"
      onClose={onClose}
      title={
        <span className="inline-flex min-w-0 items-center gap-2.5">
          <span className="grid size-6.5 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent">
            <IconPrinter width={14.5} height={14.5} />
          </span>
          <span className="truncate">导出 PDF</span>
          <span className="hidden max-w-[320px] truncate rounded-md bg-inset px-2 py-0.5 font-mono text-[11.5px] font-normal text-ink-3 sm:inline-block">
            {cleanFilename}.pdf
          </span>
        </span>
      }
    >
      <ModalBody className="flex flex-col gap-4 pt-2.5 pb-2 md:grid md:grid-cols-[minmax(0,1fr)_286px] md:items-stretch md:gap-5">
        {/* Left Column: Live Scaled Typora-Style Paper Preview */}
        <div className="flex flex-col overflow-hidden rounded-xl border border-line-subtle bg-sunken">
          <div className="flex h-8.5 shrink-0 items-center justify-between gap-2 border-b border-line-subtle bg-surface/75 px-3 text-[11.5px] text-ink-3 backdrop-blur-md">
            <span className="inline-flex items-center gap-1.5 font-medium text-ink-2">
              <span
                aria-hidden
                className={cn(
                  'size-2 rounded-full ring-1',
                  resolvedTheme === 'dark'
                    ? 'bg-[#171719] ring-white/25'
                    : 'bg-[#ffffff] ring-black/20',
                )}
              />
              <span>{resolvedTheme === 'dark' ? '深色曜石主题' : '浅色纸张主题'}</span>
            </span>
            <span className="tabular text-ink-3">
              {paperSpec.label} · 边距 {PDF_MARGIN_MM[options.margin]}mm · {Math.round(previewScale * 100)}%
            </span>
          </div>

          <div
            ref={stageRef}
            className="relative h-[260px] w-full overflow-hidden sm:h-[340px] md:h-[490px]"
          >
            <iframe
              ref={iframeRef}
              title="PDF 导出实时排版预览"
              style={{
                width: `${scaledIframeW}px`,
                height: `${scaledIframeH}px`,
                transform: `scale(${previewScale})`,
                transformOrigin: 'top left',
              }}
              className="block border-0 bg-transparent"
            />

            {!ready && (
              <div
                role="status"
                aria-live="polite"
                className="pointer-events-none absolute inset-0 flex items-center justify-center bg-scrim/18 backdrop-blur-[1.5px]"
              >
                <div className="glass-pill inline-flex items-center gap-2 px-3.5 py-1.5 text-[12px] font-medium text-ink">
                  <Spinner size={13.5} className="text-accent" />
                  <span>正在编译主题排版与图表…</span>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Right Column: Theme, Paper, Typography & Layout Controls */}
        <div className="flex flex-col justify-between gap-3.5">
          <div className="flex flex-col gap-3.5">
            {/* Theme Mode */}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-semibold text-ink">主题配色</span>
                <span className="text-[11px] text-ink-3">保留代码高亮与图表风格</span>
              </div>
              <Segmented<PdfThemeOption>
                label="PDF 导出主题配色"
                size="sm"
                className="grid w-full grid-cols-3"
                value={options.theme}
                onChange={(v) => patchOptions({ theme: v })}
                options={[
                  {
                    value: 'auto',
                    icon: <IconContrast width={13} height={13} />,
                    label: '跟随当前',
                    title: '跟随当前界面浅色 / 深色主题',
                  },
                  {
                    value: 'light',
                    icon: <IconSun width={13} height={13} />,
                    label: '浅色',
                    title: '导出为浅色纸张主题',
                  },
                  {
                    value: 'dark',
                    icon: <IconMoon width={13} height={13} />,
                    label: '深色',
                    title: '导出为深色曜石主题（无白边满铺）',
                  },
                ]}
              />
            </div>

            {/* Paper Size */}
            <div className="flex flex-col gap-1.5">
              <span className="text-[12px] font-semibold text-ink">纸张与方向</span>
              <Select<PdfPaperOption>
                aria-label="选择 PDF 纸张规格"
                value={options.paper}
                options={PAPER_OPTIONS}
                onChange={(v) => patchOptions({ paper: v })}
                width={286}
                className="w-full"
              />
            </div>

            {/* Margin & Font Scale */}
            <div className="grid grid-cols-2 gap-2.5">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-semibold text-ink">页边距</span>
                  <span className="tabular text-[11px] text-ink-3">{PDF_MARGIN_MM[options.margin]}mm</span>
                </div>
                <Segmented<PdfMarginOption>
                  label="PDF 页边距"
                  size="sm"
                  className="grid w-full grid-cols-3"
                  value={options.margin}
                  onChange={(v) => patchOptions({ margin: v })}
                  options={[
                    { value: 'compact', label: '窄', title: '紧凑页边距 (12 mm)' },
                    { value: 'normal', label: '中', title: '标准页边距 (18 mm)' },
                    { value: 'wide', label: '宽', title: '宽松页边距 (25 mm)' },
                  ]}
                />
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-semibold text-ink">字号</span>
                  <span className="tabular text-[11px] text-ink-3">{PDF_SCALE_PX[options.scale]}px</span>
                </div>
                <Segmented<PdfScaleOption>
                  label="PDF 正文字号"
                  size="sm"
                  className="grid w-full grid-cols-3"
                  value={options.scale}
                  onChange={(v) => patchOptions({ scale: v })}
                  options={[
                    { value: 'sm', label: '小', title: '紧凑字号 (14 px)' },
                    { value: 'md', label: '中', title: '标准字号 (15.5 px)' },
                    { value: 'lg', label: '大', title: '舒适阅读字号 (17 px)' },
                  ]}
                />
              </div>
            </div>

            {/* Content Inclusion Switches */}
            <div className="flex flex-col gap-1 rounded-xl border border-line-subtle bg-inset/45 p-2.5">
              <span className="px-1 pb-1 text-[11.5px] font-semibold text-ink-2">版面包含元素</span>

              <label className="flex cursor-pointer items-center justify-between gap-2.5 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-hover">
                <span className="inline-flex min-w-0 items-center gap-2 text-[12.5px] text-ink">
                  <IconDoc width={13.5} height={13.5} className="shrink-0 text-ink-3" />
                  <span className="truncate">文档标题与图标</span>
                </span>
                <span className="switch">
                  <input
                    type="checkbox"
                    checked={options.includeTitle}
                    onChange={(e) => patchOptions({ includeTitle: e.target.checked })}
                  />
                  <span />
                </span>
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-2.5 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-hover">
                <span className="inline-flex min-w-0 items-center gap-2 text-[12.5px] text-ink">
                  <IconTag width={13.5} height={13.5} className="shrink-0 text-ink-3" />
                  <span className="truncate">标签与文档属性</span>
                  {!hasMeta && <span className="text-[11px] text-ink-4">(无)</span>}
                </span>
                <span className="switch">
                  <input
                    type="checkbox"
                    checked={options.includeMeta}
                    onChange={(e) => patchOptions({ includeMeta: e.target.checked })}
                  />
                  <span />
                </span>
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-2.5 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-hover">
                <span className="inline-flex min-w-0 items-center gap-2 text-[12.5px] text-ink">
                  <IconList width={13.5} height={13.5} className="shrink-0 text-ink-3" />
                  <span className="truncate">自动生成目录 (TOC)</span>
                  {headingCount > 0 ? (
                    <Badge tone="accent">{headingCount} 节</Badge>
                  ) : (
                    <span className="text-[11px] text-ink-4">(无章节)</span>
                  )}
                </span>
                <span className="switch">
                  <input
                    type="checkbox"
                    checked={options.includeToc}
                    onChange={(e) => patchOptions({ includeToc: e.target.checked })}
                  />
                  <span />
                </span>
              </label>
            </div>
          </div>

          <div className="rounded-lg border border-line-subtle/80 bg-surface/65 px-3 py-2 text-[11.5px] leading-relaxed text-ink-3">
            点击下方按钮后，在系统面板中选择 <strong className="font-semibold text-ink-2">另存为 PDF</strong>，即可输出文字可选中、公式与图表全矢量的 PDF。
          </div>
        </div>
      </ModalBody>

      <ModalActions className="border-t border-line-subtle pt-3">
        {!isDefaultOptions(options) && (
          <Button
            variant="ghost"
            size="sm"
            icon={<IconRestore width={13} height={13} />}
            className="mr-auto text-ink-3"
            onClick={() => {
              const reset = { ...DEFAULT_PDF_EXPORT_OPTIONS }
              savePdfExportOptions(reset)
              setOptions(reset)
            }}
          >
            恢复默认
          </Button>
        )}
        <Button variant="ghost" onClick={onClose}>
          取消
        </Button>
        <Button
          variant="primary"
          loading={!ready}
          icon={<IconPrinter width={14} height={14} />}
          onClick={handleExport}
        >
          导出 PDF
        </Button>
      </ModalActions>
    </Modal>
  )
}

export function openPdfExportDialog(source: PdfDocumentSource): void {
  mount((close) => <PdfExportModal source={source} onClose={close} />)
}
