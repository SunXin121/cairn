import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lstat, mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyUnifiedDiffIdempotent, ensureVendorJunction } from '../scripts/postinstall.mjs'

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

test('ensureVendorJunction creates missing junction, replaces stale junction, and refuses real directories', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'cairn-vendor-junction-test-'))
  try {
    const extRoot = join(tempRoot, 'extension')
    const realNodeModules = join(extRoot, 'node_modules')
    const vendorDir = join(extRoot, 'vendor', 'edgeever')
    const vendorJunction = join(vendorDir, 'node_modules')
    const staleOldTarget = join(tempRoot, 'renamed-old-repo', 'extension', 'node_modules')

    await mkdir(realNodeModules, { recursive: true })
    await mkdir(vendorDir, { recursive: true })

    // 1. Missing junction -> created cleanly.
    await ensureVendorJunction(vendorJunction)
    let stat = await lstat(vendorJunction)
    assert.equal(stat.isSymbolicLink(), true)
    assert.equal(
      resolve(dirname(vendorJunction), await readlink(vendorJunction)).toLowerCase(),
      realNodeModules.toLowerCase(),
    )

    // 2. Stale junction from a renamed/moved repo folder -> self-healed cleanly.
    await rm(vendorJunction, { recursive: true, force: true })
    await symlink(staleOldTarget, vendorJunction, 'junction')
    assert.equal(
      resolve(dirname(vendorJunction), await readlink(vendorJunction)).toLowerCase(),
      staleOldTarget.toLowerCase(),
    )
    await ensureVendorJunction(vendorJunction)
    stat = await lstat(vendorJunction)
    assert.equal(stat.isSymbolicLink(), true)
    assert.equal(
      resolve(dirname(vendorJunction), await readlink(vendorJunction)).toLowerCase(),
      realNodeModules.toLowerCase(),
    )

    // 3. Real non-symlink directory -> refuses to overwrite.
    await rm(vendorJunction, { recursive: true, force: true })
    await mkdir(vendorJunction, { recursive: true })
    await assert.rejects(
      () => ensureVendorJunction(vendorJunction),
      /Unexpected vendor node_modules; refusing to overwrite/,
    )
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})
