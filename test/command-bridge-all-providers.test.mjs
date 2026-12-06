/**
 * Integration: every CLI route has a command bridge.
 *
 * The host registry must contain one provider bridge per enabled route
 * (`opencode`, `grok`, `codex`, `omp`, `hermes`). A provider whose optional
 * server or TUI runner is absent still registers a catalog-only bridge: the
 * menu loads, and a command that needs the missing dependency returns a clear
 * error instead of disabling the whole bridge.
 *
 * Dispatch is exercised through each factory with fake catalogs and transports,
 * so no CLI process is ever spawned. Disposal must remove every registration.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { commandBridgeFor } from '../src/command-bridge/bridge.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { createOmpBridge } from '../src/command-bridge/providers/omp.js'
import { createGrokBridge } from '../src/command-bridge/providers/grok.js'
import {
  OPENCODE_PROVIDER,
  createCatalogState as createOpencodeCatalogState,
  createOpencodeBridge,
} from '../src/command-bridge/providers/opencode.js'
import {
  HERMES_PROVIDER,
  createHermesBridge,
} from '../src/command-bridge/providers/hermes.js'
import {
  CODEX_PROVIDER,
  createCodexBridge,
  createCodexCatalogState,
} from '../src/command-bridge/providers/codex.js'

const root = mkdtempSync(join(tmpdir(), 'dsh-all-providers-'))
const AGENT = {
  session: {
    id: 'dsh-session-1',
    header: { cwd: 'C:\\work\\project' },
  },
}

async function rejects(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('assertion failed: expected the promise to reject')
}

function keyOf(dshSessionId, provider) {
  return JSON.stringify([dshSessionId, provider])
}

/** A C3-shaped session map with no file I/O. */
function memorySessions(seed = []) {
  const entries = new Map()
  for (const ref of seed) entries.set(keyOf(ref.dshSessionId, ref.provider), { ...ref })
  return {
    get(dshSessionId, provider) {
      const ref = entries.get(keyOf(dshSessionId, provider))
      return ref ? { ...ref } : undefined
    },
    set(ref) {
      entries.set(keyOf(ref.dshSessionId, ref.provider), { ...ref, updatedAt: ref.updatedAt ?? 1 })
    },
    remove(dshSessionId, provider) {
      entries.delete(keyOf(dshSessionId, provider))
    },
  }
}

function seededSession(provider, cliSessionId) {
  return {
    dshSessionId: AGENT.session.id,
    provider,
    cliSessionId,
    cwd: AGENT.session.header.cwd,
    replayThroughSeq: -1,
    updatedAt: 1,
  }
}

/** One fake Harness context with the services the plugin resolves. */
function createContext() {
  const listeners = new Map()
  const effects = []
  const childEffects = []
  const logs = []
  const routes = []
  const services = {
    agents: { list() { return [] }, get() { return undefined } },
    terminals: {
      kills: [],
      async kill(agent, id, reason) {
        this.kills.push({ agent, id, reason })
        return true
      },
    },
    userQuestions: {
      async ask(request) {
        return { answers: [{ id: request.questions[0].id, selected: ['Run'] }] }
      },
    },
  }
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
        tools: { register() {} },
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

function allRoutesConfig() {
  const enabled = { bin: process.execPath }
  return {
    cwd: root,
    autoInstall: false,
    usageFile: join(root, 'ledger.json'),
    sessionMapFile: join(root, 'sessions.json'),
    commandBridge: true,
    providers: {
      opencode: { ...enabled },
      grok: { ...enabled },
      codex: { ...enabled },
      omp: { ...enabled },
      hermes: { ...enabled },
    },
  }
}

/** A minimal fake agent with its own command registry and event bus. */
function createAgent(provider, id, sessionId = id) {
  const definitions = new Map()
  const listeners = new Map()
  let selection = { provider, model: 'model-1' }
  const ctx = {
    commands: {
      register(definition) {
        if (definitions.has(definition.name)) {
          throw new Error(`command "${definition.name}" is already registered`)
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
      return () => { if (typeof disposer === 'function') return disposer() }
    },
  }
  return {
    id,
    session: { id: sessionId, header: { cwd: 'C:\\work\\project' } },
    options: { provider },
    model: { current() { return { ...selection } } },
    ctx,
    definitions,
    select(nextProvider) { selection = { provider: nextProvider, model: 'model-1' } },
  }
}

async function invoke(definitions, name, agent) {
  const definition = definitions.get(name)
  assert(definition !== undefined, `/${name} is registered on the agent`)
  return definition.handler({
    agent,
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  })
}

// --- 1. Every enabled route is registered, and disposal removes them --------
{
  const ctx = createContext()
  apply(ctx, allRoutesConfig())
  const bridge = commandBridgeFor(ctx)
  assert(bridge !== undefined, 'the command bridge is installed')

  const ids = Object.keys(bridge.providers).sort()
  assertEqual(
    ids,
    ['codex', 'grok', 'hermes', 'omp', 'opencode'],
    'all five CLI route ids are registered',
  )
  for (const id of ids) {
    const provider = bridge.providers[id]
    assertEqual(typeof provider.loadCatalog, 'function', `${id} loads a catalog`)
    assertEqual(typeof provider.ensureSession, 'function', `${id} resolves a session`)
    assertEqual(typeof provider.runCommand, 'function', `${id} runs a command`)
  }

  // A missing optional server/runner is a per-command error, never a
  // bridge-wide disable: all five remain registered.
  assertEqual(bridge.disposed, false, 'the bridge stays live with catalog-only providers')

  // The catalog-only providers register their real menus on an agent, and a
  // command that needs the absent dependency becomes a clear error result.
  const opencodeAgent = createAgent('opencode', 'agent-opencode', 'dsh-opencode')
  await ctx.emit('agent/created', { agent: opencodeAgent })
  await bridge.whenSettled()
  assert(opencodeAgent.definitions.size > 0, 'the OpenCode catalog-only menu is registered')
  const opencodeRun = await invoke(opencodeAgent.definitions, 'status', opencodeAgent)
  assertEqual(opencodeRun.kind, 'error', 'the OpenCode command returns an error result')
  assertMatch(
    opencodeRun.text,
    /OpenCode server\/PTY not configured/i,
    'the OpenCode error names the missing server/PTY',
  )

  const hermesAgent = createAgent('hermes', 'agent-hermes', 'dsh-hermes')
  await ctx.emit('agent/created', { agent: hermesAgent })
  await bridge.whenSettled()
  assert(hermesAgent.definitions.size > 0, 'the Hermes catalog-only menu is registered')
  const hermesRun = await invoke(hermesAgent.definitions, 'history', hermesAgent)
  assertEqual(hermesRun.kind, 'error', 'the Hermes PTY command returns an error result')
  assertMatch(hermesRun.text, /TUI-aware PTY runner/, 'the Hermes error names the missing PTY runner')

  const codexAgent = createAgent('codex', 'agent-codex', 'dsh-codex')
  await ctx.emit('agent/created', { agent: codexAgent })
  await bridge.whenSettled()
  assert(codexAgent.definitions.size > 0, 'the Codex catalog-only menu is registered')
  const codexRun = await invoke(codexAgent.definitions, 'agents', codexAgent)
  assertEqual(codexRun.kind, 'error', 'the Codex PTY command returns an error result')
  assertMatch(codexRun.text, /TUI-aware PTY runner/, 'the Codex error names the missing PTY runner')

  await ctx.dispose()
  assertEqual(bridge.disposed, true, 'disposal disposes the bridge')
  assertEqual(Object.keys(bridge.providers).length, 0, 'disposal removes every registration')
  assertEqual(commandBridgeFor(ctx), undefined, 'disposal clears the context map entry')
}

// --- 2. A fake catalog/command dispatches through each provider -------------
{
  // OMP: `/help` is host-rendered from the loaded catalog; no RPC process.
  const ompCatalog = {
    provider: 'omp',
    commands: [{ name: 'session', description: 'Session details', source: 'builtin', execution: 'protocol' }],
    fetchedAt: 1,
  }
  const omp = createOmpBridge({
    catalog: ompCatalog,
    loadCatalog: async () => ompCatalog,
    sessionMap: memorySessions(),
  })
  const ompHelp = await omp.runCommand({ command: { name: 'help' }, agent: AGENT })
  assertMatch(ompHelp.text, /\/session/, 'the OMP fake catalog reaches the command menu')

  // Grok: a docs-only PTY command runs on the injected TUI runner.
  const grokCatalog = {
    provider: 'grok',
    commands: [{ name: 'status', description: 'Session status', source: 'builtin', execution: 'protocol' }],
    fetchedAt: 1,
  }
  const grokPtyCalls = []
  const grokPty = {
    tui: true,
    async run(agent, spec) {
      grokPtyCalls.push({ agent, spec })
      return { text: 'GROK FORKED', needsInput: false, status: 'completed' }
    },
  }
  const grok = createGrokBridge({
    catalog: grokCatalog,
    loadCatalog: async () => grokCatalog,
    sessions: memorySessions([seededSession('grok', 'grok-1')]),
    pty: grokPty,
    terminalType: 'bash',
    bin: 'grok',
  })
  const grokLoaded = await grok.loadCatalog('grok')
  assertEqual(grokLoaded.commands[0].name, 'status', 'the Grok fake catalog is served')
  const grokResult = await grok.runCommand({ command: { name: 'fork' }, agent: AGENT })
  assertEqual(grokResult.text, 'GROK FORKED', 'the Grok PTY dispatch returned the runner text')
  assertEqual(grokPtyCalls.length, 1, 'the Grok TUI runner ran once')

  // OpenCode: an interactive command returns "Open in CLI" from the catalog.
  const opencodeState = createOpencodeCatalogState({
    advertised: [{ name: 'status', description: 'View status' }],
  })
  const opencode = createOpencodeBridge({
    sessions: memorySessions(),
    catalog: opencodeState,
    loadCatalog: async () => opencodeState.catalog,
  })
  const opencodeLoaded = await opencode.loadCatalog(OPENCODE_PROVIDER)
  assertEqual(opencodeLoaded.provider, OPENCODE_PROVIDER, 'the OpenCode menu loads')
  const editor = await opencode.runCommand({ command: { name: 'editor' }, agent: AGENT })
  assertMatch(editor.text, /Open in CLI/, 'the OpenCode interactive dispatch reaches the catalog')

  // Hermes: a headless command runs on the injected transport.
  const hermesHeadlessCalls = []
  const hermes = createHermesBridge({
    sessions: memorySessions([seededSession(HERMES_PROVIDER, 'hermes-1')]),
    headless: async (spec) => {
      hermesHeadlessCalls.push(spec)
      return {
        code: 0,
        stdout: `${JSON.stringify({
          type: 'result',
          session_id: 'hermes-1',
          exit_code: 0,
          text: 'HERMES STATUS',
          tokens: { input: 1, output: 1, total: 2 },
        })}\n`,
        stderr: '',
      }
    },
  })
  const hermesResult = await hermes.runCommand({ command: { name: 'status' }, agent: AGENT })
  assertEqual(hermesResult.text, 'HERMES STATUS', 'the Hermes headless dispatch returned output')
  assertEqual(hermesHeadlessCalls.length, 1, 'the Hermes transport ran once')

  // Codex: an interactive command returns "Open in CLI" from a fake catalog.
  const codexState = createCodexCatalogState({
    commands: [{
      name: 'model',
      description: 'Choose a model',
      source: 'builtin',
      execution: 'interactive',
    }],
  })
  const codex = createCodexBridge({
    sessions: memorySessions(),
    catalog: codexState,
    loadCatalog: async () => codexState.catalog,
    bin: 'codex',
  })
  const codexLoaded = await codex.loadCatalog(CODEX_PROVIDER)
  assertEqual(codexLoaded.provider, CODEX_PROVIDER, 'the Codex menu loads')
  const model = await codex.runCommand({ command: { name: 'model' }, agent: AGENT })
  assertMatch(model.text, /Open in CLI/, 'the Codex interactive dispatch reaches the catalog')
}

// --- 3. A missing optional dependency is a clear command error --------------
{
  // OpenCode without a server: a protocol command explains what is missing.
  const opencodeState = createOpencodeCatalogState({
    advertised: [{ name: 'status', description: 'View status' }],
  })
  const opencode = createOpencodeBridge({
    sessions: memorySessions(),
    catalog: opencodeState,
    loadCatalog: async () => opencodeState.catalog,
  })
  const opencodeError = await rejects(
    opencode.runCommand({ command: { name: 'status' }, agent: AGENT }),
  )
  assertMatch(
    opencodeError.message,
    /server handle|ACP connection|ACP session|server session route|unmanaged server|PTY runner|server\/PTY/i,
    'OpenCode names the missing server/PTY dependency',
  )

  // Hermes without a TUI runner: a PTY command explains what is missing.
  const hermes = createHermesBridge({
    sessions: memorySessions([seededSession(HERMES_PROVIDER, 'hermes-1')]),
    headless: async () => {
      throw new Error('headless must not run for a PTY command')
    },
  })
  const hermesError = await rejects(
    hermes.runCommand({ command: { name: 'history' }, agent: AGENT }),
  )
  assertMatch(hermesError.message, /TUI-aware PTY runner/, 'Hermes names the missing PTY runner')

  // Codex without a TUI runner: a PTY command explains what is missing.
  const codexState = createCodexCatalogState({
    commands: [{
      name: 'agents',
      description: 'Switch agent',
      source: 'builtin',
      execution: 'pty',
    }],
  })
  const codex = createCodexBridge({
    sessions: memorySessions(),
    catalog: codexState,
    loadCatalog: async () => codexState.catalog,
    bin: 'codex',
  })
  const codexError = await rejects(
    codex.runCommand({ command: { name: 'agents' }, agent: AGENT }),
  )
  assertMatch(codexError.message, /TUI-aware PTY runner/, 'Codex names the missing PTY runner')

  // Grok without a PTY runner: a docs-only command explains what is missing.
  const grok = createGrokBridge({
    catalog: { provider: 'grok', commands: [], fetchedAt: 1 },
    loadCatalog: async () => ({ provider: 'grok', commands: [], fetchedAt: 1 }),
    sessions: memorySessions([seededSession('grok', 'grok-1')]),
    bin: 'grok',
  })
  const grokError = await rejects(
    grok.runCommand({ command: { name: 'fork' }, agent: AGENT }),
  )
  assertMatch(grokError.message, /PTY runner.*not configured/, 'Grok names the missing PTY runner')

  // The OMP bridge still dispatches: one absent optional dependency never
  // disables the rest of the bridge.
  const ompCatalog = {
    provider: 'omp',
    commands: [{ name: 'share', description: 'Share session', source: 'builtin' }],
    fetchedAt: 1,
  }
  const omp = createOmpBridge({
    catalog: ompCatalog,
    loadCatalog: async () => ompCatalog,
    sessionMap: memorySessions(),
  })
  const share = await omp.runCommand({ command: { name: 'share' }, agent: AGENT })
  assertMatch(share.text, /interactive UI|Open OMP/i, 'the OMP bridge still answers after other providers fail closed')
}

console.log('command-bridge all-providers PASS')
