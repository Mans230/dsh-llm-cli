/**
 * Packaging smoke test: the Hermes registry is loaded by a module imported from
 * `index.js`, so both the loader and its JSON snapshot must be inside the npm
 * tarball. `npm pack --dry-run --json` reports the would-be file list without
 * touching the registry.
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
  'src/command-bridge/providers/hermes.js',
  'src/command-bridge/providers/hermes-commands.json',
]) {
  assert(files.has(required), `${required} is included in the packed tarball`)
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert(pkg.files.includes('src/command-bridge'), 'package.json publishes src/command-bridge')

console.log('ok  command-bridge-hermes-pack.test')
