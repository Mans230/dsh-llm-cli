/**
 * WP35 bridge launch resolver interface.
 *
 * The command bridge must resolve an account launch per operation (agent +
 * DSH session), hand that context to a registered provider factory, and never
 * capture or mutate a global environment at mount time. Legacy/no-binding
 * launches keep the exact context shape they had before accounts existed.
 */
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { createCommandBridge } from '../src/command-bridge/bridge.js'
import { resolveLaunchContext } from '../src/accounts/launch.js'

const CWD = 'C:\\work\\project'

function command(name) {
  return { name, description: `${name} command`, source: 'builtin', execution: 'protocol' }
}

async function until(predicate, label) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function createContext() {
  const listeners = new Map()
  const logs = []
  const services = {
    agents: { list: () => [] },
    terminals: {
      async spawn() { return { sessionId: 'pty', motd: '' } },
      async kill() { return true },
      startSend() {
        return {
          done: Promise.resolve({ viewport: '', waitReason: 'session_exit' }),
          readOutput: () => ({ delta: '', truncated: false }),
          cancel: () => true,
        }
      },
    },
    userQuestions: { async ask() { return { answers: [] } } },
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
  }
  return { ctx, logs }
}

let agentLedger = 0

function createAgent(provider, id = `agent-${++agentLedger}`) {
  const definitions = new Map()
  const state = {
    provider,
    current() { return { provider: state.provider, model: 'model-1' } },
  }
  const ctx = {
    commands: {
      register(definition) {
        if (definitions.has(definition.name)) throw new Error('duplicate command')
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
      return () => { if (typeof dispose === 'function') dispose() }
    },
    on() { return () => {} },
  }
  return {
    id,
    session: { id, header: { cwd: CWD } },
    options: { provider },
    model: { current: () => state.current() },
    setProvider(next) { state.provider = next },
    ctx,
    definitions,
  }
}

function ompAccount() {
  return {
    id: 'account-a',
    provider: 'omp',
    authType: 'oauth',
    binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 7, profile: 'work' },
  }
}

function ompLaunch(baseEnv) {
  return resolveLaunchContext({
    provider: 'omp',
    platform: 'win32',
    baseEnv,
    account: ompAccount(),
  })
}

function bindingFor(launch, generation = 3) {
  return {
    kind: 'bound',
    source: 'session',
    accountId: 'account-a',
    bindingKey: launch.bindingKey,
    scopeKey: launch.scopeKey,
    generation,
    proof: 'provider-managed',
  }
}

function providerObject(calls) {
  return {
    async loadCatalog(provider, signal, context) {
      calls.loads.push({ provider, context })
      return { provider, commands: [command('status')], fetchedAt: 1 }
    },
    async ensureSession(input) {
      calls.sessions.push(input)
      return {
        dshSessionId: input.agent?.session?.id ?? '',
        provider: 'omp',
        cliSessionId: 'cli-1',
        replayThroughSeq: -1,
        updatedAt: 0,
      }
    },
    async runCommand(input) {
      calls.runs.push(input)
      return { text: 'ok', status: 'completed' }
    },
  }
}

// 1. Managed context is resolved per operation, the factory receives it, and
// the same context (launch + binding) reaches catalog, session and command.
{
  const { ctx } = createContext()
  const baseEnv = { OMP_PROFILE: 'ambient', ACCOUNT_SENTINEL: 'kept' }
  const launch = ompLaunch(baseEnv)
  const binding = bindingFor(launch, 3)
  const resolutions = []
  const factoryContexts = []
  const inner = { loads: [], sessions: [], runs: [] }
  const factory = (context) => {
    factoryContexts.push(context)
    const bridge = providerObject(inner)
    bridge.dispose = async () => {}
    return bridge
  }
  const bridge = createCommandBridge({
    ctx,
    confirm: async () => true,
    resolveLaunch: async (input) => {
      resolutions.push(input)
      return { resolved: binding, context: launch, account: ompAccount() }
    },
  })
  const agent = createAgent('omp', 'dsh-managed-1')
  const processBefore = JSON.stringify(process.env)
  const envBefore = JSON.stringify(baseEnv)
  try {
    bridge.registerProvider('omp', factory)
    await bridge.attachAgent(agent)
    await bridge.whenSettled()

    assertEqual(resolutions[0].provider, 'omp', 'the resolver is called with the provider')
    assertEqual(resolutions[0].dshSessionId, 'dsh-managed-1', 'the resolver receives the DSH session id')
    assertEqual(resolutions[0].sessionId, 'dsh-managed-1', 'the resolver receives sessionId too')
    assertEqual(resolutions[0].agent, agent, 'the resolver receives the exact agent')
    assertEqual(resolutions[0].cwd, CWD, 'the resolver receives the agent cwd')

    assert(factoryContexts.length >= 1, 'the provider factory is invoked')
    const catalogContext = inner.loads[0].context
    assertEqual(catalogContext.launch, launch, 'the launch context reaches loadCatalog')
    assertEqual(catalogContext.binding, binding, 'the resolved binding reaches loadCatalog')
    assertEqual(catalogContext.sessionId, 'dsh-managed-1', 'the catalog context carries the DSH session id')

    const definition = agent.definitions.get('status')
    assert(definition !== undefined, 'the managed catalog registered a command')
    const result = await definition.handler({
      agent,
      rawInput: '',
      attachments: [],
      signal: new AbortController().signal,
    })
    assertEqual(result.kind, 'success', 'the command succeeds')

    assert(inner.sessions.length === 1, 'ensureSession received the operation context')
    assertEqual(inner.sessions[0].context.launch, launch, 'ensureSession sees the launch')
    assert(inner.runs.length === 1, 'runCommand received the operation context')
    assertEqual(inner.runs[0].context.launch, launch, 'runCommand sees the same managed launch')
    assertEqual(inner.runs[0].context.binding, binding, 'runCommand sees the binding')
    assert(resolutions.length >= 3, 'launch is resolved per operation, not captured once')

    assertEqual(JSON.stringify(process.env), processBefore, 'process.env is never mutated')
    assertEqual(JSON.stringify(baseEnv), envBefore, 'the caller base environment is never mutated')
  } finally {
    await bridge.dispose()
  }
}

// 2. No resolver / legacy resolver keeps the original context and carries no
// binding. This is the no-feature path existing users run.
{
  const { ctx } = createContext()
  const inner = { loads: [], sessions: [], runs: [] }
  const bridge = createCommandBridge({ ctx, confirm: async () => true })
  const agent = createAgent('omp', 'dsh-legacy-object')
  try {
    bridge.registerProvider('omp', providerObject(inner))
    await bridge.attachAgent(agent)
    await bridge.whenSettled()
    const context = inner.loads[0].context
    assertEqual(context.agent, agent, 'legacy context keeps the agent')
    assertEqual(context.sessionId, 'dsh-legacy-object', 'legacy context keeps the session id')
    assertEqual(context.cwd, CWD, 'legacy context keeps the cwd')
    assert(!Object.hasOwn(context, 'launch'), 'a no-feature bridge adds no launch')
    assert(!Object.hasOwn(context, 'binding'), 'a no-feature bridge adds no binding')
  } finally {
    await bridge.dispose()
  }
}

// 3. A resolver that explicitly reports legacy passes the LaunchContext through
// but still does not fabricate an account binding.
{
  const { ctx } = createContext()
  const baseEnv = { OMP_PROFILE: 'ambient' }
  const launch = resolveLaunchContext({
    provider: 'omp',
    platform: 'win32',
    baseEnv,
    account: null,
  })
  const factoryContexts = []
  const bridge = createCommandBridge({
    ctx,
    confirm: async () => true,
    resolveLaunch: async () => ({
      resolved: {
        kind: 'legacy',
        source: 'legacy',
        accountId: null,
        bindingKey: 'legacy:omp',
        scopeKey: launch.scopeKey,
        generation: 0,
        proof: 'legacy',
      },
      context: launch,
      account: null,
    }),
    providers: {
      omp: (context) => {
        factoryContexts.push(context)
        return providerObject({ loads: [], sessions: [], runs: [] })
      },
    },
  })
  const agent = createAgent('omp', 'dsh-legacy-resolver')
  try {
    await bridge.attachAgent(agent)
    await bridge.whenSettled()
    assertEqual(factoryContexts.length, 1, 'the legacy factory still receives context')
    assertEqual(factoryContexts[0].launch.mode, 'legacy', 'legacy launch mode is preserved')
    assert(!Object.hasOwn(factoryContexts[0], 'binding'), 'legacy has no account binding')
  } finally {
    await bridge.dispose()
  }
}

// 4. A conflict resolution fails closed: no provider factory or catalog runs.
{
  const { ctx, logs } = createContext()
  let factoryCalls = 0
  const bridge = createCommandBridge({
    ctx,
    confirm: async () => true,
    resolveLaunch: async () => ({
      resolved: {
        kind: 'conflict',
        source: 'session',
        accountId: 'account-a',
        bindingKey: 'binding-a',
        scopeKey: '',
        generation: 0,
        proof: 'legacy',
        error: { code: 'CONFLICT', message: 'the bound account store generation changed' },
      },
    }),
  })
  const agent = createAgent('omp', 'dsh-conflict')
  try {
    bridge.registerProvider('omp', () => {
      factoryCalls += 1
      return providerObject({ loads: [], sessions: [], runs: [] })
    })
    await bridge.attachAgent(agent)
    await bridge.whenSettled()
    assertEqual(factoryCalls, 0, 'a conflict never invokes the provider factory')
    assertEqual(agent.definitions.size, 0, 'a conflict registers no commands')
    assert(logs.some((line) => /could not register/i.test(line)), 'the conflict is reported, not swallowed')
  } finally {
    await bridge.dispose()
  }
}

// 5. Retarget generation: a slow catalog for the old provider cannot publish
// after the agent moves to another provider. Disposing the bridge aborts an
// in-flight factory and disposes every materialized bridge exactly once.
{
  const { ctx } = createContext()
  let releaseOld
  let oldStarted = false
  const oldGate = new Promise((resolve) => { releaseOld = resolve })
  let oldDisposes = 0
  let newDisposes = 0
  const oldFactory = (context) => ({
    ...providerObject({ loads: [], sessions: [], runs: [] }),
    async loadCatalog(provider) {
      oldStarted = true
      await oldGate
      return { provider, commands: [command('old')], fetchedAt: 1 }
    },
    async dispose() { oldDisposes += 1 },
    context,
  })
  const newFactory = (context) => ({
    ...providerObject({ loads: [], sessions: [], runs: [] }),
    async loadCatalog(provider) {
      return { provider, commands: [command('new')], fetchedAt: 1 }
    },
    async dispose() { newDisposes += 1 },
    context,
  })
  const bridge = createCommandBridge({
    ctx,
    confirm: async () => true,
    resolveLaunch: async ({ provider }) => {
      const launch = resolveLaunchContext({
        provider,
        platform: 'win32',
        baseEnv: {},
        account: provider === 'omp' ? ompAccount() : null,
      })
      return provider === 'omp'
        ? { resolved: bindingFor(launch), context: launch, account: ompAccount() }
        : { resolved: null, context: launch, account: null }
    },
  })
  const agent = createAgent('omp', 'dsh-retarget')
  try {
    bridge.registerProvider('omp', oldFactory)
    bridge.registerProvider('grok', newFactory)
    const first = bridge.attachAgent(agent)
    await until(() => oldStarted, 'the old catalog load to start')
    agent.setProvider('grok')
    await bridge.attachAgent(agent)
    assert(agent.definitions.has('new'), 'the new provider catalog publishes')
    assert(!agent.definitions.has('old'), 'the superseded catalog never publishes')

    releaseOld()
    await first
    await bridge.whenSettled()
    assert(!agent.definitions.has('old'), 'the late old catalog is discarded by generation')

    await bridge.dispose()
    assert(oldDisposes >= 1, 'the materialized old bridge is disposed')
    assertEqual(newDisposes, 1, 'the materialized new bridge is disposed once')
  } finally {
    await bridge.dispose()
  }
}

// 6. Disposal cancels a factory that is still resolving; nothing publishes.
{
  const { ctx } = createContext()
  let factoryStarted = false
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const bridge = createCommandBridge({
    ctx,
    confirm: async () => true,
    resolveLaunch: async ({ provider }) => ({
      resolved: null,
      context: resolveLaunchContext({
        provider,
        platform: 'win32',
        baseEnv: {},
        account: null,
      }),
    }),
  })
  const agent = createAgent('omp', 'dsh-dispose-factory')
  try {
    bridge.registerProvider('omp', async () => {
      factoryStarted = true
      await gate
      return providerObject({ loads: [], sessions: [], runs: [] })
    })
    const attached = bridge.attachAgent(agent)
    await until(() => factoryStarted, 'the factory to start')
    const disposal = bridge.dispose()
    release()
    await attached.catch(() => {})
    await disposal
    assertEqual(agent.definitions.size, 0, 'a factory resolved after disposal publishes nothing')
    assert(bridge.disposed === true, 'the bridge is disposed')
  } finally {
    release()
    await bridge.dispose()
  }
}

console.log('accounts bridge context PASS')
