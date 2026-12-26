// Pure mdast image transforms (`htmlImages`, `standaloneImages`, `imageRatio`) with zero Milkdown dependencies.

export interface ImageMdNode {
  type: string
  url?: string
  alt?: string | null
  title?: string | null
  value?: string
  children?: ImageMdNode[]
  [key: string]: unknown
}

export interface HtmlImage {
  src: string
  alt: string
  title: string
}

const IMG = /<img\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi
const ATTR = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g
const WRAPPER = /<\/?(?:p|div|center|span|figure|br)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi
const BLOCK_PARENTS = new Set(['root', 'listItem', 'blockquote', 'footnoteDefinition', 'details', 'htmlAlign'])
const MAX_RATIO = 10

const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

const safeSrc = (src: string) => !/^\s*(?:javascript|vbscript):/i.test(src)

/** The images in `html` when it consists of nothing else, otherwise null. */
export function parseHtmlImages(html: string): HtmlImage[] | null {
  const images: HtmlImage[] = []
  const rest = html.replace(IMG, (_, attrs: string) => {
    const a: Record<string, string> = {}
    for (const m of attrs.matchAll(ATTR)) a[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? '')
    if (a.src && safeSrc(a.src)) images.push({ src: a.src, alt: a.alt ?? '', title: a.title ?? '' })
    return ''
  })
  if (!images.length || rest.replace(WRAPPER, '').trim() !== '') return null
  return images
}

const htmlImages = (n: ImageMdNode) => (n.type === 'html' && typeof n.value === 'string' ? parseHtmlImages(n.value) : null)

function convertHtmlImgs(node: ImageMdNode) {
  const kids = node.children
  if (!kids) return
  const block = BLOCK_PARENTS.has(node.type)
  const out: ImageMdNode[] = []
  for (const child of kids) {
    let images = htmlImages(child)
    if (!images && block && child.type === 'paragraph' && child.children?.length) {
      const parts = child.children.filter((c) => !(c.type === 'text' && !String(c.value ?? '').trim()))
      const found = parts.map(htmlImages)
      if (parts.length && found.every(Boolean)) images = found.flatMap((f) => f!)
    }
    if (!images) {
      convertHtmlImgs(child)
      out.push(child)
    } else if (block) {
      for (const img of images) out.push({ type: 'image-block', url: img.src, alt: '', title: '' })
    } else {
      for (const img of images) out.push({ type: 'image', url: img.src, alt: img.alt, title: img.title || null })
    }
  }
  node.children = out
}

export function convertHtmlImages(tree: ImageMdNode) {
  convertHtmlImgs(tree)
}

export function convertStandaloneImages(node: ImageMdNode) {
  const kids = node.children
  if (!kids) return
  if (BLOCK_PARENTS.has(node.type)) {
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i]
      if (child.type === 'paragraph' && child.children?.length) {
        const nonEmpty = child.children.filter((c) => !(c.type === 'text' && !String(c.value ?? '').trim()))
        if (nonEmpty.length === 1 && nonEmpty[0].type === 'image' && typeof nonEmpty[0].url === 'string') {
          const img = nonEmpty[0]
          kids[i] = {
            type: 'image-block',
            url: img.url,
            alt: img.alt ?? '',
            title: img.title ?? '',
          }
          continue
        }
      }
      convertStandaloneImages(child)
    }
  } else {
    for (const child of kids) convertStandaloneImages(child)
  }
}

export function isImageRatio(alt: string | null | undefined): boolean {
  if (!alt || !/^\d+\.\d+$/.test(alt)) return false
  const v = Number(alt)
  return v > 0 && v <= MAX_RATIO
}

export function fixImageRatios(node: ImageMdNode) {
  if (node.type === 'image' || node.type === 'image-block') {
    if (node.alt && Number.isFinite(Number(node.alt)) && !isImageRatio(node.alt)) node.alt = ''
  }
  node.children?.forEach(fixImageRatios)
}
