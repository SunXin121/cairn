// Line-based delta encoder compatible with internal/server/delta.go.
// An op is either `[startLine, lineCount]` (copying lines from base) or `"inserted text"`.
// Uses zero-allocation UTF-8 length counting and O(1)-allocation common prefix/suffix line
// trimming so small edits inside 1 MB+ (30,000-line) documents allocate ~5 line substrings
// instead of 60,000 and transmit ~200 bytes instead of 1 MB.

const DELTA_MAX_CANDIDATES = 16
const DELTA_MIN_COPY_BYTES = 16

/** Computes exact UTF-8 byte length of `s` with zero Uint8Array heap allocation. */
export function utf8ByteLength(s: string): number {
  let bytes = 0
  const n = s.length
  for (let i = 0; i < n; i++) {
    const code = s.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < n) {
      const low = s.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/** Splits `s` after every `\n`, keeping trailing `\n` on each line (matching Go's `lines(s)`). */
export function splitLinesAfter(s: string): string[] {
  if (s === '') return []
  const out: string[] = []
  let start = 0
  while (start < s.length) {
    const nl = s.indexOf('\n', start)
    if (nl < 0) {
      out.push(s.slice(start))
      break
    }
    out.push(s.slice(start, nl + 1))
    start = nl + 1
  }
  return out
}

export type DeltaOp = [number, number] | string

/** Encodes the delta turning `base` into `target` in the exact JSON format of `internal/server/delta.go`. */
export function makeLineDelta(base: string, target: string): string {
  if (target === '') return '[]'
  if (base === '') return JSON.stringify([target])
  if (base === target) {
    let totalLines = 0
    for (let i = 0; i < base.length; i++) if (base.charCodeAt(i) === 10) totalLines++
    if (base.charCodeAt(base.length - 1) !== 10) totalLines++
    return JSON.stringify([[0, totalLines]])
  }

  // Fast zero-allocation common line-prefix scan: stop at last `\n` before first mismatch.
  const minLen = Math.min(base.length, target.length)
  let prefixChars = 0
  let prefixLines = 0
  let p = 0
  while (p < minLen && base.charCodeAt(p) === target.charCodeAt(p)) {
    if (base.charCodeAt(p) === 10) {
      prefixChars = p + 1
      prefixLines++
    }
    p++
  }

  // Fast zero-allocation common line-suffix scan: only match complete lines starting right after `\n` (or index 0).
  let aEnd = base.length
  let bEnd = target.length
  let suffixLines = 0
  if (aEnd > prefixChars && bEnd > prefixChars) {
    let ai = aEnd - 1
    let bi = bEnd - 1
    // Track whether the end of both strings terminates a line identically; a line inside `splitLinesAfter`
    // begins either at index 0 or immediately after `\n`.
    let candidateA = aEnd
    let candidateB = bEnd
    let candidateLines = 0
    let seenLines = base.charCodeAt(aEnd - 1) === 10 ? 0 : 1
    while (ai >= prefixChars && bi >= prefixChars && base.charCodeAt(ai) === target.charCodeAt(bi)) {
      if (base.charCodeAt(ai) === 10) {
        if (ai + 1 < aEnd) {
          candidateA = ai + 1
          candidateB = bi + 1
          candidateLines = seenLines
        }
        seenLines++
      }
      ai--
      bi--
    }
    if (ai < prefixChars && bi < prefixChars && (prefixChars === 0 || base.charCodeAt(prefixChars - 1) === 10)) {
      // One side's middle is completely empty!
      if (ai < prefixChars && (bi < 0 || target.charCodeAt(bi) === 10)) {
        candidateA = prefixChars
        candidateB = bi + 1
        candidateLines = seenLines
      } else if (bi < prefixChars && (ai < 0 || base.charCodeAt(ai) === 10)) {
        candidateB = prefixChars
        candidateA = ai + 1
        candidateLines = seenLines
      }
    }
    if (candidateLines > 0 && candidateA - aEnd !== 0 && aEnd - candidateA >= DELTA_MIN_COPY_BYTES) {
      aEnd = candidateA
      bEnd = candidateB
      suffixLines = candidateLines
    }
  }

  const aMid = splitLinesAfter(base.slice(prefixChars, aEnd))
  const bMid = splitLinesAfter(target.slice(prefixChars, bEnd))

  const index = new Map<string, number[]>()
  for (let i = 0; i < aMid.length; i++) {
    const line = aMid[i]
    let list = index.get(line)
    if (!list) index.set(line, (list = []))
    if (list.length < DELTA_MAX_CANDIDATES) list.push(i)
  }

  const ops: DeltaOp[] = []
  let ins = ''
  const flush = () => {
    if (ins.length > 0) {
      ops.push(ins)
      ins = ''
    }
  }
  const addCopy = (start: number, count: number) => {
    if (count <= 0) return
    flush()
    const prev = ops[ops.length - 1]
    if (Array.isArray(prev) && prev[0] + prev[1] === start) {
      prev[1] += count
      return
    }
    ops.push([start, count])
  }

  if (prefixLines > 0 && prefixChars >= DELTA_MIN_COPY_BYTES) {
    addCopy(0, prefixLines)
  } else if (prefixLines > 0) {
    ins += base.slice(0, prefixChars)
  }

  let next = 0
  for (let i = 0; i < bMid.length; ) {
    let bestStart = -1
    let bestLen = 0
    let bestBytes = 0
    const tryAt = (cand: number) => {
      if (cand < 0 || cand >= aMid.length || aMid[cand] !== bMid[i]) return
      let n = 0
      let nb = 0
      while (cand + n < aMid.length && i + n < bMid.length && aMid[cand + n] === bMid[i + n]) {
        nb += aMid[cand + n].length
        n++
      }
      if (n > bestLen || (n === bestLen && cand === next)) {
        bestStart = cand
        bestLen = n
        bestBytes = nb
      }
    }
    tryAt(next)
    const cands = index.get(bMid[i])
    if (cands) {
      for (const cand of cands) if (cand !== next) tryAt(cand)
    }
    const prevOp = ops[ops.length - 1]
    const extendsPrevCopy =
      bestStart === next &&
      ins.length === 0 &&
      Array.isArray(prevOp) &&
      prevOp[0] + prevOp[1] === prefixLines + bestStart
    if (bestLen > 0 && (bestBytes >= DELTA_MIN_COPY_BYTES || extendsPrevCopy)) {
      addCopy(prefixLines + bestStart, bestLen)
      i += bestLen
      next = bestStart + bestLen
      continue
    }
    ins += bMid[i]
    i++
  }

  if (suffixLines > 0) {
    addCopy(prefixLines + aMid.length, suffixLines)
  }
  flush()
  return JSON.stringify(ops)
}

/** Reconstructs `target` from `base` and `delta` (for verification and unit tests). */
export function applyLineDelta(base: string, delta: string): string {
  const ops = JSON.parse(delta) as DeltaOp[]
  const a = splitLinesAfter(base)
  const parts: string[] = []
  for (const op of ops) {
    if (typeof op === 'string') {
      parts.push(op)
      continue
    }
    if (!Array.isArray(op) || op.length !== 2 || op[0] < 0 || op[1] < 0 || op[0] + op[1] > a.length) {
      throw new Error('invalid delta')
    }
    for (let k = op[0]; k < op[0] + op[1]; k++) parts.push(a[k])
  }
  return parts.join('')
}
