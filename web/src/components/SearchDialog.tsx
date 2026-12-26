import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { useMatch, useNavigate } from 'react-router'
import { api, formatTime, nodePath, type SearchHit, type TagCount } from '../api'
import { emitAppEvent } from '../events'
import { nodeTitle, useStore, useStoreActions, useStoreUI } from '../store'
import { getFullWidth, isDark, setThemeMode, toggleFullWidth } from '../theme'
import {
  IconCloudUpload,
  IconDocPlus,
  IconFullWidth,
  IconHome,
  IconKey,
  IconKeyboard,
  IconLibrary,
  IconMoon,
  IconSearch,
  IconSettings,
  IconShare,
  IconShield,
  IconSidebar,
  IconSparkles,
  IconSplit,
  IconStandardWidth,
  IconStar,
  IconSun,
  IconTable,
  IconTag,
  IconTrash,
  IconUsers,
  NodeIcon,
} from './icons'
import { openNodeMembersDialog } from './NodeMembersDialog'
import { openRepoMembersDialog } from './RepoMembersDialog'
import { openShortcutsDialog } from './ShortcutsDialog'
import { openTemplateDialog } from './TemplateDialog'
import { cn, Kbd, Spinner } from './ui'

interface Command {
  id: string
  label: string
  icon: ReactNode
  keywords: string
  shortcut?: string[]
  accent?: boolean
  run: () => void
}

type FilterMode = 'all' | 'repo' | 'doc' | 'table' | 'cmd'
type Item = { kind: 'cmd'; cmd: Command } | { kind: 'hit'; hit: SearchHit }

function Snippet({ text }: { text: string }) {
  const parts = text.replace(/\s+/g, ' ').split(/(\x01[^\x02]*\x02)/)
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('\x01') ? (
          <mark key={i} className="rounded-[3px] bg-accent-soft px-0.5 text-accent">
            {p.slice(1, -1)}
          </mark>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  )
}

/** Extracts an inline `#tag` prefix/token from query when no chip tag is selected. */
function parseSearchInput(raw: string): { query: string; inlineTag?: string } {
  const m = /(?:^|\s)#([^\s#]+)(?=\s|$)/.exec(raw)
  if (!m) return { query: raw.trim() }
  const inlineTag = m[1].trim()
  const rest = (raw.slice(0, m.index) + ' ' + raw.slice(m.index + m[0].length)).trim()
  return { query: rest, inlineTag: inlineTag || undefined }
}

export default function SearchDialog() {
  const { searchOpen } = useStoreUI()
  const { setSearchOpen } = useStoreActions()
  const [q, setQ] = useState('')
  const [mode, setMode] = useState<FilterMode>('all')
  const [selectedTag, setSelectedTag] = useState<string>('')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setSearchOpen])

  if (!searchOpen) return null
  return (
    <SearchDialogOpen
      q={q}
      setQ={setQ}
      mode={mode}
      setMode={setMode}
      selectedTag={selectedTag}
      setSelectedTag={setSelectedTag}
    />
  )
}

function SearchDialogOpen({
  q,
  setQ,
  mode,
  setMode,
  selectedTag,
  setSelectedTag,
}: {
  q: string
  setQ: Dispatch<SetStateAction<string>>
  mode: FilterMode
  setMode: Dispatch<SetStateAction<FilterMode>>
  selectedTag: string
  setSelectedTag: Dispatch<SetStateAction<string>>
}) {
  const { isSysAdmin, setSearchOpen, toggleSidebarCollapsed, loadTree, loadRepos, loadSharedNodes, treeById, treeRepoId, repos, pinnedIds } = useStore()
  const { sidebarCollapsed } = useStoreUI()
  const repoMatch = useMatch('/r/:repoId/*')
  const docMatch = useMatch('/r/:repoId/d/:docId')
  const tableMatch = useMatch('/r/:repoId/t/:tableId')
  const activeRepoId = repoMatch?.params.repoId
  const activeNodeId = docMatch?.params.docId ?? tableMatch?.params.tableId
  const activeNode = activeNodeId && treeRepoId === activeRepoId ? treeById.get(activeNodeId) : undefined
  const activeRepo = repos.find((r) => r.id === activeRepoId)
  const [availableTags, setAvailableTags] = useState<TagCount[]>([])
  const [hits, setHits] = useState<SearchHit[]>([])
  const [recent, setRecent] = useState<SearchHit[]>([])
  const [sel, setSel] = useState(0)
  const [loading, setLoading] = useState(false)
  const navigate = useNavigate()
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const isPrefixCmd = q.trimStart().startsWith('>')
  const effectiveMode: FilterMode = isPrefixCmd ? 'cmd' : mode === 'repo' && !activeRepoId ? 'all' : mode
  const rawInput = isPrefixCmd ? q.trimStart().slice(1).trim() : q.trim()
  const parsed = useMemo(() => (isPrefixCmd ? { query: rawInput } : parseSearchInput(rawInput)), [isPrefixCmd, rawInput])
  const effectiveTag = selectedTag || parsed.inlineTag || ''
  const rawSearchTerm = parsed.query
  const hasSearchCriteria = Boolean(rawSearchTerm || effectiveTag)

  useEffect(() => {
    setSel(0)
    if (mode === 'repo' && !activeRepoId) setMode('all')
    setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    api
      .recent()
      .then((r) => setRecent(r.slice(0, 12).map((d) => ({ ...d, snippet: '' }))))
      .catch(() => {})
    api
      .tags(mode === 'repo' && activeRepoId ? activeRepoId : undefined)
      .then((t) => setAvailableTags(t.slice(0, 12)))
      .catch(() => setAvailableTags([]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!hasSearchCriteria || effectiveMode === 'cmd') {
      setHits([])
      setLoading(false)
      return
    }
    setLoading(true)
    let stale = false
    const repo_id = effectiveMode === 'repo' && activeRepoId ? activeRepoId : undefined
    const type = effectiveMode === 'doc' ? 'doc' : effectiveMode === 'table' ? 'table' : undefined
    const t = setTimeout(() => {
      api
        .search(rawSearchTerm, { repo_id, type, tag: effectiveTag || undefined })
        .then((r) => {
          if (stale) return
          setHits(r)
          setSel(0)
        })
        .catch(() => !stale && setHits([]))
        .finally(() => !stale && setLoading(false))
    }, 150)
    return () => {
      stale = true
      clearTimeout(t)
    }
  }, [rawSearchTerm, effectiveTag, hasSearchCriteria, effectiveMode, activeRepoId])

  useEffect(() => {
    listRef.current?.querySelector('[data-sel]')?.scrollIntoView({ block: 'nearest' })
  }, [sel])

  const targetRepo = activeRepo ?? repos[0]
  const canWriteTarget = Boolean(targetRepo && targetRepo.role !== 'viewer')
  const writableRepos = useMemo(() => repos.filter((r) => r.role !== 'viewer'), [repos])

  const commands = useMemo<Command[]>(() => {
    const nav = (path: string) => () => {
      setSearchOpen(false)
      navigate(path)
    }
    const contextual: Command[] =
      targetRepo && canWriteTarget
        ? [
            {
              id: 'new-doc',
              label: `在「${targetRepo.name}」新建文档`,
              icon: <IconDocPlus />,
              keywords: 'new create doc 新建 文档 笔记',
              run: async () => {
                setSearchOpen(false)
                const n = await api.createNode(targetRepo.id, null, 'doc')
                await loadTree(targetRepo.id)
                loadRepos().catch(() => {})
                navigate(nodePath(n))
              },
            },
            {
              id: 'new-table',
              label: `在「${targetRepo.name}」新建多维表格`,
              icon: <IconTable />,
              keywords: 'new create table bitable 新建 表格 多维表格',
              run: async () => {
                setSearchOpen(false)
                const n = await api.createNode(targetRepo.id, null, 'table', '未命名表格')
                await loadTree(targetRepo.id)
                loadRepos().catch(() => {})
                navigate(nodePath(n))
              },
            },
          ]
        : []

    return [
      ...contextual,
      ...(targetRepo && canWriteTarget
        ? [
            {
              id: 'template-center',
              label: '打开模板中心',
              icon: <IconSparkles />,
              keywords: 'template muban 模板 模板中心 从模板新建 RFC 会议纪要 周报 读书笔记 表格模板',
              run: () => {
                setSearchOpen(false)
                openTemplateDialog({ repoId: targetRepo.id, repos: writableRepos })
              },
            },
          ]
        : []),
      ...(activeNode
        ? [
            {
              id: 'node-members',
              label: `管理当前页面「${nodeTitle(activeNode)}」协作成员`,
              icon: <IconUsers />,
              keywords: 'page doc table members collaborators invite 单篇 页面 文档 表格 协作 成员 邀请 权限 共享',
              run: () => {
                setSearchOpen(false)
                openNodeMembersDialog(
                  {
                    id: activeNode.id,
                    repo_id: activeNode.repo_id,
                    type: activeNode.type,
                    title: activeNode.title,
                    repo_accessible: Boolean(activeRepo),
                  },
                  {
                    onChanged: () => {
                      if (activeRepoId) loadTree(activeRepoId).catch(() => {})
                      loadSharedNodes().catch(() => {})
                    },
                  },
                )
              },
            },
          ]
        : []),
      ...(targetRepo
        ? [
            {
              id: 'repo-members',
              label: `管理知识库「${targetRepo.name}」协作成员`,
              icon: <IconUsers />,
              keywords: 'members collaborators invite 知识库 协作 成员 邀请 权限 共享 编辑',
              run: () => {
                setSearchOpen(false)
                openRepoMembersDialog(targetRepo, () => loadRepos().catch(() => {}))
              },
            },
          ]
        : []),
      { id: 'home', label: '前往首页', icon: <IconHome />, keywords: 'home shouye 首页', run: nav('/') },
      {
        id: 'sidebar',
        label: sidebarCollapsed ? '展开左侧边栏' : '收起左侧边栏（专注模式）',
        icon: <IconSidebar />,
        keywords: 'sidebar focus zen 侧边栏 专注 折叠 展开',
        shortcut: ['Ctrl', '\\'],
        run: () => {
          toggleSidebarCollapsed()
          setSearchOpen(false)
        },
      },
      {
        id: 'theme',
        label: isDark() ? '切换到浅色模式' : '切换到深色模式',
        icon: isDark() ? <IconSun /> : <IconMoon />,
        keywords: 'theme dark light 主题 深色 浅色 夜间',
        run: () => {
          setThemeMode(isDark() ? 'light' : 'dark')
          setSearchOpen(false)
        },
      },
      {
        id: 'full-width',
        label: getFullWidth() ? '文档：切换为标准宽度' : '文档：切换为全宽显示',
        icon: getFullWidth() ? <IconStandardWidth /> : <IconFullWidth />,
        keywords: 'width full standard 宽度 全宽 标准 版心',
        run: () => {
          toggleFullWidth()
          setSearchOpen(false)
        },
      },
      {
        id: 'split-toggle',
        label: '开启 / 关闭右侧双栏分屏工作区',
        icon: <IconSplit />,
        keywords: 'split pane dual 分屏 双栏 左右 对照 并排',
        shortcut: ['Ctrl', 'Shift', '\\'],
        run: () => {
          setSearchOpen(false)
          emitAppEvent('qj-split-toggle')
        },
      },
      {
        id: 'security-settings',
        label: '账号与安全',
        icon: <IconShield />,
        keywords: 'security profile passkey webauthn totp 2fa session audit 账号 安全 个人资料 免密 两步验证 会话 密码',
        run: nav('/settings?tab=security'),
      },
      ...(isSysAdmin
        ? [
            {
              id: 'users-settings',
              label: '用户管理',
              icon: <IconUsers />,
              keywords: 'users admin account register member 用户管理 账号 注册 管理员 权限',
              run: nav('/settings?tab=users'),
            },
            {
              id: 'backup-settings',
              label: '云端备份与恢复',
              icon: <IconCloudUpload />,
              keywords: 'backup s3 r2 minio webdav restore snapshot 备份 云端 恢复 快照 加密',
              run: nav('/settings?tab=backup'),
            },
          ]
        : []),
      {
        id: 'mcp',
        label: '接口与密钥（MCP / 网页剪藏）',
        icon: <IconKey />,
        keywords: 'mcp clipper extension oauth key token agent 模型上下文 剪藏 网页 扩展 授权 密钥',
        run: nav('/settings?tab=mcp'),
      },
      { id: 'settings', label: '系统设置', icon: <IconSettings />, keywords: 'settings shezhi 设置 存储', run: nav('/settings') },
      {
        id: 'shortcuts',
        label: '查看键盘快捷键帮助',
        icon: <IconKeyboard />,
        keywords: 'shortcuts help keys 快捷键 帮助 键盘',
        shortcut: ['?'],
        run: () => {
          setSearchOpen(false)
          openShortcutsDialog()
        },
      },
      { id: 'shared-with-me', label: '与我共享', icon: <IconUsers />, keywords: 'shared with me gongxiang 与我共享 协作 共享给我的', run: nav('/shared') },
      { id: 'shares', label: '分享管理', icon: <IconShare />, keywords: 'share fenxiang 分享 链接 seo', run: nav('/shares') },
      { id: 'trash', label: '回收站', icon: <IconTrash />, keywords: 'trash huishouzhan 回收站 删除 恢复', run: nav('/trash') },
      ...repos.map((r) => ({ id: 'repo:' + r.id, label: `打开知识库：${r.name}`, icon: <IconLibrary />, keywords: 'repo 知识库 ' + r.name, run: nav(`/r/${r.id}`) })),
    ]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos, writableRepos, targetRepo, canWriteTarget, isSysAdmin, sidebarCollapsed, navigate, setSearchOpen, toggleSidebarCollapsed, loadTree, loadRepos])

  const queryLower = rawSearchTerm.toLowerCase()

  const filteredRecent = recent.filter((d) => {
    if (effectiveMode === 'repo' && activeRepoId && d.repo_id !== activeRepoId) return false
    if (effectiveMode === 'doc' && d.type !== 'doc') return false
    if (effectiveMode === 'table' && d.type !== 'table') return false
    return true
  })

  const docs = effectiveMode === 'cmd' ? [] : hasSearchCriteria ? hits : filteredRecent.slice(0, 8)

  const quickCreateCmds: Command[] = []
  if (rawSearchTerm && !effectiveTag && effectiveMode !== 'cmd' && targetRepo && canWriteTarget) {
    const exactMatch = hits.some((h) => !h.record_id && nodeTitle(h).toLowerCase() === queryLower)
    if (!exactMatch) {
      if (effectiveMode !== 'table') {
        quickCreateCmds.push({
          id: 'quick-create-doc',
          label: `在「${targetRepo.name}」新建文档「${rawSearchTerm}」`,
          icon: <IconDocPlus />,
          keywords: '',
          accent: true,
          run: async () => {
            setSearchOpen(false)
            const n = await api.createNode(targetRepo.id, null, 'doc', rawSearchTerm)
            await loadTree(targetRepo.id)
            loadRepos().catch(() => {})
            navigate(nodePath(n))
          },
        })
      }
      if (effectiveMode === 'table' || (!loading && hits.length === 0)) {
        quickCreateCmds.push({
          id: 'quick-create-table',
          label: `在「${targetRepo.name}」新建多维表格「${rawSearchTerm}」`,
          icon: <IconTable />,
          keywords: '',
          accent: true,
          run: async () => {
            setSearchOpen(false)
            const n = await api.createNode(targetRepo.id, null, 'table', rawSearchTerm)
            await loadTree(targetRepo.id)
            loadRepos().catch(() => {})
            navigate(nodePath(n))
          },
        })
      }
    }
  }

  const matchedCmds =
    effectiveMode === 'doc' || effectiveMode === 'table' || Boolean(effectiveTag)
      ? []
      : queryLower
        ? commands.filter((c) => (c.label + ' ' + c.keywords).toLowerCase().includes(queryLower)).slice(0, effectiveMode === 'cmd' ? 20 : 6)
        : commands.slice(0, effectiveMode === 'cmd' ? 20 : 6)

  const cmds = [...quickCreateCmds, ...matchedCmds]
  const items: Item[] = [...docs.map((hit) => ({ kind: 'hit' as const, hit })), ...cmds.map((cmd) => ({ kind: 'cmd' as const, cmd }))]
  const safeSel = Math.min(sel, Math.max(0, items.length - 1))

  const hitDestination = (h: SearchHit) => {
    const base = nodePath(h)
    return !base.includes('?record=') && h.record_id ? `${base}?record=${encodeURIComponent(h.record_id)}` : base
  }

  const go = (it: Item, openInSplit = false) => {
    if (it.kind === 'cmd') return it.cmd.run()
    setSearchOpen(false)
    const dest = hitDestination(it.hit)
    if (openInSplit) emitAppEvent('qj-split-open', dest)
    else navigate(dest)
  }

  const formatLocation = (h: SearchHit) => (h.path ? `${h.repo_name} / ${h.path}` : h.repo_name)

  const row = (it: Item, i: number) => {
    const on = i === safeSel
    const cls = cn(
      'flex w-full items-center gap-3 rounded-md px-3 text-left transition-colors duration-(--dur-fast)',
      on ? 'bg-active' : 'hover:bg-hover',
    )
    if (it.kind === 'cmd')
      return (
        <button key={it.cmd.id} type="button" data-sel={on || undefined} className={cn(cls, 'h-10 md:h-9')} onMouseEnter={() => setSel(i)} onClick={() => go(it)}>
          <span className={cn('flex shrink-0 [&_svg]:size-[15px]', it.cmd.accent ? 'text-accent' : on ? 'text-ink' : 'text-ink-3')}>{it.cmd.icon}</span>
          <span className={cn('min-w-0 flex-1 truncate text-[13px]', on || it.cmd.accent ? 'font-medium text-ink' : 'text-ink')}>
            {it.cmd.label}
          </span>
          {it.cmd.shortcut && <Kbd keys={it.cmd.shortcut} className="max-sm:hidden" />}
        </button>
      )

    const h = it.hit
    const key = h.record_id ? `${h.id}:${h.record_id}` : h.id
    const pinned = pinnedIds.has(h.id)
    const loc = formatLocation(h)
    const headingText = h.record_id
      ? `${nodeTitle(h)} › ${h.record_title?.trim() || '记录详情'}`
      : nodeTitle(h)

    if (!h.snippet)
      return (
        <button key={key} type="button" data-sel={on || undefined} className={cn(cls, 'h-11 md:h-10')} onMouseEnter={() => setSel(i)} onClick={(e) => go(it, e.altKey)}>
          <NodeIcon icon={h.icon} type={h.type} size={15} className={cn('shrink-0', on ? 'text-ink' : 'text-ink-3')} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-[13px] font-medium text-ink">{headingText}</span>
              {pinned && <IconStar width={11} height={11} fill="currentColor" className="shrink-0 text-warning" />}
              {(h.tags ?? []).slice(0, 2).map((t) => (
                <span key={t} className="shrink-0 rounded-full bg-accent-softer px-1.5 py-px text-[10.5px] text-accent max-sm:hidden">
                  #{t}
                </span>
              ))}
            </span>
            {h.path && <span className="truncate text-[11px] text-ink-4 sm:hidden">{loc}</span>}
          </span>
          <span title={loc} className="max-w-52 shrink-0 truncate rounded-full bg-inset px-2 py-0.5 text-[11px] text-ink-3 max-sm:hidden">
            {loc}
          </span>
          <span className="tabular w-20 shrink-0 text-right text-[11px] text-ink-4">{formatTime(h.updated_at)}</span>
        </button>
      )

    return (
      <button key={key} type="button" data-sel={on || undefined} className={cn(cls, 'items-start py-2.5')} onMouseEnter={() => setSel(i)} onClick={(e) => go(it, e.altKey)}>
        <NodeIcon icon={h.icon} type={h.type} size={15} className={cn('mt-0.5 shrink-0', on ? 'text-ink' : 'text-ink-3')} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
              {headingText}
              {pinned && <IconStar width={11} height={11} fill="currentColor" className="ml-1.5 inline text-warning" />}
            </span>
            {(h.tags ?? []).slice(0, 2).map((t) => (
              <span key={t} className="shrink-0 rounded-full bg-accent-softer px-1.5 py-px text-[10.5px] text-accent max-sm:hidden">
                #{t}
              </span>
            ))}
            <span title={loc} className="max-w-52 shrink-0 truncate rounded-full bg-inset px-2 py-0.5 text-[11px] text-ink-3 max-sm:hidden">
              {loc}
            </span>
            <span className="tabular shrink-0 text-[11px] text-ink-4">{formatTime(h.updated_at)}</span>
          </span>
          {h.path && <span className="mt-0.5 block truncate text-[11px] text-ink-4 sm:hidden">{loc}</span>}
          <span className="mt-0.5 line-clamp-2 block text-[12px] leading-relaxed text-ink-3">
            <Snippet text={h.snippet} />
          </span>
        </span>
      </button>
    )
  }

  const filterChips: { id: FilterMode; label: string; show?: boolean }[] = [
    { id: 'all', label: '全部' },
    { id: 'repo', label: activeRepo ? `当前库：${activeRepo.name}` : '当前知识库', show: Boolean(activeRepo) },
    { id: 'doc', label: '仅文档' },
    { id: 'table', label: '仅表格' },
    { id: 'cmd', label: '命令 (>)' },
  ]

  return (
    <div
      data-modal
      className="fixed inset-0 z-[200] flex animate-fade justify-center bg-scrim sm:items-start sm:px-4 sm:pt-[10vh]"
      onMouseDown={(e) => e.target === e.currentTarget && setSearchOpen(false)}
    >
      <div
        className="flex w-full animate-modal flex-col overflow-hidden bg-overlay pt-(--safe-t) shadow-modal sm:max-h-[76vh] sm:max-w-[660px] sm:rounded-2xl sm:pt-0"
        role="dialog"
        aria-modal="true"
        aria-label="搜索与命令面板"
      >
        <div className="flex h-13.5 shrink-0 items-center gap-3 border-b border-line-subtle px-4">
          {loading ? <Spinner size={16} className="text-ink-3" /> : <IconSearch width={17} height={17} className="shrink-0 text-ink-3" />}
          <input
            ref={inputRef}
            autoFocus
            value={q}
            placeholder="搜索文档、多维表格记录、#标签，或输入 > 执行命令…"
            aria-label="搜索关键词、标签或命令"
            className="h-full min-w-0 flex-1 border-0 bg-transparent text-[15px] text-ink outline-none placeholder:text-ink-4 focus-visible:outline-none max-sm:text-[16px]"
            onChange={(e) => {
              setQ(e.target.value)
              setSel(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSearchOpen(false)
              else if (e.key === 'ArrowDown') {
                e.preventDefault()
                setSel((s) => Math.min(s + 1, Math.max(0, items.length - 1)))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setSel((s) => Math.max(s - 1, 0))
              } else if (e.key === 'Enter' && items[safeSel] && !e.nativeEvent.isComposing) go(items[safeSel], e.altKey)
            }}
          />
          <Kbd keys={['Esc']} className="max-sm:hidden" />
          <button type="button" className="h-8 shrink-0 rounded-md px-2 text-[13px] text-ink-2 sm:hidden" onClick={() => setSearchOpen(false)}>
            取消
          </button>
        </div>

        <div className="no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line-subtle bg-sunken/35 px-3.5 py-2">
          {filterChips
            .filter((c) => c.show !== false)
            .map((c) => {
              const active = effectiveMode === c.id
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => {
                    if (isPrefixCmd && c.id !== 'cmd') setQ((prev) => prev.trimStart().slice(1))
                    if (c.id === 'cmd') setSelectedTag('')
                    setMode(c.id)
                    setSel(0)
                    inputRef.current?.focus()
                  }}
                  className={cn(
                    'inline-flex h-6.5 max-w-44 shrink-0 items-center truncate rounded-full px-2.5 text-[11.5px] font-medium transition-colors',
                    active ? 'bg-ink text-ink-inverse shadow-xs' : 'bg-surface text-ink-3 ring-1 ring-line-subtle hover:bg-hover hover:text-ink',
                  )}
                >
                  {c.label}
                </button>
              )
            })}

          {availableTags.length > 0 && effectiveMode !== 'cmd' && (
            <>
              <span className="mx-0.5 h-3.5 w-px shrink-0 bg-line-subtle" />
              {availableTags.map((tc) => {
                const active = selectedTag === tc.tag
                return (
                  <button
                    key={tc.tag}
                    type="button"
                    onClick={() => {
                      setSelectedTag((prev) => (prev === tc.tag ? '' : tc.tag))
                      setSel(0)
                      inputRef.current?.focus()
                    }}
                    className={cn(
                      'inline-flex h-6.5 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition-colors',
                      active
                        ? 'bg-accent text-accent-contrast shadow-xs'
                        : 'bg-surface text-ink-3 ring-1 ring-line-subtle hover:bg-hover hover:text-accent',
                    )}
                  >
                    <IconTag width={11} height={11} />
                    <span>{tc.tag}</span>
                  </button>
                )
              })}
            </>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-1.5 max-sm:pb-(--safe-b)" ref={listRef}>
          {docs.length > 0 && (
            <GroupLabel>
              {hasSearchCriteria
                ? `${effectiveTag ? `#${effectiveTag} · ` : ''}匹配结果 (${docs.length})`
                : '最近编辑'}
            </GroupLabel>
          )}
          {docs.map((_, i) => row(items[i], i))}
          {hasSearchCriteria && effectiveMode !== 'cmd' && !loading && hits.length === 0 && (
            <div className="px-3 pt-4 pb-2 text-center text-[12.5px] text-ink-3">
              {effectiveTag
                ? `没有找到带有标签 #${effectiveTag} 的匹配项`
                : canWriteTarget
                  ? '没有找到匹配的文档或表格记录，可按回车直接新建：'
                  : '没有找到匹配的文档或表格记录'}
            </div>
          )}
          {cmds.length > 0 && <GroupLabel>{quickCreateCmds.length > 0 && matchedCmds.length === 0 ? '快速新建' : '快捷命令'}</GroupLabel>}
          {cmds.map((_, j) => row(items[docs.length + j], docs.length + j))}
          {items.length === 0 && !loading && <div className="px-3 py-8 text-center text-[12.5px] text-ink-3">没有匹配的命令或内容</div>}
        </div>
        <div className="flex h-9 shrink-0 items-center gap-4 border-t border-line-subtle bg-sunken/40 px-4 text-[11.5px] text-ink-4 max-sm:hidden">
          <span className="flex items-center gap-1.5">
            <Kbd keys={['↑', '↓']} /> 选择
          </span>
          <span className="flex items-center gap-1.5">
            <Kbd keys={['↵']} /> 执行 / 打开
          </span>
          <span className="flex items-center gap-1.5">
            <Kbd keys={['#']} /> 按标签筛选
          </span>
          <span className="flex items-center gap-1.5">
            <Kbd keys={['>']} /> 仅搜命令
          </span>
          <span className="ml-auto flex items-center gap-1.5">
            <Kbd keys={['Esc']} /> 关闭
          </span>
        </div>
      </div>
    </div>
  )
}

function GroupLabel({ children }: { children: ReactNode }) {
  return <div className="px-3 pt-2.5 pb-1 text-[11px] font-semibold tracking-wide text-ink-4 uppercase">{children}</div>
}
