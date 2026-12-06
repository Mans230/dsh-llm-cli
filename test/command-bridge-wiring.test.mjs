/**
 * Command bridge wiring: the host plugin owns the bridge lifecycle.
 *
 * The provider registry starts empty and a test adapter is inserted directly.
 * These fakes stand in for the Harness services (`agents`, `terminals`,
 * `userQuestions`) and for one agent, so the suite exercises applying the real
 * plugin, per-agent registration, model switches, and disposal without spawning
 * a CLI or a PTY.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { commandBridgeFor } from '../src/command-bridge/bridge.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const root = mkdtempSync(join(tmpdir(), 'dsh-command-bridge-wiring-'))
let ledger = 0

function command(name) {
  return { name, description: `${name} command`, source: 'builtin', execution: 'protocol' }
}

/** A fake provider bridge whose catalog is fixed per instance. */
function provider(name, commands) {
  const calls = []
  return {
    name,
    calls,
    async loadCatalog(providerName, signal, context) {
      calls.push({ provider: providerName, signal, context })
      return { provider: providerName, commands: commands.map(command), fetchedAt: Date.now() }
    },
    async ensureSession() {
      return {
        dshSessionId: '', provider: name, cliSessionId: '',
        replayThroughSeq: -1, updatedAt: 0,
      }
    },
    async runCommand() {
      return { text: `ran on ${name}` }
    },
  }
}

/**
 * Minimal fake agent: a recording command registry, a per-agent event bus,
 * and a mutable model selection. Effects are recorded so agent disposal can be
 * simulated.
 */
function createAgent(initialProvider, id = 'session-1') {
  let selection = { provider: initialProvider, model: 'model-1' }
  const definitions = new Map()
  const listeners = new Map()
  const effects = []

  const ctx = {
    commands: {
      register(definition) {
        if (definitions.has(definition.name)) {
          throw new Error(`command "${definition.name}" is already registered in this scope`)
        }
        definitions.set(definition.name, definition)
        return () => {
          if (definitions.get(definition.name) === definition) definitions.delete(definition.name)
        }
      },
      find(name) { return definitions.get(name) },
      list() { return [...definitions.values()] },
    },
    on(name, callback) {
      const set = listeners.get(name) ?? new Set()
      set.add(callback)
      listeners.set(name, set)
      return () => set.delete(callback)
    },
    emit(name, ...args) {
      return Promise.all([...(listeners.get(name) ?? [])].map((callback) => callback(...args)))
    },
    effect(execute) {
      const disposer = execute()
      effects.push(disposer)
      return () => {
        const index = effects.indexOf(disposer)
        if (index >= 0) effects.splice(index, 1)
        if (typeof disposer === 'function') return disposer()
      }
    },
  }

  const agent = {
    id,
    session: { id, header: { cwd: 'C:\\work' } },
    options: { provider: initialProvider },
    model: {
      current() { return { ...selection } },
    },
    select(providerName, model = 'model-2') {
      selection = { provider: providerName, model }
    },
    ctx,
    definitions,
    listeners,
    effects,
  }
  return agent
}

/** One fake Harness context with only the services this task resolves. */
function createContext(services) {
  const listeners = new Map()
  const effects = []
  const logs = []
  const routes = []
  const tools = []
  const childEffects = []

  const makeEffect = (store) => (execute) => {
    const disposer = execute()
    if (typeof disposer === 'function') store.push(disposer)
    return () => {
      const index = store.indexOf(disposer)
      if (index >= 0) store.splice(index, 1)
      if (typeof disposer === 'function') return disposer()
    }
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
    async emit(name, payload) {
      for (const callback of [...(listeners.get(name) ?? [])]) await callback(payload)
    },
    effect: makeEffect(effects),
    inject(_deps, callback) {
      return callback({
        ...services,
        tools: { register(tool) { tools.push(tool) } },
        webServer: { register() { return () => {} } },
        effect: makeEffect(childEffects),
      })
    },
    llm: {
      registerAdapter(names) {
        routes.push(...names)
        return () => {}
      },
    },
    listeners,
    logs,
    routes,
    tools,
    async dispose() {
      for (const store of [childEffects, effects]) {
        while (store.length > 0) {
          const disposer = store.pop()
          await disposer()
        }
      }
    },
  }
  return ctx
}

function services() {
  const terminals = {
    kills: [],
    async kill(agent, id, reason) {
      this.kills.push({ agent, id, reason })
      return true
    },
  }
  const userQuestions = {
    asks: [],
    async ask(request) {
      this.asks.push(request)
      return { answers: [{ id: request.questions[0].id, selected: ['Run'] }] }
    },
  }
  const agents = {
    list() { return [] },
    get() { return undefined },
  }
  return { agents, terminals, userQuestions }
}

function config(overrides = {}) {
  return {
    cwd: root,
    autoInstall: false,
    usageFile: join(root, `ledger-${++ledger}.json`),
    providers: {
      opencode: { bin: process.execPath },
      grok: false,
      codex: false,
      omp: false,
      hermes: false,
    },
    ...overrides,
  }
}

// --- 1. The flag off leaves the plugin exactly as it was -------------------
{
  const ctx = createContext(services())
  let listenerCalls = 0
  const originalOn = ctx.on
  ctx.on = (...args) => {
    listenerCalls += 1
    return originalOn(...args)
  }

  const bridge = apply(ctx, config({ commandBridge: false }))
  assertEqual(bridge, undefined, 'the flag off creates no bridge')
  assertEqual(commandBridgeFor(ctx), undefined, 'the flag off exposes no bridge')
  assertEqual(listenerCalls, 0, 'the flag off registers no event listeners')
  assert(ctx.routes.includes('opencode'), 'the routes still register with the bridge off')
}

// --- 2. The flag on attaches the lifecycle listener ------------------------
{
  const ctx = createContext(services())
  apply(ctx, config())
  const bridge = commandBridgeFor(ctx)
  assert(bridge !== undefined, 'the flag on creates a bridge')
  assertEqual(ctx.listeners.has('agent/created'), true, 'agent/created is observed')
  assertEqual(ctx.listeners.has('agent/disposed'), true, 'agent/disposed is observed')
  assertEqual(Object.keys(bridge.providers).length, 0, 'the provider registry starts empty')
  assert(ctx.routes.includes('opencode'), 'the ordinary routes still register')
  await ctx.dispose()
}

// --- 3. Creating an agent registers its provider's catalog ----------------
{
  const ctx = createContext(services())
  apply(ctx, config())
  const bridge = commandBridgeFor(ctx)
  const adapter = provider('omp', ['session', 'review'])
  bridge.providers.omp = adapter

  const agent = createAgent('omp')
  await ctx.emit('agent/created', { agent, source: 'startup' })

  assertEqual([...agent.definitions.keys()], ['session', 'review'], 'the fake agent receives the provider catalog')
  assertEqual(adapter.calls.length, 1, 'the catalog is loaded exactly once')
  assertEqual(adapter.calls[0].provider, 'omp', 'the selected provider is passed to loadCatalog')
  assertEqual(adapter.calls[0].context.agent, agent, 'the loading context names the exact agent')
  assertEqual(adapter.calls[0].context.sessionId, agent.id, 'the loading context carries the session id')
  assertEqual(adapter.calls[0].context.cwd, 'C:\\work', 'the loading context carries the agent cwd')
  await ctx.dispose()
}

// --- 4. A model-selection change re-registers the new provider ------------
{
  const ctx = createContext(services())
  apply(ctx, config())
  const bridge = commandBridgeFor(ctx)
  const omp = provider('omp', ['session'])
  const hermes = provider('hermes', ['profile', 'model'])
  bridge.providers.omp = omp
  bridge.providers.hermes = hermes

  const agent = createAgent('omp')
  await ctx.emit('agent/created', { agent, source: 'startup' })
  assertEqual([...agent.definitions.keys()], ['session'], 'the first provider is registered')

  agent.select('hermes')
  await agent.ctx.emit('session/event', agent.session, {
    type: 'model/selection',
    data: { provider: 'hermes', model: 'model-2' },
  })
  await bridge.whenSettled()

  assertEqual([...agent.definitions.keys()], ['profile', 'hermes:model'], 'the new provider replaces the old catalog')
  assertEqual(hermes.calls.length, 1, 'the new provider catalog is loaded')

  // Switching to a provider with no bridge removes the old CLI's commands.
  agent.select('deepseek')
  await agent.ctx.emit('session/event', agent.session, {
    type: 'model/selection',
    data: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  await bridge.whenSettled()
  assertEqual([...agent.definitions.keys()], [], 'a non-CLI provider contributes no commands')
  await ctx.dispose()
}

// --- 5. Disposal removes listeners, registrations, and owned terminal sessions
{
  const svc = services()
  const ctx = createContext(svc)
  apply(ctx, config())
  const bridge = commandBridgeFor(ctx)
  bridge.providers.omp = provider('omp', ['session'])

  const agent = createAgent('omp')
  await ctx.emit('agent/created', { agent, source: 'startup' })
  assertEqual([...agent.definitions.keys()], ['session'], 'commands exist before disposal')

  const release = bridge.ownTerminalSession(agent, 'pty-7')
  assertEqual(typeof release, 'function', 'owning a terminal session returns a release function')

  await ctx.dispose()

  assertEqual(agent.definitions.size, 0, 'plugin disposal unregisters every command')
  assertEqual(agent.listeners.get('session/event')?.size ?? 0, 0, 'the per-agent model listener is removed')
  assertEqual(ctx.listeners.get('agent/created')?.size ?? 0, 0, 'the agent/created listener is removed')
  assertEqual(ctx.listeners.get('agent/disposed')?.size ?? 0, 0, 'the agent/disposed listener is removed')
  assertEqual(svc.terminals.kills.length, 1, 'one bridge-owned terminal session is closed')
  assertEqual(svc.terminals.kills[0].id, 'pty-7', 'the exact owned session is closed')
  assertMatch(svc.terminals.kills[0].reason, /bridge disposed/i, 'the close reason names the bridge')
  assertEqual(bridge.disposed, true, 'the bridge reports itself disposed')
}

// --- 6. A missing required service is a clear, non-fatal log --------------
{
  const svc = services()
  delete svc.agents
  const ctx = createContext(svc)
  apply(ctx, config())
  const bridge = commandBridgeFor(ctx)

  assertEqual(bridge, undefined, 'the bridge stays inert when a required service is missing')
  assert(
    ctx.logs.some((line) => /command bridge/i.test(line) && /agents/i.test(line)),
    'the log names the missing service',
  )
  assert(ctx.routes.includes('opencode'), 'the rest of the plugin still registers its routes')
  assertEqual(ctx.listeners.has('agent/created'), false, 'no lifecycle listener leaks from a failed bridge')
}

// --- 7. A missing confirmation seam also disables only the bridge ----------
{
  const svc = services()
  delete svc.userQuestions
  const ctx = createContext(svc)
  apply(ctx, config())
  const bridge = commandBridgeFor(ctx)

  assertEqual(bridge, undefined, 'without userQuestions the bridge does not register commands')
  assert(
    ctx.logs.some((line) => /command bridge/i.test(line) && /userQuestions/i.test(line)),
    'the log names the missing confirmation seam',
  )
  assert(ctx.routes.includes('opencode'), 'the ordinary routes still work')
}

// --- 8. A destructive command asks the user-question seam first -----------
{
  const svc = services()
  const ctx = createContext(svc)
  apply(ctx, config())
  const bridge = commandBridgeFor(ctx)
  bridge.providers.omp = provider('omp', ['clear'])

  const agent = createAgent('omp')
  await ctx.emit('agent/created', { agent, source: 'startup' })
  const definition = agent.definitions.get('clear')
  assert(definition !== undefined, 'the destructive command is registered')

  const run = await definition.handler({
    agent,
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  })
  assertEqual(run.kind, 'success', 'an approved destructive command runs')
  assertEqual(svc.userQuestions.asks.length, 1, 'one confirmation question is asked')
  const request = svc.userQuestions.asks[0]
  assertEqual(request.agent, agent, 'the question is routed to the invoking agent')
  assertEqual(request.questions[0].intent.kind, 'approval', 'the question is an approval card')
  assertEqual(request.questions[0].options.map((option) => option.label), ['Run', 'Cancel'], 'the approval offers Run and Cancel')

  // Refusal settles before the provider session or command is touched.
  const refusing = services()
  refusing.userQuestions.ask = async (asked) => ({
    answers: [{ id: asked.questions[0].id, selected: ['Cancel'] }],
  })
  const refusalCtx = createContext(refusing)
  apply(refusalCtx, config())
  const refusalBridge = commandBridgeFor(refusalCtx)
  const refusalProvider = provider('omp', ['clear'])
  let ran = false
  refusalProvider.runCommand = async () => { ran = true; return { text: 'ran' } }
  refusalBridge.providers.omp = refusalProvider
  const refusalAgent = createAgent('omp')
  await refusalCtx.emit('agent/created', { agent: refusalAgent, source: 'startup' })
  const refused = await refusalAgent.definitions.get('clear').handler({
    agent: refusalAgent,
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  })
  assertEqual(refused.kind, 'error', 'a refused destructive command is an error result')
  assertMatch(refused.text, /cancelled/i, 'the refusal explains the cancellation')
  assertEqual(ran, false, 'a refused command never reaches the provider')
}

// --- 9. Agent disposal cleans up without waiting for plugin disposal ------
{
  const svc = services()
  const ctx = createContext(svc)
  apply(ctx, config())
  const bridge = commandBridgeFor(ctx)
  bridge.providers.omp = provider('omp', ['session'])

  const agent = createAgent('omp')
  await ctx.emit('agent/created', { agent, source: 'startup' })
  bridge.ownTerminalSession(agent, 'pty-agent')
  await ctx.emit('agent/disposed', { agent })

  assertEqual(agent.definitions.size, 0, 'agent disposal unregisters its commands')
  assertEqual(agent.listeners.get('session/event')?.size ?? 0, 0, 'agent disposal removes its model listener')
  assertEqual(svc.terminals.kills.length, 1, 'agent disposal closes its bridge-owned terminal session')
  assertEqual(svc.terminals.kills[0].id, 'pty-agent', 'the right session is closed')
  assertEqual(bridge.disposed, false, 'the plugin bridge itself remains live')
  await ctx.dispose()
}

console.log('command-bridge wiring PASS')
