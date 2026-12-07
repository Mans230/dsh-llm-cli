/**
 * WP40 terminal capability boundary.
 *
 * A managed account may only reach a PTY when the injected terminal host
 * explicitly proves an env/argv seam. A host that merely accepts `{type,cwd}`
 * (the current Harness contract) must never spawn the managed command: the
 * runner fails closed with NOT_SUPPORTED. Legacy PTY calls stay byte-identical.
 * A teardown that lands while `spawn` is still unresolved closes the late
 * session instead of sending input to it.
 */
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { AccountError, ERROR_CODES } from '../src/accounts/types.js'
import { resolveLaunchContext } from '../src/accounts/launch.js'
import { createPtyRunner } from '../src/command-bridge/pty-runner.js'
import { createCommandBridge } from '../src/command-bridge/bridge.js'

const agent = { id: 'agent-1' }
const spawnRequest = { type: 'bash', cwd: 'C:\\work' }

const MANAGED_TRANSPORT = Object.freeze({
  env: true,
  argv: true,
  proof: 'wp40-fake-terminal/1',
})

async function assertRejects(fn, expectedMessage) {
  let error
  try {
    await fn()
  } catch (caught) {
    error = caught
  }
  assert(error !== undefined, 'call rejects')
  if (expectedMessage !== undefined) {
    assert(error.message.includes(expectedMessage), `rejection mentions "${expectedMessage}"`)
  }
  return error
}

/**
 * Fake terminal service with the real spawn/startSend/kill signatures.
 *
 * `capabilities` is the host's explicit account-seam proof. Omitting it models
 * the shipping Harness terminal service, which ignores any env an account
 * would need and therefore cannot host a managed PTY.
 */
function fakeHost({ viewport = 'final screen', spawnGate, capabilities } = {}) {
  const calls = []
  let nextSession = 0
  const terminals = {
    async spawn(receivedAgent, request, signal) {
      calls.push({ op: 'spawn', agent: receivedAgent, request, signal })
      if (spawnGate !== undefined) await spawnGate
      nextSession += 1
      return { sessionId: `pty-${nextSession}`, motd: '' }
    },
    startSend(receivedAgent, sessionId, request) {
      calls.push({ op: 'startSend', agent: receivedAgent, sessionId, request })
      return {
        done: Promise.resolve({
          viewport,
          waitReason: 'session_exit',
          sessionStatus: { kind: 'exited', exitCode: 0, signal: null },
          truncated: false,
        }),
        readOutput: () => ({ delta: '', truncated: false }),
        cancel: () => true,
      }
    },
    async kill(receivedAgent, sessionId, reason) {
      calls.push({ op: 'kill', agent: receivedAgent, sessionId, reason })
      return true
    },
  }
  if (capabilities !== undefined) terminals.accountSpawnCapabilities = capabilities
  return { terminals, calls }
}

function ops(calls) {
  return calls.map((call) => call.op)
}

/** A real managed context from the WP07 resolver, so this is not a hand shape. */
function ompLaunch(baseEnv = { OMP_PROFILE: 'ambient', ACCOUNT_PTY_SENTINEL: 'kept' }) {
  return resolveLaunchContext({
    provider: 'omp',
    platform: 'win32',
    baseEnv,
    account: {
      id: 'account-1',
      provider: 'omp',
      authType: 'oauth',
      binding: {
        kind: 'ompCredential',
        providerId: 'openai-codex',
        credentialId: 7,
        profile: 'work',
      },
    },
  })
}

function createBridgeContext(terminals) {
  const listeners = new Map()
  const services = {
    agents: { list: () => [] },
    terminals,
    userQuestions: { async ask() { return { answers: [] } } },
  }
  return {
    logger: {
      info() {},
      warn() {},
    },
    get(name) { return services[name] },
    on(name, callback) {
      const set = listeners.get(name) ?? new Set()
      set.add(callback)
      listeners.set(name, set)
      return () => set.delete(callback)
    },
  }
}

// No launch context: the legacy spawn request is unchanged, even on a host
// with no account capability at all.
{
  const { terminals, calls } = fakeHost()
  const runner = createPtyRunner({ terminals })
  const result = await runner.run(agent, { ...spawnRequest, text: '/status' })

  assertEqual(result.status, 'completed', 'legacy PTY still runs')
  assertEqual(ops(calls), ['spawn', 'startSend', 'kill'], 'legacy PTY keeps the one-shot flow')
  assertEqual(calls[0].request, spawnRequest, 'legacy spawn receives only type and cwd')
}

// The shipping host ignores env. A managed launch must not reach spawn at all.
{
  const { terminals, calls } = fakeHost()
  const runner = createPtyRunner({ terminals })
  const error = await assertRejects(
    () => runner.run(agent, { ...spawnRequest, text: '/status', launch: ompLaunch() }),
    'verified',
  )

  assert(error instanceof AccountError, 'the refusal is a typed account error')
  assertEqual(error.code, ERROR_CODES.NOT_SUPPORTED, 'an unprovable managed PTY is NOT_SUPPORTED')
  assertEqual(ops(calls), [], 'no PTY is spawned without an env/argv seam')
}

// An injected runner with explicit host proof receives the applied env and
// argv exactly once, and never mutates the caller's base environment.
{
  const baseEnv = { OMP_PROFILE: 'ambient', ACCOUNT_PTY_SENTINEL: 'kept' }
  const before = JSON.stringify(baseEnv)
  const processProfile = process.env.OMP_PROFILE
  const { terminals, calls } = fakeHost()
  const runner = createPtyRunner({ terminals, accountTransport: MANAGED_TRANSPORT })
  const result = await runner.run(agent, {
    ...spawnRequest,
    text: '/status',
    launch: ompLaunch(baseEnv),
    baseEnv,
  })

  assertEqual(result.status, 'completed', 'a proven managed PTY runs')
  assertEqual(calls[0].request.args, ['--profile', 'work'], 'the profile argv prefix is passed to the host')
  assert(!('OMP_PROFILE' in calls[0].request.env), 'the ambient selector is cleared in the spawn env copy')
  assertEqual(calls[0].request.env.ACCOUNT_PTY_SENTINEL, 'kept', 'unrelated base env survives')
  assertEqual(JSON.stringify(baseEnv), before, 'the caller base env is not mutated')
  assertEqual(process.env.OMP_PROFILE, processProfile, 'process.env is never mutated')
}

// Capability negotiation is per-seam: an env-only host cannot run a launch
// that needs argv, and an argv-only host cannot run one that needs env.
{
  const { terminals, calls } = fakeHost()
  const runner = createPtyRunner({
    terminals,
    accountTransport: { env: true, argv: false, proof: 'wp40-env-only/1' },
  })
  const error = await assertRejects(
    () => runner.run(agent, { ...spawnRequest, text: '/status', launch: ompLaunch() }),
    'verified',
  )

  assertEqual(error.code, ERROR_CODES.NOT_SUPPORTED, 'a partial seam is not accepted')
  assertEqual(ops(calls), [], 'the argv-consuming launch is refused before spawn')
}

// The bridge facade forwards the host's explicit proof, so `bridge.pty` can use
// a capable host without a global env mutation or a second runner path.
{
  const { terminals, calls } = fakeHost({ capabilities: MANAGED_TRANSPORT })
  const bridge = createCommandBridge({ ctx: createBridgeContext(terminals) })
  const bridgeAgent = { id: 'agent-bridge', options: { provider: 'command' } }
  await bridge.attachAgent(bridgeAgent)

  const result = await bridge.pty.run(bridgeAgent, {
    ...spawnRequest,
    text: '/status',
    launch: ompLaunch(),
  })

  assertEqual(result.status, 'completed', 'bridge.pty runs a proven managed command')
  assertEqual(calls[0].request.args, ['--profile', 'work'], 'the facade runner passes the profile argv')
  await bridge.dispose()
}

// Teardown that wins an unresolved spawn closes the late session and never
// starts the foreground send.
{
  let releaseSpawn
  const spawnGate = new Promise((resolve) => { releaseSpawn = resolve })
  const { terminals, calls } = fakeHost({ spawnGate })
  const runner = createPtyRunner({ terminals, accountTransport: MANAGED_TRANSPORT })
  const controller = new AbortController()

  const running = runner.run(agent, {
    ...spawnRequest,
    text: '/status',
    launch: ompLaunch(),
    signal: controller.signal,
  })
  assertEqual(ops(calls), ['spawn'], 'the spawn is in flight')
  controller.abort()
  releaseSpawn()
  const result = await running

  assertEqual(result, { text: '', needsInput: false, status: 'cancelled' }, 'the late spawn reports cancellation')
  assertEqual(ops(calls), ['spawn', 'kill'], 'the late session is closed instead of sent to')
  assertEqual(calls.at(-1).sessionId, 'pty-1', 'the exact late session is killed')
  assertMatch(calls.at(-1).reason, /aborted|cancelled/i, 'the close names the teardown')
}

console.log('accounts terminal boundary PASS')
