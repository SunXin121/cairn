import { lstat, readFile, readlink, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const extensionDir = fileURLToPath(new URL('..', import.meta.url))
const patchFile = join(extensionDir, 'vendor/edgeever/patches/@joplin%2Fturndown-plugin-gfm@1.0.68.patch')
const targetPkgDir = join(extensionDir, 'node_modules/@joplin/turndown-plugin-gfm')

/**
 * Parse a unified diff file into per-file hunk lists.
 */
export function parseUnifiedDiff(patchText) {
  const normalized = patchText.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const files = []
  let currentFile = null
  let currentHunk = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('diff --git ')) {
      currentFile = null
      currentHunk = null
      continue
    }
    if (line.startsWith('--- ')) {
      continue
    }
    if (line.startsWith('+++ ')) {
      const rawPath = line.slice(4).trim()
      const relPath = rawPath.startsWith('b/') ? rawPath.slice(2) : rawPath
      currentFile = { relPath, hunks: [] }
      files.push(currentFile)
      currentHunk = null
      continue
    }
    if (line.startsWith('@@ ')) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (!match || !currentFile) {
        throw new Error(`Malformed unified diff hunk header: ${line}`)
      }
      currentHunk = {
        oldStart: Number(match[1]),
        before: [],
        after: [],
      }
      currentFile.hunks.push(currentHunk)
      continue
    }
    if (!currentHunk) continue
    if (line === '\\ No newline at end of file') continue
    if (line === '' && i === lines.length - 1) continue

    const prefix = line[0]
    const content = line.slice(1)
    if (prefix === ' ') {
      currentHunk.before.push(content)
      currentHunk.after.push(content)
    } else if (prefix === '-') {
      currentHunk.before.push(content)
    } else if (prefix === '+') {
      currentHunk.after.push(content)
    } else {
      throw new Error(`Unexpected unified diff line: ${line}`)
    }
  }
  return files
}

function findSequence(lines, needle, preferredIndex) {
  if (needle.length === 0) return -1
  const matchesAt = (start) => {
    if (start < 0 || start + needle.length > lines.length) return false
    for (let j = 0; j < needle.length; j++) {
      if (lines[start + j] !== needle[j]) return false
    }
    return true
  }

  if (preferredIndex >= 0 && matchesAt(preferredIndex)) {
    return preferredIndex
  }

  const hits = []
  for (let idx = 0; idx <= lines.length - needle.length; idx++) {
    if (matchesAt(idx)) hits.push(idx)
  }
  if (hits.length === 0) return -1
  if (hits.length === 1) return hits[0]

  // Pick the closest match to the hunk's declared line number.
  hits.sort((a, b) => Math.abs(a - preferredIndex) - Math.abs(b - preferredIndex))
  return hits[0]
}

/**
 * Apply a unified diff to a target package directory idempotently.
 */
export async function applyUnifiedDiffIdempotent(patchPath = patchFile, pkgDir = targetPkgDir) {
  const patchText = await readFile(patchPath, 'utf8')
  const filePatches = parseUnifiedDiff(patchText)

  for (const filePatch of filePatches) {
    const filePath = join(pkgDir, filePatch.relPath)
    const rawContent = await readFile(filePath, 'utf8')
    const eol = rawContent.includes('\r\n') ? '\r\n' : '\n'
    const lines = rawContent.replace(/\r\n/g, '\n').split('\n')
    let changed = false
    let lineDelta = 0

    for (const hunk of filePatch.hunks) {
      const preferred = hunk.oldStart - 1 + lineDelta
      const beforeIdx = findSequence(lines, hunk.before, preferred)
      const afterIdx = findSequence(lines, hunk.after, preferred)

      // Check after first when after is a strict superset of before (pure insertion hunk),
      // so running postinstall twice does not insert the added line a second time!
      if (afterIdx !== -1 && (beforeIdx === -1 || afterIdx === beforeIdx)) {
        lineDelta += hunk.after.length - hunk.before.length
        continue
      }
      if (beforeIdx !== -1) {
        lines.splice(beforeIdx, hunk.before.length, ...hunk.after)
        lineDelta += hunk.after.length - hunk.before.length
        changed = true
        continue
      }
      throw new Error(
        `Unable to apply GFM patch hunk at line ${hunk.oldStart} in ${filePatch.relPath}: neither unpatched nor patched context matched`,
      )
    }

    if (changed) {
      await writeFile(filePath, lines.join(eol), 'utf8')
    }
  }
}

/**
 * Ensure vendor/edgeever/node_modules junction points to extension/node_modules,
 * self-healing stale symlinks/junctions left over from renamed or moved directories
 * while refusing to overwrite real non-symlink directories or files.
 */
export async function ensureVendorJunction(
  vendorNodeModules = join(extensionDir, 'vendor/edgeever/node_modules'),
) {
  const expectedTarget = resolve(dirname(vendorNodeModules), '../../node_modules')
  try {
    const stat = await lstat(vendorNodeModules)
    if (!stat.isSymbolicLink()) {
      throw new Error('Unexpected vendor node_modules; refusing to overwrite')
    }
    const actualTarget = resolve(dirname(vendorNodeModules), await readlink(vendorNodeModules))
    if (actualTarget.toLowerCase() !== expectedTarget.toLowerCase()) {
      await unlink(vendorNodeModules)
      await symlink('../../node_modules', vendorNodeModules, 'junction')
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await symlink('../../node_modules', vendorNodeModules, 'junction')
  }
}

/**
 * Ensure vendor/edgeever/node_modules junction points to extension/node_modules
 * and verify the @joplin/turndown-plugin-gfm patch is applied.
 */
export async function ensureVendorJunctionAndPatches() {
  await ensureVendorJunction()

  await applyUnifiedDiffIdempotent()

  const gfmPath = join(targetPkgDir, 'lib/turndown-plugin-gfm.cjs.js')
  const gfm = await readFile(gfmPath, 'utf8')
  if (!gfm.includes('options.preserveTableHtml === false') || !gfm.includes("replace(/\\|/g, '\\\\|')")) {
    throw new Error('Missing upstream GFM fix: run npm install in extension/')
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (isMain) {
  await ensureVendorJunctionAndPatches()
}
