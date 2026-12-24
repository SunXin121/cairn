import { useEffect, useMemo, useState } from 'react'
import { api, formatTime, getConfig, type TrashItem } from '../api'
import { confirmDialog, toast } from '../components/dialog'
import { IconBook, IconClose, IconDoc, IconFolder, IconRestore, IconSearch, IconTable, IconTrash } from '../components/icons'
import { Crumb, PageBody, PageTitle, RowIcon, RowList, rowClass } from '../components/page'
import PageHeader, { Crumbs } from '../components/PageHeader'
import { Badge, Button, EmptyState, Loading } from '../components/ui'
import { nodeTitle, useStore } from '../store'

const DAY_MS = 86_400_000

export default function Trash() {
  const [items, setItems] = useState<TrashItem[] | null>(null)
  const [trashDays, setTrashDays] = useState<number>(30)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const { loadRepos, loadPins } = useStore()

  const keyOf = (it: TrashItem) => `${it.kind}:${it.id}`

  const load = () =>
    api.trash().then((list) => {
      setItems(list)
      setSelected((prev) => {
        if (!prev.size) return prev
        const valid = new Set(list.map(keyOf))
        const next = new Set<string>()
        for (const k of prev) if (valid.has(k)) next.add(k)
        return next
      })
    })

  useEffect(() => {
    load()
    getConfig()
      .then((c) => c.trash_days > 0 && setTrashDays(c.trash_days))
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const shown = useMemo(() => {
    if (!items) return []
    const q = filter.trim().toLowerCase()
    if (!q) return items
    return items.filter((it) => {
      const title = it.kind === 'repo' ? it.title || '未命名知识库' : nodeTitle(it)
      const loc = `${it.repo_name} ${it.path ?? ''}`
      return (title + ' ' + loc).toLowerCase().includes(q)
    })
  }, [items, filter])

  const toggleSelect = (k: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
  }

  const allShownSelected = shown.length > 0 && shown.every((it) => selected.has(keyOf(it)))
  const toggleSelectAll = () => {
    if (allShownSelected) {
      setSelected((prev) => {
        const next = new Set(prev)
        for (const it of shown) next.delete(keyOf(it))
        return next
      })
    } else {
      setSelected((prev) => {
        const next = new Set(prev)
        for (const it of shown) next.add(keyOf(it))
        return next
      })
    }
  }

  const restore = async (it: TrashItem) => {
    await api.restoreTrash(it.kind, it.id)
    toast('已恢复')
    await Promise.all([load(), loadRepos(), loadPins()])
  }

  const purge = async (it: TrashItem) => {
    if (!(await confirmDialog(`彻底删除「${it.title || '无标题'}」？此操作不可撤销。`, { danger: true, okText: '彻底删除' }))) return
    await api.purgeTrash(it.kind, it.id)
    await load()
  }

  const batchRestore = async () => {
    if (!items || !selected.size) return
    const targets = items.filter((it) => selected.has(keyOf(it)))
    setBusy(true)
    try {
      for (const it of targets) await api.restoreTrash(it.kind, it.id)
      toast(`已恢复 ${targets.length} 项`)
      setSelected(new Set())
      await Promise.all([load(), loadRepos(), loadPins()])
    } catch (e: any) {
      toast(e.message)
    } finally {
      setBusy(false)
    }
  }

  const batchPurge = async () => {
    if (!items || !selected.size) return
    const targets = items.filter((it) => selected.has(keyOf(it)))
    if (!(await confirmDialog(`彻底删除选中的 ${targets.length} 项？此操作不可撤销。`, { danger: true, okText: '彻底删除' }))) return
    setBusy(true)
    try {
      for (const it of targets) await api.purgeTrash(it.kind, it.id)
      toast(`已彻底删除 ${targets.length} 项`)
      setSelected(new Set())
      await load()
    } catch (e: any) {
      toast(e.message)
    } finally {
      setBusy(false)
    }
  }

  const emptyAll = async () => {
    if (!items?.length) return
    if (!(await confirmDialog(`彻底删除回收站中的全部 ${items.length} 项？此操作不可撤销。`, { danger: true, okText: '清空回收站' }))) return
    await api.emptyTrash()
    setSelected(new Set())
    toast('回收站已清空')
    load()
  }

  const remainLabel = (deletedAt: number) => {
    if (!trashDays || trashDays <= 0) return null
    const left = Math.max(0, Math.ceil((deletedAt + trashDays * DAY_MS - Date.now()) / DAY_MS))
    return left <= 1 ? '即将自动清理' : `${left} 天后清理`
  }

  return (
    <div>
      <PageHeader>
        <Crumbs>
          <Crumb to="/">首页</Crumb>
          <Crumb current>回收站</Crumb>
        </Crumbs>
      </PageHeader>
      <PageBody>
        <PageTitle
          sub={trashDays > 0 ? `移入回收站的内容将在保留 ${trashDays} 天后自动彻底清理，恢复后将回到原目录位置。` : undefined}
          action={
            !!items?.length && (
              <Button variant="danger-ghost" icon={<IconTrash width={14} height={14} />} onClick={emptyAll}>
                清空回收站
              </Button>
            )
          }
        >
          回收站
        </PageTitle>

        {!items ? (
          <Loading />
        ) : items.length === 0 ? (
          <EmptyState icon={<IconTrash />} title="回收站是空的" />
        ) : (
          <>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5">
                <label className="inline-flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-[12.5px] text-ink-2 select-none hover:bg-hover">
                  <input
                    type="checkbox"
                    checked={allShownSelected}
                    onChange={toggleSelectAll}
                    className="size-3.5 rounded-xs accent-(--accent)"
                  />
                  <span>{selected.size > 0 ? `已选 ${selected.size} 项` : '全选'}</span>
                </label>
                {selected.size > 0 && (
                  <>
                    <Button size="sm" loading={busy} icon={<IconRestore width={13} height={13} />} onClick={batchRestore}>
                      批量恢复
                    </Button>
                    <Button size="sm" variant="danger-ghost" loading={busy} icon={<IconTrash width={13} height={13} />} onClick={batchPurge}>
                      批量彻底删除
                    </Button>
                  </>
                )}
              </div>

              {items.length > 3 && (
                <div className="flex h-8 w-56 max-w-full items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 text-[12.5px] focus-within:border-accent">
                  <IconSearch width={13} height={13} className="shrink-0 text-ink-4" />
                  <input
                    value={filter}
                    aria-label="筛选回收站条目"
                    placeholder="搜索标题或原路径…"
                    className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] text-ink outline-none placeholder:text-ink-4"
                    onChange={(e) => setFilter(e.target.value)}
                    onKeyDown={(e) => e.key === 'Escape' && setFilter('')}
                  />
                  {filter && (
                    <button type="button" aria-label="清除搜索" className="text-ink-4 hover:text-ink" onClick={() => setFilter('')}>
                      <IconClose width={12} height={12} />
                    </button>
                  )}
                </div>
              )}
            </div>

            {shown.length === 0 ? (
              <EmptyState title="没有匹配的回收站条目" className="py-12" />
            ) : (
              <RowList>
                {shown.map((it) => {
                  const k = keyOf(it)
                  const isChecked = selected.has(k)
                  const locationText = it.kind === 'repo' ? '整个知识库' : it.path ? `${it.repo_name} / ${it.path}` : `${it.repo_name}（根目录）`
                  const leftText = remainLabel(it.deleted_at)
                  return (
                    <div key={k} className={rowClass + ' flex-wrap sm:flex-nowrap'}>
                      <input
                        type="checkbox"
                        aria-label={`选择 ${it.title || '无标题'}`}
                        checked={isChecked}
                        onChange={() => toggleSelect(k)}
                        className="size-3.5 shrink-0 cursor-pointer rounded-xs accent-(--accent)"
                      />
                      <RowIcon accent={it.kind === 'repo'}>
                        {it.kind === 'repo' ? <IconBook /> : it.type === 'group' ? <IconFolder /> : it.type === 'table' ? <IconTable /> : <IconDoc />}
                      </RowIcon>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-medium text-ink">{it.kind === 'repo' ? it.title || '未命名知识库' : nodeTitle(it)}</span>
                          {it.kind === 'repo' && <Badge tone="accent">知识库</Badge>}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px] text-ink-4">
                          <span className="truncate" title={`原位置：${locationText}`}>
                            原位置：{locationText}
                          </span>
                          <span>· 删除于 {formatTime(it.deleted_at)}</span>
                          {leftText && <span className="text-warning/90">· {leftText}</span>}
                        </div>
                      </div>
                      <span className="flex shrink-0 gap-1.5 max-sm:w-full max-sm:justify-end max-sm:pl-14">
                        <Button size="sm" icon={<IconRestore width={13} height={13} />} onClick={() => restore(it)}>
                          恢复
                        </Button>
                        <Button size="sm" variant="danger-ghost" icon={<IconTrash width={13} height={13} />} onClick={() => purge(it)}>
                          彻底删除
                        </Button>
                      </span>
                    </div>
                  )
                })}
              </RowList>
            )}
          </>
        )}
      </PageBody>
    </div>
  )
}
