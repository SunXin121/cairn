// Pure DOM/ProseMirror `image-block` node & NodeView + Rich Attachment Preview Cards
// (replaces Crepe's Vue-based image-block component).
//
// Features:
// - Standalone Markdown images `![alt](url "caption")` parse into `image-block` (100% compatible
//   with `htmlImages.ts` and `imageRatio.ts`).
// - Empty image blocks render an upload / paste-URL card with progress state.
// - Loaded images pre-size via `sizeMemo` to eliminate CLS, support smooth drag-resizing (`ratio`),
//   editable caption input, and hover `🔍 放大` button (plus single-click in readonly, or
//   `Alt+Click` / double-click in edit mode) opening `MediaLightbox` with document gallery strip.
// - Standalone paragraphs containing a single uploaded file link (`/files/<id>/<name>`) render
//   interactive Attachment Preview Cards below the link: inline `<video controls>`, `<audio controls>`,
//   expandable inline PDF `<iframe>`, or a download card.

import type { Node as PMNode } from '@milkdown/prose/model'
import { Plugin, PluginKey } from '@milkdown/prose/state'
import { Decoration, DecorationSet } from '@milkdown/prose/view'
import { $nodeSchema, $prose, $remark, $view } from '@milkdown/utils'
import { uploadFile } from '../api'
import { toast } from '../components/dialog'
import { collectDocumentMedia, openMediaLightbox } from '../components/MediaLightbox'
import { classifyAttachmentUrl, handlePdfToggleClick, renderAttachmentCardHtml } from './attachmentUtils'
import { convertStandaloneImages, isImageRatio, type ImageMdNode } from './imageAst'
import { imageSize, rememberImageSize } from './sizeMemo'

export { convertStandaloneImages }

export const remarkImageBlockPlugin = $remark('qj-image-block-remark', () => () => (tree) => {
  convertStandaloneImages(tree as ImageMdNode)
})

function parseAltAndRatio(alt: string | null | undefined, title: string | null | undefined): { ratio: number; caption: string } {
  const trimmedAlt = String(alt ?? '').trim()
  const trimmedTitle = String(title ?? '').trim()
  if (isImageRatio(trimmedAlt)) {
    return { ratio: Number(trimmedAlt), caption: trimmedTitle }
  }
  return { ratio: 1, caption: trimmedTitle || trimmedAlt }
}

export const imageBlockSchema = $nodeSchema('image-block', () => ({
  inline: false,
  group: 'block',
  selectable: true,
  draggable: true,
  marks: '',
  atom: true,
  attrs: {
    src: { default: '' },
    caption: { default: '' },
    ratio: { default: 1 },
  },
  parseDOM: [
    {
      tag: 'figure.qj-image-block',
      getAttrs: (dom) => {
        const el = dom as HTMLElement
        const img = el.querySelector('img')
        const r = Number(el.getAttribute('data-ratio') || '1')
        return {
          src: img?.getAttribute('src') ?? el.getAttribute('data-src') ?? '',
          caption: el.getAttribute('data-caption') ?? '',
          ratio: Number.isFinite(r) && r > 0 && r <= 10 ? r : 1,
        }
      },
    },
  ],
  toDOM: (node) => [
    'figure',
    {
      class: 'qj-image-block',
      'data-src': String(node.attrs.src ?? ''),
      'data-caption': String(node.attrs.caption ?? ''),
      'data-ratio': String(node.attrs.ratio ?? 1),
    },
    ['img', { src: String(node.attrs.src ?? ''), alt: String(node.attrs.caption ?? '') }],
  ],
  parseMarkdown: {
    match: (node) => node.type === 'image-block',
    runner: (state, node, type) => {
      const { ratio, caption } = parseAltAndRatio(node.alt as string | undefined, node.title as string | undefined)
      state.addNode(type, {
        src: String(node.url ?? ''),
        caption,
        ratio,
      })
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'image-block',
    runner: (state, node) => {
      const ratio = Number(node.attrs.ratio ?? 1)
      const caption = String(node.attrs.caption ?? '').trim()
      const hasCustomRatio = Number.isFinite(ratio) && Math.abs(ratio - 1) > 0.005
      const alt = hasCustomRatio ? ratio.toFixed(2) : caption
      const title = hasCustomRatio ? caption : ''
      state.openNode('paragraph')
      state.addNode('image', undefined, undefined, {
        url: String(node.attrs.src ?? ''),
        alt,
        ...(title ? { title } : {}),
      })
      state.closeNode()
    },
  },
}))

const ZOOM_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M11 8v6M8 11h6"/></svg>'

export const imageBlockView = $view(imageBlockSchema.node, () => (initialNode, view, getPos) => {
  let node: PMNode = initialNode
  const dom = document.createElement('figure')
  dom.className = 'qj-image-block'
  dom.contentEditable = 'false'

  const updateAttrs = (patch: Partial<{ src: string; caption: string; ratio: number }>) => {
    const pos = getPos()
    if (pos === undefined) return
    const cur = view.state.doc.nodeAt(pos)
    if (!cur || cur.type.name !== 'image-block') return
    view.dispatch(
      view.state.tr.setNodeMarkup(pos, undefined, {
        ...cur.attrs,
        ...patch,
      }),
    )
  }

  let uploading = false

  const buildDOM = () => {
    dom.textContent = ''
    const src = String(node.attrs.src ?? '').trim()
    const caption = String(node.attrs.caption ?? '')
    const ratio = Number(node.attrs.ratio ?? 1)
    dom.setAttribute('data-src', src)
    dom.setAttribute('data-caption', caption)
    dom.setAttribute('data-ratio', String(ratio))

    if (!src) {
      if (!view.editable) return
      const box = document.createElement('div')
      box.className = 'qj-image-empty'

      const uploadBtn = document.createElement('button')
      uploadBtn.type = 'button'
      uploadBtn.className = 'btn sm'
      uploadBtn.textContent = uploading ? '正在上传图片…' : '上传图片'
      uploadBtn.disabled = uploading

      const urlInput = document.createElement('input')
      urlInput.type = 'url'
      urlInput.placeholder = '或粘贴图片链接后回车…'
      urlInput.className = 'qj-image-url-input'
      urlInput.disabled = uploading

      const confirmBtn = document.createElement('button')
      confirmBtn.type = 'button'
      confirmBtn.className = 'btn primary sm'
      confirmBtn.textContent = '确定'
      confirmBtn.disabled = uploading

      const doUpload = async (file: File) => {
        uploading = true
        buildDOM()
        try {
          const att = await uploadFile(file)
          uploading = false
          updateAttrs({ src: att.url })
        } catch (err: any) {
          uploading = false
          toast(`「${file.name}」上传失败：${err.message}`)
          buildDOM()
        }
      }

      uploadBtn.addEventListener('click', (e) => {
        e.preventDefault()
        const fileInput = document.createElement('input')
        fileInput.type = 'file'
        fileInput.accept = 'image/*'
        fileInput.style.display = 'none'
        document.body.appendChild(fileInput)
        fileInput.onchange = () => {
          const f = fileInput.files?.[0]
          fileInput.remove()
          if (f) void doUpload(f)
        }
        fileInput.addEventListener('cancel', () => fileInput.remove())
        fileInput.click()
      })

      const commitUrl = () => {
        const v = urlInput.value.trim()
        if (v) updateAttrs({ src: v })
      }
      confirmBtn.addEventListener('click', (e) => {
        e.preventDefault()
        commitUrl()
      })
      urlInput.addEventListener('keydown', (e) => {
        e.stopPropagation()
        if (e.key === 'Enter') {
          e.preventDefault()
          commitUrl()
        }
      })

      box.addEventListener('dragover', (e) => {
        if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
      })
      box.addEventListener('drop', (e) => {
        const f = e.dataTransfer?.files?.[0]
        if (f && f.type.startsWith('image/')) {
          e.preventDefault()
          e.stopPropagation()
          void doUpload(f)
        }
      })

      box.append(uploadBtn, urlInput, confirmBtn)
      dom.appendChild(box)
      return
    }

    const stage = document.createElement('div')
    stage.className = 'qj-image-stage'
    if (Number.isFinite(ratio) && ratio > 0 && ratio < 1) {
      stage.style.width = `${Math.max(18, Math.min(100, Math.round(ratio * 100)))}%`
    } else {
      stage.style.width = ''
    }

    const img = document.createElement('img')
    img.src = src
    img.alt = caption
    img.loading = 'lazy'
    img.decoding = 'async'
    const memo = imageSize(src)
    if (memo) [img.width, img.height] = memo
    img.addEventListener('load', () => rememberImageSize(img), { once: true })

    const openLightbox = () => {
      const root = (view.dom.closest('.doc-main, .qj-share-md') as HTMLElement | null) ?? view.dom
      const { items, index } = collectDocumentMedia(root, img)
      openMediaLightbox(items.length ? items : [{ kind: /\.svg(?:[?#]|$)/i.test(src) ? 'svg' : 'image', src, title: caption || '图片' }], index)
    }

    img.addEventListener('click', (e) => {
      if (!view.editable || e.altKey) {
        e.preventDefault()
        e.stopPropagation()
        openLightbox()
      }
    })
    img.addEventListener('dblclick', (e) => {
      if (view.editable) {
        e.preventDefault()
        e.stopPropagation()
        openLightbox()
      }
    })

    const actions = document.createElement('div')
    actions.className = 'qj-image-actions'
    const zoomBtn = document.createElement('button')
    zoomBtn.type = 'button'
    zoomBtn.className = 'qj-media-pill'
    zoomBtn.title = '灯箱放大查看'
    zoomBtn.innerHTML = `${ZOOM_SVG}<span>放大</span>`
    zoomBtn.addEventListener('mousedown', (e) => e.preventDefault())
    zoomBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openLightbox()
    })
    actions.appendChild(zoomBtn)

    stage.append(img, actions)

    if (view.editable) {
      const handle = document.createElement('div')
      handle.className = 'qj-image-resize'
      handle.title = '拖拽调整图片显示比例'
      handle.addEventListener('pointerdown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        handle.setPointerCapture(e.pointerId)
        const containerW = Math.max(200, dom.getBoundingClientRect().width)
        const startW = stage.getBoundingClientRect().width
        const startX = e.clientX
        let nextRatio = ratio

        const onMove = (ev: PointerEvent) => {
          const deltaX = (ev.clientX - startX) * 2
          const targetW = Math.max(120, Math.min(containerW, startW + deltaX))
          nextRatio = Math.max(0.2, Math.min(1, Number((targetW / containerW).toFixed(2))))
          stage.style.width = nextRatio < 0.99 ? `${Math.round(nextRatio * 100)}%` : ''
        }
        const onUp = (ev: PointerEvent) => {
          handle.releasePointerCapture(ev.pointerId)
          handle.removeEventListener('pointermove', onMove)
          handle.removeEventListener('pointerup', onUp)
          updateAttrs({ ratio: nextRatio >= 0.99 ? 1 : nextRatio })
        }
        handle.addEventListener('pointermove', onMove)
        handle.addEventListener('pointerup', onUp)
      })
      stage.appendChild(handle)
    }

    dom.appendChild(stage)

    if (view.editable) {
      const capWrap = document.createElement('figcaption')
      capWrap.className = 'qj-image-caption' + (caption ? ' has-text' : '')
      const capInput = document.createElement('input')
      capInput.type = 'text'
      capInput.value = caption
      capInput.placeholder = '添加图片说明…'
      capInput.className = 'qj-image-caption-input'
      capInput.addEventListener('keydown', (e) => {
        e.stopPropagation()
        if (e.key === 'Enter' || e.key === 'Escape') {
          e.preventDefault()
          capInput.blur()
        }
      })
      capInput.addEventListener('input', () => {
        capWrap.classList.toggle('has-text', Boolean(capInput.value.trim()))
      })
      capInput.addEventListener('blur', () => {
        const nextCap = capInput.value.trim()
        if (nextCap !== String(node.attrs.caption ?? '')) {
          updateAttrs({ caption: nextCap })
        }
      })
      capWrap.appendChild(capInput)
      dom.appendChild(capWrap)
    } else if (caption) {
      const cap = document.createElement('figcaption')
      cap.className = 'qj-image-caption has-text'
      cap.textContent = caption
      dom.appendChild(cap)
    }
  }

  buildDOM()

  return {
    dom,
    update(nextNode) {
      if (nextNode.type !== node.type) return false
      const prevSrc = node.attrs.src
      const prevCap = node.attrs.caption
      const prevRatio = node.attrs.ratio
      node = nextNode
      if (nextNode.attrs.src !== prevSrc) {
        buildDOM()
        return true
      }
      if (nextNode.attrs.ratio !== prevRatio) {
        const stage = dom.querySelector<HTMLElement>('.qj-image-stage')
        const r = Number(nextNode.attrs.ratio ?? 1)
        if (stage) stage.style.width = Number.isFinite(r) && r > 0 && r < 1 ? `${Math.max(18, Math.round(r * 100))}%` : ''
      }
      if (nextNode.attrs.caption !== prevCap) {
        const input = dom.querySelector<HTMLInputElement>('.qj-image-caption-input')
        if (input && document.activeElement !== input) {
          input.value = String(nextNode.attrs.caption ?? '')
          input.parentElement?.classList.toggle('has-text', Boolean(input.value.trim()))
        }
      }
      return true
    },
    selectNode() {
      dom.classList.add('ProseMirror-selectednode')
    },
    deselectNode() {
      dom.classList.remove('ProseMirror-selectednode')
    },
    stopEvent: (e) => {
      const t = e.target as HTMLElement | null
      return Boolean(t?.closest('input, button, .qj-image-resize'))
    },
    ignoreMutation: () => true,
  }
})

// ---------- Rich Attachment Preview Cards for standalone `/files/<id>/<name>` links ----------

const attachmentDecoKey = new PluginKey<DecorationSet>('qj-attachment-cards')

function standaloneAttachmentLink(para: PMNode): ReturnType<typeof classifyAttachmentUrl> {
  if (para.type.name !== 'paragraph' || para.childCount === 0) return null
  let linkHref = ''
  let label = ''
  for (let i = 0; i < para.childCount; i++) {
    const ch = para.child(i)
    if (!ch.isText) return null
    const text = ch.text ?? ''
    if (!text.trim()) continue
    const linkMark = ch.marks.find((m) => m.type.name === 'link')
    if (!linkMark) return null
    const href = String(linkMark.attrs.href ?? '')
    if (linkHref && linkHref !== href) return null
    linkHref = href
    label += text
  }
  if (!linkHref) return null
  const parsed = classifyAttachmentUrl(linkHref, label)
  if (!parsed || parsed.kind === 'image') return null
  return parsed
}

function attachmentDecorationsInRange(doc: PMNode, from: number, to: number): Decoration[] {
  const decos: Decoration[] = []
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === 'code_block') return false
    if (node.type.name === 'paragraph') {
      const att = standaloneAttachmentLink(node)
      if (att) {
        const end = pos + node.nodeSize
        decos.push(
          Decoration.node(pos, end, { class: 'qj-att-source-line' }),
          Decoration.widget(
            end,
            () => {
              const host = document.createElement('div')
              host.className = 'qj-att-widget'
              host.contentEditable = 'false'
              host.innerHTML = renderAttachmentCardHtml(att)
              host.addEventListener('click', (e) => {
                const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-qj-pdf-toggle]')
                if (btn) {
                  e.preventDefault()
                  e.stopPropagation()
                  handlePdfToggleClick(btn)
                }
              })
              return host
            },
            {
              side: 1,
              ignoreSelection: true,
              key: `att-${att.kind}-${att.url}-${att.name}`,
            },
          ),
        )
      }
      return false
    }
    return true
  })
  return decos
}

function topLevelAttachmentSpan(doc: PMNode, from: number, to: number): [number, number] {
  const a = doc.resolve(Math.max(0, Math.min(from, doc.content.size)))
  const b = doc.resolve(Math.max(0, Math.min(to, doc.content.size)))
  return [a.depth > 0 ? a.before(1) : a.pos, b.depth > 0 ? b.after(1) : b.pos]
}

export const attachmentCardPlugin = $prose(
  () =>
    new Plugin<DecorationSet>({
      key: attachmentDecoKey,
      state: {
        init: (_, state) =>
          DecorationSet.create(state.doc, attachmentDecorationsInRange(state.doc, 0, state.doc.content.size)),
        apply(tr, prev, _oldState, newState) {
          if (!tr.docChanged) return prev
          const doc = newState.doc
          const ranges: [number, number][] = []
          tr.mapping.maps.forEach((map, i) => {
            const rest = tr.mapping.slice(i + 1)
            map.forEach((_os, _oe, ns, ne) => ranges.push([rest.map(ns, -1), rest.map(ne, 1)]))
          })
          if (ranges.length === 0) return prev.map(tr.mapping, doc)

          let decos = prev.map(tr.mapping, doc)
          const spans = ranges
            .map(([a, b]) => topLevelAttachmentSpan(doc, Math.min(a, b), Math.max(a, b)))
            .sort((x, y) => x[0] - y[0])
          for (let i = 0; i < spans.length; i++) {
            const from = spans[i][0]
            let to = spans[i][1]
            while (i + 1 < spans.length && spans[i + 1][0] <= to) to = Math.max(to, spans[++i][1])
            const stale = decos.find(from, to).filter((d) => d.from >= from && d.to <= to)
            decos = decos.remove(stale).add(doc, attachmentDecorationsInRange(doc, from, to))
          }
          return decos
        },
      },
      props: {
        decorations(state) {
          return attachmentDecoKey.getState(state)
        },
      },
    }),
)

export const imageAndAttachmentPlugins = [
  remarkImageBlockPlugin,
  imageBlockSchema,
  imageBlockView,
  attachmentCardPlugin,
].flat()
