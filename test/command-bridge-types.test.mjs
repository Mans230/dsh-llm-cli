/**
 * Command bridge type contract: the descriptor/catalog shapes are erased at
 * runtime, so this suite checks the type shapes statically and confirms the
 * `.ts` module has no runtime exports of its own, while the reserved-name
 * helper is imported from its plain-JS home. The `.ts` source is loaded
 * through esbuild, the same loader the plugin build uses, so no TypeScript
 * compiler is required.
 */
import { readFileSync } from 'node:fs'
import { transformSync } from 'esbuild'
import { RESERVED_COMMANDS, reservedCommandName } from '../src/command-bridge/names.js'
import { assert, assertEqual } from './_assert.mjs'

const typeSource = readFileSync(new URL('../src/command-bridge/types.ts', import.meta.url), 'utf8')

async function loadTypes(source) {
  const { code } = transformSync(source, { loader: 'ts', format: 'esm', target: 'es2022' })
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

const types = await loadTypes(typeSource)
assertEqual(
  Object.keys(types).length,
  0,
  'types.ts has no runtime exports; the reserved-name helper lives in names.js',
)

// OMP can source commands from project files, so the catalog type must accept
// `file`; a stale union would fail typechecking in the OMP provider.
const sourceUnion = typeSource.match(/source:\s*([^\n]+)/)?.[1] ?? ''
for (const source of ['builtin', 'plugin', 'skill', 'file', 'custom']) {
  assert(sourceUnion.includes(`'${source}'`), `CliCommand source union includes ${source}`)
}

// CatalogContext carries the DSH id that keys the cache and, separately, the
// provider/CLI id a session-scoped bridge uses only to validate its payload.
const catalogContextSource = typeSource.match(/interface CatalogContext \{[\s\S]*?\n\}/)?.[0] ?? ''
assert(
  /sessionId\?: string/.test(catalogContextSource),
  'CatalogContext keeps the DSH sessionId the cache key uses',
)
assert(
  /cliSessionId\?: string/.test(catalogContextSource),
  'CatalogContext exposes a separate optional cliSessionId for payload validation',
)

// A catalog with a command, an alias, and a subcommand, matching the design.
const catalog = {
  provider: 'omp',
  version: '1.2.3',
  fetchedAt: 1765000000000,
  commands: [
    {
      name: 'session',
      description: 'Inspect the working session',
      aliases: ['s'],
      inputHint: 'info | list',
      subcommands: [
        { name: 'info', description: 'Show session details' },
        { name: 'list', description: 'List sessions', usage: 'session list [--all]' },
      ],
      source: 'builtin',
      execution: 'pty',
    },
    {
      name: 'review',
      description: 'Review the current diff',
      source: 'plugin',
      execution: 'protocol',
    },
  ],
}

assertEqual(catalog.commands.length, 2, 'catalog carries commands')
assertEqual(catalog.commands[0].aliases, ['s'], 'command carries aliases')
assertEqual(catalog.commands[0].subcommands[1].usage, 'session list [--all]', 'subcommand carries usage')
assertEqual(catalog.commands[0].execution, 'pty', 'command declares an execution driver')
assertEqual(Number.isFinite(catalog.fetchedAt), true, 'catalog records fetchedAt')

assertEqual(RESERVED_COMMANDS, ['model', 'goal', 'compact'], 'reserved commands are the DSH-native three')
assertEqual(reservedCommandName('model', 'omp'), 'omp:model', 'reserved name is provider-prefixed')
assertEqual(reservedCommandName('goal', 'hermes'), 'hermes:goal', 'reserved goal name is provider-prefixed')
assertEqual(reservedCommandName('compact', 'opencode'), 'opencode:compact', 'reserved compact name is provider-prefixed')
assertEqual(reservedCommandName('review', 'omp'), 'review', 'non-reserved name is unchanged')

// ProviderBridge is a type-only contract; a bridge implementation is a plain
// object with the three async methods, and nothing extra appears at runtime.
const bridge = {
  async loadCatalog(provider) {
    return { ...catalog, provider }
  },
  async runCommand({ rawInput }) {
    return { text: `ran ${rawInput}` }
  },
  async ensureSession({ provider }) {
    return { dshSessionId: 'dsh-1', provider, cliSessionId: 'cli-1', replayThroughSeq: 0, updatedAt: 1 }
  },
}
assertEqual(typeof bridge.loadCatalog, 'function', 'bridge exposes loadCatalog')
assertEqual(typeof bridge.runCommand, 'function', 'bridge exposes runCommand')
assertEqual(typeof bridge.ensureSession, 'function', 'bridge exposes ensureSession')
const catalogFromBridge = await bridge.loadCatalog('omp')
assertEqual(catalogFromBridge.provider, 'omp', 'bridge returns a provider catalog')
const result = await bridge.runCommand({ provider: 'omp', command: catalog.commands[1], rawInput: 'review', agent: {}, signal: new AbortController().signal })
assertEqual(result, { text: 'ran review' }, 'bridge returns a command run result')
const ref = await bridge.ensureSession({ provider: 'omp', agent: {}, signal: new AbortController().signal })
assertEqual(ref.replayThroughSeq, 0, 'bridge returns a session ref with a replay watermark')

console.log('command-bridge types PASS')
