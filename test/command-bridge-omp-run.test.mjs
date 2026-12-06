/**
 * OMP command execution over RPC.
 *
 * The fake transport reproduces the probe's event contract: a builtin command
 * streams `command_output` events and ends on the correlated `prompt` response
 * with `agentInvoked:false`. No test launches the real CLI.
 */
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createOmpBridge,
  DEFAULT_MAX_OUTPUT,
} from '../src/command-bridge/providers/omp.js'
import * as ompProvider from '../src/command-bridge/providers/omp.js'

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'omp-run-test-'))
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }))

const CATALOG = [
  {
    name: 'model',
    description: 'Show current model selection',
    aliases: ['models'],
    source: 'builtin',
    execution: 'protocol',
  },
  {
    name: 'session',
    description: 'Show or configure the current session',
    source: 'builtin',
    execution: 'protocol',
  },
  {
    name: 'security',
    description: 'Plan, run, inspect security scans',
    source: 'builtin',
    execution: 'protocol',
  },
  {
    name: 'compact',
    description: 'Compact the conversation',
    source: 'builtin',
    execution: 'protocol',
  },
  {
    name: 'trace',
    description: 'Open the trace dashboard',
    source: 'builtin',
    execution: 'interactive',
  },
]

const AGENT = { session: { id: 'dsh-1' } }

function mappedSessionMap(ref = {}) {
  const stored = new Map()
  stored.set('dsh-1:omp', {
    dshSessionId: 'dsh-1',
    provider: 'omp',
    cliSessionId: 'cli-1',
    replayThroughSeq: 0,
    updatedAt: 1,
    ...ref,
  })
  return {
    get(dshSessionId, provider) {
      return stored.get(`${dshSessionId}:${provider}`)
    },
  }
}

function fakeChild() {
  const child = new EventEmitter()
  const writes = []
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdout.setEncoding = () => {}
  child.stderr.setEncoding = () => {}
  child.stdin = new EventEmitter()
  child.stdin.write = (line) => {
    writes.push(line)
    return true
  }
  child.stdin.end = () => {}
  child.pid = 4242
  child.exitCode = null
  child.kill = () => {}
  return { child, writes }
}

function createHarness(options = {}) {
  const children = []
  const killed = []
  const { onSpawn, ...bridgeOptions } = options
  const bridge = createOmpBridge({
    catalog: CATALOG,
    spawn: (bin, args, spawnOptions) => {
      const fake = fakeChild()
      const info = { ...fake, bin, args, spawnOptions }
      children.push(info)
      onSpawn?.(info)
      return fake.child
    },
    killTree: (child) => {
      killed.push(child)
    },
    sessionMap: mappedSessionMap(),
    sessionDir: TEST_ROOT,
    timeoutMs: 500,
    turnTimeoutMs: 100,
    ...bridgeOptions,
  })
  return { bridge, children, killed }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await tick()
  }
  throw new Error(`timed out waiting for ${label}`)
}

function message(child, payload) {
  child.stdout.emit('data', `${JSON.stringify(payload)}\n`)
}

function withDeadline(promise, ms = 1_000) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`did not settle in ${ms}ms`)), ms)
      timer.unref?.()
    }),
  ])
}

function parsedWrites(entry) {
  return entry.writes.map((line) => JSON.parse(line))
}

test('rejects an unknown command and never prompts', async () => {
  const { bridge, children } = createHarness()

  await assert.rejects(
    () => bridge.runCommand({ provider: 'omp', command: { name: 'not-a-command' }, rawInput: '', agent: AGENT }),
    /not available in OMP/,
  )

  await tick()
  assert.equal(children.length, 0, 'an unknown command never reaches the CLI')
})

test('host-renders /help from the loaded catalog and never prompts', async () => {
  const { bridge, children } = createHarness()

  const result = await bridge.runCommand({ provider: 'omp', command: { name: 'help' }, rawInput: '', agent: AGENT })

  assert.match(result.text, /\/model/)
  assert.match(result.text, /\/session/)
  assert.match(result.text, /Show current model selection/)
  assert.equal(children.length, 0, '/help never launches OMP')
})

test('resolves an alias to the canonical catalog entry', async () => {
  const { bridge, children } = createHarness()

  const pending = bridge.runCommand({ provider: 'omp', command: { name: 'models' }, rawInput: 'x', agent: AGENT })
  await waitFor(() => children.length === 1, 'the RPC child')

  const [request] = parsedWrites(children[0])
  assert.deepEqual(request, { type: 'prompt', id: 'run', message: '/model x' })

  message(children[0].child, {
    id: 'run',
    command: 'prompt',
    success: true,
    data: { agentInvoked: false },
  })
  const result = await withDeadline(pending)
  assert.equal(result.status, undefined)
})

test('/session info uses get_session_stats and renders counts', async () => {
  const { bridge, children } = createHarness()

  const pending = bridge.runCommand({
    provider: 'omp',
    command: { name: 'session' },
    rawInput: 'info',
    agent: AGENT,
  })
  await waitFor(() => children.length === 1, 'the RPC child')

  const entry = children[0]
  assert.deepEqual(parsedWrites(entry), [{ type: 'get_session_stats', id: 'run' }])
  assert.ok(entry.args.includes('--resume'), 'the shared session is resumed')
  assert.equal(entry.args[entry.args.indexOf('--resume') + 1], 'cli-1')
  assert.match(entry.args[entry.args.indexOf('--session-dir') + 1], /omp[\\/]dsh-1$/)

  message(entry.child, {
    type: 'response',
    id: 'run',
    command: 'get_session_stats',
    success: true,
    data: {
      sessionId: 'cli-1',
      userMessages: 3,
      assistantMessages: 2,
      toolCalls: 4,
      toolResults: 4,
      totalMessages: 9,
    },
  })

  const result = await withDeadline(pending)
  assert.match(result.text, /user 3/)
  assert.match(result.text, /assistant 2/)
  assert.match(result.text, /total 9/)
})

test('captures command_output and settles on the prompt response without waiting for prompt_result', async () => {
  const { bridge, children } = createHarness()

  const pending = bridge.runCommand({
    provider: 'omp',
    command: { name: 'security' },
    rawInput: 'status',
    agent: AGENT,
  })
  await waitFor(() => children.length === 1, 'the RPC child')

  const entry = children[0]
  assert.deepEqual(parsedWrites(entry), [
    { type: 'prompt', id: 'run', message: '/security status' },
  ])

  message(entry.child, { type: 'command_output', text: 'Security is' })
  message(entry.child, { type: 'command_output', text: 'disabled.' })
  message(entry.child, {
    id: 'run',
    command: 'prompt',
    success: true,
    data: { agentInvoked: false },
  })

  const result = await withDeadline(pending, 500)
  assert.equal(result.text, 'Security is\ndisabled.')
  assert.equal(result.status, undefined)
})

test('a builtin command failure becomes a clear error', async () => {
  const { bridge, children } = createHarness()

  const pending = bridge.runCommand({
    provider: 'omp',
    command: { name: 'security' },
    rawInput: 'status',
    agent: AGENT,
  })
  await waitFor(() => children.length === 1, 'the RPC child')

  message(children[0].child, {
    id: 'run',
    command: 'prompt',
    success: false,
    error: { message: 'security is disabled' },
  })

  await assert.rejects(withDeadline(pending), /security is disabled/)
})

test('bare /compact prefers the dedicated RPC instead of a prompt turn', async () => {
  const { bridge, children } = createHarness()

  const pending = bridge.runCommand({
    provider: 'omp',
    command: { name: 'compact' },
    rawInput: '',
    agent: AGENT,
  })
  await waitFor(() => children.length === 1, 'the RPC child')
  assert.deepEqual(parsedWrites(children[0]), [{ type: 'compact', id: 'run' }])

  message(children[0].child, {
    type: 'response',
    id: 'run',
    command: 'compact',
    success: true,
    data: {},
  })
  assert.equal((await withDeadline(pending)).text, '/compact completed.')
})

test('agentInvoked:true does not hang and returns bounded output', async () => {
  const { bridge, children } = createHarness({ turnTimeoutMs: 25 })

  const pending = bridge.runCommand({
    provider: 'omp',
    command: { name: 'security' },
    rawInput: 'scan',
    agent: AGENT,
  })
  await waitFor(() => children.length === 1, 'the RPC child')

  message(children[0].child, {
    id: 'run',
    command: 'prompt',
    success: true,
    data: { agentInvoked: true },
  })
  message(children[0].child, { type: 'command_output', text: 'x'.repeat(20_000) })

  const result = await withDeadline(pending, 1_000)
  assert.equal(result.status, 'timeout')
  assert.ok(result.text.length <= DEFAULT_MAX_OUTPUT, 'output is bounded')
})

test('a timeout returns a timeout result and kills the process tree', async () => {
  const { bridge, children, killed } = createHarness({ timeoutMs: 20 })

  const result = await bridge.runCommand({
    provider: 'omp',
    command: { name: 'security' },
    rawInput: 'status',
    agent: AGENT,
  })

  assert.equal(result.status, 'timeout')
  await tick()
  assert.equal(children.length, 1)
  assert.deepEqual(killed, [children[0].child], 'the child is killed in finally')
})

test('cancellation returns a cancelled result and kills the process tree', async () => {
  const { bridge, children, killed } = createHarness({ timeoutMs: 1_000 })
  const controller = new AbortController()

  const pending = bridge.runCommand({
    provider: 'omp',
    command: { name: 'security' },
    rawInput: 'status',
    agent: AGENT,
    signal: controller.signal,
  })
  await waitFor(() => children.length === 1, 'the RPC child')
  controller.abort(new Error('stop'))

  const result = await withDeadline(pending)
  assert.equal(result.status, 'cancelled')
  await tick()
  assert.deepEqual(killed, [children[0].child])
})

test('two concurrent commands for one session serialize', async () => {
  const { bridge, children } = createHarness()

  const first = bridge.runCommand({
    provider: 'omp',
    command: { name: 'security' },
    rawInput: 'status',
    agent: AGENT,
  })
  await waitFor(() => children.length === 1, 'the first RPC child')

  const second = bridge.runCommand({
    provider: 'omp',
    command: { name: 'security' },
    rawInput: 'scans',
    agent: AGENT,
  })
  await tick()
  await tick()
  assert.equal(children.length, 1, 'the second command waits for the first writer')

  message(children[0].child, { type: 'command_output', text: 'first' })
  message(children[0].child, {
    id: 'run',
    command: 'prompt',
    success: true,
    data: { agentInvoked: false },
  })
  assert.equal((await withDeadline(first)).text, 'first')

  await waitFor(() => children.length === 2, 'the second RPC child')
  assert.deepEqual(parsedWrites(children[1]), [
    { type: 'prompt', id: 'run', message: '/security scans' },
  ])
  message(children[1].child, { type: 'command_output', text: 'second' })
  message(children[1].child, {
    id: 'run',
    command: 'prompt',
    success: true,
    data: { agentInvoked: false },
  })
  assert.equal((await withDeadline(second)).text, 'second')
})

test('an interactive builtin returns needsInput without launching OMP', async () => {
  const { bridge, children } = createHarness()

  const result = await bridge.runCommand({
    provider: 'omp',
    command: { name: 'trace' },
    rawInput: '',
    agent: AGENT,
  })

  assert.equal(result.needsInput, true)
  assert.match(result.text, /Open OMP/)
  assert.equal(children.length, 0)
})

test('ensureSession returns the mapped C3 ref', async () => {
  const { bridge } = createHarness()
  const ref = await bridge.ensureSession({ provider: 'omp', agent: AGENT })
  assert.equal(ref.dshSessionId, 'dsh-1')
  assert.equal(ref.provider, 'omp')
  assert.equal(ref.cliSessionId, 'cli-1')
})

test('ensureSession returns a deterministic placeholder when the map has no entry', async () => {
  const { bridge } = createHarness({ sessionMap: undefined })

  const first = await bridge.ensureSession({ provider: 'omp', agent: AGENT })
  const second = await bridge.ensureSession({ provider: 'omp', agent: AGENT })

  assert.equal(first.cliSessionId, '')
  assert.equal(first.provider, 'omp')
  assert.equal(first.replayThroughSeq, -1)
  assert.deepEqual(second, first, 'the placeholder is deterministic so OMP4 can wire it')
})

test('exports no prebuilt bridge: the host must inject C3 and C2', () => {
  assert.equal(ompProvider.ompBridge, undefined)
  assert.equal(ompProvider.runCommand, undefined)
  assert.equal(ompProvider.ensureSession, undefined)
  assert.equal(typeof ompProvider.createOmpBridge, 'function')
})

test('invalidateCatalog rejects a command the refreshed catalog no longer lists', async () => {
  let loads = 0
  const { bridge, children } = createHarness({
    catalog: undefined,
    loadCatalog: async () => {
      loads += 1
      return {
        provider: 'omp',
        commands: loads === 1 ? CATALOG : CATALOG.filter((command) => command.name !== 'security'),
      }
    },
  })

  const first = bridge.runCommand({
    provider: 'omp',
    command: { name: 'security' },
    rawInput: 'status',
    agent: AGENT,
  })
  await waitFor(() => children.length === 1, 'the first RPC child')
  message(children[0].child, {
    id: 'run',
    command: 'prompt',
    success: true,
    data: { agentInvoked: false },
  })
  await withDeadline(first)
  assert.equal(loads, 1)

  bridge.invalidateCatalog()
  await assert.rejects(
    () => bridge.runCommand({ provider: 'omp', command: { name: 'security' }, rawInput: 'status', agent: AGENT }),
    /not available in OMP/,
  )

  assert.equal(loads, 2, 'the bridge reloaded the catalog')
  assert.equal(children.length, 1, 'the removed command never reaches OMP via prompt')
})

test('/goal maps empty, objective, and known subcommands to RPC ops', async () => {
  const cases = [
    ['', { op: 'get' }],
    ['status', { op: 'get' }],
    ['clear', { op: 'drop' }],
    ['pause', { op: 'pause' }],
    ['resume', { op: 'resume' }],
    ['ship the release', { op: 'create', objective: 'ship the release' }],
  ]

  for (const [rawInput, expected] of cases) {
    const { bridge, children } = createHarness()
    const pending = bridge.runCommand({ provider: 'omp', command: { name: 'goal' }, rawInput, agent: AGENT })
    await waitFor(() => children.length === 1, `the ${rawInput || 'empty'} goal RPC child`)
    assert.deepEqual(parsedWrites(children[0]), [{ type: 'goal', id: 'run', ...expected }])

    message(children[0].child, {
      id: 'run',
      command: 'goal',
      success: true,
      data: {},
    })
    await withDeadline(pending)
  }
})

test('/goal rejects arguments on a no-argument subcommand before spawning', async () => {
  const { bridge, children } = createHarness()

  await assert.rejects(
    () => bridge.runCommand({ provider: 'omp', command: { name: 'goal' }, rawInput: 'clear now', agent: AGENT }),
    /does not take arguments/,
  )
  assert.equal(children.length, 0)
})

test('user-sourced session, compact, and goal never use builtin RPC shortcuts', async () => {
  const catalog = CATALOG
    .filter((command) => !['session', 'compact'].includes(command.name))
    .concat([
      { name: 'session', description: 'User session command', source: 'custom', execution: 'protocol' },
      { name: 'compact', description: 'User compact command', source: 'custom', execution: 'protocol' },
      { name: 'goal', description: 'User goal command', source: 'custom', execution: 'protocol' },
    ])

  const cases = [
    ['session', 'info', '/session info'],
    ['compact', '', '/compact'],
    ['goal', 'ship it', '/goal ship it'],
  ]

  for (const [name, rawInput, expected] of cases) {
    const { bridge, children } = createHarness({ catalog })
    const pending = bridge.runCommand({ provider: 'omp', command: { name }, rawInput, agent: AGENT })
    await waitFor(() => children.length === 1, `the ${name} prompt child`)
    assert.deepEqual(parsedWrites(children[0]), [
      { type: 'prompt', id: 'run', message: expected },
    ])

    message(children[0].child, {
      id: 'run',
      command: 'prompt',
      success: true,
      data: { agentInvoked: false },
    })
    await withDeadline(pending)
  }
})

test('creates the session directory before spawn and runs in the agent cwd', async () => {
  let directoryExistedAtSpawn = false
  const agent = { session: { id: 'dsh-1', header: { cwd: TEST_ROOT } } }
  const { bridge, children } = createHarness({
    onSpawn: (info) => {
      const directory = info.args[info.args.indexOf('--session-dir') + 1]
      directoryExistedAtSpawn = existsSync(directory)
    },
  })

  const pending = bridge.runCommand({
    provider: 'omp',
    command: { name: 'security' },
    rawInput: 'status',
    agent,
  })
  await waitFor(() => children.length === 1, 'the RPC child')

  const entry = children[0]
  const directory = entry.args[entry.args.indexOf('--session-dir') + 1]
  assert.equal(directory, join(TEST_ROOT, 'omp', 'dsh-1'))
  assert.equal(directoryExistedAtSpawn, true, 'the session directory exists before spawn')
  assert.equal(existsSync(directory), true)
  assert.equal(entry.spawnOptions.cwd, TEST_ROOT, 'the agent workspace is the cwd')

  message(entry.child, {
    id: 'run',
    command: 'prompt',
    success: true,
    data: { agentInvoked: false },
  })
  await withDeadline(pending)
})

test('a placeholder session omits --resume', async () => {
  const { bridge, children } = createHarness({ sessionMap: undefined })

  const pending = bridge.runCommand({
    provider: 'omp',
    command: { name: 'security' },
    rawInput: 'status',
    agent: AGENT,
  })
  await waitFor(() => children.length === 1, 'the RPC child')

  assert.equal(children[0].args.includes('--resume'), false)
  assert.ok(children[0].args.includes('--session-dir'))

  message(children[0].child, {
    id: 'run',
    command: 'prompt',
    success: true,
    data: { agentInvoked: false },
  })
  await withDeadline(pending)
})

test('/help keeps the head of the list and marks truncation', async () => {
  const catalog = Array.from({ length: 40 }, (_, index) => ({
    name: `cmd-${String(index).padStart(2, '0')}`,
    description: 'A deliberately long description for the help budget.',
    source: 'builtin',
    execution: 'protocol',
  }))
  const { bridge, children } = createHarness({ catalog, maxOutput: 400 })

  const result = await bridge.runCommand({ provider: 'omp', command: { name: 'help' }, rawInput: '', agent: AGENT })

  assert.ok(result.text.startsWith('/cmd-00'), 'the alphabetized head is kept')
  assert.match(result.text, /more command.*truncated/)
  assert.ok(result.text.length <= 400, 'help respects the output budget')
  assert.equal(children.length, 0)
})

test('/help sanitizes catalog descriptions and paths', async () => {
  const { bridge } = createHarness({
    catalog: [{
      name: 'leak',
      description: '\u001b[31mRead C:\\Users\\Alice\\secret.txt',
      source: 'builtin',
      execution: 'protocol',
    }],
  })

  const result = await bridge.runCommand({ provider: 'omp', command: { name: 'help' }, rawInput: '', agent: AGENT })

  assert.doesNotMatch(result.text, /\u001b/)
  assert.match(result.text, /<path>/)
  assert.doesNotMatch(result.text, /Alice|secret\.txt/)
})
