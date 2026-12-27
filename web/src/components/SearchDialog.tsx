import { CornerDownLeft, Terminal } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { useMatch, useNavigate } from 'react-router'
import { api, formatTime, nodePath, type SearchHit, type TagCount } from '../api'
import { emitAppEvent } from '../events'
import { nodeTitle, useStore, useStoreActions, useStoreUI } from '../store'
import { getFullWidth, isDark, setThemeMode, toggleFullWidth } from '../theme'
import {
  IconClose,
  IconCloudUpload,
  IconDoc,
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
  IconUpload,
  IconUsers,
  NodeIcon,
  RepoMark,
} from './icons'
import { openImportDialog } from './ImportDialog'
import { openNodeMembersDialog } from './NodeMembersDialog'
import { openRepoMembersDialog } from './RepoMembersDialog'
import { openShortcutsDialog } from './ShortcutsDialog'
import { openTemplateDialog } from './TemplateDialog'
import { cn, IconButton, Kbd, Spinner } from './ui'

interface Command {
  id: string
  label: string
  icon: ReactNode
  keywords: string
  shortcut?: string[]
  accent?: boolean
  tone?: 'repo' | 'default'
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
          <mark key={i} className="rounded-[4px] bg-accent-soft px-1 py-px font-medium text-accent">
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
  const [mounted, setMounted] = useState(searchOpen)
  const [closing, setClosing] = useState(false)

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

  useEffect(() => {
    if (searchOpen) {
      setMounted(true)
      setClosing(false)
      return
    }
    if (!mounted) return
    setClosing(true)
    const t = window.setTimeout(() => {
      setMounted(false)
      setClosing(false)
    }, 130)
    return () => clearTimeout(t)
  }, [searchOpen, mounted])

  if (!mounted) return null
  return (
    <SearchDialogOpen
      closing={closing}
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
  closing,
  q,
  setQ,
  mode,
  setMode,
  selectedTag,
  setSelectedTag,
}: {
  closing: boolean
  q: string
  setQ: Dispatch<SetStateAction<string>>
  mode: FilterMode
  setMode: Dispatch<SetStateAction<FilterMode>>
  selectedTag: string
  setSelectedTag: Dispatch<SetStateAction<string>>
}) {
  const {
    isSysAdmin,
    setSearchOpen,
    toggleSidebarCollapsed,
    loadTree,
    loadRepos,
    loadSharedNodes,
    treeById,
    treeRepoId,
    repos,
    pinnedIds,
  } = useStore()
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
    }, 140)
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
              label: `新建文档 · ${targetRepo.name}`,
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
              label: `新建多维表格 · ${targetRepo.name}`,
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
            {
              id: 'template-center',
              label: '模板中心',
              icon: <IconSparkles />,
              keywords: 'template muban 模板 模板中心 从模板新建 RFC 会议纪要 周报 读书笔记 表格模板',
              run: () => {
                setSearchOpen(false)
                openTemplateDialog({ repoId: targetRepo.id, repos: writableRepos })
              },
            },
            {
              id: 'import-docs',
              label: `导入文档 / 文件夹 · ${targetRepo.name}`,
              icon: <IconUpload />,
              keywords: 'import upload markdown zip folder 导入 上传 文件夹',
              run: () => {
                setSearchOpen(false)
                void openImportDialog(targetRepo.id, null, async (res) => {
                  await loadTree(targetRepo.id)
                  loadRepos().catch(() => {})
                  if (res.docs === 1 && res.first) navigate(nodePath(res.first))
                })
              },
            },
          ]
        : []

    return [
      ...contextual,
      ...(activeNode
        ? [
            {
              id: 'node-members',
              label: `页面协作成员 · ${nodeTitle(activeNode)}`,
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
              label: `知识库协作成员 · ${targetRepo.name}`,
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
        label: sidebarCollapsed ? '展开侧边栏' : '收起侧边栏',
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
        label: isDark() ? '切换浅色主题' : '切换深色主题',
        icon: isDark() ? <IconSun /> : <IconMoon />,
        keywords: 'theme dark light 主题 深色 浅色 夜间',
        run: () => {
          setThemeMode(isDark() ? 'light' : 'dark')
          setSearchOpen(false)
        },
      },
      {
        id: 'full-width',
        label: getFullWidth() ? '文档：标准宽度' : '文档：全宽显示',
        icon: getFullWidth() ? <IconStandardWidth /> : <IconFullWidth />,
        keywords: 'width full standard 宽度 全宽 标准 版心',
        run: () => {
          toggleFullWidth()
          setSearchOpen(false)
        },
      },
      {
        id: 'split-toggle',
        label: '切换双栏分屏工作区',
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
        label: '接口与密钥 (MCP / 剪藏)',
        icon: <IconKey />,
        keywords: 'mcp clipper extension oauth key token agent 模型上下文 剪藏 网页 扩展 授权 密钥',
        run: nav('/settings?tab=mcp'),
      },
      { id: 'settings', label: '系统设置', icon: <IconSettings />, keywords: 'settings shezhi 设置 存储', run: nav('/settings') },
      {
        id: 'shortcuts',
        label: '键盘快捷键',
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
      ...repos.map((r) => ({
        id: 'repo:' + r.id,
        label: r.name,
        icon: <RepoMark repo={r} size={16} />,
        tone: 'repo' as const,
        keywords: 'repo 知识库 ' + r.name,
        run: nav(`/r/${r.id}`),
      })),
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
          label: `新建文档「${rawSearchTerm}」`,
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
          label: `新建多维表格「${rawSearchTerm}」`,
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
        ? commands.filter((c) => (c.label + ' ' + c.keywords).toLowerCase().includes(queryLower)).slice(0, effectiveMode === 'cmd' ? 24 : 6)
        : commands.slice(0, effectiveMode === 'cmd' ? 24 : 6)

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
    const baseCls = cn(
      'group relative flex w-full items-center gap-3 rounded-xl px-2.5 text-left',
      'transition-[background-color,box-shadow,transform] duration-(--dur-fast) ease-out',
      on
        ? 'bg-[color-mix(in_oklab,var(--accent)_11%,var(--bg-active))] shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--accent)_24%,transparent)] before:absolute before:top-2 before:bottom-2 before:left-1 before:w-[3px] before:rounded-full before:bg-accent'
        : 'hover:bg-hover/80',
    )

    if (it.kind === 'cmd') {
      const isRepo = it.cmd.tone === 'repo'
      return (
        <button
          key={it.cmd.id}
          type="button"
          data-sel={on || undefined}
          className={cn(baseCls, 'h-11 md:h-10')}
          onMouseEnter={() => setSel(i)}
          onClick={() => go(it)}
        >
          <span
            className={cn(
              'ml-0.5 grid size-7.5 shrink-0 place-items-center rounded-[9px] transition-colors [&_svg]:size-[15px]',
              it.cmd.accent
                ? 'bg-accent text-accent-contrast shadow-xs'
                : isRepo
                  ? 'bg-surface shadow-2xs ring-1 ring-line-subtle'
                  : on
                    ? 'bg-surface text-accent shadow-2xs'
                    : 'bg-inset/80 text-ink-3',
            )}
          >
            {it.cmd.icon}
          </span>
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-[13.5px]',
              on || it.cmd.accent ? 'font-semibold text-ink' : 'font-medium text-ink',
            )}
          >
            {it.cmd.label}
          </span>
          {isRepo && (
            <span className="shrink-0 rounded-md bg-inset/85 px-1.5 py-0.5 text-[10.5px] font-medium text-ink-3 max-sm:hidden">
              知识库
            </span>
          )}
          {it.cmd.shortcut ? (
            <Kbd keys={it.cmd.shortcut} className="max-sm:hidden" />
          ) : on ? (
            <CornerDownLeft width={13} height={13} className="shrink-0 text-accent opacity-80 max-sm:hidden" />
          ) : null}
        </button>
      )
    }

    const h = it.hit
    const key = h.record_id ? `${h.id}:${h.record_id}` : h.id
    const pinned = pinnedIds.has(h.id)
    const loc = formatLocation(h)
    const isTable = h.type === 'table'
    const headingText = h.record_id
      ? `${nodeTitle(h)} › ${h.record_title?.trim() || '记录详情'}`
      : nodeTitle(h)

    return (
      <div
        key={key}
        data-sel={on || undefined}
        onMouseEnter={() => setSel(i)}
        className={cn(baseCls, h.snippet ? 'items-start py-2.5' : 'h-11.5 md:h-10.5')}
      >
        <button
          type="button"
          onClick={(e) => go(it, e.altKey)}
          className={cn('flex min-w-0 flex-1 items-start gap-3 text-left', !h.snippet && 'items-center')}
        >
          <span
            className={cn(
              'ml-0.5 grid size-7.5 shrink-0 place-items-center rounded-[9px] transition-colors',
              h.snippet && 'mt-0.5',
              isTable
                ? 'bg-[color-mix(in_oklab,var(--tone-3)_14%,transparent)] text-(--tone-3)'
                : on
                  ? 'bg-surface text-accent shadow-2xs'
                  : 'bg-inset/85 text-ink-2',
            )}
          >
            <NodeIcon icon={h.icon} type={h.type} size={15} />
          </span>

          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-[13.5px] font-semibold tracking-[-0.005em] text-ink">
                {headingText}
              </span>
              {pinned && <IconStar width={11.5} height={11.5} fill="currentColor" className="shrink-0 text-warning" />}
              {isTable && (
                <span className="shrink-0 rounded bg-[color-mix(in_oklab,var(--tone-3)_13%,transparent)] px-1.5 py-px text-[10px] font-semibold text-(--tone-3) max-sm:hidden">
                  表格
                </span>
              )}
              {(h.tags ?? []).slice(0, 2).map((t) => (
                <span
                  key={t}
                  className="shrink-0 rounded-full bg-accent-softer px-1.5 py-px text-[10.5px] font-medium text-accent max-sm:hidden"
                >
                  #{t}
                </span>
              ))}
            </span>

            {h.path && <span className="mt-0.5 block truncate text-[11px] text-ink-4 sm:hidden">{loc}</span>}

            {h.snippet && (
              <span className="mt-0.5 line-clamp-2 block text-[12px] leading-relaxed text-ink-3">
                <Snippet text={h.snippet} />
              </span>
            )}
          </span>
        </button>

        <div className={cn('flex shrink-0 items-center gap-1.5', h.snippet && 'mt-0.5')}>
          <span
            title={loc}
            className="max-w-44 shrink-0 truncate rounded-md bg-inset/80 px-2 py-0.5 text-[11px] text-ink-3 max-sm:hidden"
          >
            {loc}
          </span>
          <span className="tabular w-16 shrink-0 text-right text-[11px] text-ink-4 max-md:hidden">
            {formatTime(h.updated_at)}
          </span>
          <IconButton
            size="sm"
            label="在右侧分屏打开 (Alt+↵)"
            onClick={() => go(it, true)}
            className={cn(
              'size-6.5 rounded-md max-md:hidden md:size-6',
              on ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100',
            )}
          >
            <IconSplit width={12.5} height={12.5} />
          </IconButton>
        </div>
      </div>
    )
  }

  const filterChips: { id: FilterMode; label: string; icon?: ReactNode; show?: boolean }[] = [
    { id: 'all', label: '全部' },
    {
      id: 'repo',
      label: activeRepo?.name ?? '当前库',
      icon: activeRepo ? <RepoMark repo={activeRepo} size={13} /> : <IconLibrary width={12} height={12} />,
      show: Boolean(activeRepo),
    },
    { id: 'doc', label: '文档', icon: <IconDoc width={12} height={12} /> },
    { id: 'table', label: '表格', icon: <IconTable width={12} height={12} /> },
    { id: 'cmd', label: '命令', icon: <Terminal width={12} height={12} /> },
  ]

  const isCmdActive = effectiveMode === 'cmd'

  return (
    <div
      data-modal
      className={cn(
        'fixed inset-0 z-[200] flex justify-center bg-[color-mix(in_oklab,var(--scrim)_72%,transparent)] backdrop-blur-[3px] transition-opacity duration-130 sm:items-start sm:px-4 sm:pt-[10.5vh]',
        closing ? 'opacity-0' : 'animate-fade',
      )}
      onMouseDown={(e) => e.target === e.currentTarget && setSearchOpen(false)}
    >
      <div
        className={cn(
          'flex w-full flex-col overflow-hidden bg-[color-mix(in_oklab,var(--bg-overlay)_85%,transparent)] pt-(--safe-t) backdrop-blur-2xl backdrop-saturate-180',
          'shadow-[0_24px_64px_-12px_rgb(0_0_0/0.32),0_0_0_1px_var(--border-default),inset_0_1px_0_0_rgb(255_255_255/0.16)]',
          'transition-[opacity,transform] duration-130 ease-out sm:max-h-[75vh] sm:max-w-[668px] sm:rounded-2xl sm:pt-0',
          closing ? 'scale-[0.98] opacity-0' : 'animate-modal',
        )}
        role="dialog"
        aria-modal="true"
        aria-label="搜索与命令面板"
      >
        {/* Spotlight Search Input Bar */}
        <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-line-subtle/85 px-4">
          <span
            className={cn(
              'grid size-7.5 shrink-0 place-items-center rounded-lg transition-colors duration-150',
              isCmdActive ? 'bg-accent text-accent-contrast shadow-xs' : 'text-ink-3',
            )}
          >
            {loading ? (
              <Spinner size={16} />
            ) : isCmdActive ? (
              <Terminal width={15} height={15} />
            ) : (
              <IconSearch width={18} height={18} />
            )}
          </span>

          {selectedTag && (
            <button
              type="button"
              onClick={() => {
                setSelectedTag('')
                inputRef.current?.focus()
              }}
              aria-label={`移除标签过滤 #${selectedTag}`}
              className="inline-flex h-6.5 shrink-0 items-center gap-1 rounded-full bg-accent px-2.5 text-[12px] font-medium text-accent-contrast shadow-2xs transition-transform active:scale-95"
            >
              <span>#{selectedTag}</span>
              <IconClose width={11} height={11} />
            </button>
          )}

          <input
            ref={inputRef}
            autoFocus
            value={q}
            placeholder="搜索文档、表格、#标签，或输入 > 运行命令…"
            aria-label="搜索关键词、标签或命令"
            className="h-full min-w-0 flex-1 border-0 bg-transparent text-[16px] font-medium tracking-[-0.01em] text-ink outline-none placeholder:font-normal placeholder:text-ink-4 focus-visible:outline-none"
            onChange={(e) => {
              setQ(e.target.value)
              setSel(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSearchOpen(false)
              else if (e.key === 'Backspace' && !q && selectedTag) {
                setSelectedTag('')
              } else if (e.key === 'ArrowDown') {
                e.preventDefault()
                setSel((s) => Math.min(s + 1, Math.max(0, items.length - 1)))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setSel((s) => Math.max(s - 1, 0))
              } else if (e.key === 'Enter' && items[safeSel] && !e.nativeEvent.isComposing) {
                go(items[safeSel], e.altKey)
              }
            }}
          />

          {(q || selectedTag) && (
            <IconButton
              size="sm"
              label="清空搜索"
              onClick={() => {
                setQ('')
                setSelectedTag('')
                setSel(0)
                inputRef.current?.focus()
              }}
            >
              <IconClose width={14} height={14} />
            </IconButton>
          )}

          <Kbd keys={['Esc']} className="max-sm:hidden" />
          <IconButton
            size="sm"
            label="关闭搜索面板"
            className="sm:hidden"
            onClick={() => setSearchOpen(false)}
          >
            <IconClose width={16} height={16} />
          </IconButton>
        </div>

        {/* Scope & Tag Filter Pills */}
        <div className="no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line-subtle/75 bg-inset/30 px-3.5 py-2">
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
                    'inline-flex h-6.5 max-w-40 shrink-0 items-center gap-1.5 truncate rounded-full px-2.5 text-[11.5px] font-medium transition-[background-color,color,transform,box-shadow] duration-(--dur-fast) active:scale-95',
                    active
                      ? 'bg-ink text-ink-inverse shadow-xs'
                      : 'bg-surface/85 text-ink-3 ring-1 ring-line-subtle hover:bg-hover hover:text-ink',
                  )}
                >
                  {c.icon}
                  <span className="truncate">{c.label}</span>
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
                      'inline-flex h-6.5 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] font-medium transition-[background-color,color,transform] duration-(--dur-fast) active:scale-95',
                      active
                        ? 'bg-accent text-accent-contrast shadow-xs'
                        : 'bg-surface/85 text-ink-3 ring-1 ring-line-subtle hover:bg-hover hover:text-accent',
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

        {/* Results & Commands List */}
        <div className="min-h-0 flex-1 overflow-y-auto p-2 max-sm:pb-(--safe-b)" ref={listRef}>
          {docs.length > 0 && (
            <GroupLabel>
              {hasSearchCriteria
                ? `${effectiveTag ? `#${effectiveTag} · ` : ''}结果 · ${docs.length}`
                : '最近访问'}
            </GroupLabel>
          )}
          {docs.map((_, i) => row(items[i], i))}

          {hasSearchCriteria && effectiveMode !== 'cmd' && !loading && hits.length === 0 && (
            <div className="px-3 pt-5 pb-2 text-center text-[12.5px] text-ink-3">
              {effectiveTag ? `未找到 #${effectiveTag} 相关内容` : '无匹配结果'}
            </div>
          )}

          {cmds.length > 0 && (
            <GroupLabel>{quickCreateCmds.length > 0 && matchedCmds.length === 0 ? '快速新建' : '命令'}</GroupLabel>
          )}
          {cmds.map((_, j) => row(items[docs.length + j], docs.length + j))}

          {items.length === 0 && !loading && (
            <div className="px-3 py-10 text-center text-[12.5px] text-ink-3">无匹配结果</div>
          )}
        </div>

        {/* Minimalist Keycap Footer */}
        <div className="flex h-8.5 shrink-0 items-center gap-4 border-t border-line-subtle/75 bg-inset/35 px-4 text-[11px] text-ink-4 max-sm:hidden">
          <span className="flex items-center gap-1">
            <Kbd keys={['↑', '↓']} />
            <Kbd keys={['↵']} />
          </span>
          <span className="flex items-center gap-1">
            <Kbd keys={['Alt', '↵']} /> 分屏
          </span>
          <span className="flex items-center gap-1">
            <Kbd keys={['>']} /> 命令
          </span>
          <span className="flex items-center gap-1">
            <Kbd keys={['#']} /> 标签
          </span>
        </div>
      </div>
    </div>
  )
}

function GroupLabel({ children }: { children: ReactNode }) {
  return <div className="px-2.5 pt-2 pb-1 text-[11px] font-semibold tracking-wide text-ink-4">{children}</div>
}
