// WebAuthn Passkey (FIDO2) browser helpers + Base64URL <-> ArrayBuffer conversion + UA formatter.

import { api, type UserInfo } from '../api'

export function bufferToBase64Url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function base64UrlToUint8Array(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4)
  const binary = atob(padded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

export function isPasskeySupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential === 'function' &&
    Boolean(navigator.credentials && typeof navigator.credentials.create === 'function')
  )
}

/**
 * Minimal CBOR map scanner to extract `"authData"` bytes from `attestationObject`
 * in case an older browser lacks `AuthenticatorAttestationResponse.getAuthenticatorData()`.
 */
export function extractAuthDataFromAttestation(attestationObject: ArrayBuffer | Uint8Array): Uint8Array {
  const bytes = attestationObject instanceof Uint8Array ? attestationObject : new Uint8Array(attestationObject)
  // Look for CBOR text string "authData" (0x68 = major 3 length 8, followed by ASCII "authData")
  const marker = [0x68, 0x61, 0x75, 0x74, 0x68, 0x44, 0x61, 0x74, 0x61]
  for (let i = 0; i <= bytes.length - marker.length - 2; i++) {
    let match = true
    for (let k = 0; k < marker.length; k++) {
      if (bytes[i + k] !== marker[k]) {
        match = false
        break
      }
    }
    if (!match) continue
    let pos = i + marker.length
    const head = bytes[pos++]
    const major = head >>> 5
    const info = head & 0x1f
    if (major !== 2) continue // must be CBOR byte string
    let len = 0
    if (info < 24) len = info
    else if (info === 24) len = bytes[pos++]
    else if (info === 25) {
      len = (bytes[pos] << 8) | bytes[pos + 1]
      pos += 2
    } else if (info === 26) {
      len = ((bytes[pos] << 24) >>> 0) + (bytes[pos + 1] << 16) + (bytes[pos + 2] << 8) + bytes[pos + 3]
      pos += 4
    }
    if (len > 0 && pos + len <= bytes.length) {
      return bytes.slice(pos, pos + len)
    }
  }
  throw new Error('无法从认证器响应中解析 authenticatorData')
}

export async function registerPasskey(name: string): Promise<void> {
  if (!isPasskeySupported()) {
    throw new Error('当前浏览器环境不支持 WebAuthn Passkey（需 HTTPS 或 localhost）')
  }
  const rawOpts = await api.passkeyRegisterBegin()
  const opts = (rawOpts as any)?.publicKey ?? rawOpts

  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: base64UrlToUint8Array(opts.challenge) as BufferSource,
    rp: opts.rp,
    user: {
      id: base64UrlToUint8Array(opts.user.id) as BufferSource,
      name: opts.user.name,
      displayName: opts.user.displayName || opts.user.name,
    },
    pubKeyCredParams: opts.pubKeyCredParams ?? [
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -8 },
      { type: 'public-key', alg: -257 },
    ],
    timeout: opts.timeout ?? 60_000,
    attestation: 'none',
    authenticatorSelection: opts.authenticatorSelection ?? {
      residentKey: 'preferred',
      userVerification: 'preferred',
    },
    excludeCredentials: (opts.excludeCredentials ?? []).map((c: any) => ({
      type: 'public-key' as const,
      id: base64UrlToUint8Array(c.id) as BufferSource,
      ...(Array.isArray(c.transports) && c.transports.length ? { transports: c.transports } : {}),
    })),
  }

  let cred: PublicKeyCredential | null
  try {
    cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null
  } catch (e: any) {
    if (e?.name === 'NotAllowedError') throw new Error('已取消或超时未完成 Passkey 验证', { cause: e })
    if (e?.name === 'InvalidStateError') throw new Error('该设备已注册过 Passkey', { cause: e })
    throw new Error(e?.message || '浏览器创建 Passkey 失败', { cause: e })
  }
  if (!cred) throw new Error('未获取到 Passkey 凭据')

  const resp = cred.response as AuthenticatorAttestationResponse
  const spki = typeof resp.getPublicKey === 'function' ? resp.getPublicKey() : null
  if (!spki) {
    throw new Error('当前浏览器未返回标准 SPKI 公钥，请使用现代 Chrome / Edge / Safari 浏览器重试')
  }
  const alg = typeof resp.getPublicKeyAlgorithm === 'function' ? resp.getPublicKeyAlgorithm() : -7
  const authData =
    typeof resp.getAuthenticatorData === 'function'
      ? resp.getAuthenticatorData()
      : extractAuthDataFromAttestation(resp.attestationObject)
  const transports = typeof resp.getTransports === 'function' ? resp.getTransports() : []

  await api.passkeyRegisterFinish({
    name: name.trim() || defaultDeviceName(),
    credential_id: bufferToBase64Url(cred.rawId),
    public_key_spki: bufferToBase64Url(spki),
    alg,
    client_data_json: bufferToBase64Url(resp.clientDataJSON),
    authenticator_data: bufferToBase64Url(authData),
    transports,
  })
}

export async function loginWithPasskey(username?: string): Promise<UserInfo | undefined> {
  if (!isPasskeySupported()) {
    throw new Error('当前浏览器环境不支持 WebAuthn Passkey')
  }
  const trimmed = username?.trim()
  const rawOpts = await api.passkeyLoginBegin(trimmed || undefined)
  const opts = (rawOpts as any)?.publicKey ?? rawOpts

  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: base64UrlToUint8Array(opts.challenge) as BufferSource,
    ...(opts.rpId ? { rpId: opts.rpId } : {}),
    timeout: opts.timeout ?? 60_000,
    userVerification: 'preferred',
    allowCredentials: (opts.allowCredentials ?? []).map((c: any) => ({
      type: 'public-key' as const,
      id: base64UrlToUint8Array(c.id) as BufferSource,
      ...(Array.isArray(c.transports) && c.transports.length ? { transports: c.transports } : {}),
    })),
  }

  let cred: PublicKeyCredential | null
  try {
    cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null
  } catch (e: any) {
    if (e?.name === 'NotAllowedError') throw new Error('已取消 Passkey 验证', { cause: e })
    throw new Error(e?.message || 'Passkey 验证失败', { cause: e })
  }
  if (!cred) throw new Error('未获取到 Passkey 签名')

  const resp = cred.response as AuthenticatorAssertionResponse
  const res = await api.passkeyLoginFinish({
    credential_id: bufferToBase64Url(cred.rawId),
    authenticator_data: bufferToBase64Url(resp.authenticatorData),
    client_data_json: bufferToBase64Url(resp.clientDataJSON),
    signature: bufferToBase64Url(resp.signature),
  })
  return res?.user
}

export function defaultDeviceName(): string {
  if (typeof navigator === 'undefined') return '我的设备'
  return describeUserAgent(navigator.userAgent)
}

/** Converts a raw HTTP User-Agent string into a concise human-readable `Browser · OS` label. */
export function describeUserAgent(ua: string): string {
  if (!ua || !ua.trim()) return '未知设备'
  let browser = '浏览器'
  if (/Edg\//i.test(ua)) browser = 'Edge'
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera'
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome'
  else if (/Firefox\//i.test(ua)) browser = 'Firefox'
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari'
  else if (/curl\//i.test(ua)) browser = 'curl CLI'

  let os = ''
  if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS'
  else if (/Android/i.test(ua)) os = 'Android'
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS'
  else if (/Windows/i.test(ua)) os = 'Windows'
  else if (/Linux/i.test(ua)) os = 'Linux'

  return os ? `${browser} · ${os}` : browser
}
