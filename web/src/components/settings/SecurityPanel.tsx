import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  api,
  formatTime,
  getConfig,
  type AuditLogEntry,
  type AuthStatus,
  type PasskeyInfo,
  type SessionInfo,
} from '../../api'
import { encodeQrSvg } from '../../auth/qrcode'
import {
  defaultDeviceName,
  describeUserAgent,
  isPasskeySupported,
  registerPasskey,
} from '../../auth/webauthn'
import { useStore } from '../../store'
import { getThemeMode, onThemeChange, setThemeMode, type ThemeMode } from '../../theme'
import { confirmDialog, copyText, Modal, ModalActions, ModalBody, mount, promptText, toast } from '../dialog'
import {
  IconCheck,
  IconClose,
  IconCopy,
  IconDownload,
  IconFingerprint,
  IconGlobe,
  IconLock,
  IconLogout,
  IconMonitor,
  IconMoon,
  IconPalette,
  IconPlus,
  IconRefresh,
  IconSmartphone,
  IconSun,
  IconTrash,
  UserAvatar,
} from '../icons'
import { Badge, Button, cn, IconButton, Input, inputClass, Loading, Select, Spinner, Switch, type SelectOption } from '../ui'

const AUDIT_LABELS: Record<string, string> = {
  'auth.login': '密码登录',
  'auth.login.fail': '登录失败',
  'auth.register': '注册账号',
  'auth.logout': '退出登录',
  'auth.profile.update': '更新资料',
  'auth.password.change': '修改密码',
  'auth.passkey.register': '注册 Passkey',
  'auth.passkey.login': 'Passkey 登录',
  'auth.passkey.delete': '删除 Passkey',
  'auth.totp.enable': '开启两步验证',
  'auth.totp.disable': '关闭两步验证',
  'auth.session.revoke': '踢出会话',
  'auth.session.revoke_others': '踢出其他设备',
  'admin.user.create': '创建用户',
  'admin.user.update': '更新用户',
  'admin.user.delete': '删除用户',
  'repo.member.add': '添加协作者',
  'repo.member.update': '修改协作权限',
  'repo.member.remove': '移除协作者',
  'mcp.key.create': '创建密钥',
  'mcp.grant.revoke': '撤销密钥',
  'share.create': '创建分享',
  'share.delete': '删除分享',
  'form.submit': '表单提交',
  'backup.run': '云端备份',
  'backup.restore': '快照恢复',
  'settings.update': '更新设置',
}

type AuditCategory = 'all' | 'auth' | 'collab' | 'system'

const THEME_OPTIONS: SelectOption<ThemeMode>[] = [
  { value: 'system', label: '跟随系统', icon: <IconMonitor width={14} height={14} /> },
  { value: 'light', label: '浅色外观', icon: <IconSun width={14} height={14} /> },
  { value: 'dark', label: '深色外观', icon: <IconMoon width={14} height={14} /> },
]

const AUDIT_FILTER_OPTIONS: SelectOption<AuditCategory>[] = [
  { value: 'all', label: '全部事件' },
  { value: 'auth', label: '认证与会话' },
  { value: 'collab', label: '用户与协作' },
  { value: 'system', label: '密钥与系统' },
]

function Panel({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="animate-rise">
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 text-[16px] font-semibold tracking-[-0.015em] text-ink">{title}</h2>
        {action}
      </div>
      <div className="mt-3 rounded-2xl border border-line-subtle bg-surface px-4 shadow-card md:px-5">{children}</div>
    </section>
  )
}

export default function SecurityPanel() {
  const { currentUser, isSysAdmin, setCurrentUser } = useStore()
  const [me, setMe] = useState<AuthStatus | null>(null)
  const [displayName, setDisplayName] = useState(currentUser?.display_name ?? '')
  const [profileSaving, setProfileSaving] = useState(false)
  const [themeMode, setThemeModeState] = useState<ThemeMode>(getThemeMode)
  const [siteIndex, setSiteIndex] = useState<boolean>(false)
  const [siteIndexSaving, setSiteIndexSaving] = useState(false)

  // Password change form
  const [curPw, setCurPw] = useState('')
  const [newPw, setNewPw] = useState('')
  const [confirmPw, setConfirmPw] = useState('')
  const [pwSaving, setPwSaving] = useState(false)

  // Passkeys
  const [passkeys, setPasskeys] = useState<PasskeyInfo[] | null>(null)
  const [pkBusy, setPkBusy] = useState(false)

  // TOTP
  const [totpSetupData, setTotpSetupData] = useState<{ secret: string; otpauth_url: string } | null>(null)
  const [totpCode, setTotpCode] = useState('')
  const [totpBusy, setTotpBusy] = useState(false)

  // Sessions & Audit Logs
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null)
  const [logs, setLogs] = useState<AuditLogEntry[] | null>(null)
  const [logsLoading, setLogsLoading] = useState(false)
  const [auditCategory, setAuditCategory] = useState<AuditCategory>('all')

  useEffect(() => onThemeChange(() => setThemeModeState(getThemeMode())), [])

  const loadAll = useCallback(async () => {
    if (isSysAdmin) setLogsLoading(true)
    try {
      const [meRes, cfgRes, pkRes, sessRes, logRes] = await Promise.all([
        api.me(),
        isSysAdmin ? getConfig().catch(() => null) : Promise.resolve(null),
        api.passkeys().catch(() => []),
        api.sessions().catch(() => []),
        isSysAdmin ? api.auditLogs(100).catch(() => []) : Promise.resolve(null),
      ])
      setMe(meRes)
      if (meRes.user) {
        setDisplayName(meRes.user.display_name ?? '')
        setCurrentUser(meRes.user)
      }
      if (cfgRes) setSiteIndex(Boolean(cfgRes.public_site_index))
      setPasskeys(pkRes)
      setSessions(sessRes)
      if (logRes !== null) setLogs(logRes)
    } catch (e: any) {
      toast(e?.message || '加载安全信息失败')
    } finally {
      setLogsLoading(false)
    }
  }, [isSysAdmin, setCurrentUser])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault()
    setProfileSaving(true)
    try {
      const nextName = displayName.trim()
      const res = await api.updateProfile({ display_name: nextName })
      if (res?.user) {
        setCurrentUser(res.user)
        setDisplayName(res.user.display_name ?? '')
      } else if (currentUser) {
        setCurrentUser({ ...currentUser, display_name: nextName })
      }
      toast('已保存个人资料')
    } catch (e: any) {
      toast(e?.message || '保存失败')
    } finally {
      setProfileSaving(false)
    }
  }

  const handleThemeSelect = (next: ThemeMode) => {
    setThemeMode(next)
    setThemeModeState(next)
  }

  const handleToggleSiteIndex = async (next: boolean) => {
    setSiteIndexSaving(true)
    try {
      await api.updateSettings({ public_site_index: next })
      setSiteIndex(next)
      toast(next ? '已开启公开站点索引' : '已关闭公开站点索引')
    } catch (e: any) {
      toast(e?.message || '更新设置失败')
    } finally {
      setSiteIndexSaving(false)
    }
  }

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (newPw.length < 8) {
      toast('新密码至少 8 位')
      return
    }
    if (newPw !== confirmPw) {
      toast('两次输入的新密码不一致')
      return
    }
    setPwSaving(true)
    try {
      await api.changePassword(curPw, newPw)
      setCurPw('')
      setNewPw('')
      setConfirmPw('')
      toast('密码已更新')
      await loadAll()
    } catch (e: any) {
      toast(e?.message || '修改密码失败')
    } finally {
      setPwSaving(false)
    }
  }

  const handleAddPasskey = async () => {
    const name = await promptText('Passkey 名称', defaultDeviceName(), '例如 MacBook Touch ID / YubiKey')
    if (name === null) return
    setPkBusy(true)
    try {
      await registerPasskey(name.trim() || defaultDeviceName())
      toast('Passkey 已注册')
      await loadAll()
    } catch (e: any) {
      toast(e?.message || '注册 Passkey 失败')
    } finally {
      setPkBusy(false)
    }
  }

  const handleDeletePasskey = async (pk: PasskeyInfo) => {
    const ok = await confirmDialog(`删除 Passkey「${pk.name}」？`, {
      danger: true,
      okText: '删除',
    })
    if (!ok) return
    try {
      await api.deletePasskey(pk.id)
      toast('已删除 Passkey')
      await loadAll()
    } catch (e: any) {
      toast(e?.message || '删除失败')
    }
  }

  const handleStartTotp = async () => {
    setTotpBusy(true)
    try {
      const data = await api.totpSetup()
      setTotpSetupData(data)
      setTotpCode('')
    } catch (e: any) {
      toast(e?.message || '初始化两步验证失败')
    } finally {
      setTotpBusy(false)
    }
  }

  const handleEnableTotp = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!totpSetupData || !totpCode.trim()) return
    setTotpBusy(true)
    try {
      const res = await api.totpEnable(totpSetupData.secret, totpCode.trim())
      setTotpSetupData(null)
      setTotpCode('')
      await loadAll()
      showRecoveryCodesModal(res.recovery_codes ?? [])
    } catch (e: any) {
      toast(e?.message || '验证码无效')
    } finally {
      setTotpBusy(false)
    }
  }

  const handleDisableTotp = () => {
    mount((close) => (
      <DisableTotpModal
        onClose={close}
        onDisabled={() => {
          close()
          void loadAll()
        }}
      />
    ))
  }

  const handleRevokeSession = async (s: SessionInfo) => {
    const ok = await confirmDialog(
      s.current ? '退出当前设备会话？' : `踢出设备「${describeUserAgent(s.user_agent)} (${s.ip})」？`,
      { danger: true, okText: '踢出' },
    )
    if (!ok) return
    try {
      await api.revokeSession(s.id)
      if (s.current) {
        location.href = '/login'
        return
      }
      toast('已踢出设备')
      await loadAll()
    } catch (e: any) {
      toast(e?.message || '操作失败')
    }
  }

  const handleRevokeOthers = async () => {
    const ok = await confirmDialog('退出除当前设备外的所有其他会话？', {
      danger: true,
      okText: '退出',
    })
    if (!ok) return
    try {
      await api.revokeOtherSessions()
      toast('已退出其他设备')
      await loadAll()
    } catch (e: any) {
      toast(e?.message || '操作失败')
    }
  }

  const qrSvg = useMemo(
    () => (totpSetupData?.otpauth_url ? encodeQrSvg(totpSetupData.otpauth_url, { size: 164 }) : ''),
    [totpSetupData?.otpauth_url],
  )

  const filteredLogs = useMemo(() => {
    if (!logs) return null
    if (auditCategory === 'all') return logs
    return logs.filter((log) => {
      if (auditCategory === 'auth') return log.action.startsWith('auth.')
      if (auditCategory === 'collab') return log.action.startsWith('admin.user.') || log.action.startsWith('repo.member.')
      return !log.action.startsWith('auth.') && !log.action.startsWith('admin.user.') && !log.action.startsWith('repo.member.')
    })
  }, [logs, auditCategory])

  const otherSessionCount = (sessions ?? []).filter((s) => !s.current).length
  const profileUser = me?.user ?? currentUser
  const profileDirty = displayName.trim() !== (profileUser?.display_name ?? '').trim()

  return (
    <div className="flex flex-col gap-7">
      {/* 1. Profile, Theme Appearance, Password & Site Index */}
      <Panel title="账号与偏好">
        <form onSubmit={handleSaveProfile} className="flex flex-col gap-3 border-b border-line-subtle py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <UserAvatar user={profileUser} size={38} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-[14px] font-semibold text-ink">
                  {profileUser?.display_name || profileUser?.username || '当前账号'}
                </span>
                {profileUser?.username && (
                  <span className="font-mono text-[12px] text-ink-3">@{profileUser.username}</span>
                )}
                {isSysAdmin && <Badge tone="accent">管理员</Badge>}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <input
              type="text"
              aria-label="显示名称"
              placeholder="显示名称"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className={cn(inputClass, 'h-9 sm:w-48')}
            />
            <IconButton
              type="submit"
              variant="primary"
              size="md"
              disabled={!profileDirty || profileSaving}
              label="保存显示名称"
            >
              {profileSaving ? <Spinner size={14} /> : <IconCheck width={15.5} height={15.5} />}
            </IconButton>
          </div>
        </form>

        <div className="flex items-center justify-between gap-4 border-b border-line-subtle py-3.5">
          <div className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
            <IconPalette width={15} height={15} className="text-ink-3" />
            <span>界面外观</span>
          </div>
          <Select<ThemeMode>
            aria-label="界面外观主题"
            size="sm"
            align="right"
            value={themeMode}
            options={THEME_OPTIONS}
            onChange={handleThemeSelect}
          />
        </div>

        <div className={cn('py-4', isSysAdmin && 'border-b border-line-subtle')}>
          <div className="mb-2.5 flex items-center gap-2 text-[13.5px] font-medium text-ink">
            <IconLock width={15} height={15} className="text-ink-3" />
            <span>登录密码</span>
          </div>
          {me?.password_from_env ? (
            <div className="rounded-xl border border-line-subtle bg-inset px-3.5 py-2.5 text-[12.5px] text-ink-3">
              由环境变量 <code className="font-mono text-ink">QINGJIAN_ADMIN_PASSWORD</code> 托管
            </div>
          ) : (
            <form onSubmit={handleChangePassword} className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
              <input
                type="password"
                autoComplete="current-password"
                aria-label="当前密码"
                placeholder="当前密码"
                value={curPw}
                onChange={(e) => setCurPw(e.target.value)}
                className={cn(inputClass, 'h-9 min-w-0 flex-1')}
              />
              <input
                type="password"
                autoComplete="new-password"
                aria-label="新密码"
                placeholder="新密码（≥ 8 位）"
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                className={cn(inputClass, 'h-9 min-w-0 flex-1')}
              />
              <input
                type="password"
                autoComplete="new-password"
                aria-label="确认新密码"
                placeholder="确认新密码"
                value={confirmPw}
                onChange={(e) => setConfirmPw(e.target.value)}
                className={cn(inputClass, 'h-9 min-w-0 flex-1')}
              />
              <IconButton
                type="submit"
                variant="primary"
                size="md"
                disabled={!curPw || !newPw || !confirmPw || pwSaving}
                label="更新登录密码"
              >
                {pwSaving ? <Spinner size={14} /> : <IconCheck width={15.5} height={15.5} />}
              </IconButton>
            </form>
          )}
        </div>

        {isSysAdmin && (
          <div className="flex items-center justify-between gap-4 py-3.5">
            <div className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
              <IconGlobe width={15} height={15} className="text-ink-3" />
              <span>公开站点索引 (/sitemap.xml & /llms.txt)</span>
            </div>
            <Switch
              checked={siteIndex}
              disabled={siteIndexSaving}
              label="公开站点索引 (/sitemap.xml & /llms.txt)"
              onChange={(next) => void handleToggleSiteIndex(next)}
            />
          </div>
        )}
      </Panel>

      {/* 2. Passkey WebAuthn */}
      <Panel
        title="Passkey"
        action={
          isPasskeySupported() && (
            <IconButton
              size="sm"
              variant="primary"
              disabled={pkBusy}
              label="注册新 Passkey"
              onClick={handleAddPasskey}
            >
              {pkBusy ? <Spinner size={13} /> : <IconPlus width={15} height={15} />}
            </IconButton>
          )
        }
      >
        {!passkeys ? (
          <Loading className="py-8" />
        ) : passkeys.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-ink-4">
            {isPasskeySupported() ? '未注册 Passkey' : '当前环境不支持 WebAuthn'}
          </div>
        ) : (
          passkeys.map((pk) => (
            <div
              key={pk.id}
              className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-3.5 last:border-b-0"
            >
              <div className="flex min-w-0 items-center gap-3">
                <div className="grid size-8.5 shrink-0 place-items-center rounded-xl bg-accent-softer text-accent">
                  <IconFingerprint width={16} height={16} />
                </div>
                <div className="min-w-0">
                  <div className="truncate text-[13.5px] font-semibold text-ink">{pk.name}</div>
                  <div className="mt-0.5 flex flex-wrap gap-x-2.5 text-[11.5px] text-ink-4">
                    <span>{formatTime(pk.created_at)}</span>
                    {pk.last_used_at && <span>· 最近使用 {formatTime(pk.last_used_at)}</span>}
                  </div>
                </div>
              </div>
              <IconButton
                size="sm"
                variant="danger-ghost"
                label={`删除 Passkey「${pk.name}」`}
                onClick={() => void handleDeletePasskey(pk)}
              >
                <IconTrash width={15} height={15} />
              </IconButton>
            </div>
          ))
        )}
      </Panel>

      {/* 3. TOTP 2FA */}
      <Panel title="两步验证 (TOTP)">
        <div className="flex items-center justify-between gap-3 py-3.5">
          <div className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
            <IconSmartphone width={15} height={15} className="text-ink-3" />
            <span>动态口令</span>
            {me?.totp_enabled ? <Badge tone="accent">已启用</Badge> : <Badge tone="neutral">未启用</Badge>}
          </div>
          {me?.totp_enabled ? (
            <IconButton size="sm" variant="danger-ghost" label="关闭两步验证" onClick={handleDisableTotp}>
              <IconTrash width={15} height={15} />
            </IconButton>
          ) : (
            !totpSetupData && (
              <IconButton
                size="sm"
                variant="primary"
                disabled={totpBusy}
                label="开启两步验证"
                onClick={handleStartTotp}
              >
                {totpBusy ? <Spinner size={13} /> : <IconPlus width={15} height={15} />}
              </IconButton>
            )
          )}
        </div>

        {totpSetupData && !me?.totp_enabled && (
          <form onSubmit={handleEnableTotp} className="border-t border-line-subtle py-4">
            <div className="flex flex-col gap-5 md:flex-row md:items-center">
              <div
                className="shrink-0 self-start rounded-2xl border border-line-subtle bg-white p-2.5 shadow-2xs"
                dangerouslySetInnerHTML={{ __html: qrSvg }}
              />
              <div className="flex min-w-0 flex-1 flex-col gap-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <code className="rounded-xl bg-inset px-3 py-1.5 font-mono text-[12.5px] tracking-wider text-ink select-all">
                    {totpSetupData.secret}
                  </code>
                  <IconButton
                    size="sm"
                    variant="secondary"
                    label="复制 TOTP 密钥"
                    onClick={() => void copyText(totpSetupData.secret, '已复制 TOTP 密钥')}
                  >
                    <IconCopy width={13.5} height={13.5} />
                  </IconButton>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Input
                    value={totpCode}
                    aria-label="6 位动态口令"
                    placeholder="6 位动态口令"
                    maxLength={10}
                    className="h-9 w-44 font-mono tracking-widest"
                    onChange={(e) => setTotpCode(e.target.value)}
                  />
                  <IconButton
                    type="submit"
                    variant="primary"
                    size="md"
                    disabled={!totpCode.trim() || totpBusy}
                    label="验证并激活"
                  >
                    {totpBusy ? <Spinner size={14} /> : <IconCheck width={15.5} height={15.5} />}
                  </IconButton>
                  <IconButton size="md" label="取消设置" onClick={() => setTotpSetupData(null)}>
                    <IconClose width={15} height={15} />
                  </IconButton>
                </div>
              </div>
            </div>
          </form>
        )}
      </Panel>

      {/* 4. Active Device Sessions */}
      <Panel
        title="活跃设备"
        action={
          otherSessionCount > 0 && (
            <IconButton
              size="sm"
              variant="danger-ghost"
              label={`退出其他所有设备 (${otherSessionCount})`}
              onClick={handleRevokeOthers}
            >
              <IconLogout width={15} height={15} />
            </IconButton>
          )
        }
      >
        {!sessions ? (
          <Loading className="py-8" />
        ) : sessions.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-ink-4">暂无活跃会话</div>
        ) : (
          sessions.map((s) => (
            <div
              key={s.id}
              className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-3.5 last:border-b-0"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13.5px] font-semibold text-ink">{describeUserAgent(s.user_agent)}</span>
                  {s.current && <Badge tone="accent">当前设备</Badge>}
                </div>
                <div className="mt-1 flex flex-wrap gap-x-2.5 gap-y-0.5 text-[11.5px] text-ink-4">
                  <span className="font-mono">{s.ip || '本地'}</span>
                  <span>· 活跃于 {formatTime(s.last_seen)}</span>
                </div>
              </div>
              {!s.current && (
                <IconButton
                  size="sm"
                  variant="danger-ghost"
                  label="踢出此设备"
                  onClick={() => void handleRevokeSession(s)}
                >
                  <IconLogout width={14.5} height={14.5} />
                </IconButton>
              )}
            </div>
          ))
        )}
      </Panel>

      {/* 5. Security Audit Logs (System Admin Only) */}
      {isSysAdmin && (
        <Panel
          title="审计日志"
          action={
            <div className="flex items-center gap-1.5">
              <Select<AuditCategory>
                aria-label="筛选审计日志类别"
                size="sm"
                align="right"
                value={auditCategory}
                options={AUDIT_FILTER_OPTIONS}
                onChange={setAuditCategory}
              />
              <IconButton
                size="sm"
                disabled={logsLoading}
                label="刷新审计日志"
                onClick={() => void loadAll()}
              >
                <IconRefresh width={14} height={14} className={cn(logsLoading && 'animate-spin')} />
              </IconButton>
            </div>
          }
        >
          {!filteredLogs ? (
            <Loading className="py-8" />
          ) : filteredLogs.length === 0 ? (
            <div className="py-8 text-center text-[13px] text-ink-4">暂无审计记录</div>
          ) : (
            <div className="max-h-[420px] overflow-y-auto">
              {filteredLogs.map((log) => {
                const label = AUDIT_LABELS[log.action] ?? log.action
                const isFail = log.action.includes('fail')
                return (
                  <div
                    key={log.id}
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle py-2.5 text-[12.5px] last:border-b-0"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge tone={isFail ? 'warn' : 'neutral'}>{label}</Badge>
                      {log.actor && (
                        <span className="rounded-md bg-inset px-1.5 py-0.5 font-mono text-[11px] text-ink-3">
                          {log.actor}
                        </span>
                      )}
                      {log.target && <span className="max-w-[200px] truncate font-mono text-[11.5px] text-ink-3">{log.target}</span>}
                    </div>
                    <div className="flex shrink-0 items-center gap-3 text-[11.5px] text-ink-4">
                      {log.ip && <span className="font-mono">{log.ip}</span>}
                      <span className="tabular">{formatTime(log.created_at)}</span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Panel>
      )}
    </div>
  )
}

function showRecoveryCodesModal(codes: string[]) {
  const joined = codes.join('\n')
  const downloadTxt = () => {
    const content = `Cairn 两步验证恢复码\n${new Date().toLocaleString('zh-CN')}\n\n${joined}\n`
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'cairn-recovery-codes.txt'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  mount((close) => (
    <Modal title="保存一次性恢复码" onClose={close}>
      <ModalBody className="flex flex-col gap-3.5">
        <div className="flex items-center gap-2 rounded-xl border border-[color-mix(in_oklab,var(--warning)_40%,transparent)] bg-[color-mix(in_oklab,var(--warning)_10%,transparent)] px-3 py-2.5 text-[12.5px] text-ink">
          <IconCheck width={15} height={15} className="shrink-0 text-(--success)" />
          <span>两步验证已激活。每个恢复码仅限使用一次，请离线妥善保存。</span>
        </div>

        <div className="grid grid-cols-2 gap-2 rounded-2xl border border-line-subtle bg-inset p-3.5 font-mono text-[13.5px] font-semibold tracking-wider text-ink">
          {codes.map((c) => (
            <div key={c} className="rounded-lg bg-surface px-2.5 py-1.5 text-center shadow-2xs select-all">
              {c}
            </div>
          ))}
        </div>
      </ModalBody>
      <ModalActions>
        <IconButton
          variant="secondary"
          size="md"
          label="复制全部恢复码"
          onClick={() => void copyText(joined, '已复制全部恢复码')}
        >
          <IconCopy width={15} height={15} />
        </IconButton>
        <IconButton variant="secondary" size="md" label="下载恢复码 (.txt)" onClick={downloadTxt}>
          <IconDownload width={15} height={15} />
        </IconButton>
        <IconButton variant="primary" size="md" label="我已安全保存" onClick={close}>
          <IconCheck width={16} height={16} />
        </IconButton>
      </ModalActions>
    </Modal>
  ))
}

function DisableTotpModal({ onClose, onDisabled }: { onClose: () => void; onDisabled: () => void }) {
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!password && !code.trim()) return
    setBusy(true)
    try {
      await api.totpDisable({
        ...(password ? { password } : {}),
        ...(code.trim() ? { code: code.trim() } : {}),
      })
      toast('已关闭两步验证')
      onDisabled()
    } catch (err: any) {
      toast(err?.message || '验证未通过')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="关闭两步验证" onClose={onClose}>
      <form onSubmit={submit}>
        <ModalBody className="flex flex-col gap-3">
          <Input
            type="password"
            aria-label="当前登录密码"
            placeholder="当前密码（或下方动态口令）"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Input
            type="text"
            aria-label="动态口令或恢复码"
            placeholder="6 位动态口令 / 恢复码"
            className="font-mono"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </ModalBody>
        <ModalActions>
          <IconButton label="取消" size="md" onClick={onClose}>
            <IconClose width={15} height={15} />
          </IconButton>
          <Button type="submit" variant="danger" loading={busy} disabled={!password && !code.trim()}>
            关闭
          </Button>
        </ModalActions>
      </form>
    </Modal>
  )
}
