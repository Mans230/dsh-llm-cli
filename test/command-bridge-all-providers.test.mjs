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
 * and through the bridge for one agent command per provider. The only child
 * processes are fake `.cmd`/shell shims in the shim-spawn section, so no real
 * CLI is launched. Disposal must remove every registration.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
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

/** A cross-platform Codex shim that answers `--version` for the fingerprint. */
function fakeCodexBin() {
  const dir = mkdtempSync(join(root, 'codex-bin-'))
  const file = join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex')
  writeFileSync(file, process.platform === 'win32'
    ? '@echo off\r\necho codex-cli 0.172.0\r\n'
    : '#!/bin/sh\necho codex-cli 0.172.0\n')
  if (process.platform !== 'win32') chmodSync(file, 0o755)
  return file
}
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

function seededSession(provider, cliSessionId, dshSessionId = AGENT.session.id) {
  return {
    dshSessionId,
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
      codex: { bin: fakeCodexBin() },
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

/**
 * A cross-platform fake CLI executable. On Windows the entry is a `.cmd` shim
 * that names `node <script>` so `resolveWindowsShim` has a real shim to follow;
 * elsewhere it is an executable shell wrapper. The route's spawn adapter must
 * be what makes either one launchable.
 */
function fakeExecutable(name, source) {
  const directory = mkdtempSync(join(tmpdir(), `dsh-${name}-`))
  const script = join(directory, `${name}.mjs`)
  writeFileSync(script, source)
  if (process.platform === 'win32') {
    const shim = join(directory, `${name}.cmd`)
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return shim
  }
  const shim = join(directory, name)
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(shim, 0o755)
  return shim
}

/** A private OpenCode server double: session creation plus a command catalog. */
async function fakeOpencodeServer() {
  const requests = []
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`)
    const reply = (payload) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(payload))
    }
    if (request.method === 'POST' && /^\/api\/session(?:\?|$)/.test(request.url ?? '')) {
      reply({ id: 'ses_factory' })
      return
    }
    if (request.method === 'GET' && /^\/api\/command(?:\?|$)/.test(request.url ?? '')) {
      reply({
        data: [
          { name: 'init', description: 'guided AGENTS.md setup' },
          { name: 'factory-only', description: 'Only the injected server knows this command' },
        ],
      })
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

function routesConfig(providers, overrides = {}) {
  const enabled = { bin: process.execPath }
  const configured = { opencode: false, grok: false, codex: false, omp: false, hermes: false }
  for (const [id, value] of Object.entries(providers)) {
    configured[id] = value === true
      ? (id === 'codex' ? { bin: fakeCodexBin() } : { ...enabled })
      : value
  }
  return {
    cwd: root,
    autoInstall: false,
    usageFile: join(root, `ledger-${Math.random().toString(16).slice(2)}.json`),
    sessionMapFile: join(root, `sessions-${Math.random().toString(16).slice(2)}.json`),
    commandBridge: true,
    providers: configured,
    ...overrides,
  }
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
    /TUI-aware PTY runner|catalog-only/i,
    'the OpenCode error names the missing command dependency',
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

// --- 1b. A generic PTY keeps all three menus; only TUI commands refuse -----
{
  const genericCalls = []
  const sessionMapFile = join(root, `sessions-generic-${Math.random().toString(16).slice(2)}.json`)
  const ctx = createContext()
  apply(ctx, routesConfig(
    { opencode: true, hermes: true, codex: true },
    {
      sessionMapFile,
      commandPty: {
        async run() {
          genericCalls.push(1)
          return { text: 'must not run', needsInput: false, status: 'completed' }
        },
      },
      commandTerminalType: 'bash',
    },
  ))
  const bridge = commandBridgeFor(ctx)
  assert(bridge !== undefined, 'the bridge installs with a generic PTY runner')

  // The regression this pins: OpenCode used to throw at construction when the
  // injected runner was not TUI-aware, so `registerSafely` dropped its menu.
  for (const id of ['opencode', 'hermes', 'codex']) {
    assert(bridge.providers[id] !== undefined, `${id} still registers with a generic PTY runner`)
    assertEqual(typeof bridge.providers[id].preflightCommand, 'function', `${id} exposes preflightCommand`)
  }

  const agents = {
    opencode: createAgent('opencode', 'agent-opencode-generic', 'dsh-opencode-generic'),
    hermes: createAgent('hermes', 'agent-hermes-generic', 'dsh-hermes-generic'),
    codex: createAgent('codex', 'agent-codex-generic', 'dsh-codex-generic'),
  }
  for (const agent of Object.values(agents)) {
    await ctx.emit('agent/created', { agent })
  }
  await bridge.whenSettled()
  for (const [id, agent] of Object.entries(agents)) {
    assert(agent.definitions.size > 0, `the ${id} menu is registered with a generic PTY runner`)
  }

  // Only the affected commands refuse, and each refusal names the missing
  // capability. `history` proves Hermes follows `driver`, not `execution`.
  const opencodeRun = await invoke(agents.opencode.definitions, 'status', agents.opencode)
  assertEqual(opencodeRun.kind, 'error', 'the OpenCode TUI command returns an error result')
  assertMatch(opencodeRun.text, /TUI-aware PTY runner/, 'OpenCode names the missing TUI runner')
  assertMatch(
    opencodeRun.text,
    /OpenCode server\/PTY not configured:/,
    'the catalog-only OpenCode wrapper keeps its actionable prefix',
  )

  const hermesRun = await invoke(agents.hermes.definitions, 'history', agents.hermes)
  assertEqual(hermesRun.kind, 'error', 'the Hermes PTY command returns an error result')
  assertMatch(hermesRun.text, /TUI-aware PTY runner/, 'Hermes names the missing TUI runner')

  const codexRun = await invoke(agents.codex.definitions, 'agents', agents.codex)
  assertEqual(codexRun.kind, 'error', 'the Codex PTY command returns an error result')
  assertMatch(codexRun.text, /TUI-aware PTY runner/, 'Codex names the missing TUI runner')

  assertEqual(genericCalls.length, 0, 'the generic runner is never called')
  assertEqual(existsSync(sessionMapFile), false, 'refusals write no session mapping')

  // An unaffected interactive command still dispatches through the same
  // provider and handler, with the same generic runner configured.
  const hermesPrompt = await invoke(agents.hermes.definitions, 'prompt', agents.hermes)
  assertEqual(hermesPrompt.kind, 'success', 'the Hermes interactive command still succeeds')
  assertMatch(hermesPrompt.text, /Open in CLI/i, 'the Hermes interactive result points at the CLI')

  const codexModel = await invoke(agents.codex.definitions, 'permissions', agents.codex)
  assertEqual(codexModel.kind, 'success', 'the Codex interactive command still succeeds')
  assertMatch(codexModel.text, /Open in CLI/i, 'the Codex interactive result points at the CLI')

  assertEqual(genericCalls.length, 0, 'interactive commands do not start the generic runner')
  assertEqual(existsSync(sessionMapFile), false, 'interactive commands write no session mapping')

  await ctx.dispose()
}

// --- 1c. Server startup failure keeps the shipped menu and other routes -----
{
  const ctx = createContext()
  let factoryOptions
  apply(ctx, routesConfig(
    { opencode: true, hermes: true, codex: true },
    {
      sessionMapFile: join(root, `sessions-server-fail-${Math.random().toString(16).slice(2)}.json`),
      opencodeServerManagerFactory(options) {
        factoryOptions = options
        return {
          async acquire() {
            throw new Error('simulated startup failure: server password server-secret-123')
          },
          async dispose() {},
        }
      },
    },
  ))
  const bridge = commandBridgeFor(ctx)
  assert(bridge !== undefined, 'the bridge installs when managed server startup fails')
  assert(factoryOptions !== undefined, 'the server manager factory seam is used')
  assertEqual(typeof factoryOptions.spawnProcess, 'function', 'the manager receives the route spawner')
  assertEqual(factoryOptions.route.bin, process.execPath, 'the manager receives the normalized route')
  assertEqual(factoryOptions.startupTimeoutMs, 8000, 'startup leaves headroom under the catalog bound')

  const agents = {
    opencode: createAgent('opencode', 'agent-opencode-server-fail', 'dsh-opencode-server-fail'),
    hermes: createAgent('hermes', 'agent-hermes-server-fail', 'dsh-hermes-server-fail'),
    codex: createAgent('codex', 'agent-codex-server-fail', 'dsh-codex-server-fail'),
  }
  for (const agent of Object.values(agents)) {
    await ctx.emit('agent/created', { agent })
  }
  await bridge.whenSettled()

  assertEqual(bridge.providers.opencode !== undefined, true, 'OpenCode remains registered')
  assert(agents.opencode.definitions.size > 0, 'the shipped OpenCode menu stays visible')
  const opencodeRun = await invoke(agents.opencode.definitions, 'review', agents.opencode)
  assertEqual(opencodeRun.kind, 'error', 'a server-dependent command is refused')
  assertMatch(opencodeRun.text, /OpenCode server unavailable; catalog-only:/, 'the refusal names the catalog-only fallback')
  assertEqual(/server-secret-123/.test(ctx.logs.join('\n')), false, 'startup logs never contain the password')

  // The failure is per provider: Hermes and Codex keep their menus and
  // interactive commands dispatch normally.
  assert(agents.hermes.definitions.size > 0, 'the Hermes menu remains registered')
  assert(agents.codex.definitions.size > 0, 'the Codex menu remains registered')
  const hermesPrompt = await invoke(agents.hermes.definitions, 'prompt', agents.hermes)
  assertEqual(hermesPrompt.kind, 'success', 'Hermes still dispatches an interactive command')
  const codexModel = await invoke(agents.codex.definitions, 'permissions', agents.codex)
  assertEqual(codexModel.kind, 'success', 'Codex still dispatches an interactive command')

  await ctx.dispose()
  assertEqual(bridge.disposed, true, 'disposal still closes the bridge')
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

// --- 4/5. Bridge-level dispatch per provider and a server factory ----------
{
  const server = await fakeOpencodeServer()
  let factoryCalls = 0
  const ctx = createContext()
  apply(ctx, routesConfig(
    { opencode: true, grok: true, codex: true, omp: true, hermes: true },
    {
      opencodeServer: () => {
        factoryCalls += 1
        return { baseUrl: server.baseUrl }
      },
    },
  ))
  const bridge = commandBridgeFor(ctx)

  // OMP and Grok would need a real RPC/ACP process for a catalog. Replace only
  // those two host instances with real factories given fake transports; the
  // bridge, handler, confirmation and lock remain the production path.
  const ompCatalog = {
    provider: 'omp',
    commands: [{ name: 'share', description: 'Share session', source: 'builtin' }],
    fetchedAt: 1,
  }
  bridge.registerProvider('omp', createOmpBridge({
    catalog: ompCatalog,
    loadCatalog: async () => ompCatalog,
    sessionMap: memorySessions(),
  }))

  const grokPtyCalls = []
  bridge.registerProvider('grok', createGrokBridge({
    catalog: { provider: 'grok', commands: [], fetchedAt: 1 },
    loadCatalog: async () => ({ provider: 'grok', commands: [], fetchedAt: 1 }),
    sessions: memorySessions([seededSession('grok', 'grok-1', 'dsh-grok')]),
    pty: {
      tui: true,
      async run() {
        grokPtyCalls.push(1)
        return { text: 'GROK BRIDGE', needsInput: false, status: 'completed' }
      },
    },
    terminalType: 'bash',
    bin: 'grok',
  }))

  const agents = {
    omp: createAgent('omp', 'agent-omp', 'dsh-omp'),
    grok: createAgent('grok', 'agent-grok', 'dsh-grok'),
    opencode: createAgent('opencode', 'agent-opencode-2', 'dsh-opencode-2'),
    hermes: createAgent('hermes', 'agent-hermes-2', 'dsh-hermes-2'),
    codex: createAgent('codex', 'agent-codex-2', 'dsh-codex-2'),
  }
  for (const agent of Object.values(agents)) {
    await ctx.emit('agent/created', { agent })
  }
  await bridge.whenSettled()

  assert(factoryCalls >= 1, 'the OpenCode server factory is called for the menu load')
  assert(
    server.requests.some((entry) => entry.startsWith('GET /api/command')),
    'the OpenCode menu came from the injected server',
  )
  assert(
    agents.opencode.definitions.has('factory-only'),
    'a server-only command is registered, not the static fallback',
  )

  const ompShare = await invoke(agents.omp.definitions, 'share', agents.omp)
  assertEqual(ompShare.kind, 'success', 'the OMP bridge-level command succeeds')
  assertMatch(ompShare.text, /interactive UI/i, 'the OMP bridge-level result is returned')

  const grokFork = await invoke(agents.grok.definitions, 'fork', agents.grok)
  assertEqual(grokFork.kind, 'success', 'the Grok bridge-level command succeeds')
  assertMatch(grokFork.text, /GROK BRIDGE/, 'the Grok TUI runner result reaches the conversation')
  assertEqual(grokPtyCalls.length, 1, 'the Grok runner ran once')

  const opencodeEditor = await invoke(agents.opencode.definitions, 'editor', agents.opencode)
  assertEqual(opencodeEditor.kind, 'success', 'the OpenCode bridge-level command succeeds')
  assertMatch(opencodeEditor.text, /Open in CLI/i, 'the OpenCode interactive result is returned')

  const hermesPrompt = await invoke(agents.hermes.definitions, 'prompt', agents.hermes)
  assertEqual(hermesPrompt.kind, 'success', 'the Hermes bridge-level command succeeds')
  assertMatch(hermesPrompt.text, /Open in CLI/i, 'the Hermes interactive result is returned')

  const codexPermissions = await invoke(agents.codex.definitions, 'permissions', agents.codex)
  assertEqual(codexPermissions.kind, 'success', 'the Codex bridge-level command succeeds')
  assertMatch(codexPermissions.text, /Open in CLI/i, 'the Codex interactive result is returned')

  await ctx.dispose()
  await server.close()
}

// --- 6. Shim spawn: Codex default thread creator and Hermes profile --------
{
  // Codex: a TUI runner is configured and no thread is mapped. The host's
  // default app-server creator must open one instead of failing.
  const codexBin = fakeExecutable('fake-codex', `
if (process.argv.includes('--version')) {
  process.stdout.write('codex-cli 0.172.0\\n')
  process.exit(0)
}
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (line.trim() === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.id === 1) {
      process.stdout.write(JSON.stringify({ id: 1, result: { userAgent: 'fake-codex' } }) + '\\n')
    } else if (message.id === 2) {
      process.stdout.write(JSON.stringify({ id: 2, result: { thread: { id: 'thread-default' } } }) + '\\n')
    }
  }
})
`)
  const codexPtyCalls = []
  const codexCtx = createContext()
  apply(codexCtx, routesConfig(
    { codex: { bin: codexBin } },
    {
      commandPty: {
        tui: true,
        async run() {
          codexPtyCalls.push(1)
          return { text: 'CODEX PTY THREAD', needsInput: false, status: 'completed' }
        },
      },
      commandTerminalType: 'xterm-256color',
    },
  ))
  const codexBridge = commandBridgeFor(codexCtx)
  const codexAgent = createAgent('codex', 'agent-codex-thread', 'dsh-codex-thread')
  await codexCtx.emit('agent/created', { agent: codexAgent })
  await codexBridge.whenSettled()

  const codexResult = await invoke(codexAgent.definitions, 'agents', codexAgent)
  assertEqual(
    codexResult.kind,
    'success',
    `the Codex PTY command succeeds with no mapped thread: ${codexResult.text}`,
  )
  assertMatch(codexResult.text, /CODEX PTY THREAD/, 'the Codex TUI runner result is returned')
  assertEqual(codexPtyCalls.length, 1, 'the Codex TUI runner ran once after thread creation')
  await codexCtx.dispose()

  // Hermes: the `.cmd` shim is launchable through the route spawn adapter, and
  // the profile flag is added exactly once by the provider.
  const argsFile = join(root, 'hermes-args.json')
  const hermesBin = fakeExecutable('fake-hermes', `
import { writeFileSync } from 'node:fs'
writeFileSync(process.env.DSH_FAKE_HERMES_ARGS, JSON.stringify(process.argv.slice(2)))
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', model: '', session_id: '' }) + '\\n')
process.stdout.write(JSON.stringify({
  type: 'result',
  session_id: 'local-shim',
  exit_code: 0,
  text: 'HERMES SHIM',
  tokens: { input: 1, output: 1, total: 2 },
}) + '\\n')
`)
  process.env.DSH_FAKE_HERMES_ARGS = argsFile
  try {
    const hermesCtx = createContext()
    apply(hermesCtx, routesConfig({ hermes: { bin: hermesBin, profile: 'work' } }))
    const hermesBridge = commandBridgeFor(hermesCtx)
    const hermesAgent = createAgent('hermes', 'agent-hermes-shim', 'dsh-hermes-shim')
    await hermesCtx.emit('agent/created', { agent: hermesAgent })
    await hermesBridge.whenSettled()

    const hermesResult = await invoke(hermesAgent.definitions, 'status', hermesAgent)
    assertEqual(hermesResult.kind, 'success', 'the Hermes headless command crossed the shim')
    assertMatch(hermesResult.text, /HERMES SHIM/, 'the fake Hermes output is returned')
    assertEqual(
      JSON.parse(readFileSync(argsFile, 'utf8')),
      ['-p', 'work', 'chat', '-q', '/status', '--oneshot', '--format', 'stream-json'],
      'the profile flag is passed exactly once after the shim prefix',
    )
    await hermesCtx.dispose()
  } finally {
    delete process.env.DSH_FAKE_HERMES_ARGS
  }
}

console.log('command-bridge all-providers PASS')
