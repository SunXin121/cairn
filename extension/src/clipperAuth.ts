// Native Cairn /api/clip/* authenticates with Authorization: Bearer <token>
// (where <token> is a Clipper Key qj_... or admin password). Passwords containing
// non-ASCII UTF-8 characters or surrounding spaces fall back to UTF-8 HTTP Basic
// so Fetch ByteString validation and header whitespace trimming never alter them.
const BEARER_SAFE_TOKEN = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/

export function clipperAuthorization(token: string): string {
  if (!token || BEARER_SAFE_TOKEN.test(token)) {
    return `Bearer ${token}`
  }
  const bytes = new TextEncoder().encode(`admin:${token}`)
  return `Basic ${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))}`
}
