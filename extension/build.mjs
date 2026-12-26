// Cairn build for the directly adapted EdgeEver clipping sources.
import './scripts/prepare.mjs'
import { build as esbuild } from 'esbuild'
import { build as viteBuild, loadConfigFromFile, mergeConfig } from 'vite'
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { brandMessages } from './scripts/branding.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const firefox = process.argv.includes('--firefox')
if (firefox) process.env.EDGE_EVER_EXTENSION_TARGET = 'firefox'
const upstream = join(here, 'vendor/edgeever/apps/extension')
const out = join(here, firefox ? 'dist-firefox' : 'dist')
const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, join(upstream, 'vite.config.ts'))
if (!loaded) throw new Error('Unable to load upstream extension build')
const config = mergeConfig(loaded.config, {
  configFile: false,
  build: { outDir: out },
  resolve: {
    alias: {
      'react-dom/client': join(here, 'node_modules/preact/compat/client.mjs'),
      'react-dom': join(here, 'node_modules/preact/compat/dist/compat.module.js'),
      'react/jsx-runtime': join(here, 'node_modules/preact/jsx-runtime/dist/jsxRuntime.module.js'),
      'react/jsx-dev-runtime': join(here, 'node_modules/preact/jsx-runtime/dist/jsxRuntime.module.js'),
      'react': join(here, 'node_modules/preact/compat/dist/compat.module.js'),
    },
  },
  plugins: [{
    name: 'qingjian-links-and-runtime-optimizations',
    enforce: 'pre',
    transform(code, id) {
      const norm = id.replaceAll('\\', '/')
      if (norm.endsWith('/src/ui/options.tsx')) {
        return code.replaceAll('https://github.com/tianma-if/edgeever', 'https://github.com/SunXin121/cairn')
          .replace('"https://edgeever.org/privacy"', 'chrome.runtime.getURL("privacy.html")')
      }
      if (norm.endsWith('/src/ui/popup.tsx')) {
        return code.replace('>EdgeEver</h1>', '>{t("extensionName")}</h1>')
      }
      if (norm.endsWith('/src/capture-image.ts')) {
        // Avoid allocating thousands of intermediate boxed JS arrays via Array.from() on 20 MB image buffers
        return code.replace(
          'Array.from(bytes.subarray(index, index + chunkSize))',
          '(bytes.subarray(index, index + chunkSize) as unknown as number[])',
        )
      }
    },
  }],
})
await viteBuild(config)

// Tree-shake unused CommonJS Turndown / GFM markdown converters out of social-target.js:
// social-target only inspects clicked card URLs in a contextmenu listener (~4 KB vs ~32 KB).
await esbuild({
  entryPoints: [join(upstream, 'src/social-target.ts')],
  outfile: join(out, 'assets/social-target.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  plugins: [{
    name: 'drop-unused-turndown-in-target',
    setup(b) {
      b.onResolve({ filter: /^(?:turndown|@joplin\/turndown-plugin-gfm)$/ }, (args) => ({
        path: args.path,
        namespace: 'empty-cjs',
      }))
      b.onLoad({ filter: /.*/, namespace: 'empty-cjs' }, () => ({
        contents: 'export default function() {}; export const tables = () => {};',
        loader: 'js',
      }))
    },
  }],
})

// Rebrand generated assets only: no upstream source, tests or marks are modified.
const pkg = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'))
const manifest = JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8'))
manifest.version = pkg.version
manifest.homepage_url = 'https://github.com/SunXin121/cairn'
if (Array.isArray(manifest.content_scripts)) {
  // Target-tracking content scripts only listen for user contextmenu right-clicks;
  // running at document_idle avoids blocking initial page parse on social platforms.
  for (const cs of manifest.content_scripts) cs.run_at = 'document_idle'
}
if (manifest.browser_specific_settings?.gecko) manifest.browser_specific_settings.gecko.id = 'clipper@qingjian.local'
await writeFile(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
for (const locale of await readdir(join(out, '_locales'))) {
  const path = join(out, '_locales', locale, 'messages.json')
  const messages = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify(brandMessages(messages, locale), null, 2) + '\n')
}
const sourceIcon = PNG.sync.read(await readFile(join(here, '../web/public/icon-192.png')))
for (const size of [16, 32, 48, 128]) {
  const icon = new PNG({ width: size, height: size })
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const from = (Math.floor(y * sourceIcon.height / size) * sourceIcon.width + Math.floor(x * sourceIcon.width / size)) * 4
    sourceIcon.data.copy(icon.data, (y * size + x) * 4, from, from + 4)
  }
  await writeFile(join(out, 'icons', `icon-${size}.png`), PNG.sync.write(icon))
}
await mkdir(join(out, 'licenses'), { recursive: true })
for (const [name, license] of [['@mozilla/readability', 'LICENSE.md'], ['turndown', 'LICENSE'], ['@joplin/turndown-plugin-gfm', 'LICENSE']]) {
  await cp(join(here, 'node_modules', name, license), join(out, 'licenses', `${name.replaceAll('/', '-')}.txt`))
}
await cp(join(here, 'vendor/edgeever/LICENSE'), join(out, 'LICENSE.txt'))
await cp(join(here, 'privacy.html'), join(out, 'privacy.html'))
console.log(`Cairn 完整剪藏扩展已构建：${out}`)
