import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Milkdown renders document images with a plain <img src>, so a long document downloads
// every picture as soon as it opens. Give them `loading="lazy"` (set before `src`, or the
// download has already started) so only those near the screen are fetched. Production
// builds only: the dev server pre-bundles dependencies without running plugins.
const LAZY_IMAGE_FILE = /@milkdown[\\/]components[\\/]lib[\\/]image-(block|inline)[\\/]index\.js$/
function lazyImages(code: string, id: string) {
  const out = code.replace(/\bsrc: src\.value,/g, 'loading: "lazy", decoding: "async", src: src.value,')
  // fail loudly when an upgrade changes the markup, instead of silently loading eagerly again
  if (out === code) throw new Error(`lazy images: pattern not found in ${id}`)
  return out
}
const lazyImagesPlugin: Plugin = {
  name: 'qj-lazy-milkdown-images',
  transform: (code, id) => (LAZY_IMAGE_FILE.test(id) ? { code: lazyImages(code, id), map: null } : undefined),
}

// Every browser supporting our es2022 target supports WOFF2. Strip legacy .woff and .ttf
// fallbacks from KaTeX's stylesheet before Vite's CSS asset pipeline runs so 39 redundant
// font files (~793 KB) are never emitted into web/dist or embedded into the Go binary.
const KATEX_CSS_FILE = /katex[\\/]dist[\\/]katex(?:\.min)?\.css$/
const katexWoff2OnlyPlugin: Plugin = {
  name: 'qj-katex-woff2-only',
  enforce: 'pre',
  transform(code, id) {
    const cleanId = id.split('?')[0]
    if (!KATEX_CSS_FILE.test(cleanId)) return undefined
    const out = code.replace(/,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g, '')
    return out === code ? undefined : { code: out, map: null }
  },
}

export default defineConfig({
  plugins: [katexWoff2OnlyPlugin, react(), tailwindcss(), lazyImagesPlugin],
  server: {
    port: 5173,
    // Keep the browser's Host header (the string shorthand would rewrite it to the target):
    // the server rejects writes whose Origin does not match the Host it sees.
    proxy: {
      '/api': { target: 'http://localhost:8080', changeOrigin: false },
      '/files': { target: 'http://localhost:8080', changeOrigin: false },
      // single icons rendered by the server; the icon set files themselves come from public/
      '^/icons/[^/]+/[^/]+\\.svg$': { target: 'http://localhost:8080', changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 4000,
    target: 'es2022',
  },
})
