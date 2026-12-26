import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, type NodeMember, type NodeType, type UserBrief, type UserInfo } from '../api'
import { emitAppEvent } from '../events'
import { getCurrentUserSnapshot, nodeTitle } from '../store'
import { confirmDialog, Modal, ModalActions, ModalBody, mount, toast } from './dialog'
import { IconPlus, IconSearch, UserAvatar } from './icons'
import { Badge, Button, cn, inputClass, Loading, Switch } from './ui'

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
  if (m.source === 'repo') return '知识库成员'
  if (m.source === 'ancestor') return m.source_title ? `继承自「${m.source_title}」` : '继承自上级页面'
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
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const [busyUserId, setBusyUserId] = useState<string | null>(null)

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
      return
    }
    let stale = false
    const t = window.setTimeout(() => {
      api
        .lookupUsers(cleanUsername)
        .then((res) => {
          if (stale) return
          setSuggestions(res.filter((u) => !blockedUsernames.has(u.username.toLowerCase())))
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
    const ok = await confirmDialog(`确定移除「${m.display_name || m.username}」在「${pageLabel}」的单独协作权限吗？`, {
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
    <Modal title={`页面协作成员 · ${pageLabel}`} onClose={onClose} className="sm:max-w-[520px]">
      <ModalBody className="flex flex-col gap-3">
        {canManage && (
          <form onSubmit={handleAdd} className="flex flex-col gap-2.5 border-b border-line-subtle pb-3.5">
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

            <div className="flex items-center justify-between gap-3 rounded-lg bg-inset px-3 py-2 text-[12px]">
              <div className="min-w-0">
                <div className="font-medium text-ink-2">同时授权下级子页面</div>
                <div className="text-[11px] text-ink-4">开启后，被邀请人也可访问该{kindWord}下的子文档与子表格，且不暴露库内其他私有内容</div>
              </div>
              <Switch
                checked={includeSubtree}
                label="同时授权下级子页面"
                onChange={setIncludeSubtree}
              />
            </div>
          </form>
        )}

        {!members ? (
          <Loading className="py-8" />
        ) : (
          <div className="flex flex-col">
            {members.map((m) => {
              const isSelf = Boolean(me && (m.user_id === me.id || (m.username && m.username === me.username)))
              const origin = sourceLabel(m)
              const editableRole = (m.direct_role ?? m.role) as 'editor' | 'viewer'
              return (
                <div
                  key={`${m.user_id}:${m.source}`}
                  className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-2.5 last:border-b-0"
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
                        {origin && <Badge tone="neutral">{origin}</Badge>}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {m.role === 'owner' ? (
                      <Badge tone="accent">所有者</Badge>
                    ) : !m.inherited && canManage ? (
                      <>
                        <button
                          type="button"
                          disabled={busyUserId === m.user_id}
                          title={m.include_subtree ? '已包含子页面（点击切换为仅当前页）' : '仅当前页（点击切换为包含子页面）'}
                          onClick={() => void handleUpdate(m, { include_subtree: !m.include_subtree })}
                          className={cn(
                            'h-7.5 rounded-md border px-2 text-[11.5px] font-medium transition-colors',
                            m.include_subtree
                              ? 'border-accent/40 bg-accent-softer text-accent'
                              : 'border-line-subtle bg-inset text-ink-3 hover:border-line hover:text-ink',
                          )}
                        >
                          {m.include_subtree ? '含子页面' : '仅当前页'}
                        </button>
                        <select
                          aria-label={`${m.username} 页面权限`}
                          value={editableRole}
                          disabled={busyUserId === m.user_id}
                          onChange={(e) => void handleUpdate(m, { role: e.target.value as 'editor' | 'viewer' })}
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
                        {!m.inherited && (
                          <Badge tone="neutral">{m.include_subtree ? '含子页面' : '仅当前页'}</Badge>
                        )}
                        <Badge tone={m.role === 'editor' ? 'accent' : 'neutral'}>
                          {m.role === 'editor' ? '可编辑' : '只读'}
                        </Badge>
                        {!m.inherited && isSelf && (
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
