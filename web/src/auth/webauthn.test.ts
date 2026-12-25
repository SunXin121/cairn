import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api'
import {
  base64UrlToUint8Array,
  bufferToBase64Url,
  describeUserAgent,
  extractAuthDataFromAttestation,
} from './webauthn'

describe('WebAuthn Base64URL Helpers, CBOR Attestation Fallback & Auth/Backup API Contracts', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('round-trips arbitrary binary ArrayBuffers through RFC 4648 Base64URL without padding', () => {
    for (const len of [1, 2, 3, 16, 32, 33, 65]) {
      const raw = new Uint8Array(len)
      for (let i = 0; i < len; i++) raw[i] = (i * 73 + 251) & 0xff
      const encoded = bufferToBase64Url(raw)
      expect(encoded).not.toMatch(/[+/=]/)
      const decoded = base64UrlToUint8Array(encoded)
      expect(Array.from(decoded)).toEqual(Array.from(raw))
    }
  })

  it('extracts authenticatorData bytes from a CBOR attestationObject buffer', () => {
    const authData = new Uint8Array(37)
    for (let i = 0; i < 37; i++) authData[i] = i + 1
    // Synthetic CBOR map: { "fmt": "none", "authData": h'<37 bytes>' }
    const cbor = new Uint8Array([
      0xa2,
      0x63, 0x66, 0x6d, 0x74, // "fmt"
      0x64, 0x6e, 0x6f, 0x6e, 0x65, // "none"
      0x68, 0x61, 0x75, 0x74, 0x68, 0x44, 0x61, 0x74, 0x61, // "authData"
      0x58, 37, // byte string (major 2, info 24 -> 1-byte length 37)
      ...authData,
    ])
    const extracted = extractAuthDataFromAttestation(cbor)
    expect(Array.from(extracted)).toEqual(Array.from(authData))
  })

  it('formats User-Agent strings into concise Browser · OS labels', () => {
    expect(
      describeUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      ),
    ).toBe('Edge · Windows')
    expect(
      describeUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15'),
    ).toBe('Safari · macOS')
    expect(describeUserAgent('')).toBe('未知设备')
  })

  it('handles 202 Accepted totp_required login step and backup config target normalization', async () => {
    const loginPayloads: any[] = []
    const passkeyPayloads: any[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/auth/login') {
          const body = JSON.parse(String(init?.body ?? '{}'))
          loginPayloads.push(body)
          if (!body.totp_code) {
            return {
              ok: true,
              status: 202,
              statusText: 'Accepted',
              text: async () => JSON.stringify({ totp_required: true }),
            }
          }
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => JSON.stringify({ ok: true }),
          }
        }
        if (url === '/api/auth/passkeys/login/begin') {
          passkeyPayloads.push(JSON.parse(String(init?.body ?? '{}')))
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => JSON.stringify({ challenge: 'YWJj' }),
          }
        }
        if (url === '/api/backup/config') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () =>
              JSON.stringify({
                enabled: false,
                target: 's3',
                retain_count: 14,
                has_s3_secret: true,
              }),
          }
        }
        throw new Error('unexpected url ' + url)
      }),
    )

    const step1 = await api.login('admin', 'correct-pw')
    expect(step1.totp_required).toBe(true)
    expect(loginPayloads[0]).toEqual({ username: 'admin', password: 'correct-pw' })

    const step2 = await api.login('admin', 'correct-pw', '123456')
    expect(step2.ok).toBe(true)
    expect(loginPayloads[1]).toEqual({ username: 'admin', password: 'correct-pw', totp_code: '123456' })

    await api.passkeyLoginBegin()
    await api.passkeyLoginBegin('alice')
    expect(passkeyPayloads).toEqual([{}, { username: 'alice' }])

    const bcfg = await api.backupConfig()
    expect(bcfg.target).toBe('off')
    expect(bcfg.has_s3_secret).toBe(true)
  })
})
