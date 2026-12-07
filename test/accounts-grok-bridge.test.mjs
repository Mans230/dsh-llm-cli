/**
 * WP36 Grok bridge account scope.
 *
 * The bridge must resolve a fresh read/launch context for every operation,
 * spawn an isolated ACP process per home with `--no-leader`, and refuse a
 * managed PTY path that cannot carry env/argv. A fake ACP transport is the only
 * process used; no real CLI or credential store is touched.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GROK_ACP_ARGS,
  createGrokBridge,
} from '../src/command-bridge/providers/grok.js'
import { resolveLaunchContext } from '../src/accounts/launch.js'

const PROVIDER = 'grok'
const COMMANDS = [
  { name: 'session-info', description: 'Session details', aliases: ['status'] },
  { name: 'context', description: 'Show context usage' },
]

function tempWorkspace() {
  return mkdtempSync(join(tmpdir(), 'grok-bridge-'))
}

function agentFor(cwd, sessionId = 'dsh-1') {
  return { id: `agent-${sessionId}`, sessionId, session: { header: { cwd } } }
}

function seededSession(cwd, dshSessionId = 'dsh-1', cliSessionId = 'cli-9', accountBinding) {
  return {
    dshSessionId,
    provider: PROVIDER,
    cliSessionId,
    cwd,
    replayThroughSeq: -1,
    updatedAt: 1,
    ...(accountBinding ? { accountBinding } : {}),
  }
}

/** The durable identity a managed launch for this home would persist. */
function bindingFor(home, baseEnv = {}) {
  const context = contextFor(home, baseEnv)
  return {
    accountId: context.accountId,
    bindingKey: context.bindingKey,
    generation: 0,
    proof: context.proof,
  }
}

function memorySessions(seed = []) {
  const map = new Map()
  for (const ref of seed) map.set(`${ref.dshSessionId}\u0000${ref.provider}`, { ...ref })
  return {
    get(dshSessionId, provider) {
      const ref = map.get(`${dshSessionId}\u0000${provider}`)
      return ref ? { ...ref } : undefined
    },
    set(ref) {
      map.set(`${ref.dshSessionId}\u0000${ref.provider}`, { ...ref })
      return ref
    },
    all() {
      return [...map.values()]
    },
  }
}

/** A scripted ACP peer: initialize, new/load, advertise, answer one prompt. */
function fakeAcp(options = {}) {
  const calls = []
  const killed = []
  let index = 0

  function emit(child, message) {
    child.stdout.emit('data', `${JSON.stringify(message)}\n`)
  }

  function advertise(child, sessionId) {
    emit(child, {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: COMMANDS,
        },
      },
    })
  }

  async function handle(child, message) {
    if (message.method === 'initialize') {
      emit(child, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } })
      return
    }
    if (message.method === 'session/new') {
      const sessionId = `cli-${++index}`
      emit(child, { jsonrpc: '2.0', id: message.id, result: { sessionId } })
      advertise(child, sessionId)
      return
    }
    if (message.method === 'session/load') {
      const sessionId = message.params.sessionId
      emit(child, { jsonrpc: '2.0', id: message.id, result: { sessionId } })
      advertise(child, sessionId)
      return
    }
    if (message.method === 'session/prompt') {
      emit(child, {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: message.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ok' },
            _meta: { hostTurn: true },
          },
        },
      })
      emit(child, {
        jsonrpc: '2.0',
        id: message.id,
        result: { stopReason: 'end_turn', _meta: { totalTokens: 0 } },
      })
    }
  }

  function spawn(bin, args, spawnOptions) {
    const child = new EventEmitter()
    const written = []
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.stdout.setEncoding = () => {}
    child.stderr.setEncoding = () => {}
    child.stdin = {
      write(line) {
        const message = JSON.parse(line)
        written.push(message)
        Promise.resolve().then(() => handle(child, message))
        return true
      },
      end() {},
      destroy() {},
    }
    child.pid = 6000 + calls.length
    child.exitCode = null
    child.kill = () => {}
    calls.push({ bin, args, options: spawnOptions, written })
    return child
  }

  return {
    spawn,
    killTree: (child) => killed.push(child),
    calls,
    killed,
    written(index = -1) {
      return (index < 0 ? calls.at(index) : calls[index])?.written ?? []
    },
    methods() {
      return calls.flatMap((entry) => entry.written.map((message) => message.method))
    },
    options,
  }
}

function accountFor(home) {
  return {
    id: 'grok:work',
    provider: PROVIDER,
    label: 'Work',
    authType: 'oauth',
    binding: { kind: 'grokHome', grokHome: home },
  }
}

function contextFor(home, baseEnv, platform = 'linux') {
  return resolveLaunchContext({
    provider: PROVIDER,
    account: accountFor(home),
    mode: 'managed',
    baseEnv,
    platform,
  })
}

function resolverFor(homes, baseEnv, platform = 'linux') {
  const calls = []
  async function resolveLaunch(input) {
    calls.push(input)
    const home = homes[input.dshSessionId]
    if (!home) {
      return {
        context: resolveLaunchContext({
          provider: PROVIDER,
          account: null,
          mode: 'legacy',
          baseEnv,
          platform,
        }),
      }
    }
    return { context: contextFor(home, baseEnv, platform), account: accountFor(home) }
  }
  return { resolveLaunch, calls }
}

function bridgeFor(acp, extras = {}) {
  return createGrokBridge({
    spawn: acp.spawn,
    killTree: acp.killTree,
    bin: 'fake-grok',
    handshakeTimeoutMs: 500,
    commandTimeoutMs: 500,
    env: {},
    ...extras,
  })
}

test('managed ACP spawn sets GROK_HOME, clears ambient keys and keeps --no-leader', async () => {
  const cwd = tempWorkspace()
  const baseEnv = { PATH: '/usr/bin', GROK_HOME: '/ambient/grok', XAI_API_KEY: 'secret' }
  const acp = fakeAcp()
  const sessions = memorySessions([seededSession(
    cwd,
    'dsh-1',
    'cli-9',
    bindingFor('/profiles/grok-work', baseEnv),
  )])
  const resolver = resolverFor({ 'dsh-1': '/profiles/grok-work' }, baseEnv)
  const bridge = bridgeFor(acp, { env: baseEnv, sessions, resolveLaunch: resolver.resolveLaunch })

  const result = await bridge.runCommand({
    command: { name: 'session-info' },
    agent: agentFor(cwd),
  })

  assert.equal(result.text, 'ok')
  assert.equal(acp.calls.length, 1, 'continuing session loads one isolated ACP process')
  assert.deepEqual(acp.calls[0].args, [...GROK_ACP_ARGS])
  assert.deepEqual(GROK_ACP_ARGS, ['agent', '--no-leader', 'stdio'])
  assert.equal(acp.calls[0].options.env.GROK_HOME, '/profiles/grok-work')
  assert.equal(Object.hasOwn(acp.calls[0].options.env, 'XAI_API_KEY'), false)
  assert.equal(baseEnv.GROK_HOME, '/ambient/grok', 'the caller base env is never mutated')
  assert.equal(baseEnv.XAI_API_KEY, 'secret')
  assert.equal(resolver.calls[0].provider, PROVIDER)
  assert.equal(resolver.calls[0].dshSessionId, 'dsh-1')
})

test('a continuing session binding is honored instead of falling back to ambient env', async () => {
  const cwd = tempWorkspace()
  const baseEnv = { PATH: '/usr/bin', GROK_HOME: '/ambient/grok', XAI_API_KEY: 'secret' }
  const acp = fakeAcp()
  const sessions = memorySessions([seededSession(
    cwd,
    'dsh-1',
    'cli-existing',
    bindingFor('/profiles/grok-bound', baseEnv),
  )])
  const resolver = resolverFor({ 'dsh-1': '/profiles/grok-bound' }, baseEnv)
  const bridge = bridgeFor(acp, { env: baseEnv, sessions, resolveLaunch: resolver.resolveLaunch })

  await bridge.runCommand({ command: { name: 'context' }, agent: agentFor(cwd) })

  const written = acp.written(0)
  assert.equal(written.some((message) => message.method === 'session/new'), false)
  const load = written.find((message) => message.method === 'session/load')
  assert.equal(load.params.sessionId, 'cli-existing')
  assert.equal(acp.calls[0].options.env.GROK_HOME, '/profiles/grok-bound')
})

test('two homes run concurrently with separate environments and processes', async () => {
  const cwd = tempWorkspace()
  const baseEnv = { PATH: '/usr/bin', GROK_HOME: '/ambient/grok', XAI_API_KEY: 'secret' }
  const acp = fakeAcp()
  const sessions = memorySessions()
  const resolver = resolverFor({
    'dsh-a': '/profiles/grok-a',
    'dsh-b': '/profiles/grok-b',
  }, baseEnv)
  const bridge = bridgeFor(acp, { env: baseEnv, sessions, resolveLaunch: resolver.resolveLaunch })

  const [a, b] = await Promise.all([
    bridge.ensureSession({ agent: agentFor(cwd, 'dsh-a') }),
    bridge.ensureSession({ agent: agentFor(cwd, 'dsh-b') }),
  ])

  assert.notEqual(a.cliSessionId, b.cliSessionId)
  assert.equal(acp.calls.length, 2, 'each home gets its own leader-isolated ACP process')
  assert.ok(acp.calls.every((call) => JSON.stringify(call.args) === JSON.stringify(GROK_ACP_ARGS)))
  assert.deepEqual(
    acp.calls.map((call) => call.options.env.GROK_HOME).sort(),
    ['/profiles/grok-a', '/profiles/grok-b'],
  )
  assert.ok(acp.calls.every((call) => !Object.hasOwn(call.options.env, 'XAI_API_KEY')))
  assert.notEqual(acp.calls[0].options.env, acp.calls[1].options.env)
  assert.equal(baseEnv.GROK_HOME, '/ambient/grok')
})

test('Windows lower-case inherited selectors are cleared before the canonical home is set', async () => {
  const cwd = tempWorkspace()
  const baseEnv = {
    Path: 'C:\\bin',
    grok_home: 'C:\\ambient\\grok',
    xai_api_key: 'secret',
    Grok_Auth: 'secret-auth',
    grok_deployment_key: 'secret-deployment',
    grok_code_xai_api_key: 'secret-code',
  }
  const acp = fakeAcp()
  const sessions = memorySessions()
  const resolver = resolverFor({ 'dsh-1': 'C:\\profiles\\grok-work' }, baseEnv, 'win32')
  const bridge = bridgeFor(acp, {
    env: baseEnv,
    platform: 'win32',
    sessions,
    resolveLaunch: resolver.resolveLaunch,
  })

  await bridge.ensureSession({ agent: agentFor(cwd) })

  const env = acp.calls[0].options.env
  const lower = Object.keys(env).map((key) => key.toLowerCase())
  assert.equal(lower.filter((key) => key === 'grok_home').length, 1)
  assert.equal(env.GROK_HOME, 'C:\\profiles\\grok-work')
  for (const name of ['xai_api_key', 'grok_auth', 'grok_deployment_key', 'grok_code_xai_api_key']) {
    assert.equal(lower.includes(name), false, `${name} must not survive`)
  }
  assert.equal(baseEnv.grok_home, 'C:\\ambient\\grok', 'the base env is not mutated')
})

test('the ACP catalog loader receives the same managed home as a turn', async () => {
  const cwd = tempWorkspace()
  const baseEnv = { PATH: '/usr/bin', GROK_HOME: '/ambient/grok', XAI_API_KEY: 'secret' }
  const acp = fakeAcp()
  const resolver = resolverFor({ 'dsh-1': '/profiles/grok-catalog' }, baseEnv)
  const bridge = bridgeFor(acp, { env: baseEnv, resolveLaunch: resolver.resolveLaunch })

  const catalog = await bridge.loadCatalog(PROVIDER, undefined, {
    sessionId: 'dsh-1',
    cwd,
    agent: agentFor(cwd),
  })

  assert.ok(catalog.commands.some((command) => command.name === 'session-info'))
  assert.equal(acp.calls[0].options.env.GROK_HOME, '/profiles/grok-catalog')
  assert.equal(Object.hasOwn(acp.calls[0].options.env, 'XAI_API_KEY'), false)
})

test('managed PTY is rejected before spawn; legacy PTY is preserved', async () => {
  const cwd = tempWorkspace()
  const baseEnv = { PATH: '/usr/bin', GROK_HOME: '/ambient/grok' }
  const pty = {
    calls: [],
    async run(agent, spec) {
      this.calls.push({ agent, spec })
      return { text: 'EXPORTED', needsInput: false, status: 'completed' }
    },
  }

  const managedAcp = fakeAcp()
  const managed = bridgeFor(managedAcp, {
    env: baseEnv,
    pty,
    sessions: memorySessions([seededSession(cwd)]),
    resolveLaunch: resolverFor({ 'dsh-1': '/profiles/grok-work' }, baseEnv).resolveLaunch,
  })
  await assert.rejects(
    () => managed.runCommand({ command: { name: 'export' }, agent: agentFor(cwd) }),
    (error) => /managed|NOT_SUPPORTED|PTY/i.test(error.message) &&
      (error.code === 'NOT_SUPPORTED' || /not supported/i.test(error.message)),
  )
  assert.equal(pty.calls.length, 0, 'a managed account is never driven through a blind PTY')
  assert.equal(managedAcp.calls.length, 0, 'rejection happens before an ACP session is created')

  const legacyAcp = fakeAcp()
  const legacy = bridgeFor(legacyAcp, {
    env: baseEnv,
    pty,
    sessions: memorySessions([seededSession(cwd)]),
  })
  const result = await legacy.runCommand({ command: { name: 'export' }, agent: agentFor(cwd) })
  assert.equal(result.text, 'EXPORTED')
  assert.equal(pty.calls.length, 1)
})

test('a command-created Grok ref persists the account binding and resumes it', async () => {
  const cwd = tempWorkspace()
  const baseEnv = { PATH: '/usr/bin' }
  const acp = fakeAcp()
  const sessions = memorySessions()
  const resolver = resolverFor({ 'dsh-1': '/profiles/grok-work' }, baseEnv)
  const bridge = bridgeFor(acp, { env: baseEnv, sessions, resolveLaunch: resolver.resolveLaunch })

  await bridge.runCommand({ command: { name: 'session-info' }, agent: agentFor(cwd) })
  const ref = sessions.get('dsh-1', PROVIDER)
  assert.equal(ref.accountBinding?.accountId, 'grok:work', 'the command-first ref carries its account')
  assert.equal(ref.accountBinding?.proof, 'home', 'the trusted proof is persisted')
  assert.equal(ref.accountBinding?.bindingKey, bindingFor('/profiles/grok-work', baseEnv).bindingKey,
    'the binding key matches the launch')

  const before = acp.calls.length
  await bridge.runCommand({ command: { name: 'session-info' }, agent: agentFor(cwd) })
  assert.equal(acp.calls.length, before + 1, 'the second command resumes through ACP')
  const written = acp.written(acp.calls.length - 1)
  assert.equal(written.some((message) => message.method === 'session/new'), false,
    'the second command loads the persisted session instead of creating one')
  assert.equal(sessions.get('dsh-1', PROVIDER).accountBinding?.accountId, 'grok:work',
    'the identity is unchanged by the second command')
})

test('a bound Grok ref refuses a different account before spawning', async () => {
  const cwd = tempWorkspace()
  const baseEnv = { PATH: '/usr/bin' }
  const acp = fakeAcp()
  const sessions = memorySessions([seededSession(
    cwd,
    'dsh-1',
    'cli-existing',
    bindingFor('/profiles/grok-a', baseEnv),
  )])
  const resolver = resolverFor({ 'dsh-1': '/profiles/grok-b' }, baseEnv)
  const bridge = bridgeFor(acp, { env: baseEnv, sessions, resolveLaunch: resolver.resolveLaunch })

  await assert.rejects(
    () => bridge.runCommand({ command: { name: 'context' }, agent: agentFor(cwd) }),
    /different account|start a new conversation/i,
  )
  assert.equal(acp.calls.length, 0, 'no ACP process is spawned for a foreign account')
  assert.equal(sessions.get('dsh-1', PROVIDER).accountBinding.accountId, 'grok:work',
    'the bound identity is preserved')
})
