import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import { api, formatSize, formatTime, type MCPGrant, type MCPScope, type StorageStats } from '../api'
import { confirmDialog, copyText, toast } from '../components/dialog'
import {
  IconArchive,
  IconCheck,
  IconClose,
  IconCloudUpload,
  IconCode,
  IconCopy,
  IconDatabase,
  IconDisk,
  IconDoc,
  IconKey,
  IconPlus,
  IconRefresh,
  IconShield,
  IconSparkles,
  IconTrash,
  IconUsers,
} from '../components/icons'
import BackupPanel from '../components/settings/BackupPanel'
import SecurityPanel from '../components/settings/SecurityPanel'
import UsersPanel from '../components/settings/UsersPanel'
import { Crumb, PageBody, PageTitle } from '../components/page'
import PageHeader, { Crumbs } from '../components/PageHeader'
import { Badge, cn, IconButton, inputClass, Loading, Spinner } from '../components/ui'
import { useStore } from '../store'

const SECTIONS = [
  { id: 'security', label: '账号与安全', icon: <IconShield />, adminOnly: false },
  { id: 'users', label: '用户管理', icon: <IconUsers />, adminOnly: true },
  { id: 'mcp', label: '接口与密钥', icon: <IconKey />, adminOnly: false },
  { id: 'backup', label: '云端备份', icon: <IconCloudUpload />, adminOnly: true },
  { id: 'storage', label: '存储空间', icon: <IconDisk />, adminOnly: true },
] as const
type SectionId = (typeof SECTIONS)[number]['id']

function Row({ label, children, className }: { label: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-col gap-3 border-b border-line-subtle py-3.5 last:border-b-0 sm:flex-row sm:items-center sm:gap-6', className)}>
      <div className="min-w-0 flex-1 text-[13.5px] font-medium text-ink">{label}</div>
      {children && <div className="flex shrink-0 flex-wrap items-center gap-1.5">{children}</div>}
    </div>
  )
}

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

export default function Settings() {
  const { isSysAdmin } = useStore()
  const [params, setParams] = useSearchParams()
  const visibleSections = SECTIONS.filter((x) => !x.adminOnly || isSysAdmin)
  const rawTab = params.get('tab') === 'clipper' ? 'mcp' : params.get('tab')
  const tab: SectionId = visibleSections.some((x) => x.id === rawTab) ? (rawTab as SectionId) : 'security'
  const select = (id: SectionId) => setParams(id === 'security' ? {} : { tab: id }, { replace: true })

  return (
    <div className="min-h-dvh bg-base">
      <PageHeader>
        <Crumbs>
          <Crumb to="/">首页</Crumb>
          <Crumb current>设置</Crumb>
        </Crumbs>
      </PageHeader>
      <PageBody wide>
        <PageTitle>设置</PageTitle>

        <div className="flex flex-col gap-6 md:flex-row md:gap-10">
          <nav
            aria-label="设置分类"
            className="glass-pill no-scrollbar flex shrink-0 gap-1 overflow-x-auto rounded-2xl border border-line-subtle bg-surface/80 p-1 shadow-2xs backdrop-blur-md md:sticky md:top-[calc(var(--header-h)+28px)] md:w-48 md:flex-col md:self-start md:overflow-visible md:p-1.5"
          >
            {visibleSections.map((x) => (
              <button
                key={x.id}
                type="button"
                aria-current={tab === x.id ? 'page' : undefined}
                onClick={() => select(x.id)}
                className={cn(
                  'flex h-9 shrink-0 items-center gap-2.5 rounded-xl px-3 text-[13px] whitespace-nowrap transition-[background-color,color,box-shadow] duration-(--dur-fast) md:h-8.5 [&_svg]:size-4',
                  tab === x.id
                    ? 'bg-active font-semibold text-ink shadow-[inset_2px_0_0_var(--accent)] [&_svg]:text-ink'
                    : 'text-ink-2 hover:bg-hover hover:text-ink [&_svg]:text-ink-3',
                )}
              >
                {x.icon}
                {x.label}
              </button>
            ))}
          </nav>

          <div className="min-w-0 flex-1">
            {tab === 'security' && <SecurityPanel />}
            {tab === 'users' && isSysAdmin && <UsersPanel />}
            {tab === 'mcp' && <IntegrationKeysPanel />}
            {tab === 'backup' && isSysAdmin && <BackupPanel />}
            {tab === 'storage' && isSysAdmin && <StoragePanel />}
          </div>
        </div>
      </PageBody>
    </div>
  )
}

const SCOPE_OPTS: { scope: MCPScope; label: string }[] = [
  { scope: 'mcp:read', label: '读取' },
  { scope: 'mcp:write', label: '写入' },
  { scope: 'clipper:write', label: '网页剪藏' },
  { scope: 'mcp:trash', label: '回收站' },
]

const SCOPE_NAME: Record<MCPScope, string> = {
  'mcp:read': '读取',
  'mcp:write': '写入',
  'mcp:trash': '回收站',
  'clipper:write': '网页剪藏',
}

function IntegrationKeysPanel() {
  const [grants, setGrants] = useState<MCPGrant[] | null>(null)
  const [name, setName] = useState('')
  const [scopes, setScopes] = useState<Set<MCPScope>>(() => new Set(['mcp:read', 'mcp:write', 'clipper:write']))
  const [freshToken, setFreshToken] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api.mcpGrants().then(setGrants).catch((e) => toast(e.message)), [])
  useEffect(() => {
    load()
  }, [load])

  const toggleScope = (sc: MCPScope) => {
    const next = new Set(scopes)
    if (next.has(sc)) {
      next.delete(sc)
      if (sc === 'mcp:read') next.delete('mcp:write')
    } else {
      next.add(sc)
      if (sc === 'mcp:write') next.add('mcp:read')
    }
    if (next.size === 0) next.add('mcp:read')
    setScopes(next)
  }

  const createKey = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      const res = await api.createMCPKey(name.trim() || 'API Key', [...scopes])
      setFreshToken(res.token)
      setName('')
      await load()
      toast('已创建密钥')
    } catch (err: any) {
      toast(err.message)
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (g: MCPGrant) => {
    if (!(await confirmDialog(`撤销「${g.name}」？`, { danger: true, okText: '撤销' }))) return
    try {
      await api.revokeMCPGrant(g.id)
      await load()
      toast('已撤销')
    } catch (err: any) {
      toast(err.message)
    }
  }

  const siteURL = location.origin
  const mcpURL = `${siteURL}/mcp`
  const mcpConfigJSON = JSON.stringify(
    {
      mcpServers: {
        cairn: freshToken
          ? {
              url: mcpURL,
              headers: { Authorization: `Bearer ${freshToken}` },
            }
          : {
              url: mcpURL,
            },
      },
    },
    null,
    2,
  )

  return (
    <div className="flex flex-col gap-7">
      <Panel title="MCP 与剪藏接入">
        <Row label="远程 MCP 地址">
          <code className="rounded-lg bg-inset px-2.5 py-1.5 font-mono text-[12px] text-ink">{mcpURL}</code>
          <div className="inline-flex items-center gap-0.5 rounded-lg border border-line-subtle bg-base/80 p-0.5">
            <IconButton size="sm" label="复制 MCP 地址" onClick={() => copyText(mcpURL, '已复制 MCP 地址')}>
              <IconCopy width={14} height={14} />
            </IconButton>
            <IconButton size="sm" label="复制 MCP JSON 配置" onClick={() => copyText(mcpConfigJSON, '已复制 MCP JSON 配置')}>
              <IconCode width={14} height={14} />
            </IconButton>
          </div>
        </Row>

        <Row label="网页剪藏地址">
          <code className="rounded-lg bg-inset px-2.5 py-1.5 font-mono text-[12px] text-ink">{siteURL}</code>
          <IconButton size="sm" variant="secondary" label="复制站点地址" onClick={() => copyText(siteURL, '已复制站点地址')}>
            <IconCopy width={14} height={14} />
          </IconButton>
        </Row>

        <form onSubmit={createKey} className="border-b border-line-subtle py-4 last:border-b-0">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <input
              className={cn(inputClass, 'h-9 sm:w-52')}
              value={name}
              placeholder="密钥备注（如 Claude / 剪藏）"
              aria-label="密钥名称"
              onChange={(e) => setName(e.target.value)}
            />
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="权限范围">
              {SCOPE_OPTS.map((o) => {
                const on = scopes.has(o.scope)
                return (
                  <button
                    key={o.scope}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleScope(o.scope)}
                    className={cn(
                      'inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors',
                      on ? 'border-accent bg-accent-softer text-accent' : 'border-line-subtle text-ink-3 hover:border-line hover:text-ink',
                    )}
                  >
                    {on && <IconCheck width={12} height={12} />}
                    {o.label}
                  </button>
                )
              })}
            </div>
            <span className="sm:ml-auto">
              <IconButton type="submit" variant="primary" size="md" disabled={busy} label="新建密钥">
                {busy ? <Spinner size={14} /> : <IconPlus width={16} height={16} />}
              </IconButton>
            </span>
          </div>
        </form>

        {freshToken && (
          <div className="flex items-center gap-2 py-3.5">
            <IconKey width={15} height={15} className="shrink-0 text-accent" />
            <input
              className={cn(inputClass, 'h-9 min-w-0 flex-1 bg-inset font-mono text-[12px]')}
              readOnly
              value={freshToken}
              aria-label="新生成的 API 密钥"
              onFocus={(e) => e.currentTarget.select()}
            />
            <IconButton variant="primary" size="md" label="复制新密钥" onClick={() => copyText(freshToken, '已复制密钥')}>
              <IconCopy width={14.5} height={14.5} />
            </IconButton>
            <IconButton size="md" label="收起密钥" onClick={() => setFreshToken('')}>
              <IconClose width={14.5} height={14.5} />
            </IconButton>
          </div>
        )}
      </Panel>

      <Panel
        title="已签发密钥"
        action={
          <IconButton size="sm" label="刷新密钥列表" onClick={() => void load()}>
            <IconRefresh width={14} height={14} />
          </IconButton>
        }
      >
        {!grants ? (
          <Loading className="py-10" />
        ) : grants.length === 0 ? (
          <div className="py-10 text-center text-[13px] text-ink-4">暂无密钥</div>
        ) : (
          grants.map((g) => (
            <div key={g.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-3.5 last:border-b-0">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-[13.5px] font-semibold text-ink">{g.name}</span>
                  <Badge tone={g.kind === 'oauth' ? 'accent' : 'neutral'}>{g.kind === 'oauth' ? 'OAuth 2.1' : 'API Key'}</Badge>
                  {g.scopes.map((sc) => (
                    <Badge key={sc} tone={sc === 'mcp:trash' ? 'warn' : 'neutral'}>
                      {SCOPE_NAME[sc] ?? sc}
                    </Badge>
                  ))}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px] text-ink-4">
                  <span className="font-mono">{g.prefix}</span>
                  <span>· {formatTime(g.created_at)}</span>
                  {g.last_used_at && <span>· 最近使用 {formatTime(g.last_used_at)}</span>}
                </div>
              </div>
              <IconButton size="sm" variant="danger-ghost" label={`撤销「${g.name}」`} onClick={() => revoke(g)}>
                <IconTrash width={15} height={15} />
              </IconButton>
            </div>
          ))
        )}
      </Panel>
    </div>
  )
}

function StoragePanel() {
  const [stats, setStats] = useState<StorageStats | null>(null)
  const [cleaning, setCleaning] = useState(false)
  const loadStats = useCallback(() => api.storageStats().then(setStats).catch((e) => toast(e.message)), [])
  useEffect(() => {
    loadStats()
  }, [loadStats])

  const cleanup = async () => {
    if (!stats) return
    const ok = await confirmDialog(
      `清理 ${stats.unreferenced} 个未引用附件（约 ${formatSize(stats.unreferenced_bytes)}）？不可撤销。`,
      { danger: true, okText: '清理' },
    )
    if (!ok) return
    setCleaning(true)
    try {
      const r = await api.cleanupFiles()
      toast(`已清理 ${r.removed} 个附件，释放 ${formatSize(r.freed_bytes)}`)
      loadStats()
    } catch (e: any) {
      toast(e.message)
    } finally {
      setCleaning(false)
    }
  }

  return (
    <Panel
      title="存储空间"
      action={
        <IconButton size="sm" label="刷新存储统计" onClick={() => void loadStats()}>
          <IconRefresh width={14} height={14} />
        </IconButton>
      }
    >
      {stats ? (
        <>
          <div className="grid grid-cols-2 gap-3 py-4 lg:grid-cols-4">
            <Stat icon={<IconDoc width={14} height={14} />} label="文档" value={String(stats.docs)} sub={`${stats.versions} 版本`} />
            <Stat icon={<IconDatabase width={14} height={14} />} label="数据库" value={formatSize(stats.db_bytes)} />
            <Stat icon={<IconArchive width={14} height={14} />} label="附件" value={formatSize(stats.stored_bytes)} sub={`${stats.blobs} 份`} />
            <Stat icon={<IconTrash width={14} height={14} />} label="未引用" value={formatSize(stats.unreferenced_bytes)} sub={`${stats.unreferenced} 个`} />
          </div>
          <Row label="清理未引用附件">
            <IconButton
              variant="secondary"
              size="md"
              disabled={cleaning || stats.unreferenced === 0}
              label="清理未引用附件"
              onClick={cleanup}
            >
              {cleaning ? <Spinner size={14} /> : <IconSparkles width={15} height={15} className="text-accent" />}
            </IconButton>
          </Row>
        </>
      ) : (
        <Loading className="py-10" />
      )}
    </Panel>
  )
}

function Stat({ icon, label, value, sub }: { icon: React.ReactNode; label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-2xl border border-line-subtle bg-base/80 p-4">
      <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-ink-3">
        {icon}
        {label}
      </div>
      <div className="tabular mt-2.5 text-[22px] leading-none font-bold tracking-[-0.02em] text-ink">{value}</div>
      {sub && <div className="mt-1.5 text-[11px] text-ink-4">{sub}</div>}
    </div>
  )
}
