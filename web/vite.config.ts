import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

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
  plugins: [katexWoff2OnlyPlugin, react(), tailwindcss()],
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
