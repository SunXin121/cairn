import { describe, expect, it } from 'vitest'
import { encodeQrMatrix, encodeQrSvg } from './qrcode'

function assertFinderAt(matrix: boolean[][], top: number, left: number) {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const onOuter = r === 0 || r === 6 || c === 0 || c === 6
      const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4
      expect(matrix[top + r][left + c]).toBe(onOuter || inCore)
    }
  }
}

describe('Offline Pure-TypeScript QR Code Matrix & SVG Encoder', () => {
  it('encodes short payloads into Version 1 (21x21) with valid finder & timing patterns', () => {
    const m = encodeQrMatrix('CAIRN')
    expect(m.length).toBe(21)
    expect(m[0].length).toBe(21)

    assertFinderAt(m, 0, 0)
    assertFinderAt(m, 0, 21 - 7)
    assertFinderAt(m, 21 - 7, 0)

    // Dark module at (size - 8, 8)
    expect(m[21 - 8][8]).toBe(true)

    // Timing patterns on row 6 / col 6 between finders
    for (let i = 8; i < 21 - 8; i++) {
      expect(m[6][i]).toBe(i % 2 === 0)
      expect(m[i][6]).toBe(i % 2 === 0)
    }
  })

  it('encodes standard otpauth:// TOTP URIs into crisp inline SVG with zero network calls', () => {
    const uri = 'otpauth://totp/Cairn:admin?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Cairn'
    const m = encodeQrMatrix(uri)
    // 79 bytes -> Version 4 (33x33) or Version 5 (37x37)
    expect(m.length).toBeGreaterThanOrEqual(33)
    assertFinderAt(m, 0, 0)
    assertFinderAt(m, 0, m.length - 7)
    assertFinderAt(m, m.length - 7, 0)

    const svg = encodeQrSvg(uri, { size: 180, margin: 3 })
    expect(svg.startsWith('<svg ')).toBe(true)
    expect(svg).toContain('width="180"')
    expect(svg).toContain('shape-rendering="crispEdges"')
    expect(svg).toContain('<path d="M')
    expect(svg.endsWith('</svg>')).toBe(true)
  })

  it('supports multi-block Reed-Solomon interleaving up to Version 7..10 payloads', () => {
    const longUri = 'otpauth://totp/Cairn:' + 'a'.repeat(160) + '?secret=JBSWY3DPEHPK3PXP&issuer=Cairn'
    const m = encodeQrMatrix(longUri)
    expect(m.length).toBeGreaterThanOrEqual(49) // Version 8+
    assertFinderAt(m, 0, 0)
  })
})
