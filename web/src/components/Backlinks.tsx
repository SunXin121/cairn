import { useEffect, useState, type MouseEvent } from 'react'
import { api, formatTime, nodePath, type Backlink } from '../api'
import { emitAppEvent } from '../events'
import { IconDoc, IconLink, IconTable } from './icons'
import { cn } from './ui'

/** Documents linking to a node (双链); empty while loading or on errors. */
export function useBacklinks(nodeId: string): Backlink[] {
  const [list, setList] = useState<Backlink[]>([])
  useEffect(() => {
    let alive = true
    setList([])
    api.backlinks(nodeId).then(
      (r) => alive && setList(r),
      () => {},
    )
    return () => {
      alive = false
    }
  }, [nodeId])
  return list
}

/**
 * Compact backlink cards with surrounding context snippet. Opening routes through `qj-nav`
 * (or `qj-split-open` on Alt-click / inside secondary split pane).
 */
export function BacklinkList({ list, repoId, onOpen }: { list: Backlink[]; repoId: string; onOpen?: () => void }) {
  const open = (e: MouseEvent, path: string) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return
    e.preventDefault()
    onOpen?.()
    const inSecondary = Boolean((e.target as HTMLElement | null)?.closest?.('[data-split-secondary]'))
    if (e.altKey || inSecondary) emitAppEvent('qj-split-open', path)
    else emitAppEvent('qj-nav', path)
  }
  return (
    <div className="grid gap-2 @xl:grid-cols-2">
      {list.map((b) => {
        const path = nodePath(b)
        const isTableRecord = b.type === 'table' || b.type === 'record_doc' || Boolean(b.table_id)
        return (
          <a
            key={b.id}
            className="group flex flex-col gap-1 rounded-xl border border-line-subtle bg-surface/65 px-3.5 py-2.5 transition-[border-color,background-color,box-shadow] duration-(--dur-fast) hover:border-line hover:bg-hover/70 hover:shadow-2xs"
            href={path}
            onClick={(e) => open(e, path)}
          >
            <div className="flex min-w-0 items-center gap-2 text-[12.5px] font-medium text-ink">
              {isTableRecord ? (
                <IconTable width={13.5} height={13.5} className="shrink-0 text-ink-3 group-hover:text-accent" />
              ) : (
                <IconDoc width={13.5} height={13.5} className="shrink-0 text-ink-3 group-hover:text-accent" />
              )}
              <span className="min-w-0 flex-1 truncate group-hover:text-accent">{b.title.trim() || '无标题文档'}</span>
              {b.repo_id !== repoId && (
                <span className="max-w-24 shrink-0 truncate rounded-full bg-inset px-2 py-0.5 text-[10.5px] font-normal text-ink-3">
                  {b.repo_name}
                </span>
              )}
              <span className="tabular shrink-0 text-[11px] font-normal text-ink-4">{formatTime(b.updated_at)}</span>
            </div>
            {b.snippet && <div className="line-clamp-2 pl-5 text-[11.5px] leading-relaxed text-ink-3">{b.snippet}</div>}
          </a>
        )
      })}
    </div>
  )
}

/** Whisper-quiet backlinks section below a document. */
export default function Backlinks({ nodeId, repoId }: { nodeId: string; repoId: string }) {
  const list = useBacklinks(nodeId)
  if (!list.length) return null
  return (
    <section aria-label="反向链接" className={cn('qj-no-print mt-14 border-t border-line-subtle pt-5')}>
      <div className="mb-2.5 flex items-center gap-1.5 text-[12px] font-medium text-ink-3">
        <IconLink width={13.5} height={13.5} className="text-ink-4" />
        <span className="tabular rounded-full bg-active px-1.5 py-px text-[11px] font-medium text-ink-3">{list.length}</span>
      </div>
      <BacklinkList list={list} repoId={repoId} />
    </section>
  )
}
