/**
 * Host lifecycle for the per-CLI slash-command bridge.
 *
 * The provider registry starts empty: CLI workstreams insert a provider bridge
 * (`loadCatalog`, `ensureSession`, `runCommand`) either through
 * `registerProvider()` or by assigning to `bridge.providers`. The host then:
 *
 * - listens for `agent/created` and registers the agent's current provider's
 *   catalog on that exact agent (C6), through the C7 handler and C5 safety gate;
 * - watches the agent's own `session/event` feed for `model/selection` and
 *   swaps the catalog when the route changes (dropping commands for a non-CLI
 *   model);
 * - owns the catalog cache (C2 keys support provider- and session-scoped
 *   catalogs, C13), the PTY runner (C4), and the user-question approval seam;
 * - unregisters commands, removes listeners, and closes bridge-owned terminal
 *   sessions when the agent or the plugin is disposed.
 *
 * No PTY is spawned here, and no catalog is loaded until an agent exists.
 */
import { createCatalogCache } from './catalog-cache.js'
import { catalogCacheKey } from './catalog-key.js'
import { createCommandHandler } from './handler.js'
import { createPtyRunner } from './pty-runner.js'
import { registerForAgent } from './register.js'

/** Provider catalogs are cached for the same five minutes as the model list. */
const CATALOG_TTL_MS = 5 * 60 * 1000
const DEFAULT_PTY_TIMEOUT_MS = 120 * 1000
/**
 * A catalog load must never hold up agent creation indefinitely. The load is
 * fire-and-forget from `agent/created`, and this bounds how long it may linger
 * before the attempt is abandoned and reported.
 */
const DEFAULT_CATALOG_TIMEOUT_MS = 10 * 1000
const CONFIRM_APPROVE = 'Run'
const CONFIRM_REJECT = 'Cancel'
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g

/**
 * Applied bridges, keyed by the plugin context that owns them. A Cordis plugin
 * callback must return only an effect shape (a disposer, iterable, or nothing),
 * so the bridge is exposed through this side table instead of the return value.
 */
const commandBridges = new WeakMap()

/** Associate (or, with `undefined`, disassociate) a bridge with its plugin context. */
export function setCommandBridge(ctx, bridge) {
  if (bridge === undefined) commandBridges.delete(ctx)
  else commandBridges.set(ctx, bridge)
}

/** Read the bridge applied on one plugin context, for tests and host adapters. */
export function commandBridgeFor(ctx) {
  return commandBridges.get(ctx)
}

/** One bounded, control-free line for logs. */
function describeError(cause) {
  const raw = cause instanceof Error ? cause.message : String(cause ?? '')
  const clean = raw.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, 500)
  return clean === '' ? 'unknown error' : clean
}

function providerLabel(provider) {
  return String(provider ?? '').replace(CONTROL, ' ').trim().slice(0, 200)
}

/** Resolve one required Harness service with an actionable failure message. */
function requireService(ctx, name) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') {
    throw new Error(`command bridge: the "${name}" service is unavailable (ctx.get() is missing)`)
  }
  const service = ctx.get(name)
  if (service === undefined || service === null) {
    throw new Error(`command bridge: the "${name}" service is unavailable`)
  }
  return service
}

/** The agent's current route, preferring its durable model selection. */
function providerOf(agent) {
  let selection
  try {
    selection = agent?.model?.current?.()
  } catch {
    selection = undefined
  }
  if (selection !== null && typeof selection === 'object') {
    if (typeof selection.provider === 'string' && selection.provider.trim() !== '') {
      return selection.provider
    }
  }
  if (typeof agent?.options?.provider === 'string' && agent.options.provider.trim() !== '') {
    return agent.options.provider
  }
  return undefined
}

/** The cwd a provider may build a session-scoped catalog from. */
function cwdOf(agent) {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}

/**
 * Build the confirmation seam over the standalone user-question service.
 * Slash commands run outside turns, so this deliberately does not use the
 * turn-enclosed approval service. Any failure or non-answer fails closed.
 */
function createUserQuestionConfirm(userQuestions) {
  if (typeof userQuestions?.ask !== 'function') {
    throw new Error('command bridge: the "userQuestions" service does not expose ask()')
  }
  return async (agent, message, signal) => {
    if (agent === null || typeof agent !== 'object') return false
    if (agent.session?.header?.origin === 'subagent') return false
    const id = 'command-bridge-confirmation'
    try {
      const answer = await userQuestions.ask({
        agent,
        ...signal === undefined ? {} : { signal },
        questions: [{
          id,
          question: message,
          detail: 'This CLI command can change or delete data in the workspace or the CLI account.',
          header: 'Command approval',
          options: [{ label: CONFIRM_APPROVE }, { label: CONFIRM_REJECT }],
          intent: { kind: 'approval', approve: CONFIRM_APPROVE, reject: CONFIRM_REJECT },
        }],
      })
      const item = Array.isArray(answer?.answers)
        ? answer.answers.find((entry) => entry?.id === id)
        : undefined
      return Array.isArray(item?.selected) && item.selected.includes(CONFIRM_APPROVE)
    } catch {
      return false
    }
  }
}

/**
 * Create the host-owned command bridge.
 *
 * @param {object} options
 * @param {object} options.ctx plugin context; it must resolve `agents` and
 *   `terminals`, plus `userQuestions` unless `confirm` is supplied.
 * @param {object} [options.logger] defaults to `ctx.logger`.
 * @param {object} [options.providers] initial registry; defaults to a fresh
 *   empty object. The object is exposed as `bridge.providers`.
 * @param {(agent: object, message: string, signal?: AbortSignal) => Promise<boolean>} [options.confirm]
 *   explicit confirmation seam, used instead of `userQuestions`.
 * @param {object} [options.catalogCache] injectable C2 cache.
 * @param {number} [options.catalogTimeoutMs] bound on one catalog load; a load
 *   that takes longer is aborted and logged. `0` disables the bound.
 * @param {number} [options.ptyTimeoutMs] default timeout for `bridge.pty`.
 * @returns {object} the bridge lifecycle handle.
 */
export function createCommandBridge({
  ctx,
  logger,
  providers = {},
  confirm,
  catalogCache,
  catalogTimeoutMs = DEFAULT_CATALOG_TIMEOUT_MS,
  ptyTimeoutMs = DEFAULT_PTY_TIMEOUT_MS,
} = {}) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new TypeError('command bridge: a plugin context is required')
  }
  if (providers === null || typeof providers !== 'object') {
    throw new TypeError('command bridge: providers must be an object')
  }
  if (typeof ctx.on !== 'function') {
    throw new Error('command bridge: the plugin context does not expose on()')
  }

  const agents = requireService(ctx, 'agents')
  const terminals = requireService(ctx, 'terminals')
  const userQuestions = typeof confirm === 'function' ? undefined : requireService(ctx, 'userQuestions')
  const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
  const log = logger ?? ctx.logger

  const warn = (message) => log?.warn?.(message)
  const cache = catalogCache ?? createCatalogCache({ ttlMs: CATALOG_TTL_MS })
  const pty = createPtyRunner({ terminals, timeoutMs: ptyTimeoutMs })
  const confirmCommand = typeof confirm === 'function'
    ? (agent, message, signal) => confirm(agent, message, signal)
    : createUserQuestionConfirm(userQuestions)

  /** agent -> lifecycle state. */
  const states = new Map()
  /** In-flight registrations, so tests (and disposal) can await them. */
  const pending = new Set()
  let disposed = false

  function track(promise) {
    pending.add(promise)
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    )
    return promise
  }

  /**
   * Race one catalog read against the dispatch bound. The controller is
   * aborted on timeout so the provider stops spawning or reading; the caller's
   * generation check still decides whether the failure is reported.
   */
  function boundedCatalogLoad(load, controller, provider) {
    const limit = catalogTimeoutMs
    if (!Number.isFinite(limit) || limit <= 0) return load
    return new Promise((resolve, reject) => {
      let timer
      const fail = (error) => {
        if (timer !== undefined) clearTimeout(timer)
        reject(error)
      }
      timer = setTimeout(() => {
        const error = new Error(
          `loading the ${providerLabel(provider)} catalog exceeded ${limit}ms`,
        )
        error.name = 'TimeoutError'
        controller.abort(error)
        fail(error)
      }, limit)
      // Deliberately ref'd: the bound is what settles a load that would
      // otherwise leave the caller waiting forever.
      load.then(
        (value) => {
          if (timer !== undefined) clearTimeout(timer)
          resolve(value)
        },
        (error) => fail(error),
      )
    })
  }

  /** Resolve a provider bridge that can answer the whole command contract. */
  function providerBridge(provider) {
    if (typeof provider !== 'string' || provider.trim() === '') return undefined
    if (!Object.prototype.hasOwnProperty.call(providers, provider)) return undefined
    const bridge = providers[provider]
    if (bridge === null || typeof bridge !== 'object') return undefined
    if (typeof bridge.loadCatalog !== 'function') return undefined
    if (typeof bridge.ensureSession !== 'function') return undefined
    if (typeof bridge.runCommand !== 'function') return undefined
    return bridge
  }

  function disposeRegistration(state) {
    const dispose = state.disposeRegistration
    state.disposeRegistration = undefined
    if (typeof dispose === 'function') dispose()
  }

  function runForAgent(state, input) {
    const signal = input?.signal
    state.commandSignals.push(signal)
    const settle = () => {
      const index = state.commandSignals.lastIndexOf(signal)
      if (index >= 0) state.commandSignals.splice(index, 1)
    }
    try {
      return Promise.resolve(state.handler.run(input)).finally(settle)
    } catch (error) {
      settle()
      return Promise.reject(error)
    }
  }

  function ensureAgentState(agent) {
    let state = states.get(agent)
    if (state !== undefined) return state

    state = {
      agent,
      generation: 0,
      provider: undefined,
      disposeRegistration: undefined,
      controller: undefined,
      commandSignals: [],
      offSession: undefined,
      terminalSessions: new Set(),
      disposed: false,
      handler: undefined,
    }
    states.set(agent, state)

    state.handler = createCommandHandler({
      providers,
      sessions,
      confirm: (message) => confirmCommand(agent, message, state.commandSignals.at(-1)),
    })

    const onSessionEvent = (session, event) => {
      if (disposed || state.disposed) return
      if (event === null || typeof event !== 'object' || event.type !== 'model/selection') return
      if (agent.session !== undefined && session !== agent.session) return
      const selected = event.data?.provider
      const provider = typeof selected === 'string' && selected.trim() !== ''
        ? selected
        : providerOf(agent)
      if (typeof provider !== 'string' || provider.trim() === '') return
      // A route change must re-register. A second event for the route that is
      // already fully registered is noise; a route whose load failed retries.
      if (provider === state.provider && state.disposeRegistration !== undefined) return
      track(retarget(state, provider))
    }

    if (agent.ctx !== null && typeof agent.ctx === 'object' && typeof agent.ctx.on === 'function') {
      state.offSession = agent.ctx.on('session/event', onSessionEvent)
    } else {
      // The agent context normally supplies the scoped listener. A stripped
      // context still gets correct behavior from the global feed, filtered to
      // the exact session.
      state.offSession = ctx.on('session/event', (session, event) => {
        if (agent.session === undefined || session === agent.session) onSessionEvent(session, event)
      })
    }
    return state
  }

  /** Remove every contribution this bridge made for one agent. */
  async function detachAgent(agent, reason = 'command bridge disposed') {
    const state = states.get(agent)
    if (state === undefined) return
    states.delete(agent)
    state.disposed = true
    state.generation += 1
    state.controller?.abort()
    state.controller = undefined
    if (typeof state.offSession === 'function') {
      state.offSession()
      state.offSession = undefined
    }
    disposeRegistration(state)
    const sessionsToClose = [...state.terminalSessions]
    state.terminalSessions.clear()
    await Promise.allSettled(sessionsToClose.map((id) => Promise.resolve()
      .then(() => terminals.kill(agent, id, reason))
      .catch(() => false)))
  }

  /**
   * Point one agent at a provider. Disposing the old registration and loading
   * the next catalog are one generation: a superseded load can never publish.
   */
  async function retarget(state, provider) {
    if (disposed || state.disposed) return
    const generation = ++state.generation
    state.controller?.abort()
    state.controller = undefined
    state.provider = undefined
    disposeRegistration(state)

    const bridge = providerBridge(provider)
    if (bridge === undefined) return

    state.provider = provider
    const controller = new AbortController()
    state.controller = controller

    try {
      const context = { agent: state.agent, sessionId: state.agent.id, cwd: cwdOf(state.agent) }
      const key = catalogCacheKey(bridge, provider, context)
      const catalog = await boundedCatalogLoad(
        cache.get(
          key,
          (_key, signal) => bridge.loadCatalog(provider, signal, context),
          controller.signal,
        ),
        controller,
        provider,
      )
      if (disposed || state.disposed || state.generation !== generation) return
      const dispose = registerForAgent(state.agent, {
        provider,
        catalog,
        runCommand: (input) => runForAgent(state, input),
      })
      if (disposed || state.disposed || state.generation !== generation) {
        dispose()
        return
      }
      state.disposeRegistration = dispose
    } catch (error) {
      if (disposed || state.disposed || state.generation !== generation) return
      warn(
        `command bridge: could not register ${providerLabel(provider)} commands `
        + `on agent ${providerLabel(state.agent.id)}: ${describeError(error)}`,
      )
    }
  }

  /**
   * Register the current provider's catalog on one agent. Safe to call more
   * than once; the latest selection wins.
   */
  async function attachAgent(agent) {
    if (disposed) return
    if (agent === null || typeof agent !== 'object' || typeof agent.id !== 'string') return
    try {
      const state = ensureAgentState(agent)
      const provider = providerOf(agent)
      if (typeof provider !== 'string' || provider.trim() === '') return
      await track(retarget(state, provider))
    } catch (error) {
      warn(`command bridge: could not attach agent ${providerLabel(agent?.id)}: ${describeError(error)}`)
    }
  }

  /**
   * Record a terminal session this bridge (or a provider bridge using it) owns,
   * so disposal can close it. Returns an idempotent release function.
   */
  function ownTerminalSession(agent, sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new TypeError('command bridge: a terminal session id must be a non-empty string')
    }
    const state = states.get(agent)
    if (state === undefined) {
      throw new Error('command bridge: cannot own a terminal session for an unattached agent')
    }
    state.terminalSessions.add(sessionId)
    return () => state.terminalSessions.delete(sessionId)
  }

  /**
   * Insert a provider adapter and refresh any agent currently on that route.
   * The returned function removes the adapter and drops its commands.
   */
  function registerProvider(id, bridge) {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new TypeError('command bridge: a provider id must be a non-empty string')
    }
    if (bridge === null || typeof bridge !== 'object'
      || typeof bridge.loadCatalog !== 'function'
      || typeof bridge.ensureSession !== 'function'
      || typeof bridge.runCommand !== 'function') {
      throw new TypeError('command bridge: a provider bridge must expose loadCatalog(), ensureSession(), and runCommand()')
    }
    providers[id] = bridge
    for (const state of states.values()) {
      if (providerOf(state.agent) === id) track(retarget(state, id))
    }
    return () => {
      if (providers[id] !== bridge) return
      delete providers[id]
      for (const state of states.values()) {
        if (providerOf(state.agent) === id) track(retarget(state, id))
      }
    }
  }

  /** Wait for every catalog load and registration started so far. */
  async function whenSettled() {
    while (pending.size > 0) {
      await Promise.allSettled([...pending])
    }
  }

  // DSH dispatches `agent/created` serially. A slow catalog must not hold up
  // agent creation, so the attach runs detached; when the catalog (or the
  // bounded timeout) settles, registration publishes through `commands/change`.
  const onCreated = (payload) => {
    void attachAgent(payload?.agent)
  }
  const onDisposed = (payload) => detachAgent(payload?.agent, 'agent disposed')

  const offCreated = ctx.on('agent/created', onCreated)
  const offDisposed = ctx.on('agent/disposed', onDisposed)

  async function dispose() {
    if (disposed) return
    disposed = true
    // Clear the side table up front: even a caller that fails or hangs while
    // detaching must not leave a disposed bridge reachable for this context.
    if (commandBridges.get(ctx) === handle) commandBridges.delete(ctx)
    offCreated?.()
    offDisposed?.()
    const live = [...states.keys()]
    await Promise.allSettled(live.map((agent) => detachAgent(agent, 'command bridge disposed')))
    await whenSettled()
    // A disposed bridge must not keep advertising provider bridges: a caller
    // that still holds the handle would otherwise see a live registry.
    for (const id of Object.keys(providers)) delete providers[id]
    cache.clear()
  }

  // A hot reload can apply the plugin while agents already exist. Reuse the
  // same attach path; none of this starts a PTY, and an empty registry (the
  // normal startup) makes it a no-op.
  if (typeof agents.list === 'function') {
    try {
      for (const agent of agents.list()) track(attachAgent(agent))
    } catch (error) {
      warn(`command bridge: could not list live agents: ${describeError(error)}`)
    }
  }

  const handle = {
    providers,
    pty,
    // Shared C2 cache; the host passes it to a provider bridge so a catalog
    // loaded for the menu is the same one a command validates against.
    catalogCache: cache,
    services: { agents, terminals, sessions, userQuestions },
    attachAgent,
    detachAgent,
    ownTerminalSession,
    registerProvider,
    whenSettled,
    dispose,
    get disposed() { return disposed },
  }
  return handle
}
