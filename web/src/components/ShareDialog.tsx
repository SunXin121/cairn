import { QrCode } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { api, formatTime, shareCopyText, shareURL, type Share } from '../api'
import { encodeQrMatrix, encodeQrSvg } from '../auth/qrcode'
import { confirmDialog, copyText, Modal, ModalActions, ModalBody, mount, toast } from './dialog'
import {
  IconCheck,
  IconClock,
  IconClose,
  IconCopy,
  IconDownload,
  IconEdit,
  IconExternal,
  IconEye,
  IconGlobe,
  IconKey,
  IconLink,
  IconLock,
  IconRefresh,
  IconShare,
  IconTrash,
} from './icons'
import { Badge, Button, cn, IconButton, inputClass, Loading, Select, Switch, type SelectOption, type Tone } from './ui'

const SHARE_TONE: Record<string, Tone> = { on: 'accent', off: 'neutral', warn: 'warn' }
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/

export function validateShareSlug(slug: string): string | null {
  const s = slug.trim()
  if (!s) return null
  if (!SLUG_RE.test(s)) {
    return '短链别名需为 3~64 位小写字母、数字或连字符 (-)，且不能以连字符开头或结尾'
  }
  return null
}

function SettingRow({
  icon,
  title,
  children,
}: {
  icon?: ReactNode
  title: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-3 py-2">
      <div className="flex min-w-0 items-center gap-2 text-[13px] font-medium text-ink">
        {icon && <span className="shrink-0 text-ink-3">{icon}</span>}
        <span className="truncate">{title}</span>
      </div>
      {children && <div className="flex shrink-0 items-center gap-1.5">{children}</div>}
    </div>
  )
}

export interface ShareTarget {
  target_type: 'node' | 'repo'
  target_id: string
  title: string
  node_type?: string
  views?: { id: string; name: string }[]
}

type Preset = 'never' | '1' | '7' | '30' | 'custom' | ''

const DAY = 86_400_000

export function randomPassword(n = 6) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'
  const bytes = crypto.getRandomValues(new Uint8Array(n))
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('')
}

function PasswordInput({
  value,
  onChange,
  autoFocus,
  placeholder,
}: {
  value: string
  onChange: (v: string) => void
  autoFocus?: boolean
  placeholder?: string
}) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <input
        className={cn(inputClass, 'h-9 min-w-0 flex-1 font-mono text-[12.5px] tracking-wider md:h-8.5')}
        autoFocus={autoFocus}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value.trim())}
      />
      <IconButton size="sm" label="随机生成密码" onClick={() => onChange(randomPassword())}>
        <IconRefresh width={13.5} height={13.5} />
      </IconButton>
    </span>
  )
}

function SlugFieldInput({
  value,
  onChange,
  autoFocus,
}: {
  value: string
  onChange: (v: string) => void
  autoFocus?: boolean
}) {
  return (
    <div className="flex h-9 items-center overflow-hidden rounded-lg border border-line bg-surface transition-[border-color,box-shadow] focus-within:border-accent focus-within:shadow-[0_0_0_3px_var(--accent-softer)] md:h-8.5">
      <span className="flex h-full items-center border-r border-line-subtle bg-inset px-2.5 font-mono text-[12px] text-ink-3 select-none">
        /s/
      </span>
      <input
        autoFocus={autoFocus}
        value={value}
        placeholder="custom-slug"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
        className="h-full min-w-0 flex-1 border-0 bg-transparent px-2.5 font-mono text-[12.5px] text-ink outline-none placeholder:font-sans placeholder:text-ink-4"
      />
    </div>
  )
}

function presetExpiry(p: Preset, custom: string): number | null {
  if (p === 'never' || p === '') return null
  if (p === 'custom') {
    if (!custom) return null
    const d = new Date(custom + 'T23:59:59')
    return d.getTime()
  }
  return Date.now() + Number(p) * DAY
}

export function formatExpiry(sh: Pick<Share, 'expires_at'>) {
  if (!sh.expires_at) return '永久有效'
  const d = new Date(sh.expires_at)
  const pad = (n: number) => String(n).padStart(2, '0')
  const s = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return sh.expires_at <= Date.now() ? `已于 ${s} 过期` : `有效期至 ${s}`
}

export function shareState(sh: Share): { text: string; cls: string } {
  if (!sh.target_alive) return { text: '内容已删除', cls: 'off' }
  if (!sh.enabled) return { text: '已关闭', cls: 'off' }
  if (sh.expires_at && sh.expires_at <= Date.now()) return { text: '已过期', cls: 'warn' }
  return { text: '公开中', cls: 'on' }
}

function ExpiryPicker({
  value,
  custom,
  current,
  align = 'right',
  onChange,
}: {
  value: Preset
  custom: string
  current?: string
  align?: 'left' | 'right'
  onChange: (p: Preset, custom: string) => void
}) {
  const today = new Date()
  const min = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  const options = useMemo<SelectOption<Preset>[]>(
    () => [
      ...(current ? [{ value: '' as Preset, label: current }] : []),
      { value: 'never', label: '永久有效' },
      { value: '1', label: '1 天' },
      { value: '7', label: '7 天' },
      { value: '30', label: '30 天' },
      { value: 'custom', label: '自定义日期' },
    ],
    [current],
  )
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Select
        size="sm"
        align={align}
        aria-label="有效期"
        value={value}
        options={options}
        onChange={(next: Preset) => onChange(next, custom)}
      />
      {value === 'custom' && (
        <input
          className={cn(inputClass, 'h-8 w-auto px-2 text-[12px] md:h-7.5')}
          type="date"
          min={min}
          value={custom}
          aria-label="自定义到期日期"
          onChange={(e) => onChange('custom', e.target.value)}
        />
      )}
    </div>
  )
}

function ShareQrDrawer({ url, title }: { url: string; title: string }) {
  const qr = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(url)
      const n = matrix.length
      const margin = 2
      const dim = n + margin * 2
      const parts: string[] = []
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          if (matrix[r][c]) parts.push(`M${c + margin} ${r + margin}h1v1h-1z`)
        }
      }
      return { dim, d: parts.join('') }
    } catch {
      return null
    }
  }, [url])

  if (!qr) return null

  const downloadQr = () => {
    try {
      const svg = encodeQrSvg(url, { size: 512, margin: 3 })
      const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
      const blobUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = `${title || 'share'}-qr.svg`
      a.click()
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
      toast('二维码已下载')
    } catch {
      toast('生成二维码失败')
    }
  }

  return (
    <div className="mt-3 flex animate-pop items-center justify-center gap-3 rounded-xl border border-line-subtle bg-surface/90 p-3">
      <div className="rounded-xl border border-black/8 bg-white p-2 shadow-xs">
        <svg
          viewBox={`0 0 ${qr.dim} ${qr.dim}`}
          width={120}
          height={120}
          shapeRendering="crispEdges"
          role="img"
          aria-label="分享链接二维码"
          className="block"
        >
          <rect width={qr.dim} height={qr.dim} fill="#ffffff" />
          <path d={qr.d} fill="#191919" />
        </svg>
      </div>
      <div className="flex flex-col items-start gap-1.5">
        <span className="text-[12.5px] font-semibold text-ink">扫码直接访问</span>
        <span className="max-w-36 truncate font-mono text-[11px] text-ink-3">{url.replace(/^https?:\/\//, '')}</span>
        <IconButton size="sm" variant="secondary" label="下载二维码 SVG" onClick={downloadQr}>
          <IconDownload width={13} height={13} />
        </IconButton>
      </div>
    </div>
  )
}

function ShareDialog({
  target,
  onClose,
  onChanged,
}: {
  target: ShareTarget
  onClose: () => void
  onChanged?: () => void
}) {
  const [share, setShare] = useState<Share | null | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [showQr, setShowQr] = useState(false)
  const [password, setPassword] = useState(() => randomPassword())
  const [usePw, setUsePw] = useState(true)
  const [slugDraft, setSlugDraft] = useState('')
  const [editingSlug, setEditingSlug] = useState(false)
  const [allowIndexing, setAllowIndexing] = useState(false)
  const [preset, setPreset] = useState<Preset>('never')
  const [custom, setCustom] = useState('')
  const [editingPw, setEditingPw] = useState(false)
  const [editPreset, setEditPreset] = useState<Preset>('')
  const [viewId, setViewId] = useState('')

  useEffect(() => {
    api
      .shares({ target_type: target.target_type, target_id: target.target_id })
      .then((l) => {
        const sh = l[0] ?? null
        setShare(sh)
        setSlugDraft(sh?.slug ?? '')
      })
      .catch((e) => {
        toast(e.message)
        onClose()
      })
  }, [target.target_type, target.target_id, onClose])

  const run = async (fn: () => Promise<Share | null | void>) => {
    setBusy(true)
    try {
      const r = await fn()
      if (r !== undefined) {
        setShare(r)
        setSlugDraft(r?.slug ?? '')
      }
      onChanged?.()
    } catch (e: any) {
      toast(e.message)
    } finally {
      setBusy(false)
    }
  }

  const create = () =>
    run(async () => {
      if (preset === 'custom' && !custom) throw new Error('请选择到期日期')
      if (usePw && !password) throw new Error('请输入访问密码，或关闭密码保护')
      const slugErr = validateShareSlug(slugDraft)
      if (slugErr) throw new Error(slugErr)
      const sh = await api.createShare({
        target_type: target.target_type,
        target_id: target.target_id,
        slug: slugDraft.trim() || undefined,
        password: (usePw && password) || undefined,
        allow_indexing: !usePw && allowIndexing,
        expires_at: presetExpiry(preset, custom),
        view_id: viewId || null,
      })
      setPassword('')
      return sh
    })

  const viewOptions = useMemo<SelectOption[]>(
    () =>
      target.views
        ? [
            { value: '', label: '全部视图' },
            ...target.views.map((v) => ({ value: v.id, label: `仅「${v.name}」` })),
          ]
        : [],
    [target.views],
  )

  let body
  if (share === undefined) {
    body = <Loading className="py-12" />
  } else if (share === null) {
    body = (
      <>
        <ModalBody className="flex flex-col gap-3">
          {target.views && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12.5px] font-medium text-ink-2">可见视图</span>
              <Select
                size="sm"
                align="right"
                aria-label="可见视图"
                value={viewId}
                options={viewOptions}
                onChange={setViewId}
              />
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-ink-2">短链别名（可选）</span>
            <SlugFieldInput value={slugDraft} onChange={setSlugDraft} />
          </div>

          <div className="flex flex-col gap-2 rounded-xl border border-line-subtle bg-inset/45 p-3">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                <IconLock width={13.5} height={13.5} className="text-ink-3" />
                <span>密码保护</span>
              </span>
              <Switch
                label={usePw ? '关闭密码保护' : '开启密码保护'}
                checked={usePw}
                onChange={(v) => {
                  setUsePw(v)
                  if (v) setAllowIndexing(false)
                }}
              />
            </div>
            {usePw && <PasswordInput value={password} onChange={setPassword} placeholder="输入访问密码" />}
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-[12.5px] font-medium text-ink-2">有效期</span>
            <ExpiryPicker
              value={preset}
              custom={custom}
              onChange={(p, c) => {
                setPreset(p)
                setCustom(c)
              }}
            />
          </div>

          {!usePw && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12.5px] font-medium text-ink-2">搜索引擎收录 (SEO)</span>
              <Switch label="允许搜索引擎收录" checked={allowIndexing} onChange={setAllowIndexing} />
            </div>
          )}
        </ModalBody>
        <ModalActions>
          <Button
            variant="primary"
            block
            loading={busy}
            icon={<IconShare width={14} height={14} />}
            onClick={create}
          >
            创建公开链接
          </Button>
        </ModalActions>
      </>
    )
  } else {
    const url = shareURL(share.slug || share.token)
    const pw = share.password ?? ''
    const st = shareState(share)

    const handleCopy = () => {
      void copyText(shareCopyText(share), pw ? '已复制链接和密码' : '链接已复制')
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    }

    body = (
      <>
        <ModalBody className="flex flex-col gap-2">
          {/* Prominent Toggle + Link Pill + Icon Cluster + QR Card */}
          <div className="rounded-2xl border border-line-subtle bg-inset/55 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11.5px] text-ink-3">
                <Badge tone={SHARE_TONE[st.cls] ?? 'neutral'}>{st.text}</Badge>
                {share.allow_indexing && <Badge tone="success">SEO</Badge>}
                <span className="tabular">{share.view_count} 次访问</span>
              </div>
              <Switch
                label="允许公开访问"
                checked={share.enabled}
                disabled={busy}
                onChange={(v) => run(() => api.updateShare(share.token, { enabled: v }))}
              />
            </div>

            <div className="mt-2.5 flex items-center gap-1 rounded-xl border border-line bg-surface py-1 pr-1 pl-2.5 shadow-2xs">
              {share.has_password ? (
                <IconLock width={13.5} height={13.5} className="shrink-0 text-accent" />
              ) : (
                <IconGlobe width={13.5} height={13.5} className="shrink-0 text-accent" />
              )}
              <input
                aria-label="分享链接"
                className="h-7 min-w-0 flex-1 border-0 bg-transparent px-1 font-mono text-[12px] text-ink outline-none select-all"
                readOnly
                value={url}
                onFocus={(e) => e.currentTarget.select()}
              />
              <IconButton
                size="sm"
                variant="primary"
                label={pw ? '复制链接与密码' : '复制分享链接'}
                onClick={handleCopy}
              >
                {copied ? <IconCheck width={13.5} height={13.5} /> : <IconCopy width={13.5} height={13.5} />}
              </IconButton>
              <IconButton
                size="sm"
                active={showQr}
                label="二维码分享"
                onClick={() => setShowQr((v) => !v)}
              >
                <QrCode width={14} height={14} />
              </IconButton>
              <IconButton
                size="sm"
                label="新窗口打开"
                onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
              >
                <IconExternal width={13.5} height={13.5} />
              </IconButton>
            </div>

            {showQr && <ShareQrDrawer url={url} title={target.title} />}
          </div>

          {/* Clean Compact Settings Rows */}
          <div className="flex flex-col divide-y divide-line-subtle/80 px-0.5">
            <SettingRow icon={<IconLink width={14} height={14} />} title="短链别名">
              {!editingSlug && (
                <>
                  {share.slug && <Badge tone="accent">/s/{share.slug}</Badge>}
                  <IconButton
                    size="sm"
                    label={share.slug ? '修改短链别名' : '设置短链别名'}
                    onClick={() => {
                      setSlugDraft(share.slug ?? '')
                      setEditingSlug(true)
                    }}
                  >
                    <IconEdit width={13.5} height={13.5} />
                  </IconButton>
                  {share.slug && (
                    <IconButton
                      size="sm"
                      label="清除短链别名"
                      disabled={busy}
                      onClick={() => run(() => api.updateShare(share.token, { slug: '' }))}
                    >
                      <IconClose width={13.5} height={13.5} />
                    </IconButton>
                  )}
                </>
              )}
            </SettingRow>

            {editingSlug && (
              <form
                className="flex items-center gap-1.5 py-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  const err = validateShareSlug(slugDraft)
                  if (err) {
                    toast(err)
                    return
                  }
                  run(async () => {
                    const sh = await api.updateShare(share.token, { slug: slugDraft.trim() })
                    setEditingSlug(false)
                    toast(slugDraft.trim() ? '短链别名已更新' : '已清除短链别名')
                    return sh
                  })
                }}
              >
                <div className="min-w-0 flex-1">
                  <SlugFieldInput autoFocus value={slugDraft} onChange={setSlugDraft} />
                </div>
                <IconButton type="submit" size="sm" variant="primary" label="保存短链" disabled={busy}>
                  <IconCheck width={13.5} height={13.5} />
                </IconButton>
                <IconButton size="sm" label="取消" onClick={() => setEditingSlug(false)}>
                  <IconClose width={13.5} height={13.5} />
                </IconButton>
              </form>
            )}

            {target.views && (
              <SettingRow icon={<IconEye width={14} height={14} />} title="可见视图">
                <Select
                  size="sm"
                  align="right"
                  aria-label="可见视图"
                  value={share.view_id ?? ''}
                  options={viewOptions}
                  onChange={(v: string) => run(() => api.updateShare(share.token, { view_id: v || null }))}
                />
              </SettingRow>
            )}

            <SettingRow icon={<IconKey width={14} height={14} />} title="访问密码">
              {!editingPw && (
                <>
                  {share.has_password && pw ? (
                    <button
                      type="button"
                      aria-label="复制访问密码"
                      onClick={() => void copyText(pw, '密码已复制')}
                      className="inline-flex h-7 max-w-[132px] items-center gap-1.5 rounded-md border border-line-subtle bg-inset px-2 font-mono text-[12px] tracking-wider text-ink transition-colors hover:border-line-strong hover:bg-hover"
                    >
                      <span className="truncate select-all">{pw}</span>
                      <IconCopy width={11.5} height={11.5} className="shrink-0 text-ink-3" />
                    </button>
                  ) : share.has_password ? (
                    <Badge tone="neutral">已加密</Badge>
                  ) : null}
                  <IconButton
                    size="sm"
                    label={share.has_password ? '修改访问密码' : '设置访问密码'}
                    onClick={() => {
                      setPassword(randomPassword())
                      setEditingPw(true)
                    }}
                  >
                    <IconEdit width={13.5} height={13.5} />
                  </IconButton>
                  {share.has_password && (
                    <IconButton
                      size="sm"
                      variant="danger-ghost"
                      label="移除密码保护"
                      disabled={busy}
                      onClick={() => run(() => api.updateShare(share.token, { password: '' }))}
                    >
                      <IconClose width={13.5} height={13.5} />
                    </IconButton>
                  )}
                </>
              )}
            </SettingRow>

            {editingPw && (
              <form
                className="flex items-center gap-1.5 py-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!password) return
                  run(async () => {
                    const sh = await api.updateShare(share.token, { password })
                    setPassword('')
                    setEditingPw(false)
                    toast('密码已更新')
                    return sh
                  })
                }}
              >
                <PasswordInput autoFocus value={password} onChange={setPassword} placeholder="新密码" />
                <IconButton
                  type="submit"
                  size="sm"
                  variant="primary"
                  label="保存密码"
                  disabled={!password || busy}
                >
                  <IconCheck width={13.5} height={13.5} />
                </IconButton>
                <IconButton size="sm" label="取消" onClick={() => setEditingPw(false)}>
                  <IconClose width={13.5} height={13.5} />
                </IconButton>
              </form>
            )}

            <SettingRow icon={<IconClock width={14} height={14} />} title="有效期">
              <ExpiryPicker
                value={editPreset || (share.expires_at ? '' : 'never')}
                custom={custom}
                current={share.expires_at ? formatExpiry(share).replace('有效期至 ', '至 ') : undefined}
                onChange={(p, c) => {
                  setCustom(c)
                  if (p === '') return setEditPreset('')
                  if (p === 'custom' && !c) return setEditPreset('custom')
                  setEditPreset('')
                  if (p === 'never' && !share.expires_at) return
                  run(() => api.updateShare(share.token, { expires_at: presetExpiry(p, c) }))
                }}
              />
            </SettingRow>

            {!share.has_password && (
              <SettingRow icon={<IconGlobe width={14} height={14} />} title="搜索引擎收录">
                <Switch
                  label="搜索引擎收录"
                  checked={share.allow_indexing}
                  disabled={busy}
                  onChange={(v) => run(() => api.updateShare(share.token, { allow_indexing: v }))}
                />
              </SettingRow>
            )}
          </div>
        </ModalBody>

        <ModalActions className="justify-between border-t border-line-subtle/75 pt-3">
          <span className="text-[11.5px] text-ink-4">创建于 {formatTime(share.created_at)}</span>
          <span className="flex items-center gap-1">
            <IconButton
              size="sm"
              label="重置分享链接（旧链接失效）"
              disabled={busy}
              onClick={async () => {
                if (!(await confirmDialog('重新生成后，旧链接将立即失效。继续吗？', { okText: '重新生成' }))) return
                run(() => api.regenerateShare(share.token))
              }}
            >
              <IconRefresh width={14} height={14} />
            </IconButton>
            <IconButton
              size="sm"
              variant="danger-ghost"
              label="撤销并删除分享"
              disabled={busy}
              onClick={async () => {
                if (!(await confirmDialog('删除后链接将永久失效。确定删除吗？', { danger: true, okText: '删除' }))) return
                run(async () => {
                  await api.deleteShare(share.token)
                  return null
                })
              }}
            >
              <IconTrash width={14} height={14} />
            </IconButton>
          </span>
        </ModalActions>
      </>
    )
  }

  return (
    <Modal
      title={
        <span className="inline-flex min-w-0 items-center gap-2">
          <span className="grid size-6 shrink-0 place-items-center rounded-md bg-accent-soft text-accent">
            <IconShare width={13.5} height={13.5} />
          </span>
          <span className="truncate">分享 · {target.title}</span>
        </span>
      }
      onClose={onClose}
      className="sm:max-w-[450px]"
    >
      {body}
    </Modal>
  )
}

export function openShareDialog(target: ShareTarget, onChanged?: () => void) {
  mount((close) => <ShareDialog target={target} onClose={close} onChanged={onChanged} />)
}
