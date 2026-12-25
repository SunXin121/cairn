// Rich classification & card HTML generation for uploaded file attachments (`/files/<id>/<name>`).
// Supports inline `<video controls>` for `.mp4/.webm/.mov`, `<audio controls>` for `.mp3/.wav/.ogg/.m4a`,
// expandable inline PDF preview toggle for `.pdf`, and clean Notion-style download cards for all
// other non-image attachments.

export type AttachmentMediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'file'

export interface ParsedAttachmentLink {
  url: string
  name: string
  ext: string
  kind: AttachmentMediaKind
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico'])
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'm4a'])

const FILE_PATH_RE = /^(?:https?:\/\/[^/]+)?(\/files\/[0-9a-zA-Z_-]+\/([^?#]+))(?:\?[^#]*)?(?:#.*)?$/

export function classifyAttachmentUrl(href: string, rawLabel?: string): ParsedAttachmentLink | null {
  if (!href) return null
  const m = FILE_PATH_RE.exec(href.trim())
  if (!m) return null
  let decodedName = m[2]
  try {
    decodedName = decodeURIComponent(m[2])
  } catch {
    /* keep raw */
  }
  const cleanLabel = (rawLabel ?? '').replace(/^📎\s*/, '').trim()
  const name = cleanLabel || decodedName || '附件'
  const extMatch = /\.([a-zA-Z0-9]{1,8})$/.exec(decodedName) ?? /\.([a-zA-Z0-9]{1,8})$/.exec(name)
  const ext = (extMatch ? extMatch[1] : '').toLowerCase()
  let kind: AttachmentMediaKind = 'file'
  if (IMAGE_EXTS.has(ext)) kind = 'image'
  else if (VIDEO_EXTS.has(ext)) kind = 'video'
  else if (AUDIO_EXTS.has(ext)) kind = 'audio'
  else if (ext === 'pdf') kind = 'pdf'
  return { url: href.trim(), name, ext, kind }
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export function renderAttachmentCardHtml(att: ParsedAttachmentLink): string {
  const badge = esc((att.ext || 'FILE').toUpperCase())
  const safeUrl = esc(att.url)
  const safeName = esc(att.name)

  if (att.kind === 'video') {
    return (
      `<div class="qj-att-card qj-att-video" data-qj-att="video">` +
      `<video controls preload="metadata" playsinline src="${safeUrl}" class="qj-att-video-player"></video>` +
      `<div class="qj-att-bar">` +
      `<span class="qj-att-badge">${badge}</span>` +
      `<span class="qj-att-name" title="${safeName}">${safeName}</span>` +
      `<a href="${safeUrl}" download="${safeName}" target="_blank" rel="noopener noreferrer" class="qj-att-btn">下载</a>` +
      `</div></div>`
    )
  }

  if (att.kind === 'audio') {
    return (
      `<div class="qj-att-card qj-att-audio" data-qj-att="audio">` +
      `<div class="qj-att-bar">` +
      `<span class="qj-att-badge">${badge}</span>` +
      `<span class="qj-att-name" title="${safeName}">${safeName}</span>` +
      `<a href="${safeUrl}" download="${safeName}" target="_blank" rel="noopener noreferrer" class="qj-att-btn">下载</a>` +
      `</div>` +
      `<audio controls preload="metadata" src="${safeUrl}" class="qj-att-audio-player"></audio>` +
      `</div>`
    )
  }

  if (att.kind === 'pdf') {
    return (
      `<div class="qj-att-card qj-att-pdf" data-qj-att="pdf" data-pdf-url="${safeUrl}">` +
      `<div class="qj-att-bar">` +
      `<span class="qj-att-badge qj-att-badge-pdf">PDF</span>` +
      `<span class="qj-att-name" title="${safeName}">${safeName}</span>` +
      `<button type="button" class="qj-att-btn" data-qj-pdf-toggle>展开预览</button>` +
      `<a href="${safeUrl}" download="${safeName}" target="_blank" rel="noopener noreferrer" class="qj-att-btn">下载</a>` +
      `</div>` +
      `<div class="qj-att-pdf-stage" hidden></div>` +
      `</div>`
    )
  }

  return (
    `<div class="qj-att-card qj-att-file" data-qj-att="file">` +
    `<div class="qj-att-bar">` +
    `<span class="qj-att-badge">${badge}</span>` +
    `<span class="qj-att-name" title="${safeName}">${safeName}</span>` +
    `<a href="${safeUrl}" download="${safeName}" target="_blank" rel="noopener noreferrer" class="qj-att-btn">下载附件</a>` +
    `</div></div>`
  )
}

/** Toggles an inline PDF preview container inside `.qj-att-pdf` when `[data-qj-pdf-toggle]` is clicked. */
export function handlePdfToggleClick(toggleBtn: HTMLElement): boolean {
  const card = toggleBtn.closest<HTMLElement>('.qj-att-pdf')
  const stage = card?.querySelector<HTMLElement>('.qj-att-pdf-stage')
  const url = card?.getAttribute('data-pdf-url')
  if (!card || !stage || !url) return false
  const opening = stage.hidden
  stage.hidden = !opening
  toggleBtn.textContent = opening ? '收起预览' : '展开预览'
  if (opening && !stage.firstElementChild) {
    const frame = document.createElement('iframe')
    frame.src = url
    frame.title = 'PDF 预览'
    frame.className = 'qj-att-pdf-frame'
    stage.appendChild(frame)
  }
  return true
}
