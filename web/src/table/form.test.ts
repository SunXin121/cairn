import { describe, expect, it } from 'vitest'
import type { PublicFormField } from '../api'
import {
  epochMsToHtmlDateTimeLocal,
  evalFormShowIf,
  fromHtmlDateInput,
  htmlDateTimeLocalToEpochMs,
  initialFormAnswers,
  isWritableFormFieldType,
  resolveFormFields,
  serializeFormFields,
  toHtmlDateInput,
  validateFormSubmission,
} from './formEngine'
import type { Field } from './types'

const sampleFields: Field[] = [
  { id: 'f_title', name: '姓名', type: 'text', options: {}, sort: 0 },
  {
    id: 'f_role',
    name: '身份',
    type: 'select',
    options: {
      choices: [
        { id: 'c_dev', name: '开发者', color: 0 },
        { id: 'c_pm', name: '产品经理', color: 1 },
      ],
    },
    sort: 1,
  },
  { id: 'f_repo', name: 'GitHub 仓库', type: 'url', options: {}, sort: 2 },
  { id: 'f_exp', name: '年限', type: 'number', options: {}, sort: 3 },
  { id: 'f_formula', name: '计算分', type: 'formula', options: { expr: '{#f_exp} * 10' }, sort: 4 },
  { id: 'f_link', name: '关联部门', type: 'link', options: { table: 'tbl_dept' }, sort: 5 },
  { id: 'f_auto', name: '编号', type: 'autonumber', options: {}, sort: 6 },
]

describe('Public Form Configuration, Conditional Visibility (show_if) & Validation', () => {
  it('filters strictly to the 13 writable field types and excludes computed / link fields', () => {
    expect(isWritableFormFieldType('text')).toBe(true)
    expect(isWritableFormFieldType('attachment')).toBe(true)
    expect(isWritableFormFieldType('rating')).toBe(true)
    expect(isWritableFormFieldType('formula')).toBe(false)
    expect(isWritableFormFieldType('link')).toBe(false)
    expect(isWritableFormFieldType('lookup')).toBe(false)
    expect(isWritableFormFieldType('rollup')).toBe(false)
    expect(isWritableFormFieldType('autonumber')).toBe(false)
    expect(isWritableFormFieldType('created_time')).toBe(false)
    expect(isWritableFormFieldType('modified_time')).toBe(false)

    const resolved = resolveFormFields(sampleFields, {
      fields: [
        { field_id: 'f_role', visible: true, required: true, label: '你的岗位' },
        { field_id: 'f_title', visible: true },
        { field_id: 'f_repo', visible: false },
      ],
    })
    // Preserves configured order [f_role, f_title, f_repo] + appends newly added writable f_exp, omitting f_formula/f_link/f_auto
    expect(resolved.map((x) => x.field.id)).toEqual(['f_role', 'f_title', 'f_repo', 'f_exp'])
    expect(resolved[0].label).toBe('你的岗位')
    expect(resolved[0].required).toBe(true)
    expect(resolved[2].visible).toBe(false)
    expect(resolved[3].visible).toBe(true)

    const serialized = serializeFormFields(resolved)
    expect(serialized).toHaveLength(4)
    expect(serialized[0]).toMatchObject({ field_id: 'f_role', visible: true, required: true, label: '你的岗位' })
  })

  it('evaluates AND / OR / single-cond / formula show_if visibility rules live against answers', () => {
    const showIfDev = {
      conj: 'and' as const,
      conds: [{ id: 'cond_1', field: 'f_role', op: 'is' as const, value: ['c_dev'] }],
    }
    expect(evalFormShowIf(showIfDev, sampleFields, { f_role: 'c_pm' })).toBe(false)
    expect(evalFormShowIf(showIfDev, sampleFields, { f_role: 'c_dev' })).toBe(true)

    // Single FilterCond object compatibility
    const singleCond = { id: 'cond_single', field: 'f_exp', op: 'gte' as const, value: 3 }
    expect(evalFormShowIf(singleCond, sampleFields, { f_exp: 2 })).toBe(false)
    expect(evalFormShowIf(singleCond, sampleFields, { f_exp: 5 })).toBe(true)

    // Formula expression condition inside show_if
    const exprShowIf = {
      conj: 'or' as const,
      conds: [{ id: 'cond_expr', field: '', op: 'expr' as const, value: '{#f_exp} >= 5' }],
    }
    expect(evalFormShowIf(exprShowIf, sampleFields, { f_exp: 3 })).toBe(false)
    expect(evalFormShowIf(exprShowIf, sampleFields, { f_exp: 6 })).toBe(true)
  })

  it('skips required check and drops payload values for fields hidden by show_if === false', () => {
    const publicFields: PublicFormField[] = [
      { id: 'f_title', name: '姓名', type: 'text', options: {}, required: true },
      {
        id: 'f_role',
        name: '身份',
        type: 'select',
        options: {
          choices: [
            { id: 'c_dev', name: '开发者', color: 0 },
            { id: 'c_pm', name: '产品经理', color: 1 },
          ],
        },
        required: true,
      },
      {
        id: 'f_repo',
        name: 'GitHub 仓库',
        label: '开源主页',
        type: 'url',
        options: {},
        required: true,
        show_if: {
          conj: 'and',
          conds: [{ id: 'c1', field: 'f_role', op: 'is', value: ['c_dev'] }],
        },
      },
      { id: 'f_email', name: '邮箱', type: 'email', options: {}, required: false },
      { id: 'f_num', name: '预算', type: 'number', options: {}, required: true, default_value: 0 },
    ]

    const defaults = initialFormAnswers(publicFields)
    expect(defaults.f_num).toBe(0)

    // When role = 'c_pm', `f_repo` is hidden -> even though `f_repo` is `required: true` and has a stale draft value,
    // submission succeeds AND omits `f_repo` from `data`! Also `0` is accepted for required number field `f_num`!
    const pmRes = validateFormSubmission(publicFields, {
      ...defaults,
      f_title: '  张三  ',
      f_role: 'c_pm',
      f_repo: 'https://github.com/should-be-dropped',
    })
    expect(pmRes.ok).toBe(true)
    if (pmRes.ok) {
      expect(pmRes.data).toEqual({
        f_title: '张三',
        f_role: 'c_pm',
        f_num: 0,
      })
      expect('f_repo' in pmRes.data).toBe(false)
    }

    // When role = 'c_dev', `f_repo` becomes visible -> missing `f_repo` fails validation with custom label
    const devMissing = validateFormSubmission(publicFields, {
      ...defaults,
      f_title: '李四',
      f_role: 'c_dev',
      f_repo: '',
    })
    expect(devMissing.ok).toBe(false)
    if (!devMissing.ok) {
      expect(devMissing.firstError).toBe('请填写必填项：开源主页')
    }

    // Invalid email check
    const badEmail = validateFormSubmission(publicFields, {
      ...defaults,
      f_title: '李四',
      f_role: 'c_pm',
      f_email: 'not-an-email',
    })
    expect(badEmail.ok).toBe(false)
  })

  it('converts HTML date / datetime-local values and expires_at epoch timestamps cleanly in local time without UTC drift', () => {
    expect(fromHtmlDateInput('2026-05-01', false)).toBe('2026-05-01')
    expect(fromHtmlDateInput('2026-05-01T14:30', true)).toBe('2026-05-01 14:30')
    expect(toHtmlDateInput('2026-05-01 14:30', true)).toBe('2026-05-01T14:30')
    expect(toHtmlDateInput('2026-05-01', false)).toBe('2026-05-01')

    // Local wall-clock deadline 2026-08-15 19:45:00.000 must round-trip identically without UTC offset shift
    const localDeadline = new Date(2026, 7, 15, 19, 45, 0, 0).getTime()
    const htmlStr = epochMsToHtmlDateTimeLocal(localDeadline)
    expect(htmlStr).toBe('2026-08-15T19:45')
    expect(htmlDateTimeLocalToEpochMs(htmlStr)).toBe(localDeadline)
    expect(epochMsToHtmlDateTimeLocal(null)).toBe('')
    expect(htmlDateTimeLocalToEpochMs('')).toBeNull()
  })
})
