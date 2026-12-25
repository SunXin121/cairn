// Pure-TypeScript Offline QR Code Matrix & SVG Encoder (ISO/IEC 18004, Byte Mode, ECC Level L, Versions 1–10).
// Zero external dependencies, zero network requests, 100% CSP compliant — TOTP secrets never leave the browser.

interface VersionSpec {
  /** Total data codewords at ECC Level L */
  dataCodewords: number
  /** ECC codewords per block */
  ecPerBlock: number
  /** [numBlocksGroup1, dataPerBlockGroup1, numBlocksGroup2, dataPerBlockGroup2] */
  groups: [number, number, number, number]
  /** Alignment pattern center coordinates */
  align: number[]
}

// ISO/IEC 18004 Table 9 (ECC Level L) & Annex E alignment coordinates for Versions 1..10
const VERSIONS_L: Record<number, VersionSpec> = {
  1: { dataCodewords: 19, ecPerBlock: 7, groups: [1, 19, 0, 0], align: [] },
  2: { dataCodewords: 34, ecPerBlock: 10, groups: [1, 34, 0, 0], align: [6, 18] },
  3: { dataCodewords: 55, ecPerBlock: 15, groups: [1, 55, 0, 0], align: [6, 22] },
  4: { dataCodewords: 80, ecPerBlock: 20, groups: [1, 80, 0, 0], align: [6, 26] },
  5: { dataCodewords: 108, ecPerBlock: 26, groups: [1, 108, 0, 0], align: [6, 30] },
  6: { dataCodewords: 136, ecPerBlock: 18, groups: [2, 68, 0, 0], align: [6, 34] },
  7: { dataCodewords: 156, ecPerBlock: 20, groups: [2, 78, 0, 0], align: [6, 22, 38] },
  8: { dataCodewords: 194, ecPerBlock: 24, groups: [2, 97, 0, 0], align: [6, 24, 42] },
  9: { dataCodewords: 232, ecPerBlock: 30, groups: [2, 116, 0, 0], align: [6, 26, 46] },
  10: { dataCodewords: 274, ecPerBlock: 18, groups: [2, 68, 2, 69], align: [6, 28, 50] },
}

// GF(256) log/exp tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
;(() => {
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
})()

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, degree: number): Uint8Array {
  const gen = rsGeneratorPoly(degree)
  const rem = new Uint8Array(degree)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    rem.copyWithin(0, 1)
    rem[degree - 1] = 0
    for (let j = 0; j < degree; j++) {
      rem[j] ^= gfMul(gen[j + 1], factor)
    }
  }
  return rem
}

function selectVersion(byteLen: number): number {
  for (let v = 1; v <= 10; v++) {
    const countBits = v <= 9 ? 8 : 16
    const overheadBytes = Math.ceil((4 + countBits) / 8)
    if (byteLen + overheadBytes <= VERSIONS_L[v].dataCodewords) return v
  }
  throw new Error(`QR payload too long (${byteLen} bytes, max 271 bytes)`)
}

function buildCodewords(payload: Uint8Array, version: number): Uint8Array {
  const spec = VERSIONS_L[version]
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }

  // Mode indicator: Byte mode (0100)
  pushBits(0b0100, 4)
  pushBits(payload.length, version <= 9 ? 8 : 16)
  for (const b of payload) pushBits(b, 8)

  const totalDataBits = spec.dataCodewords * 8
  const terminator = Math.min(4, totalDataBits - bits.length)
  pushBits(0, terminator)
  while (bits.length % 8 !== 0) bits.push(0)

  const dataBytes = new Uint8Array(spec.dataCodewords)
  const filledBytes = bits.length / 8
  for (let i = 0; i < filledBytes; i++) {
    let b = 0
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k]
    dataBytes[i] = b
  }
  const pads = [0xec, 0x11]
  for (let i = filledBytes; i < spec.dataCodewords; i++) {
    dataBytes[i] = pads[(i - filledBytes) % 2]
  }

  // Split into blocks and compute Reed-Solomon ECC per block
  const [n1, k1, n2, k2] = spec.groups
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (let i = 0; i < n1; i++) {
    const blk = dataBytes.subarray(offset, offset + k1)
    offset += k1
    dataBlocks.push(blk)
    ecBlocks.push(rsRemainder(blk, spec.ecPerBlock))
  }
  for (let i = 0; i < n2; i++) {
    const blk = dataBytes.subarray(offset, offset + k2)
    offset += k2
    dataBlocks.push(blk)
    ecBlocks.push(rsRemainder(blk, spec.ecPerBlock))
  }

  // Interleave data codewords, then ECC codewords
  const out: number[] = []
  const maxDataLen = Math.max(k1, k2)
  for (let col = 0; col < maxDataLen; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) out.push(blk[col])
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const blk of ecBlocks) out.push(blk[col])
  }
  return new Uint8Array(out)
}

function formatBits(eccIndicator: number, mask: number): number {
  const data = ((eccIndicator & 0b11) << 3) | (mask & 0b111)
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function versionBits(version: number): number {
  let rem = version << 12
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12)
  }
  return (version << 12) | rem
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7:
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function penaltyScore(modules: Uint8Array, size: number): number {
  let score = 0
  // Rule 1: 5+ consecutive same-colored modules in rows / cols
  for (let r = 0; r < size; r++) {
    let runLen = 1
    for (let c = 1; c < size; c++) {
      if (modules[r * size + c] === modules[r * size + c - 1]) {
        runLen++
        if (runLen === 5) score += 3
        else if (runLen > 5) score += 1
      } else {
        runLen = 1
      }
    }
  }
  for (let c = 0; c < size; c++) {
    let runLen = 1
    for (let r = 1; r < size; r++) {
      if (modules[r * size + c] === modules[(r - 1) * size + c]) {
        runLen++
        if (runLen === 5) score += 3
        else if (runLen > 5) score += 1
      } else {
        runLen = 1
      }
    }
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r * size + c]
      if (
        v === modules[r * size + c + 1] &&
        v === modules[(r + 1) * size + c] &&
        v === modules[(r + 1) * size + c + 1]
      ) {
        score += 3
      }
    }
  }
  return score
}

/** Encodes a UTF-8 string into a square boolean QR matrix (`true` = dark module). */
export function encodeQrMatrix(text: string): boolean[][] {
  const payload = new TextEncoder().encode(text)
  const version = selectVersion(payload.length)
  const size = version * 4 + 17
  const modules = new Uint8Array(size * size)
  const isFunc = new Uint8Array(size * size)

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    modules[r * size + c] = dark ? 1 : 0
    isFunc[r * size + c] = 1
  }

  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const onRing = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFunc(top + dr, left + dc, inOuter && (onRing || inCore))
      }
    }
  }

  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  // Alignment patterns
  const align = VERSIONS_L[version].align
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) {
        continue
      }
      const cr = align[i]
      const cc = align[j]
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  // Dark module & reserve format info slots
  setFunc(size - 8, 8, true)
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      if (!isFunc[8 * size + i]) setFunc(8, i, false)
      if (!isFunc[i * size + 8]) setFunc(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false)
    if (i < 7) setFunc(size - 1 - i, 8, false)
  }

  // Version info (versions >= 7)
  if (version >= 7) {
    const vBits = versionBits(version)
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunc(b, a, bit)
      setFunc(a, b, bit)
    }
  }

  // Place data + ECC bits in upward/downward 2-col zigzag
  const codewords = buildCodewords(payload, version)
  let bitIdx = 0
  const totalBits = codewords.length * 8
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j++) {
        const c = right - j
        if (isFunc[r * size + c]) continue
        let dark = false
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1
          bitIdx++
        }
        modules[r * size + c] = dark ? 1 : 0
      }
    }
    upward = !upward
  }

  const writeFormatInfo = (buf: Uint8Array, mask: number) => {
    // ECC Level L indicator is 0b01
    const fBits = formatBits(0b01, mask)
    for (let i = 0; i <= 5; i++) buf[8 * size + i] = (fBits >>> (14 - i)) & 1
    buf[8 * size + 7] = (fBits >>> 8) & 1
    buf[8 * size + 8] = (fBits >>> 7) & 1
    buf[7 * size + 8] = (fBits >>> 6) & 1
    for (let i = 9; i < 15; i++) buf[(14 - i) * size + 8] = (fBits >>> (14 - i)) & 1

    for (let i = 0; i < 7; i++) buf[(size - 1 - i) * size + 8] = (fBits >>> (14 - i)) & 1
    for (let i = 7; i < 15; i++) buf[8 * size + (size - 15 + i)] = (fBits >>> (14 - i)) & 1
  }

  // Pick lowest-penalty mask out of 0..7
  let bestMask = 0
  let bestScore = Infinity
  let bestBuf = modules
  for (let m = 0; m < 8; m++) {
    const candidate = new Uint8Array(modules)
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r * size + c] && maskBit(m, r, c)) {
          candidate[r * size + c] ^= 1
        }
      }
    }
    writeFormatInfo(candidate, m)
    const sc = penaltyScore(candidate, size)
    if (sc < bestScore) {
      bestScore = sc
      bestMask = m
      bestBuf = candidate
    }
  }
  void bestMask

  const matrix: boolean[][] = []
  for (let r = 0; r < size; r++) {
    const row: boolean[] = []
    for (let c = 0; c < size; c++) row.push(bestBuf[r * size + c] === 1)
    matrix.push(row)
  }
  return matrix
}

/** Renders a UTF-8 string (such as an `otpauth://` TOTP URI) into a crisp standalone `<svg>` string. */
export function encodeQrSvg(
  text: string,
  opts?: { size?: number; margin?: number; fg?: string; bg?: string },
): string {
  const matrix = encodeQrMatrix(text)
  const n = matrix.length
  const margin = opts?.margin ?? 3
  const dim = n + margin * 2
  const px = opts?.size ?? 192
  const fg = opts?.fg ?? '#191919'
  const bg = opts?.bg ?? '#ffffff'

  const parts: string[] = []
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        parts.push(`M${c + margin} ${r + margin}h1v1h-1z`)
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${px}" height="${px}" shape-rendering="crispEdges" role="img" aria-label="TOTP 二维码"><rect width="${dim}" height="${dim}" fill="${bg}" rx="1.5"/><path d="${parts.join('')}" fill="${fg}"/></svg>`
}
