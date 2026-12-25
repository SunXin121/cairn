import { useCallback, useEffect, useMemo, useState, type DragEvent, type FormEvent } from 'react'
import { useParams } from 'react-router'
import { ApiError, formApi, formatSize, type PublicFormField, type PublicFormSchema } from '../api'
import { toast } from '../components/dialog'
import {
  IconCheck,
  IconClose,
  IconLock,
  IconMoon,
  IconSun,
  IconUpload,
  Logo,
} from '../components/icons'
import { Button, cn, EmptyState, IconButton, Input, Loading } from '../components/ui'
import { setPageMeta } from '../seo'
import {
  evalFormShowIf,
  FORM_COVER_PRESETS,
  fromHtmlDateInput,
  initialFormAnswers,
  toHtmlDateInput,
  validateFormSubmission,
} from '../table/formEngine'
import { ratingMax, type AttachmentValue, type Field } from '../table/types'
import { isDark, onThemeModeChange, setThemeMode } from '../theme'
import '../table/table.css'

type PageState = 'loading' | 'password' | 'ready' | 'submitted' | 'error'

export default function FormPage() {
  const { token = '' } = useParams() as { token: string }
  const [state, setState] = useState<PageState>('loading')
  const [schema, setSchema] = useState<PublicFormSchema | null>(null)
  const [lockedTitle, setLockedTitle] = useState('受保护的表单')
  const [errorMsg, setErrorMsg] = useState('')
  const [dark, setDark] = useState(isDark)

  // Password gate
  const [pwd, setPwd] = useState('')
  const [authLoading, setAuthLoading] = useState(false)
  const [authErr, setAuthErr] = useState('')

  // Form answers & upload tickets
  const [answers, setAnswers] = useState<Record<string, any>>({})
  const [tickets, setTickets] = useState<Record<string, string>>({})
  const [honeypot, setHoneypot] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => onThemeModeChange(() => setDark(isDark())), [])

  const loadSchema = useCallback(async () => {
    setState('loading')
    setErrorMsg('')
    try {
      const res = await formApi.get(token)
      setSchema(res)
      setAnswers(initialFormAnswers(res.fields ?? []))
      setTickets({})
      setFieldErrors({})
      setPageMeta({
        title: `${res.title?.trim() || '信息收集表单'} - Cairn`,
        description: res.description || '由 Cairn 多维表格驱动的在线信息收集表单',
      })
      setState('ready')
    } catch (e: any) {
      if (e instanceof ApiError && e.status === 401) {
        const t = typeof e.data?.title === 'string' && e.data.title.trim() ? e.data.title.trim() : '受保护的表单'
        setLockedTitle(t)
        setPageMeta({ title: `${t} - Cairn` })
        setState('password')
        return
      }
      setErrorMsg(e instanceof ApiError && e.status === 404 ? '此表单不存在、已关闭或链接已失效' : e.message || '加载表单失败')
      setState('error')
    }
  }, [token])

  useEffect(() => {
    void loadSchema()
  }, [loadSchema])

  const handleAuth = async (e: FormEvent) => {
    e.preventDefault()
    if (!pwd.trim()) return
    setAuthLoading(true)
    setAuthErr('')
    try {
      await formApi.auth(token, pwd.trim())
      await loadSchema()
    } catch (err: any) {
      setAuthErr(err?.message || '密码不正确，请重试')
    } finally {
      setAuthLoading(false)
    }
  }

  const fields = useMemo(() => schema?.fields ?? [], [schema?.fields])
  const visibleFields = useMemo(
    () => fields.filter((f) => evalFormShowIf(f.show_if, fields, answers)),
    [fields, answers],
  )

  const setFieldValue = useCallback((fieldId: string, val: any) => {
    setAnswers((prev) => ({ ...prev, [fieldId]: val }))
    setFieldErrors((prev) => {
      if (!prev[fieldId]) return prev
      const copy = { ...prev }
      delete copy[fieldId]
      return copy
    })
  }, [])

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!schema || !schema.accepting) return
    const check = validateFormSubmission(fields, answers)
    if (!check.ok) {
      setFieldErrors(check.errors)
      toast(check.firstError)
      return
    }
    setSubmitting(true)
    try {
      await formApi.submit(token, {
        data: check.data,
        ...(honeypot ? { _hp: honeypot } : {}),
        ...(Object.keys(tickets).length ? { tickets } : {}),
      })
      setState('submitted')
      window.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (err: any) {
      if (err instanceof ApiError && err.status === 429) {
        toast('提交过于频繁，请稍候一分钟再试')
      } else {
        toast(err?.message || '提交失败，请稍后重试')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleResubmit = () => {
    if (!schema) return
    setAnswers(initialFormAnswers(schema.fields ?? []))
    setTickets({})
    setFieldErrors({})
    setHoneypot('')
    setState('ready')
  }

  const toggleTheme = () => {
    const next = isDark() ? 'light' : 'dark'
    setThemeMode(next)
    setDark(next === 'dark')
  }

  const cover = schema?.cover_color || FORM_COVER_PRESETS[0].value
  const accentBtnBg = cover.startsWith('linear') ? '#2383e2' : cover

  return (
    <div className="flex min-h-dvh flex-col bg-sunken/70 text-ink">
      {/* Minimal Top Bar */}
      <header className="flex h-12 shrink-0 items-center justify-between px-4 md:px-6">
        <div className="flex items-center gap-2 text-[13.5px] font-semibold text-ink-2">
          <Logo size={22} className="rounded-[5px]" />
          <span>Cairn Forms</span>
        </div>
        <IconButton label={dark ? '切换到浅色模式' : '切换到深色模式'} size="sm" onClick={toggleTheme}>
          {dark ? <IconSun width={15} height={15} /> : <IconMoon width={15} height={15} />}
        </IconButton>
      </header>

      <main id="main-content" className="flex flex-1 flex-col items-center px-4 pt-2 pb-16">
        {state === 'loading' && <Loading className="py-24" />}

        {state === 'error' && (
          <div className="mt-12 w-full max-w-[460px] rounded-2xl border border-line-subtle bg-surface p-8 shadow-card">
            <EmptyState title="无法打开此表单">{errorMsg}</EmptyState>
          </div>
        )}

        {state === 'password' && (
          <form
            onSubmit={handleAuth}
            className="mt-12 flex w-full max-w-[400px] flex-col gap-4 rounded-2xl border border-line-subtle bg-surface p-7 shadow-card"
          >
            <div className="flex items-center gap-2.5">
              <div className="grid size-9 place-items-center rounded-xl bg-accent-softer text-accent">
                <IconLock width={18} height={18} />
              </div>
              <div>
                <h1 className="m-0 text-[16px] font-semibold text-ink">{lockedTitle}</h1>
                <div className="text-[12px] text-ink-3">请输入访问密码后填写此表单</div>
              </div>
            </div>
            <Input
              type="password"
              autoFocus
              value={pwd}
              placeholder="输入访问密码…"
              onChange={(e) => setPwd(e.target.value)}
            />
            {authErr && <div className="text-[12.5px] text-danger">{authErr}</div>}
            <Button type="submit" variant="primary" loading={authLoading}>
              验证并打开表单
            </Button>
          </form>
        )}

        {state === 'ready' && schema && !schema.accepting && (
          <div className="mt-12 w-full max-w-[520px] overflow-hidden rounded-2xl border border-line-subtle bg-surface shadow-card">
            <div className="h-20 w-full" style={{ background: cover }} />
            <div className="px-7 py-8 text-center">
              <h1 className="m-0 text-[20px] font-bold text-ink">{schema.title || '表单已结束'}</h1>
              <p className="mt-2.5 mb-0 text-[14px] text-ink-2">
                {schema.closed_reason || '当前表单已停止收集，感谢你的关注。'}
              </p>
            </div>
          </div>
        )}

        {state === 'submitted' && schema && (
          <div className="mt-12 w-full max-w-[520px] animate-modal overflow-hidden rounded-2xl border border-line-subtle bg-surface shadow-card">
            <div className="h-20 w-full" style={{ background: cover }} />
            <div className="flex flex-col items-center px-7 py-10 text-center">
              <div className="mb-4 grid size-13 place-items-center rounded-full bg-[color-mix(in_oklab,var(--success)_14%,transparent)] text-(--success)">
                <IconCheck width={26} height={26} />
              </div>
              <h1 className="m-0 text-[21px] font-bold text-ink">提交成功</h1>
              <p className="mt-2.5 mb-0 max-w-md whitespace-pre-wrap text-[14px] leading-relaxed text-ink-2">
                {schema.thank_you_text?.trim() || '感谢你的填写，数据已安全提交！'}
              </p>
              {schema.allow_resubmit && (
                <Button className="mt-6" variant="primary" onClick={handleResubmit}>
                  再填一份
                </Button>
              )}
            </div>
          </div>
        )}

        {state === 'ready' && schema && schema.accepting && (
          <form
            onSubmit={handleSubmit}
            noValidate
            className="w-full max-w-[640px] overflow-hidden rounded-2xl border border-line-subtle bg-surface shadow-card"
          >
            <div className="h-24 w-full" style={{ background: cover }} />

            <div className="border-b border-line-subtle px-6 pt-6 pb-5 md:px-9">
              <h1 className="m-0 text-[24px] leading-snug font-bold text-ink">
                {schema.title?.trim() || '信息收集表单'}
              </h1>
              {schema.description && (
                <p className="mt-2 mb-0 whitespace-pre-wrap text-[14px] leading-relaxed text-ink-2">
                  {schema.description}
                </p>
              )}
            </div>

            {/* Hidden anti-bot honeypot (`_hp`) */}
            <div aria-hidden="true" style={{ position: 'absolute', left: '-9999px', width: 0, height: 0, overflow: 'hidden' }}>
              <label>
                Leave this field empty
                <input
                  type="text"
                  name="_hp"
                  tabIndex={-1}
                  autoComplete="off"
                  value={honeypot}
                  onChange={(e) => setHoneypot(e.target.value)}
                />
              </label>
            </div>

            <div className="flex flex-col gap-5 px-6 py-6 md:px-9">
              {visibleFields.map((f) => {
                const displayLabel = f.label?.trim() || f.name
                const err = fieldErrors[f.id]
                return (
                  <div key={f.id} className="flex flex-col gap-1.5" data-form-field={f.id}>
                    <label className="flex items-center gap-1 text-[14px] font-semibold text-ink">
                      <span>{displayLabel}</span>
                      {f.required && <span className="text-danger">*</span>}
                    </label>
                    {f.help && <div className="text-[12.5px] leading-relaxed text-ink-3">{f.help}</div>}
                    <PublicFieldInput
                      token={token}
                      field={f}
                      value={answers[f.id]}
                      onChange={(val) => setFieldValue(f.id, val)}
                      onTicket={(attId, ticket) => setTickets((prev) => ({ ...prev, [attId]: ticket }))}
                    />
                    {err && <div className="text-[12px] font-medium text-danger">{err}</div>}
                  </div>
                )
              })}

              <div className="mt-2 border-t border-line-subtle pt-5">
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex h-11 min-w-[140px] cursor-pointer items-center justify-center rounded-xl px-7 text-[14.5px] font-semibold text-white shadow-sm transition-opacity hover:opacity-92 disabled:cursor-not-allowed disabled:opacity-60"
                  style={{ background: accentBtnBg }}
                >
                  {submitting ? '提交中…' : schema.submit_text?.trim() || '提交'}
                </button>
              </div>
            </div>
          </form>
        )}

        <footer className="mt-8 text-[12px] text-ink-4">
          由 Cairn 私有化知识库与多维表格提供加密收集支持
        </footer>
      </main>
    </div>
  )
}

function PublicFieldInput({
  token,
  field,
  value,
  onChange,
  onTicket,
}: {
  token: string
  field: PublicFormField
  value: any
  onChange: (val: any) => void
  onTicket: (attId: string, ticket: string) => void
}) {
  const placeholder = field.placeholder?.trim() || ''

  switch (field.type) {
    case 'longtext':
      return (
        <textarea
          rows={4}
          value={typeof value === 'string' ? value : ''}
          placeholder={placeholder || '请输入详细内容…'}
          onChange={(e) => onChange(e.target.value)}
          className="w-full rounded-xl border border-line bg-surface px-3.5 py-2.5 text-[14px] leading-relaxed text-ink outline-none transition-colors placeholder:text-ink-4 focus:border-accent"
        />
      )

    case 'number':
      return (
        <input
          type="number"
          step="any"
          value={typeof value === 'number' ? String(value) : ''}
          placeholder={placeholder || '请输入数字…'}
          onChange={(e) => {
            const s = e.target.value
            onChange(s === '' ? undefined : Number(s))
          }}
          className="h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-[14px] text-ink outline-none transition-colors placeholder:text-ink-4 focus:border-accent"
        />
      )

    case 'date':
      return (
        <input
          type={field.options?.time ? 'datetime-local' : 'date'}
          value={toHtmlDateInput(value, field.options?.time)}
          onChange={(e) => onChange(fromHtmlDateInput(e.target.value, field.options?.time))}
          className="h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-[14px] text-ink outline-none transition-colors focus:border-accent"
        />
      )

    case 'checkbox':
      return (
        <label className="inline-flex cursor-pointer items-center gap-2.5 rounded-xl border border-line-subtle bg-inset/50 px-3.5 py-2.5 text-[13.5px] text-ink transition-colors hover:border-line">
          <input
            type="checkbox"
            checked={Boolean(value)}
            onChange={(e) => onChange(e.target.checked)}
            className="size-4 accent-accent"
          />
          <span>{placeholder || '是 / 确认勾选'}</span>
        </label>
      )

    case 'select': {
      const choices = field.options?.choices ?? []
      return (
        <div className="flex flex-wrap gap-2">
          {choices.map((c) => {
            const on = value === c.id
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => onChange(on && !field.required ? undefined : c.id)}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1.5 rounded-xl border px-3.5 py-2 text-[13.5px] transition-all',
                  on
                    ? 'border-accent bg-accent-softer font-semibold text-ink ring-2 ring-accent/25'
                    : 'border-line-subtle bg-surface text-ink-2 hover:border-line hover:bg-hover',
                )}
              >
                <span className={`bt-tag c${c.color % 10}`}>
                  <span>{c.name}</span>
                </span>
                {on && <IconCheck width={13} height={13} className="text-accent" />}
              </button>
            )
          })}
        </div>
      )
    }

    case 'multiselect': {
      const choices = field.options?.choices ?? []
      const selected: string[] = Array.isArray(value) ? value : []
      const toggle = (id: string) => {
        onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id])
      }
      return (
        <div className="flex flex-wrap gap-2">
          {choices.map((c) => {
            const on = selected.includes(c.id)
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => toggle(c.id)}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1.5 rounded-xl border px-3.5 py-2 text-[13.5px] transition-all',
                  on
                    ? 'border-accent bg-accent-softer font-semibold text-ink ring-2 ring-accent/25'
                    : 'border-line-subtle bg-surface text-ink-2 hover:border-line hover:bg-hover',
                )}
              >
                <span className={`bt-tag c${c.color % 10}`}>
                  <span>{c.name}</span>
                </span>
                {on && <IconCheck width={13} height={13} className="text-accent" />}
              </button>
            )
          })}
        </div>
      )
    }

    case 'rating': {
      const max = ratingMax(field as unknown as Field)
      const current = typeof value === 'number' ? value : 0
      return (
        <div className="flex items-center gap-1.5">
          {Array.from({ length: max }, (_, idx) => {
            const score = idx + 1
            const active = score <= current
            return (
              <button
                key={score}
                type="button"
                aria-label={`${score} 星`}
                onClick={() => onChange(current === score && !field.required ? undefined : score)}
                className="cursor-pointer border-0 bg-transparent p-0.5 text-[26px] leading-none transition-transform hover:scale-110"
                style={{ color: active ? 'var(--bt-star)' : 'var(--bt-star-off)' }}
              >
                ★
              </button>
            )
          })}
          {current > 0 && <span className="tabular ml-1 text-[13px] font-medium text-ink-2">{current} / {max}</span>}
        </div>
      )
    }

    case 'progress': {
      const pct = typeof value === 'number' ? Math.round(value * 100) : 0
      return (
        <div className="flex items-center gap-3">
          <input
            type="range"
            min={0}
            max={100}
            value={pct}
            onChange={(e) => onChange(Number(e.target.value) / 100)}
            className="h-2 flex-1 cursor-pointer accent-accent"
          />
          <span className="tabular w-12 text-right text-[13.5px] font-semibold text-ink">{pct}%</span>
        </div>
      )
    }

    case 'attachment':
      return (
        <PublicAttachmentInput
          token={token}
          list={Array.isArray(value) ? value : []}
          onChange={onChange}
          onTicket={onTicket}
        />
      )

    default: {
      const inputType =
        field.type === 'email'
          ? 'email'
          : field.type === 'phone'
            ? 'tel'
            : field.type === 'url'
              ? 'url'
              : 'text'
      const defaultPh =
        field.type === 'url'
          ? 'https://...'
          : field.type === 'email'
            ? 'name@example.com'
            : field.type === 'phone'
              ? '请输入联系电话…'
              : '请输入…'
      return (
        <input
          type={inputType}
          value={typeof value === 'string' ? value : ''}
          placeholder={placeholder || defaultPh}
          onChange={(e) => onChange(e.target.value)}
          className="h-10 w-full rounded-xl border border-line bg-surface px-3.5 text-[14px] text-ink outline-none transition-colors placeholder:text-ink-4 focus:border-accent"
        />
      )
    }
  }
}

function PublicAttachmentInput({
  token,
  list,
  onChange,
  onTicket,
}: {
  token: string
  list: AttachmentValue[]
  onChange: (next: AttachmentValue[]) => void
  onTicket: (attId: string, ticket: string) => void
}) {
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState(0)
  const [dragOver, setDragOver] = useState(false)

  const handleFiles = async (files: FileList | null) => {
    if (!files || !files.length) return
    setUploading(true)
    setProgress(0)
    const added: AttachmentValue[] = []
    try {
      for (const file of Array.from(files)) {
        const res = await formApi.upload(token, file, file.name, (r) => setProgress(Math.round(r * 100)))
        if (res.ticket) onTicket(res.id, res.ticket)
        added.push({
          id: res.id,
          name: res.name,
          mime: res.mime,
          size: res.size,
          url: res.url,
        })
      }
      onChange([...list, ...added])
    } catch (e: any) {
      toast(e?.message || '文件上传失败')
    } finally {
      setUploading(false)
      setProgress(0)
    }
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    void handleFiles(e.dataTransfer.files)
  }

  return (
    <div className="flex flex-col gap-2">
      <label
        onDragOver={(e) => {
          e.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        className={cn(
          'flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed px-4 py-5 text-center transition-colors',
          dragOver ? 'border-accent bg-accent-softer' : 'border-line-strong bg-inset/40 hover:border-accent hover:bg-hover',
        )}
      >
        <IconUpload width={18} height={18} className="text-ink-3" />
        <span className="text-[13px] font-medium text-ink-2">
          {uploading ? `正在上传… ${progress}%` : '点击选择或拖拽文件到此处上传'}
        </span>
        <span className="text-[11.5px] text-ink-4">支持图片、文档与压缩包，单个文件不超过 20 MB</span>
        <input
          type="file"
          multiple
          className="hidden"
          disabled={uploading}
          onChange={(e) => {
            void handleFiles(e.target.files)
            e.currentTarget.value = ''
          }}
        />
      </label>

      {list.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {list.map((att) => (
            <div
              key={att.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-line-subtle bg-inset/60 px-3 py-2 text-[12.5px]"
            >
              <span className="min-w-0 flex-1 truncate font-medium text-ink">{att.name}</span>
              <span className="tabular shrink-0 text-[11.5px] text-ink-4">{formatSize(att.size)}</span>
              <button
                type="button"
                aria-label={`移除附件 ${att.name}`}
                onClick={() => onChange(list.filter((x) => x.id !== att.id))}
                className="grid size-6 shrink-0 place-items-center rounded text-ink-3 hover:bg-active hover:text-danger"
              >
                <IconClose width={13} height={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
