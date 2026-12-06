/**
 * Pack smoke test: the published tarball must contain the command bridge.
 *
 * `index.js` imports `./src/command-bridge/...` at runtime, so a missing
 * `files` entry would publish an entry point that cannot load. `npm pack
 * --dry-run --json` reports exactly the files npm would ship.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, assertEqual } from './_assert.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = ['pack', '--dry-run', '--json', '--ignore-scripts']

// Prefer a concrete npm-cli.js so the probe never needs a shell. `npm execpath`
// is set while running under `npm test`; the node-adjacent and APPDATA
// layouts cover a direct `node test/...` run.
function npmCli() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js') : undefined,
  ]
  return candidates.find((candidate) => typeof candidate === 'string'
    && candidate.endsWith('npm-cli.js')
    && existsSync(candidate))
}

const cli = npmCli()
const result = cli === undefined
  ? spawnSync('npm pack --dry-run --json --ignore-scripts', { cwd: root, encoding: 'utf8', shell: true, windowsHide: true })
  : spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', windowsHide: true })

assertEqual(result.status, 0, `npm pack --dry-run succeeds\n${result.stderr ?? ''}`)

let entries
try {
  entries = JSON.parse(result.stdout)
} catch (error) {
  throw new Error(`npm pack --dry-run did not return JSON: ${String(error)}\n${result.stdout}`)
}
assert(Array.isArray(entries) && entries.length === 1, 'one package is reported')
const files = entries[0]?.files
assert(Array.isArray(files), 'the pack report lists files')
const paths = new Set(files.map((file) => String(file.path).replace(/\\/g, '/')))

for (const file of [
  'index.js',
  'src/command-bridge/bridge.js',
  'src/command-bridge/register.js',
  'src/command-bridge/handler.js',
  'src/command-bridge/safety.js',
  'src/command-bridge/catalog-cache.js',
  'src/command-bridge/catalog-key.js',
  'src/command-bridge/names.js',
  'src/command-bridge/pty-runner.js',
  'src/command-bridge/session-map.js',
  'src/command-bridge/session-lock.js',
  'src/command-bridge/interactive.js',
  'src/command-bridge/types.ts',
  'src/command-bridge/providers/omp.js',
  'src/command-bridge/providers/omp-session.js',
  'src/command-bridge/providers/grok.js',
  'src/command-bridge/providers/opencode.js',
  'src/command-bridge/providers/hermes.js',
  'src/command-bridge/providers/hermes-commands.json',
  'src/command-bridge/providers/codex.js',
  'src/command-bridge/providers/codex-session.js',
  'src/command-bridge/fixtures/codex-commands-0.172.0.json',
  'src/command-bridge/fixtures/opencode-tui-commands-2.4.2.json',
]) {
  assert(paths.has(file), `the packed tarball contains ${file}`)
}

// The runtime import graph must not point at an unpacked module.
const source = readFileSync(join(root, 'index.js'), 'utf8')
for (const match of source.matchAll(/from '(\.\/src\/command-bridge\/[^']+)'/g)) {
  assert(paths.has(match[1].slice(2)), `${match[1]} resolves inside the tarball`)
}

console.log('command-bridge pack PASS')
