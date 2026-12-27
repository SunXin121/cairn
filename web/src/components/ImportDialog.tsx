import { AlertTriangle, CheckCircle2, FileArchive, FileText, FileUp, FolderUp } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ApiError, formatSize, getConfig, type TreeNode } from '../api'
import { copyText, Modal, ModalActions, ModalBody, mount, toast } from './dialog'
import { IconCheck, IconCopy } from './icons'
import { Badge, Button, cn, IconButton } from './ui'

// Importing markdown into a knowledge base: files, a folder or a zip (see import.go).

export interface ImportResult {
  docs: number
  attachments: number
  missing: string[]
  first: TreeNode | null
}

interface Entry {
  file: File
  /** relative path, including the chosen folder's name */
  path: string
}

const MD_EXT = /\.(md|markdown|mdown|mkd)$/i
const hidden = (path: string) => path.split('/').some((s) => s.startsWith('.') || s === '__MACOSX')

export const canPickFolder = typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype

/** Files dropped from the desktop, walking into dropped folders. */
export async function droppedEntries(dt: DataTransfer): Promise<{ entries: Entry[]; folder: boolean }> {
  const items = [...dt.items].filter((i) => i.kind === 'file')
  const roots = items.map((i) => i.webkitGetAsEntry?.() ?? null)
  if (!roots.length || roots.some((r) => !r)) {
    return { entries: [...dt.files].map((file) => ({ file, path: file.name })), folder: false }
  }
  const out: Entry[] = []
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej))
      out.push({ file, path: entry.fullPath.replace(/^\/+/, '') })
      return
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader()
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej))
      if (!batch.length) break
      for (const e of batch) if (!e.name.startsWith('.')) await walk(e)
    }
  }
  for (const r of roots) await walk(r!)
  return { entries: out, folder: roots.some((r) => r!.isDirectory) }
}

export const isFileDrag = (dt: DataTransfer | null) => !!dt && [...dt.types].includes('Files')

function ImportDropzoneModal({
  preferFolder,
  onResolve,
}: {
  preferFolder: boolean
  onResolve: (picked: { entries: Entry[]; folder: boolean } | null) => void
}) {
  const [dragging, setDragging] = useState(false)
  const [reading, setReading] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)

  const handleFiles = (files: FileList | null, folder: boolean) => {
    const list = [...(files ?? [])]
    if (!list.length) return
    onResolve({
      entries: list.map((file) => ({ file, path: file.webkitRelativePath || file.name })),
      folder,
    })
  }

  return (
    <Modal title="导入文档" onClose={() => !reading && onResolve(null)} className="sm:max-w-[440px]">
      <ModalBody className="pb-5">
        <div
          role="button"
          tabIndex={0}
          aria-label="拖入文件或点击选择导入文件"
          onClick={() => (preferFolder && canPickFolder ? folderInputRef.current : fileInputRef.current)?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              ;(preferFolder && canPickFolder ? folderInputRef.current : fileInputRef.current)?.click()
            }
          }}
          onDragOver={(e) => {
            if (!isFileDrag(e.dataTransfer)) return
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
            if (!dragging) setDragging(true)
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
          }}
          onDrop={async (e) => {
            if (!isFileDrag(e.dataTransfer)) return
            e.preventDefault()
            setDragging(false)
            setReading(true)
            try {
              const picked = await droppedEntries(e.dataTransfer)
              if (picked.entries.length) onResolve(picked)
              else setReading(false)
            } catch {
              setReading(false)
              toast('读取拖入文件失败')
            }
          }}
          className={cn(
            'group relative flex cursor-pointer flex-col items-center justify-center gap-3.5 rounded-2xl border-2 border-dashed px-6 py-9 text-center outline-none',
            'transition-[border-color,background-color,transform,box-shadow] duration-200 ease-spring',
            dragging
              ? 'scale-[1.01] border-accent bg-accent-softer shadow-[0_0_0_4px_var(--accent-softer)]'
              : 'border-line bg-inset/45 hover:border-accent/60 hover:bg-inset/80 focus-visible:border-accent',
          )}
        >
          <div
            className={cn(
              'grid size-13 place-items-center rounded-2xl border border-line-subtle bg-surface text-accent shadow-sm transition-transform duration-200 ease-spring',
              dragging ? 'scale-110 -translate-y-0.5' : 'group-hover:scale-105',
            )}
          >
            {preferFolder ? <FolderUp width={24} height={24} /> : <FileUp width={24} height={24} />}
          </div>

          <div className="flex flex-col items-center gap-1.5">
            <div className="text-[14px] font-semibold text-ink">
              {reading ? '正在读取文件…' : dragging ? '松开即可导入' : '拖入文件或文件夹'}
            </div>
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              <Badge tone="neutral">
                <FileText width={11} height={11} /> .md
              </Badge>
              <Badge tone="neutral">
                <FileArchive width={11} height={11} /> .zip
              </Badge>
              {canPickFolder && <Badge tone="neutral">目录树与图片</Badge>}
            </div>
          </div>

          <div className="mt-1 flex flex-wrap items-center justify-center gap-2" onClick={(e) => e.stopPropagation()}>
            <Button
              size="sm"
              variant={preferFolder ? 'secondary' : 'primary'}
              icon={<FileUp width={13.5} height={13.5} />}
              disabled={reading}
              onClick={() => fileInputRef.current?.click()}
            >
              选择文件 / ZIP
            </Button>
            {canPickFolder && (
              <Button
                size="sm"
                variant={preferFolder ? 'primary' : 'secondary'}
                icon={<FolderUp width={13.5} height={13.5} />}
                disabled={reading}
                onClick={() => folderInputRef.current?.click()}
              >
                选择文件夹
              </Button>
            )}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept=".md,.markdown,.mdown,.mkd,.zip,text/markdown,application/zip,image/*"
            onChange={(e) => {
              handleFiles(e.target.files, false)
              e.target.value = ''
            }}
          />
          {canPickFolder && (
            <input
              ref={folderInputRef}
              type="file"
              multiple
              hidden
              {...({ webkitdirectory: '' } as Record<string, string>)}
              onChange={(e) => {
                handleFiles(e.target.files, true)
                e.target.value = ''
              }}
            />
          )}
        </div>
      </ModalBody>
    </Modal>
  )
}

/** Opens the tactile dropzone dialog to pick markdown files / zip archives or a whole folder. */
export function pickImport(folder: boolean): Promise<{ entries: Entry[]; folder: boolean } | null> {
  return new Promise((resolve) => {
    mount((close) => (
      <ImportDropzoneModal
        preferFolder={folder}
        onResolve={(picked) => {
          close()
          resolve(picked)
        }}
      />
    ))
  })
}

/**
 * Picks what to send: all markdown, and — from a folder, which may hold anything — only
 * the other files some document mentions by name.
 */
async function selectEntries(entries: Entry[], folder: boolean): Promise<Entry[]> {
  entries = entries.filter((e) => !hidden(e.path))
  if (!folder) return entries
  const md = entries.filter((e) => MD_EXT.test(e.path))
  const text = (await Promise.all(md.map((e) => e.file.text()))).join('\n')
  return entries.filter((e) => {
    if (MD_EXT.test(e.path)) return true
    const name = e.file.name
    return text.includes(name) || text.includes(encodeURIComponent(name)) || text.includes(name.replaceAll(' ', '%20'))
  })
}

function upload(
  repoId: string,
  parentId: string | null,
  entries: Entry[],
  onProgress: (ratio: number) => void,
): Promise<ImportResult> {
  return new Promise((resolve, reject) => {
    const fd = new FormData()
    if (parentId) fd.append('parent_id', parentId)
    for (const e of entries) {
      fd.append('path', e.path)
      fd.append('file', e.file, e.file.name)
    }
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `/api/repos/${repoId}/import`)
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total)
    xhr.upload.onload = () => onProgress(1)
    xhr.onload = () => {
      let data: any = null
      try {
        data = JSON.parse(xhr.responseText)
      } catch {
        /* ignore */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data)
      else reject(new ApiError(xhr.status, data?.error || '导入失败', data))
    }
    xhr.onerror = () => reject(new ApiError(0, '网络错误，导入失败', null))
    xhr.send(fd)
  })
}

type Phase = { kind: 'upload'; ratio: number } | { kind: 'done'; result: ImportResult }

function ImportModal({
  count,
  size,
  run,
  onClose,
}: {
  count: number
  size: number
  run: (set: (p: Phase) => void) => void
  onClose: () => void
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'upload', ratio: 0 })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => run(setPhase), [])
  const busy = phase.kind === 'upload'
  const pct = phase.kind === 'upload' ? Math.round(phase.ratio * 100) : 100

  return (
    <Modal title={busy ? '正在导入' : '导入结果'} onClose={() => !busy && onClose()} className="sm:max-w-[440px]">
      <ModalBody className="flex flex-col gap-3.5">
        {phase.kind === 'upload' ? (
          <div className="flex flex-col gap-3 rounded-xl border border-line-subtle bg-inset/50 p-4">
            <div className="flex items-center justify-between gap-2 text-[12.5px]">
              <span className="font-medium text-ink">{phase.ratio < 1 ? '正在上传文件…' : '正在解析目录与链接…'}</span>
              <span className="tabular font-semibold text-accent">{pct}%</span>
            </div>
            <div
              className="h-2 overflow-hidden rounded-full bg-inset"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
            >
              <div
                className="h-full rounded-full bg-accent transition-[width] duration-200 ease-out"
                style={{ width: `${pct}%` }}
              />
            </div>
            <div className="tabular flex items-center gap-2 text-[11.5px] text-ink-3">
              <span>{count} 个文件</span>
              <span>·</span>
              <span>{formatSize(size)}</span>
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2.5 rounded-xl border border-line-subtle bg-inset/50 px-3.5 py-3">
              <CheckCircle2 width={18} height={18} className="shrink-0 text-success" />
              <span className="text-[13.5px] font-semibold text-ink">{summary(phase.result)}</span>
            </div>

            {phase.result.missing.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-warning">
                    <AlertTriangle width={13.5} height={13.5} />
                    <span>未匹配引用 ({phase.result.missing.length})</span>
                  </span>
                  <IconButton
                    size="sm"
                    label="复制未匹配路径列表"
                    onClick={() => void copyText(phase.result.missing.join('\n'), '已复制路径列表')}
                  >
                    <IconCopy width={13} height={13} />
                  </IconButton>
                </div>
                <ul className="m-0 max-h-48 list-none overflow-auto rounded-xl border border-line-subtle bg-inset/60 p-2.5 font-mono text-[11.5px] break-all text-ink-3">
                  {phase.result.missing.map((m) => (
                    <li key={m} className="rounded px-1.5 py-1 odd:bg-surface/50">
                      {m}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </ModalBody>
      {!busy && (
        <ModalActions>
          <Button variant="primary" autoFocus icon={<IconCheck width={14} height={14} />} onClick={onClose}>
            完成
          </Button>
        </ModalActions>
      )}
    </Modal>
  )
}

function summary(r: ImportResult) {
  const parts = [`已导入 ${r.docs} 篇文档`]
  if (r.attachments) parts.push(`${r.attachments} 个附件`)
  return parts.join('，')
}

/** Uploads the entries, showing progress; resolves with the result (null when nothing was imported). */
export async function runImport(
  repoId: string,
  parentId: string | null,
  picked: { entries: Entry[]; folder: boolean },
): Promise<ImportResult | null> {
  const entries = await selectEntries(picked.entries, picked.folder)
  if (!entries.some((e) => MD_EXT.test(e.path) || /\.zip$/i.test(e.path))) {
    toast('没有找到 Markdown 或 ZIP 文件')
    return null
  }
  const size = entries.reduce((n, e) => n + e.file.size, 0)
  const maxMB = await getConfig()
    .then((c) => c.max_upload_mb)
    .catch(() => 0)
  if (maxMB && size > maxMB * 1024 * 1024) {
    toast(`文件共 ${formatSize(size)}，超过 ${maxMB}MB 限制，请分批导入`, 4000)
    return null
  }
  return new Promise((resolve) => {
    mount((close) => (
      <ImportModal
        count={entries.length}
        size={size}
        onClose={close}
        run={(set) =>
          upload(repoId, parentId, entries, (ratio) => set({ kind: 'upload', ratio }))
            .then((result) => {
              resolve(result)
              if (result.missing.length) set({ kind: 'done', result })
              else {
                close()
                toast(summary(result))
              }
            })
            .catch((e) => {
              close()
              toast(e.message, 4000)
              resolve(null)
            })
        }
      />
    ))
  })
}

/** Convenience entry point: opens the tactile dropzone dialog and immediately imports into `repoId`. */
export async function openImportDialog(
  repoId: string,
  parentId: string | null = null,
  onImported?: (res: ImportResult) => void,
): Promise<ImportResult | null> {
  const picked = await pickImport(false)
  if (!picked) return null
  const res = await runImport(repoId, parentId, picked)
  if (res) onImported?.(res)
  return res
}
