/**
 * Packaging smoke test: the bridge modules are imported by the published
 * `index.js`, so they must be inside the npm tarball. `npm pack --dry-run`
 * reports the would-be file list without touching the registry.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, assertEqual } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const npmArgs = ['pack', '--dry-run', '--json', '--ignore-scripts']
// On Windows npm is a .cmd shim; passing one fixed command string avoids the
// Node 24 shell-plus-args deprecation while keeping the test dependency-free.
const result = process.platform === 'win32'
  ? spawnSync(`npm ${npmArgs.join(' ')}`, { cwd: root, encoding: 'utf8', shell: true })
  : spawnSync('npm', npmArgs, { cwd: root, encoding: 'utf8' })
assertEqual(result.status, 0, `npm pack --dry-run succeeds\n${result.stderr}`)

const start = result.stdout.indexOf('[')
assert(start >= 0, 'npm pack --dry-run emits JSON')
const packs = JSON.parse(result.stdout.slice(start))
const files = new Set((packs[0]?.files ?? []).map((entry) => entry.path))

for (const required of [
  'index.js',
  'src/command-bridge/session-map.js',
  'src/command-bridge/session-lock.js',
  'src/command-bridge/providers/omp-session.js',
]) {
  assert(files.has(required), `${required} is included in the packed tarball`)
}

// The runtime import graph must not point at an unpacked module.
const source = readFileSync(join(root, 'index.js'), 'utf8')
for (const match of source.matchAll(/from '(\.\/src\/command-bridge\/[^']+)'/g)) {
  assert(files.has(match[1].slice(2)), `${match[1]} resolves inside the tarball`)
}

console.log('command-bridge pack PASS')
