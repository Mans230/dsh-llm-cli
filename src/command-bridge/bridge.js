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
/** A provider must drain before its adapter is disposed, but never forever. */
const DEFAULT_PROVIDER_DRAIN_TIMEOUT_MS = 10 * 1000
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

/** Marks the lazy registry facade so the original source stays retrievable. */
const PROVIDER_FACADE = Symbol('commandBridgeProviderFacade')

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

/** One error shape for work stopped by bridge, provider, or agent disposal. */
function lifecycleError(scope, reason) {
  const error = new Error(`command bridge: ${scope} is ${reason}`)
  error.name = 'AbortError'
  return error
}

/**
 * Compose an arbitrary number of optional abort signals. `AbortSignal.any`
 * exists on every supported Node, but the fallback keeps a stripped runtime
 * working without silently dropping lifecycle cancellation.
 */
function combineSignals(...signals) {
  const live = signals.filter((signal) => signal !== undefined && signal !== null)
  if (live.length === 0) return undefined
  if (live.length === 1) return live[0]
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(live)
  const controller = new AbortController()
  const forward = (signal) => () => controller.abort(signal.reason)
  for (const signal of live) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener('abort', forward(signal), { once: true })
  }
  return controller.signal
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
 * The DSH session id a provider/launch resolver should use. Session identity is
 * preferred over the agent id so a command, catalog and turn share one key;
 * this mirrors `handler.js` and the OMP turn adapter.
 */
function dshSessionIdOf(agent) {
  const candidates = [
    agent?.session?.id,
    agent?.session?.header?.id,
    agent?.session?.sessionId,
    agent?.sessionId,
    agent?.id,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return ''
}

/** The shape every provider bridge must expose to the host. */
function isProviderBridge(value) {
  return value !== null
    && typeof value === 'object'
    && typeof value.loadCatalog === 'function'
    && typeof value.ensureSession === 'function'
    && typeof value.runCommand === 'function'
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
 * @param {object} [options.ptyAccountTransport] explicit host proof of an
 *   env/argv-capable PTY seam. Without a proof (or a host-declared
 *   `accountSpawnCapabilities`), a managed `bridge.pty` call fails closed.
 * @param {number} [options.providerDrainTimeoutMs] bound on waiting for spawns
 *   and commands during provider removal/replacement and global disposal.
 * @param {(input: {provider: string, agent: unknown, sessionId: string,
 *   dshSessionId: string, cwd?: string, signal?: AbortSignal}) => object|Promise<object>} [options.resolveLaunch]
 *   per-operation account launch resolver. It is called for every catalog,
 *   session and command operation with the exact agent/session; a provider
 *   factory then receives the resolved context. Nothing is captured at mount.
 *   An envelope may also carry `release()` for a store-use lease the bridge
 *   releases in `finally` (success, throw, conflict and dispose).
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
  ptyAccountTransport,
  providerDrainTimeoutMs = DEFAULT_PROVIDER_DRAIN_TIMEOUT_MS,
  resolveLaunch,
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
  if (resolveLaunch !== undefined && typeof resolveLaunch !== 'function') {
    throw new TypeError('command bridge: resolveLaunch must be a function')
  }

  const launchResolver = typeof resolveLaunch === 'function' ? resolveLaunch : undefined
  const agents = requireService(ctx, 'agents')
  const terminals = requireService(ctx, 'terminals')
  const userQuestions = typeof confirm === 'function' ? undefined : requireService(ctx, 'userQuestions')
  const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
  const log = logger ?? ctx.logger

  const warn = (message) => log?.warn?.(message)
  const cache = catalogCache ?? createCatalogCache({ ttlMs: CATALOG_TTL_MS })
  const confirmCommand = typeof confirm === 'function'
    ? (agent, message, signal) => confirm(agent, message, signal)
    : createUserQuestionConfirm(userQuestions)

  /** agent -> lifecycle state. */
  const states = new Map()
  /** In-flight registrations, so tests (and disposal) can await them. */
  const pending = new Set()
  /** In-flight facade spawns and command runs, tagged by provider generation. */
  const spawns = new Map()
  const commands = new Map()
  /** sessionId -> bridge-owned terminal record. */
  const terminalRecords = new Map()
  /** provider id -> current lifecycle slot (generation, controller, adapter). */
  const providerSlots = new Map()
  /** provider id -> stable, provider-bound terminal facade. */
  const terminalFacades = new Map()
  /** Adapter disposers are idempotent even across retries. */
  const disposedAdapters = new WeakSet()
  const bridgeLifecycle = new AbortController()
  let disposalPromise
  let disposed = false

  function track(promise) {
    pending.add(promise)
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    )
    return promise
  }

  function trackSpawn(promise, slot) {
    spawns.set(promise, slot)
    void promise.then(
      () => spawns.delete(promise),
      () => spawns.delete(promise),
    )
    return promise
  }

  function trackCommand(promise, slot) {
    commands.set(promise, slot)
    void promise.then(
      () => commands.delete(promise),
      () => commands.delete(promise),
    )
    return promise
  }

  /** Await work with the provider drain bound; resolve `false` on timeout. */
  async function settleWithin(work, limit) {
    if (work.length === 0) return true
    if (!Number.isFinite(limit) || limit <= 0) {
      await Promise.allSettled(work)
      return true
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (completed) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(completed)
      }
      const timer = setTimeout(() => finish(false), limit)
      void Promise.allSettled(work).then(() => finish(true))
    })
  }

  /** Await only the work tagged with one provider generation, with a bound. */
  async function settleProviderWork(tracking, slot) {
    const work = [...tracking.entries()]
      .filter(([, tagged]) => tagged === slot)
      .map(([promise]) => promise)
    const completed = await settleWithin(work, providerDrainTimeoutMs)
    if (!completed) {
      warn(
        `command bridge: provider "${providerLabel(slot.id)}" drain timed out after `
        + `${providerDrainTimeoutMs}ms; disposing its adapter with work still in flight`,
      )
    }
  }

  /**
   * Drain every tracked spawn and command after the bridge aborts. Unsettled
   * work stays in the maps for reporting/late publication cleanup, but it must
   * not block plugin teardown forever.
   */
  async function settleAllWork() {
    const work = [...new Set([...spawns.keys(), ...commands.keys()])]
    const completed = await settleWithin(work, providerDrainTimeoutMs)
    if (completed) return
    const remaining = work.filter((promise) => spawns.has(promise) || commands.has(promise))
    const providers = [...new Set(remaining
      .map((promise) => spawns.get(promise) ?? commands.get(promise))
      .filter((slot) => slot !== undefined)
      .map((slot) => providerLabel(slot.id)))]
    warn(
      `command bridge: disposal timed out after ${providerDrainTimeoutMs}ms waiting for `
      + `${remaining.length} in-flight operation(s)`
      + (providers.length === 0 ? '' : ` for ${providers.join(', ')}`)
      + '; continuing teardown',
    )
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

  function launchConflictError(resolved) {
    const error = new Error(
      resolved?.error?.message || 'the account binding could not be resolved',
    )
    error.name = 'AccountError'
    error.code = typeof resolved?.error?.code === 'string'
      ? resolved.error.code
      : 'CONFLICT'
    return error
  }

  /**
   * Normalize one resolver answer into context fields. The host wiring returns
   * `{resolved, context, account}`; a provider-only test seam may return a
   * LaunchContext directly. A conflict fails closed instead of running against
   * an unverified store.
   */
  function launchFields(result) {
    if (result === undefined || result === null) return {}
    if (typeof result !== 'object' || Array.isArray(result)) {
      throw new TypeError('command bridge: resolveLaunch must return an object')
    }
    const envelope = Object.hasOwn(result, 'context')
      || Object.hasOwn(result, 'resolved')
      || Object.hasOwn(result, 'account')
    const launch = envelope ? result.context : result
    const resolved = envelope ? result.resolved : undefined
    const account = envelope ? result.account : undefined
    const release = typeof result.release === 'function' ? result.release : undefined
    const fields = {}
    if (resolved !== undefined && resolved !== null) {
      if (resolved.kind === 'conflict') throw launchConflictError(resolved)
      if (resolved.kind !== 'legacy') fields.binding = resolved
    }
    if (launch !== undefined && launch !== null) fields.launch = launch
    if (account !== undefined && account !== null) fields.account = account
    if (release !== undefined) fields.release = release
    return fields
  }

  /** Release one store-use lease without masking the operation's own failure. */
  async function releaseLaunch(release) {
    if (typeof release !== 'function') return
    try {
      await release()
    } catch (error) {
      warn(`command bridge: account store lease release failed: ${describeError(error)}`)
    }
  }

  /**
   * Resolve the exact operation context. With no resolver this is the original
   * provider context `{agent, sessionId, cwd}`; with one it adds only a
   * non-legacy binding, the LaunchContext and the trusted account row.
   */
  async function operationContext(provider, agent, signal) {
    const context = {
      agent,
      sessionId: dshSessionIdOf(agent),
      cwd: cwdOf(agent),
    }
    if (typeof context.sessionId !== 'string' || context.sessionId === '') delete context.sessionId
    if (context.cwd === undefined) delete context.cwd
    if (launchResolver === undefined) return context
    const resolved = await launchResolver({
      provider,
      agent,
      sessionId: context.sessionId,
      dshSessionId: context.sessionId,
      cwd: context.cwd,
      signal,
    })
    let fields
    try {
      fields = launchFields(resolved)
    } catch (error) {
      if (resolved !== null && typeof resolved === 'object') await releaseLaunch(resolved.release)
      throw error
    }
    return { ...context, ...fields }
  }

  /** The registered source behind a facade (object or factory). */
  function providerSource(provider) {
    const current = providers[provider]
    if (current !== null
      && typeof current === 'object'
      && current[PROVIDER_FACADE] === true) {
      return providerSlots.get(provider)?.source
    }
    return current
  }

  /**
   * A provider may be registered as an object (unchanged) or as a factory that
   * receives the per-operation context. Factories are materialized once per
   * provider generation and then reused: provider session state, protocol
   * clients, locks and caches must survive across catalog/session/command
   * operations. Per-operation context still reaches every method call. A failed
   * materialization is not cached, so a later retry can succeed.
   */
  async function materializeProvider(provider, context) {
    const source = providerSource(provider)
    if (typeof source !== 'function') {
      if (!isProviderBridge(source)) {
        throw new TypeError(
          `command bridge: provider "${providerLabel(provider)}" does not expose the full bridge contract`,
        )
      }
      return source
    }
    const slot = providerSlot(provider)
    if (!slot.active) throw lifecycleError(`provider "${providerLabel(provider)}"`, 'disposed')
    if (slot.instance !== undefined) return slot.instance
    if (slot.instancePromise !== undefined) return slot.instancePromise
    const pending = (async () => {
      const bridge = await source(context)
      if (!isProviderBridge(bridge)) {
        throw new TypeError(
          `command bridge: provider factory "${providerLabel(provider)}" did not return a bridge`,
        )
      }
      if (!slot.active || disposed) {
        await disposeAdapter(bridge)
        throw lifecycleError(`provider "${providerLabel(provider)}"`, 'disposed')
      }
      slot.instance = bridge
      slot.instances.add(bridge)
      return bridge
    })()
    slot.instancePromise = pending
    try {
      return await pending
    } finally {
      if (slot.instancePromise === pending) slot.instancePromise = undefined
    }
  }

  function mergeContext(base, extra) {
    return { ...(base ?? {}), ...(extra ?? {}) }
  }

  /**
   * Invoke one provider method through a provider-bound facade. The facade
   * makes a factory usable by the shared handler without capturing a mount-time
   * environment: each call resolves launch for its own agent/session.
   */
  async function invokeProvider(provider, method, args = []) {
    const hint = method === 'loadCatalog' ? (args[2] ?? {}) : (args[0] ?? {})
    const context = await operationContext(provider, hint.agent, hint.signal ?? args[1])
    const { release, ...operation } = context
    try {
      const bridge = await materializeProvider(provider, operation)
      const fn = bridge[method]
      if (typeof fn !== 'function') {
        // Preflight is optional on the provider contract; a facade must not turn
        // its absence into a command failure.
        if (method === 'preflightCommand') return undefined
        throw new TypeError(
          `command bridge: provider "${providerLabel(provider)}" does not expose ${method}()`,
        )
      }
      if (method === 'loadCatalog') {
        return await fn.call(bridge, args[0], args[1], mergeContext(args[2], operation))
      }
      return await fn.call(bridge, { ...(args[0] ?? {}), context: operation })
    } finally {
      await releaseLaunch(release)
    }
  }

  /** The public provider registry entry: the object itself or a lazy facade. */
  function exposedProvider(provider, source = providerSource(provider)) {
    if (typeof source !== 'function' && launchResolver === undefined) return source
    const facade = {
      loadCatalog: (name, signal, context) =>
        invokeProvider(provider, 'loadCatalog', [name, signal, context]),
      ensureSession: (input) => invokeProvider(provider, 'ensureSession', [input]),
      runCommand: (input) => invokeProvider(provider, 'runCommand', [input]),
      preflightCommand: (input) => invokeProvider(provider, 'preflightCommand', [input]),
    }
    Object.defineProperty(facade, PROVIDER_FACADE, { value: true })
    return facade
  }

  function disposeRegistration(state) {
    const dispose = state.disposeRegistration
    state.disposeRegistration = undefined
    if (typeof dispose === 'function') dispose()
  }

  function runForAgent(state, input) {
    // Disposal must be able to interrupt an active command, not just stop new
    // work. The effective signal combines the caller's cancellation with the
    // bridge, exact agent, and current provider-generation lifecycles.
    const providerSlotForRun = state.provider === undefined
      ? undefined
      : providerSlots.get(state.provider)
    const signal = combineSignals(
      input?.signal,
      bridgeLifecycle.signal,
      state.lifecycle?.signal,
      providerSlotForRun?.controller.signal,
    )
    const effective = signal === input?.signal ? input : { ...input, signal }
    state.commandSignals.push(signal)
    const settle = () => {
      const index = state.commandSignals.lastIndexOf(signal)
      if (index >= 0) state.commandSignals.splice(index, 1)
    }
    let started
    try {
      started = Promise.resolve(state.handler.run(effective))
    } catch (error) {
      started = Promise.reject(error)
    }
    const tracked = started.finally(settle)
    return trackCommand(tracked, providerSlotForRun)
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
      lifecycle: new AbortController(),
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

  /**
   * The current lifecycle slot for a provider. A slot survives removal so an
   * old facade cannot silently spawn new work under a different generation.
   */
  function providerSlot(providerId) {
    let slot = providerSlots.get(providerId)
    if (slot === undefined) {
      slot = {
        id: providerId,
        generation: 0,
        controller: new AbortController(),
        active: true,
        adapter: undefined,
        source: undefined,
        instances: new Set(),
        instance: undefined,
        instancePromise: undefined,
      }
      providerSlots.set(providerId, slot)
    }
    return slot
  }

  async function disposeAdapter(adapter) {
    if (adapter === null || typeof adapter !== 'object' || typeof adapter.dispose !== 'function') return
    if (disposedAdapters.has(adapter)) return
    disposedAdapters.add(adapter)
    try {
      await adapter.dispose()
    } catch (error) {
      warn(`command bridge: provider dispose failed: ${describeError(error)}`)
    }
  }

  /**
   * Close every PTY owned by one provider generation and then release the
   * adapter itself. The generation is aborted, its in-flight spawns/commands
   * are awaited (bounded), and failed closes remain for a later retry.
   */
  async function disposeProviderSlot(slot, reason, { drain = true } = {}) {
    if (slot === undefined) return
    slot.active = false
    slot.controller.abort(lifecycleError(`provider "${providerLabel(slot.id)}"`, 'disposed'))
    if (drain) {
      await settleProviderWork(spawns, slot)
      await settleProviderWork(commands, slot)
    }
    const owned = [...terminalRecords.values()].filter((record) => record.slot === slot)
    const results = await Promise.allSettled(owned.map((record) =>
      closeTerminalSession(record.owner, record.id, reason)))
    for (let index = 0; index < results.length; index += 1) {
      if (results[index].status === 'rejected') reportCloseFailure(owned[index])
    }
    const adapter = slot.adapter
    slot.adapter = undefined
    const instances = [...slot.instances]
    slot.instances.clear()
    slot.instance = undefined
    slot.instancePromise = undefined
    await disposeAdapter(adapter)
    for (const instance of instances) {
      if (instance === adapter) continue
      await disposeAdapter(instance)
    }
  }

  /**
   * Report one retained session failure once per record. The record stays in
   * place, so a later disposal can retry the close without duplicate warnings.
   */
  function reportCloseFailure(record) {
    if (record === undefined || record.reported === true) return
    record.reported = true
    warn(
      `command bridge: terminal session ${providerLabel(record.id)} for agent `
      + `${providerLabel(record.owner?.id)} could not be closed: `
      + `${record.lastError ?? 'unknown error'}`,
    )
  }

  /**
   * Record a terminal session this bridge (or a provider bridge using it) owns,
   * so disposal can close it. Returns an idempotent release function.
   */
  function ownTerminalSession(agent, sessionId, metadata) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new TypeError('command bridge: a terminal session id must be a non-empty string')
    }
    const state = states.get(agent)
    if (state === undefined || state.disposed) {
      throw new Error('command bridge: cannot own a terminal session for an unattached agent')
    }
    const existing = terminalRecords.get(sessionId)
    if (existing !== undefined) return existing.release
    const provider = typeof metadata === 'string' ? metadata : metadata?.provider
    const slot = metadata !== null && typeof metadata === 'object' ? metadata.slot : undefined
    const record = {
      id: sessionId,
      owner: agent,
      provider,
      slot,
      state,
      release: undefined,
      closePromise: undefined,
      lastError: undefined,
      reported: false,
    }
    record.release = () => {
      // Releasing is only safe after the close succeeded (or the owner decided
      // to give the session up); a failed close must stay tracked for retry.
      if (terminalRecords.get(sessionId) !== record) return
      terminalRecords.delete(sessionId)
      state.terminalSessions.delete(record)
    }
    terminalRecords.set(sessionId, record)
    state.terminalSessions.add(record)
    return record.release
  }

  /**
   * The single close path shared by facade `kill`, runner cleanup, detach, and
   * provider disposal. Concurrent callers share the in-flight Promise; a
   * successful awaited close releases ownership, while a failure keeps the
   * record so it can be reported and retried.
   */
  async function closeTerminalSession(agent, sessionId, reason = 'command done') {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new TypeError('command bridge: a terminal session id must be a non-empty string')
    }
    const record = terminalRecords.get(sessionId)
    if (record === undefined) return false
    if (record.owner !== agent) {
      throw new Error('command bridge: refusing to close a terminal session owned by another agent')
    }
    if (record.closePromise !== undefined) return record.closePromise
    const closePromise = (async () => {
      try {
        const closed = await terminals.kill(record.owner, sessionId, reason)
        record.release()
        return closed === false ? false : true
      } catch (error) {
        record.closePromise = undefined
        record.lastError = describeError(error)
        throw error
      }
    })()
    record.closePromise = closePromise
    // A caller that only inspects disposal must not trip an unhandled
    // rejection; an awaiting caller still observes the original failure.
    void closePromise.catch(() => {})
    return closePromise
  }

  /**
   * Close a session whose owner we never got to publish. A failed close is
   * retained (with the provider generation) so disposal can retry it.
   */
  async function closeUnpublished(agent, sessionId, providerId, slot, reason) {
    try {
      await terminals.kill(agent, sessionId, reason)
      return true
    } catch (error) {
      let record = terminalRecords.get(sessionId)
      if (record === undefined) {
        record = {
          id: sessionId,
          owner: agent,
          provider: providerId,
          slot,
          state: undefined,
          release: undefined,
          closePromise: undefined,
          lastError: undefined,
          reported: false,
        }
        record.release = () => {
          if (terminalRecords.get(sessionId) === record) terminalRecords.delete(sessionId)
        }
        terminalRecords.set(sessionId, record)
      }
      record.lastError = describeError(error)
      reportCloseFailure(record)
      return false
    }
  }

  function facadeAbortError(providerId, agent, slot, state, callerSignal) {
    if (disposed) return lifecycleError('the command bridge', 'disposed')
    if (!slot.active) return lifecycleError(`provider "${providerLabel(providerId)}"`, 'disposed')
    if (state.disposed) return lifecycleError(`agent "${providerLabel(agent?.id)}"`, 'detached')
    if (callerSignal?.aborted === true) return lifecycleError('the command', 'cancelled')
    return lifecycleError(`provider "${providerLabel(providerId)}"`, 'disposed')
  }

  /**
   * Spawn through the real service, then publish ownership immediately. A
   * disposal that wins the race closes the late session and rejects without
   * returning a session the caller could send input to.
   */
  async function facadeSpawn(providerId, agent, request, signal) {
    // Check disposal before allocating a slot: a post-disposal call must not
    // leave a dead generation behind or attribute work to the wrong one.
    if (disposed) throw lifecycleError('the command bridge', 'disposed')
    const slot = providerSlot(providerId)
    const state = assertFacadeUsable(providerId, agent, slot)
    const lifecycle = combineSignals(
      signal,
      bridgeLifecycle.signal,
      slot.controller.signal,
      state.lifecycle.signal,
    )
    if (lifecycle?.aborted === true) throw facadeAbortError(providerId, agent, slot, state, signal)

    const operation = (async () => {
      let spawned
      try {
        spawned = await terminals.spawn(agent, request, lifecycle)
      } catch (error) {
        if (lifecycle?.aborted === true) {
          throw facadeAbortError(providerId, agent, slot, state, signal)
        }
        throw error
      }
      if (disposed || !slot.active || state.disposed || lifecycle?.aborted === true) {
        await closeUnpublished(agent, spawned.sessionId, providerId, slot, 'command aborted')
        throw facadeAbortError(providerId, agent, slot, state, signal)
      }
      try {
        ownTerminalSession(agent, spawned.sessionId, { provider: providerId, slot })
      } catch (error) {
        await closeUnpublished(agent, spawned.sessionId, providerId, slot, 'command aborted')
        throw error
      }
      return spawned
    })()

    return trackSpawn(operation, slot)
  }

  function assertFacadeUsable(providerId, agent, slot) {
    if (disposed) throw lifecycleError('the command bridge', 'disposed')
    if (!slot.active) {
      throw lifecycleError(`provider "${providerLabel(providerId)}"`, 'disposed')
    }
    const state = states.get(agent)
    if (state === undefined || state.disposed) {
      throw lifecycleError(`agent "${providerLabel(agent?.id)}"`, 'detached')
    }
    return state
  }

  function facadeStartSend(providerId, agent, sessionId, request) {
    const slot = providerSlots.get(providerId)
    const state = states.get(agent)
    const lifecycle = combineSignals(
      request?.signal,
      bridgeLifecycle.signal,
      slot?.controller?.signal,
      state?.lifecycle?.signal,
    )
    const effective = lifecycle === request?.signal || lifecycle === undefined
      ? request
      : { ...request, signal: lifecycle }
    return terminals.startSend(agent, sessionId, effective)
  }

  /**
   * A provider-bound view of the terminal service. Every spawn is owned before
   * it is returned and every kill goes through `closeTerminalSession`.
   */
  function terminalServiceFor(providerId) {
    if (typeof providerId !== 'string' || providerId.trim() === '') {
      throw new TypeError('command bridge: a provider id must be a non-empty string')
    }
    const key = providerId.trim()
    const cached = terminalFacades.get(key)
    if (cached !== undefined) return cached
    const facade = {
      spawn: (agent, request, signal) => facadeSpawn(key, agent, request, signal),
      startSend: (agent, sessionId, request) => facadeStartSend(key, agent, sessionId, request),
      kill: (agent, sessionId, reason) => closeTerminalSession(agent, sessionId, reason),
    }
    if (typeof terminals.read === 'function') {
      facade.read = (agent, sessionId, options) => terminals.read(agent, sessionId, options)
    }
    if (typeof terminals.signal === 'function') {
      facade.signal = (agent, sessionId, signal) => terminals.signal(agent, sessionId, signal)
    }
    if (typeof terminals.list === 'function') {
      facade.list = (agent) => terminals.list(agent)
    }
    // A verified account seam is a host capability, never inferred from the
    // existing `spawn` signature. Forward it read-only so a provider runner
    // can negotiate instead of silently spawning with the wrong account.
    if (terminals.accountSpawnCapabilities !== undefined) {
      Object.defineProperty(facade, 'accountSpawnCapabilities', {
        value: terminals.accountSpawnCapabilities,
        enumerable: true,
        writable: false,
        configurable: false,
      })
    }
    terminalFacades.set(key, facade)
    return facade
  }

  /**
   * Additive `spec.ownTerminalSession` / `spec.closeTerminalSession` hooks for
   * an injected runner. The registration is bound to the provider generation
   * current at dispatch time, so removing or replacing that provider closes
   * the PTY exactly like a facade-owned session.
   */
  function terminalHooksFor(providerId, agent) {
    if (typeof providerId !== 'string' || providerId.trim() === '') {
      throw new TypeError('command bridge: a provider id must be a non-empty string')
    }
    if (agent === null || typeof agent !== 'object') {
      throw new TypeError('command bridge: terminal hooks require an agent')
    }
    if (disposed) throw lifecycleError('the command bridge', 'disposed')
    const key = providerId.trim()
    const slot = providerSlot(key)
    if (!slot.active) throw lifecycleError(`provider "${providerLabel(key)}"`, 'disposed')
    return {
      ownTerminalSession(sessionId) {
        if (disposed) throw lifecycleError('the command bridge', 'disposed')
        if (!slot.active) throw lifecycleError(`provider "${providerLabel(key)}"`, 'disposed')
        return ownTerminalSession(agent, sessionId, { provider: key, slot })
      },
      closeTerminalSession(sessionId, reason) {
        return closeTerminalSession(agent, sessionId, reason)
      },
    }
  }

  /**
   * Remove every contribution this bridge made for one agent, including any
   * PTY it still owns. A failed close stays tracked so disposal can retry it.
   */
  async function detachAgent(agent, reason = 'command bridge disposed') {
    const state = states.get(agent)
    if (state === undefined) return
    states.delete(agent)
    state.disposed = true
    state.generation += 1
    state.controller?.abort()
    state.controller = undefined
    state.lifecycle?.abort(lifecycleError(`agent "${providerLabel(agent?.id)}"`, 'detached'))
    if (typeof state.offSession === 'function') {
      state.offSession()
      state.offSession = undefined
    }
    disposeRegistration(state)
    const owned = [...state.terminalSessions]
    const results = await Promise.allSettled(owned.map((record) =>
      closeTerminalSession(agent, record.id, reason)))
    for (let index = 0; index < results.length; index += 1) {
      if (results[index].status === 'rejected') reportCloseFailure(owned[index])
    }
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

    const source = Object.prototype.hasOwnProperty.call(providers, provider)
      ? providerSource(provider)
      : undefined
    if (typeof source !== 'function' && !isProviderBridge(source)) return

    state.provider = provider
    const controller = new AbortController()
    state.controller = controller

    try {
      // Resolve and materialize per operation. A retarget that happens while a
      // factory or launch resolver is still running discards that generation.
      const context = await operationContext(provider, state.agent, controller.signal)
      const { release, ...operation } = context
      try {
        if (disposed || state.disposed || state.generation !== generation) return
        const bridge = await materializeProvider(provider, operation)
        if (disposed || state.disposed || state.generation !== generation) return
        const key = catalogCacheKey(bridge, provider, operation)
        const catalog = await boundedCatalogLoad(
          cache.get(
            key,
            (_key, signal) => bridge.loadCatalog(provider, signal, operation),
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
      } finally {
        await releaseLaunch(release)
      }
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
   * Insert a provider adapter and refresh any agent currently on that route.
   * The returned function removes the adapter and drops its commands.
   *
   * Removal and replacement are synchronous for the caller (Cordis effects
   * expect that) but schedule their awaited cleanup into `whenSettled`, which
   * plugin disposal also awaits.
   */
  function registerProvider(id, source) {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new TypeError('command bridge: a provider id must be a non-empty string')
    }
    if (typeof source !== 'function' && !isProviderBridge(source)) {
      throw new TypeError(
        'command bridge: a provider bridge must be an object exposing '
        + 'loadCatalog(), ensureSession(), and runCommand(), or a factory returning one',
      )
    }
    let slot = providerSlots.get(id)
    const previous = providerSource(id)

    if (previous !== undefined && previous !== source) {
      // A displaced adapter owns the records of its own generation only.
      if (slot !== undefined) {
        track(disposeProviderSlot(slot, `provider "${providerLabel(id)}" replaced`))
      } else {
        track(disposeAdapter(previous))
      }
      slot = undefined
    }

    if (slot === undefined || !slot.active) {
      slot = {
        id,
        generation: (slot?.generation ?? 0) + 1,
        controller: new AbortController(),
        active: true,
        adapter: typeof source === 'function' ? undefined : source,
        source,
        instances: new Set(),
        instance: undefined,
        instancePromise: undefined,
      }
      providerSlots.set(id, slot)
    } else {
      slot.source = source
      slot.adapter = typeof source === 'function' ? undefined : source
      slot.instances ??= new Set()
    }

    providers[id] = exposedProvider(id, source)
    for (const state of states.values()) {
      if (providerOf(state.agent) === id) track(retarget(state, id))
    }
    return () => {
      const current = providerSlots.get(id)
      if (current !== undefined && current.source !== source) return
      if (current === undefined && providerSource(id) !== source) return
      delete providers[id]
      if (current !== undefined) {
        track(disposeProviderSlot(current, `provider "${providerLabel(id)}" removed`))
      }
      for (const state of states.values()) {
        if (providerOf(state.agent) === id) track(retarget(state, id))
      }
    }
  }

  /** Wait for every catalog load, registration, and scheduled cleanup. */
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

  function dispose() {
    if (disposalPromise !== undefined) return disposalPromise
    disposalPromise = (async () => {
      disposed = true
      bridgeLifecycle.abort(lifecycleError('the command bridge', 'disposed'))
      // Clear the side table up front: even a caller that fails or hangs while
      // detaching must not leave a disposed bridge reachable for this context.
      if (commandBridges.get(ctx) === handle) commandBridges.delete(ctx)
      offCreated?.()
      offDisposed?.()
      const live = [...states.keys()]
      // Abort provider generations first so a spawn that is still resolving
      // observes cancellation and closes its late publication.
      for (const slot of providerSlots.values()) {
        slot.active = false
        slot.controller.abort(lifecycleError(`provider "${providerLabel(slot.id)}"`, 'disposed'))
      }
      await Promise.allSettled(live.map((agent) => detachAgent(agent, 'command bridge disposed')))
      await whenSettled()
      await settleAllWork()

      // Close any PTY that was published during teardown, then release the
      // provider adapters themselves. The top-level drain already bounded the
      // spawns/commands; do not wait on them again per generation.
      const slots = [...providerSlots.values()]
      await Promise.allSettled(slots.map((slot) =>
        disposeProviderSlot(slot, 'command bridge disposed', { drain: false })))
      const leftovers = [...terminalRecords.values()]
      await Promise.allSettled(leftovers.map((record) =>
        closeTerminalSession(record.owner, record.id, 'command bridge disposed')))
      for (const record of terminalRecords.values()) reportCloseFailure(record)
      // A disposed bridge must not keep advertising provider bridges: a caller
      // that still holds the handle would otherwise see a live registry.
      for (const id of Object.keys(providers)) delete providers[id]
      providerSlots.clear()
      terminalFacades.clear()
      cache.clear()
    })()
    return disposalPromise
  }

  /**
   * The bridge-owned generic runner. The generic contract (spawn, one send,
   * close) is unchanged; only its terminal service is now the owning facade.
   */
  const pty = createPtyRunner({
    terminals: terminalServiceFor('command'),
    timeoutMs: ptyTimeoutMs,
    accountTransport: ptyAccountTransport,
  })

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
    closeTerminalSession,
    terminalServiceFor,
    terminalHooksFor,
    registerProvider,
    whenSettled,
    dispose,
    get disposed() { return disposed },
    /** Diagnostic used by lifecycle tests; no slot should exist after disposal. */
    get providerSlotCount() { return providerSlots.size },
  }
  return handle
}
