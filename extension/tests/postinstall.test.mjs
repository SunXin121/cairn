import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyUnifiedDiffIdempotent } from '../scripts/postinstall.mjs'

const extensionDir = fileURLToPath(new URL('..', import.meta.url))
const patchPath = join(extensionDir, 'vendor/edgeever/patches/@joplin%2Fturndown-plugin-gfm@1.0.68.patch')

test('postinstall unified diff patcher applies GFM table fix idempotently', async () => {
  const tempPkg = await mkdtemp(join(tmpdir(), 'cairn-gfm-patch-test-'))
  try {
    await mkdir(join(tempPkg, 'lib'), { recursive: true })
    const unpatched = [
      "  filteredContent = filteredContent.replace(/\\|+/g, '\\\\|');",
      'const tableShouldBeHtml = (tableNode, options) => {',
      '  return true;',
      '};',
    ].join('\n')
    const targetFile = join(tempPkg, 'lib/turndown-plugin-gfm.cjs.js')
    await writeFile(targetFile, unpatched, 'utf8')

    await applyUnifiedDiffIdempotent(patchPath, tempPkg)
    const firstPass = await readFile(targetFile, 'utf8')
    assert.ok(firstPass.includes("filteredContent = filteredContent.replace(/\\|/g, '\\\\|');"))
    assert.ok(!firstPass.includes('/\\|+/g'))
    assert.ok(firstPass.includes('if (options.preserveTableHtml === false) return false;'))

    // Running a second and third time must be an exact no-op.
    await applyUnifiedDiffIdempotent(patchPath, tempPkg)
    await applyUnifiedDiffIdempotent(patchPath, tempPkg)
    const secondPass = await readFile(targetFile, 'utf8')
    assert.equal(secondPass, firstPass)
  } finally {
    await rm(tempPkg, { recursive: true, force: true })
  }
})
