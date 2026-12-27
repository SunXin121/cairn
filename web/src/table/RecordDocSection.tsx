// Embedded full-featured Markdown Document workspace for a Bitable record (`bt_records.doc_id`).
// Supports:
// - Zero-friction lazy initialization (`POST /api/tables/{id}/records/{rid}/doc`) on first click
// - Full Cairn Editor v2 (WYSIWYG `/slash`, Mermaid, Excalidraw, draw.io, images, MediaLightbox, `[[` links)
// - CodeMirror 6 Markdown Source Mode switcher with `< 16ms` line sync
// - Line-Delta autosave + live `/api/events` SSE `doc.updated` 3-way `merge3` auto-merge
// - Backlinks section & read-only Public Share (`shareToken`) rendering

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, formatTime, shareApi, type Doc } from '../api'
import { toast } from '../components/dialog'
import { IconCode, IconDoc, IconDocPlus, IconEdit } from '../components/icons'
import { Button, cn, Segmented, Spinner } from '../components/ui'
import { makeLineDelta, utf8ByteLength } from '../delta'
import type { EditorHandle } from '../editor/Editor'
import {
  blockIndexForSourceLine,
  extractBlockLineOffsets,
  sourceLineForBlockIndex,
} from '../editor/lineSync'
import type { SourceEditorHandle } from '../editor/SourceEditor'
import { merge3 } from '../sync/diff3'
import { onDocUpdated } from '../sync/realtime'

const Editor = lazy(() => import('../editor/Editor'))
const SourceEditor = lazy(() => import('../editor/SourceEditor'))
const ShareMarkdownView = lazy(() => import('../components/ShareMarkdownView'))
const Backlinks = lazy(() => import('../components/Backlinks'))

type DocSyncStatus = 'saved' | 'dirty' | 'saving' | 'error' | 'conflict'

export default function RecordDocSection({
  tableId,
  repoId,
  recordId,
  recordTitle,
  docId,
  readOnly,
  shareToken,
  onDocInitialized,
}: {
  tableId: string
  repoId?: string
  recordId: string
  recordTitle: string
  docId?: string
  readOnly: boolean
  shareToken?: string
  onDocInitialized: (docId: string) => void
}) {
  const [doc, setDoc] = useState<Doc | { id: string; title: string; markdown: string; content_updated_at: number } | null>(null)
  const [loading, setLoading] = useState(Boolean(docId))
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const [mode, setMode] = useState<'wysiwyg' | 'source'>('wysiwyg')
  const [syncBlockIdx, setSyncBlockIdx] = useState(0)
  const [syncLine, setSyncLine] = useState(1)
  const [status, setStatusState] = useState<DocSyncStatus>('saved')
  const [savedAt, setSavedAt] = useState(0)
  const [mountKey, setMountKey] = useState(0)
  const [autoFocusNext, setAutoFocusNext] = useState(false)

  const statusRef = useRef<DocSyncStatus>('saved')
  const setStatus = useCallback((s: DocSyncStatus) => {
    statusRef.current = s
    setStatusState(s)
  }, [])

  const editorRef = useRef<EditorHandle | null>(null)
  const sourceRef = useRef<SourceEditorHandle | null>(null)
  const sectionRef = useRef<HTMLElement>(null)
  const mdRef = useRef('')
  const getMdRef = useRef<() => string>(() => mdRef.current)
  const savedMdRef = useRef('')
  const baseRef = useRef(0)
  const dirtyRef = useRef(false)
  const savingRef = useRef<Promise<void> | null>(null)
  const timerRef = useRef(0)
  const activeDocIdRef = useRef<string | undefined>(docId)
  activeDocIdRef.current = docId
  const recordTitleRef = useRef(recordTitle)
  recordTitleRef.current = recordTitle

  const save = useCallback(
    async (opts: { force?: boolean } = {}) => {
      const targetDocId = activeDocIdRef.current
      if (!targetDocId || readOnly || shareToken) return
      while (savingRef.current) await savingRef.current
      if (statusRef.current === 'conflict' && !opts.force) return
      if (!dirtyRef.current && !opts.force) return
      clearTimeout(timerRef.current)
      dirtyRef.current = false

      const markdown = (mdRef.current = getMdRef.current())
      const title = recordTitleRef.current.trim() || '未命名记录'
      if (markdown === savedMdRef.current && !opts.force) {
        setStatus('saved')
        return
      }
      setStatus('saving')

      const send = async () => {
        if (!opts.force && baseRef.current > 0 && savedMdRef.current.length >= 4096 && markdown !== savedMdRef.current) {
          const delta = makeLineDelta(savedMdRef.current, markdown)
          if (delta.length < markdown.length * 0.5) {
            try {
              return await api.saveDoc(targetDocId, {
                delta,
                delta_base_len: utf8ByteLength(savedMdRef.current),
                delta_target_len: utf8ByteLength(markdown),
                title,
                base_updated_at: baseRef.current,
              })
            } catch (e) {
              if (!(e instanceof ApiError && e.status === 412)) throw e
            }
          }
        }
        return api.saveDoc(targetDocId, {
          markdown,
          title,
          base_updated_at: baseRef.current,
          force: opts.force,
        })
      }

      const p = send()
        .then((res) => {
          savedMdRef.current = markdown
          baseRef.current = res.updated_at
          setSavedAt(res.updated_at)
          setStatus(dirtyRef.current ? 'dirty' : 'saved')
        })
        .catch(async (e) => {
          dirtyRef.current = true
          if (e instanceof ApiError && e.status === 409) {
            try {
              const remote = await api.doc(targetDocId)
              const m = merge3(savedMdRef.current, getMdRef.current(), remote.markdown)
              if (!m.conflict) {
                savedMdRef.current = remote.markdown
                baseRef.current = remote.content_updated_at
                mdRef.current = m.merged
                getMdRef.current = () => m.merged
                setMountKey((k) => k + 1)
                dirtyRef.current = m.merged !== remote.markdown
                toast('已自动合并记录文档更新')
                if (dirtyRef.current) {
                  timerRef.current = window.setTimeout(() => void save(), 150)
                } else {
                  setStatus('saved')
                }
                return
              }
            } catch {
              /* fall through */
            }
            setStatus('conflict')
          } else {
            setStatus('error')
            timerRef.current = window.setTimeout(() => void save(), 4000)
          }
        })
        .finally(() => {
          savingRef.current = null
        })

      savingRef.current = p
      await p
    },
    [readOnly, shareToken, setStatus],
  )

  const scheduleSave = useCallback(() => {
    dirtyRef.current = true
    if (statusRef.current === 'conflict') return
    setStatus('dirty')
    clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      if (statusRef.current !== 'conflict') void save()
    }, 900)
  }, [save, setStatus])

  // Load record sub-document whenever `docId` changes
  useEffect(() => {
    if (!docId) {
      setDoc(null)
      setLoading(false)
      setError('')
      return
    }
    let alive = true
    setLoading(true)
    setError('')

    const fetchPromise = shareToken
      ? shareApi.doc(shareToken, docId).then((d) => ({
          id: d.id,
          title: d.title,
          markdown: d.markdown,
          content_updated_at: d.updated_at,
        }))
      : api.doc(docId)

    fetchPromise
      .then((d) => {
        if (!alive) return
        setDoc(d)
        mdRef.current = d.markdown
        getMdRef.current = () => d.markdown
        savedMdRef.current = d.markdown
        baseRef.current = d.content_updated_at
        dirtyRef.current = false
        setSavedAt(d.content_updated_at)
        setStatus('saved')
        setMountKey((k) => k + 1)
      })
      .catch((e: any) => {
        if (alive) setError(e.message || '加载记录文档失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })

    return () => {
      alive = false
      clearTimeout(timerRef.current)
      if (dirtyRef.current && statusRef.current !== 'conflict' && !readOnly && !shareToken) {
        const latestMd = getMdRef.current()
        if (latestMd !== savedMdRef.current) {
          void api.saveDoc(docId, {
            markdown: latestMd,
            title: recordTitleRef.current.trim() || '未命名记录',
            base_updated_at: baseRef.current,
          })
        }
      }
    }
  }, [docId, shareToken, readOnly, setStatus])

  // Auto-focus newly initialized record document editor
  useEffect(() => {
    if (!autoFocusNext || !doc || loading) return
    setAutoFocusNext(false)
    requestAnimationFrame(() => {
      const pm = sectionRef.current?.querySelector<HTMLElement>('.ProseMirror')
      pm?.focus()
    })
  }, [autoFocusNext, doc, loading])

  // Live SSE `doc.updated` 3-way merge for record sub-document
  useEffect(() => {
    if (!docId || readOnly || shareToken) return
    return onDocUpdated(async (ev) => {
      if (ev.doc_id !== docId) return
      if (ev.updated_at && ev.updated_at <= baseRef.current && !dirtyRef.current) return
      while (savingRef.current) await savingRef.current
      try {
        const remote = await api.doc(docId)
        if (activeDocIdRef.current !== docId) return
        if (!dirtyRef.current) {
          if (remote.markdown === savedMdRef.current) {
            baseRef.current = remote.content_updated_at
            return
          }
          setDoc(remote)
          mdRef.current = remote.markdown
          getMdRef.current = () => remote.markdown
          savedMdRef.current = remote.markdown
          baseRef.current = remote.content_updated_at
          setSavedAt(remote.content_updated_at)
          setMountKey((k) => k + 1)
          return
        }
        const localNow = getMdRef.current()
        const m = merge3(savedMdRef.current, localNow, remote.markdown)
        if (!m.conflict) {
          savedMdRef.current = remote.markdown
          baseRef.current = remote.content_updated_at
          mdRef.current = m.merged
          getMdRef.current = () => m.merged
          if (m.merged !== localNow) setMountKey((k) => k + 1)
          dirtyRef.current = m.merged !== remote.markdown
          toast('已自动合并记录文档更新')
          if (dirtyRef.current) void save()
          else setStatus('saved')
        } else {
          setStatus('conflict')
        }
      } catch {
        /* ignore */
      }
    })
  }, [docId, readOnly, shareToken, save, setStatus])

  const switchMode = (nextMode: 'wysiwyg' | 'source') => {
    if (nextMode === mode) return
    const cur = getMdRef.current()
    mdRef.current = cur
    getMdRef.current = () => cur
    const offsets = extractBlockLineOffsets(cur)
    if (mode === 'wysiwyg' && nextMode === 'source') {
      const bIdx = editorRef.current?.getActiveBlockIndex() ?? 0
      setSyncBlockIdx(bIdx)
      setSyncLine(sourceLineForBlockIndex(offsets, bIdx))
      editorRef.current = null
    } else {
      const line = sourceRef.current?.getActiveLine() ?? syncLine
      setSyncLine(line)
      setSyncBlockIdx(blockIndexForSourceLine(offsets, line))
      sourceRef.current = null
    }
    setMode(nextMode)
  }

  const initNow = async () => {
    if (creating || readOnly) return
    setCreating(true)
    try {
      const created = await api.initRecordDoc(tableId, recordId)
      setDoc(created)
      mdRef.current = created.markdown
      getMdRef.current = () => created.markdown
      savedMdRef.current = created.markdown
      baseRef.current = created.content_updated_at
      setSavedAt(created.content_updated_at)
      setAutoFocusNext(true)
      onDocInitialized(created.id)
    } catch (e: any) {
      toast(e.message || '初始化记录文档失败')
    } finally {
      setCreating(false)
    }
  }

  if (readOnly && !docId) return null

  return (
    <section ref={sectionRef} className="bt-record-doc" aria-label="记录详细文档">
      <div className="bt-record-doc-head">
        <div className="bt-record-doc-title">
          <IconDoc width={14} height={14} />
          <span>记录正文</span>
          {docId && !readOnly && (
            <span
              className={cn(
                'ml-1.5 text-[11.5px] font-normal',
                status === 'conflict' || status === 'error' ? 'text-danger' : 'text-ink-4',
              )}
            >
              {status === 'saving'
                ? '保存中…'
                : status === 'dirty'
                  ? '编辑中…'
                  : status === 'conflict'
                    ? '存在冲突'
                    : status === 'error'
                      ? '保存失败，重试中'
                      : savedAt
                        ? `已保存 · ${formatTime(savedAt)}`
                        : '已保存'}
            </span>
          )}
        </div>
        {docId && !readOnly && doc && (
          <Segmented<'wysiwyg' | 'source'>
            size="sm"
            label="正文编辑模式"
            value={mode}
            onChange={switchMode}
            options={[
              { value: 'wysiwyg', icon: <IconEdit width={13.5} height={13.5} />, title: '所见即所得编辑' },
              { value: 'source', icon: <IconCode width={13.5} height={13.5} />, title: 'Markdown 源码' },
            ]}
          />
        )}
      </div>

      {status === 'conflict' && docId && !readOnly && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[12px]">
          <span className="mr-auto text-ink">外部修改与当前行冲突：</span>
          <Button
            size="sm"
            onClick={async () => {
              const latest = await api.doc(docId)
              setDoc(latest)
              mdRef.current = latest.markdown
              getMdRef.current = () => latest.markdown
              savedMdRef.current = latest.markdown
              baseRef.current = latest.content_updated_at
              dirtyRef.current = false
              setStatus('saved')
              setMountKey((k) => k + 1)
            }}
          >
            加载服务器最新
          </Button>
          <Button size="sm" variant="danger" onClick={() => void save({ force: true })}>
            用当前内容覆盖
          </Button>
        </div>
      )}

      {!docId ? (
        <button
          type="button"
          disabled={creating}
          onClick={initNow}
          className="bt-record-doc-placeholder"
        >
          {creating ? (
            <span className="inline-flex items-center gap-2 text-ink-3">
              <Spinner size={14} /> 正在创建记录文档…
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2">
              <IconDocPlus width={15} height={15} className="text-accent" />
              添加记录正文…
            </span>
          )}
        </button>
      ) : loading ? (
        <div className="flex items-center gap-2 py-8 text-[12.5px] text-ink-3">
          <Spinner size={15} /> 加载记录文档中…
        </div>
      ) : error ? (
        <div className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2.5 text-[12.5px] text-danger">{error}</div>
      ) : !doc ? null : readOnly || shareToken ? (
        <div className="bt-record-doc-surface">
          <Suspense fallback={<div className="flex items-center gap-2 py-6 text-[12.5px] text-ink-3"><Spinner size={15} /> 加载预览中…</div>}>
            <ShareMarkdownView key={doc.id + ':' + mountKey} markdown={doc.markdown} shareToken={shareToken} />
          </Suspense>
        </div>
      ) : mode === 'wysiwyg' ? (
        <div className="bt-record-doc-surface">
          <Suspense fallback={<div className="flex items-center gap-2 py-6 text-[12.5px] text-ink-3"><Spinner size={15} /> 加载编辑器中…</div>}>
            <Editor
              key={doc.id + ':wysiwyg:' + mountKey}
              value={mdRef.current}
              initialBlockIndex={syncBlockIdx}
              compact
              onChange={(get) => {
                getMdRef.current = get
                scheduleSave()
              }}
              onReady={(h) => {
                editorRef.current = h
                getMdRef.current = h.getMarkdown
              }}
            />
            {repoId && <Backlinks nodeId={doc.id} repoId={repoId} />}
          </Suspense>
        </div>
      ) : (
        <div className="bt-record-doc-surface">
          <Suspense fallback={<div className="flex items-center gap-2 py-6 text-[12.5px] text-ink-3"><Spinner size={15} /> 加载源码编辑器中…</div>}>
            <SourceEditor
              key={doc.id + ':source:' + mountKey}
              value={mdRef.current}
              initialLine={syncLine}
              onChange={(get) => {
                getMdRef.current = get
                scheduleSave()
              }}
              onReady={(h) => {
                sourceRef.current = h
                getMdRef.current = h.getMarkdown
              }}
            />
            {repoId && <Backlinks nodeId={doc.id} repoId={repoId} />}
          </Suspense>
        </div>
      )}
    </section>
  )
}
