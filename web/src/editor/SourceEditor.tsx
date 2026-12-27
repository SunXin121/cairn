// CodeMirror 6 Markdown Source Editor (`源码` & `分栏预览` modes).
// Features:
// - `@codemirror/lang-markdown` with nested fenced code block highlighting (`codeLanguages`)
// - `--syn-*` CSS-var 0ms light/dark theme (`cairnSyntaxHighlighting` + `cairnEditorChrome`)
// - Line numbers, soft wrap, search keymap, Tab indentation
// - Paste & drop file auto-upload inserting `![name](/files/...)` / `[📎 name](/files/...)`
// - Typing `[[` / `【【` opens `DocLinkPicker` and inserts `[Title](/r/.../d/...)`
// - `< 16ms` initial line scroll & active line reporting for WYSIWYG <-> Source cursor sync

import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { searchKeymap } from '@codemirror/search'
import { EditorState } from '@codemirror/state'
import { drawSelection, EditorView, highlightActiveLine, keymap, lineNumbers, placeholder } from '@codemirror/view'
import { useEffect, useRef, useState } from 'react'
import { api, nodePath, type NodeRef } from '../api'
import { openPopover, toast } from '../components/dialog'
import { IconDoc, IconSearch, IconTable } from '../components/icons'
import { cn } from '../components/ui'
import { uploadWithToast } from './blockConversions'
import { linkLabel } from './docLinks'
import { cairnEditorChrome, cairnSyntaxHighlighting, codeLanguages } from './syntaxTheme'

export interface SourceEditorHandle {
  getMarkdown: () => string
  getActiveLine: () => number
  scrollToLine: (lineNumber: number) => void
  focus: () => void
  isEmpty?: () => boolean
}

function SourceDocLinkPicker({ onPick }: { onPick: (n: NodeRef) => void }) {
  const [q, setQ] = useState('')
  const [list, setList] = useState<NodeRef[]>([])
  const [active, setActive] = useState(0)

  useEffect(() => {
    let alive = true
    const t = window.setTimeout(() => {
      api
        .findNodes(q.trim())
        .then((res) => {
          if (!alive) return
          setList(res)
          setActive(0)
        })
        .catch(() => alive && setList([]))
    }, q ? 100 : 0)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [q])

  return (
    <div className="flex flex-col gap-1.5 p-2">
      <div className="flex h-8.5 items-center gap-2 rounded-lg border border-line bg-surface px-2.5 focus-within:border-accent">
        <IconSearch width={13.5} height={13.5} className="shrink-0 text-ink-4" />
        <input
          autoFocus
          aria-label="搜索文档或表格"
          value={q}
          placeholder="搜索文档或表格…"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !list.length) return
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setActive((i) => (i + 1) % list.length)
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setActive((i) => (i - 1 + list.length) % list.length)
            } else if (e.key === 'Enter') {
              e.preventDefault()
              onPick(list[Math.min(active, list.length - 1)])
            }
          }}
          className="h-full min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-4"
        />
      </div>
      <div className="doc-link-list">
        {list.length === 0 ? (
          <div className="px-2 py-3 text-center text-[12px] text-ink-4">无匹配页面</div>
        ) : (
          list.map((n, i) => (
            <button
              key={n.id}
              type="button"
              className={cn(
                'flex h-8.5 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors',
                i === active ? 'bg-active text-ink' : 'text-ink-2 hover:bg-hover hover:text-ink',
              )}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onPick(n)}
            >
              {n.type === 'table' || n.type === 'record_doc' || n.table_id ? (
                <IconTable width={14} height={14} className="shrink-0 text-ink-3" />
              ) : (
                <IconDoc width={14} height={14} className="shrink-0 text-ink-3" />
              )}
              <span className="min-w-0 flex-1 truncate">{linkLabel(n.title, n.type)}</span>
              <span className="max-w-[38%] shrink-0 truncate text-[11.5px] text-ink-4">{n.repo_name}</span>
            </button>
          ))
        )}
      </div>
    </div>
  )
}

export default function SourceEditor({
  value,
  initialLine = 1,
  onChange,
  onReady,
}: {
  value: string
  initialLine?: number
  onChange?: (getMarkdown: () => string) => void
  onReady?: (handle: SourceEditorHandle) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => {
    const host = hostRef.current!

    const openBracketPicker = (cm: EditorView, bracketFrom: number, typedBrackets: string) => {
      const coords = cm.coordsAtPos(bracketFrom) ?? { left: 120, right: 124, top: 120, bottom: 140 }
      let picked = false
      openPopover(
        coords,
        (close) => (
          <SourceDocLinkPicker
            onPick={(n) => {
              picked = true
              close()
              const mdLink = `[${linkLabel(n.title, n.type)}](${nodePath(n)})`
              cm.dispatch({
                changes: { from: bracketFrom, to: bracketFrom, insert: mdLink },
                selection: { anchor: bracketFrom + mdLink.length },
              })
              cm.focus()
            }}
          />
        ),
        {
          width: 340,
          align: 'left',
          className: 'doc-link-popover',
          onClose: () => {
            if (!picked) {
              cm.dispatch({
                changes: { from: bracketFrom, to: bracketFrom, insert: typedBrackets },
                selection: { anchor: bracketFrom + typedBrackets.length },
              })
            }
            cm.focus()
          },
        },
      )
    }

    const uploadAndInsertFiles = async (cm: EditorView, files: File[], insertPos?: number) => {
      for (const file of files) {
        try {
          const att = await uploadWithToast(file)
          const snippet = file.type.startsWith('image/')
            ? `![${file.name}](${att.url})\n`
            : `[📎 ${att.name}](${att.url})\n`
          const at = insertPos !== undefined ? Math.min(insertPos, cm.state.doc.length) : cm.state.selection.main.head
          cm.dispatch({
            changes: { from: at, to: at, insert: snippet },
            selection: { anchor: at + snippet.length },
          })
        } catch (err: any) {
          toast(err?.message || '上传失败')
        }
      }
    }

    const fileAndBracketHandlers = EditorView.domEventHandlers({
      paste(event, cm) {
        const files = Array.from(event.clipboardData?.files ?? [])
        if (!files.length) return false
        event.preventDefault()
        void uploadAndInsertFiles(cm, files)
        return true
      },
      drop(event, cm) {
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (!files.length) return false
        event.preventDefault()
        const dropPos = cm.posAtCoords({ x: event.clientX, y: event.clientY }) ?? cm.state.selection.main.head
        void uploadAndInsertFiles(cm, files, dropPos)
        return true
      },
    })

    const bracketTrigger = EditorView.inputHandler.of((cm, from, to, text) => {
      if ((text !== '[' && text !== '【') || from !== to || from < 1) return false
      const prev = cm.state.doc.sliceString(from - 1, from)
      if (prev !== '[' && prev !== '【') return false
      const typed = prev + text
      cm.dispatch({ changes: { from: from - 1, to: from, insert: '' } })
      requestAnimationFrame(() => openBracketPicker(cm, from - 1, typed))
      return true
    })

    const getMarkdown = () => viewRef.current?.state.doc.toString() ?? value

    const cm = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: value,
        extensions: [
          cairnEditorChrome,
          cairnSyntaxHighlighting,
          lineNumbers(),
          highlightActiveLine(),
          drawSelection(),
          EditorView.lineWrapping,
          placeholder('输入 Markdown…  [[ 双链'),
          markdown({ codeLanguages }),
          history(),
          bracketTrigger,
          fileAndBracketHandlers,
          keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap, ...searchKeymap]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) {
              onChangeRef.current?.(getMarkdown)
            }
          }),
        ],
      }),
    })

    viewRef.current = cm

    const scrollToLine = (lineNumber: number) => {
      const safeLine = Math.max(1, Math.min(cm.state.doc.lines, lineNumber))
      const lineInfo = cm.state.doc.line(safeLine)
      cm.dispatch({
        selection: { anchor: lineInfo.from },
        effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
      })
    }

    if (initialLine > 1) {
      requestAnimationFrame(() => scrollToLine(initialLine))
    }

    onReady?.({
      getMarkdown,
      getActiveLine: () => {
        const head = cm.state.selection.main.head
        return cm.state.doc.lineAt(head).number
      },
      scrollToLine,
      focus: () => cm.focus(),
      isEmpty: () => {
        const len = cm.state.doc.length
        if (len === 0) return true
        if (len > 128) return false
        return cm.state.doc.sliceString(0, len).trim().length === 0
      },
    })

    return () => {
      viewRef.current = null
      cm.destroy()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div
      ref={hostRef}
      aria-label="Markdown 源码编辑器"
      className="qj-source-editor overflow-hidden rounded-2xl border border-line-subtle bg-surface/75 shadow-2xs transition-colors focus-within:border-line"
    />
  )
}
