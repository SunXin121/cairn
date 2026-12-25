import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureVendorJunctionAndPatches } from './postinstall.mjs'

await ensureVendorJunctionAndPatches()

const extensionRoot = fileURLToPath(new URL('..', import.meta.url))
const upstreamOnly = process.argv.includes('--upstream')

function collectTestFiles(relDir) {
  const absDir = join(extensionRoot, relDir)
  return readdirSync(absDir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => join(absDir, name))
}

const files = [
  ...(upstreamOnly ? [] : collectTestFiles('tests')),
  ...collectTestFiles('vendor/edgeever/apps/extension'),
]

const registerScriptUrl = pathToFileURL(join(extensionRoot, 'scripts/test-register.mjs')).href
const result = spawnSync(
  process.execPath,
  ['--import', registerScriptUrl, '--test', '--test-timeout=60000', ...files],
  {
    cwd: extensionRoot,
    stdio: 'inherit',
  },
)

if (result.error) throw result.error
process.exit(result.status ?? 1)
