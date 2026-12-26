// Turns the icon and emoji packages into compact JSON files under public/icons/:
// - index.json: lightweight icon metadata + name/category index (~6 KB gz) consumed by IconPicker
//   so the browser never downloads or parses the 590 KB SVG path dictionary!
// - lucide.json: compact SVG body dictionary streamed on demand by the Go server
//   (GET /icons/{set}/{name}.svg, see internal/server/icons.go).
// - emoji.json: Unicode emoji with Chinese names and keywords, by category.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons')
const legacyExcalidraw = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'excalidraw-assets')
const read = (p) => JSON.parse(readFileSync(require.resolve(p), 'utf8'))

const SETS = ['lucide']

rmSync(legacyExcalidraw, { recursive: true, force: true })
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

const index = []
for (const prefix of SETS) {
  const data = read(`@iconify-json/${prefix}/icons.json`)
  const info = read(`@iconify-json/${prefix}/info.json`)
  let meta = {}
  try {
    meta = read(`@iconify-json/${prefix}/metadata.json`)
  } catch {
    /* optional */
  }
  const w = data.width ?? 16
  const h = data.height ?? 16
  const icons = {}
  const names = []
  for (const [name, icon] of Object.entries(data.icons).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (icon.hidden) continue
    const iw = icon.width ?? w
    const ih = icon.height ?? h
    icons[name] = iw === w && ih === h && !icon.left && !icon.top ? icon.body : [icon.body, iw, ih, icon.left ?? 0, icon.top ?? 0]
    names.push(name)
  }
  const categories = {}
  for (const [cat, catNames] of Object.entries(meta.categories ?? {})) {
    const kept = catNames.filter((n) => n in icons)
    if (kept.length) categories[cat] = kept
  }
  // Server-only SVG body dictionary (categories omitted here since index.json carries them)
  writeFileSync(join(out, `${prefix}.json`), JSON.stringify({ prefix, width: w, height: h, icons }))
  index.push({
    prefix,
    name: info.name,
    license: info.license?.title ?? '',
    url: info.author?.url ?? '',
    total: names.length,
    names,
    categories,
  })
}

// emoji: Unicode emoji with Chinese names and keywords, by category
const groups = read('emojibase-data/zh/messages.json').groups
const emoji = groups
  .filter((g) => g.key !== 'component')
  .map((g) => ({ key: g.key, name: g.message, items: [] }))
const byOrder = new Map(groups.map((g) => [g.order, emoji.find((e) => e.key === g.key)]))
for (const e of read('emojibase-data/zh/compact.json').sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
  const group = byOrder.get(e.group)
  if (!group) continue
  group.items.push([e.unicode, [e.label, ...(e.tags ?? [])].join(' ')])
}
writeFileSync(join(out, 'emoji.json'), JSON.stringify(emoji))
writeFileSync(join(out, 'index.json'), JSON.stringify(index))
console.log(`icons: ${index.map((s) => `${s.prefix} ${s.total}`).join(', ')}; emoji ${emoji.reduce((n, g) => n + g.items.length, 0)}`)
