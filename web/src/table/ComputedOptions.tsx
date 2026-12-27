// Field editor sections for link, lookup, rollup and formula fields.

import { useEffect, useMemo, useRef, useState } from 'react'
import { api, type TableSummary } from '../api'
import { openMenu, openPopover } from '../components/dialog'
import { Button, Select, Switch } from '../components/ui'
import { ROLLUP_AGGS } from './compute'
import { displayText } from './engine'
import { compileFormula, toCellValue, toDisplayExpr, toStoredExpr } from './formula'
import { FieldTypeIcon } from './icons'
import { useTable, type TableModel } from './model'
import { FormulaHelp } from './ViewPanels'
import { fieldTypeLabel, newId, type Field, type FieldOptions, type FieldType } from './types'

interface Props {
  model: TableModel
  /** the field being edited (null while creating one) */
  editing: Field | null
  options: FieldOptions
  setOptions: (o: FieldOptions) => void
}

let tablesCache: Promise<TableSummary[]> | null = null
function useTables(): TableSummary[] | null {
  const [list, setList] = useState<TableSummary[] | null>(null)
  useEffect(() => {
    tablesCache ??= api.tables()
    tablesCache.then(setList).catch(() => setList([]))
    return () => {
      tablesCache = null
    }
  }, [])
  return list
}

export function LinkOptions({ model, editing, options, setOptions }: Props) {
  const tables = useTables()
  const self = model.state
  const target = options.table
  const isSelf = target === self.id
  const wasTwoWay = !!editing?.options.pair
  useEffect(() => {
    if (target) model.ensureLinked(target).catch(() => {})
  }, [model, target])

  const tableOptions = [
    { value: self.id, label: `当前表格（${self.title.trim() || '未命名表格'}）` },
    ...(tables ?? [])
      .filter((t) => t.id !== self.id)
      .map((t) => ({
        value: t.id,
        label: t.title.trim() || '未命名表格',
        description: t.repo_name,
      })),
    ...(tables && target && target !== self.id && !tables.some((t) => t.id === target)
      ? [{ value: target, label: '已删除的表格' }]
      : []),
  ]

  return (
    <>
      <div className="bt-form-row">
        <span>关联表格</span>
        <Select
          size="sm"
          aria-label="关联目标表格"
          placeholder="选择表格…"
          value={target ?? ''}
          options={tableOptions}
          onChange={(val) => {
            const table = val || undefined
            const o: FieldOptions = { ...options, table }
            if (table === self.id) {
              delete o.pair
              delete o.pairName
            }
            setOptions(o)
          }}
        />
      </div>
      {editing && target !== editing.options.table && editing.options.table && <div className="bt-hint warn">更换关联表格将清空此列已有记录关联</div>}
      <div className="bt-check-row">
        <span>允许关联多条记录</span>
        <Switch
          label="允许关联多条记录"
          checked={options.multiple !== false}
          onChange={(on) => setOptions({ ...options, multiple: on ? undefined : false })}
        />
      </div>
      {target && !isSelf && (
        <>
          <div className="bt-check-row">
            <span>双向同步关联</span>
            <Switch
              label="双向同步关联"
              checked={!!options.pair}
              onChange={(on) => {
                const o = { ...options }
                if (on) {
                  o.pair = editing?.options.pair ?? newId()
                  if (!wasTwoWay) o.pairName = self.title.trim() || '关联'
                } else {
                  delete o.pair
                  delete o.pairName
                }
                setOptions(o)
              }}
            />
          </div>
          {options.pair && !wasTwoWay && (
            <label className="bt-form-row">
              <span>目标表反向字段名</span>
              <input className="bt-input sm" value={options.pairName ?? ''} onChange={(e) => setOptions({ ...options, pairName: e.target.value })} />
            </label>
          )}
        </>
      )}
    </>
  )
}

export function LookupOptions({ model, editing, options, setOptions, type }: Props & { type: FieldType }) {
  const t = useTable(model)
  const links = t.fields.filter((f) => f.type === 'link' && f.id !== editing?.id)
  const link = links.find((f) => f.id === options.link)
  const linkedTable = link?.rt?.table
  useEffect(() => {
    if (link?.options.table) model.ensureLinked(link.options.table).catch(() => {})
  }, [model, link?.options.table])
  const targets = linkedTable ? (linkedTable.id === t.id ? t.fields : linkedTable.fields) : []
  const target = targets.find((f) => f.id === options.target)
  if (!links.length) return <div className="bt-hint warn">请先添加「关联」字段后再创建{type === 'lookup' ? '查找引用' : '汇总'}</div>
  return (
    <>
      <div className="bt-form-row">
        <span>关联字段</span>
        <Select
          size="sm"
          aria-label="通过关联字段"
          placeholder="选择关联字段…"
          value={options.link ?? ''}
          options={links.map((f) => ({
            value: f.id,
            label: f.name,
            description: f.rt?.table ? f.rt.table.title.trim() || '未命名表格' : undefined,
            icon: <FieldTypeIcon type="link" size={13} />,
          }))}
          onChange={(v) => setOptions({ ...options, link: v || undefined, target: undefined })}
        />
      </div>
      {link && (
        <div className="bt-form-row">
          <span>{type === 'lookup' ? '引用字段' : '汇总字段'}</span>
          <Select
            size="sm"
            aria-label={type === 'lookup' ? '引用目标字段' : '汇总目标字段'}
            placeholder={linkedTable ? '选择字段…' : (link.rt?.error ?? '加载中…')}
            disabled={!linkedTable}
            value={options.target ?? ''}
            options={targets
              .filter((f) => !(linkedTable?.id === t.id && f.id === editing?.id))
              .map((f) => ({
                value: f.id,
                label: f.name,
                description: fieldTypeLabel(f.type),
                icon: <FieldTypeIcon type={f.type} size={13} />,
              }))}
            onChange={(v) => setOptions({ ...options, target: v || undefined })}
          />
        </div>
      )}
      {type === 'rollup' && (
        <div className="bt-form-row">
          <span>汇总方式</span>
          <Select
            size="sm"
            aria-label="汇总统计函数"
            value={options.agg ?? 'sum'}
            options={ROLLUP_AGGS.map((a) => ({ value: a.agg, label: a.label }))}
            onChange={(v) => setOptions({ ...options, agg: v as FieldOptions['agg'] })}
          />
        </div>
      )}
      {type === 'rollup' && target && ['sum', 'avg', 'min', 'max'].includes(options.agg ?? 'sum') && !['number', 'rating', 'progress', 'autonumber', 'formula', 'rollup', 'lookup'].includes(target.type) && (
        <div className="bt-hint warn">「{target.name}」非数值列，仅可解析为数字的值参与计算</div>
      )}
      {type === 'rollup' && ['sum', 'avg', 'min', 'max'].includes(options.agg ?? 'sum') && <NumberFormat options={options} setOptions={setOptions} />}
    </>
  )
}

export function NumberFormat({ options, setOptions, label = '小数位数' }: { options: FieldOptions; setOptions: (o: FieldOptions) => void; label?: string }) {
  return (
    <>
      <div className="bt-form-row">
        <span>{label}</span>
        <Select
          size="sm"
          aria-label={label}
          value={options.precision === undefined ? '' : String(options.precision)}
          options={[
            { value: '', label: '自动' },
            { value: '0', label: '整数' },
            ...[1, 2, 3, 4].map((n) => ({ value: String(n), label: `${n} 位小数` })),
          ]}
          onChange={(v) => setOptions({ ...options, precision: v === '' ? undefined : Number(v) })}
        />
      </div>
      <div className="bt-check-row">
        <span>千分位分隔符</span>
        <Switch
          label="千分位分隔符"
          checked={!!options.thousands}
          onChange={(on) => setOptions({ ...options, thousands: on || undefined })}
        />
      </div>
    </>
  )
}

/** Formula editor: the text as typed (field names) is kept in `text`; `options.expr` is the stored form. */
export function FormulaOptions({ model, editing, options, setOptions }: Props) {
  const t = useTable(model)
  const [text, setText] = useState(() => toDisplayExpr(t, options.expr ?? ''))
  const ref = useRef<HTMLTextAreaElement>(null)
  const fields = useMemo(() => t.fields.filter((f) => f.id !== editing?.id), [t.fields, editing?.id])
  const stored = toStoredExpr({ fields }, text)
  const check = useMemo(() => {
    if (!text.trim()) return null
    const c = compileFormula({ fields }, stored)
    if (!c.ok) return c
    const samples = t.records.slice(0, 3).map((r) => toCellValue(c.run(r)))
    return { ok: true as const, samples }
  }, [fields, stored, text, t.records])
  const change = (v: string) => {
    setText(v)
    setOptions({ ...options, expr: toStoredExpr({ fields }, v) })
  }
  const insert = (s: string, back = 0) => {
    const el = ref.current
    if (!el) return
    const a = el.selectionStart
    const v = el.value.slice(0, a) + s + el.value.slice(el.selectionEnd)
    change(v)
    requestAnimationFrame(() => {
      el.focus()
      const p = a + s.length - back
      el.setSelectionRange(p, p)
    })
  }
  const preview = (v: { value: any; kind?: string }) => {
    if (v.value === undefined) return '空'
    if (v.kind === 'number') return displayText({ id: '', name: '', type: 'number', options: { precision: options.precision, thousands: options.thousands }, sort: 0 }, v.value)
    if (v.kind === 'checkbox') return v.value ? '✓ 真' : '✗ 假'
    return Array.isArray(v.value) ? v.value.join(', ') : String(v.value)
  }
  return (
    <>
      <div className="bt-form-row">
        <span>公式表达式</span>
        <textarea
          ref={ref}
          className={'bt-input bt-expr-input' + (check && !check.ok ? ' invalid' : '')}
          rows={3}
          spellCheck={false}
          autoFocus={!!editing}
          value={text}
          placeholder={'例如 {单价} * {数量}'}
          onChange={(e) => change(e.target.value)}
        />
        <div className="bt-expr-bar">
          <Button
            size="sm"
            variant="ghost"
            onClick={(e) =>
              openMenu(
                e.currentTarget,
                fields.map((f) => ({ label: f.name, icon: <FieldTypeIcon type={f.type} size={13} />, onClick: () => insert(`{${f.name}}`) })),
                { align: 'left', width: 220 },
              )
            }
          >
            {'{ }'} 字段
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={(e) => openPopover(e.currentTarget, (close) => <FormulaHelp formula onPick={(name) => (close(), insert(name + '()', 1))} />, { width: 380, align: 'left' })}
          >
            ƒ 函数
          </Button>
        </div>
        {check && !check.ok && <div className="bt-expr-error">{check.error}</div>}
        {check?.ok && check.samples.length > 0 && (
          <div className="bt-expr-ok">
            预览：
            {check.samples.map((v, i) => (
              <span key={i} className="bt-expr-sample">
                {preview(v)}
              </span>
            ))}
          </div>
        )}
      </div>
      <NumberFormat options={options} setOptions={setOptions} label="数值结果精度" />
    </>
  )
}
