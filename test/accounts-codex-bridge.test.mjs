/**
 * Codex command bridge launch under the selected account home (WP37).
 *
 * Every bridge path must resolve the same account binding a turn would use:
 * the durable thread creator, the protocol process (`/rename`) and the
 * account-scoped `/usage` read. The tests use fake protocol clients, a fake
 * app-server child and an in-memory C3 map; no Codex, PTY or network is used.
 *
 * They pin the bypass rules: an injected spawn still receives the bound
 * environment, an injected caller context cannot substitute its own env, and
 * an existing managed session is never transparently retargeted.
 */
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { mount } from './_harness.mjs'
import { createAccountRegistry } from '../src/accounts/registry.js'
import {
  CODEX_PROVIDER,
  DEFAULT_FIXTURE_PATH,
  createCodexBridge,
  createCodexCatalogState,
} from '../src/command-bridge/providers/codex.js'

const HOME_A = 'C:\\accounts\\codex-a'
const HOME_B = 'C:\\accounts\\codex-b'
const AGENT = { session: { id: 'dsh-session-1', header: { cwd: 'C:\\work\\codex' } } }
const realRoot = mkdtempSync(join(tmpdir(), 'dsh-accounts-codex-bridge-'))

const binding = (overrides = {}) => ({
  accountId: 'codex:alpha',
  bindingKey: 'sha256-alpha',
  generation: 3,
  proof: 'home',
  ...overrides,
})
const otherBinding = binding({ accountId: 'codex:beta', bindingKey: 'sha256-beta' })

function catalogState() {
  return createCodexCatalogState(JSON.parse(readFileSync(DEFAULT_FIXTURE_PATH, 'utf8')))
}

function keyOf(dshSessionId, provider) {
  return JSON.stringify([dshSessionId, provider])
}

/** A C3-shaped map that accepts a leased binding commit like the real one. */
function memorySessions(seed = []) {
  const entries = new Map()
  const writes = []
  for (const ref of seed) entries.set(keyOf(ref.dshSessionId, ref.provider), { ...ref })
  return {
    writes,
    get(dshSessionId, provider) {
      const ref = entries.get(keyOf(dshSessionId, provider))
      return ref ? { ...ref } : undefined
    },
    set(ref) {
      const key = keyOf(ref.dshSessionId, ref.provider)
      const existing = entries.get(key)
      const next = { ...ref }
      if (next.accountBinding === undefined && existing?.accountBinding) {
        next.accountBinding = { ...existing.accountBinding }
      }
      entries.set(key, next)
      writes.push({ ...next })
      return { ...next }
    },
    commit(ref, options = {}) {
      const key = keyOf(ref.dshSessionId, ref.provider)
      const existing = entries.get(key)
      const next = { ...(existing ?? {}), ...ref, accountBinding: { ...options.accountBinding } }
      entries.set(key, next)
      writes.push({ ...next })
      return Promise.resolve({ ...next })
    },
    remove(dshSessionId, provider) {
      entries.delete(keyOf(dshSessionId, provider))
    },
  }
}

function seededSession(overrides = {}) {
  return {
    dshSessionId: AGENT.session.id,
    provider: CODEX_PROVIDER,
    cliSessionId: 'thread-abc',
    cwd: 'C:\\work\\codex',
    model: 'gpt-6.1-sol',
    replayThroughSeq: 1,
    updatedAt: 1,
    accountBinding: binding(),
    ...overrides,
  }
}

function fakeEnsureThread(value) {
  const calls = []
  const ensureThread = async (input) => {
    calls.push(input)
    return typeof value === 'function' ? value(input, calls) : value
  }
  ensureThread.calls = calls
  return ensureThread
}

function fakeProtocol(handler) {
  const calls = []
  const protocol = async (request) => {
    calls.push(request)
    return handler(request, calls)
  }
  protocol.calls = calls
  return protocol
}

/** A fake `codex app-server` child for the default protocol client. */
function fakeChild(onWrite) {
  const stdout = new EventEmitter()
  stdout.setEncoding = () => {}
  const stderr = new EventEmitter()
  stderr.setEncoding = () => {}
  const child = new EventEmitter()
  child.pid = 4343
  child.exitCode = null
  child.stdout = stdout
  child.stderr = stderr
  const respond = (packet) => stdout.emit('data', `${JSON.stringify(packet)}\n`)
  child.stdin = {
    writes: [],
    on() {},
    write(line) {
      this.writes.push(line)
      let packet
      try { packet = JSON.parse(line) } catch { return }
      onWrite(packet, respond)
    },
  }
  child.kill = () => { child.killed = true }
  return child
}

async function rejects(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('assertion failed: expected the promise to reject')
}

function launchFor({ home = HOME_A, accountBinding = binding(), calls } = {}) {
  return async (input) => {
    calls?.push(input)
    return {
      context: { mode: 'managed', provider: CODEX_PROVIDER, accountId: accountBinding.accountId },
      binding: accountBinding,
      env: { ...process.env, CODEX_HOME: home, ACCOUNT_SENTINEL: accountBinding.accountId },
    }
  }
}

test('/usage without a thread reads the bound home and creates nothing', async () => {
  const sessions = memorySessions()
  const protocol = fakeProtocol((request) => {
    if (request.method === 'account/usage/read') return { plan: 'plus' }
    throw new Error(`unexpected protocol method ${request.method}`)
  })
  const calls = []
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    protocol,
    resolveLaunch: launchFor({ calls }),
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'usage' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(result.readOnly, true, '/usage stays read-only')
  assertEqual(calls.length, 1, 'the bridge resolved one account launch')
  assertEqual(calls[0].dshSessionId, AGENT.session.id, 'the launch is session-scoped')
  assertEqual(protocol.calls.length, 1, 'one protocol request was made')
  assertEqual(protocol.calls[0].method, 'account/usage/read', 'only the read method is used')
  assertEqual(protocol.calls[0].params, {}, '/usage does not take a thread id')
  assertEqual(protocol.calls[0].env.CODEX_HOME, HOME_A, 'the protocol process receives the bound home')
  assertEqual(sessions.writes.length, 0, '/usage does not persist or create a session ref')
})

test('rename creates and names the thread in the same binding as the turn', async () => {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'thread-new', cwd: AGENT.session.header.cwd })
  const protocol = fakeProtocol((request) => {
    if (request.method === 'thread/name/set') return {}
    if (request.method === 'thread/read') return { thread: { id: 'thread-new', name: 'bound-thread' } }
    throw new Error(`unexpected protocol method ${request.method}`)
  })
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    ensureThread,
    protocol,
    resolveLaunch: launchFor(),
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'rename' },
    rawInput: 'bound-thread',
    agent: AGENT,
  })

  assertEqual(result.sessionId, 'thread-new', 'the rename targets the new thread')
  assertEqual(ensureThread.calls.length, 1, 'the thread creator was used')
  assertEqual(ensureThread.calls[0].binding, binding(), 'the creator receives the same binding')
  assertEqual(protocol.calls[0].env.CODEX_HOME, HOME_A, 'rename runs in the bound home')
  assertEqual(protocol.calls[1].env.CODEX_HOME, HOME_A, 'the read-back runs in the bound home')
  assertEqual(sessions.writes.at(-1).accountBinding, binding(), 'the new thread persists its binding')
})

test('an injected spawn cannot drop or replace the bound environment', async () => {
  const sessions = memorySessions()
  const spawnCalls = []
  const child = fakeChild((packet, respond) => {
    if (packet.method === 'initialize') respond({ id: packet.id, result: {} })
    else if (packet.method === 'account/usage/read') respond({ id: packet.id, result: { plan: 'plus' } })
  })
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    spawn: (bin, args, options) => {
      spawnCalls.push({ bin, args, options })
      return child
    },
    killTree: async () => {},
    bin: 'codex',
    env: { ...process.env, CODEX_HOME: 'C:\\ambient\\wrong' },
    resolveLaunch: launchFor(),
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'usage' },
    rawInput: '',
    agent: AGENT,
    // An injected caller context must never be a fallback environment source.
    context: { env: { ...process.env, CODEX_HOME: 'C:\\injected\\wrong' } },
    env: { ...process.env, CODEX_HOME: 'C:\\input\\wrong' },
  })

  assertEqual(result.status, 'completed', 'the usage call completes')
  assertEqual(spawnCalls.length, 1, 'the injected spawn was called')
  assertEqual(spawnCalls[0].options.env.CODEX_HOME, HOME_A, 'the bound home overrides every fallback')
  assertEqual(spawnCalls[0].options.env.ACCOUNT_SENTINEL, 'codex:alpha', 'the resolved account env is passed')
})

test('an existing managed session is preserved and a different launch is refused', async () => {
  const seeded = seededSession()
  const sessions = memorySessions([seeded])
  const ensureThread = fakeEnsureThread({ threadId: 'must-not-be-created' })
  const protocol = fakeProtocol((request) => {
    if (request.method === 'thread/name/set') return {}
    if (request.method === 'thread/read') return { thread: { id: 'thread-abc', name: 'kept-thread' } }
    throw new Error(`unexpected protocol method ${request.method}`)
  })
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    ensureThread,
    protocol,
    resolveLaunch: launchFor(),
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'rename' },
    rawInput: 'kept-thread',
    agent: AGENT,
  })

  assertEqual(result.sessionId, 'thread-abc', 'the existing thread is reused')
  assertEqual(ensureThread.calls.length, 0, 'no new thread is created')
  const written = sessions.writes.at(-1)
  assertEqual(written.cliSessionId, 'thread-abc', 'the existing thread id is preserved')
  assertEqual(written.cwd, seeded.cwd, 'the existing native cwd is preserved')
  assertEqual(written.accountBinding, binding(), 'the existing binding is preserved')
  assertEqual(protocol.calls[0].env.CODEX_HOME, HOME_A, 'the existing thread runs in its bound home')

  const wrong = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    protocol,
    resolveLaunch: launchFor({ home: HOME_B, accountBinding: otherBinding }),
  })
  const error = await rejects(wrong.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'usage' },
    rawInput: '',
    agent: AGENT,
  }))
  assertMatch(error.message, /different account|another account/i,
    'a different launch cannot use the existing session')
  assertEqual(sessions.get(AGENT.session.id, CODEX_PROVIDER).accountBinding, binding(),
    'the refused command leaves the binding intact')
})

test('the host command resolver uses the selection, then the sticky session binding', async () => {
  const hostRoot = mkdtempSync(join(realRoot, 'host-'))
  const accountsFile = join(hostRoot, 'accounts.json')
  const homeA = join(hostRoot, 'home-a')
  const homeB = join(hostRoot, 'home-b')
  mkdirSync(homeA)
  mkdirSync(homeB)
  const registry = createAccountRegistry({
    file: accountsFile,
    profileRoot: hostRoot,
    accountsRoots: [hostRoot],
  })
  const rowA = {
    id: 'codex:alpha',
    provider: 'codex',
    label: 'Alpha',
    authType: 'oauth',
    binding: { kind: 'codexHome', codexHome: homeA },
  }
  const rowB = {
    id: 'codex:beta',
    provider: 'codex',
    label: 'Beta',
    authType: 'oauth',
    binding: { kind: 'codexHome', codexHome: homeB },
  }
  await registry.upsert(rowA)
  await registry.upsert(rowB)
  await registry.select('codex', rowA.id)

  const sessions = { header: { cwd: hostRoot }, get: () => ({ header: { cwd: hostRoot } }) }
  const mounted = mount({
    accountsFile,
    accountsRoots: [hostRoot],
    sessionMapFile: join(hostRoot, 'sessions.json'),
    providers: { codex: { bin: process.execPath } },
  }, { sessions })
  const route = mounted.adapter.config.providers.codex
  const dshSessionId = 'dsh-host-command'

  const fresh = await mounted.adapter.resolveCommandLaunch('codex', route, {
    dshSessionId,
    agent: { session: { id: dshSessionId, header: { cwd: hostRoot } } },
  })
  assertEqual(fresh.binding.accountId, rowA.id, 'a fresh command uses the registry selection')
  assertEqual(fresh.env.CODEX_HOME, homeA, 'the fresh command receives the selected home')

  // The command bridge creates a thread here: the binding becomes durable.
  await mounted.adapter.codexSessions.map.commit({
    dshSessionId,
    provider: 'codex',
    cliSessionId: 'thread-command',
    cwd: hostRoot,
    model: 'gpt-6.1-sol',
    replayThroughSeq: 0,
    updatedAt: 1,
  }, { accountBinding: fresh.binding })

  await registry.select('codex', rowB.id)
  const bound = await mounted.adapter.resolveCommandLaunch('codex', route, {
    dshSessionId,
    agent: { session: { id: dshSessionId, header: { cwd: hostRoot } } },
  })
  assertEqual(bound.binding.accountId, rowA.id, 'the existing command session keeps its account')
  assertEqual(bound.env.CODEX_HOME, homeA, 'the selection change does not retarget the command home')
})

test('a real protocol child receives the bound CODEX_HOME', async () => {
  const stub = join(realRoot, 'real-app-server.mjs')
  const logFile = join(realRoot, 'real-env.log')
  writeFileSync(stub, `import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const send = (packet) => console.log(JSON.stringify(packet))
appendFileSync(process.env.STUB_LOG, 'home=' + (process.env.CODEX_HOME ?? '') + '\\n')
for await (const line of createInterface({ input: process.stdin })) {
  const packet = JSON.parse(line)
  if (packet.method === 'initialize') {
    send({ id: packet.id, result: {} })
    continue
  }
  if (packet.method === 'initialized') continue
  if (packet.method === 'account/usage/read') {
    appendFileSync(process.env.STUB_LOG, 'usage\\n')
    send({ id: packet.id, result: { plan: 'plus' } })
    continue
  }
  if (packet.id !== undefined) send({ id: packet.id, error: { code: -32601, message: 'unsupported' } })
}
`, 'utf8')
  const sessions = memorySessions()
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    spawn: (_bin, _args, options) => spawn(process.execPath, [stub], options),
    killTree: async (child) => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    },
    resolveLaunch: async () => ({
      context: { mode: 'managed', provider: CODEX_PROVIDER },
      binding: binding(),
      env: { ...process.env, CODEX_HOME: HOME_A, STUB_LOG: logFile },
    }),
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'usage' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(result.status, 'completed', 'the real child answered the usage read')
  const log = readFileSync(logFile, 'utf8')
  assertMatch(log, new RegExp(`home=${HOME_A.replace(/\\/g, '\\\\')}`),
    'the real child observed the bound CODEX_HOME')
  assertMatch(log, /usage/, 'the real child served the usage request')
})

test('the launch resolver only sees the DSH session identity', async () => {
  const sessions = memorySessions()
  const calls = []
  const protocol = fakeProtocol(() => ({}))
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    protocol,
    resolveLaunch: launchFor({ calls }),
  })

  await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'usage' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(calls[0].provider, CODEX_PROVIDER, 'the resolver receives the provider')
  assertEqual(calls[0].dshSessionId, AGENT.session.id, 'the resolver receives the DSH session id')
  assert(!('env' in calls[0]) || calls[0].env === undefined,
    'the caller environment is not forwarded as a launch input')
})

test('a managed Codex PTY command is refused before any spawn', async () => {
  const sessions = memorySessions()
  const ptyCalls = []
  const pty = {
    tui: true,
    async run(agent, spec) {
      ptyCalls.push({ agent, spec })
      return { text: 'must not run', needsInput: false, status: 'completed' }
    },
  }
  const ensureThread = fakeEnsureThread({ threadId: 'must-not-be-created' })
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    ensureThread,
    pty,
    // The shipping contract ignores `spec.env`; the ambient home must never be
    // used to resume a managed thread.
    env: { ...process.env, CODEX_HOME: 'C:\\ambient\\wrong' },
    resolveLaunch: launchFor(),
  })

  const error = await rejects(bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'compact' },
    rawInput: '',
    agent: AGENT,
  }))

  assertEqual(error.code, 'NOT_SUPPORTED', 'a managed PTY fails closed with NOT_SUPPORTED')
  assertMatch(error.message, /TUI-aware PTY runner/, 'the refusal names the missing capability')
  assertEqual(ptyCalls.length, 0, 'no PTY session was spawned under the ambient home')
  assertEqual(ensureThread.calls.length, 0, 'no managed thread was created for the refused command')
  assertEqual(sessions.writes.length, 0, 'no session ref was written or rebound')
})

test('a proven managed PTY runner receives the bound environment', async () => {
  const sessions = memorySessions()
  const ptyCalls = []
  const pty = {
    tui: true,
    accountScoped: true,
    async run(agent, spec) {
      ptyCalls.push({ agent, spec })
      return { text: 'Context compacted', needsInput: false, status: 'completed' }
    },
  }
  const ensureThread = fakeEnsureThread({ threadId: 'thread-pty', cwd: 'C:\\work\\codex' })
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    ensureThread,
    pty,
    managedPty: true,
    resolveLaunch: launchFor(),
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'compact' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(result.status, 'completed', 'the proven runner executes the command')
  assertEqual(ptyCalls.length, 1, 'one PTY session was spawned')
  assertEqual(ptyCalls[0].spec.env.CODEX_HOME, HOME_A, 'the bound home reaches the PTY')
  assertEqual(ptyCalls[0].spec.env.ACCOUNT_SENTINEL, 'codex:alpha', 'the account env reaches the PTY')
})

test('the default Codex thread creator accepts a managed command-first binding', async () => {
  const hostRoot = mkdtempSync(join(realRoot, 'b1-'))
  const accountsFile = join(hostRoot, 'accounts.json')
  const homeA = join(hostRoot, 'home-a')
  mkdirSync(homeA)
  const registry = createAccountRegistry({
    file: accountsFile,
    profileRoot: hostRoot,
    accountsRoots: [hostRoot],
  })
  await registry.upsert({
    id: 'codex:alpha',
    provider: 'codex',
    label: 'Alpha',
    authType: 'oauth',
    binding: { kind: 'codexHome', codexHome: homeA },
  })
  await registry.select('codex', 'codex:alpha')

  const logFile = join(hostRoot, 'thread-env.log')
  const stub = join(hostRoot, 'thread-app-server.mjs')
  writeFileSync(stub, `import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const log = ${JSON.stringify(logFile)}
const send = (packet) => console.log(JSON.stringify(packet))
appendFileSync(log, 'home=' + (process.env.CODEX_HOME ?? '') + '\\n')
for await (const line of createInterface({ input: process.stdin })) {
  const packet = JSON.parse(line)
  if (packet.method === 'initialize') { send({ id: packet.id, result: {} }); continue }
  if (packet.method === 'initialized') continue
  if (packet.method === 'thread/start') {
    appendFileSync(log, 'thread/start\\n')
    send({ id: packet.id, result: { thread: { id: 'thread-managed-1' } } })
    continue
  }
  if (packet.id !== undefined) send({ id: packet.id, error: { code: -32601, message: 'unsupported' } })
}
`, 'utf8')

  const sessions = { header: { cwd: hostRoot }, get: () => ({ header: { cwd: hostRoot } }) }
  const mounted = mount({
    accountsFile,
    accountsRoots: [hostRoot],
    sessionMapFile: join(hostRoot, 'sessions.json'),
    providers: {
      codex: {
        bin: process.execPath,
        appServerArgs: [stub],
      },
    },
  }, { sessions })
  const route = mounted.adapter.config.providers.codex
  const dshSessionId = 'dsh-b1-managed'
  const agent = { session: { id: dshSessionId, header: { cwd: hostRoot } } }

  // Command first: resolve the managed selection exactly as a slash command does.
  const fresh = await mounted.adapter.resolveCommandLaunch('codex', route, { dshSessionId, agent })
  assert(fresh.binding !== undefined, 'a fresh managed selection carries a durable binding')
  assertEqual(fresh.binding.proof, 'home', 'the resolved proof is trusted, not undefined')

  // The default thread creator compares that binding with resolveAccount().
  const created = await mounted.adapter.codexSessions.ensureThread({
    dshSessionId,
    cwd: hostRoot,
    model: 'gpt-6.1-sol',
    binding: fresh.binding,
  })
  assertEqual(created.threadId, 'thread-managed-1', 'the managed thread was created')

  const ref = mounted.adapter.codexSessions.map.get(dshSessionId, 'codex')
  assertEqual(ref.cliSessionId, 'thread-managed-1', 'the thread id is persisted')
  assertEqual(ref.accountBinding, fresh.binding, 'the four-field identity is persisted at creation')

  // A second command resolves the sticky bound identity, not a fresh selection.
  const bound = await mounted.adapter.resolveCommandLaunch('codex', route, { dshSessionId, agent })
  assertEqual(bound.binding, ref.accountBinding, 'the second command keeps the bound account')
  assertEqual(bound.env.CODEX_HOME, homeA, 'the thread creator and command share the bound home')
  const log = readFileSync(logFile, 'utf8')
  assertMatch(log, new RegExp(`home=${homeA.replace(/\\/g, '\\\\')}`),
    'the app-server spawned under the bound CODEX_HOME')
  assertMatch(log, /thread\/start/, 'the default creator issued thread/start')
})

after(() => {
  rmSync(realRoot, { recursive: true, force: true })
})
