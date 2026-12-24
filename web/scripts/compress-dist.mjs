// Post-build asset slimming & pre-compression for web/dist:
// 1. Removes legacy KaTeX .woff and .ttf font files (~793 KB across 39 files) and strips
//    their fallback src descriptors from emitted CSS bundles (WOFF2 is supported by 100%
//    of es2022 browsers).
// 2. Pre-compresses static text/wasm assets with gzip level 9 into `<file>.gz` and deletes
//    uncompressed duplicates (except root index.html, read directly by Go SEO injection).
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const distDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')
const assetsDir = join(distDir, 'assets')
const EXTS = new Set(['.js', '.css', '.json', '.svg', '.wasm', '.txt', '.map'])

let fontSaved = 0
let fontRemoved = 0
try {
  for (const name of readdirSync(assetsDir)) {
    const full = join(assetsDir, name)
    if (/^KaTeX_.*\.(?:woff|ttf)$/i.test(name)) {
      fontSaved += statSync(full).size
      unlinkSync(full)
      fontRemoved++
    } else if (name.endsWith('.css')) {
      const css = readFileSync(full, 'utf8')
      const stripped = css.replace(/,\s*url\([^)]*KaTeX_[^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g, '')
      if (stripped !== css) writeFileSync(full, stripped)
    }
  }
} catch {
  /* assets dir optional */
}

let savedBytes = 0
let compressedCount = 0

function walk(dir, isRoot = false) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, false)
      continue
    }
    if (isRoot && entry.name === 'index.html') continue
    const ext = extname(entry.name).toLowerCase()
    if (!EXTS.has(ext)) continue
    const st = statSync(full)
    if (st.size < 512) continue
    const raw = readFileSync(full)
    const gz = gzipSync(raw, { level: 9 })
    if (gz.byteLength + 64 < raw.byteLength) {
      writeFileSync(full + '.gz', gz)
      unlinkSync(full)
      savedBytes += raw.byteLength - gz.byteLength
      compressedCount++
    }
  }
}

walk(distDir, true)
console.log(
  `slimmed ${fontRemoved} legacy KaTeX fonts (${(fontSaved / 1024).toFixed(1)} KB); precompressed ${compressedCount} files, saved ${(savedBytes / 1048576).toFixed(2)} MB in embed.FS`,
)
