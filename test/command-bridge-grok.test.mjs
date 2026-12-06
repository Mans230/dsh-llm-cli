/**
 * Grok command-catalog loader.
 *
 * The committed fixture was captured from `grok agent --no-leader stdio`
 * (see test/probes/grok-probe.mjs and docs/superpowers/specs/grok-session-probe.md).
 * These tests parse that snapshot or drive a fake ACP process; they never
 * launch the real CLI.
 */
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GROK_ACP_ARGS,
  catalogKey,
  catalogScope,
  createGrokCatalogLoader,
  createGrokCatalogState,
  grokBinaryCandidates,
  parseCatalog,
  redactPaths,
  resolveGrokBinary,
} from '../src/command-bridge/providers/grok.js'

const fixture = JSON.parse(
  readFileSync(new URL('./probes/fixtures/grok-commands.json', import.meta.url), 'utf8'),
)

function fakeAcpChild() {
  const child = new EventEmitter()
  const written = []
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdout.setEncoding = () => {}
  child.stderr.setEncoding = () => {}
  child.stdin = {
    write(line) {
      written.push(JSON.parse(line))
      return true
    },
  }
  child.pid = 4242
  child.exitCode = null
  child.kill = () => {}
  return { child, written }
}

function send(child, message) {
  child.stdout.emit('data', `${JSON.stringify(message)}\n`)
}

function updateFrame(commands, sessionId = 'abc') {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'available_commands_update', availableCommands: commands },
    },
  }
}

test('parses the committed fixture and keeps 51 advertised ACP commands', () => {
  const catalog = parseCatalog(fixture)

  assert.equal(catalog.provider, 'grok')
  assert.equal(catalog.version, 'grok 1.0.62 (1474f9cbdd91)')
  assert.equal(catalog.commands.length, 103, 'the fixture also records docs-only commands')

  const advertised = catalog.commands.filter((command) => command.availability === 'acp')
  assert.equal(advertised.length, 51)
  assert.equal(new Set(advertised.map((command) => command.name)).size, 51)
  assert.ok(advertised.every((command) => !command.name.startsWith('/')))
  assert.ok(advertised.every((command) => command.execution !== 'pty'))

  const sessionInfo = advertised.find((command) => command.name === 'session-info')
  assert.ok(sessionInfo, 'session-info is advertised')
  assert.deepEqual(sessionInfo.aliases, ['status', 'info'])
  assert.equal(sessionInfo.source, 'builtin')
  assert.equal(sessionInfo.execution, 'protocol')
  assert.equal(sessionInfo.classification, 'read-only')
  assert.equal(sessionInfo.origin, 'builtin')

  const skill = advertised.find((command) => command.name === 'android-client-development')
  assert.ok(skill, 'a user skill is advertised')
  assert.equal(skill.source, 'skill')
  assert.equal(skill.origin, 'skill:user')
  assert.equal(skill.qualifiedName, 'user:android-client-development')

  const workflow = advertised.find((command) => command.name === 'deep-research')
  assert.ok(workflow, 'a workflow is advertised')
  assert.equal(workflow.origin, 'workflow:builtin')
  assert.equal(workflow.inputHint, '<query>')
})

test('maps docs-only entries to pty and interactive entries to interactive', () => {
  const catalog = parseCatalog(fixture)

  const exportCommand = catalog.commands.find((command) => command.name === 'export')
  assert.equal(exportCommand.availability, 'docs-only')
  assert.equal(exportCommand.execution, 'pty')

  const settings = catalog.commands.find((command) => command.name === 'settings')
  assert.equal(settings.availability, 'docs-only')
  assert.equal(settings.execution, 'interactive')

  const feedback = catalog.commands.find((command) => command.name === 'feedback')
  assert.equal(feedback.availability, 'acp')
  assert.equal(feedback.execution, 'interactive')

  const compact = catalog.commands.find((command) => command.name === 'compact')
  assert.equal(compact.availability, 'acp')
  assert.equal(compact.execution, 'protocol')
})

test('catalogKey is session-scoped and requires a session id', () => {
  assert.equal(catalogScope, 'session')
  assert.equal(catalogKey('grok', { sessionId: 'abc' }), 'grok:abc')
  assert.equal(catalogKey('grok', { sessionId: 'def' }), 'grok:def')
  assert.throws(() => catalogKey('grok', {}), /session-scoped|sessionId/i)
  assert.throws(() => catalogKey('grok', { sessionId: '   ' }), /session-scoped|sessionId/i)
})

test('refreshFromUpdate replaces the advertised set and revokes removed commands', () => {
  const state = createGrokCatalogState(fixture)

  assert.equal(state.catalog.commands.length, 51)
  assert.equal(state.isAllowed('session-info'), true)
  assert.equal(state.isAllowed('status'), true, 'an advertised alias stays usable')
  assert.equal(state.isAllowed('settings'), false, 'a docs-only command is not ACP-safe')

  const next = state.refreshFromUpdate(updateFrame([
    { name: 'compact', description: 'Compress history' },
    { name: 'context', description: 'Show context usage' },
  ]))

  assert.equal(next.commands.length, 2)
  assert.deepEqual(next.commands.map((command) => command.name).sort(), ['compact', 'context'])
  assert.equal(state.isAllowed('compact'), true)
  assert.equal(state.isAllowed('session-info'), false, 'a removed command is no longer allowed')
  assert.equal(state.isAllowed('status'), false, 'its alias is revoked with it')
  assert.throws(() => state.assertAllowed('session-info'), /not advertised/i)
  assert.equal(state.resolve('context').name, 'context')
  assert.equal(state.resolve('session-info'), null)
})

test('a malformed or empty update throws and preserves the previous set', () => {
  const state = createGrokCatalogState(fixture)

  assert.throws(
    () => state.refreshFromUpdate(updateFrame([])),
    /empty|no commands/i,
  )
  assert.equal(state.catalog.commands.length, 51, 'an empty update never empties the menu')

  assert.throws(
    () => state.refreshFromUpdate({ sessionUpdate: 'available_commands_update' }),
    /commands|malformed|invalid/i,
  )
  assert.equal(state.catalog.commands.length, 51)

  assert.throws(
    () => state.refreshFromUpdate(updateFrame([{ description: 'no name' }])),
    /name/i,
  )
  assert.equal(state.catalog.commands.length, 51, 'a bad entry rejects the whole update')

  assert.throws(
    () => state.refreshFromUpdate({ nonsense: true }),
    /commands|malformed|invalid/i,
  )
  assert.equal(state.catalog.commands.length, 51)
})

test('redacts absolute paths from descriptions, hints and subcommands', () => {
  const catalog = parseCatalog(updateFrame([{
    name: 'leaky',
    description: String.raw`Reads C:\Users\Alice\secret.txt and /home/alice/private and /var/log/app.log`,
    input: { hint: String.raw`/home/alice/notes.md` },
    subcommands: [{
      name: 'open',
      description: String.raw`Reads /etc/shadow`,
      usage: String.raw`/usr/local/bin/tool --flag`,
    }],
  }]))

  const [command] = catalog.commands
  assert.match(command.description, /<path>/)
  assert.doesNotMatch(command.description, /C:\\Users|Alice|secret\.txt/)
  assert.doesNotMatch(command.description, /\/home\/alice|\/var\/log/)
  assert.equal(command.inputHint, '<path>')
  assert.doesNotMatch(command.subcommands[0].description, /\/etc\/shadow/)
  assert.doesNotMatch(command.subcommands[0].usage, /\/usr\/local/)
  assert.equal(redactPaths(String.raw`see D:\work\notes.md`), 'see <path>')
  assert.equal(
    redactPaths('see https://example.com/docs/page'),
    'see https://example.com/docs/page',
    'URLs are not mistaken for drive-letter paths',
  )
})

test('loads the advertised set from a live-style ACP handshake', async () => {
  const { child, written } = fakeAcpChild()
  const killed = []
  let spawned
  const loader = createGrokCatalogLoader({
    spawn: (bin, args, options) => {
      spawned = { bin, args, options }
      return child
    },
    killTree: (target) => killed.push(target),
    bin: 'host-grok',
    binArgs: ['node', 'grok-shim.js'],
    timeoutMs: 1_000,
    now: () => 123,
    readVersion: () => '1.0.62',
  })

  const pending = loader('grok', undefined, { sessionId: 'dsh-1', cwd: 'C:\\work' })

  assert.equal(spawned.bin, 'host-grok', 'the host route executable wins')
  assert.deepEqual(spawned.args, ['node', 'grok-shim.js', ...GROK_ACP_ARGS])

  assert.equal(written.length, 1)
  assert.equal(written[0].method, 'initialize')
  assert.deepEqual(written[0].params.clientCapabilities, {}, 'no unimplemented fs capability')
  send(child, { jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } })

  assert.equal(written.length, 2)
  assert.equal(written[1].method, 'session/new')
  assert.equal(written[1].params.cwd, 'C:\\work')
  send(child, { jsonrpc: '2.0', id: 2, result: { sessionId: 'cli-session-1' } })
  send(child, updateFrame([
    { name: 'compact', description: 'Compress history' },
    { name: 'session-info', description: 'Show details', input: null },
  ], 'cli-session-1'))

  const catalog = await pending
  assert.equal(catalog.provider, 'grok')
  assert.equal(catalog.fetchedAt, 123)
  assert.equal(catalog.version, '1.0.62')
  assert.equal(catalog.sessionId, 'cli-session-1')
  assert.deepEqual(catalog.commands.map((command) => command.name), ['compact', 'session-info'])
  assert.ok(catalog.commands.every((command) => command.execution === 'protocol'))
  assert.equal(killed.length, 1, 'the ACP process tree is killed in finally')
})

test('answers server requests before response-id matching', async () => {
  const { child, written } = fakeAcpChild()
  const loader = createGrokCatalogLoader({
    spawn: () => child,
    killTree: () => {},
    bin: 'fake-grok',
    timeoutMs: 1_000,
  })

  let settled = false
  const pending = loader('grok')
  pending.then(() => { settled = true }, () => { settled = true })

  // A server request with the same id as our initialize request must not be
  // mistaken for its response, and must not resolve or reject the loader.
  send(child, {
    jsonrpc: '2.0',
    id: 1,
    method: 'fs/read_text_file',
    params: { path: 'C:\\secret.txt' },
  })
  await Promise.resolve()
  assert.equal(settled, false, 'the initialize promise is still pending')
  assert.equal(written.length, 2, 'initialize plus the request error response')
  assert.deepEqual(written[1], {
    jsonrpc: '2.0',
    id: 1,
    error: { code: -32601, message: 'Client method not supported' },
  })
  assert.equal(written.some((message) => message.method === 'session/new'), false)

  // A permission request with id 2 is answered as cancelled, not confused
  // with the session/new response.
  send(child, {
    jsonrpc: '2.0',
    id: 2,
    method: 'session/request_permission',
    params: { sessionId: 's1', toolCall: {} },
  })
  assert.deepEqual(written.at(-1), {
    jsonrpc: '2.0',
    id: 2,
    result: { outcome: { outcome: 'cancelled' } },
  })

  // The real handshake still completes afterwards.
  send(child, { jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } })
  assert.equal(written.at(-1).method, 'session/new')
  send(child, { jsonrpc: '2.0', id: 2, result: { sessionId: 's1' } })
  send(child, updateFrame([{ name: 'compact', description: 'Compress history' }], 's1'))

  const catalog = await pending
  assert.equal(catalog.sessionId, 's1')
  assert.deepEqual(catalog.commands.map((command) => command.name), ['compact'])
})

test('resolves the default binary through the documented candidate list', () => {
  const home = join('C:\\Users', 'grok-test')
  const candidates = grokBinaryCandidates({ env: {}, platform: 'win32', home })
  assert.deepEqual(candidates.slice(0, 4), [
    join(home, '.grok', 'bin', 'grok.exe'),
    join(home, '.grok', 'bin', 'grok'),
    join(home, '.dsh', 'clis', 'grok', 'grok.exe'),
    join(home, '.dsh', 'clis', 'grok', 'grok'),
  ])
  assert.equal(candidates.at(-1), 'grok', 'PATH is the final fallback')

  const dshManaged = join(home, '.dsh', 'clis', 'grok', 'grok.exe')
  assert.equal(
    resolveGrokBinary({
      env: {},
      platform: 'win32',
      home,
      exists: (candidate) => candidate === dshManaged,
    }),
    dshManaged,
    'a missing ~/.grok/bin entry falls through to the DSH-managed install',
  )
  assert.equal(
    resolveGrokBinary({ env: {}, platform: 'win32', home, exists: () => false }),
    'grok',
    'when no candidate exists, resolution falls back to PATH',
  )
  assert.equal(
    resolveGrokBinary({ bin: 'C:\\custom\\grok.exe', exists: () => true }),
    'C:\\custom\\grok.exe',
    'an explicit host binary wins',
  )
  assert.equal(
    resolveGrokBinary({
      bin: ['C:\\missing\\grok.exe', 'C:\\installed\\grok.exe'],
      exists: (candidate) => candidate === 'C:\\installed\\grok.exe',
    }),
    'C:\\installed\\grok.exe',
    'an explicit candidate list is existence-checked',
  )
  assert.equal(
    resolveGrokBinary({ env: { GROK_BIN: 'D:\\tools\\grok.exe' }, exists: () => true }),
    'D:\\tools\\grok.exe',
    'GROK_BIN overrides the default list',
  )
})

test('fails clearly and kills the process when no advertised set arrives', async () => {
  const { child } = fakeAcpChild()
  const killed = []
  const loader = createGrokCatalogLoader({
    spawn: () => child,
    killTree: (target) => killed.push(target),
    timeoutMs: 25,
  })

  await assert.rejects(() => loader('grok'), /did not receive an advertised command set|timed out/i)
  assert.equal(killed.length, 1)
})

test('fails closed on an empty advertised set from ACP', async () => {
  const { child } = fakeAcpChild()
  const loader = createGrokCatalogLoader({
    spawn: () => child,
    killTree: () => {},
    timeoutMs: 1_000,
  })

  const pending = loader('grok')
  send(child, { jsonrpc: '2.0', id: 1, result: {} })
  send(child, { jsonrpc: '2.0', id: 2, result: { sessionId: 's1' } })
  send(child, updateFrame([]))

  await assert.rejects(pending, /empty|no commands|advertised/i)
})

test('spawns the documented ACP entry point', async () => {
  assert.deepEqual(GROK_ACP_ARGS, ['agent', '--no-leader', 'stdio'])
})
