/**
 * WP35 follow-up: store-use leases and provider factory lifetime.
 *
 * The command bridge owns one lease per catalog/session/command dispatch and
 * releases it on success, provider failure, conflict and dispose. A
 * factory-backed provider is materialized once per provider generation and
 * reused, so provider state survives across operations and the instance is
 * disposed exactly once.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCommandBridge } from '../src/command-bridge/bridge.js'

const PROVIDER = 'omp'
const CWD = 'C:\\work\\project'

function createContext() {
  const listeners = new Map()
  const services = {
    agents: { list: () => [] },
    terminals: {
      async spawn() { return { sessionId: 'pty', motd: '' } },
      async kill() { return true },
      startSend() {
        return {
          done: Promise.resolve({ viewport: '', waitReason: 'session_exit' }),
          cancel: () => true,
        }
      },
    },
    userQuestions: { async ask() { return { answers: [] } } },
  }
  return {
    logger: { info() {}, warn() {} },
    get(name) { return services[name] },
    on(name, callback) {
      const set = listeners.get(name) ?? new Set()
      set.add(callback)
      listeners.set(name, set)
      return () => set.delete(callback)
    },
  }
}

function createAgent(provider = PROVIDER, id = 'dsh-lease') {
  const definitions = new Map()
  return {
    id,
    session: { id, header: { cwd: CWD } },
    options: { provider },
    model: { current: () => ({ provider, model: 'model-1' }) },
    ctx: {
      commands: {
        register(definition) {
          definitions.set(definition.name, definition)
          return () => definitions.delete(definition.name)
        },
        find: (name) => definitions.get(name),
        list: () => [...definitions.values()],
      },
      effect(execute) {
        const dispose = execute()
        return () => { if (typeof dispose === 'function') dispose() }
      },
      on() { return () => {} },
    },
    definitions,
  }
}

function providerObject(behaviour = {}) {
  return {
    async loadCatalog(provider) {
      return {
        provider,
        commands: [{ name: 'status', description: 'status', source: 'builtin', execution: 'protocol' }],
        fetchedAt: 1,
      }
    },
    async ensureSession(input) {
      if (behaviour.ensureThrows) throw new Error('session failure')
      return {
        dshSessionId: input.agent?.session?.id ?? '',
        provider: PROVIDER,
        cliSessionId: 'cli-1',
        replayThroughSeq: -1,
        updatedAt: 0,
      }
    },
    async runCommand() {
      if (behaviour.runThrows) throw new Error('command failure')
      return { text: 'ok', status: 'completed' }
    },
  }
}

/** A resolver/lease pair whose release count is observable. */
function leaseResolver({ conflict = false } = {}) {
  const calls = { resolve: 0, release: 0 }
  async function resolveLaunch() {
    calls.resolve += 1
    const release = async () => { calls.release += 1 }
    if (conflict) {
      return {
        resolved: {
          kind: 'conflict',
          source: 'session',
          accountId: 'omp:work',
          bindingKey: 'binding-work',
          scopeKey: '',
          generation: 0,
          proof: 'legacy',
          error: { code: 'CONFLICT', message: 'the bound account identity changed' },
        },
        release,
      }
    }
    return {
      resolved: {
        kind: 'legacy',
        source: 'legacy',
        accountId: null,
        bindingKey: `legacy:${PROVIDER}`,
        scopeKey: 'scope',
        generation: 0,
        proof: 'legacy',
      },
      context: {
        mode: 'legacy',
        provider: PROVIDER,
        accountId: null,
        bindingKey: `legacy:${PROVIDER}`,
        scopeKey: 'scope',
        proof: 'legacy',
      },
      release,
    }
  }
  return { resolveLaunch, calls }
}

test('one lease is acquired and released per catalog/session/command dispatch', async () => {
  const ctx = createContext()
  const { resolveLaunch, calls } = leaseResolver()
  let factoryCalls = 0
  let disposes = 0
  const bridge = createCommandBridge({ ctx, confirm: async () => true, resolveLaunch })
  const agent = createAgent()
  try {
    bridge.registerProvider(PROVIDER, () => {
      factoryCalls += 1
      const provider = providerObject()
      provider.dispose = async () => { disposes += 1 }
      return provider
    })
    await bridge.attachAgent(agent)
    await bridge.whenSettled()
    assert.equal(calls.resolve, 1, 'the catalog dispatch resolved one launch')
    assert.equal(calls.release, 1, 'the catalog dispatch released its lease')

    await bridge.providers[PROVIDER].ensureSession({ agent })
    assert.equal(calls.release, calls.resolve, 'the session dispatch released its lease')

    const definition = agent.definitions.get('status')
    const result = await definition.handler({
      agent,
      command: { name: 'status' },
      rawInput: '',
      attachments: [],
      signal: new AbortController().signal,
    })
    assert.equal(result.kind, 'success', 'the command succeeds')
    assert.equal(calls.release, calls.resolve, 'the command dispatch and preflight released every lease')
    assert.equal(factoryCalls, 1, 'the provider factory is not re-invoked per operation')

    await bridge.dispose()
    assert.equal(disposes, 1, 'the materialized provider is disposed exactly once')
    assert.equal(calls.release, calls.resolve, 'no lease is left after dispose')
  } finally {
    await bridge.dispose()
  }
})

test('a conflict releases the lease and never materializes the factory', async () => {
  const ctx = createContext()
  const { resolveLaunch, calls } = leaseResolver({ conflict: true })
  let factoryCalls = 0
  const bridge = createCommandBridge({ ctx, confirm: async () => true, resolveLaunch })
  const agent = createAgent()
  try {
    bridge.registerProvider(PROVIDER, () => {
      factoryCalls += 1
      return providerObject()
    })
    await bridge.attachAgent(agent)
    await bridge.whenSettled()
    assert.equal(factoryCalls, 0, 'a conflict never materializes the provider')
    assert.equal(calls.release, calls.resolve, 'the failed dispatch released its lease')
    assert.equal(agent.definitions.size, 0, 'a conflict registers no commands')
  } finally {
    await bridge.dispose()
  }
})

test('a provider throw releases the lease and a later operation may retry', async () => {
  const ctx = createContext()
  const { resolveLaunch, calls } = leaseResolver()
  let factoryCalls = 0
  const bridge = createCommandBridge({ ctx, confirm: async () => true, resolveLaunch })
  const agent = createAgent()
  try {
    bridge.registerProvider(PROVIDER, () => {
      factoryCalls += 1
      return providerObject({ runThrows: true })
    })
    await bridge.attachAgent(agent)
    await bridge.whenSettled()
    const definition = agent.definitions.get('status')
    const result = await definition.handler({
      agent,
      command: { name: 'status' },
      rawInput: '',
      attachments: [],
      signal: new AbortController().signal,
    })
    assert.equal(result.kind, 'error', 'the provider failure is reported, not thrown')
    assert.equal(calls.release, calls.resolve, 'the failed command released its lease')
    assert.equal(factoryCalls, 1, 'the materialized bridge is reused after a command failure')
  } finally {
    await bridge.dispose()
  }
  assert.equal(calls.release, calls.resolve, 'dispose leaves no active lease')
})

test('dispose during an in-flight command still releases the lease exactly once', async () => {
  const ctx = createContext()
  const { resolveLaunch, calls } = leaseResolver()
  let openGate
  const gate = new Promise((resolve) => { openGate = resolve })
  const bridge = createCommandBridge({ ctx, confirm: async () => true, resolveLaunch })
  const agent = createAgent()
  const provider = providerObject()
  provider.runCommand = async () => {
    await gate
    return { text: 'late', status: 'completed' }
  }
  try {
    bridge.registerProvider(PROVIDER, () => provider)
    await bridge.attachAgent(agent)
    await bridge.whenSettled()
    const definition = agent.definitions.get('status')
    const running = definition.handler({
      agent,
      command: { name: 'status' },
      rawInput: '',
      attachments: [],
      signal: new AbortController().signal,
    })
    // Let the command reach the provider, then tear the bridge down while it
    // is still in flight; the provider's finally must release the lease.
    await new Promise((resolve) => setTimeout(resolve, 10))
    const disposal = bridge.dispose()
    openGate()
    await running
    await disposal
    assert.equal(calls.release, calls.resolve, 'dispose releases the in-flight command lease')
  } finally {
    openGate()
    await bridge.dispose()
  }
})

test('a factory that rejects is not cached and is retried later', async () => {
  const ctx = createContext()
  const { resolveLaunch } = leaseResolver()
  let factoryCalls = 0
  const bridge = createCommandBridge({ ctx, confirm: async () => true, resolveLaunch })
  const agent = createAgent()
  try {
    bridge.registerProvider(PROVIDER, () => {
      factoryCalls += 1
      if (factoryCalls === 1) throw new Error('construct failed')
      return providerObject()
    })
    await bridge.attachAgent(agent)
    await bridge.whenSettled()
    assert.equal(agent.definitions.size, 0, 'the failed factory publishes nothing')
    // A later retarget (selection change back) makes a fresh attempt succeed.
    await bridge.attachAgent(agent)
    await bridge.whenSettled()
    assert.equal(factoryCalls, 2, 'the rejected instance was not retained as a cache entry')
    assert(agent.definitions.has('status'), 'the retry materializes and registers the provider')
  } finally {
    await bridge.dispose()
  }
})
