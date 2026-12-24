// Line-based delta encoder compatible with internal/server/delta.go.
// An op is either `[startLine, lineCount]` (copying lines from base) or `"inserted text"`.
// Runs in O(N) time so 1 MB document autosaves transmit ~200 bytes instead of 1 MB.

const DELTA_MAX_CANDIDATES = 16
const DELTA_MIN_COPY_BYTES = 16

const encoder = new TextEncoder()

export function utf8ByteLength(s: string): number {
  return encoder.encode(s).byteLength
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
  const a = splitLinesAfter(base)
  const b = splitLinesAfter(target)
  const index = new Map<string, number[]>()
  for (let i = 0; i < a.length; i++) {
    const line = a[i]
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
    flush()
    const prev = ops[ops.length - 1]
    if (Array.isArray(prev) && prev[0] + prev[1] === start) {
      prev[1] += count
      return
    }
    ops.push([start, count])
  }

  let next = -1
  for (let i = 0; i < b.length; ) {
    let bestStart = -1
    let bestLen = 0
    let bestBytes = 0
    const tryAt = (p: number) => {
      if (p < 0 || p >= a.length || a[p] !== b[i]) return
      let n = 0
      let nb = 0
      while (p + n < a.length && i + n < b.length && a[p + n] === b[i + n]) {
        nb += a[p + n].length
        n++
      }
      if (n > bestLen || (n === bestLen && p === next)) {
        bestStart = p
        bestLen = n
        bestBytes = nb
      }
    }
    tryAt(next)
    const cands = index.get(b[i])
    if (cands) {
      for (const p of cands) if (p !== next) tryAt(p)
    }
    if (bestLen > 0 && (bestBytes >= DELTA_MIN_COPY_BYTES || bestStart === next)) {
      addCopy(bestStart, bestLen)
      i += bestLen
      next = bestStart + bestLen
      continue
    }
    ins += b[i]
    i++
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
