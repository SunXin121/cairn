import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, type Repo, type RepoMember, type UserBrief, type UserInfo } from '../api'
import { emitAppEvent } from '../events'
import { getCurrentUserSnapshot } from '../store'
import { confirmDialog, Modal, ModalActions, ModalBody, mount, toast } from './dialog'
import { IconPlus, IconSearch, UserAvatar } from './icons'
import { Badge, Button, cn, inputClass, Loading } from './ui'

export function repoCollabBadge(
  repo?: Pick<Repo, 'role' | 'member_count'> | null,
): { label: '只读' | '协作'; isViewer: boolean } | null {
  if (!repo) return null
  if (repo.role === 'viewer') return { label: '只读', isViewer: true }
  if ((repo.member_count ?? 1) > 1 || (repo.role && repo.role !== 'owner')) {
    return { label: '协作', isViewer: false }
  }
  return null
}

export function openRepoMembersDialog(repo: Repo, onChanged?: () => void) {
  mount((close) => <RepoMembersModal repo={repo} onChanged={onChanged} onClose={close} />)
}

function RepoMembersModal({
  repo,
  onChanged,
  onClose,
}: {
  repo: Repo
  onChanged?: () => void
  onClose: () => void
}) {
  const isOwner = !repo.role || repo.role === 'owner'
  const [me, setMe] = useState<UserInfo | null>(() => getCurrentUserSnapshot())
  const [members, setMembers] = useState<RepoMember[] | null>(null)
  const [q, setQ] = useState('')
  const [newRole, setNewRole] = useState<'editor' | 'viewer'>('editor')
  const [suggestions, setSuggestions] = useState<UserBrief[]>([])
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const [busyUserId, setBusyUserId] = useState<string | null>(null)

  const loadMembers = useCallback(async () => {
    try {
      const list = await api.repoMembers(repo.id)
      setMembers(list)
    } catch (e: any) {
      toast(e?.message || '加载协作成员失败')
    }
  }, [repo.id])

  useEffect(() => {
    void loadMembers()
    if (!me) {
      api
        .me()
        .then((r) => {
          if (r.user) setMe(r.user)
        })
        .catch(() => {})
    }
  }, [loadMembers, me])

  const displayMembers = useMemo<RepoMember[]>(() => {
    if (!members) return []
    const hasOwner = members.some((m) => m.role === 'owner')
    if (hasOwner) {
      return [...members].sort((a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : a.created_at - b.created_at))
    }
    const ownerRow: RepoMember = {
      user_id: repo.owner_id || (isOwner && me ? me.id : 'owner'),
      username: repo.owner_username || (isOwner && me ? me.username : ''),
      display_name:
        repo.owner_name ||
        repo.owner_username ||
        (isOwner && me ? me.display_name || me.username : '所有者'),
      avatar: isOwner && me ? me.avatar : '',
      role: 'owner',
      created_at: repo.created_at,
    }
    return [ownerRow, ...members]
  }, [members, repo.owner_id, repo.owner_username, repo.owner_name, repo.created_at, isOwner, me])

  const existingUsernames = useMemo(
    () => new Set(displayMembers.map((m) => m.username.toLowerCase()).filter(Boolean)),
    [displayMembers],
  )

  const cleanUsername = q.trim().replace(/^@+/, '')

  useEffect(() => {
    if (!isOwner || !cleanUsername) {
      setSuggestions([])
      return
    }
    let stale = false
    const t = window.setTimeout(() => {
      api
        .lookupUsers(cleanUsername)
        .then((res) => {
          if (stale) return
          setSuggestions(res.filter((u) => !existingUsernames.has(u.username.toLowerCase())))
        })
        .catch(() => {
          if (!stale) setSuggestions([])
        })
    }, 150)
    return () => {
      stale = true
      clearTimeout(t)
    }
  }, [isOwner, cleanUsername, existingUsernames])

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!cleanUsername) return
    setAdding(true)
    try {
      const res = await api.addRepoMember(repo.id, { username: cleanUsername, role: newRole })
      setQ('')
      setSuggestions([])
      setDropdownOpen(false)
      if (Array.isArray(res?.members)) setMembers(res.members)
      else await loadMembers()
      onChanged?.()
      toast('已添加协作成员')
    } catch (err: any) {
      toast(err?.message || '添加成员失败')
    } finally {
      setAdding(false)
    }
  }

  const handleRoleChange = async (m: RepoMember, nextRole: 'editor' | 'viewer') => {
    setBusyUserId(m.user_id)
    try {
      await api.updateRepoMember(repo.id, m.user_id, nextRole)
      setMembers((prev) => prev?.map((x) => (x.user_id === m.user_id ? { ...x, role: nextRole } : x)) ?? null)
      onChanged?.()
      toast('已更新成员权限')
    } catch (err: any) {
      toast(err?.message || '修改权限失败')
    } finally {
      setBusyUserId(null)
    }
  }

  const handleRemove = async (m: RepoMember) => {
    const ok = await confirmDialog(`确定移除协作成员「${m.display_name || m.username}」吗？`, {
      danger: true,
      okText: '移除',
    })
    if (!ok) return
    setBusyUserId(m.user_id)
    try {
      await api.removeRepoMember(repo.id, m.user_id)
      await loadMembers()
      onChanged?.()
      toast('已移除协作成员')
    } catch (err: any) {
      toast(err?.message || '移除失败')
    } finally {
      setBusyUserId(null)
    }
  }

  const handleLeave = async (m: RepoMember) => {
    const ok = await confirmDialog(`确定退出知识库「${repo.name}」的协作吗？`, {
      danger: true,
      okText: '退出协作',
    })
    if (!ok) return
    setBusyUserId(m.user_id)
    try {
      await api.removeRepoMember(repo.id, m.user_id)
      onClose()
      onChanged?.()
      toast('已退出协作')
      emitAppEvent('qj-nav', '/')
    } catch (err: any) {
      toast(err?.message || '退出协作失败')
    } finally {
      setBusyUserId(null)
    }
  }

  return (
    <Modal title={`协作成员 · ${repo.name}`} onClose={onClose} className="sm:max-w-[480px]">
      <ModalBody className="flex flex-col gap-3">
        {isOwner && (
          <form onSubmit={handleAdd} className="flex flex-col gap-2 border-b border-line-subtle pb-3.5">
            <div className="flex items-center gap-2">
              <div className="relative flex min-w-0 flex-1 items-center">
                <IconSearch width={14} height={14} className="pointer-events-none absolute left-2.5 text-ink-4" />
                <input
                  type="text"
                  autoComplete="off"
                  value={q}
                  placeholder="搜索用户名或显示名称…"
                  aria-label="搜索用户名"
                  onFocus={() => setDropdownOpen(true)}
                  onChange={(e) => {
                    setQ(e.target.value)
                    setDropdownOpen(true)
                  }}
                  className={cn(inputClass, 'h-9 pl-8')}
                />
              </div>
              <select
                aria-label="协作权限"
                value={newRole}
                onChange={(e) => setNewRole(e.target.value as 'editor' | 'viewer')}
                className={cn(inputClass, 'h-9 w-23 shrink-0 px-2')}
              >
                <option value="editor">可编辑</option>
                <option value="viewer">只读</option>
              </select>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={adding}
                disabled={!cleanUsername}
                icon={<IconPlus width={14} height={14} />}
                className="h-9"
              >
                添加
              </Button>
            </div>

            {dropdownOpen && suggestions.length > 0 && (
              <div
                role="listbox"
                aria-label="用户建议"
                className="flex max-h-44 flex-col gap-0.5 overflow-y-auto rounded-lg border border-line-subtle bg-surface p-1 shadow-2xs"
              >
                {suggestions.map((u) => (
                  <button
                    key={u.id}
                    type="button"
                    role="option"
                    aria-selected={cleanUsername.toLowerCase() === u.username.toLowerCase()}
                    onClick={() => {
                      setQ(u.username)
                      setDropdownOpen(false)
                    }}
                    className="flex h-8.5 items-center gap-2 rounded-md px-2 text-left text-[12.5px] transition-colors hover:bg-hover"
                  >
                    <UserAvatar user={u} size={22} />
                    <span className="truncate font-medium text-ink">{u.display_name || u.username}</span>
                    <span className="font-mono text-[11.5px] text-ink-3">@{u.username}</span>
                  </button>
                ))}
              </div>
            )}
          </form>
        )}

        {!members ? (
          <Loading className="py-8" />
        ) : (
          <div className="flex flex-col">
            {displayMembers.map((m) => {
              const isSelf = Boolean(me && (m.user_id === me.id || (m.username && m.username === me.username)))
              return (
                <div
                  key={m.user_id || m.username}
                  className="flex items-center justify-between gap-3 border-b border-line-subtle py-2.5 last:border-b-0"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <UserAvatar user={m} size={32} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-semibold text-ink">
                          {m.display_name || m.username || '所有者'}
                        </span>
                        {m.username && (
                          <span className="truncate font-mono text-[11.5px] text-ink-3">@{m.username}</span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {m.role === 'owner' ? (
                      <Badge tone="accent">所有者</Badge>
                    ) : isOwner ? (
                      <>
                        <select
                          aria-label={`${m.username} 权限`}
                          value={m.role}
                          disabled={busyUserId === m.user_id}
                          onChange={(e) => void handleRoleChange(m, e.target.value as 'editor' | 'viewer')}
                          className={cn(inputClass, 'h-7.5 w-21 px-2 text-[12px]')}
                        >
                          <option value="editor">可编辑</option>
                          <option value="viewer">只读</option>
                        </select>
                        <Button
                          size="sm"
                          variant="danger-ghost"
                          disabled={busyUserId === m.user_id}
                          onClick={() => void handleRemove(m)}
                        >
                          移除
                        </Button>
                      </>
                    ) : (
                      <>
                        <Badge tone={m.role === 'editor' ? 'accent' : 'neutral'}>
                          {m.role === 'editor' ? '可编辑' : '只读'}
                        </Badge>
                        {isSelf && (
                          <Button
                            size="sm"
                            variant="danger-ghost"
                            disabled={busyUserId === m.user_id}
                            onClick={() => void handleLeave(m)}
                          >
                            退出协作
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </ModalBody>
      <ModalActions>
        <Button onClick={onClose}>关闭</Button>
      </ModalActions>
    </Modal>
  )
}
