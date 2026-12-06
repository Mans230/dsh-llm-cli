/**
 * Hermes command catalog loader.
 *
 * The corrected registry snapshot (90 built-ins from
 * `hermes_cli/commands.py::COMMAND_REGISTRY`) is authoritative for the command
 * metadata. `docs/superpowers/specs/hermes-command-classification.md` is
 * authoritative for the bridge execution class (56 protocol, 23 pty,
 * 11 interactive), which is deliberately *not* the fixture's `driver` field.
 *
 * The loader must keep the raw source facts (`executor`, `driver`,
 * `category`, `cli_only`, `gateway_only`, `desktop`) and add the bridge facts
 * (`execution`, `available`, `localReachable`, `modelCalling`, `spendsTokens`)
 * separately, so a refusal can never be mistaken for a runnable command.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import {
  HERMES_PROVIDER,
  catalogScope,
  catalogKey,
  loadCatalog,
  parseRegistry,
  redactPaths,
  createHermesCatalogState,
  DEFAULT_REGISTRY_FILE,
  AUTHORITATIVE_EXECUTION,
  isRunnable,
} from '../src/command-bridge/providers/hermes.js'

const fixture = JSON.parse(
  readFileSync(new URL('./probes/fixtures/hermes-commands.json', import.meta.url), 'utf8'),
)
const shipped = JSON.parse(readFileSync(DEFAULT_REGISTRY_FILE, 'utf8'))

function assertThrows(fn, message) {
  let error
  try { fn() } catch (thrown) { error = thrown }
  if (!error) throw new Error(`assertion failed: ${message}`)
  return error
}

async function assertRejects(fn, message) {
  let error
  try { await fn() } catch (thrown) { error = thrown }
  if (!error) throw new Error(`assertion failed: ${message}`)
  return error
}

function byName(catalog) {
  return new Map(catalog.commands.map((command) => [command.name, command]))
}

function countExecutions(rows, execution) {
  let count = 0
  for (const value of rows.values()) {
    if (value === execution) count += 1
  }
  return count
}

function parseAuthorityDoc(text) {
  const rows = new Map()
  const pattern = /^\|\s*`([a-z0-9_-]+)`\s*\|.*\|\s*(?:builtin|custom)\s*\|\s*[^|]*\|\s*(protocol|pty|interactive)\s*\|/
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(pattern)
    if (match) rows.set(match[1], match[2])
  }
  return rows
}

function assertAuthorityComplete(rows) {
  assertEqual(rows.size, 90, 'the classification doc has 90 command rows')
  assertEqual(countExecutions(rows, 'protocol'), 56, 'the doc has 56 protocol rows')
  assertEqual(countExecutions(rows, 'pty'), 23, 'the doc has 23 pty rows')
  assertEqual(countExecutions(rows, 'interactive'), 11, 'the doc has 11 interactive rows')
  for (const command of fixture.commands) {
    assert(rows.has(command.name), `${command.name} has an authority row`)
  }
  assertEqual(
    Object.keys(AUTHORITATIVE_EXECUTION).length,
    90,
    'the loader map has 90 rows',
  )
  for (const [name, execution] of Object.entries(AUTHORITATIVE_EXECUTION)) {
    assertEqual(rows.get(name), execution, `${name} matches the classification doc`)
  }
}

// 1. The corrected fixture and the shipped registry agree.
assertEqual(shipped, fixture, 'the shipped registry matches the probe fixture')
const catalog = await loadCatalog('hermes', undefined, { registry: fixture })
assertEqual(catalog.provider, 'hermes', 'the catalog keeps the provider name')
assertEqual(catalog.commands.length, 90, 'the registry has 90 commands')
assertEqual(
  catalog.commands.filter((command) => command.source === 'builtin').length,
  90,
  'every advertised command is a built-in',
)
assert(Number.isFinite(catalog.fetchedAt), 'fetchedAt is a timestamp')
assertEqual(HERMES_PROVIDER, 'hermes', 'the provider id is exported')
assertEqual(catalogScope, 'provider', 'built-ins are provider-scoped')

// The shipped registry is the default source; no live registry is required.
const defaultCatalog = await loadCatalog()
assertEqual(defaultCatalog.commands.length, 90, 'the shipped registry is the default')

// 2. Execution classes come from the classification authority, not `driver`.
const counts = catalog.commands.reduce((tally, command) => {
  tally[command.execution] = (tally[command.execution] || 0) + 1
  return tally
}, {})
assertEqual(counts.protocol, 56, '56 protocol commands')
assertEqual(counts.pty, 23, '23 pty commands')
assertEqual(counts.interactive, 11, '11 interactive commands')
assert(
  catalog.commands.every((command) =>
    ['protocol', 'pty', 'interactive'].includes(command.execution)),
  'every command has a bridge execution class',
)

// 2b. The embedded authority map and the classification doc agree exactly.
const authorityDoc = readFileSync(
  new URL('../docs/superpowers/specs/hermes-command-classification.md', import.meta.url),
  'utf8',
)
const authorityRows = parseAuthorityDoc(authorityDoc)
assertAuthorityComplete(authorityRows)
assertEqual(
  catalog.commands.filter((command) => command.unclassified === true).length,
  0,
  'every fixture command has an authority classification',
)
assert(
  catalog.commands.every((command) => AUTHORITATIVE_EXECUTION[command.name] !== undefined),
  'every catalog command has an authority row',
)

// A lost interactive row must fail the invariant, even if the total is not
// otherwise noticed. `model` is one of the 11 interactive rows.
assertThrows(() => {
  const lost = new Map(authorityRows)
  lost.delete('model')
  assertAuthorityComplete(lost)
}, 'a lost interactive row fails the authority invariant')

// 3. `executor` and `driver` are separate source facts.
const commands = byName(catalog)
assertEqual(commands.get('profile').executor, 'registry', 'registry executors survive')
assertEqual(commands.get('profile').driver, 'headless', 'the fixture driver survives')
assertEqual(commands.get('profile').execution, 'protocol', 'the registry formatter is protocol')
assertEqual(
  catalog.commands.filter((command) => command.executor === 'registry').length,
  5,
  'the five registry-owned formatters keep their executor',
)

const history = commands.get('history')
assertEqual(history.executor, 'handler', 'history is dispatched by a handler')
assertEqual(history.driver, 'pty', 'the fixture calls history pty')
assertEqual(history.execution, 'protocol', 'classification makes history a protocol read')

const approve = commands.get('approve')
assertEqual(approve.executor, 'handler', 'approve is a handler command')
assertEqual(approve.driver, 'headless', 'approve runs on the headless dispatcher')
assertEqual(approve.execution, 'interactive', 'approve is an approval confirmation')
assert(history.executor !== history.driver, 'executor is not an alias for driver')

// 4. The model-calling and paid-model subsets are flagged.
for (const name of ['plan', 'learn', 'init', 'moa', 'blueprint']) {
  assertEqual(commands.get(name).sendsPrompt, true, `${name} returns a send directive`)
  assertEqual(commands.get(name).modelCalling, true, `${name} spends model tokens`)
}
assert(commands.get('status').modelCalling !== true, 'a read command is not model-calling')
assert(commands.get('status').sendsPrompt !== true, 'a read command does not send a prompt')
assertEqual(commands.get('goal').mayStartTurn, true, 'goal text starts a turn')
assertEqual(commands.get('plan').mayStartTurn, true, 'a send command starts a turn')
assert(commands.get('status').mayStartTurn !== true, 'a read command cannot start a turn')
assertEqual(commands.get('compress').spendsTokens, true, 'compress makes a paid LLM call')
assert(commands.get('status').spendsTokens !== true, 'a read command spends no tokens')

// 5. Availability is one runnable predicate: classified and locally reachable.
assert(catalog.commands.every((command) => typeof command.available === 'boolean'),
  'every command has an availability verdict')
assert(isRunnable(commands.get('status')), 'a read command is runnable')
assert(isRunnable(commands.get('clear')), 'a local pty command is runnable through the CLI')
for (const name of ['approve', 'deny']) {
  const command = commands.get(name)
  assertEqual(command.gateway_only, true, `${name} keeps the gateway_only source fact`)
  assertEqual(command.available, true, `${name} is available`)
  assertEqual(command.localReachable, true, `${name} is answerable on a local session`)
  assert(isRunnable(command), `${name} satisfies the runnable predicate`)
}
for (const name of ['start', 'topic', 'sethome', 'mute', 'restart']) {
  const command = commands.get(name)
  assertEqual(command.gateway_only, true, `${name} stays gateway-only`)
  assertEqual(command.available, false, `${name} is not available`)
  assertEqual(command.localReachable, false, `${name} is not runnable on a local session`)
  assertMatch(command.refusalReason, /messaging/i, `${name} explains the refusal`)
  assert(!isRunnable(command), `${name} fails the runnable predicate`)
}

// 6. Aliases, input hints and subcommands survive.
const compress = commands.get('compress')
assert(compress.aliases.includes('compact'), 'compress keeps the compact alias')
assertEqual(commands.get('compact'), undefined, 'compact stays an alias, not a second command')
assert(commands.get('new').aliases.includes('reset'), 'new keeps the reset alias')
assert(commands.get('model').inputHint.includes('--provider'), 'input hints survive')
assertEqual(
  commands.get('worktree').subcommands.map((subcommand) => subcommand.name).join(','),
  'new,list,prune',
  'string subcommands normalize to named descriptors',
)
assertEqual(
  catalog.commands.filter((command) => Array.isArray(command.subcommands)).length,
  29,
  'all 29 advertised subcommand lists survive',
)

// 7. Reserved names survive for the registration layer to prefix.
const names = new Set(catalog.commands.map((command) => command.name))
assert(names.has('model'), 'model survives for /hermes:model')
assert(names.has('goal'), 'goal survives for /hermes:goal')
assert(names.has('compress'), 'compress keeps its native name')
assert(compress.aliases.includes('compact'), 'compact survives for /hermes:compact')

// 8. Cache keys are provider-wide unless a profile scopes them.
assertEqual(catalogKey('hermes'), 'hermes', 'no profile means provider-wide')
assertEqual(catalogKey(), 'hermes', 'the provider defaults to hermes')
assertEqual(catalogKey('hermes', { profile: 'work' }), 'hermes:work', 'a profile scopes the key')
assertEqual(catalogKey('hermes', { profile: '   ' }), 'hermes', 'a blank profile is provider-wide')
assertThrows(() => catalogKey(''), 'an empty provider cannot produce a key')

// 9. Alias collisions are loud, not silently skipped.
assertThrows(() => parseRegistry({
  commands: [
    { name: 'alpha', aliases: ['beta'], executor: 'handler', driver: 'headless' },
    { name: 'beta', executor: 'handler', driver: 'headless' },
  ],
}, { now: () => 1 }), 'an alias cannot shadow another command')
assertThrows(() => parseRegistry({
  commands: [
    { name: 'alpha', aliases: ['shared'], executor: 'handler', driver: 'headless' },
    { name: 'beta', aliases: ['shared'], executor: 'handler', driver: 'headless' },
  ],
}, { now: () => 1 }), 'two commands cannot share an alias')

// 10. Runtime skill/plugin commands refresh after load; removals fail closed.
const state = createHermesCatalogState(fixture, { now: () => 1_000 })
assertEqual(state.commands.length, 90, 'the state starts from the 90 built-ins')
assertEqual(state.catalog.fetchedAt, 1_000, 'the injected clock drives fetchedAt')
assert(state.isKnown('status'), 'built-ins are known')
assertEqual(state.assertRunnable('status').name, 'status', 'a read is runnable')
assertEqual(state.assertRunnable('approve').name, 'approve', 'an approval is runnable')
assertEqual(state.resolve('compact').spendsTokens, true, 'the compact alias carries the token cost')
assertThrows(() => state.assertRunnable('mute'), 'a messaging-only gateway command is refused')
assert(!state.isKnown('demo-skill'), 'runtime commands are unknown before a refresh')
assertThrows(() => state.assertKnown('demo-skill'), 'an unrefreshed runtime name fails closed')

const refreshed = state.refreshFromUpdate({
  commands: [
    { name: 'demo-skill', description: 'A runtime skill', source: 'skill', aliases: ['demo'] },
    { name: 'demo-plugin', description: 'A runtime plugin', source: 'plugin' },
  ],
})
assertEqual(refreshed.commands.length, 92, 'the refresh adds the runtime commands')
assert(state.isKnown('demo-skill') && state.isKnown('demo'), 'the runtime name and alias resolve')
assert(state.isKnown('demo-plugin'), 'the runtime plugin resolves')
const demo = state.resolve('demo-skill')
assertEqual(demo.name, 'demo-skill', 'the canonical runtime name resolves')
assertEqual(demo.source, 'skill', 'the runtime source survives')
assertEqual(demo.execution, 'protocol', 'a skill directive is submitted over the protocol path')
assertEqual(demo.modelCalling, true, 'a runtime skill can start a model turn')
assertEqual(demo.mayStartTurn, true, 'a runtime skill is serialized with turns')
assertEqual(demo.runtime, true, 'runtime commands are marked as such')
assertEqual(demo.available, true, 'a runtime skill is available')
assert(isRunnable(demo), 'a runtime skill is runnable')

const removed = state.refreshFromUpdate({
  skills: [{ name: 'other-skill', description: 'Another runtime skill' }],
})
assertEqual(removed.commands.length, 91, 'a replacement refresh adds one and removes two')
assert(!state.isKnown('demo-skill'), 'a removed runtime command is gone')
assert(!state.isKnown('demo'), 'a removed runtime alias is gone')
assert(state.isKnown('other-skill'), 'the replacement runtime command resolves')
assertThrows(() => state.assertKnown('demo-skill'), 'a removed runtime command fails closed')
assert(state.isKnown('status'), 'a runtime refresh never removes a built-in')
assertEqual(
  state.commands.filter((command) => command.source === 'builtin').length,
  90,
  'the built-in set is intact',
)

// A malformed refresh is atomic: the previous runtime set stays active.
assertThrows(
  () => state.refreshFromUpdate({ commands: [{ description: 'no usable name' }] }),
  'a malformed runtime update is rejected',
)
assert(state.isKnown('other-skill'), 'a rejected refresh keeps the previous runtime set')

// A runtime alias or canonical that shadows a built-in is refused atomically.
assertThrows(
  () => state.refreshFromUpdate({
    commands: [{ name: 'new-skill', source: 'skill', aliases: ['status'] }],
  }),
  'a runtime alias cannot shadow a built-in',
)
assert(!state.isKnown('new-skill'), 'a rejected alias collision leaves the state intact')
assertThrows(
  () => state.refreshFromUpdate({ commands: [{ name: 'status', source: 'skill' }] }),
  'a runtime command cannot shadow a built-in canonical',
)

// `refresh` reloads the built-in registry and adopts the new version atomically.
state.refresh(fixture)
assert(state.isKnown('status'), 'refresh keeps the built-in registry')
assert(state.isKnown('other-skill'), 'refresh does not silently drop the runtime set')
assertThrows(() => state.refresh({ commands: [] }), 'an empty registry cannot replace the catalog')
assert(state.isKnown('status'), 'a rejected registry refresh keeps the previous catalog')

const versionState = createHermesCatalogState({ ...fixture, version: '0.23.6' }, { now: () => 1 })
assertEqual(versionState.catalog.version, '0.23.6', 'the initial registry version is kept')
versionState.refresh({ ...fixture, version: '0.24.0' })
assertEqual(versionState.catalog.version, '0.24.0', 'refresh adopts the new registry version')
versionState.refresh({ ...fixture })
assertEqual(versionState.catalog.version, '0.24.0', 'a versionless refresh keeps the last version')

// 11. Absolute paths in user-visible text are redacted, including spaces.
assertEqual(
  redactPaths('Read C:\\Program Files\\Hermes\\config.yaml'),
  'Read <path>',
  'a spaced Windows path is redacted',
)
assertEqual(
  redactPaths('Read /home/me/My Docs/notes.txt'),
  'Read <path>',
  'a spaced POSIX path is redacted',
)
assertEqual(redactPaths('Use /tmp for scratch'), 'Use <path> for scratch', '/tmp is redacted')
assertEqual(
  redactPaths('See C:\\Program Files\\Hermes\\config.yaml, then /tmp'),
  'See <path>, then <path>',
  'two paths on one line are both redacted',
)
assertEqual(
  redactPaths('Read C:\\Users\\Administrator\\secret\\notes.txt and /home/me/.hermes/config.yaml'),
  'Read <path> and <path>',
  'a Windows and POSIX path separated by prose are both redacted',
)
assertEqual(redactPaths('Run /help or /status'), 'Run /help or /status',
  'slash commands survive single-segment root matching')
assertEqual(redactPaths('Try /goal show and /hermes:model'), 'Try /goal show and /hermes:model',
  'argument-bearing and namespaced slash commands survive')
assertEqual(redactPaths('Open /image /home/me/My Docs/photo.png'), 'Open /image <path>',
  'a slash command keeps its name while its path argument is redacted')

const windowsPath = 'C:\\Users\\Administrator\\secret\\notes.txt'
const posixPath = '/home/me/.hermes/config.yaml'
const dirty = parseRegistry({
  commands: [{
    name: 'dirty',
    description: `Reads ${windowsPath} and ${posixPath}`,
    inputHint: 'D:\\work\\file.md',
    executor: 'handler',
    driver: 'headless',
    subcommands: [{ name: 'go', description: `Writes ${posixPath}` }],
  }],
}, { now: () => 1 })
const dirtyCommand = dirty.commands[0]
assert(!dirtyCommand.description.includes(windowsPath), 'a Windows path is redacted')
assert(!dirtyCommand.description.includes(posixPath), 'a POSIX path is redacted')
assertMatch(dirtyCommand.description, /<path>/, 'the redaction marker is present')
assert(!dirtyCommand.inputHint.includes('D:\\work'), 'an input hint path is redacted')
assert(!dirtyCommand.subcommands[0].description.includes(posixPath),
  'a subcommand path is redacted')
assertMatch(redactPaths(`open ${posixPath}`), /<path>/, 'redactPaths is exported')

// 12. Unreadable or empty registries throw; an empty menu is never success.
assertThrows(() => parseRegistry({ commands: [] }), 'an empty command list throws')
assertThrows(() => parseRegistry({}), 'a registry without commands throws')
assertThrows(() => parseRegistry('not a registry'), 'unparseable text throws')

const scratch = mkdtempSync(join(tmpdir(), 'dsh-hermes-catalog-'))
try {
  await assertRejects(
    () => loadCatalog('hermes', undefined, { registryPath: join(scratch, 'missing.json') }),
    'a missing registry file rejects',
  )
  const invalid = join(scratch, 'invalid.json')
  writeFileSync(invalid, '{ not json', 'utf8')
  await assertRejects(
    () => loadCatalog('hermes', undefined, { registryPath: invalid }),
    'invalid registry JSON rejects',
  )
  const empty = join(scratch, 'empty.json')
  writeFileSync(empty, JSON.stringify({ commands: [] }), 'utf8')
  await assertRejects(
    () => loadCatalog('hermes', undefined, { registryPath: empty }),
    'an empty registry file rejects',
  )
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

// 13. A command missing from the classification fails closed, never as pty.
const future = parseRegistry({
  commands: [{
    name: 'future-command',
    description: 'Added by a newer Hermes',
    executor: 'handler',
    driver: 'headless',
  }],
}, { now: () => 1 })
assertEqual(future.commands[0].unclassified, true, 'an unclassified command is marked')
assertEqual(future.commands[0].available, false, 'an unclassified command is unavailable')
assertEqual(future.commands[0].localReachable, false, 'an unclassified command is not runnable')
assertMatch(future.commands[0].refusalReason, /not classified/i, 'the refusal explains why')
assert(!isRunnable(future.commands[0]), 'an unclassified command fails the runnable predicate')
assertEqual(future.commands[0].execution, 'interactive', 'an unknown command never defaults to pty')

// 14. Aborting the load rejects without returning a menu.
const controller = new AbortController()
controller.abort()
const aborted = await assertRejects(
  () => loadCatalog('hermes', controller.signal, { registry: fixture }),
  'an aborted load rejects',
)
assertEqual(aborted.name, 'AbortError', 'the abort error keeps its name')

console.log('ok  command-bridge-hermes.test')
