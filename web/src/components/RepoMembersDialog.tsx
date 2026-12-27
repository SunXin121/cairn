import { UserMinus, UserPlus } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, type Repo, type RepoMember, type UserBrief, type UserInfo } from '../api'
import { emitAppEvent } from '../events'
import { getCurrentUserSnapshot } from '../store'
import { confirmDialog, Modal, ModalBody, mount, toast } from './dialog'
import { IconClose, IconEdit, IconEye, IconLogout, IconSearch, RepoMark, UserAvatar } from './icons'
import { Badge, cn, IconButton, Loading, Select, Spinner, type SelectOption } from './ui'

const ROLE_OPTIONS: SelectOption<'editor' | 'viewer'>[] = [
  { value: 'editor', label: '可编辑', icon: <IconEdit width={13} height={13} /> },
  { value: 'viewer', label: '只读', icon: <IconEye width={13} height={13} /> },
]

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
  const [sugIndex, setSugIndex] = useState(0)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [menuRect, setMenuRect] = useState<{ left: number; top: number; width: number } | null>(null)
  const [adding, setAdding] = useState(false)
  const [busyUserId, setBusyUserId] = useState<string | null>(null)
  const inviteBarRef = useRef<HTMLDivElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)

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
      setSugIndex(0)
      return
    }
    let stale = false
    const t = window.setTimeout(() => {
      api
        .lookupUsers(cleanUsername)
        .then((res) => {
          if (stale) return
          const next = res.filter((u) => !existingUsernames.has(u.username.toLowerCase()))
          setSuggestions(next)
          setSugIndex(0)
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

  const showSuggestions = dropdownOpen && suggestions.length > 0

  useLayoutEffect(() => {
    if (!showSuggestions) return
    const update = () => {
      const el = inviteBarRef.current
      if (!el) return
      const r = el.getBoundingClientRect()
      setMenuRect({
        left: Math.max(8, Math.min(r.left, window.innerWidth - r.width - 8)),
        top: r.bottom + 6,
        width: Math.min(r.width, window.innerWidth - 16),
      })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [showSuggestions, suggestions.length])

  useEffect(() => {
    if (!showSuggestions) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null
      if (t && (inviteBarRef.current?.contains(t) || listboxRef.current?.contains(t))) return
      setDropdownOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [showSuggestions])

  const inviteUsername = async (username: string) => {
    const target = username.trim().replace(/^@+/, '')
    if (!target) return
    setAdding(true)
    try {
      const res = await api.addRepoMember(repo.id, { username: target, role: newRole })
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

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault()
    await inviteUsername(cleanUsername)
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
    <Modal
      title={
        <span className="inline-flex min-w-0 items-center gap-2">
          <RepoMark repo={repo} size={20} />
          <span className="truncate">{repo.name}</span>
        </span>
      }
      onClose={onClose}
      className="sm:max-w-[470px]"
    >
      <ModalBody className="flex flex-col gap-3.5 pb-5">
        {isOwner && (
          <form onSubmit={handleAdd}>
            <div
              ref={inviteBarRef}
              className="flex items-center gap-1.5 rounded-xl border border-line bg-inset/55 p-1.5 transition-[border-color,background-color,box-shadow] duration-(--dur-fast) focus-within:border-accent focus-within:bg-surface focus-within:shadow-[0_0_0_3px_var(--accent-softer)]"
            >
              <IconSearch width={14} height={14} className="ml-1.5 shrink-0 text-ink-4" />
              <input
                type="text"
                autoComplete="off"
                value={q}
                placeholder="输入用户名邀请协作…"
                aria-label="搜索用户名"
                onFocus={() => setDropdownOpen(true)}
                onChange={(e) => {
                  setQ(e.target.value)
                  setDropdownOpen(true)
                }}
                onKeyDown={(e) => {
                  if (!showSuggestions) return
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setSugIndex((i) => (i + 1) % suggestions.length)
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setSugIndex((i) => (i - 1 + suggestions.length) % suggestions.length)
                  } else if (e.key === 'Enter' && suggestions[sugIndex]) {
                    e.preventDefault()
                    const chosen = suggestions[sugIndex]
                    setQ(chosen.username)
                    setDropdownOpen(false)
                  } else if (e.key === 'Escape') {
                    e.stopPropagation()
                    setDropdownOpen(false)
                  }
                }}
                className="h-7.5 min-w-0 flex-1 border-0 bg-transparent px-1 text-[13px] text-ink outline-none placeholder:text-ink-4"
              />
              {q && (
                <button
                  type="button"
                  aria-label="清空输入"
                  onClick={() => {
                    setQ('')
                    setSuggestions([])
                  }}
                  className="grid size-5 shrink-0 place-items-center rounded-full text-ink-4 transition-colors hover:bg-active hover:text-ink"
                >
                  <IconClose width={11} height={11} />
                </button>
              )}
              <Select
                size="sm"
                align="right"
                value={newRole}
                options={ROLE_OPTIONS}
                onChange={setNewRole}
                aria-label="协作权限"
              />
              <IconButton
                type="submit"
                variant="primary"
                size="md"
                label="邀请添加成员"
                disabled={!cleanUsername || adding}
              >
                {adding ? <Spinner size={14} /> : <UserPlus width={15} height={15} />}
              </IconButton>
            </div>

            {showSuggestions &&
              menuRect &&
              createPortal(
                <div
                  ref={listboxRef}
                  data-floating-open="1"
                  role="listbox"
                  aria-label="用户建议"
                  style={{
                    left: menuRect.left,
                    top: menuRect.top,
                    width: menuRect.width,
                    maxHeight: Math.min(200, Math.max(120, window.innerHeight - menuRect.top - 12)),
                  }}
                  className="fixed z-[260] flex animate-pop flex-col gap-0.5 overflow-y-auto rounded-xl border border-line-subtle bg-overlay/95 p-1 shadow-pop backdrop-blur-xl"
                >
                  {suggestions.map((u, idx) => {
                    const active = idx === sugIndex
                    return (
                      <button
                        key={u.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onMouseEnter={() => setSugIndex(idx)}
                        onClick={() => {
                          setQ(u.username)
                          setDropdownOpen(false)
                        }}
                        className={cn(
                          'flex h-9 shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-[12.5px] transition-colors',
                          active ? 'bg-active text-ink' : 'text-ink-2 hover:bg-hover',
                        )}
                      >
                        <UserAvatar user={u} size={22} />
                        <span className="truncate font-medium text-ink">{u.display_name || u.username}</span>
                        <span className="ml-auto font-mono text-[11.5px] text-ink-3">@{u.username}</span>
                      </button>
                    )
                  })}
                </div>,
                document.body,
              )}
          </form>
        )}

        {!members ? (
          <Loading className="py-8" />
        ) : (
          <div className="flex flex-col gap-0.5">
            <div className="px-1.5 pb-1 text-[11px] font-semibold tracking-wide text-ink-4">
              成员 · {displayMembers.length}
            </div>
            {displayMembers.map((m) => {
              const isSelf = Boolean(me && (m.user_id === me.id || (m.username && m.username === me.username)))
              return (
                <div
                  key={m.user_id || m.username}
                  className="group flex items-center justify-between gap-3 rounded-xl px-2 py-2 transition-colors hover:bg-hover/70"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <UserAvatar user={m} size={34} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-semibold text-ink">
                          {m.display_name || m.username || '所有者'}
                        </span>
                        {isSelf && <Badge tone="neutral">我</Badge>}
                      </div>
                      {m.username && (
                        <div className="truncate font-mono text-[11.5px] text-ink-3">@{m.username}</div>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {m.role === 'owner' ? (
                      <Badge tone="accent">所有者</Badge>
                    ) : isOwner ? (
                      <>
                        <Select
                          size="sm"
                          align="right"
                          aria-label={`${m.username} 权限`}
                          value={m.role as 'editor' | 'viewer'}
                          disabled={busyUserId === m.user_id}
                          options={ROLE_OPTIONS}
                          onChange={(next: 'editor' | 'viewer') => void handleRoleChange(m, next)}
                        />
                        <IconButton
                          size="sm"
                          variant="danger-ghost"
                          label={`移除 ${m.display_name || m.username}`}
                          disabled={busyUserId === m.user_id}
                          onClick={() => void handleRemove(m)}
                        >
                          <UserMinus width={14} height={14} />
                        </IconButton>
                      </>
                    ) : (
                      <>
                        <Badge tone={m.role === 'editor' ? 'accent' : 'neutral'}>
                          {m.role === 'editor' ? '可编辑' : '只读'}
                        </Badge>
                        {isSelf && (
                          <IconButton
                            size="sm"
                            variant="danger-ghost"
                            label="退出知识库协作"
                            disabled={busyUserId === m.user_id}
                            onClick={() => void handleLeave(m)}
                          >
                            <IconLogout width={14} height={14} />
                          </IconButton>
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
    </Modal>
  )
}
