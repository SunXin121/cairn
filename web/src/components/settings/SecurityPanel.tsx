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
import { confirmDialog, copyText, Modal, ModalActions, ModalBody, mount, promptText, toast } from '../dialog'
import {
  IconCheck,
  IconCopy,
  IconDownload,
  IconFingerprint,
  IconGlobe,
  IconLock,
  IconPlus,
  IconRefresh,
  IconShield,
  IconSmartphone,
  IconTrash,
  UserAvatar,
} from '../icons'
import { Badge, Button, cn, Input, inputClass, Loading, Switch } from '../ui'

const AUDIT_LABELS: Record<string, string> = {
  'auth.login': '密码登录成功',
  'auth.login.fail': '登录失败',
  'auth.register': '注册新账号',
  'auth.logout': '退出登录',
  'auth.profile.update': '更新个人资料',
  'auth.password.change': '修改登录密码',
  'auth.passkey.register': '注册 Passkey',
  'auth.passkey.login': 'Passkey 免密登录',
  'auth.passkey.delete': '删除 Passkey',
  'auth.totp.enable': '开启两步验证',
  'auth.totp.disable': '关闭两步验证',
  'auth.session.revoke': '踢出设备会话',
  'auth.session.revoke_others': '踢出其他全部设备',
  'admin.user.create': '创建用户',
  'admin.user.update': '更新用户',
  'admin.user.delete': '删除用户',
  'repo.member.add': '添加协作成员',
  'repo.member.update': '修改协作权限',
  'repo.member.remove': '移除协作成员',
  'mcp.key.create': '创建 MCP / 剪藏密钥',
  'mcp.grant.revoke': '撤销授权密钥',
  'share.create': '创建公开分享',
  'share.delete': '删除公开分享',
  'form.submit': '收到公开表单提交',
  'backup.run': '执行云端热备份',
  'backup.restore': '执行快照恢复',
  'settings.update': '更新站点设置',
}

function Panel({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="animate-rise">
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 text-[18px] font-semibold tracking-[-0.01em] text-ink">{title}</h2>
        {action}
      </div>
      <div className="mt-4 rounded-xl border border-line-subtle bg-surface px-4 shadow-card md:px-5">{children}</div>
    </section>
  )
}

export default function SecurityPanel() {
  const { currentUser, isSysAdmin, setCurrentUser } = useStore()
  const [me, setMe] = useState<AuthStatus | null>(null)
  const [displayName, setDisplayName] = useState(currentUser?.display_name ?? '')
  const [profileSaving, setProfileSaving] = useState(false)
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
      toast(e?.message || '保存个人资料失败')
    } finally {
      setProfileSaving(false)
    }
  }

  const handleToggleSiteIndex = async (next: boolean) => {
    setSiteIndexSaving(true)
    try {
      await api.updateSettings({ public_site_index: next })
      setSiteIndex(next)
      toast(next ? '已开启公开站点索引 (/sitemap.xml & /llms.txt)' : '已关闭公开站点索引')
    } catch (e: any) {
      toast(e?.message || '更新设置失败')
    } finally {
      setSiteIndexSaving(false)
    }
  }

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (newPw.length < 8) {
      toast('新密码长度至少需要 8 位')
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
      toast('密码已更新，其他登录设备已被自动登出')
      await loadAll()
    } catch (e: any) {
      toast(e?.message || '修改密码失败')
    } finally {
      setPwSaving(false)
    }
  }

  const handleAddPasskey = async () => {
    const name = await promptText(
      '为这台设备或硬件密钥命名',
      defaultDeviceName(),
      '例如 MacBook Touch ID / YubiKey',
    )
    if (name === null) return
    setPkBusy(true)
    try {
      await registerPasskey(name.trim() || defaultDeviceName())
      toast('Passkey 注册成功！下次可直接免密登录')
      await loadAll()
    } catch (e: any) {
      toast(e?.message || '注册 Passkey 失败')
    } finally {
      setPkBusy(false)
    }
  }

  const handleDeletePasskey = async (pk: PasskeyInfo) => {
    const ok = await confirmDialog(`确定删除 Passkey「${pk.name}」吗？删除后该设备无法再免密登录。`, {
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
      toast(e?.message || '验证码无效，请核对手机时间后重试')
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
      s.current ? '确定退出当前设备的登录会话吗？' : `确定将设备「${describeUserAgent(s.user_agent)} (${s.ip})」踢出下线吗？`,
      { danger: true, okText: '踢出下线' },
    )
    if (!ok) return
    try {
      await api.revokeSession(s.id)
      if (s.current) {
        location.href = '/login'
        return
      }
      toast('已踢出该设备会话')
      await loadAll()
    } catch (e: any) {
      toast(e?.message || '操作失败')
    }
  }

  const handleRevokeOthers = async () => {
    const ok = await confirmDialog('确定退出除当前浏览器以外的所有其他登录设备吗？', {
      danger: true,
      okText: '退出其他设备',
    })
    if (!ok) return
    try {
      await api.revokeOtherSessions()
      toast('已退出所有其他设备会话')
      await loadAll()
    } catch (e: any) {
      toast(e?.message || '操作失败')
    }
  }

  const qrSvg = useMemo(
    () => (totpSetupData?.otpauth_url ? encodeQrSvg(totpSetupData.otpauth_url, { size: 176 }) : ''),
    [totpSetupData?.otpauth_url],
  )

  const otherSessionCount = (sessions ?? []).filter((s) => !s.current).length

  const profileUser = me?.user ?? currentUser
  const profileDirty = displayName.trim() !== (profileUser?.display_name ?? '').trim()

  return (
    <div className="flex flex-col gap-7">
      {/* 1. Profile, Password & (Admin-only) Public Site Index */}
      <Panel title="账号与安全">
        <form onSubmit={handleSaveProfile} className="flex flex-col gap-3 border-b border-line-subtle py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <UserAvatar user={profileUser} size={36} />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-[13.5px] font-semibold text-ink">
                  {profileUser?.display_name || profileUser?.username || '当前账号'}
                </span>
                {profileUser?.username && (
                  <span className="font-mono text-[12px] text-ink-3">@{profileUser.username}</span>
                )}
                {isSysAdmin && <Badge tone="accent">管理员</Badge>}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <input
              type="text"
              aria-label="显示名称"
              placeholder="显示名称"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className={cn(inputClass, 'h-9 sm:w-48')}
            />
            <Button type="submit" variant="primary" size="sm" loading={profileSaving} disabled={!profileDirty}>
              保存
            </Button>
          </div>
        </form>

        <div className={cn('py-4', isSysAdmin && 'border-b border-line-subtle')}>
          <div className="mb-2.5 flex items-center gap-2 text-[13.5px] font-semibold text-ink">
            <IconLock width={15} height={15} className="text-ink-3" />
            <span>修改登录密码</span>
          </div>
          {me?.password_from_env ? (
            <div className="rounded-lg border border-line-subtle bg-inset px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-3">
              当前密码由环境变量 <code className="font-mono text-ink">QINGJIAN_ADMIN_PASSWORD</code> 锁定保护。
            </div>
          ) : (
            <form onSubmit={handleChangePassword} className="grid gap-2.5 sm:grid-cols-4">
              <input
                type="password"
                autoComplete="current-password"
                placeholder="当前密码"
                value={curPw}
                onChange={(e) => setCurPw(e.target.value)}
                className={cn(inputClass, 'h-9')}
              />
              <input
                type="password"
                autoComplete="new-password"
                placeholder="新密码（至少 8 位）"
                value={newPw}
                onChange={(e) => setNewPw(e.target.value)}
                className={cn(inputClass, 'h-9')}
              />
              <input
                type="password"
                autoComplete="new-password"
                placeholder="确认新密码"
                value={confirmPw}
                onChange={(e) => setConfirmPw(e.target.value)}
                className={cn(inputClass, 'h-9')}
              />
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={pwSaving}
                disabled={!curPw || !newPw || !confirmPw}
              >
                更新密码
              </Button>
            </form>
          )}
        </div>

        {isSysAdmin && (
          <div className="flex items-center justify-between gap-4 py-3.5">
            <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
              <IconGlobe width={14} height={14} className="text-ink-3" />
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
        title="Passkey 免密登录"
        action={
          isPasskeySupported() && (
            <Button
              size="sm"
              variant="primary"
              loading={pkBusy}
              icon={<IconPlus width={14} height={14} />}
              onClick={handleAddPasskey}
            >
              注册 Passkey
            </Button>
          )
        }
      >
        {!passkeys ? (
          <Loading className="py-8" />
        ) : passkeys.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-ink-4">
            {isPasskeySupported() ? '暂未注册 Passkey' : '当前环境不支持 WebAuthn'}
          </div>
        ) : (
          passkeys.map((pk) => (
            <div
              key={pk.id}
              className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-3.5 last:border-b-0"
            >
              <div className="flex min-w-0 items-center gap-3">
                <div className="grid size-8 shrink-0 place-items-center rounded-lg bg-accent-softer text-accent">
                  <IconFingerprint width={16} height={16} />
                </div>
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-semibold text-ink">{pk.name}</div>
                  <div className="mt-0.5 flex flex-wrap gap-x-3 text-[11.5px] text-ink-4">
                    <span>注册于 {formatTime(pk.created_at)}</span>
                    {pk.last_used_at ? <span>最近登录 {formatTime(pk.last_used_at)}</span> : <span>尚未使用</span>}
                  </div>
                </div>
              </div>
              <Button size="sm" variant="danger-ghost" onClick={() => void handleDeletePasskey(pk)}>
                删除
              </Button>
            </div>
          ))
        )}
      </Panel>

      {/* 3. TOTP 2FA */}
      <Panel title="两步验证 (TOTP)">
        <div className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
            <IconSmartphone width={15} height={15} className="text-ink-3" />
            <span>动态口令保护</span>
            {me?.totp_enabled ? <Badge tone="accent">已启用</Badge> : <Badge tone="neutral">未启用</Badge>}
          </div>
          {me?.totp_enabled ? (
            <Button size="sm" variant="danger-ghost" onClick={handleDisableTotp}>
              关闭两步验证
            </Button>
          ) : (
            !totpSetupData && (
              <Button
                size="sm"
                variant="primary"
                loading={totpBusy}
                icon={<IconShield width={14} height={14} />}
                onClick={handleStartTotp}
              >
                开启两步验证
              </Button>
            )
          )}
        </div>

        {totpSetupData && !me?.totp_enabled && (
          <form onSubmit={handleEnableTotp} className="border-t border-line-subtle py-4">
            <div className="flex flex-col gap-5 md:flex-row md:items-center">
              <div
                className="shrink-0 self-start rounded-xl border border-line-subtle bg-white p-2.5 shadow-2xs"
                dangerouslySetInnerHTML={{ __html: qrSvg }}
              />
              <div className="flex min-w-0 flex-1 flex-col gap-3">
                <div className="text-[13px] font-medium text-ink">
                  1. 使用身份验证器 App 扫描左侧二维码，或手动输入密钥：
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="rounded-lg bg-inset px-3 py-1.5 font-mono text-[12.5px] tracking-wider text-ink select-all">
                    {totpSetupData.secret}
                  </code>
                  <Button
                    size="sm"
                    icon={<IconCopy width={12} height={12} />}
                    onClick={() => void copyText(totpSetupData.secret, '已复制 TOTP 密钥')}
                  >
                    复制密钥
                  </Button>
                </div>

                <div className="text-[13px] font-medium text-ink">2. 输入 App 显示的 6 位动态口令完成激活：</div>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    value={totpCode}
                    placeholder="输入 6 位数字验证码"
                    maxLength={10}
                    className="h-9 w-48 font-mono tracking-widest"
                    onChange={(e) => setTotpCode(e.target.value)}
                  />
                  <Button type="submit" variant="primary" size="sm" loading={totpBusy} disabled={!totpCode.trim()}>
                    验证并激活
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setTotpSetupData(null)}>
                    取消
                  </Button>
                </div>
              </div>
            </div>
          </form>
        )}
      </Panel>

      {/* 4. Active Device Sessions */}
      <Panel
        title="登录设备会话管理"
        action={
          otherSessionCount > 0 && (
            <Button size="sm" variant="danger-ghost" onClick={handleRevokeOthers}>
              退出其他所有设备 ({otherSessionCount})
            </Button>
          )
        }
      >
        {!sessions ? (
          <Loading className="py-8" />
        ) : sessions.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-ink-4">暂无活跃会话记录</div>
        ) : (
          sessions.map((s) => (
            <div
              key={s.id}
              className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-3.5 last:border-b-0"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-semibold text-ink">{describeUserAgent(s.user_agent)}</span>
                  {s.current && <Badge tone="accent">当前设备</Badge>}
                </div>
                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-ink-4">
                  <span className="font-mono">IP: {s.ip || '本地'}</span>
                  <span>最近活跃 {formatTime(s.last_seen)}</span>
                  <span>登录于 {formatTime(s.created_at)}</span>
                </div>
              </div>
              {!s.current && (
                <Button
                  size="sm"
                  variant="danger-ghost"
                  icon={<IconTrash width={13} height={13} />}
                  onClick={() => void handleRevokeSession(s)}
                >
                  踢出
                </Button>
              )}
            </div>
          ))
        )}
      </Panel>

      {/* 5. Security Audit Logs (System Admin Only) */}
      {isSysAdmin && (
        <Panel
          title="安全审计日志"
          action={
            <Button
              size="sm"
              variant="ghost"
              loading={logsLoading}
              icon={<IconRefresh width={13} height={13} />}
              onClick={() => void loadAll()}
            >
              刷新
            </Button>
          }
        >
          {!logs ? (
            <Loading className="py-8" />
          ) : logs.length === 0 ? (
            <div className="py-8 text-center text-[13px] text-ink-4">暂无安全审计事件</div>
          ) : (
            <div className="max-h-[420px] overflow-y-auto">
              {logs.map((log) => {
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
                        <span className="rounded bg-inset px-1.5 py-0.5 font-mono text-[11px] text-ink-3">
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
    const content = `Cairn 两步验证一次性恢复码\n生成时间：${new Date().toLocaleString('zh-CN')}\n每个恢复码仅可使用一次，请妥善离线保存：\n\n${joined}\n`
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'cairn-recovery-codes.txt'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  mount((close) => (
    <Modal title="请妥善保存 8 个一次性恢复码" onClose={close}>
      <ModalBody className="flex flex-col gap-3.5">
        <div className="flex items-start gap-2 rounded-xl border border-[color-mix(in_oklab,var(--warning)_40%,transparent)] bg-[color-mix(in_oklab,var(--warning)_10%,transparent)] p-3 text-[12.5px] leading-relaxed text-ink">
          <IconCheck width={16} height={16} className="mt-0.5 shrink-0 text-(--success)" />
          <span>
            两步验证已成功激活！当手机丢失或无法打开验证器 App 时，可使用以下<strong>一次性恢复码</strong>登录（每个恢复码使用后自动失效，关闭此窗口后将不再明文展示）：
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 rounded-xl border border-line-subtle bg-inset p-3.5 font-mono text-[13.5px] font-semibold tracking-wider text-ink">
          {codes.map((c) => (
            <div key={c} className="rounded bg-surface px-2.5 py-1.5 text-center shadow-2xs select-all">
              {c}
            </div>
          ))}
        </div>
      </ModalBody>
      <ModalActions>
        <Button icon={<IconCopy width={13} height={13} />} onClick={() => void copyText(joined, '已复制全部恢复码')}>
          复制全部
        </Button>
        <Button icon={<IconDownload width={13} height={13} />} onClick={downloadTxt}>
          下载 .txt
        </Button>
        <Button variant="primary" onClick={close}>
          我已安全保存
        </Button>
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
      toast(err?.message || '验证未通过，无法关闭')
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
            placeholder="当前登录密码（或填写下方动态口令）"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Input
            type="text"
            placeholder="6 位动态口令 / 恢复码"
            className="font-mono"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </ModalBody>
        <ModalActions>
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" variant="danger" loading={busy} disabled={!password && !code.trim()}>
            确认关闭
          </Button>
        </ModalActions>
      </form>
    </Modal>
  )
}
