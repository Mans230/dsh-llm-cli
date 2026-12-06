/**
 * Bridge terminal ownership and teardown.
 *
 * These tests use fake terminal services with the real public signatures. They
 * cover the lifecycle contract: every spawn is owned immediately, one close
 * path releases ownership only after a successful awaited close, provider
 * removal/replacement is scoped to that provider, failed closes stay tracked,
 * and concurrent disposal shares one cleanup.
 */
import { createCommandBridge } from '../src/command-bridge/bridge.js'
import { createGrokPtyRunner } from '../src/command-bridge/providers/grok.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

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

function createContext(terminals) {
  const listeners = new Map()
  const logs = []
  const services = {
    agents: { list: () => [] },
    terminals,
    userQuestions: {
      async ask() { return { answers: [] } },
    },
  }
  const ctx = {
    logger: {
      info(message) { logs.push(message) },
      warn(message) { logs.push(message) },
    },
    get(name) { return services[name] },
    on(name, callback) {
      const set = listeners.get(name) ?? new Set()
      set.add(callback)
      listeners.set(name, set)
      return () => set.delete(callback)
    },
    emit(name, payload) {
      return Promise.all([...(listeners.get(name) ?? [])].map((callback) => callback(payload)))
    },
  }
  return { ctx, logs, services, listeners }
}

let agentLedger = 0

function createAgent(provider = 'alpha', id = `agent-${++agentLedger}`) {
  const definitions = new Map()
  const ctx = {
    commands: {
      register(definition) {
        if (definitions.has(definition.name)) {
          throw new Error(`duplicate command "${definition.name}"`)
        }
        definitions.set(definition.name, definition)
        return () => {
          if (definitions.get(definition.name) === definition) definitions.delete(definition.name)
        }
      },
      find(name) { return definitions.get(name) },
      list() { return [...definitions.values()] },
    },
    effect(execute) {
      const dispose = execute()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    on() { return () => {} },
  }
  return {
    id,
    session: { id, header: { cwd: 'C:\\work' } },
    options: { provider },
    model: { current() { return { provider, model: 'model-1' } } },
    ctx,
    definitions,
  }
}

function createBridge(terminals, options = {}) {
  const harness = createContext(terminals)
  const bridge = createCommandBridge({ ctx: harness.ctx, confirm: async () => true, ...options })
  return { bridge, ...harness }
}

function provider(name, { dispose, commands = [], runCommand } = {}) {
  const calls = { loads: 0, disposes: 0 }
  const adapter = {
    calls,
    async loadCatalog(providerName) {
      calls.loads += 1
      return { provider: providerName, commands, fetchedAt: Date.now() }
    },
    async ensureSession() {
      return {
        dshSessionId: '', provider: name, cliSessionId: '',
        replayThroughSeq: -1, updatedAt: 0,
      }
    },
    async runCommand(input) {
      if (runCommand !== undefined) return runCommand(input)
      return { text: `ran on ${name}` }
    },
  }
  if (dispose !== undefined) {
    adapter.dispose = async () => {
      calls.disposes += 1
      await dispose()
    }
  }
  return adapter
}

/**
 * Fake terminal service with the public spawn/startSend/read/kill signatures.
 * `sendResolvesOnAbort` models a foreground command that the backend interrupts
 * when the lifecycle signal aborts. A custom `spawn`/`kill` can gate either
 * operation to prove in-flight behavior.
 */
function fakeTerminals(options = {}) {
  const spawns = []
  const sends = []
  const kills = []
  let nextSession = 0

  const terminals = {
    async spawn(agent, request, signal) {
      spawns.push({ agent, request, signal })
      if (options.spawn !== undefined) return options.spawn(agent, request, signal)
      nextSession += 1
      return { sessionId: `pty-${nextSession}`, motd: '' }
    },
    startSend(agent, sessionId, request) {
      sends.push({ agent, sessionId, request })
      const result = {
        viewport: options.viewport ?? 'done',
        waitReason: options.waitReason ?? 'session_exit',
        sessionStatus: { kind: 'exited', exitCode: 0, signal: null },
        truncated: false,
      }
      let done
      if (options.sendResolvesOnAbort === true) {
        if (request?.signal?.aborted === true) {
          done = Promise.resolve(result)
        } else {
          done = new Promise((resolve) => {
            request?.signal?.addEventListener('abort', () => resolve(result), { once: true })
          })
        }
      } else {
        done = Promise.resolve(result)
      }
      return {
        done,
        readOutput: () => ({ delta: '', truncated: false }),
        cancel: () => true,
      }
    },
    read() {
      return { text: options.viewport ?? '', totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }
    },
    async kill(agent, sessionId, reason) {
      kills.push({ agent, sessionId, reason })
      if (options.kill !== undefined) return options.kill(agent, sessionId, reason)
      return true
    },
  }

  return { terminals, spawns, sends, kills }
}

async function until(predicate, label) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

// An active PTY spawned through the real generic runner is closed by disposal.
{
  const { terminals, spawns, kills } = fakeTerminals({ sendResolvesOnAbort: true })
  const { bridge } = createBridge(terminals)
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)

  const running = bridge.pty.run(agent, {
    type: 'bash',
    cwd: 'C:\\work',
    text: '/status',
    timeoutMs: 250,
  })
  await until(() => spawns.length === 1, 'the generic runner to spawn')
  await bridge.dispose()

  assertEqual(kills.length, 1, 'bridge disposal closes the active generic-runner PTY')
  assertEqual(kills[0].sessionId, 'pty-1', 'the exact spawned session is closed')
  assertMatch(kills[0].reason, /bridge disposed/i, 'the close reason names the bridge')
  await running
}

// Disposal that wins an unpublished spawn closes the late session and rejects.
{
  let releaseSpawn
  const spawnGate = new Promise((resolve) => { releaseSpawn = resolve })
  const { terminals, kills } = fakeTerminals({
    spawn: async () => {
      await spawnGate
      return { sessionId: 'late-pty', motd: '' }
    },
  })
  const { bridge } = createBridge(terminals)
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)
  const facade = bridge.terminalServiceFor('alpha')

  const spawnPromise = facade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })
  const disposal = bridge.dispose()
  releaseSpawn()
  const error = await assertRejects(() => spawnPromise)

  assertMatch(error.message, /disposed|cancelled/i, 'the late spawn is rejected, not returned')
  assertEqual(kills.map((kill) => kill.sessionId), ['late-pty'], 'the late session is closed immediately')
  await disposal
}

// Agent disposal closes only that exact agent's owned sessions.
{
  const { terminals, kills } = fakeTerminals()
  const { bridge } = createBridge(terminals)
  const first = createAgent('alpha', 'agent-first')
  const second = createAgent('alpha', 'agent-second')
  await bridge.attachAgent(first)
  await bridge.attachAgent(second)
  const facade = bridge.terminalServiceFor('alpha')

  await facade.spawn(first, { type: 'bash', cwd: 'C:\\work' })
  await facade.spawn(second, { type: 'bash', cwd: 'C:\\work' })
  await bridge.detachAgent(first, 'agent disposed')

  assertEqual(kills.map((kill) => kill.sessionId), ['pty-1'], 'only the detached agent PTY is closed')
  assertEqual(kills[0].reason, 'agent disposed', 'the reason is preserved')

  await bridge.dispose()
  assertEqual(kills.map((kill) => kill.sessionId), ['pty-1', 'pty-2'], 'the remaining agent PTY closes with the bridge')
}

// Removing a provider closes only that provider's PTYs and disposes it.
{
  const { terminals, kills } = fakeTerminals()
  const { bridge } = createBridge(terminals)
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)
  const alpha = provider('alpha', { dispose: async () => {} })
  const beta = provider('beta', { dispose: async () => {} })
  const removeAlpha = bridge.registerProvider('alpha', alpha)
  bridge.registerProvider('beta', beta)
  await bridge.whenSettled()

  const alphaFacade = bridge.terminalServiceFor('alpha')
  const betaFacade = bridge.terminalServiceFor('beta')
  await alphaFacade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })
  await betaFacade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })

  assertEqual(typeof removeAlpha, 'function', 'registration returns a disposer')
  removeAlpha()
  await bridge.whenSettled()

  assertEqual(kills.map((kill) => kill.sessionId), ['pty-1'], 'only the removed provider PTY is closed')
  assertEqual(alpha.calls.disposes, 1, 'the displaced adapter is disposed once')
  assertEqual(beta.calls.disposes, 0, 'the other provider is untouched')

  await bridge.dispose()
  assertEqual(kills.map((kill) => kill.sessionId), ['pty-1', 'pty-2'], 'the other provider PTY closes with the bridge')
}

// Provider removal aborts and awaits that provider's in-flight command before
// disposing the adapter.
{
  const events = []
  const adapter = provider('alpha', {
    dispose: async () => { events.push('dispose') },
    commands: [{ name: 'status', description: 'status', source: 'builtin', execution: 'protocol' }],
    runCommand: async ({ signal }) => {
      events.push('run')
      await new Promise((resolve) => {
        if (signal?.aborted === true) {
          resolve()
          return
        }
        signal?.addEventListener('abort', () => {
          events.push('aborted')
          resolve()
        }, { once: true })
      })
      events.push('run-settled')
      return { text: 'ok' }
    },
  })
  const { terminals } = fakeTerminals()
  const { bridge } = createBridge(terminals)
  const agent = createAgent('alpha')
  const remove = bridge.registerProvider('alpha', adapter)
  await bridge.attachAgent(agent)
  await bridge.whenSettled()

  const definition = agent.definitions.get('status')
  assert(definition !== undefined, 'the provider command is registered')
  const running = definition.handler({
    agent,
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  })
  running.catch(() => {})
  await until(() => events.includes('run'), 'the command to start')

  remove()
  await bridge.whenSettled()
  await running

  assertEqual(
    events,
    ['run', 'aborted', 'run-settled', 'dispose'],
    'removal aborts, awaits the command, then disposes the adapter',
  )
}

// A failed close during agent detach is reported once and stays retained.
{
  const { terminals, kills } = fakeTerminals({
    kill: async () => { throw new Error('detach kill failed') },
  })
  const { bridge, logs } = createBridge(terminals)
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)
  const facade = bridge.terminalServiceFor('alpha')
  await facade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })

  await bridge.detachAgent(agent, 'agent disposed')
  assertEqual(kills.length, 1, 'the close was attempted')
  assertEqual(
    logs.filter((line) => /could not be closed/i.test(line)).length,
    1,
    'detach reports the retained session instead of swallowing it',
  )

  await bridge.detachAgent(agent, 'agent disposed')
  assertEqual(
    logs.filter((line) => /could not be closed/i.test(line)).length,
    1,
    'the retained session is not reported twice',
  )
}

// A failed close of an unpublished session is retained and retried by disposal.
{
  let releaseSpawn
  const spawnGate = new Promise((resolve) => { releaseSpawn = resolve })
  let killAttempts = 0
  const { terminals, kills } = fakeTerminals({
    spawn: async () => {
      await spawnGate
      return { sessionId: 'late-pty', motd: '' }
    },
    kill: async () => {
      killAttempts += 1
      if (killAttempts === 1) throw new Error('late close failed')
      return true
    },
  })
  const { bridge, logs } = createBridge(terminals)
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)
  const facade = bridge.terminalServiceFor('alpha')

  const spawnPromise = facade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })
  const disposal = bridge.dispose()
  releaseSpawn()
  await assertRejects(() => spawnPromise)
  await disposal

  assertEqual(kills.length, 2, 'the unpublished session is retried during disposal')
  assertEqual(
    logs.filter((line) => /could not be closed/i.test(line)).length,
    1,
    'the unpublished failure is reported once',
  )
  assertEqual(
    await bridge.closeTerminalSession(agent, 'late-pty', 'retry'),
    false,
    'the successful retry released the retained record',
  )
}

// Provider-bound ownership hooks let an injected runner's PTY close with the
// provider that dispatched it.
{
  const { terminals, kills } = fakeTerminals()
  const { bridge } = createBridge(terminals)
  const agent = createAgent('alpha')
  const adapter = provider('alpha', { dispose: async () => {} })
  const remove = bridge.registerProvider('alpha', adapter)
  await bridge.attachAgent(agent)
  await bridge.whenSettled()

  const hooks = bridge.terminalHooksFor('alpha', agent)
  const release = hooks.ownTerminalSession('injected-pty')
  assertEqual(typeof release, 'function', 'the hook returns an idempotent release')

  remove()
  await bridge.whenSettled()

  assertEqual(kills.map((kill) => kill.sessionId), ['injected-pty'], 'provider removal closes the injected PTY')
  assertEqual(kills[0].reason, 'provider "alpha" removed', 'the reason names the provider')
}

// A post-disposal spawn is rejected before creating any provider slot.
{
  const { terminals, spawns } = fakeTerminals()
  const { bridge } = createBridge(terminals)
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)
  await bridge.dispose()

  const facade = bridge.terminalServiceFor('ghost')
  const error = await assertRejects(() => facade.spawn(agent, { type: 'bash', cwd: 'C:\\work' }))
  assertMatch(error.message, /disposed/i, 'the post-disposal spawn is rejected')
  assertEqual(spawns.length, 0, 'the terminal service is never called')
  assertEqual(bridge.providerSlotCount, 0, 'no dead provider slot is created')
}

// Global disposal is bounded even when a spawn ignores its abort signal.
{
  const { terminals, spawns } = fakeTerminals({
    spawn: () => new Promise(() => {}),
  })
  const { bridge, logs } = createBridge(terminals, { providerDrainTimeoutMs: 25 })
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)
  const facade = bridge.terminalServiceFor('alpha')
  const running = facade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })
  running.catch(() => {})
  await until(() => spawns.length === 1, 'the ignoring spawn to start')

  const started = Date.now()
  await bridge.dispose()
  const elapsed = Date.now() - started

  assert(elapsed < 1_000, `disposal resolves within the drain bound (took ${elapsed}ms)`)
  assert(
    logs.some((line) => /disposal timed out.*in-flight operation/i.test(line)),
    'disposal reports the unsettled work instead of claiming a clean drain',
  )
}

// Replacement disposes the displaced adapter and its PTYs, not the new one.
{
  const { terminals, kills } = fakeTerminals()
  const { bridge } = createBridge(terminals)
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)
  const oldAdapter = provider('alpha', { dispose: async () => {} })
  bridge.registerProvider('alpha', oldAdapter)
  await bridge.whenSettled()

  const facade = bridge.terminalServiceFor('alpha')
  await facade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })

  const newAdapter = provider('alpha', { dispose: async () => {} })
  bridge.registerProvider('alpha', newAdapter)
  await bridge.whenSettled()

  assertEqual(kills.map((kill) => kill.sessionId), ['pty-1'], 'the displaced generation PTY is closed')
  assertEqual(oldAdapter.calls.disposes, 1, 'the replaced adapter is disposed once')
  assertEqual(newAdapter.calls.disposes, 0, 'the replacement adapter stays active')

  await facade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })
  await bridge.dispose()
  assertEqual(kills.map((kill) => kill.sessionId), ['pty-1', 'pty-2'], 'only the new generation PTY closes at disposal')
  assertEqual(newAdapter.calls.disposes, 1, 'the replacement adapter is disposed at bridge disposal')
}

// A successful close releases ownership so a second close never kills again.
{
  const { terminals, kills } = fakeTerminals()
  const { bridge } = createBridge(terminals)
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)
  const facade = bridge.terminalServiceFor('alpha')
  const spawned = await facade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })

  assertEqual(await facade.kill(agent, spawned.sessionId, 'command done'), true, 'the first close succeeds')
  assertEqual(await facade.kill(agent, spawned.sessionId, 'command done'), false, 'the released record is not killed twice')
  assertEqual(kills.length, 1, 'the terminal service sees exactly one close')
}

// A failed close stays tracked, is retried, and is reported by disposal.
{
  const { terminals, kills } = fakeTerminals({
    kill: async () => { throw new Error('kill failed') },
  })
  const { bridge, logs } = createBridge(terminals)
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)
  const facade = bridge.terminalServiceFor('alpha')
  const spawned = await facade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })

  await assertRejects(() => facade.kill(agent, spawned.sessionId, 'command done'), 'kill failed')
  assertEqual(kills.length, 1, 'the failed close was attempted')

  await bridge.dispose()
  assert(kills.length >= 2, 'disposal retries the tracked record')
  assert(
    logs.some((line) => /could not be closed/i.test(line)),
    'disposal reports the unreleased session instead of claiming success',
  )

  await assertRejects(
    () => bridge.closeTerminalSession(agent, spawned.sessionId, 'retry'),
    'kill failed',
  )
  assertEqual(kills.length >= 3, true, 'the record remains available for an explicit retry')
}

// Concurrent disposal returns the same promise and performs one cleanup.
{
  let releaseKill
  const killGate = new Promise((resolve) => { releaseKill = resolve })
  const { terminals, kills } = fakeTerminals({
    kill: async () => {
      await killGate
      return true
    },
  })
  const { bridge } = createBridge(terminals)
  const agent = createAgent('alpha')
  await bridge.attachAgent(agent)
  const facade = bridge.terminalServiceFor('alpha')
  await facade.spawn(agent, { type: 'bash', cwd: 'C:\\work' })

  const first = bridge.dispose()
  const second = bridge.dispose()
  assertEqual(first, second, 'concurrent callers share the disposal promise')
  await until(() => kills.length === 1, 'one cleanup close to start')
  await new Promise((resolve) => setTimeout(resolve, 5))
  assertEqual(kills.length, 1, 'the in-flight close is not duplicated')
  releaseKill()
  await Promise.all([first, second])
  assertEqual(kills.length, 1, 'disposal settles after the single awaited cleanup')
}

// Grok's PTY runner uses the provider facade, so bridge disposal owns its PTY.
{
  const { terminals, spawns, sends, kills } = fakeTerminals({ sendResolvesOnAbort: true })
  const { bridge } = createBridge(terminals)
  const agent = createAgent('grok')
  await bridge.attachAgent(agent)
  const runner = createGrokPtyRunner({
    terminals: bridge.terminalServiceFor('grok'),
    timeoutMs: 5_000,
  })

  const running = runner.run(agent, {
    type: 'bash',
    cwd: 'C:\\work',
    launch: 'fake-grok',
    text: '/export',
  })
  running.catch(() => {})
  await until(() => spawns.length === 1, 'the Grok runner to spawn')
  await until(() => sends.length === 1, 'the Grok launch send to start')
  await bridge.dispose()
  await running.catch(() => {})

  assertEqual(kills.length >= 1, true, 'bridge disposal closes the Grok-owned PTY')
  assertEqual(kills[0].sessionId, 'pty-1', 'the Grok PTY is the one that was killed')
  assertMatch(kills[0].reason, /bridge disposed/i, 'the Grok close names the bridge lifecycle')
}

// Grok cleanup failure reaches the caller instead of being swallowed.
{
  const { terminals, kills } = fakeTerminals({
    viewport: 'minimal ctrl+o transcript',
    waitReason: 'stdin_read',
    kill: async () => { throw new Error('grok kill failed') },
  })
  const { bridge } = createBridge(terminals)
  const agent = createAgent('grok')
  await bridge.attachAgent(agent)
  const runner = createGrokPtyRunner({
    terminals: bridge.terminalServiceFor('grok'),
    timeoutMs: 1_000,
    pollMs: 1,
  })

  const error = await assertRejects(
    () => runner.run(agent, { type: 'bash', cwd: 'C:\\work', launch: 'fake-grok', text: '/export' }),
    'grok kill failed',
  )
  assertEqual(error.message, 'grok kill failed', 'the cleanup error is the surfaced failure')
  assertEqual(kills.length, 1, 'the cleanup was attempted once')
}

console.log('command-bridge lifecycle PASS')
