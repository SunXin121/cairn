import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { formatTime, nodePath } from '../api'
import { IconClose, IconSearch, IconSplit, IconUsers, NodeIcon, UserAvatar } from '../components/icons'
import { openNodeMembersDialog } from '../components/NodeMembersDialog'
import { Crumb, PageBody, PageTitle, RowIcon, RowList, rowClass } from '../components/page'
import PageHeader, { Crumbs } from '../components/PageHeader'
import { Badge, EmptyState, IconButton } from '../components/ui'
import { emitAppEvent } from '../events'
import { setPageMeta } from '../seo'
import { nodeTitle, useStore } from '../store'

export default function SharedWithMe() {
  const { sharedNodes, loadSharedNodes } = useStore()
  const [filter, setFilter] = useState('')

  useEffect(() => {
    setPageMeta({ title: '与我共享 - Cairn' })
    loadSharedNodes().catch(() => {})
  }, [loadSharedNodes])

  const trimmed = filter.trim().toLowerCase()
  const filtered = useMemo(() => {
    if (!trimmed) return sharedNodes
    return sharedNodes.filter(
      (it) =>
        nodeTitle(it).toLowerCase().includes(trimmed) ||
        it.owner_name.toLowerCase().includes(trimmed) ||
        it.owner_username.toLowerCase().includes(trimmed) ||
        (it.repo_name ?? '').toLowerCase().includes(trimmed) ||
        (it.tags ?? []).some((t) => `#${t.toLowerCase()}`.includes(trimmed)),
    )
  }, [sharedNodes, trimmed])

  return (
    <div className="min-h-dvh bg-base">
      <PageHeader>
        <Crumbs>
          <Crumb to="/">首页</Crumb>
          <Crumb current>与我共享</Crumb>
        </Crumbs>
      </PageHeader>
      <PageBody>
        <PageTitle
          action={
            sharedNodes.length > 0 && (
              <div className="flex h-9 w-52 items-center gap-1.5 rounded-xl border border-line-subtle bg-surface px-3 text-[12.5px] shadow-2xs transition-colors focus-within:border-accent sm:w-64">
                <IconSearch width={13.5} height={13.5} className="shrink-0 text-ink-4" />
                <input
                  value={filter}
                  aria-label="筛选共享页面"
                  placeholder="筛选标题、分享人或 #标签…"
                  className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-4 focus-visible:outline-none"
                  onChange={(e) => setFilter(e.target.value)}
                  onKeyDown={(e) => e.key === 'Escape' && setFilter('')}
                />
                {filter && (
                  <button
                    type="button"
                    aria-label="清除筛选"
                    className="grid size-4 place-items-center rounded-xs text-ink-4 hover:text-ink"
                    onClick={() => setFilter('')}
                  >
                    <IconClose width={12} height={12} />
                  </button>
                )}
              </div>
            )
          }
        >
          与我共享
        </PageTitle>

        {sharedNodes.length === 0 ? (
          <EmptyState
            icon={<IconUsers />}
            title="暂无共享内容"
            className="rounded-2xl border border-line-subtle bg-surface py-16 shadow-card"
          />
        ) : filtered.length === 0 ? (
          <EmptyState title="无匹配项" className="rounded-2xl border border-line-subtle bg-surface py-12 shadow-card" />
        ) : (
          <RowList>
            {filtered.map((it) => {
              const ownerDisplay = it.owner_name || it.owner_username || '所有者'
              return (
                <div key={it.id} className={rowClass}>
                  <Link
                    to={nodePath(it)}
                    onClick={(e) => {
                      if (e.altKey) {
                        e.preventDefault()
                        emitAppEvent('qj-split-open', nodePath(it))
                      }
                    }}
                    className="flex min-w-0 flex-1 items-center gap-3.5 self-stretch pr-2"
                  >
                    <RowIcon accent={it.type === 'table'}>
                      <NodeIcon icon={it.icon} type={it.type} />
                    </RowIcon>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-semibold text-ink group-hover:text-accent">{nodeTitle(it)}</span>
                        {it.type === 'table' && (
                          <Badge tone="accent" className="max-sm:hidden">
                            表格
                          </Badge>
                        )}
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-ink-4">
                        <span className="inline-flex items-center gap-1.5 truncate">
                          <UserAvatar
                            user={{
                              username: it.owner_username,
                              display_name: it.owner_name,
                              avatar: it.owner_avatar ?? '',
                            }}
                            size={14}
                          />
                          <span>
                            {ownerDisplay}
                            {it.repo_accessible && it.repo_name ? ` · ${it.repo_name}` : ''}
                          </span>
                        </span>
                      </div>
                    </div>
                    {it.include_subtree && (
                      <Badge tone="neutral" className="max-md:hidden">
                        含子页
                      </Badge>
                    )}
                    <Badge tone={it.role === 'editor' ? 'accent' : 'neutral'}>
                      {it.role === 'editor' ? '可编辑' : '只读'}
                    </Badge>
                    <span className="tabular w-24 shrink-0 text-right text-[11.5px] text-ink-4 max-sm:hidden">
                      {formatTime(it.updated_at)}
                    </span>
                  </Link>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <IconButton
                      size="sm"
                      label="在右侧分屏打开"
                      className="max-md:hidden"
                      onClick={() => emitAppEvent('qj-split-open', nodePath(it))}
                    >
                      <IconSplit width={14.5} height={14.5} />
                    </IconButton>
                    <IconButton
                      size="sm"
                      label="协作成员与权限"
                      onClick={() =>
                        openNodeMembersDialog(
                          {
                            id: it.id,
                            repo_id: it.repo_id,
                            type: it.type,
                            title: it.title,
                            repo_accessible: it.repo_accessible,
                          },
                          {
                            onChanged: () => void loadSharedNodes(),
                            onLeft: () => void loadSharedNodes(),
                          },
                        )
                      }
                    >
                      <IconUsers width={15} height={15} />
                    </IconButton>
                  </div>
                </div>
              )
            })}
          </RowList>
        )}
      </PageBody>
    </div>
  )
}
