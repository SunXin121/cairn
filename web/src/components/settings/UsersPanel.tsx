import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { api, formatTime, getConfig, type UserInfo } from '../../api'
import { useStore } from '../../store'
import { confirmDialog, Modal, ModalActions, ModalBody, mount, openMenu, promptForm, toast } from '../dialog'
import {
  IconCheck,
  IconClose,
  IconEdit,
  IconEye,
  IconEyeOff,
  IconKey,
  IconLock,
  IconMore,
  IconPlus,
  IconRefresh,
  IconShield,
  IconTrash,
  IconUser,
  UserAvatar,
} from '../icons'
import { Badge, Field, IconButton, Input, Loading, Select, Spinner, Switch, type SelectOption } from '../ui'

const RE_USERNAME = /^[A-Za-z0-9_.-]{2,32}$/

const ROLE_OPTIONS: SelectOption<'user' | 'admin'>[] = [
  { value: 'user', label: '普通用户', icon: <IconUser width={13.5} height={13.5} /> },
  { value: 'admin', label: '管理员', icon: <IconShield width={13.5} height={13.5} /> },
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

export default function UsersPanel() {
  const { currentUser, setCurrentUser } = useStore()
  const [users, setUsers] = useState<UserInfo[] | null>(null)
  const [allowRegister, setAllowRegister] = useState(false)
  const [regSaving, setRegSaving] = useState(false)

  const load = useCallback(async () => {
    try {
      const [list, cfg, me] = await Promise.all([
        api.adminUsers(),
        getConfig().catch(() => null),
        api.me().catch(() => null),
      ])
      setUsers(list)
      setAllowRegister(Boolean(cfg?.allow_register ?? me?.allow_register))
    } catch (e: any) {
      toast(e?.message || '加载用户列表失败')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const handleToggleRegister = async (next: boolean) => {
    setRegSaving(true)
    try {
      await api.updateSettings({ allow_register: next })
      setAllowRegister(next)
      toast(next ? '已开放新用户注册' : '已关闭新用户注册')
    } catch (e: any) {
      toast(e?.message || '更新注册设置失败')
    } finally {
      setRegSaving(false)
    }
  }

  const openCreateUserModal = () => {
    mount((close) => (
      <CreateUserModal
        onClose={close}
        onCreated={() => {
          close()
          void load()
        }}
      />
    ))
  }

  const openResetPasswordModal = (u: UserInfo) => {
    mount((close) => (
      <ResetPasswordModal
        user={u}
        onClose={close}
        onSaved={() => {
          close()
          toast('已重置密码')
        }}
      />
    ))
  }

  const handleEditDisplayName = async (u: UserInfo) => {
    const res = await promptForm(
      '修改显示名称',
      [{ name: 'display_name', label: '显示名称', value: u.display_name || '', placeholder: u.username }],
      '保存',
    )
    if (!res) return
    try {
      const updated = await api.adminUpdateUser(u.id, { display_name: res.display_name.trim() })
      if (u.id === currentUser?.id && updated) {
        setCurrentUser({ ...currentUser, ...updated })
      }
      toast('已更新显示名称')
      await load()
    } catch (e: any) {
      toast(e?.message || '更新失败')
    }
  }

  const handleChangeRole = async (u: UserInfo, nextRole: 'user' | 'admin') => {
    if (nextRole === u.role) return
    try {
      await api.adminUpdateUser(u.id, { role: nextRole })
      toast(nextRole === 'admin' ? `已将 @${u.username} 设为管理员` : `已将 @${u.username} 设为普通用户`)
      await load()
    } catch (e: any) {
      toast(e?.message || '修改角色失败')
    }
  }

  const handleToggleDisabled = async (u: UserInfo) => {
    const nextDisabled = !u.disabled
    if (
      nextDisabled &&
      !(await confirmDialog(`禁用账号「${u.display_name || u.username} (@${u.username})」？`, {
        danger: true,
        okText: '禁用',
      }))
    ) {
      return
    }
    try {
      await api.adminUpdateUser(u.id, { disabled: nextDisabled })
      toast(nextDisabled ? '已禁用账号' : '已启用账号')
      await load()
    } catch (e: any) {
      toast(e?.message || '操作失败')
    }
  }

  const handleDeleteUser = async (u: UserInfo) => {
    const ok = await confirmDialog(`删除账号「${u.display_name || u.username} (@${u.username})」？不可撤销。`, {
      danger: true,
      okText: '删除',
    })
    if (!ok) return
    try {
      await api.adminDeleteUser(u.id)
      toast('已删除账号')
      await load()
    } catch (e: any) {
      toast(e?.message || '删除失败')
    }
  }

  const openUserActions = (el: HTMLElement, u: UserInfo) => {
    const isSelf = u.id === currentUser?.id
    openMenu(el, [
      {
        label: '修改显示名称…',
        icon: <IconEdit />,
        onClick: () => void handleEditDisplayName(u),
      },
      {
        label: '重置密码…',
        icon: <IconKey />,
        onClick: () => openResetPasswordModal(u),
      },
      {
        label: u.disabled ? '启用账号' : '禁用账号',
        icon: <IconLock />,
        divider: true,
        hidden: isSelf,
        onClick: () => void handleToggleDisabled(u),
      },
      {
        label: '删除账号',
        icon: <IconTrash />,
        danger: true,
        divider: true,
        hidden: isSelf,
        onClick: () => void handleDeleteUser(u),
      },
    ])
  }

  return (
    <div className="flex flex-col gap-7">
      <Panel
        title="注册与账号"
        action={
          <IconButton size="sm" variant="primary" label="新建用户" onClick={openCreateUserModal}>
            <IconPlus width={15} height={15} />
          </IconButton>
        }
      >
        <div className="flex items-center justify-between gap-4 py-3.5">
          <span className="text-[13.5px] font-medium text-ink">开放公开注册</span>
          <Switch
            checked={allowRegister}
            disabled={regSaving}
            label="开放公开注册"
            onChange={(next) => void handleToggleRegister(next)}
          />
        </div>
      </Panel>

      <Panel
        title={users ? `用户列表 (${users.length})` : '用户列表'}
        action={
          <IconButton size="sm" label="刷新用户列表" onClick={() => void load()}>
            <IconRefresh width={14} height={14} />
          </IconButton>
        }
      >
        {!users ? (
          <Loading className="py-10" />
        ) : users.length === 0 ? (
          <div className="py-10 text-center text-[13px] text-ink-4">暂无用户</div>
        ) : (
          users.map((u) => {
            const isSelf = u.id === currentUser?.id
            return (
              <div
                key={u.id}
                className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-3.5 last:border-b-0"
              >
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <UserAvatar user={u} size={36} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13.5px] font-semibold text-ink">
                        {u.display_name || u.username}
                      </span>
                      <span className="font-mono text-[12px] text-ink-3">@{u.username}</span>
                      {u.disabled && <Badge tone="danger">已禁用</Badge>}
                      {isSelf && <Badge tone="neutral">本人</Badge>}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-ink-4">
                      <span className="tabular">{u.repo_count ?? 0} 库</span>
                      <span>· {u.last_login_at ? formatTime(u.last_login_at) : '未登录'}</span>
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <Select<'user' | 'admin'>
                    aria-label={`用户 ${u.username} 角色`}
                    size="sm"
                    align="right"
                    disabled={isSelf}
                    value={u.role}
                    options={ROLE_OPTIONS}
                    onChange={(nextRole) => void handleChangeRole(u, nextRole)}
                  />
                  <IconButton
                    label={`编辑 @${u.username} 名称`}
                    size="sm"
                    className="max-sm:hidden"
                    onClick={() => void handleEditDisplayName(u)}
                  >
                    <IconEdit width={14} height={14} />
                  </IconButton>
                  <IconButton
                    label={`重置 @${u.username} 密码`}
                    size="sm"
                    className="max-sm:hidden"
                    onClick={() => openResetPasswordModal(u)}
                  >
                    <IconKey width={14} height={14} />
                  </IconButton>
                  <IconButton
                    label={`用户 ${u.username} 更多操作`}
                    size="sm"
                    onClick={(e) => openUserActions(e.currentTarget, u)}
                  >
                    <IconMore width={15} height={15} />
                  </IconButton>
                </div>
              </div>
            )
          })
        )}
      </Panel>
    </div>
  )
}

function CreateUserModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [role, setRole] = useState<'user' | 'admin'>('user')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const cleanUser = username.trim()
    setErr('')
    if (!RE_USERNAME.test(cleanUser)) {
      setErr('用户名需为 2~32 位字母、数字或 _.-')
      return
    }
    if (password.length < 8) {
      setErr('初始密码至少 8 位')
      return
    }
    setBusy(true)
    try {
      await api.adminCreateUser({
        username: cleanUser,
        ...(displayName.trim() ? { display_name: displayName.trim() } : {}),
        password,
        role,
      })
      toast(`已创建用户 @${cleanUser}`)
      onCreated()
    } catch (e: any) {
      setErr(e?.message || '创建用户失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="新建用户" onClose={onClose}>
      <form onSubmit={submit}>
        <ModalBody className="flex flex-col gap-3.5">
          <Field label="用户名">
            <Input
              autoFocus
              required
              autoComplete="off"
              value={username}
              placeholder="2~32 位字母、数字或 _.-"
              onChange={(e) => setUsername(e.target.value)}
            />
          </Field>
          <Field label="显示名称">
            <Input
              autoComplete="off"
              value={displayName}
              placeholder="可选"
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </Field>
          <Field label="初始密码">
            <div className="relative">
              <Input
                type={showPw ? 'text' : 'password'}
                required
                autoComplete="new-password"
                value={password}
                placeholder="至少 8 位"
                className="pr-9"
                onChange={(e) => setPassword(e.target.value)}
              />
              <IconButton
                label={showPw ? '隐藏密码' : '显示密码'}
                size="sm"
                tabIndex={-1}
                className="absolute top-1/2 right-1.5 -translate-y-1/2"
                onClick={() => setShowPw((v) => !v)}
              >
                {showPw ? <IconEyeOff width={14} height={14} /> : <IconEye width={14} height={14} />}
              </IconButton>
            </div>
          </Field>
          <div className="flex items-center justify-between gap-3 pt-0.5">
            <span className="text-[12px] font-medium text-ink-2">角色权限</span>
            <Select<'user' | 'admin'>
              aria-label="选择新用户角色"
              size="sm"
              align="right"
              value={role}
              options={ROLE_OPTIONS}
              onChange={setRole}
            />
          </div>
          {err && (
            <div
              role="alert"
              className="rounded-xl bg-[color-mix(in_oklab,var(--danger)_10%,transparent)] px-3 py-1.5 text-[12.5px] text-danger"
            >
              {err}
            </div>
          )}
        </ModalBody>
        <ModalActions>
          <IconButton label="取消" size="md" onClick={onClose}>
            <IconClose width={15} height={15} />
          </IconButton>
          <IconButton
            type="submit"
            variant="primary"
            size="md"
            disabled={!username.trim() || !password || busy}
            label="创建用户"
          >
            {busy ? <Spinner size={14} /> : <IconCheck width={16} height={16} />}
          </IconButton>
        </ModalActions>
      </form>
    </Modal>
  )
}

function ResetPasswordModal({
  user,
  onClose,
  onSaved,
}: {
  user: UserInfo
  onClose: () => void
  onSaved: () => void
}) {
  const [newPassword, setNewPassword] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setErr('')
    if (newPassword.length < 8) {
      setErr('新密码至少 8 位')
      return
    }
    setBusy(true)
    try {
      await api.adminUpdateUser(user.id, { new_password: newPassword })
      onSaved()
    } catch (e: any) {
      setErr(e?.message || '重置密码失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={`重置密码 · @${user.username}`} onClose={onClose}>
      <form onSubmit={submit}>
        <ModalBody className="flex flex-col gap-3">
          <Field label="新密码">
            <div className="relative">
              <Input
                autoFocus
                type={showPw ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="至少 8 位"
                value={newPassword}
                className="pr-9"
                onChange={(e) => setNewPassword(e.target.value)}
              />
              <IconButton
                label={showPw ? '隐藏密码' : '显示密码'}
                size="sm"
                tabIndex={-1}
                className="absolute top-1/2 right-1.5 -translate-y-1/2"
                onClick={() => setShowPw((v) => !v)}
              >
                {showPw ? <IconEyeOff width={14} height={14} /> : <IconEye width={14} height={14} />}
              </IconButton>
            </div>
          </Field>
          {err && (
            <div
              role="alert"
              className="rounded-xl bg-[color-mix(in_oklab,var(--danger)_10%,transparent)] px-3 py-1.5 text-[12.5px] text-danger"
            >
              {err}
            </div>
          )}
        </ModalBody>
        <ModalActions>
          <IconButton label="取消" size="md" onClick={onClose}>
            <IconClose width={15} height={15} />
          </IconButton>
          <IconButton
            type="submit"
            variant="primary"
            size="md"
            disabled={!newPassword || busy}
            label="确认重置密码"
          >
            {busy ? <Spinner size={14} /> : <IconCheck width={16} height={16} />}
          </IconButton>
        </ModalActions>
      </form>
    </Modal>
  )
}
