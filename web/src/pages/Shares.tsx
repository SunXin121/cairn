import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router'
import { api, formatTime, nodePath, shareCopyText, type Share } from '../api'
import { confirmDialog, copyText, openMenu, toast } from '../components/dialog'
import {
  IconBook,
  IconCopy,
  IconDoc,
  IconExternal,
  IconEye,
  IconGlobe,
  IconKey,
  IconLink,
  IconLock,
  IconMore,
  IconRefresh,
  IconSettings,
  IconTable,
  IconTrash,
  IconUnlink,
} from '../components/icons'
import { Crumb, PageBody, PageTitle, RowIcon, RowList, rowClass } from '../components/page'
import PageHeader, { Crumbs } from '../components/PageHeader'
import { formatExpiry, openShareDialog, shareState } from '../components/ShareDialog'
import { Badge, EmptyState, IconButton, Loading, type Tone } from '../components/ui'
import { nodeTitle } from '../store'

export default function Shares() {
  const [list, setList] = useState<Share[] | null>(null)
  const load = useCallback(() => api.shares().then(setList).catch((e) => toast(e.message)), [])
  useEffect(() => {
    load()
  }, [load])

  const openShareSettings = async (sh: Share) => {
    const views =
      sh.node_type === 'table'
        ? (await api.table(sh.target_id).catch(() => null))?.views.map((v) => ({ id: v.id, name: v.name }))
        : undefined
    openShareDialog(
      { target_type: sh.target_type, target_id: sh.target_id, node_type: sh.node_type, title: shareTitle(sh), views },
      load,
    )
  }

  const menu = (el: HTMLElement, sh: Share) =>
    openMenu(el, [
      {
        label: sh.password ? '复制链接和密码' : '复制分享链接',
        icon: <IconCopy />,
        onClick: () => copyText(shareCopyText(sh), sh.password ? '已复制链接和密码' : '链接已复制'),
      },
      {
        label: '分享设置',
        icon: <IconSettings />,
        hidden: !sh.target_alive,
        onClick: () => void openShareSettings(sh),
      },
      {
        label: sh.enabled ? '停用链接' : '启用链接',
        icon: sh.enabled ? <IconUnlink /> : <IconLink />,
        hidden: !sh.target_alive,
        onClick: () =>
          api
            .updateShare(sh.token, { enabled: !sh.enabled })
            .then(load)
            .catch((e) => toast(e.message)),
      },
      {
        label: '删除分享',
        icon: <IconTrash />,
        danger: true,
        divider: true,
        onClick: async () => {
          if (!(await confirmDialog(`删除「${shareTitle(sh)}」的分享链接？`, { danger: true, okText: '删除' }))) return
          await api.deleteShare(sh.token)
          load()
        },
      },
    ])

  return (
    <div className="min-h-dvh bg-base">
      <PageHeader>
        <Crumbs>
          <Crumb to="/">首页</Crumb>
          <Crumb current>分享管理</Crumb>
        </Crumbs>
      </PageHeader>
      <PageBody>
        <PageTitle
          action={
            <IconButton label="刷新列表" size="md" onClick={() => void load()}>
              <IconRefresh width={15} height={15} />
            </IconButton>
          }
        >
          分享管理
        </PageTitle>
        {!list ? (
          <Loading />
        ) : list.length === 0 ? (
          <EmptyState
            icon={<IconLink />}
            title="暂无分享链接"
            className="rounded-2xl border border-line-subtle bg-surface py-16 shadow-card"
          />
        ) : (
          <RowList>
            {list.map((sh) => {
              const st = shareState(sh)
              const target =
                sh.target_type === 'repo' ? `/r/${sh.target_id}` : nodePath({ id: sh.target_id, repo_id: sh.repo_id, type: sh.node_type })
              const publicHref = `/s/${sh.slug || sh.token}`
              return (
                <div key={sh.token} className={rowClass + ' py-3.5'}>
                  <RowIcon accent={sh.target_type === 'repo'}>
                    {sh.target_type === 'repo' ? <IconBook /> : sh.node_type === 'table' ? <IconTable /> : <IconDoc />}
                  </RowIcon>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {sh.target_alive ? (
                        <Link to={target} className="truncate font-semibold text-ink hover:text-accent">
                          {shareTitle(sh)}
                        </Link>
                      ) : (
                        <span className="truncate text-ink-3">{shareTitle(sh)}</span>
                      )}
                      {sh.has_password && <IconLock width={13} height={13} className="shrink-0 text-ink-4" aria-label="受密码保护" />}
                      {sh.allow_indexing && <IconGlobe width={13} height={13} className="shrink-0 text-success" aria-label="允许搜索引擎收录" />}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-ink-4">
                      <Badge tone={SHARE_TONE[st.cls] ?? 'neutral'}>{st.text}</Badge>
                      {sh.allow_indexing && <Badge tone="success">SEO</Badge>}
                      {sh.slug && <Badge tone="accent">/s/{sh.slug}</Badge>}
                      <span>{sh.target_type === 'repo' ? '知识库' : sh.repo_name}</span>
                      <span>· {formatExpiry(sh)}</span>
                      {sh.password && (
                        <button
                          type="button"
                          aria-label="复制访问密码"
                          onClick={() => copyText(sh.password!, '密码已复制')}
                          className="inline-flex items-center gap-1 rounded-md bg-inset px-1.5 py-0.5 font-mono text-[11px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
                        >
                          <IconKey width={10.5} height={10.5} />
                          {sh.password}
                        </button>
                      )}
                      <span className="tabular inline-flex items-center gap-1">
                        <IconEye width={12} height={12} /> {sh.view_count}
                      </span>
                      <span className="max-sm:hidden">· {formatTime(sh.created_at)}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <IconButton
                      size="sm"
                      label={sh.password ? '复制链接和密码' : '复制分享链接'}
                      onClick={() => copyText(shareCopyText(sh), sh.password ? '已复制链接和密码' : '链接已复制')}
                    >
                      <IconCopy width={14.5} height={14.5} />
                    </IconButton>
                    {sh.enabled && (
                      <IconButton
                        size="sm"
                        label="新窗口打开分享页"
                        className="max-sm:hidden"
                        onClick={() => window.open(publicHref, '_blank', 'noopener')}
                      >
                        <IconExternal width={14.5} height={14.5} />
                      </IconButton>
                    )}
                    {sh.target_alive && (
                      <IconButton
                        size="sm"
                        label="分享设置"
                        className="max-sm:hidden"
                        onClick={() => void openShareSettings(sh)}
                      >
                        <IconSettings width={14.5} height={14.5} />
                      </IconButton>
                    )}
                    <IconButton size="sm" label="更多操作" onClick={(e) => menu(e.currentTarget, sh)}>
                      <IconMore width={15.5} height={15.5} />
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

const SHARE_TONE: Record<string, Tone> = { on: 'accent', off: 'neutral', warn: 'warn' }

function shareTitle(sh: Share) {
  return sh.target_type === 'repo' ? sh.title || '未命名知识库' : nodeTitle({ type: sh.node_type, title: sh.title })
}
