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

// Mermaid's optional `flowchart-elk` layout engine pulls in GWT-compiled `elkjs` (~1.51 MB raw /
// 461 KB gz) even though 99.9%+ of Mermaid diagrams use the built-in Dagre engine. Virtualizing
// `elkjs/lib/elk.bundled.js` keeps 0 bytes of ELK in the embedded binary while transparently
// loading `elkjs@0.12.0` from CDN on demand if a `flowchart-elk` diagram is ever rendered.
const VIRTUAL_ELK_ID = '\0qj-virtual-elkjs'
const externalElkPlugin: Plugin = {
  name: 'qj-external-elkjs',
  enforce: 'pre',
  resolveId(source) {
    if (source === 'elkjs' || source === 'elkjs/lib/elk.bundled.js' || source.endsWith('/elk.bundled.js')) {
      return VIRTUAL_ELK_ID
    }
    return undefined
  },
  load(id) {
    if (id !== VIRTUAL_ELK_ID) return undefined
    return [
      'const ELK_CDN = "https://esm.sh/elkjs@0.12.0/lib/elk.bundled.js";',
      'const importRemote = new Function("u", "return import(u)");',
      'let elkCtorPromise = null;',
      'export default class LazyELK {',
      '  constructor(opts) { this._opts = opts; this._inst = null; }',
      '  async layout(graph, options) {',
      '    if (!this._inst) {',
      '      elkCtorPromise ||= importRemote(ELK_CDN).then((m) => m.default || m);',
      '      const Ctor = await elkCtorPromise;',
      '      this._inst = new Ctor(this._opts);',
      '    }',
      '    return this._inst.layout(graph, options);',
      '  }',
      '}',
    ].join('\n')
  },
}

export default defineConfig({
  plugins: [katexWoff2OnlyPlugin, externalElkPlugin, react(), tailwindcss()],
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
    chunkSizeWarningLimit: 1500,
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (/[\\/]node_modules[\\/](?:react|react-dom|react-router|scheduler)[\\/]/.test(id)) {
            return 'vendor-react'
          }
          if (/[\\/]node_modules[\\/]@milkdown[\\/]/.test(id) || /[\\/]node_modules[\\/]prosemirror-/.test(id)) {
            return 'vendor-milkdown'
          }
          if (
            /[\\/]node_modules[\\/](?:unified|remark-|mdast-util-|micromark|unist-|vfile|dompurify|character-entities|decode-named-character-reference|ccount|escape-string-regexp|markdown-table|longest-streak|zwitch|bail|is-plain-obj|trough|devlop)[\\/]/.test(
              id,
            )
          ) {
            return 'vendor-markdown'
          }
          if (/[\\/]node_modules[\\/]@codemirror[\\/](?:state|view|commands|search)[\\/]/.test(id)) {
            return 'vendor-cm-view'
          }
          return undefined
        },
      },
    },
  },
})
