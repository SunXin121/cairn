import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import { api, formatSize, formatTime, getConfig, resetConfig, type ClientConfig, type ImgbedConfig, type MCPGrant, type MCPScope, type StorageStats } from '../api'
import { confirmDialog, copyText, toast } from '../components/dialog'
import {
  IconArchive,
  IconBot,
  IconCheck,
  IconClipper,
  IconCloud,
  IconCopy,
  IconDatabase,
  IconDisk,
  IconDoc,
  IconInfo,
  IconKey,
  IconPlus,
  IconSparkles,
  IconTrash,
} from '../components/icons'
import { Crumb, PageBody } from '../components/page'
import PageHeader, { Crumbs } from '../components/PageHeader'
import { Badge, Button, cn, Field, inputClass, Loading } from '../components/ui'

const SECTIONS = [
  { id: 'clipper', label: '网页剪藏', icon: <IconClipper /> },
  { id: 'mcp', label: 'MCP', icon: <IconBot /> },
  { id: 'storage', label: '存储空间', icon: <IconDisk /> },
  { id: 'imgbed', label: '图床', icon: <IconCloud /> },
  { id: 'about', label: '关于', icon: <IconInfo /> },
] as const
type SectionId = (typeof SECTIONS)[number]['id']

function Row({ label, hint, children, className }: { label: ReactNode; hint?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-col gap-3 border-b border-line-subtle py-4 last:border-b-0 sm:flex-row sm:items-center sm:gap-6', className)}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-ink">{label}</div>
        {hint && <div className="mt-1 text-[12px] leading-relaxed text-ink-3">{hint}</div>}
      </div>
      {children && <div className="flex shrink-0 flex-wrap items-center gap-2">{children}</div>}
    </div>
  )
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

export default function Settings() {
  const [params, setParams] = useSearchParams()
  const tab: SectionId = SECTIONS.some((x) => x.id === params.get('tab')) ? (params.get('tab') as SectionId) : 'clipper'
  const select = (id: SectionId) => setParams(id === 'clipper' ? {} : { tab: id }, { replace: true })

  return (
    <div>
      <PageHeader>
        <Crumbs>
          <Crumb to="/">首页</Crumb>
          <Crumb current>设置</Crumb>
        </Crumbs>
      </PageHeader>
      <PageBody wide className="flex flex-col gap-6 md:flex-row md:gap-10">
        <nav
          aria-label="设置分类"
          className="no-scrollbar -mx-4 flex shrink-0 gap-1 overflow-x-auto px-4 md:sticky md:top-[calc(var(--header-h)+40px)] md:mx-0 md:w-44 md:flex-col md:self-start md:overflow-visible md:px-0"
        >
          <h1 className="m-0 mb-3 hidden px-2.5 text-[20px] font-semibold text-ink md:block">设置</h1>
          {SECTIONS.map((x) => (
            <button
              key={x.id}
              type="button"
              aria-current={tab === x.id ? 'page' : undefined}
              onClick={() => select(x.id)}
              className={cn(
                'flex h-9 shrink-0 items-center gap-2.5 rounded-md px-2.5 text-[13px] whitespace-nowrap transition-colors duration-(--dur-fast) md:h-8 [&_svg]:size-4',
                tab === x.id ? 'bg-active font-medium text-ink [&_svg]:text-ink' : 'text-ink-2 hover:bg-hover hover:text-ink [&_svg]:text-ink-3',
              )}
            >
              {x.icon}
              {x.label}
            </button>
          ))}
        </nav>
        <div className="min-w-0 flex-1">
          {tab === 'clipper' && <ClipperPanel />}
          {tab === 'mcp' && <MCPPanel />}
          {tab === 'storage' && <StoragePanel />}
          {tab === 'imgbed' && <ImgbedCard />}
          {tab === 'about' && <AboutPanel />}
        </div>
      </PageBody>
    </div>
  )
}

const SCOPE_OPTS: { scope: MCPScope; label: string }[] = [
  { scope: 'mcp:read', label: '读取' },
  { scope: 'mcp:write', label: '写入' },
  { scope: 'mcp:trash', label: '回收站' },
]

const SCOPE_NAME: Record<MCPScope, string> = {
  'mcp:read': '读取',
  'mcp:write': '写入',
  'mcp:trash': '回收站',
  'clipper:write': '网页剪藏',
}

function ClipperPanel() {
  const [grants, setGrants] = useState<MCPGrant[] | null>(null)
  const [name, setName] = useState('')
  const [freshToken, setFreshToken] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api.mcpGrants().then(setGrants).catch((e) => toast(e.message)), [])
  useEffect(() => {
    load()
  }, [load])

  const clipperGrants = grants?.filter((g) => g.scopes.includes('clipper:write')) ?? []

  const createKey = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      const res = await api.createMCPKey(name.trim() || '浏览器网页剪藏', ['clipper:write'])
      setFreshToken(res.token)
      setName('')
      await load()
      toast('已生成专用剪藏密钥')
    } catch (err: any) {
      toast(err.message)
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (g: MCPGrant) => {
    if (!(await confirmDialog(`确定撤销剪藏密钥「${g.name}」吗？使用该密钥的浏览器扩展将无法继续剪藏。`, { danger: true, okText: '撤销' }))) return
    try {
      await api.revokeMCPGrant(g.id)
      await load()
      toast('已撤销')
    } catch (err: any) {
      toast(err.message)
    }
  }

  const siteURL = location.origin

  return (
    <div className="flex flex-col gap-7">
      <Panel title="网页剪藏扩展连接">
        <Row label="站点地址" hint="填入 Cairn Web Clipper 浏览器扩展「设置 → 站点地址」">
          <code className="rounded-md bg-inset px-2.5 py-1.5 font-mono text-[12px] text-ink">{siteURL}</code>
          <Button size="sm" icon={<IconCopy width={13} height={13} />} onClick={() => copyText(siteURL, '已复制站点地址')}>
            复制地址
          </Button>
        </Row>

        <form onSubmit={createKey} className="border-b border-line-subtle py-4 last:border-b-0">
          <div className="mb-2.5 text-[12.5px] leading-relaxed text-ink-3">
            推荐为每台电脑的浏览器签发独立的<strong>专用剪藏密钥</strong>（直接粘贴到扩展的「管理密码」输入框即可使用，权限仅限剪藏入库，可随时单独撤销，无需在浏览器本地保存主登录密码）。
          </div>
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
            <input
              className={cn(inputClass, 'h-9 sm:w-64')}
              value={name}
              placeholder="密钥备注（如 MacBook Edge 扩展）"
              aria-label="剪藏密钥名称"
              onChange={(e) => setName(e.target.value)}
            />
            <Button type="submit" variant="primary" size="sm" loading={busy} icon={<IconPlus width={14} height={14} />}>
              生成专用剪藏密钥
            </Button>
          </div>
        </form>

        {freshToken && (
          <div className="flex flex-wrap items-center gap-2 py-3.5">
            <IconKey width={15} height={15} className="shrink-0 text-accent" />
            <input
              className={cn(inputClass, 'h-9 min-w-0 flex-1 bg-inset font-mono text-[12px]')}
              readOnly
              value={freshToken}
              aria-label="新生成的专用剪藏密钥"
              onFocus={(e) => e.currentTarget.select()}
            />
            <Button variant="primary" size="sm" icon={<IconCopy width={13} height={13} />} onClick={() => copyText(freshToken, '已复制剪藏密钥，请粘贴到扩展密码框')}>
              复制密钥
            </Button>
          </div>
        )}
      </Panel>

      <Panel title="已签发的剪藏密钥">
        {!grants ? (
          <Loading className="py-10" />
        ) : clipperGrants.length === 0 ? (
          <div className="py-10 text-center text-[13px] text-ink-4">暂无专用剪藏密钥，点击上方「生成专用剪藏密钥」即可创建</div>
        ) : (
          clipperGrants.map((g) => (
            <div key={g.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-3.5 last:border-b-0">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-[13px] font-medium text-ink">{g.name}</span>
                  <Badge tone="accent">网页剪藏</Badge>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-ink-4">
                  <span className="font-mono">{g.prefix}</span>
                  <span>创建于 {formatTime(g.created_at)}</span>
                  {g.last_used_at && <span>最近剪藏 {formatTime(g.last_used_at)}</span>}
                </div>
              </div>
              <Button size="sm" variant="danger-ghost" onClick={() => revoke(g)}>
                撤销
              </Button>
            </div>
          ))
        )}
      </Panel>
    </div>
  )
}

function MCPPanel() {
  const [grants, setGrants] = useState<MCPGrant[] | null>(null)
  const [name, setName] = useState('')
  const [scopes, setScopes] = useState<Set<MCPScope>>(() => new Set(['mcp:read', 'mcp:write']))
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
    if (!(await confirmDialog(`确定撤销「${g.name}」吗？`, { danger: true, okText: '撤销' }))) return
    try {
      await api.revokeMCPGrant(g.id)
      await load()
      toast('已撤销')
    } catch (err: any) {
      toast(err.message)
    }
  }

  const mcpURL = `${location.origin}/mcp`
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
      <Panel title="远程 MCP">
        <Row label="服务端地址">
          <code className="rounded-md bg-inset px-2.5 py-1.5 font-mono text-[12px] text-ink">{mcpURL}</code>
          <Button size="sm" icon={<IconCopy width={13} height={13} />} onClick={() => copyText(mcpURL, '已复制地址')}>
            复制
          </Button>
          <Button size="sm" onClick={() => copyText(mcpConfigJSON, '已复制 MCP 配置')}>
            复制 JSON 配置
          </Button>
        </Row>

        <form onSubmit={createKey} className="border-b border-line-subtle py-4 last:border-b-0">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <input
              className={cn(inputClass, 'h-9 sm:w-52')}
              value={name}
              placeholder="密钥名称（如 Claude Code）"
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
                      'inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium transition-colors',
                      on ? 'border-accent bg-accent-softer text-accent' : 'border-line text-ink-3 hover:border-line-strong hover:text-ink',
                    )}
                  >
                    {on && <IconCheck width={12} height={12} />}
                    {o.label}
                  </button>
                )
              })}
            </div>
            <span className="sm:ml-auto">
              <Button type="submit" variant="primary" size="sm" loading={busy} icon={<IconPlus width={14} height={14} />}>
                新建密钥
              </Button>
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
            <Button variant="primary" size="sm" icon={<IconCopy width={13} height={13} />} onClick={() => copyText(freshToken, '已复制密钥')}>
              复制密钥
            </Button>
          </div>
        )}
      </Panel>

      <Panel title="授权与密钥">
        {!grants ? (
          <Loading className="py-10" />
        ) : grants.length === 0 ? (
          <div className="py-10 text-center text-[13px] text-ink-4">暂无已授权客户端或密钥</div>
        ) : (
          grants.map((g) => (
            <div key={g.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle py-3.5 last:border-b-0">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-[13px] font-medium text-ink">{g.name}</span>
                  <Badge tone={g.kind === 'oauth' ? 'accent' : 'neutral'}>{g.kind === 'oauth' ? 'OAuth 2.1' : 'API Key'}</Badge>
                  {g.scopes.map((sc) => (
                    <Badge key={sc} tone={sc === 'mcp:trash' ? 'warn' : 'neutral'}>
                      {SCOPE_NAME[sc] ?? sc}
                    </Badge>
                  ))}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-ink-4">
                  <span className="font-mono">{g.prefix}</span>
                  <span>创建于 {formatTime(g.created_at)}</span>
                  {g.last_used_at && <span>最近使用 {formatTime(g.last_used_at)}</span>}
                </div>
              </div>
              <Button size="sm" variant="danger-ghost" onClick={() => revoke(g)}>
                撤销
              </Button>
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
      `将删除 ${stats.unreferenced} 个未被任何文档或历史版本引用的附件，释放约 ${formatSize(stats.unreferenced_bytes)}。此操作不可撤销。`,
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
    <Panel title="存储空间">
      {stats ? (
        <>
          <div className="grid grid-cols-2 gap-2.5 py-4 lg:grid-cols-4">
            <Stat icon={<IconDoc width={14} height={14} />} label="文档" value={String(stats.docs)} sub={`${stats.versions} 个版本`} />
            <Stat icon={<IconDatabase width={14} height={14} />} label="数据库" value={formatSize(stats.db_bytes)} />
            <Stat icon={<IconArchive width={14} height={14} />} label="附件" value={formatSize(stats.stored_bytes)} sub={`${stats.blobs} 份`} />
            <Stat icon={<IconTrash width={14} height={14} />} label="未引用附件" value={formatSize(stats.unreferenced_bytes)} sub={`${stats.unreferenced} 个`} />
          </div>
          <Row label="清理未引用附件">
            <Button icon={<IconSparkles width={14} height={14} />} loading={cleaning} disabled={stats.unreferenced === 0} onClick={cleanup}>
              {cleaning ? '清理中…' : '清理'}
            </Button>
          </Row>
        </>
      ) : (
        <Loading className="py-10" />
      )}
    </Panel>
  )
}

function AboutPanel() {
  const [config, setConfig] = useState<ClientConfig | null>(null)
  useEffect(() => {
    getConfig().then(setConfig).catch(() => {})
  }, [])
  const rows: [string, string][] = [
    ['版本', config?.version ?? '—'],
    ['附件上限', config ? `${config.max_upload_mb} MB` : '—'],
    ['回收站保留', config ? `${config.trash_days} 天` : '—'],
    ['PlantUML', config ? (config.plantuml ? '已启用' : '未启用') : '—'],
    ['draw.io', config?.drawio_url ?? '—'],
  ]
  return (
    <Panel title="关于">
      {rows.map(([k, v]) => (
        <Row key={k} label={k}>
          <span className="max-w-72 truncate font-mono text-[12px] text-ink-2">{v}</span>
        </Row>
      ))}
    </Panel>
  )
}

function Stat({ icon, label, value, sub }: { icon: React.ReactNode; label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-line-subtle bg-editor p-3.5">
      <div className="flex items-center gap-1.5 text-[11.5px] text-ink-3">
        {icon}
        {label}
      </div>
      <div className="tabular mt-2 text-[19px] leading-none font-semibold text-ink">{value}</div>
      {sub && <div className="mt-1.5 text-[11px] text-ink-4">{sub}</div>}
    </div>
  )
}

const CHANNELS: { value: ImgbedConfig['channel']; label: string }[] = [
  { value: '', label: '图床默认' },
  { value: 'telegram', label: 'Telegram' },
  { value: 'cfr2', label: 'Cloudflare R2' },
  { value: 's3', label: 'S3' },
  { value: 'discord', label: 'Discord' },
  { value: 'huggingface', label: 'Hugging Face' },
  { value: 'webdav', label: 'WebDAV' },
]

const NAME_TYPES: { value: ImgbedConfig['name_type']; label: string }[] = [
  { value: '', label: '图床默认' },
  { value: 'default', label: '前缀_原文件名' },
  { value: 'index', label: '仅前缀' },
  { value: 'origin', label: '仅原文件名' },
  { value: 'short', label: '短链接' },
]

const EMPTY_IMGBED: ImgbedConfig = { url: '', auth_code: '', token: '', channel: '', channel_name: '', folder: '', name_type: '' }

function ImgbedCard() {
  const [saved, setSaved] = useState<ImgbedConfig | null>(null)
  const [form, setForm] = useState<ImgbedConfig>(EMPTY_IMGBED)
  const [uploaded, setUploaded] = useState(0)
  const [busy, setBusy] = useState(false)

  const load = useCallback(
    () =>
      api
        .imgbed()
        .then((r) => {
          setSaved(r.config)
          setForm(r.config)
          setUploaded(r.uploaded)
        })
        .catch((e) => toast(e.message)),
    [],
  )
  useEffect(() => {
    load()
  }, [load])

  const set = <K extends keyof ImgbedConfig>(k: K, v: ImgbedConfig[K]) => setForm((f) => ({ ...f, [k]: v }))
  const dirty = !!saved && (Object.keys(form) as (keyof ImgbedConfig)[]).some((k) => form[k] !== saved[k])

  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      const c = await api.saveImgbed(form)
      setSaved(c)
      setForm(c)
      resetConfig()
      toast(c.url ? '图床设置已保存' : '已关闭图床')
    } catch (err: any) {
      toast(err.message)
    } finally {
      setBusy(false)
    }
  }

  const forget = async () => {
    const ok = await confirmDialog(`将清除 ${uploaded} 条上传记录，下次导出时会重新上传所有图片。`, { okText: '清除' })
    if (!ok) return
    try {
      await api.forgetImgbed()
      toast('已清除上传记录')
      load()
    } catch (err: any) {
      toast(err.message)
    }
  }

  const selectClass = cn(
    inputClass,
    'h-10 appearance-none bg-[url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2712%27 height=%2712%27 viewBox=%270 0 24 24%27 fill=%27none%27 stroke=%27%23888%27 stroke-width=%272%27%3E%3Cpath d=%27m6 9 6 6 6-6%27/%3E%3C/svg%3E")] bg-[length:12px] bg-[right_10px_center] bg-no-repeat pr-8 md:h-9',
  )
  const text = cn(inputClass, 'h-10 md:h-9')
  return (
    <Panel title="图床">
      {!saved ? (
        <Loading className="py-10" />
      ) : (
        <form onSubmit={save}>
          <div className="grid gap-x-4 gap-y-3.5 py-4 sm:grid-cols-2">
            <Field label="图床地址" className="sm:col-span-2">
              <input className={text} value={form.url} placeholder="https://img.example.com" onChange={(e) => set('url', e.target.value)} />
            </Field>
            <Field label="上传认证码">
              <input className={text} type="password" autoComplete="off" value={form.auth_code} placeholder="可选" onChange={(e) => set('auth_code', e.target.value)} />
            </Field>
            <Field label="API Token">
              <input className={text} type="password" autoComplete="off" value={form.token} placeholder="可选" onChange={(e) => set('token', e.target.value)} />
            </Field>
            <Field label="上传渠道">
              <select className={selectClass} value={form.channel} onChange={(e) => set('channel', e.target.value as ImgbedConfig['channel'])}>
                {CHANNELS.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="渠道名称">
              <input className={text} value={form.channel_name} placeholder="可选" onChange={(e) => set('channel_name', e.target.value)} />
            </Field>
            <Field label="上传目录">
              <input className={text} value={form.folder} placeholder="可选" onChange={(e) => set('folder', e.target.value)} />
            </Field>
            <Field label="文件命名">
              <select className={selectClass} value={form.name_type} onChange={(e) => set('name_type', e.target.value as ImgbedConfig['name_type'])}>
                {NAME_TYPES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Row label={`上传记录（${uploaded}）`} className="border-t">
            <Button disabled={uploaded === 0} onClick={forget}>
              清除记录
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={!dirty}>
              {busy ? '保存中…' : '保存'}
            </Button>
          </Row>
        </form>
      )}
    </Panel>
  )
}
