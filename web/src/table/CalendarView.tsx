import { useLayoutEffect, useMemo, useState, type DragEvent } from 'react'
import { openPopover } from '../components/dialog'
import { IconChevron, IconPlus } from '../components/icons'
import { Button, IconButton } from '../components/ui'
import {
  addDays,
  calendarEndField,
  calendarField,
  calendarFieldOk,
  cellMatches,
  cellValue,
  choiceOf,
  dayOf,
  dayStr,
  diffDays,
  parseDay,
  searchNeedle,
  titleReader,
  viewRecords,
  visibleFields,
} from './engine'
import { IconToday } from './icons'
import type { TableModel } from './model'
import { useVirtualList } from './virtual'
import type { Field, Rec, TableData, View } from './types'

export { addDays, calendarEndField, calendarField, calendarFieldOk, dayOf, dayStr, diffDays, parseDay }

interface Props {
  model: TableModel
  table: TableData
  view: View
  readOnly: boolean
  onOpenRecord: (id: string, list: string[]) => void
  search?: string
  onSearchCount?: (n: number) => void
}

const WEEK = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const MAX_CHIPS = 3
const MAX_SPAN = 62

export default function CalendarView({ model, table, view, readOnly, onOpenRecord, search = '', onSearchCount }: Props) {
  const field = calendarField(table, view)
  const end = calendarEndField(table, view)
  const colorField = useMemo(
    () => table.fields.find((f) => f.id === view.config.colorField && f.type === 'select') ?? table.fields.find((f) => f.type === 'select'),
    [table.fields, view.config.colorField],
  )
  const needle = searchNeedle(search)
  const visFields = useMemo(() => visibleFields(table, view), [table, view])
  const records = useMemo(() => {
    const list = viewRecords(table, view, model.sticky)
    if (!needle) return list
    return list.filter((r) => visFields.some((f) => cellMatches(f, r, needle)))
  }, [table, view, model, needle, visFields])
  useLayoutEffect(() => onSearchCount?.(records.length), [records.length, onSearchCount])

  const ids = useMemo(() => records.map((r) => r.id), [records])
  const today = dayStr(new Date())
  const [month, setMonth] = useState(() => today.slice(0, 7))
  const [drag, setDrag] = useState<{ id: string; from: string } | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const writable = !readOnly && field?.type === 'date'

  const days = useMemo(() => {
    const first = parseDay(month + '-01')
    const start = new Date(first)
    start.setDate(1 - ((first.getDay() + 6) % 7))
    return Array.from({ length: 42 }, (_, i) => {
      const d = new Date(start)
      d.setDate(start.getDate() + i)
      return dayStr(d)
    })
  }, [month])

  const { byDay, unscheduled } = useMemo(() => {
    const byDay = new Map<string, Rec[]>()
    const unscheduled: Rec[] = []
    if (!field) return { byDay, unscheduled }
    const lo = days[0]
    const hi = days[days.length - 1]
    for (const r of records) {
      const s = dayOf(cellValue(r, field))
      if (!s) {
        unscheduled.push(r)
        continue
      }
      let e = end ? dayOf(cellValue(r, end)) : undefined
      if (!e || e < s) e = s
      if (e < lo || s > hi) continue
      const n = Math.min(diffDays(e, s), MAX_SPAN)
      for (let i = 0; i <= n; i++) {
        const d = addDays(s, i)
        if (d < lo) continue
        if (d > hi) break
        let l = byDay.get(d)
        if (!l) byDay.set(d, (l = []))
        l.push(r)
      }
    }
    return { byDay, unscheduled }
  }, [records, field, end, days])

  const readTitle = useMemo(() => titleReader(table, view), [table, view])

  if (!field)
    return (
      <div className="bt-kanban-empty">
        <div className="text-[14px] font-semibold text-ink">请先添加日期字段</div>
      </div>
    )

  const title = (r: Rec) => readTitle(r) || '未命名记录'
  const chipColorCls = (r: Rec) => {
    if (!colorField) return ''
    const c = choiceOf(colorField, cellValue(r, colorField))
    return c ? ` c${c.color % 10}` : ''
  }
  const shift = (n: number) => {
    const d = parseDay(month + '-01')
    d.setMonth(d.getMonth() + n)
    setMonth(dayStr(d).slice(0, 7))
  }
  const withTime = (day: string, cur: any) => day + (field.options.time ? (typeof cur === 'string' && cur.length > 10 ? cur.slice(10) : ' 09:00') : '')

  const add = (day: string) => {
    const [id] = model.addRecords([{ [field.id]: withTime(day, undefined) }])
    onOpenRecord(id, [...ids, id])
  }

  const drop = (e: DragEvent, day: string) => {
    e.preventDefault()
    setOver(null)
    if (!drag) return
    const rec = model.record(drag.id)
    setDrag(null)
    if (!rec) return
    const start = dayOf(rec.data[field.id])
    const delta = start ? diffDays(day, drag.from) : 0
    const nextStart = start ? addDays(start, delta) : day
    if (nextStart === start) return
    const changes = [{ rec: rec.id, field: field.id, value: withTime(nextStart, rec.data[field.id]) }]
    const e0 = end?.type === 'date' ? dayOf(rec.data[end.id]) : undefined
    if (end && e0) changes.push({ rec: rec.id, field: end.id, value: end.options.time ? addDays(e0, delta) + (rec.data[end.id].slice(10) || '') : addDays(e0, delta) })
    model.sticky.add(rec.id)
    model.setCells(changes)
  }

  const listPopover = (el: HTMLElement, list: Rec[], heading: string) =>
    openPopover(
      el,
      (close) => (
        <CalendarRecordList
          list={list}
          heading={heading}
          colorField={colorField}
          readTitle={readTitle}
          onPick={(recId, listIds) => {
            close()
            onOpenRecord(recId, listIds)
          }}
        />
      ),
      { width: 268 },
    )

  const [y, m] = month.split('-').map(Number)
  return (
    <div className="bt-cal">
      <div className="bt-cal-head">
        <IconButton size="sm" label="上个月" onClick={() => shift(-1)}>
          <IconChevron width={15} height={15} style={{ transform: 'rotate(180deg)' }} />
        </IconButton>
        <div className="bt-cal-month">
          {y} 年 {m} 月
        </div>
        <IconButton size="sm" label="下个月" onClick={() => shift(1)}>
          <IconChevron width={15} height={15} />
        </IconButton>
        <IconButton size="sm" label="定位到今天" active={month === today.slice(0, 7)} onClick={() => setMonth(today.slice(0, 7))}>
          <IconToday width={14.5} height={14.5} />
        </IconButton>
        <span className="spacer" />
        {unscheduled.length > 0 && (
          <Button size="sm" variant="ghost" onClick={(e) => listPopover(e.currentTarget, unscheduled, `未排期 (${unscheduled.length})`)}>
            未排期 {unscheduled.length}
          </Button>
        )}
      </div>
      <div className="bt-cal-grid">
        {WEEK.map((w, i) => (
          <div key={w} className={'bt-cal-week' + (i >= 5 ? ' weekend' : '')}>
            {w}
          </div>
        ))}
        {days.map((d) => {
          const list = byDay.get(d) ?? []
          const shown = list.slice(0, MAX_CHIPS)
          return (
            <div
              key={d}
              className={'bt-cal-day' + (d.slice(0, 7) !== month ? ' other' : '') + (d === today ? ' today' : '') + (over === d ? ' over' : '')}
              onDragOver={(e) => {
                if (!drag) return
                e.preventDefault()
                if (over !== d) setOver(d)
              }}
              onDragLeave={() => over === d && setOver(null)}
              onDrop={(e) => drop(e, d)}
              onDoubleClick={(e) => writable && e.target === e.currentTarget && add(d)}
            >
              <div className="bt-cal-date">
                <span>{Number(d.slice(8))}</span>
                {writable && (
                  <button className="icon-btn sm bt-cal-add" title="新建记录" aria-label="新建记录" onClick={() => add(d)}>
                    <IconPlus width={13} height={13} />
                  </button>
                )}
              </div>
              {shown.map((r) => {
                const s = dayOf(cellValue(r, field))
                const t = title(r)
                return (
                  <button
                    key={r.id}
                    className={'bt-cal-chip' + chipColorCls(r) + (end && s !== d ? ' cont' : '')}
                    draggable={writable}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move'
                      e.dataTransfer.setData('text/plain', r.id)
                      setDrag({ id: r.id, from: d })
                    }}
                    onDragEnd={() => {
                      setDrag(null)
                      setOver(null)
                    }}
                    onClick={() => onOpenRecord(r.id, ids)}
                    title={t}
                  >
                    <span className="ellipsis">{t}</span>
                  </button>
                )
              })}
              {list.length > MAX_CHIPS && (
                <button className="bt-cal-more" onClick={(e) => listPopover(e.currentTarget, list, `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8))} 日`)}>
                  + {list.length - MAX_CHIPS} 条更多
                </button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function CalendarRecordList({
  list,
  heading,
  colorField,
  readTitle,
  onPick,
}: {
  list: Rec[]
  heading: string
  colorField: Field | undefined
  readTitle: (r: Rec) => string
  onPick: (recId: string, listIds: string[]) => void
}) {
  const vList = useVirtualList<HTMLDivElement>(list.length, 27, 10)
  const listIds = useMemo(() => list.map((r) => r.id), [list])
  return (
    <div className="bt-cal-pop">
      <div className="bt-panel-title">{heading}</div>
      <div
        ref={vList.containerRef}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 5,
          paddingTop: vList.before,
          paddingBottom: vList.after,
        }}
      >
        {list.slice(vList.start, vList.end).map((r) => {
          const c = colorField ? choiceOf(colorField, cellValue(r, colorField)) : undefined
          const cls = c ? ` c${c.color % 10}` : ''
          return (
            <button
              key={r.id}
              data-vrow
              className={'bt-cal-chip' + cls}
              onClick={() => onPick(r.id, listIds)}
            >
              <span className="ellipsis">{readTitle(r) || '未命名记录'}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
