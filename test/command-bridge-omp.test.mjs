/**
 * OMP command-catalog loader.
 *
 * The committed fixture was captured from `omp --mode rpc --no-session`
 * (see test/probes/omp-probe.mjs). These tests only parse that snapshot or
 * drive a fake RPC spawner; they never launch the real CLI.
 */
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createOmpCatalogLoader,
  loadCatalog,
  parseCatalog,
  redactPaths,
} from '../src/command-bridge/providers/omp.js'

const fixture = JSON.parse(
  readFileSync(new URL('./probes/fixtures/omp-commands.json', import.meta.url), 'utf8'),
)

function fakeRpcChild() {
  const child = new EventEmitter()
  const written = []
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdout.setEncoding = () => {}
  child.stderr.setEncoding = () => {}
  child.stdin = new EventEmitter()
  child.stdin.write = (line) => {
    written.push(line)
    return true
  }
  child.pid = 4242
  child.exitCode = null
  child.kill = () => {}
  return { child, written }
}

test('parses the committed OMP fixture as 50 builtin commands', () => {
  const commands = parseCatalog(fixture)

  assert.equal(commands.length, 50)
  assert.equal(commands.filter((command) => command.source === 'builtin').length, 50)
  assert.equal(new Set(commands.map((command) => command.name)).size, 50)
  assert.ok(commands.every((command) => command.execution !== undefined))
  assert.ok(commands.every((command) => !command.name.startsWith('/')))

  const model = commands.find((command) => command.name === 'model')
  assert.ok(model, 'model is in the fixture')
  assert.equal(model.name, 'model', 'the catalog keeps the bare name; registration prefixes later')
  assert.deepEqual(model.aliases, ['models'])
  assert.equal(model.inputHint, '[model]')
  assert.equal(model.execution, 'protocol')
  assert.deepEqual(commands.find((command) => command.name === 'force').aliases, ['force:'])

  const security = commands.find((command) => command.name === 'security')
  assert.ok(security, 'security is in the fixture')
  assert.ok(
    security.subcommands.some((subcommand) => subcommand.name === 'status'),
    'subcommands are mapped',
  )
  assert.equal(security.execution, 'protocol')

  const executions = commands.reduce((counts, command) => {
    counts[command.execution] = (counts[command.execution] || 0) + 1
    return counts
  }, {})
  assert.deepEqual(executions, { protocol: 47, interactive: 3 })

  const interactive = commands
    .filter((command) => command.execution === 'interactive')
    .map((command) => command.name)
    .sort()
  assert.deepEqual(interactive, ['share', 'stats', 'trace'])

  assert.equal(commands.find((command) => command.name === 'browser').execution, 'protocol')
  assert.equal(commands.find((command) => command.name === 'handoff').execution, 'protocol')
  assert.equal(commands.find((command) => command.name === 'todo').execution, 'protocol')
  assert.equal(commands.find((command) => command.name === 'compact').execution, 'protocol')
  assert.ok(commands.every((command) => command.execution !== 'pty'))
})

test('does not apply TUI-only names to catalog builtins', () => {
  const commands = parseCatalog({
    commands: [
      { name: 'settings', description: 'Settings UI', source: 'builtin' },
      { name: 'help', description: 'Help', source: 'builtin' },
      { name: 'trace', description: 'Open the trace dashboard', source: 'builtin' },
      { name: 'trace', description: 'A user command named trace', source: 'custom' },
    ],
  })

  assert.equal(commands[0].execution, 'protocol', 'settings is TUI-only, not a catalog class')
  assert.equal(commands[1].execution, 'protocol', 'TUI-only help is not classified from the catalog')
  assert.equal(commands[2].execution, 'interactive', 'trace is a builtin interactive command')
  assert.equal(commands[3].execution, 'protocol', 'the interactive set is for builtins only')
})

test('maps skill, custom, file and extension sources without dropping user commands', () => {
  const commands = parseCatalog({
    commands: [
      { name: 'skill:demo', description: 'A skill', source: 'skill' },
      {
        name: 'deploy',
        description: 'A custom command',
        aliases: ['ship'],
        input: { hint: '[env]' },
        subcommands: [{ name: 'prod', description: 'Production', usage: 'prod [--dry]' }],
        source: 'custom',
      },
      { name: 'project-cmd', description: 'A project file command', source: 'file' },
      { name: 'from-extension', description: 'An extension command', source: 'extension' },
      { name: 'mystery', description: 'An unknown source', source: 'unknown' },
    ],
  })

  assert.equal(commands.length, 5, 'user-sourced commands are kept')
  assert.deepEqual(
    commands.map((command) => command.source),
    ['skill', 'custom', 'file', 'plugin', 'plugin'],
  )

  const deploy = commands.find((command) => command.name === 'deploy')
  assert.deepEqual(deploy.aliases, ['ship'])
  assert.equal(deploy.inputHint, '[env]')
  assert.deepEqual(deploy.subcommands, [
    { name: 'prod', description: 'Production', usage: 'prod [--dry]' },
  ])
  assert.equal(deploy.execution, 'protocol')
})

test('redacts absolute paths from descriptions, hints and subcommands', () => {
  const [command] = parseCatalog({
    commands: [{
      name: 'leaky',
      description: String.raw`Wrote C:\Users\Alice\secret.txt and /home/alice/private and /var/log/app.log`,
      input: { hint: String.raw`/home/alice/notes.md` },
      subcommands: [{
        name: 'open',
        description: String.raw`Reads /etc/shadow`,
        usage: String.raw`/usr/local/bin/tool --flag`,
      }],
      source: 'builtin',
    }],
  })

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

test('accepts a correlated RPC response and reports the ready version', async () => {
  const { child, written } = fakeRpcChild()
  const loader = createOmpCatalogLoader({
    spawn: () => child,
    killTree: () => {},
    bin: 'fake-omp',
    timeoutMs: 1_000,
    now: () => 123,
    readVersion: () => 'from-binary',
  })

  const pending = loader('omp')
  assert.equal(written.length, 1, 'the catalog request was written')
  assert.deepEqual(JSON.parse(written[0]), { type: 'get_available_commands', id: 'catalog' })

  child.stdout.emit('data', `${JSON.stringify({ type: 'ready', version: '19.4.5' })}\n`)
  child.stdout.emit('data', `${JSON.stringify({
    type: 'response',
    id: 'catalog',
    success: true,
    data: {
      commands: [{
        name: 'model',
        description: 'Show current model selection',
        aliases: ['models'],
        input: { hint: '[model]' },
        source: 'builtin',
      }],
    },
  })}\n`)

  const catalog = await pending
  assert.equal(catalog.provider, 'omp')
  assert.equal(catalog.fetchedAt, 123)
  assert.equal(catalog.version, '19.4.5')
  assert.equal(catalog.commands.length, 1)
  assert.equal(catalog.commands[0].name, 'model')
  assert.equal(catalog.commands[0].execution, 'protocol')
})

test('accepts the unsolicited available_commands_update event', async () => {
  const { child } = fakeRpcChild()
  const loader = createOmpCatalogLoader({
    spawn: () => child,
    killTree: () => {},
    timeoutMs: 1_000,
    readVersion: () => '19.4.5',
  })

  const pending = loader()
  child.stdout.emit('data', `${JSON.stringify({
    type: 'available_commands_update',
    data: {
      commands: [{ name: 'trace', description: 'Open the trace dashboard', source: 'builtin' }],
    },
  })}\n`)

  const catalog = await pending
  assert.equal(catalog.provider, 'omp')
  assert.equal(catalog.version, '19.4.5')
  assert.equal(catalog.commands.length, 1)
  assert.equal(catalog.commands[0].execution, 'interactive')
})

test('rejects a failed correlated response with the RPC error', async () => {
  const { child } = fakeRpcChild()
  const loader = createOmpCatalogLoader({
    spawn: () => child,
    killTree: () => {},
    timeoutMs: 1_000,
  })

  const pending = loader('omp')
  child.stdout.emit('data', `${JSON.stringify({
    type: 'response',
    id: 'catalog',
    success: false,
    error: { message: 'catalog unavailable' },
  })}\n`)

  await assert.rejects(pending, /get_available_commands failed: catalog unavailable/)
})

test('times out with a clear error and kills the process tree', async () => {
  const { child, written } = fakeRpcChild()
  const killed = []
  let spawned
  const loader = createOmpCatalogLoader({
    spawn: (bin, args, options) => {
      spawned = { bin, args, options }
      return child
    },
    killTree: (target) => killed.push(target),
    bin: 'fake-omp',
    timeoutMs: 25,
  })

  await assert.rejects(() => loader('omp'), /omp RPC catalog request timed out after 25ms/)

  assert.ok(spawned, 'the loader spawned a process')
  assert.equal(spawned.bin, 'fake-omp')
  assert.deepEqual(spawned.args, ['--mode', 'rpc', '--no-session'])
  assert.equal(written.length, 1)
  assert.equal(killed.length, 1, 'the process tree is killed in finally')
  assert.equal(killed[0], child)
})

test('aborts a pending RPC and kills the process tree', async () => {
  const { child } = fakeRpcChild()
  const killed = []
  const controller = new AbortController()
  const loader = createOmpCatalogLoader({
    spawn: () => child,
    killTree: (target) => killed.push(target),
    timeoutMs: 1_000,
  })

  const pending = loader(controller.signal)
  controller.abort(new Error('stop now'))

  await assert.rejects(pending, /stop now/)
  assert.deepEqual(killed, [child])
})

for (const stream of ['stdin', 'stdout', 'stderr']) {
  test(`settles with a clear error when the ${stream} pipe errors`, async () => {
    const { child } = fakeRpcChild()
    const killed = []
    const loader = createOmpCatalogLoader({
      spawn: () => child,
      killTree: (target) => killed.push(target),
      timeoutMs: 1_000,
    })

    const pending = loader('omp')
    const error = new Error('write EPIPE')
    error.code = 'EPIPE'
    child[stream].emit('error', error)

    await assert.rejects(
      pending,
      new RegExp(`omp RPC ${stream} pipe error: write EPIPE`),
    )
    assert.deepEqual(killed, [child], 'the process tree is killed after a pipe error')
  })
}

test('exports the ProviderBridge-facing loadCatalog', () => {
  assert.equal(typeof loadCatalog, 'function')
})

