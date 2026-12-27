import { lazy, Suspense, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, formatSize, formatTime, type Version } from '../api'
import { confirmDialog, toast } from './dialog'
import { IconClose, IconEye, IconHistory, IconRestore, IconSwap } from './icons'
import { cn, EmptyState, IconButton, Loading, Segmented } from './ui'

const Editor = lazy(() => import('../editor/Editor'))
const DiffView = lazy(() => import('./DiffView'))

type Mode = 'preview' | 'prev' | 'current'

const withTitle = (title: string, md: string) => `# ${title.trim() || '无标题文档'}\n\n${md}`

export default function VersionsPanel({
  docId,
  current,
  readOnly = false,
  onClose,
  onRestored,
}: {
  docId: string
  current: { title: string; markdown: string }
  readOnly?: boolean
  onClose: () => void
  onRestored: () => void
}) {
  const [list, setList] = useState<Version[]>([])
  const [selected, setSelected] = useState<Version | null>(null)
  const [prev, setPrev] = useState<Version | null>(null)
  const [mode, setMode] = useState<Mode>('preview')
  const [loading, setLoading] = useState(true)

  const select = async (v: Version, all = list) => {
    const i = all.findIndex((x) => x.id === v.id)
    const [full, before] = await Promise.all([
      api.version(v.id),
      all[i + 1] ? api.version(all[i + 1].id) : Promise.resolve(null),
    ])
    setSelected(full)
    setPrev(before)
  }

  useEffect(() => {
    api
      .versions(docId)
      .then((v) => {
        setList(v)
        if (v[0]) select(v[0], v)
      })
      .catch((e) => toast(e.message))
      .finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('[data-modal]')) {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const restore = async () => {
    if (!selected) return
    if (
      !(await confirmDialog(`恢复到 ${formatTime(selected.created_at)} 的版本？当前内容会先自动保存快照。`, {
        okText: '恢复',
      }))
    )
      return
    await api.restoreVersion(selected.id)
    toast('已恢复版本')
    onRestored()
  }

  let content = null
  if (selected) {
    const md = selected.markdown ?? ''
    if (mode === 'preview') {
      content = (
        <div className="mx-auto w-full max-w-[calc(var(--prose-width)+128px)] px-5 pt-9 pb-[20vh] md:px-16 md:pt-12">
          <h1
            className="mt-0 mb-6 text-[30px] leading-[1.18] font-bold tracking-[-0.028em] text-ink md:text-[40px]"
            style={{ fontFamily: 'var(--prose-font)' }}
          >
            {selected.title || '无标题文档'}
          </h1>
          <Suspense fallback={null}>
            <Editor key={selected.id} value={md} readonly />
          </Suspense>
        </div>
      )
    } else if (mode === 'prev' && !prev) {
      content = <EmptyState icon={<IconHistory />} title="最早快照" />
    } else {
      const [oldText, newText, oldLabel, newLabel] =
        mode === 'prev'
          ? [
              withTitle(prev!.title, prev!.markdown ?? ''),
              withTitle(selected.title, md),
              formatTime(prev!.created_at),
              formatTime(selected.created_at),
            ]
          : [
              withTitle(selected.title, md),
              withTitle(current.title, current.markdown),
              formatTime(selected.created_at),
              '当前',
            ]
      content = (
        <Suspense fallback={<Loading />}>
          <DiffView oldText={oldText} newText={newText} oldLabel={oldLabel} newLabel={newLabel} />
        </Suspense>
      )
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[195] flex animate-fade flex-col bg-editor" role="dialog" aria-modal="true" aria-label="历史版本">
      <header className="sticky top-0 z-20 flex h-[calc(var(--header-h)+var(--safe-t))] shrink-0 items-center gap-2 border-b border-line-subtle bg-(--glass-bg,color-mix(in_oklab,var(--bg-editor)_84%,transparent)) px-3 pt-(--safe-t) backdrop-blur-xl md:px-4">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-inset px-2.5 py-1 text-[11.5px] font-medium text-ink-3">
          <IconHistory width={13.5} height={13.5} />
          <span className="tabular">{list.length}</span>
        </span>

        <Segmented<Mode>
          size="sm"
          label="对比视图切换"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'preview', icon: <IconEye width={13.5} height={13.5} />, title: '预览此版本' },
            { value: 'prev', icon: <IconHistory width={13.5} height={13.5} />, title: '对比上一版本' },
            { value: 'current', icon: <IconSwap width={13.5} height={13.5} />, title: '对比当前内容' },
          ]}
        />

        <span className="flex-1" />

        {!readOnly && (
          <IconButton
            tooltipSide="bottom"
            variant="primary"
            label="恢复到此版本"
            disabled={!selected}
            onClick={() => void restore()}
          >
            <IconRestore width={15} height={15} />
          </IconButton>
        )}
        <IconButton tooltipSide="bottom" label="关闭历史版本 (Esc)" onClick={onClose}>
          <IconClose width={16} height={16} />
        </IconButton>
      </header>

      <div className="flex min-h-0 flex-1 max-md:flex-col">
        <aside
          aria-label="版本快照列表"
          className="no-scrollbar shrink-0 overflow-y-auto border-line-subtle bg-sunken/70 p-2 max-md:flex max-md:gap-1.5 max-md:overflow-x-auto max-md:border-b md:w-56 md:border-r"
        >
          {loading && <Loading className="py-10" />}
          {!loading && list.length === 0 && (
            <div className="px-3 py-8 text-center text-[12px] text-ink-4">暂无快照</div>
          )}
          {list.map((v) => {
            const on = selected?.id === v.id
            return (
              <button
                key={v.id}
                type="button"
                className={cn(
                  'mb-1 flex h-9.5 w-full shrink-0 items-center justify-between gap-2 rounded-xl px-2.5 text-[12px] transition-colors duration-(--dur-fast) max-md:mb-0 max-md:h-11 max-md:w-auto max-md:flex-col max-md:justify-center max-md:gap-0.5',
                  on ? 'bg-surface font-medium text-ink shadow-2xs ring-1 ring-line-subtle' : 'text-ink-2 hover:bg-hover hover:text-ink',
                )}
                onClick={() => void select(v)}
              >
                <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <span className={cn('size-1.5 rounded-full', on ? 'bg-accent' : 'bg-line-strong')} />
                  <span>{formatTime(v.created_at)}</span>
                </span>
                <small className="tabular text-[10.5px] font-normal text-ink-4">{formatSize(v.size)}</small>
              </button>
            )
          })}
        </aside>
        <div className="min-w-0 flex-1 overflow-y-auto">{content}</div>
      </div>
    </div>,
    document.body,
  )
}
