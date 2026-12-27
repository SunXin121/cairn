import { FolderTree, UserMinus, UserPlus } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, type NodeMember, type NodeType, type UserBrief, type UserInfo } from '../api'
import { emitAppEvent } from '../events'
import { getCurrentUserSnapshot, nodeTitle } from '../store'
import { confirmDialog, Modal, ModalBody, mount, toast } from './dialog'
import { IconClose, IconEdit, IconEye, IconLogout, IconSearch, NodeIcon, UserAvatar } from './icons'
import { Badge, cn, IconButton, Loading, Select, Spinner, Switch, type SelectOption } from './ui'

const ROLE_OPTIONS: SelectOption<'editor' | 'viewer'>[] = [
  { value: 'editor', label: '可编辑', icon: <IconEdit width={13} height={13} /> },
  { value: 'viewer', label: '只读', icon: <IconEye width={13} height={13} /> },
]

export interface NodeMembersTarget {
  id: string
  repo_id?: string
  type: NodeType
  title: string
  repo_accessible?: boolean
}

export function openNodeMembersDialog(
  target: NodeMembersTarget,
  opts?: { onChanged?: () => void; onLeft?: () => void },
) {
  mount((close) => (
    <NodeMembersModal
      target={target}
      onChanged={opts?.onChanged}
      onLeft={opts?.onLeft}
      onClose={close}
    />
  ))
}

function sourceLabel(m: NodeMember): string | null {
  if (!m.inherited) return null
  if (m.source === 'repo') return '知识库'
  if (m.source === 'ancestor') return m.source_title ? `继承 · ${m.source_title}` : '继承自上级'
  return null
}

function NodeMembersModal({
  target,
  onChanged,
  onLeft,
  onClose,
}: {
  target: NodeMembersTarget
  onChanged?: () => void
  onLeft?: () => void
  onClose: () => void
}) {
  const [me, setMe] = useState<UserInfo | null>(() => getCurrentUserSnapshot())
  const [canManage, setCanManage] = useState(false)
  const [members, setMembers] = useState<NodeMember[] | null>(null)
  const [q, setQ] = useState('')
  const [newRole, setNewRole] = useState<'editor' | 'viewer'>('editor')
  const [includeSubtree, setIncludeSubtree] = useState(true)
  const [suggestions, setSuggestions] = useState<UserBrief[]>([])
  const [sugIndex, setSugIndex] = useState(0)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [menuRect, setMenuRect] = useState<{ left: number; top: number; width: number } | null>(null)
  const [adding, setAdding] = useState(false)
  const [busyUserId, setBusyUserId] = useState<string | null>(null)
  const inviteBarRef = useRef<HTMLDivElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)

  const pageLabel = nodeTitle(target)
  const kindWord = target.type === 'table' ? '多维表格' : '文档'

  const loadMembers = useCallback(async () => {
    try {
      const res = await api.nodeMembers(target.id)
      setCanManage(res.can_manage)
      setMembers(res.members)
    } catch (e: any) {
      toast(e?.message || '加载协作成员失败')
    }
  }, [target.id])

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

  const blockedUsernames = useMemo(() => {
    if (!members) return new Set<string>()
    return new Set(
      members
        .filter((m) => m.role === 'owner' || !m.inherited)
        .map((m) => m.username.toLowerCase())
        .filter(Boolean),
    )
  }, [members])

  const cleanUsername = q.trim().replace(/^@+/, '')

  useEffect(() => {
    if (!canManage || !cleanUsername) {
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
          const next = res.filter((u) => !blockedUsernames.has(u.username.toLowerCase()))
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
  }, [canManage, cleanUsername, blockedUsernames])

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

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!cleanUsername) return
    setAdding(true)
    try {
      const res = await api.addNodeMember(target.id, {
        username: cleanUsername,
        role: newRole,
        include_subtree: includeSubtree,
      })
      setQ('')
      setSuggestions([])
      setDropdownOpen(false)
      if (Array.isArray(res?.members)) setMembers(res.members)
      else await loadMembers()
      onChanged?.()
      toast(`已添加${kindWord}协作成员`)
    } catch (err: any) {
      toast(err?.message || '添加成员失败')
    } finally {
      setAdding(false)
    }
  }

  const handleUpdate = async (
    m: NodeMember,
    patch: { role?: 'editor' | 'viewer'; include_subtree?: boolean },
  ) => {
    setBusyUserId(m.user_id)
    try {
      await api.updateNodeMember(target.id, m.user_id, patch)
      await loadMembers()
      onChanged?.()
      toast('已更新成员权限')
    } catch (err: any) {
      toast(err?.message || '修改权限失败')
    } finally {
      setBusyUserId(null)
    }
  }

  const handleRemove = async (m: NodeMember) => {
    const ok = await confirmDialog(`确定移除「${m.display_name || m.username}」在「${pageLabel}」的协作权限吗？`, {
      danger: true,
      okText: '移除',
    })
    if (!ok) return
    setBusyUserId(m.user_id)
    try {
      await api.removeNodeMember(target.id, m.user_id)
      await loadMembers()
      onChanged?.()
      toast('已移除页面协作成员')
    } catch (err: any) {
      toast(err?.message || '移除失败')
    } finally {
      setBusyUserId(null)
    }
  }

  const handleLeave = async (m: NodeMember) => {
    const ok = await confirmDialog(`确定退出${kindWord}「${pageLabel}」的协作吗？`, {
      danger: true,
      okText: '退出协作',
    })
    if (!ok) return
    setBusyUserId(m.user_id)
    try {
      await api.removeNodeMember(target.id, m.user_id)
      onClose()
      onChanged?.()
      toast('已退出页面协作')
      if (onLeft) {
        onLeft()
      } else if (!target.repo_accessible) {
        emitAppEvent('qj-nav', '/shared')
      }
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
          <span className="grid size-6 shrink-0 place-items-center rounded-md bg-accent-soft text-accent">
            <NodeIcon type={target.type} size={14} />
          </span>
          <span className="truncate">{pageLabel}</span>
        </span>
      }
      onClose={onClose}
      className="sm:max-w-[500px]"
    >
      <ModalBody className="flex flex-col gap-3.5 pb-5">
        {canManage && (
          <form onSubmit={handleAdd} className="flex flex-col gap-2">
            <div
              ref={inviteBarRef}
              className="flex items-center gap-1.5 rounded-xl border border-line bg-inset/55 p-1.5 transition-[border-color,background-color,box-shadow] duration-(--dur-fast) focus-within:border-accent focus-within:bg-surface focus-within:shadow-[0_0_0_3px_var(--accent-softer)]"
            >
              <IconSearch width={14} height={14} className="ml-1.5 shrink-0 text-ink-4" />
              <input
                type="text"
                autoComplete="off"
                value={q}
                placeholder="输入用户名邀请页面协作…"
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

            <div className="flex items-center justify-between gap-2 rounded-lg bg-inset/55 px-3 py-1.5 text-[12px]">
              <span className="inline-flex items-center gap-1.5 font-medium text-ink-2">
                <FolderTree width={13.5} height={13.5} className="text-accent" />
                <span>包含子页面</span>
              </span>
              <Switch checked={includeSubtree} label="包含子页面" onChange={setIncludeSubtree} />
            </div>
          </form>
        )}

        {!members ? (
          <Loading className="py-8" />
        ) : (
          <div className="flex flex-col gap-0.5">
            <div className="px-1.5 pb-1 text-[11px] font-semibold tracking-wide text-ink-4">
              成员 · {members.length}
            </div>
            {members.map((m) => {
              const isSelf = Boolean(me && (m.user_id === me.id || (m.username && m.username === me.username)))
              const origin = sourceLabel(m)
              const editableRole = (m.direct_role ?? m.role) as 'editor' | 'viewer'
              return (
                <div
                  key={`${m.user_id}:${m.source}`}
                  className="group flex items-center justify-between gap-3 rounded-xl px-2 py-2 transition-colors hover:bg-hover/70"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <UserAvatar user={m} size={34} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-semibold text-ink">
                          {m.display_name || m.username || '所有者'}
                        </span>
                        {isSelf && <Badge tone="neutral">我</Badge>}
                        {origin && <Badge tone="neutral">{origin}</Badge>}
                      </div>
                      {m.username && (
                        <div className="truncate font-mono text-[11.5px] text-ink-3">@{m.username}</div>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {m.role === 'owner' ? (
                      <Badge tone="accent">所有者</Badge>
                    ) : !m.inherited && canManage ? (
                      <>
                        <IconButton
                          size="sm"
                          active={Boolean(m.include_subtree)}
                          disabled={busyUserId === m.user_id}
                          label={m.include_subtree ? '含子页面（点击改为仅当前页）' : '仅当前页（点击改为含子页面）'}
                          onClick={() => void handleUpdate(m, { include_subtree: !m.include_subtree })}
                        >
                          <FolderTree width={14} height={14} />
                        </IconButton>
                        <Select
                          size="sm"
                          align="right"
                          aria-label={`${m.username} 页面权限`}
                          value={editableRole}
                          disabled={busyUserId === m.user_id}
                          options={ROLE_OPTIONS}
                          onChange={(next: 'editor' | 'viewer') => void handleUpdate(m, { role: next })}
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
                        {!m.inherited && m.include_subtree && <Badge tone="neutral">含子页</Badge>}
                        <Badge tone={m.role === 'editor' ? 'accent' : 'neutral'}>
                          {m.role === 'editor' ? '可编辑' : '只读'}
                        </Badge>
                        {!m.inherited && isSelf && (
                          <IconButton
                            size="sm"
                            variant="danger-ghost"
                            label="退出页面协作"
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
