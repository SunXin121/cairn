// Pure TypeScript 3-way line-level merge (`merge3`) powered by `diff` (`diffArrays`).
// Enables conflict-free live collaboration in `DocPage.tsx` and `RecordCard` sub-docs:
// - Non-overlapping edits in separate paragraphs/lines merge automatically (`conflict: false`).
// - Identical edits on both sides merge automatically (`conflict: false`).
// - True overlapping conflicting edits on the same hunk return `conflict: true`.

import { diffArrays } from 'diff'

export interface Merge3Result {
  merged: string
  conflict: boolean
}

interface LineEdit {
  /** Inclusive 0-based start index in `baseLines` */
  start: number
  /** Exclusive 0-based end index in `baseLines` */
  end: number
  /** Replacement lines */
  lines: string[]
}

function splitLines(text: string): string[] {
  const norm = text.replace(/\r\n/g, '\n')
  if (norm === '') return []
  return norm.split('\n')
}

function linesEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function computeEdits(baseLines: string[], sideLines: string[]): LineEdit[] {
  const changes = diffArrays(baseLines, sideLines)
  const edits: LineEdit[] = []
  let baseIdx = 0
  let pendingRemoveStart: number | null = null
  let pendingRemoveEnd = 0
  let pendingAdded: string[] = []

  const flush = () => {
    if (pendingRemoveStart !== null || pendingAdded.length > 0) {
      const start = pendingRemoveStart ?? baseIdx
      const end = pendingRemoveStart !== null ? pendingRemoveEnd : baseIdx
      edits.push({ start, end, lines: pendingAdded })
      pendingRemoveStart = null
      pendingRemoveEnd = 0
      pendingAdded = []
    }
  }

  for (const part of changes) {
    if (part.removed) {
      if (pendingRemoveStart === null) pendingRemoveStart = baseIdx
      baseIdx += part.value.length
      pendingRemoveEnd = baseIdx
    } else if (part.added) {
      pendingAdded.push(...part.value)
    } else {
      flush()
      baseIdx += part.value.length
    }
  }
  flush()
  return edits
}

/** True when two edits touch overlapping base lines or both insert at the exact same base offset. */
function editsOverlap(a: LineEdit, b: LineEdit): boolean {
  if (a.start === a.end && b.start === b.end) {
    return a.start === b.start
  }
  if (a.start === a.end) {
    // Pure insertion `a` conflicts if it lands strictly inside `b` or right at `b.start`
    return a.start >= b.start && a.start < b.end
  }
  if (b.start === b.end) {
    return b.start >= a.start && b.start < a.end
  }
  return Math.max(a.start, b.start) < Math.min(a.end, b.end)
}

/** Renders what `edits` (restricted to indices `[fromIdx, toIdx)`) produce over `baseLines[spanStart..spanEnd)`. */
function applyEditSlice(
  baseLines: string[],
  edits: LineEdit[],
  fromIdx: number,
  toIdx: number,
  spanStart: number,
  spanEnd: number,
): string[] {
  const out: string[] = []
  let pos = spanStart
  for (let k = fromIdx; k < toIdx; k++) {
    const e = edits[k]
    if (e.start > pos) out.push(...baseLines.slice(pos, e.start))
    out.push(...e.lines)
    pos = e.end
  }
  if (pos < spanEnd) out.push(...baseLines.slice(pos, spanEnd))
  return out
}

export function merge3(base: string, local: string, remote: string): Merge3Result {
  const normBase = base.replace(/\r\n/g, '\n')
  const normLocal = local.replace(/\r\n/g, '\n')
  const normRemote = remote.replace(/\r\n/g, '\n')

  if (normLocal === normRemote) return { merged: normLocal, conflict: false }
  if (normLocal === normBase) return { merged: normRemote, conflict: false }
  if (normRemote === normBase) return { merged: normLocal, conflict: false }

  const baseLines = splitLines(normBase)
  const localLines = splitLines(normLocal)
  const remoteLines = splitLines(normRemote)

  const localEdits = computeEdits(baseLines, localLines)
  const remoteEdits = computeEdits(baseLines, remoteLines)

  const out: string[] = []
  let conflict = false
  let basePos = 0
  let li = 0
  let ri = 0

  while (li < localEdits.length || ri < remoteEdits.length) {
    const le = li < localEdits.length ? localEdits[li] : null
    const re = ri < remoteEdits.length ? remoteEdits[ri] : null

    if (le && (!re || (!editsOverlap(le, re) && (le.end < re.start || (le.end === re.start && le.start < le.end))))) {
      if (le.start > basePos) out.push(...baseLines.slice(basePos, le.start))
      out.push(...le.lines)
      basePos = le.end
      li++
      continue
    }

    if (re && (!le || (!editsOverlap(le, re) && (re.end < le.start || (re.end === le.start && re.start < re.end))))) {
      if (re.start > basePos) out.push(...baseLines.slice(basePos, re.start))
      out.push(...re.lines)
      basePos = re.end
      ri++
      continue
    }

    // Overlapping edit cluster: expand span until all transitively overlapping edits on both sides are included
    const lStartIdx = li
    const rStartIdx = ri
    let spanStart = Math.min(le!.start, re!.start)
    let spanEnd = Math.max(le!.end, re!.end)
    li++
    ri++

    let grew = true
    while (grew) {
      grew = false
      while (
        li < localEdits.length &&
        (localEdits[li].start < spanEnd || (localEdits[li].start === spanEnd && spanStart === spanEnd))
      ) {
        spanStart = Math.min(spanStart, localEdits[li].start)
        spanEnd = Math.max(spanEnd, localEdits[li].end)
        li++
        grew = true
      }
      while (
        ri < remoteEdits.length &&
        (remoteEdits[ri].start < spanEnd || (remoteEdits[ri].start === spanEnd && spanStart === spanEnd))
      ) {
        spanStart = Math.min(spanStart, remoteEdits[ri].start)
        spanEnd = Math.max(spanEnd, remoteEdits[ri].end)
        ri++
        grew = true
      }
    }

    if (spanStart > basePos) {
      out.push(...baseLines.slice(basePos, spanStart))
    }

    const localChunk = applyEditSlice(baseLines, localEdits, lStartIdx, li, spanStart, spanEnd)
    const remoteChunk = applyEditSlice(baseLines, remoteEdits, rStartIdx, ri, spanStart, spanEnd)

    if (linesEqual(localChunk, remoteChunk)) {
      out.push(...localChunk)
    } else {
      conflict = true
      out.push('<<<<<<< 当前窗口', ...localChunk, '=======', ...remoteChunk, '>>>>>>> 服务器更新')
    }
    basePos = spanEnd
  }

  if (basePos < baseLines.length) {
    out.push(...baseLines.slice(basePos))
  }

  return {
    merged: out.join('\n'),
    conflict,
  }
}
