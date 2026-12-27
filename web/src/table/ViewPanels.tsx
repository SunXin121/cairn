import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { openMenu, openPopover } from '../components/dialog'
import { IconClose, IconEdit, IconPlus, IconSearch, IconTrash } from '../components/icons'
import { Button, IconButton, Segmented, Select, Switch } from '../components/ui'
import { DateField } from './DatePicker'
import { ChoicePicker, Tags } from './editors'
import {
  calendarEndField,
  calendarField,
  calendarFieldOk,
  cellValue,
  coverField,
  DATE_PRESETS,
  defaultCondValue,
  defaultSummaryKind,
  displayText,
  exprField,
  filterOps,
  ganttColorOk,
  ganttDepOk,
  ganttProgressOk,
  groupRows,
  kanbanField,
  kanbanFieldOk,
  orderedFields,
  summaryKinds,
  viewRecords,
  type GridRow,
} from './engine'
import { openFieldEditor } from './FieldEditor'
import { compileFilter, compileFormula, FORMULA_FUNCTIONS, toDisplayExpr, toStoredExpr } from './formula'
import { FieldTypeIcon, IconGrip } from './icons'
import { orderIds, useTable, type TableModel } from './model'
import { baseField, fieldTypeLabel, newId, type Field, type FilterCond, type SortRule, type SummaryKind, type View } from './types'

/** Select value standing for "use an expression" */
const EXPR = '__expr'

function useView(model: TableModel, viewId: string): [View | undefined, Field[]] {
  const t = useTable(model)
  const v = t.views.find((x) => x.id === viewId)
  return [v, t.fields]
}

function FieldSelect({ fields, value, onChange, label = '选择字段' }: { fields: Field[]; value: string; onChange: (id: string) => void; label?: string }) {
  return (
    <Select
      size="sm"
      className="bt-cond-field"
      aria-label={label}
      value={value}
      options={fields.map((f) => ({
        value: f.id,
        label: f.name,
        icon: <FieldTypeIcon type={f.type} size={13} />,
      }))}
      onChange={onChange}
    />
  )
}

// ---------- filter ----------

export function FilterPanel({ model, viewId }: { model: TableModel; viewId: string }) {
  const [view, fields] = useView(model, viewId)
  if (!view) return null
  const filter = view.config.filter ?? { conj: 'and' as const, conds: [] }
  const set = (conds: FilterCond[], conj = filter.conj) => model.updateView(viewId, { filter: { conj, conds } })
  const update = (i: number, patch: Partial<FilterCond>) => set(filter.conds.map((c, j) => (j === i ? { ...c, ...patch } : c)))

  return (
    <div className="bt-panel">
      <div className="bt-panel-title">
        <span>筛选</span>
        <span className="spacer" />
        {filter.conds.length > 0 && (
          <IconButton size="sm" label="清空全部筛选" variant="danger-ghost" onClick={() => set([])}>
            <IconTrash width={13.5} height={13.5} />
          </IconButton>
        )}
      </div>
      {filter.conds.length === 0 && <div className="bt-panel-empty">暂无筛选规则</div>}
      {filter.conds.map((c, i) => {
        const conj = (
          <span className="bt-cond-conj">
            {i === 0 ? (
              '满足'
            ) : i === 1 ? (
              <Select<'and' | 'or'>
                size="sm"
                aria-label="条件逻辑关系"
                value={filter.conj}
                options={[
                  { value: 'and', label: '且' },
                  { value: 'or', label: '或' },
                ]}
                onChange={(v) => set(filter.conds, v)}
              />
            ) : filter.conj === 'and' ? (
              '且'
            ) : (
              '或'
            )}
          </span>
        )
        const remove = (
          <IconButton size="sm" label="删除筛选条件" onClick={() => set(filter.conds.filter((_, j) => j !== i))}>
            <IconClose width={13.5} height={13.5} />
          </IconButton>
        )
        if (c.op === 'expr') return <ExprCond key={c.id} model={model} value={c.value ?? ''} conj={conj} remove={remove} onChange={(value) => update(i, { value })} />
        const f0 = fields.find((x) => x.id === c.field)
        const f = f0 && baseField(f0)
        const ops = f ? filterOps(f.type) : []
        const op = ops.find((o) => o.op === c.op)
        return (
          <div key={c.id} className="bt-cond">
            {conj}
            <FieldSelect
              fields={fields}
              value={c.field}
              onChange={(id) => {
                const nf = baseField(fields.find((x) => x.id === id)!)
                update(i, { field: id, op: filterOps(nf.type)[0].op, value: defaultCondValue(nf.type) })
              }}
            />
            <Select<FilterCond['op']>
              size="sm"
              className="bt-cond-op"
              aria-label="筛选运算符"
              value={c.op}
              options={ops.map((o) => ({ value: o.op, label: o.label }))}
              onChange={(v) => update(i, { op: v })}
            />
            {f && !op?.unary ? <CondValue field={f} value={c.value} onChange={(value) => update(i, { value })} /> : <span className="bt-cond-value" />}
            {remove}
          </div>
        )
      })}
      <div className="bt-panel-actions">
        <Button
          size="sm"
          variant="ghost"
          icon={<IconPlus width={13.5} height={13.5} />}
          onClick={() => {
            const f = fields[0]
            set([...filter.conds, { id: newId(), field: f.id, op: filterOps(f.type)[0].op, value: defaultCondValue(f.type) }])
          }}
        >
          筛选条件
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon={<IconPlus width={13.5} height={13.5} />}
          onClick={() => set([...filter.conds, { id: newId(), field: '', op: 'expr', value: '' }])}
        >
          公式条件
        </Button>
      </div>
    </div>
  )
}

function ExprCond({ model, value, conj, remove, onChange }: { model: TableModel; value: string; conj: ReactNode; remove: ReactNode; onChange: (stored: string) => void }) {
  return <ExprInput model={model} value={value} lead={conj} trailing={remove} onChange={onChange} mode="filter" />
}

export function ExprInput({
  model,
  value,
  onChange,
  mode,
  lead,
  trailing,
  extra,
  placeholder,
  sample,
}: {
  model: TableModel
  value: string
  onChange: (stored: string) => void
  mode: 'filter' | 'value'
  lead?: ReactNode
  trailing?: ReactNode
  extra?: ReactNode
  placeholder?: string
  sample?: boolean
}) {
  const t = useTable(model)
  const [text, setText] = useState(() => toDisplayExpr(t, value))
  const ref = useRef<HTMLTextAreaElement>(null)
  const stored = text.trim() ? toStoredExpr(t, text) : ''
  const isLargeTable = t.records.length > 2000
  const [debouncedStored, setDebouncedStored] = useState(stored)
  useEffect(() => {
    if (!isLargeTable) {
      setDebouncedStored(stored)
      return
    }
    const timer = window.setTimeout(() => setDebouncedStored(stored), 200)
    return () => clearTimeout(timer)
  }, [stored, isLargeTable])

  const res = useMemo(
    () => (stored ? (mode === 'filter' ? compileFilter(t, stored) : compileFormula(t, stored)) : null),
    [t, stored, mode],
  )
  const evalStored = isLargeTable ? debouncedStored : stored
  const status = useMemo(() => {
    if (!evalStored || (res && !res.ok)) return null
    const evalRes = evalStored === stored ? res : mode === 'filter' ? compileFilter(t, evalStored) : compileFormula(t, evalStored)
    if (!evalRes?.ok) return null
    if ('test' in evalRes) {
      let n = 0
      for (const r of t.records) if (evalRes.test(r)) n++
      return `匹配 ${n} 条`
    }
    const f = exprField(t, evalStored)
    if (!f) return null
    if (sample) {
      for (const r of t.records) {
        const v = displayText(f, cellValue(r, f))
        if (v) return `示例：${v.length > 24 ? v.slice(0, 24) + '…' : v}`
      }
      return null
    }
    const seen = new Set<string>()
    for (const r of t.records) seen.add(displayText(f, cellValue(r, f)))
    seen.delete('')
    return `${seen.size} 组结果`
  }, [res, t, stored, evalStored, mode, sample])
  const change = (v: string) => {
    setText(v)
    onChange(v.trim() ? toStoredExpr(t, v) : '')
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
  return (
    <div className={'bt-cond-expr' + (lead ? '' : ' no-lead')}>
      <div className="bt-cond">
        {lead}
        <textarea
          ref={ref}
          className={'bt-input bt-expr-input' + (res && !res.ok ? ' invalid' : '')}
          rows={2}
          spellCheck={false}
          value={text}
          placeholder={placeholder ?? (mode === 'filter' ? '例如 {价格} > 100 AND CONTAINS({标题}, "bug")' : '例如 YEAR({日期}) & "年" 或 IF({价格} > 100, "高", "低")')}
          onChange={(e) => change(e.target.value)}
        />
        {trailing}
      </div>
      <div className="bt-expr-bar">
        <Button
          size="sm"
          variant="ghost"
          onClick={(e) =>
            openMenu(
              e.currentTarget,
              t.fields.map((f) => ({ label: f.name, icon: <FieldTypeIcon type={f.type} size={14} />, onClick: () => insert(`{${f.name}}`) })),
              { align: 'left', width: 220 },
            )
          }
        >
          {'{ }'} 字段
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={(e) => openPopover(e.currentTarget, (close) => <FormulaHelp onPick={(name) => (close(), insert(name + '()', 1))} formula={mode === 'value'} />, { width: 380, align: 'left' })}
        >
          ƒ 函数
        </Button>
        {extra}
        <span className="spacer" />
        {res && !res.ok ? <span className="bt-expr-error">{res.error}</span> : status ? <span className="bt-expr-ok">{status}</span> : null}
      </div>
    </div>
  )
}

export function FormulaHelp({ onPick, formula }: { onPick: (name: string) => void; formula?: boolean }) {
  const groups = [...new Set(FORMULA_FUNCTIONS.map((f) => f.group))]
  return (
    <div className="bt-formula-help">
      <div className="bt-formula-syntax">
        <div>
          字段写作 <code>{'{字段名}'}</code>，文本使用 <code>"引号"</code>，比较 <code>= != &gt; &gt;= &lt; &lt;=</code>，逻辑 <code>AND OR NOT</code>
        </div>
        <div>
          示例：
          {formula ? <code>{'IF({截止日期} < TODAY(), "已逾期", DAYS({截止日期}, TODAY()) & " 天")'}</code> : <code>{'{截止日期} < TODAY() AND {状态} != "已完成"'}</code>}
        </div>
      </div>
      {groups.map((g) => (
        <div key={g} className="bt-formula-group">
          <div className="bt-formula-group-title">{g}</div>
          {FORMULA_FUNCTIONS.filter((f) => f.group === g).map((f) => (
            <button key={f.name} type="button" className="bt-formula-fn" onClick={() => onPick(f.name)}>
              <code>{f.sig}</code>
              <span>{f.desc}</span>
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}

function CondValue({ field, value, onChange }: { field: Field; value: any; onChange: (v: any) => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  switch (field.type) {
    case 'checkbox':
      return (
        <Select<'1' | '0'>
          size="sm"
          className="bt-cond-value"
          aria-label="勾选状态"
          value={value ? '1' : '0'}
          options={[
            { value: '1', label: '已勾选' },
            { value: '0', label: '未勾选' },
          ]}
          onChange={(v) => onChange(v === '1')}
        />
      )
    case 'select':
    case 'multiselect': {
      const pseudo: Field = { ...field, type: 'multiselect' }
      return (
        <button
          ref={ref}
          type="button"
          className="bt-input sm bt-cond-value bt-choice-field"
          onClick={() =>
            openPopover(ref.current!, (close) => <PickerState field={pseudo} initial={Array.isArray(value) ? value : []} onChange={onChange} onDone={close} />, { width: 268 })
          }
        >
          {Array.isArray(value) && value.length ? <Tags field={pseudo} value={value} /> : <span className="muted">选择选项…</span>}
        </button>
      )
    }
    case 'date':
    case 'created_time':
    case 'modified_time': {
      const preset = DATE_PRESETS.some((p) => p.value === value)
      return (
        <span className="bt-cond-value bt-cond-date">
          <Select
            size="sm"
            aria-label="日期筛选范围"
            value={preset ? String(value) : 'exact'}
            options={[
              ...DATE_PRESETS.map((p) => ({ value: p.value, label: p.label })),
              { value: 'exact', label: '具体日期' },
            ]}
            onChange={(v) => onChange(v === 'exact' ? '' : v)}
          />
          {!preset && <DateField small value={typeof value === 'string' && value ? value : undefined} onChange={(v) => onChange(v ?? '')} placeholder="选择日期" />}
        </span>
      )
    }
    default:
      return (
        <input
          className="bt-input sm bt-cond-value"
          value={value ?? ''}
          inputMode={field.type === 'number' || field.type === 'autonumber' ? 'decimal' : undefined}
          placeholder="输入值…"
          onChange={(e) => onChange(e.target.value)}
        />
      )
  }
}

function PickerState({ field, initial, onChange, onDone }: { field: Field; initial: string[]; onChange: (v: string[]) => void; onDone: () => void }) {
  const [v, setV] = useState(initial)
  return (
    <ChoicePicker
      field={field}
      value={v}
      onChange={(x) => {
        setV(x ?? [])
        onChange(x ?? [])
      }}
      onDone={onDone}
    />
  )
}

// ---------- sort / group ----------

function RulesPanel({ model, viewId, kind }: { model: TableModel; viewId: string; kind: 'sorts' | 'groups' }) {
  const [view, fields] = useView(model, viewId)
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  if (!view) return null
  const rules: SortRule[] = view.config[kind] ?? []
  const set = (r: SortRule[]) => model.updateView(viewId, kind === 'groups' ? { groups: r, collapsed: [] } : { sorts: r })
  const update = (i: number, patch: Partial<SortRule>) => set(rules.map((x, j) => (j === i ? { ...x, ...patch } : x)))
  const moveRule = (from: number, to: number) => {
    if (from === to) return
    const next = [...rules]
    const [picked] = next.splice(from, 1)
    next.splice(to, 0, picked)
    set(next)
  }
  const unused = fields.filter((f) => !rules.some((r) => r.expr === undefined && r.field === f.id) && (kind === 'sorts' || f.type !== 'attachment'))
  const max = kind === 'groups' ? 3 : 5
  const order = (r: SortRule, i: number) => (
    <Select<'0' | '1'>
      size="sm"
      className="w-[116px] shrink-0"
      aria-label="排序方向"
      value={r.desc ? '1' : '0'}
      options={[
        { value: '0', label: '升序 A → Z' },
        { value: '1', label: '降序 Z → A' },
      ]}
      onChange={(v) => update(i, { desc: v === '1' })}
    />
  )
  const remove = (i: number) => (
    <IconButton size="sm" label="删除规则" onClick={() => set(rules.filter((_, j) => j !== i))}>
      <IconClose width={13.5} height={13.5} />
    </IconButton>
  )
  const collapseAll = () => {
    const t = model.data
    const recs = viewRecords(t, view, model.sticky)
    const paths = groupRows(t, recs, rules, new Set())
      .filter((x): x is Extract<GridRow, { kind: 'group' }> => x.kind === 'group')
      .map((x) => x.path)
    model.updateView(viewId, { collapsed: paths })
  }
  return (
    <div className="bt-panel">
      <div className="bt-panel-title">
        <span>{kind === 'sorts' ? '排序' : '分组'}</span>
        <span className="spacer" />
        {kind === 'groups' && rules.length > 0 && (
          <>
            <Button size="sm" variant="ghost" onClick={() => model.updateView(viewId, { collapsed: [] })}>
              展开
            </Button>
            <Button size="sm" variant="ghost" onClick={collapseAll}>
              折叠
            </Button>
          </>
        )}
        {rules.length > 0 && (
          <IconButton size="sm" label="清空全部" variant="danger-ghost" onClick={() => set([])}>
            <IconTrash width={13.5} height={13.5} />
          </IconButton>
        )}
      </div>
      {rules.length === 0 && <div className="bt-panel-empty">{kind === 'sorts' ? '暂无排序规则' : '暂无分组规则（最多 3 级）'}</div>}
      {rules.map((r, i) =>
        r.expr !== undefined ? (
          <ExprInput key={r.id ?? 'e' + i} model={model} value={r.expr} mode="value" trailing={remove(i)} extra={order(r, i)} onChange={(expr) => update(i, { expr })} />
        ) : (
          <div
            key={r.field + i}
            className="bt-cond"
            draggable={rules.length > 1}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = 'move'
              setDragIdx(i)
            }}
            onDragEnd={() => setDragIdx(null)}
            onDragOver={(e) => dragIdx !== null && e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              if (dragIdx !== null) moveRule(dragIdx, i)
              setDragIdx(null)
            }}
          >
            {rules.length > 1 && (
              <span className="bt-drag-handle" title="拖拽调整优先级">
                <IconGrip width={13} height={13} />
              </span>
            )}
            <FieldSelect fields={fields.filter((f) => f.id === r.field || unused.includes(f))} value={r.field} onChange={(id) => update(i, { field: id })} />
            {order(r, i)}
            {remove(i)}
          </div>
        ),
      )}
      {rules.length < max && (
        <div className="bt-panel-actions">
          {unused.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              icon={<IconPlus width={13.5} height={13.5} />}
              onClick={() => {
                const pick = kind === 'groups' ? (unused.find((f) => f.type === 'select') ?? unused.find((f) => f.type === 'checkbox' || f.type === 'multiselect') ?? unused[0]) : unused[0]
                set([...rules, { field: pick.id }])
              }}
            >
              {kind === 'sorts' ? '排序字段' : '分组字段'}
            </Button>
          )}
          <Button size="sm" variant="ghost" icon={<IconPlus width={13.5} height={13.5} />} onClick={() => set([...rules, { field: '', expr: '', id: newId() }])}>
            表达式
          </Button>
        </div>
      )}
      {kind === 'groups' && rules.length > 0 && (
        <div className="bt-check-row">
          <span>分组标题行显示汇总</span>
          <Switch
            label="分组标题行显示汇总"
            checked={!view.config.hideGroupSummary}
            onChange={(on) => model.updateView(viewId, { hideGroupSummary: !on || undefined })}
          />
        </div>
      )}
    </div>
  )
}

export const SortPanel = (p: { model: TableModel; viewId: string }) => <RulesPanel {...p} kind="sorts" />
export const GroupPanel = (p: { model: TableModel; viewId: string }) => <RulesPanel {...p} kind="groups" />

export function KanbanPanel({ model, viewId }: { model: TableModel; viewId: string }) {
  const [view, fields] = useView(model, viewId)
  if (!view) return null
  const t = model.data
  const options = fields.filter(kanbanFieldOk)
  const cur = kanbanField(t, view)
  const isExpr = view.config.kanbanExpr !== undefined
  return (
    <div className="bt-panel">
      <div className="bt-panel-title">分组依据</div>
      <Select
        size="sm"
        aria-label="看板分组字段"
        placeholder="选择分组字段…"
        value={isExpr ? EXPR : (cur?.id ?? '')}
        options={[
          ...options.map((f) => ({
            value: f.id,
            label: f.name,
            description: fieldTypeLabel(f.type),
            icon: <FieldTypeIcon type={f.type} size={13} />,
          })),
          { value: EXPR, label: '按表达式分组…' },
        ]}
        onChange={(v) => model.updateView(viewId, v === EXPR ? { kanbanExpr: '' } : { kanbanField: v, kanbanExpr: undefined })}
      />
      {isExpr && <ExprInput key={viewId} model={model} value={view.config.kanbanExpr ?? ''} mode="value" onChange={(kanbanExpr) => model.updateView(viewId, { kanbanExpr })} />}
      {cur?.type !== 'checkbox' && (
        <div className="bt-check-row">
          <span>显示「未分组」列</span>
          <Switch
            label="显示未分组列"
            checked={!view.config.hideEmptyColumn}
            onChange={(on) => model.updateView(viewId, { hideEmptyColumn: !on || undefined })}
          />
        </div>
      )}
      <div className="bt-panel-title pt-1">列顶部统计</div>
      <KanbanSummaryControls model={model} viewId={viewId} />
    </div>
  )
}

export function KanbanSummaryControls({ model, viewId }: { model: TableModel; viewId: string }) {
  const [view] = useView(model, viewId)
  if (!view) return null
  const t = model.data
  const fields = t.fields.filter((f) => f.type !== 'attachment')
  const ks = view.config.kanbanSummary
  const sumField = ks?.field ? fields.find((f) => f.id === ks.field) : undefined
  const kinds = sumField ? summaryKinds(sumField).filter((k) => k.kind !== 'none' && k.kind !== 'count') : []
  const sumKind = sumField && ks?.kind && kinds.some((k) => k.kind === ks.kind) ? ks.kind : sumField ? defaultSummaryKind(sumField) : 'none'

  return (
    <div className="bt-cond">
      <Select
        size="sm"
        className="min-w-0 flex-1"
        aria-label="统计字段"
        value={sumField?.id ?? ''}
        options={[
          { value: '', label: '仅记录数' },
          ...fields.map((f) => ({
            value: f.id,
            label: f.name,
            icon: <FieldTypeIcon type={f.type} size={13} />,
          })),
        ]}
        onChange={(id) => {
          if (!id) {
            model.updateView(viewId, { kanbanSummary: undefined })
            return
          }
          const nf = fields.find((x) => x.id === id)
          if (!nf) return
          const nfKinds = summaryKinds(nf).filter((k) => k.kind !== 'none' && k.kind !== 'count')
          const nextKind = ks?.kind && nfKinds.some((k) => k.kind === ks.kind) ? ks.kind : defaultSummaryKind(nf)
          model.updateView(viewId, { kanbanSummary: { field: nf.id, kind: nextKind } })
        }}
      />
      {sumField && kinds.length > 0 && (
        <Select<SummaryKind>
          size="sm"
          className="w-[106px] shrink-0"
          aria-label="统计方式"
          value={sumKind}
          options={kinds.map((k) => ({ value: k.kind, label: k.label }))}
          onChange={(v) => model.updateView(viewId, { kanbanSummary: { field: sumField.id, kind: v } })}
        />
      )}
    </div>
  )
}

// ---------- fields ----------

export function FieldsPanel({ model, viewId, readOnly }: { model: TableModel; viewId: string; readOnly: boolean }) {
  const t = useTable(model)
  const view = t.views.find((v) => v.id === viewId)
  const [drag, setDrag] = useState<string | null>(null)
  const [q, setQ] = useState('')
  if (!view) return null
  const fields = orderedFields(t, view)
  const hidden = new Set(view.config.hidden ?? [])
  const setHidden = (h: Set<string>) => model.updateView(viewId, { hidden: [...h] })
  const move = (id: string, before: string) => {
    const order = orderIds(t, view).filter((x) => x !== id)
    const i = order.indexOf(before)
    order.splice(i < 0 ? order.length : i, 0, id)
    model.updateView(viewId, { order })
  }
  const needle = q.trim().toLowerCase()
  const filteredFields = needle ? fields.filter((f) => f.name.toLowerCase().includes(needle)) : fields

  return (
    <div className="bt-panel">
      <div className="bt-panel-title">
        <span>字段显示</span>
        <span className="spacer" />
        <Button size="sm" variant="ghost" onClick={() => setHidden(new Set())}>
          全显
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setHidden(new Set(fields.slice(1).map((f) => f.id)))}>
          仅主列
        </Button>
      </div>
      {fields.length > 5 && (
        <div className="bt-field-search">
          <IconSearch width={13} height={13} />
          <input value={q} placeholder="搜索字段…" onChange={(e) => setQ(e.target.value)} />
          {q && (
            <IconButton size="sm" label="清除搜索" onClick={() => setQ('')}>
              <IconClose width={12} height={12} />
            </IconButton>
          )}
        </div>
      )}
      <div className="bt-field-list">
        {filteredFields.map((f) => {
          const isPrimary = f.id === fields[0]?.id
          return (
            <div
              key={f.id}
              className={'bt-field-item' + (drag === f.id ? ' dragging' : '')}
              draggable={!isPrimary && !needle}
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = 'move'
                setDrag(f.id)
              }}
              onDragEnd={() => setDrag(null)}
              onDragOver={(e) => !isPrimary && drag && e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault()
                if (drag && drag !== f.id && !isPrimary) move(drag, f.id)
                setDrag(null)
              }}
            >
              <span className="bt-drag-handle">{!isPrimary && !needle ? <IconGrip width={13} height={13} /> : null}</span>
              <FieldTypeIcon type={f.type} size={14} className="bt-field-icon" />
              <span className="ellipsis bt-field-name">{f.name}</span>
              <span className="bt-field-type">{isPrimary ? '主列' : fieldTypeLabel(f.type)}</span>
              {!readOnly && (
                <IconButton size="sm" label={`编辑字段 ${f.name}`} onClick={(e) => openFieldEditor(e.currentTarget, model, { field: f })}>
                  <IconEdit width={13} height={13} />
                </IconButton>
              )}
              <Switch
                label={isPrimary ? '主字段固定显示' : `${hidden.has(f.id) ? '显示' : '隐藏'} ${f.name}`}
                disabled={isPrimary}
                checked={isPrimary || !hidden.has(f.id)}
                onChange={(on) => {
                  const h = new Set(hidden)
                  on ? h.delete(f.id) : h.add(f.id)
                  setHidden(h)
                }}
              />
            </div>
          )
        })}
        {!filteredFields.length && <div className="bt-panel-empty">无匹配字段</div>}
      </div>
      {!readOnly && (
        <Button
          size="sm"
          variant="ghost"
          className="bt-panel-add"
          icon={<IconPlus width={13.5} height={13.5} />}
          onClick={(e) => openFieldEditor(e.currentTarget, model, { viewId, after: fields.at(-1)?.id })}
        >
          新建字段
        </Button>
      )}
    </div>
  )
}

// ---------- gallery / calendar / gantt ----------

export function GalleryPanel({ model, viewId }: { model: TableModel; viewId: string }) {
  const [view, fields] = useView(model, viewId)
  if (!view) return null
  const files = fields.filter((f) => f.type === 'attachment')
  const cur = coverField(model.data, view)
  return (
    <div className="bt-panel">
      <div className="bt-panel-title">封面字段</div>
      <Select
        size="sm"
        aria-label="画册封面字段"
        value={cur?.id ?? ''}
        options={[
          { value: '', label: '不显示封面' },
          ...files.map((f) => ({
            value: f.id,
            label: f.name,
            icon: <FieldTypeIcon type={f.type} size={13} />,
          })),
        ]}
        onChange={(v) => model.updateView(viewId, { coverField: v })}
      />
      {!files.length && <div className="bt-panel-empty">无附件字段可用作封面</div>}
      {cur && (
        <div className="bt-check-row">
          <span>完整适应图片（不裁剪）</span>
          <Switch
            label="完整适应图片"
            checked={view.config.coverFit === 'contain'}
            onChange={(on) => model.updateView(viewId, { coverFit: on ? 'contain' : undefined })}
          />
        </div>
      )}
    </div>
  )
}

export function CalendarPanel({ model, viewId, gantt }: { model: TableModel; viewId: string; gantt?: boolean }) {
  const [view, fields] = useView(model, viewId)
  if (!view) return null
  const options = fields.filter(calendarFieldOk)
  const cur = calendarField(model.data, view)
  const end = calendarEndField(model.data, view)
  return (
    <div className="bt-panel">
      <div className="bt-panel-title">开始日期</div>
      <Select
        size="sm"
        aria-label="开始日期字段"
        placeholder="选择日期字段…"
        value={cur?.id ?? ''}
        options={options.map((f) => ({
          value: f.id,
          label: f.name,
          description: fieldTypeLabel(f.type),
          icon: <FieldTypeIcon type={f.type} size={13} />,
        }))}
        onChange={(v) => model.updateView(viewId, { dateField: v })}
      />
      <div className="bt-panel-title">结束日期</div>
      <Select
        size="sm"
        aria-label="结束日期字段"
        value={end?.id ?? ''}
        options={[
          { value: '', label: gantt ? '无（单日节点）' : '无（仅开始日）' },
          ...options
            .filter((f) => f.id !== cur?.id)
            .map((f) => ({
              value: f.id,
              label: f.name,
              icon: <FieldTypeIcon type={f.type} size={13} />,
            })),
        ]}
        onChange={(v) => model.updateView(viewId, { endField: v || undefined })}
      />
      <TitleOptions model={model} view={view} fields={fields} />
      {gantt && <GanttOptions model={model} view={view} fields={fields} />}
    </div>
  )
}

function TitleOptions({ model, view, fields }: { model: TableModel; view: View; fields: Field[] }) {
  const cfg = view.config
  const isExpr = cfg.titleExpr !== undefined
  const byId = new Map(fields.map((f) => [f.id, f]))
  const chosen = (cfg.titleFields ?? []).filter((id) => byId.has(id))
  const shown = chosen.length ? chosen : fields[0] ? [fields[0].id] : []
  const rest = fields.filter((f) => !shown.includes(f.id) && f.type !== 'attachment')
  const setFields = (ids: string[]) => model.updateView(view.id, { titleFields: ids.length ? ids : undefined })
  return (
    <>
      <div className="bt-panel-title">
        <span>标题内容</span>
        <span className="spacer" />
        <Segmented<'fields' | 'expr'>
          size="sm"
          label="标题来源模式"
          value={isExpr ? 'expr' : 'fields'}
          options={[
            { value: 'fields', label: '字段' },
            { value: 'expr', label: '表达式' },
          ]}
          onChange={(mode) => model.updateView(view.id, { titleExpr: mode === 'expr' ? '' : undefined })}
        />
      </div>
      {isExpr ? (
        <ExprInput
          key={view.id}
          model={model}
          value={cfg.titleExpr ?? ''}
          mode="value"
          sample
          placeholder={'例如 {标题} & " · " & {负责人}'}
          onChange={(titleExpr) => model.updateView(view.id, { titleExpr })}
        />
      ) : (
        <div className="bt-title-fields">
          {shown.map((id) => (
            <span key={id} className="bt-title-field">
              <span className="ellipsis">{byId.get(id)!.name}</span>
              {shown.length > 1 && (
                <IconButton size="sm" label="移除标题字段" onClick={() => setFields(shown.filter((x) => x !== id))}>
                  <IconClose width={11.5} height={11.5} />
                </IconButton>
              )}
            </span>
          ))}
          {rest.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              icon={<IconPlus width={13} height={13} />}
              onClick={(e) =>
                openMenu(
                  e.currentTarget,
                  rest.map((f) => ({ label: f.name, icon: <FieldTypeIcon type={f.type} size={14} />, onClick: () => setFields([...shown, f.id]) })),
                  { align: 'left', width: 200 },
                )
              }
            >
              字段
            </Button>
          )}
        </div>
      )}
    </>
  )
}

export const GanttPanel = (p: { model: TableModel; viewId: string }) => <CalendarPanel {...p} gantt />

function GanttOptions({ model, view, fields }: { model: TableModel; view: View; fields: Field[] }) {
  const cfg = view.config
  const colors = fields.filter(ganttColorOk)
  const progress = fields.filter(ganttProgressOk)
  const deps = fields.filter(ganttDepOk(model.data))
  const pick = (list: Field[], id: string | undefined) => list.find((f) => f.id === id)?.id ?? ''
  const addDepField = () => {
    const id = model.addField(uniqueFieldName(fields, '前置任务'), 'link', { table: model.data.id, multiple: true }, { viewId: view.id })
    model.updateView(view.id, { depField: id })
  }
  return (
    <>
      <div className="bt-panel-title">条形配色</div>
      <Select
        size="sm"
        aria-label="条形颜色字段"
        value={pick(colors, cfg.colorField)}
        options={[
          { value: '', label: '默认颜色' },
          ...colors.map((f) => ({
            value: f.id,
            label: `按「${f.name}」着色`,
            icon: <FieldTypeIcon type={f.type} size={13} />,
          })),
        ]}
        onChange={(v) => model.updateView(view.id, { colorField: v || undefined })}
      />
      <div className="bt-panel-title">完成进度</div>
      <Select
        size="sm"
        aria-label="进度字段"
        value={pick(progress, cfg.progressField)}
        options={[
          { value: '', label: '不显示进度' },
          ...progress.map((f) => ({
            value: f.id,
            label: f.name,
            icon: <FieldTypeIcon type={f.type} size={13} />,
          })),
        ]}
        onChange={(v) => model.updateView(view.id, { progressField: v || undefined })}
      />
      <div className="bt-panel-title">前置依赖</div>
      <Select
        size="sm"
        aria-label="前置依赖字段"
        value={pick(deps, cfg.depField)}
        options={[
          { value: '', label: '不显示依赖连线' },
          ...deps.map((f) => ({
            value: f.id,
            label: f.name,
            icon: <FieldTypeIcon type={f.type} size={13} />,
          })),
        ]}
        onChange={(v) => model.updateView(view.id, { depField: v || undefined })}
      />
      {!deps.length && !model.readOnly && (
        <Button size="sm" variant="ghost" className="bt-panel-add" icon={<IconPlus width={13.5} height={13.5} />} onClick={addDepField}>
          新建「前置任务」字段
        </Button>
      )}
    </>
  )
}

function uniqueFieldName(fields: Field[], base: string) {
  const names = new Set(fields.map((f) => f.name))
  if (!names.has(base)) return base
  for (let i = 2; ; i++) if (!names.has(`${base} ${i}`)) return `${base} ${i}`
}
