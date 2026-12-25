import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { transform } from 'esbuild'

const extensionRoot = fileURLToPath(new URL('..', import.meta.url))
const webSrcRoot = resolvePath(extensionRoot, 'vendor/edgeever/apps/web/src')
const sharedSrcRoot = resolvePath(extensionRoot, 'vendor/edgeever/packages/shared/src')
const harnessUrl = pathToFileURL(resolvePath(extensionRoot, 'tests/harness.mjs')).href

const CANDIDATE_SUFFIXES = ['', '.ts', '.tsx', '.mjs', '.js', '.json', '/index.ts', '/index.tsx', '/index.js']

function probeFile(basePath) {
  for (const suffix of CANDIDATE_SUFFIXES) {
    const candidate = basePath + suffix
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isFile()) return candidate
      } catch {
        // Ignore stat failures and continue probing.
      }
    }
  }
  return null
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'bun:test') {
    return { url: harnessUrl, shortCircuit: true }
  }

  if (specifier.startsWith('@/')) {
    const found = probeFile(resolvePath(webSrcRoot, specifier.slice(2)))
    if (found) return { url: pathToFileURL(found).href, shortCircuit: true }
  }

  if (specifier === '@edgeever/shared') {
    const found = probeFile(resolvePath(sharedSrcRoot, 'index')) ?? probeFile(resolvePath(sharedSrcRoot, 'types'))
    if (found) return { url: pathToFileURL(found).href, shortCircuit: true }
  }

  if (specifier.startsWith('@edgeever/shared/')) {
    const found = probeFile(resolvePath(sharedSrcRoot, specifier.slice('@edgeever/shared/'.length)))
    if (found) return { url: pathToFileURL(found).href, shortCircuit: true }
  }

  if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
    const parentDir = dirname(fileURLToPath(context.parentURL))
    const found = probeFile(resolvePath(parentDir, specifier))
    if (found) return { url: pathToFileURL(found).href, shortCircuit: true }
  }

  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  if (url.startsWith('file:')) {
    const cleanUrl = url.split('?')[0].split('#')[0]
    const filePath = fileURLToPath(cleanUrl)
    const ext = extname(filePath).toLowerCase()

    if (ext === '.ts' || ext === '.tsx') {
      const source = readFileSync(filePath, 'utf8')
      const transformed = await transform(source, {
        loader: ext === '.tsx' ? 'tsx' : 'ts',
        format: 'esm',
        jsx: 'automatic',
        target: 'es2022',
        sourcefile: filePath,
      })
      return {
        format: 'module',
        shortCircuit: true,
        source: transformed.code,
      }
    }

    if (ext === '.json') {
      const raw = readFileSync(filePath, 'utf8')
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${raw};\n`,
      }
    }
  }

  return nextLoad(url, context)
}
