import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { confirmDialog, Modal, ModalActions, ModalBody, mount, openMenu, toast } from '../components/dialog'
import {
  IconClose,
  IconDoc,
  IconDown,
  IconDownload,
  IconEdit,
  IconForward,
  IconFullWidth,
  IconMore,
  IconPlus,
  IconSparkles,
  IconStandardWidth,
  IconTrash,
  IconUp,
} from '../components/icons'
import { Badge, Button, cn, Input } from '../components/ui'
import {
  CHART_KINDS,
  CHART_METRICS,
  CHART_PALETTE,
  chartColor,
  computeChartData,
  DATE_BUCKETS,
  describeArcSlice,
  generateStarterCharts,
  isCheckboxChartField,
  isDateField,
  isNumericChartField,
  normalizeChartWidget,
  smoothLinePath,
  type ChartBucket,
  type ComputedChartResult,
} from './charts/chartEngine'
import { cellMatches, cellValue, displayText, primaryField, searchNeedle, viewRecords, visibleFields } from './engine'
import { IconChart } from './icons'
import { tableLookup, type TableModel } from './model'
import { useVirtualList } from './virtual'
import {
  newId,
  type ChartDateBucket,
  type ChartKind,
  type ChartMetric,
  type ChartWidget,
  type Rec,
  type TableData,
  type View,
} from './types'

interface Props {
  model: TableModel
  table: TableData
  view: View
  readOnly: boolean
  onOpenRecord: (id: string, list: string[]) => void
  search: string
  onSearchCount: (n: number) => void
}

interface DrillDownState {
  title: string
  subtitle: string
  recordIds: string[]
}

interface HoverTip {
  label: string
  value: string
  sub?: string
}

export default function ChartView({
  model,
  table,
  view,
  readOnly,
  onOpenRecord,
  search,
  onSearchCount,
}: Props) {
  const needle = searchNeedle(search)
  const vis = useMemo(() => visibleFields(table, view), [table, view])
  const records = useMemo(() => {
    const base = viewRecords(table, view, model.sticky)
    if (!needle) return base
    return base.filter((r) => vis.some((f) => cellMatches(f, r, needle)))
  }, [table, view, model.sticky, needle, vis])

  useLayoutEffect(() => {
    onSearchCount(records.length)
  }, [records.length, onSearchCount])

  const widgets = useMemo(
    () => (view.config.charts ?? []).map((w) => normalizeChartWidget(w, table)),
    [view.config.charts, table],
  )

  const [drill, setDrill] = useState<DrillDownState | null>(null)

  const saveWidgets = useCallback(
    (next: ChartWidget[]) => {
      if (readOnly) return
      model.updateView(view.id, { charts: next })
    },
    [model, readOnly, view.id],
  )

  const handleGenerateStarter = () => {
    const starter = generateStarterCharts(table)
    saveWidgets(starter)
    toast('已根据表格字段自动生成统计仪表盘')
  }

  const openEditor = (existing?: ChartWidget) => {
    if (readOnly) return
    mount((close) => (
      <ChartConfigModal
        table={table}
        records={records}
        initial={existing}
        onClose={close}
        onSave={(saved) => {
          if (existing) {
            saveWidgets(widgets.map((w) => (w.id === existing.id ? saved : w)))
          } else {
            saveWidgets([...widgets, saved])
          }
          close()
        }}
      />
    ))
  }

  const toggleSpan = (id: string) => {
    saveWidgets(
      widgets.map((w) => (w.id === id ? { ...w, span: (w.span ?? 6) === 12 ? 6 : 12 } : w)),
    )
  }

  const moveWidget = (id: string, delta: -1 | 1) => {
    const idx = widgets.findIndex((w) => w.id === id)
    const target = idx + delta
    if (idx < 0 || target < 0 || target >= widgets.length) return
    const next = [...widgets]
    const [item] = next.splice(idx, 1)
    next.splice(target, 0, item)
    saveWidgets(next)
  }

  const deleteWidget = async (w: ChartWidget) => {
    const ok = await confirmDialog(`确定移除图表卡片「${w.title || '统计图表'}」吗？`, {
      danger: true,
      okText: '移除',
    })
    if (!ok) return
    saveWidgets(widgets.filter((x) => x.id !== w.id))
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-y-auto bg-sunken/55 px-4 py-5 md:px-6">
      {/* Header Action Bar */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12.5px] text-ink-3">
          <IconChart width={15} height={15} className="text-accent" />
          <span>
            共 <strong className="tabular text-ink">{records.length}</strong> 条记录
          </span>
        </div>
        {!readOnly && (
          <div className="flex items-center gap-2">
            {widgets.length === 0 && (
              <Button
                size="sm"
                icon={<IconSparkles width={14} height={14} className="text-accent" />}
                onClick={handleGenerateStarter}
              >
                智能生成仪表盘
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              icon={<IconPlus width={14} height={14} />}
              onClick={() => openEditor()}
            >
              添加图表卡片
            </Button>
          </div>
        )}
      </div>

      {/* Empty State */}
      {widgets.length === 0 ? (
        <div className="mx-auto my-auto flex max-w-[400px] flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-line-strong bg-surface px-6 py-11 text-center shadow-card">
          <div className="grid size-11 place-items-center rounded-xl bg-accent-softer text-accent">
            <IconChart width={22} height={22} />
          </div>
          <div className="text-[14.5px] font-semibold text-ink">暂无统计图表</div>
          {!readOnly && (
            <div className="mt-2 flex flex-wrap items-center justify-center gap-2.5">
              <Button
                variant="primary"
                icon={<IconSparkles width={14} height={14} />}
                onClick={handleGenerateStarter}
              >
                一键智能生成仪表盘
              </Button>
              <Button icon={<IconPlus width={14} height={14} />} onClick={() => openEditor()}>
                自定义添加卡片
              </Button>
            </div>
          )}
        </div>
      ) : (
        /* 12-Column Container-Responsive Dashboard Grid */
        <div className="grid grid-cols-1 gap-4 @2xl:grid-cols-12">
          {widgets.map((w, idx) => {
            const span = w.span ?? 6
            const spanCls =
              span === 12
                ? '@2xl:col-span-12'
                : span === 4
                  ? '@2xl:col-span-4'
                  : span === 3
                    ? '@2xl:col-span-3'
                    : '@2xl:col-span-6'
            return (
              <div key={w.id} className={cn('col-span-1', spanCls)}>
                <ChartCard
                  table={table}
                  records={records}
                  widget={w}
                  readOnly={readOnly}
                  isFirst={idx === 0}
                  isLast={idx === widgets.length - 1}
                  onToggleSpan={() => toggleSpan(w.id)}
                  onEdit={() => openEditor(w)}
                  onMove={(d) => moveWidget(w.id, d)}
                  onDelete={() => void deleteWidget(w)}
                  onDrill={(d) => setDrill(d)}
                />
              </div>
            )
          })}
        </div>
      )}

      {/* Record Drill-Down Drawer / Sheet */}
      {drill && (
        <DrillDownDrawer
          table={table}
          records={records}
          drill={drill}
          onClose={() => setDrill(null)}
          onOpenRecord={(recId) => {
            onOpenRecord(recId, drill.recordIds)
          }}
        />
      )}
    </div>
  )
}

function ChartCard({
  table,
  records,
  widget,
  readOnly,
  isFirst,
  isLast,
  onToggleSpan,
  onEdit,
  onMove,
  onDelete,
  onDrill,
}: {
  table: TableData
  records: Rec[]
  widget: ChartWidget
  readOnly: boolean
  isFirst: boolean
  isLast: boolean
  onToggleSpan: () => void
  onEdit: () => void
  onMove: (delta: -1 | 1) => void
  onDelete: () => void
  onDrill: (d: DrillDownState) => void
}) {
  const computed = useMemo(() => computeChartData(table, widget, records), [table, widget, records])
  const [tip, setTip] = useState<HoverTip | null>(null)
  const cardRef = useRef<HTMLDivElement>(null)

  const exportChart = async (format: 'svg' | 'png') => {
    const svgEl = cardRef.current?.querySelector('svg')
    if (!svgEl) {
      toast('数字指标卡不含矢量图形，请选择图形类卡片导出')
      return
    }
    const clone = svgEl.cloneNode(true) as SVGSVGElement
    const cs = getComputedStyle(document.documentElement)
    const panelBg = cs.getPropertyValue('--bg-surface').trim() || '#ffffff'
    const textPrimary = cs.getPropertyValue('--text-primary').trim() || '#37352f'
    const textTertiary = cs.getPropertyValue('--text-tertiary').trim() || '#9b9a97'
    const borderCol = cs.getPropertyValue('--border-default').trim() || '#e5e5e3'

    let rawSvg = new XMLSerializer().serializeToString(clone)
    rawSvg = rawSvg
      .replace(/var\(--c-panel\)/g, panelBg)
      .replace(/var\(--c-text\)/g, textPrimary)
      .replace(/var\(--c-text-2\)/g, textTertiary)
      .replace(/var\(--c-text-3\)/g, textTertiary)
      .replace(/var\(--c-border\)/g, borderCol)
    if (!rawSvg.includes('xmlns=')) {
      rawSvg = rawSvg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"')
    }

    const safeName = (widget.title || 'chart').replace(/[\\/:*?"<>|]/g, '_')
    if (format === 'svg') {
      const blob = new Blob([rawSvg], { type: 'image/svg+xml;charset=utf-8' })
      downloadBlob(blob, `${safeName}.svg`)
      return
    }

    try {
      const vb = svgEl.viewBox.baseVal
      const w = (vb?.width || svgEl.clientWidth || 520) * 2
      const h = (vb?.height || svgEl.clientHeight || 220) * 2
      const url = URL.createObjectURL(new Blob([rawSvg], { type: 'image/svg+xml;charset=utf-8' }))
      const img = new Image()
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('SVG 渲染失败'))
        img.src = url
      })
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = panelBg
      ctx.fillRect(0, 0, w, h)
      ctx.drawImage(img, 0, 0, w, h)
      URL.revokeObjectURL(url)
      canvas.toBlob((png) => {
        if (png) downloadBlob(png, `${safeName}.png`)
      }, 'image/png')
    } catch (e: any) {
      toast(e?.message || '导出 PNG 失败')
    }
  }

  const openCardMenu = (el: HTMLElement) => {
    openMenu(
      el,
      [
        ...(!readOnly
          ? [
              { label: '编辑图表配置', icon: <IconEdit />, onClick: onEdit },
              {
                label: (widget.span ?? 6) === 12 ? '设为半宽 (6 列)' : '设为全宽 (12 列)',
                icon: (widget.span ?? 6) === 12 ? <IconStandardWidth /> : <IconFullWidth />,
                onClick: onToggleSpan,
              },
              { label: '前移卡片', icon: <IconUp />, hidden: isFirst, onClick: () => onMove(-1) },
              { label: '后移卡片', icon: <IconDown />, hidden: isLast, onClick: () => onMove(1) },
            ]
          : []),
        ...(widget.kind !== 'kpi'
          ? [
              {
                label: '导出 SVG 矢量图',
                icon: <IconDownload />,
                divider: !readOnly,
                onClick: () => void exportChart('svg'),
              },
              {
                label: '导出高清 PNG 图片',
                icon: <IconDownload />,
                onClick: () => void exportChart('png'),
              },
            ]
          : []),
        ...(!readOnly
          ? [
              {
                label: '删除图表卡片',
                icon: <IconTrash />,
                danger: true,
                divider: true,
                onClick: onDelete,
              },
            ]
          : []),
      ],
      { align: 'right', width: 184 },
    )
  }

  const kindLabel = CHART_KINDS.find((k) => k.kind === widget.kind)?.label ?? widget.kind

  return (
    <div
      ref={cardRef}
      className="group relative flex h-full flex-col justify-between rounded-2xl border border-line-subtle bg-surface p-4 shadow-card transition-colors hover:border-line md:p-5"
    >
      {/* Card Header */}
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="m-0 truncate text-[14px] font-semibold text-ink">
              {widget.title || kindLabel}
            </h3>
            {tip && (
              <span className="animate-fade truncate rounded-full bg-accent-softer px-2 py-0.5 text-[11.5px] font-medium text-accent">
                {tip.label}：{tip.value}
                {tip.sub ? ` (${tip.sub})` : ''}
              </span>
            )}
          </div>
          {widget.subtitle && widget.kind !== 'kpi' && (
            <div className="mt-0.5 truncate text-[12px] text-ink-3">{widget.subtitle}</div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5 opacity-75 transition-opacity group-hover:opacity-100">
          {!readOnly && (
            <>
              <button
                type="button"
                title={(widget.span ?? 6) === 12 ? '切换为半宽 (6列)' : '切换为全宽 (12列)'}
                aria-label={(widget.span ?? 6) === 12 ? '切换为半宽' : '切换为全宽'}
                onClick={onToggleSpan}
                className="hidden size-7 place-items-center rounded-md text-ink-3 hover:bg-hover hover:text-ink md:grid"
              >
                {(widget.span ?? 6) === 12 ? (
                  <IconStandardWidth width={14} height={14} />
                ) : (
                  <IconFullWidth width={14} height={14} />
                )}
              </button>
              <button
                type="button"
                title="编辑图表"
                aria-label="编辑图表"
                onClick={onEdit}
                className="grid size-7 place-items-center rounded-md text-ink-3 hover:bg-hover hover:text-ink"
              >
                <IconEdit width={13.5} height={13.5} />
              </button>
            </>
          )}
          {(!readOnly || widget.kind !== 'kpi') && (
            <button
              type="button"
              title="更多操作"
              aria-label="图表更多操作"
              onClick={(e) => openCardMenu(e.currentTarget)}
              className="grid size-7 place-items-center rounded-md text-ink-3 hover:bg-hover hover:text-ink"
            >
              <IconMore width={14} height={14} />
            </button>
          )}
        </div>
      </div>

      {/* Card Visualization Body */}
      <ChartGraphic
        res={computed}
        onHover={setTip}
        onDrill={(label, sub, ids) =>
          onDrill({
            title: `${widget.title || kindLabel} · ${label}`,
            subtitle: sub,
            recordIds: ids,
          })
        }
      />
    </div>
  )
}

function ChartGraphic({
  res,
  onHover,
  onDrill,
}: {
  res: ComputedChartResult
  onHover: (tip: HoverTip | null) => void
  onDrill: (label: string, subtitle: string, recordIds: string[]) => void
}) {
  const { widget, buckets, maxValue, kpiFormatted, kpiRecordIds, seriesLegend } = res
  const [activeIdx, setActiveIdx] = useState<number | null>(null)

  if (widget.kind === 'kpi') {
    const accent = chartColor(widget.color ?? 0)
    return (
      <button
        type="button"
        onClick={() => onDrill('全部匹配记录', `指标值 ${kpiFormatted}（共 ${kpiRecordIds.length} 条记录）`, kpiRecordIds)}
        className="group/kpi flex w-full cursor-pointer flex-col items-start rounded-xl border-0 bg-transparent px-1 py-2 text-left transition-colors hover:bg-hover/60"
      >
        <div
          className="tabular text-[34px] leading-tight font-bold tracking-tight md:text-[40px]"
          style={{ color: accent }}
        >
          {kpiFormatted}
        </div>
        <div className="mt-1.5 flex items-center gap-2 text-[12.5px] text-ink-3">
          <span>{widget.subtitle || `覆盖 ${kpiRecordIds.length} 条记录`}</span>
          <span className="text-accent opacity-0 transition-opacity group-hover/kpi:opacity-100">
            查看明细 →
          </span>
        </div>
      </button>
    )
  }

  if (!buckets.length) {
    return <div className="py-10 text-center text-[12.5px] text-ink-4">暂无符合条件的统计数据</div>
  }

  if (widget.kind === 'donut' || widget.kind === 'pie') {
    const cx = 100
    const cy = 100
    const outerR = 84
    const innerR = widget.kind === 'donut' ? 53 : 0
    let angle = 0
    const positive = buckets.filter((b) => b.value > 0)

    return (
      <div className="flex flex-col items-center gap-5 sm:flex-row">
        <svg viewBox="0 0 200 200" className="size-44 shrink-0 overflow-visible">
          {positive.map((b, idx) => {
            const sweep = Math.max(1.5, b.share * 360)
            const d = describeArcSlice(cx, cy, activeIdx === idx ? outerR + 4 : outerR, innerR, angle, Math.min(360, angle + sweep))
            angle += b.share * 360
            return (
              <path
                key={b.key}
                d={d}
                fill={chartColor(b.colorIndex)}
                stroke="var(--c-panel)"
                strokeWidth={1.75}
                className="cursor-pointer transition-opacity hover:opacity-90"
                onMouseEnter={() => {
                  setActiveIdx(idx)
                  onHover({ label: b.label, value: b.formatted, sub: `${(b.share * 100).toFixed(1)}%` })
                }}
                onMouseLeave={() => {
                  setActiveIdx(null)
                  onHover(null)
                }}
                onClick={() => onDrill(b.label, `${b.formatted} · 占比 ${(b.share * 100).toFixed(1)}%`, b.recordIds)}
              />
            )
          })}
          {widget.kind === 'donut' && (
            <g className="pointer-events-none">
              <text x={cx} y={cy - 3} textAnchor="middle" fill="var(--c-text)" fontSize="18" fontWeight="700">
                {kpiFormatted}
              </text>
              <text x={cx} y={cy + 15} textAnchor="middle" fill="var(--c-text-3)" fontSize="11">
                总计
              </text>
            </g>
          )}
        </svg>

        <div className="flex min-w-0 flex-1 flex-col gap-1.5 self-stretch justify-center">
          {buckets.slice(0, 8).map((b) => (
            <button
              key={b.key}
              type="button"
              onMouseEnter={() => onHover({ label: b.label, value: b.formatted, sub: `${(b.share * 100).toFixed(1)}%` })}
              onMouseLeave={() => onHover(null)}
              onClick={() => onDrill(b.label, `${b.formatted} · 占比 ${(b.share * 100).toFixed(1)}%`, b.recordIds)}
              className="flex cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2 py-1 text-left text-[12.5px] transition-colors hover:bg-hover"
            >
              <span className="size-2.5 shrink-0 rounded-full" style={{ background: chartColor(b.colorIndex) }} />
              <span className="min-w-0 flex-1 truncate text-ink">{b.label}</span>
              <span className="tabular font-semibold text-ink">{b.formatted}</span>
              <span className="tabular w-12 text-right text-[11.5px] text-ink-3">{(b.share * 100).toFixed(1)}%</span>
            </button>
          ))}
        </div>
      </div>
    )
  }

  if (widget.kind === 'funnel') {
    return (
      <div className="flex flex-col gap-2 py-1">
        {buckets.map((b, idx) => {
          const topRate = (b.conversionFromTop ?? 1) * 100
          const prevRate = (b.conversionFromPrev ?? 1) * 100
          const dropPct = (b.dropOffFromPrev ?? 0) * 100
          const widthPct = Math.max(16, topRate)
          return (
            <button
              key={b.key}
              type="button"
              onMouseEnter={() =>
                onHover({
                  label: b.label,
                  value: b.formatted,
                  sub: idx === 0 ? '起始阶段 100%' : `环节转化 ${prevRate.toFixed(1)}% · 流失 ${dropPct.toFixed(1)}%`,
                })
              }
              onMouseLeave={() => onHover(null)}
              onClick={() =>
                onDrill(
                  b.label,
                  `${b.formatted} · 总体转化率 ${topRate.toFixed(1)}%`,
                  b.recordIds,
                )
              }
              className="group/fn flex cursor-pointer items-center gap-3 rounded-lg border-0 bg-transparent px-1 py-0.5 text-left transition-colors hover:bg-hover"
            >
              <span className="w-24 shrink-0 truncate text-[12.5px] font-medium text-ink-2">{b.label}</span>
              <div className="flex h-7 flex-1 items-center justify-center rounded-md bg-inset/70 px-1">
                <div
                  className="flex h-5.5 items-center justify-center rounded text-[11.5px] font-semibold text-white transition-all group-hover/fn:brightness-108"
                  style={{ width: `${widthPct}%`, background: chartColor(b.colorIndex) }}
                >
                  <span className="truncate px-2">{b.formatted}</span>
                </div>
              </div>
              <span className="tabular w-24 shrink-0 text-right text-[11.5px] text-ink-3">
                {idx === 0 ? '100%' : `${topRate.toFixed(0)}% (-${dropPct.toFixed(0)}%)`}
              </span>
            </button>
          )
        })}
      </div>
    )
  }

  if (widget.kind === 'horizontal_bar') {
    const mx = Math.max(1, maxValue)
    return (
      <div className="flex flex-col gap-2 py-1">
        {buckets.map((b) => {
          const pct = Math.max(2, (Math.max(0, b.value) / mx) * 100)
          return (
            <button
              key={b.key}
              type="button"
              onMouseEnter={() => onHover({ label: b.label, value: b.formatted, sub: `${(b.share * 100).toFixed(1)}%` })}
              onMouseLeave={() => onHover(null)}
              onClick={() => onDrill(b.label, `${b.formatted}（共 ${b.recordIds.length} 条记录）`, b.recordIds)}
              className="flex cursor-pointer items-center gap-2.5 rounded-lg border-0 bg-transparent px-1 py-0.5 text-left transition-colors hover:bg-hover"
            >
              <span className="w-24 shrink-0 truncate text-[12.5px] text-ink-2" title={b.label}>
                {b.label}
              </span>
              <div className="h-5 flex-1 overflow-hidden rounded-md bg-inset">
                <div
                  className="h-full rounded-md transition-all"
                  style={{ width: `${pct}%`, background: chartColor(b.colorIndex) }}
                />
              </div>
              <span className="tabular w-16 shrink-0 text-right text-[12.5px] font-semibold text-ink">
                {b.formatted}
              </span>
            </button>
          )
        })}
      </div>
    )
  }

  const W = 540
  const H = 220
  const padL = 46
  const padR = 16
  const padT = 16
  const padB = 34
  const plotW = W - padL - padR
  const plotH = H - padT - padB
  const mx = Math.max(1, maxValue)
  const ticks = [0, 0.25, 0.5, 0.75, 1]

  if (widget.kind === 'line' || widget.kind === 'area') {
    const color = chartColor(widget.color ?? 0)
    const gradId = `grad-${widget.id}`
    const pts = buckets.map((b, i) => ({
      x: padL + (buckets.length === 1 ? plotW / 2 : (i / (buckets.length - 1)) * plotW),
      y: padT + plotH - (Math.max(0, b.value) / mx) * plotH,
      b,
    }))
    const lineD = smoothLinePath(pts)
    const areaD =
      widget.kind === 'area' && pts.length > 0
        ? `${lineD} L ${pts[pts.length - 1].x.toFixed(2)} ${(padT + plotH).toFixed(2)} L ${pts[0].x.toFixed(2)} ${(padT + plotH).toFixed(2)} Z`
        : ''
    const labelStep = Math.max(1, Math.ceil(pts.length / 7))

    return (
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full overflow-visible">
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.28" />
            <stop offset="100%" stopColor={color} stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {ticks.map((t) => {
          const y = padT + plotH * (1 - t)
          return (
            <g key={t}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--c-border)" strokeDasharray="3 3" />
              <text x={padL - 7} y={y + 3.5} textAnchor="end" fill="var(--c-text-3)" fontSize="10">
                {formatAxisTick(mx * t)}
              </text>
            </g>
          )
        })}

        {areaD && <path d={areaD} fill={`url(#${gradId})`} />}
        <path d={lineD} fill="none" stroke={color} strokeWidth={2.4} strokeLinecap="round" />

        {activeIdx !== null && pts[activeIdx] && (
          <line
            x1={pts[activeIdx].x}
            y1={padT}
            x2={pts[activeIdx].x}
            y2={padT + plotH}
            stroke={color}
            strokeOpacity={0.45}
            strokeDasharray="3 3"
          />
        )}

        {pts.map((p, i) => (
          <g key={p.b.key}>
            {(i % labelStep === 0 || i === pts.length - 1) && (
              <text x={p.x} y={H - 10} textAnchor="middle" fill="var(--c-text-3)" fontSize="10">
                {p.b.label.slice(0, 10)}
              </text>
            )}
            <circle
              cx={p.x}
              cy={p.y}
              r={activeIdx === i ? 5.5 : 3.6}
              fill={color}
              stroke="var(--c-panel)"
              strokeWidth={1.75}
              className="cursor-pointer transition-all"
              onMouseEnter={() => {
                setActiveIdx(i)
                onHover({ label: p.b.label, value: p.b.formatted, sub: `${p.b.recordIds.length} 条记录` })
              }}
              onMouseLeave={() => {
                setActiveIdx(null)
                onHover(null)
              }}
              onClick={() => onDrill(p.b.label, `${p.b.formatted}（共 ${p.b.recordIds.length} 条记录）`, p.b.recordIds)}
            />
          </g>
        ))}
      </svg>
    )
  }

  // bar & stacked_bar
  const slotW = plotW / Math.max(1, buckets.length)
  const barW = Math.max(8, Math.min(42, slotW * 0.58))
  const labelStep = Math.max(1, Math.ceil(buckets.length / 8))

  return (
    <div className="flex flex-col gap-2">
      {seriesLegend.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-ink-2">
          {seriesLegend.map((s) => (
            <span key={s.key} className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-xs" style={{ background: chartColor(s.colorIndex) }} />
              <span>{s.label}</span>
            </span>
          ))}
        </div>
      )}

      <svg viewBox={`0 0 ${W} ${H}`} className="w-full overflow-visible">
        {ticks.map((t) => {
          const y = padT + plotH * (1 - t)
          return (
            <g key={t}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--c-border)" strokeDasharray="3 3" />
              <text x={padL - 7} y={y + 3.5} textAnchor="end" fill="var(--c-text-3)" fontSize="10">
                {formatAxisTick(mx * t)}
              </text>
            </g>
          )
        })}

        {buckets.map((b: ChartBucket, i: number) => {
          const cx = padL + slotW * (i + 0.5)
          const x = cx - barW / 2
          return (
            <g key={b.key}>
              {i % labelStep === 0 && (
                <text x={cx} y={H - 10} textAnchor="middle" fill="var(--c-text-3)" fontSize="10">
                  {b.label.slice(0, 9)}
                </text>
              )}

              {widget.kind === 'stacked_bar' && b.series.length > 0 ? (
                (() => {
                  let curY = padT + plotH
                  return b.series
                    .filter((s) => s.value > 0)
                    .map((s) => {
                      const h = (Math.max(0, s.value) / mx) * plotH
                      curY -= h
                      const segY = curY
                      return (
                        <rect
                          key={s.key}
                          x={x}
                          y={segY}
                          width={barW}
                          height={Math.max(1.5, h)}
                          rx={2}
                          fill={chartColor(s.colorIndex)}
                          className="cursor-pointer transition-opacity hover:opacity-85"
                          onMouseEnter={() =>
                            onHover({
                              label: `${b.label} · ${s.label}`,
                              value: s.formatted,
                              sub: b.value > 0 ? `${((s.value / b.value) * 100).toFixed(1)}%` : undefined,
                            })
                          }
                          onMouseLeave={() => onHover(null)}
                          onClick={() =>
                            onDrill(
                              `${b.label} / ${s.label}`,
                              `${s.formatted}（共 ${s.recordIds.length} 条记录）`,
                              s.recordIds,
                            )
                          }
                        />
                      )
                    })
                })()
              ) : (
                (() => {
                  const h = (Math.max(0, b.value) / mx) * plotH
                  const y = padT + plotH - h
                  return (
                    <rect
                      x={x}
                      y={y}
                      width={barW}
                      height={Math.max(2, h)}
                      rx={4}
                      fill={chartColor(b.colorIndex)}
                      className="cursor-pointer transition-opacity hover:opacity-85"
                      onMouseEnter={() =>
                        onHover({ label: b.label, value: b.formatted, sub: `${(b.share * 100).toFixed(1)}%` })
                      }
                      onMouseLeave={() => onHover(null)}
                      onClick={() => onDrill(b.label, `${b.formatted}（共 ${b.recordIds.length} 条记录）`, b.recordIds)}
                    />
                  )
                })()
              )}
            </g>
          )
        })}
      </svg>
    </div>
  )
}

function DrillDownDrawer({
  table,
  records,
  drill,
  onClose,
  onOpenRecord,
}: {
  table: TableData
  records: Rec[]
  drill: DrillDownState
  onClose: () => void
  onOpenRecord: (id: string) => void
}) {
  const lk = useMemo(() => tableLookup(table), [table])
  const fallbackMap = useMemo(
    () => (records.length && !lk.recById.has(records[0].id) ? new Map(records.map((r) => [r.id, r])) : null),
    [records, lk],
  )
  const matched = useMemo(
    () =>
      drill.recordIds
        .map((id) => lk.recById.get(id) ?? fallbackMap?.get(id))
        .filter((r): r is Rec => Boolean(r)),
    [drill.recordIds, lk, fallbackMap],
  )
  const primary = primaryField(table)
  const previewFields = useMemo(
    () => table.fields.filter((f) => f.id !== primary?.id).slice(0, 4),
    [table.fields, primary],
  )
  const vList = useVirtualList<HTMLDivElement>(matched.length, 84, 8)

  return (
    <div
      data-modal
      className="fixed inset-0 z-[190] flex animate-fade justify-end bg-scrim"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={drill.title}
        className="flex h-full w-full max-w-[480px] flex-col border-l border-line-subtle bg-overlay shadow-modal"
      >
        <div className="flex items-start justify-between gap-3 border-b border-line-subtle px-5 py-4">
          <div className="min-w-0 flex-1">
            <h3 className="m-0 truncate text-[15px] font-semibold text-ink">{drill.title}</h3>
            <div className="mt-0.5 text-[12px] text-ink-3">{drill.subtitle}</div>
          </div>
          <button
            type="button"
            aria-label="关闭明细抽屉"
            onClick={onClose}
            className="grid size-7 place-items-center rounded-md text-ink-3 hover:bg-hover hover:text-ink"
          >
            <IconClose width={15} height={15} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {matched.length === 0 ? (
            <div className="py-12 text-center text-[13px] text-ink-3">没有对应的明细记录</div>
          ) : (
            <div
              ref={vList.containerRef}
              className="flex flex-col gap-2"
              style={{ paddingTop: vList.before, paddingBottom: vList.after }}
            >
              {matched.slice(vList.start, vList.end).map((r, k) => {
                const idx = vList.start + k
                const title = primary ? displayText(primary, cellValue(r, primary)) : ''
                return (
                  <button
                    key={r.id}
                    data-vrow
                    type="button"
                    onClick={() => onOpenRecord(r.id)}
                    className="group flex w-full cursor-pointer flex-col gap-1.5 rounded-xl border border-line-subtle bg-surface p-3.5 text-left transition-colors hover:border-accent hover:bg-hover"
                  >
                    <div className="flex items-center gap-2">
                      <span className="tabular text-[11.5px] text-ink-4">#{idx + 1}</span>
                      <span className={cn('min-w-0 flex-1 truncate text-[13.5px] font-semibold', title ? 'text-ink' : 'text-ink-4')}>
                        {title || '未命名记录'}
                      </span>
                      {r.doc_id && (
                        <Badge tone="accent" className="gap-1">
                          <IconDoc width={10} height={10} /> 文档
                        </Badge>
                      )}
                      <IconForward width={13} height={13} className="shrink-0 text-ink-4 opacity-0 transition-opacity group-hover:opacity-90" />
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-[12px] text-ink-3">
                      {previewFields.map((f) => {
                        const txt = displayText(f, cellValue(r, f))
                        if (!txt) return null
                        return (
                          <span key={f.id} className="max-w-[200px] truncate">
                            <span className="text-ink-4">{f.name}：</span>
                            <span className="text-ink-2">{txt}</span>
                          </span>
                        )
                      })}
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function ChartConfigModal({
  table,
  records,
  initial,
  onClose,
  onSave,
}: {
  table: TableData
  records: Rec[]
  initial?: ChartWidget
  onClose: () => void
  onSave: (widget: ChartWidget) => void
}) {
  const [draft, setDraft] = useState<ChartWidget>(() =>
    initial
      ? { ...initial }
      : normalizeChartWidget(
          {
            id: `ch_${newId()}`,
            title: '',
            kind: 'bar',
            span: 6,
            metric: 'count',
          },
          table,
        ),
  )

  const numericFields = useMemo(() => table.fields.filter(isNumericChartField), [table.fields])
  const checkboxFields = useMemo(() => table.fields.filter(isCheckboxChartField), [table.fields])
  const groupField = table.fields.find((f) => f.id === draft.group_field)
  const metricMeta = CHART_METRICS.find((m) => m.metric === draft.metric) ?? CHART_METRICS[0]

  const patch = (p: Partial<ChartWidget>) => setDraft((prev) => ({ ...prev, ...p }))

  const previewWidget = useMemo<ChartWidget>(
    () => ({
      id: draft.id,
      title: '',
      kind: draft.kind,
      span: 6,
      group_field: draft.group_field,
      date_bucket: draft.date_bucket,
      series_field: draft.series_field,
      metric: draft.metric,
      value_field: draft.value_field,
      sort_by: draft.sort_by,
      limit: draft.limit,
      color: draft.color,
    }),
    [
      draft.id,
      draft.kind,
      draft.group_field,
      draft.date_bucket,
      draft.series_field,
      draft.metric,
      draft.value_field,
      draft.sort_by,
      draft.limit,
      draft.color,
    ],
  )
  const previewRes = useMemo(() => computeChartData(table, previewWidget, records), [table, previewWidget, records])

  const handleMetricChange = (metric: ChartMetric) => {
    const meta = CHART_METRICS.find((m) => m.metric === metric)!
    let value_field = draft.value_field
    if (meta.needsField === 'numeric' && !numericFields.some((f) => f.id === value_field)) {
      value_field = numericFields[0]?.id
    } else if (meta.needsField === 'checkbox' && !checkboxFields.some((f) => f.id === value_field)) {
      value_field = checkboxFields[0]?.id
    } else if (meta.needsField === 'none') {
      value_field = undefined
    }
    patch({ metric, value_field })
  }

  return (
    <Modal title={initial ? '编辑图表卡片' : '添加图表卡片'} onClose={onClose} wide className="sm:max-w-[740px]">
      <ModalBody className="flex flex-col gap-4">
        {/* Kind Selector */}
        <div>
          <label className="mb-1.5 block text-[12px] font-semibold text-ink-2">图表类型</label>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
            {CHART_KINDS.map((k) => {
              const active = draft.kind === k.kind
              return (
                <button
                  key={k.kind}
                  type="button"
                  onClick={() => patch({ kind: k.kind as ChartKind })}
                  className={cn(
                    'flex cursor-pointer flex-col items-start rounded-xl border px-3 py-2 text-left transition-all',
                    active
                      ? 'border-accent bg-accent-softer font-semibold text-ink ring-1 ring-accent/35'
                      : 'border-line-subtle bg-surface text-ink-2 hover:border-line hover:bg-hover',
                  )}
                >
                  <span className="text-[12.5px]">{k.label}</span>
                  <span className="mt-0.5 line-clamp-1 text-[10.5px] font-normal text-ink-4">{k.desc}</span>
                </button>
              )
            })}
          </div>
        </div>

        {/* Title, Subtitle & Width */}
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-2">卡片标题</label>
            <Input
              value={draft.title}
              placeholder={CHART_KINDS.find((k) => k.kind === draft.kind)?.label}
              onChange={(e) => patch({ title: e.target.value })}
            />
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-2">副标题 / 说明（可选）</label>
            <Input
              value={draft.subtitle ?? ''}
              placeholder="补充口径说明…"
              onChange={(e) => patch({ subtitle: e.target.value || undefined })}
            />
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-2">卡片栅格宽度</label>
            <select
              className="bt-input h-9 w-full"
              value={draft.span ?? 6}
              onChange={(e) => patch({ span: Number(e.target.value) as 3 | 4 | 6 | 12 })}
            >
              <option value={3}>1/4 宽 (3 列)</option>
              <option value={4}>1/3 宽 (4 列)</option>
              <option value={6}>半宽 (6 列)</option>
              <option value={12}>全宽 (12 列)</option>
            </select>
          </div>
        </div>

        {/* Dimension & Metric */}
        <div className="grid gap-3 sm:grid-cols-2">
          {draft.kind !== 'kpi' && (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink-2">分组维度字段 (X 轴 / 扇区)</label>
              <select
                className="bt-input h-9 w-full"
                value={draft.group_field ?? ''}
                onChange={(e) => patch({ group_field: e.target.value || undefined })}
              >
                {table.fields.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {draft.kind !== 'kpi' && isDateField(groupField) && (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink-2">日期聚合粒度</label>
              <select
                className="bt-input h-9 w-full"
                value={draft.date_bucket ?? 'month'}
                onChange={(e) => patch({ date_bucket: e.target.value as ChartDateBucket })}
              >
                {DATE_BUCKETS.map((b) => (
                  <option key={b.bucket} value={b.bucket}>
                    {b.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {draft.kind === 'stacked_bar' && (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink-2">堆叠拆分字段 (Series)</label>
              <select
                className="bt-input h-9 w-full"
                value={draft.series_field ?? ''}
                onChange={(e) => patch({ series_field: e.target.value || undefined })}
              >
                <option value="">不拆分</option>
                {table.fields
                  .filter((f) => f.id !== draft.group_field)
                  .map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
              </select>
            </div>
          )}

          <div>
            <label className="mb-1 block text-[12px] font-medium text-ink-2">汇总指标 (Y 轴 / 数值)</label>
            <select
              className="bt-input h-9 w-full"
              value={draft.metric}
              onChange={(e) => handleMetricChange(e.target.value as ChartMetric)}
            >
              {CHART_METRICS.map((m) => (
                <option
                  key={m.metric}
                  value={m.metric}
                  disabled={
                    (m.needsField === 'numeric' && numericFields.length === 0) ||
                    (m.needsField === 'checkbox' && checkboxFields.length === 0)
                  }
                >
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          {metricMeta.needsField !== 'none' && (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink-2">汇总目标字段</label>
              <select
                className="bt-input h-9 w-full"
                value={draft.value_field ?? ''}
                onChange={(e) => patch({ value_field: e.target.value || undefined })}
              >
                {(metricMeta.needsField === 'numeric' ? numericFields : checkboxFields).map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {draft.kind !== 'kpi' && (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink-2">排序方式</label>
              <select
                className="bt-input h-9 w-full"
                value={draft.sort_by ?? 'field'}
                onChange={(e) => patch({ sort_by: e.target.value as ChartWidget['sort_by'] })}
              >
                <option value="field">按字段选项 / 时间自然顺序</option>
                <option value="value_desc">按指标值从高到低</option>
                <option value="value_asc">按指标值从低到高</option>
              </select>
            </div>
          )}

          {(draft.kind === 'kpi' || draft.kind === 'line' || draft.kind === 'area') && (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink-2">主题强调色</label>
              <div className="flex h-9 items-center gap-1.5">
                {CHART_PALETTE.map((hex, idx) => (
                  <button
                    key={hex}
                    type="button"
                    onClick={() => patch({ color: idx })}
                    className={cn(
                      'size-5 cursor-pointer rounded-full border border-black/10 transition-transform',
                      (draft.color ?? 0) === idx && 'scale-115 ring-2 ring-ink',
                    )}
                    style={{ background: hex }}
                  />
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Live Preview */}
        <div className="rounded-xl border border-line-subtle bg-sunken/60 p-4">
          <div className="mb-2 text-[11.5px] font-semibold text-ink-3">实时预览</div>
          <div className="rounded-xl border border-line-subtle bg-surface p-4">
            <ChartGraphic res={previewRes} onHover={() => {}} onDrill={() => {}} />
          </div>
        </div>
      </ModalBody>

      <ModalActions>
        <Button onClick={onClose}>取消</Button>
        <Button
          variant="primary"
          onClick={() =>
            onSave({
              ...draft,
              title:
                draft.title.trim() ||
                CHART_KINDS.find((k) => k.kind === draft.kind)?.label ||
                '统计图表',
            })
          }
        >
          {initial ? '保存修改' : '添加到仪表盘'}
        </Button>
      </ModalActions>
    </Modal>
  )
}

function formatAxisTick(n: number): string {
  if (!Number.isFinite(n)) return '0'
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(1)}k`
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '')
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
