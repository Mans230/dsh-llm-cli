/**
 * WP05 accounts composition seam.
 *
 * `wireAccounts` is the one place the host composes the account registry,
 * manager, mutation service and HTTP API. It deliberately does no work when the
 * plugin is applied:
 *
 * - no registry file is created or read;
 * - no adapter, lock, cache or pending manager is constructed;
 * - no CLI is probed, spawned or installed;
 * - the injected transport is never called.
 *
 * Every component is built on first request and then reused. The caller may
 * inject factories (`factories.registry`, `.locks`, `.manager`, `.actions`,
 * `.api`) so a host integration or a test can own construction. Without an
 * injected factory the matching module is imported lazily. One shared
 * `createStoreLocks` domain is created on first lease and passed to the
 * registry, manager, actions and API. This module never imports `index.js`, so
 * there is no composition cycle.
 *
 * The normalized host config is passed through unchanged. `accountsFile` and
 * `accountsRoots` are also exposed as explicit manager inputs because they are
 * the only filesystem values the account slice is allowed to use.
 *
 * Nothing here logs account data: there is no account data at apply time.
 */
import { dirname, join } from 'node:path'
import { spawn as nodeSpawn } from 'node:child_process'
import { createStoreLocks } from './locks.js'
import { createAccountRegistry, defaultAccountRegistryFile } from './registry.js'
import { AccountError, ERROR_CODES } from './types.js'
import {
  applyAccountLaunch,
  bindingKeyOf,
  resolveLaunchContext,
} from './launch.js'
import { createSessionBindings, bindingProofFor } from './session-bindings.js'
import { accountPaths } from './paths.js'
import { runCapture as boundedRunCapture } from './transport.js'
import { createCodexAccounts } from './codex-accounts.js'
import { createGrokAccounts } from './grok-accounts.js'
import { createOpencodeAccounts } from './opencode-accounts.js'
import { createOmpAccounts } from './omp-accounts.js'
import { createHermesAccounts } from './hermes-accounts.js'

const COMPONENTS = Object.freeze(['registry', 'manager', 'actions', 'api'])
const OMP_RPC_METHODS = Object.freeze([
  'get_login_providers',
  'get_logout_accounts',
  'get_session_stats',
])
const OMP_RPC_TIMEOUT_MS = 60_000
const OMP_RPC_MAX_TIMEOUT_MS = 600_000

function unavailable(component) {
  return new AccountError(
    ERROR_CODES.NOT_SUPPORTED,
    `accounts ${component} composition is not available`,
  )
}

function disposeValue(value) {
  try {
    const result = typeof value?.dispose === 'function' ? value.dispose() : undefined
    return result && typeof result.then === 'function' ? result : Promise.resolve()
  } catch (error) {
    return Promise.reject(error)
  }
}

/**
 * Lazily import a default component. The literal specifiers keep bundlers from
 * following a module that is intentionally absent in this work package; the
 * import only runs when a caller actually asks for that component.
 */
function importComponent(component) {
  switch (component) {
    case 'manager':
      return import('./manager.js')
    case 'actions':
      return import('./manager-actions.js')
    case 'api':
      return import('./api.js')
    default:
      return Promise.reject(unavailable(component))
  }
}

function factoryFromModule(component, module) {
  switch (component) {
    case 'manager':
      return module.createAccountsManager
    case 'actions':
      return module.createAccountActions
    case 'api':
      return module.registerAccountsApi ?? module.createAccountsApi
    default:
      return undefined
  }
}

function ompFailure(message, code = ERROR_CODES.UNAVAILABLE) {
  return new AccountError(code, message)
}

function defaultSpawn(route, args, options) {
  const bin = typeof route === 'string' ? route : route?.bin
  const prefix = typeof route === 'string' ? [] : route?.binArgs ?? []
  if (typeof bin !== 'string' || bin === '') throw ompFailure('the OMP CLI is not configured')
  return nodeSpawn(bin, [...prefix, ...args], options)
}

function defaultKill(child) {
  try {
    if (child && child.exitCode === null) child.kill('SIGKILL')
  } catch {
    // The process is already gone.
  }
}

/**
 * OMP-native JSON-lines RPC (`{type,id}` framing), not the WP13 JSON-RPC
 * client. WIRING-FREEZE requires ready gating, string-id correlation and the
 * `data` mapping for OMP. The allowlist includes the session proof
 * (`get_session_stats`) and each physical session is serialized so two callers
 * never share one transcript.
 *
 * Every call owns one bounded child. Options may name a profile, session
 * directory and resume id; the profile prefix is emitted exactly once before
 * the `--mode rpc` verb. Errors are value-free.
 */
export function createOmpNativeRpc(options = {}) {
  const spawnProcess = typeof options.spawn === 'function' ? options.spawn : defaultSpawn
  const killTree = typeof options.killTree === 'function' ? options.killTree : defaultKill
  const route = options.route
  const cwd = typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : process.cwd()
  const env = options.env && typeof options.env === 'object' ? options.env : process.env
  const queues = new Map()
  let nextId = 0

  function timeoutFor(value) {
    if (!Number.isFinite(value) || value <= 0) return OMP_RPC_TIMEOUT_MS
    return Math.min(Math.floor(value), OMP_RPC_MAX_TIMEOUT_MS)
  }

  function invoke(method, params, callOptions) {
    const signal = callOptions?.signal
    if (signal?.aborted) {
      return Promise.reject(new AccountError(ERROR_CODES.CANCELLED, 'OMP RPC was cancelled'))
    }
    const profile = typeof callOptions?.profile === 'string' && callOptions.profile !== ''
      ? callOptions.profile
      : undefined
    const sessionDir = typeof callOptions?.sessionDir === 'string' && callOptions.sessionDir !== ''
      ? callOptions.sessionDir
      : undefined
    const resume = typeof callOptions?.resume === 'string' && callOptions.resume !== ''
      ? callOptions.resume
      : undefined
    const args = []
    if (profile) args.push('--profile', profile)
    args.push('--mode', 'rpc')
    if (sessionDir && resume) args.push('--session-dir', sessionDir, '--resume', resume)
    else args.push('--no-session')
    const baseRoute = route && typeof route === 'object'
      ? { bin: route.bin, binArgs: route.binArgs ?? [] }
      : route

    return new Promise((resolve, reject) => {
      let child
      let settled = false
      let timer
      let buffer = ''
      let ready = false
      const id = `req_${++nextId}`
      const finish = (error, value) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        try { killTree(child) } catch { /* already gone */ }
        if (error) reject(error)
        else resolve(value)
      }
      const onAbort = () => finish(new AccountError(ERROR_CODES.CANCELLED, 'OMP RPC was cancelled'))
      try {
        child = spawnProcess(baseRoute, args, {
          cwd,
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch {
        reject(ompFailure('OMP RPC could not start'))
        return
      }
      if (!child || typeof child.on !== 'function' || !child.stdout || !child.stdin) {
        finish(ompFailure('OMP RPC could not start'))
        return
      }
      const send = () => {
        try {
          child.stdin.write(`${JSON.stringify({ ...params, type: method, id })}\n`)
        } catch {
          finish(ompFailure('OMP RPC could not send the request'))
        }
      }
      child.on('error', () => finish(ompFailure('OMP RPC could not start')))
      child.on('close', () => {
        if (!settled) finish(ompFailure('OMP RPC exited before answering'))
      })
      child.stdin.on?.('error', () => finish(ompFailure('OMP RPC stdin failed')))
      child.stderr?.on?.('error', () => {})
      child.stderr?.resume?.()
      child.stdout.setEncoding?.('utf8')
      child.stdout.on('data', (chunk) => {
        buffer += String(chunk)
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (!line) continue
          let frame
          try { frame = JSON.parse(line) } catch { continue }
          if (frame?.type === 'ready') {
            if (!ready) {
              ready = true
              send()
            }
            continue
          }
          if (frame?.type !== 'response' || frame.id !== id) continue
          if (frame.success === false) {
            const message = typeof frame?.error?.message === 'string' && frame.error.message !== ''
              ? frame.error.message.slice(0, 300)
              : 'OMP RPC failed'
            finish(ompFailure(message, ERROR_CODES.SPAWN_FAILED))
            return
          }
          finish(null, frame.data)
        }
      })
      timer = setTimeout(() => finish(ompFailure('OMP RPC timed out', ERROR_CODES.TIMEOUT)), timeoutFor(callOptions?.timeoutMs))
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }

  function rpc(method, params = {}, callOptions = {}) {
    if (!OMP_RPC_METHODS.includes(method)) {
      return Promise.reject(new AccountError(ERROR_CODES.INVALID_INPUT, 'unsupported OMP RPC method'))
    }
    const key = [
      callOptions?.profile ?? '',
      callOptions?.sessionDir ?? '',
      callOptions?.resume ?? '',
    ].join('\u0000')
    const previous = queues.get(key) ?? Promise.resolve()
    const current = previous.then(
      () => invoke(method, params, callOptions),
      () => invoke(method, params, callOptions),
    )
    queues.set(key, current)
    const cleanup = () => {
      if (queues.get(key) === current) queues.delete(key)
    }
    current.then(cleanup, cleanup)
    return current
  }

  return { rpc }
}

/**
 * @param {{
 *   normalized?: object,
 *   setup?: object,
 *   signIn?: object,
 *   adapter?: object,
 *   transport?: object,
 *   logger?: {info?: Function, warn?: Function},
 *   platform?: string,
 *   now?: () => number,
 *   factories?: {
 *     registry?: Function,
 *     locks?: Function,
 *     manager?: Function,
 *     actions?: Function,
 *     api?: Function,
 *   },
 * }} [input]
 */
export function wireAccounts(input = {}) {
  const normalized = input.normalized && typeof input.normalized === 'object' ? input.normalized : {}
  const factories = input.factories && typeof input.factories === 'object' ? input.factories : {}
  const platform = input.platform ?? process.platform
  const now = typeof input.now === 'function' ? input.now : Date.now
  const accountsFile =
    typeof normalized.accountsFile === 'string' && normalized.accountsFile !== ''
      ? normalized.accountsFile
      : typeof normalized.accounts?.file === 'string' && normalized.accounts.file !== ''
        ? normalized.accounts.file
        : defaultAccountRegistryFile()
  const accountsRoots = Array.isArray(normalized.accountsRoots)
    ? [...normalized.accountsRoots]
    : Array.isArray(normalized.accounts?.roots)
      ? [...normalized.accounts.roots]
      : []
  const accountsRootsByProvider =
    normalized.accountsRootsByProvider && typeof normalized.accountsRootsByProvider === 'object'
      ? { ...normalized.accountsRootsByProvider }
      : normalized.accounts?.rootsByProvider && typeof normalized.accounts.rootsByProvider === 'object'
        ? { ...normalized.accounts.rootsByProvider }
        : {}
  const lockRoot =
    typeof input.lockRoot === 'string' && input.lockRoot !== ''
      ? input.lockRoot
      : typeof normalized.accountsLockRoot === 'string' && normalized.accountsLockRoot !== ''
        ? normalized.accountsLockRoot
        : join(dirname(accountsFile), '.llm-cli-locks')

  const state = {
    disposed: false,
    disposePromise: undefined,
    registry: undefined,
    bindings: undefined,
    adapters: undefined,
    ompRpc: undefined,
    launch: undefined,
  }
  let locksInstance
  function getLocks() {
    if (state.disposed) throw unavailable('locks')
    if (locksInstance !== undefined) return locksInstance
    const factory = factories.locks
    locksInstance = typeof factory === 'function'
      ? factory({ lockRoot, platform, now, logger: input.logger })
      : createStoreLocks({ lockRoot, platform, now, logger: input.logger })
    if (locksInstance === undefined || locksInstance === null) throw unavailable('locks')
    return locksInstance
  }

  // Components receive one shared lock domain. The proxy defers the first
  // mkdir until a lease is actually acquired, so composing the slice still
  // writes nothing; every later call resolves the same instance.
  const locks = {
    acquire(...args) { return getLocks().acquire(...args) },
    release(...args) { return getLocks().release(...args) },
    withLock(...args) { return getLocks().withLock(...args) },
    acquireStoreUse(...args) { return getLocks().acquireStoreUse(...args) },
    withStoreMutation(...args) { return getLocks().withStoreMutation(...args) },
    withRegistryWrite(...args) { return getLocks().withRegistryWrite(...args) },
    dispose(...args) { return getLocks().dispose(...args) },
  }

  /** @type {Record<string, object|undefined>} */
  const built = {}
  /** @type {Record<string, Promise<object>|undefined>} */
  const pending = {}

  const registryOptions = () => ({
    file: accountsFile,
    accountsRoots,
    profileRoot: normalized.accountsProfileRoot ?? normalized.profileRoot,
    platform,
    now,
    logger: input.logger,
    locks,
    lockRoot,
  })

  function getRegistry() {
    if (state.disposed) throw unavailable('registry')
    if (state.registry !== undefined) return state.registry
    const factory = factories.registry
    state.registry =
      typeof factory === 'function'
        ? factory(registryOptions())
        : createAccountRegistry(registryOptions())
    return state.registry
  }

  function ompRpcForAdapters() {
    if (state.ompRpc !== undefined) return state.ompRpc
    const ompRoute = normalized.providers?.omp
    if (!ompRoute) return undefined
    state.ompRpc = createOmpNativeRpc({
      spawn: input.spawn,
      killTree: input.killTree,
      route: ompRoute,
      cwd: normalized.cwd,
      env: process.env,
    })
    return state.ompRpc
  }

  /**
   * The five read adapters, built once on first manager construction. They
   * never spawn at build time; each probe resolves its own account scope. The
   * host injects one bounded transport (WP13) for capture paths, while OMP
   * gets its native `{type,id}` RPC client because JSON-RPC framing is wrong
   * for that CLI.
   */
  function getAdapters() {
    if (state.disposed) throw unavailable('adapters')
    if (state.adapters !== undefined) return state.adapters
    const routes = normalized.providers && typeof normalized.providers === 'object'
      ? normalized.providers
      : {}
    const capture = typeof input.transport?.runCapture === 'function'
      ? input.transport.runCapture
      : boundedRunCapture
    const adapters = new Map()
    const define = (provider, build) => {
      if (!routes[provider]) return
      try {
        const value = build()
        if (value !== undefined && value !== null) adapters.set(provider, value)
      } catch (error) {
        input.logger?.warn?.(
          `llm-cli: accounts ${provider} adapter is unavailable: ${String(error?.message ?? error).slice(0, 200)}`,
        )
      }
    }
    define('codex', () => createCodexAccounts({
      runCapture: capture,
      env: process.env,
      platform,
      config: normalized,
      appServerArgs: routes.codex.appServerArgs,
      timeoutMs: 30_000,
    }))
    define('grok', () => createGrokAccounts({
      runCapture: capture,
      env: process.env,
      platform,
      config: normalized,
      timeoutMs: 30_000,
    }))
    define('opencode', () => createOpencodeAccounts({
      runCapture: capture,
      env: process.env,
      platform,
      route: routes.opencode,
      config: normalized,
      timeoutMs: 30_000,
    }))
    define('hermes', () => createHermesAccounts({
      runCapture: capture,
      env: process.env,
      platform,
      profile: routes.hermes.profile,
      timeoutMs: 30_000,
    }))
    define('omp', () => {
      const ompRpc = ompRpcForAdapters()
      if (!ompRpc) return undefined
      return createOmpAccounts({
        rpc: ompRpc.rpc,
        platform,
        sessionDir: normalized.sessionDir,
        profile: routes.omp.profile,
      })
    })
    state.adapters = adapters
    return adapters
  }

  /** Sticky session bindings; constructed on first launch resolution. */
  function getBindings() {
    if (state.disposed) throw unavailable('session bindings')
    if (state.bindings !== undefined) return state.bindings
    if (!input.sessionMap || typeof input.sessionMap.get !== 'function') {
      throw unavailable('session bindings')
    }
    state.bindings = createSessionBindings({
      sessionMap: input.sessionMap,
      registry: getRegistry(),
      launch: { bindingKeyOf },
      // The shared WP05 lock proxy: store-use leases and registry writes share
      // one physical lock domain.
      stores: locks,
      generationOf: typeof input.generationOf === 'function' ? input.generationOf : () => 0,
      now,
      logger: input.logger,
      env: process.env,
      platform,
      config: normalized,
      paths: input.paths,
      homeDir: input.homeDir,
    })
    return state.bindings
  }

  function launchContextFor(provider, resolved, route, baseEnv, requestPlatform) {
    const targetPlatform = requestPlatform ?? platform
    if (resolved.kind === 'conflict') {
      const code = resolved.error?.code
      throw new AccountError(
        code === ERROR_CODES.CONFLICT || code === ERROR_CODES.REGISTRY_DEGRADED ||
          code === ERROR_CODES.INVALID_INPUT
          ? code
          : ERROR_CODES.CONFLICT,
        typeof resolved.error?.message === 'string'
          ? resolved.error.message
          : 'the account binding could not be resolved',
      )
    }
    if (resolved.kind === 'legacy') {
      return resolveLaunchContext({
        provider,
        route,
        account: null,
        mode: 'legacy',
        baseEnv,
        platform: targetPlatform,
      })
    }
    let row
    try {
      row = getRegistry().get(resolved.accountId)
    } catch {
      throw new AccountError(ERROR_CODES.REGISTRY_DEGRADED, 'the account registry is unreadable')
    }
    if (!row || row.provider !== provider) {
      throw new AccountError(ERROR_CODES.CONFLICT, 'the bound account is no longer available')
    }
    return resolveLaunchContext({
      provider,
      route,
      account: row,
      mode: 'managed',
      baseEnv,
      platform: targetPlatform,
    })
  }

  /** Fresh-session resolution: the current registry selection, else legacy. */
  function resolveSelection(input) {
    const provider = input.provider
    const baseEnv = input.baseEnv ?? input.env ?? process.env
    const targetPlatform = input.platform ?? platform
    const legacy = () => ({
      resolved: {
        kind: 'legacy',
        source: 'legacy',
        accountId: null,
        bindingKey: `legacy:${provider}`,
        scopeKey: '',
        generation: 0,
        proof: 'legacy',
      },
      context: resolveLaunchContext({
        provider,
        route: input.route,
        account: null,
        mode: 'legacy',
        baseEnv,
        platform: targetPlatform,
      }),
      account: null,
    })
    const registry = getRegistry()
    if (registry.degraded === true) return legacy()
    let selection
    try {
      selection = registry.selection(provider)
    } catch {
      return legacy()
    }
    if (selection === undefined || selection === null || selection === '' ||
      selection === `${provider}:default`) {
      return legacy()
    }
    let row
    try {
      row = registry.get(selection)
    } catch {
      return legacy()
    }
    if (!row || row.provider !== provider) return legacy()
    const identity = managedIdentity(
      provider,
      row,
      input.route,
      baseEnv,
      targetPlatform,
      { paths: input.paths, homeDir: input.homeDir },
    )
    // A display-only `default` row is legacy execution, exactly as the sticky
    // binding manager classifies it; it never gets a durable identity.
    if (identity.proof === null || identity.proof === 'legacy') return legacy()
    return {
      resolved: {
        kind: 'selection',
        source: 'selection',
        accountId: row.id,
        bindingKey: bindingKeyOf(row, { provider, platform: targetPlatform }),
        scopeKey: identity.scopeKey,
        generation: identity.generation,
        proof: identity.proof,
      },
      context: resolveLaunchContext({
        provider,
        route: input.route,
        account: row,
        mode: 'managed',
        baseEnv,
        platform: targetPlatform,
      }),
      account: row,
    }
  }

  function resolveLaunch(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new AccountError(ERROR_CODES.INVALID_INPUT, 'launch input must be an object')
    }
    if (!input.dshSessionId) return resolveSelection(input)
    const bindings = getBindings()
    const resolved = bindings.resolve({
      dshSessionId: input.dshSessionId,
      provider: input.provider,
      route: input.route,
      baseEnv: input.baseEnv ?? input.env ?? process.env,
      platform: input.platform ?? platform,
      paths: input.paths,
      config: normalized,
      homeDir: input.homeDir,
    })
    return {
      resolved,
      context: launchContextFor(
        input.provider,
        resolved,
        input.route,
        input.baseEnv ?? input.env ?? process.env,
        input.platform ?? platform,
      ),
      account: resolved.kind === 'legacy' ? null : getRegistry().get(resolved.accountId),
    }
  }

  /**
   * Project one explicit registry row to the same durable identity the binding
   * manager resolves: a real proof (never undefined), the physical scope and the
   * scope generation. The Codex thread creator compares this identity with the
   * binding a command already carries, so a missing proof made every managed
   * command-before-turn fail.
   */
  function managedIdentity(provider, row, route, baseEnv, targetPlatform, extra = {}) {
    let scopeKey = ''
    try {
      scopeKey = accountPaths({
        provider,
        account: row,
        mode: 'managed',
        route,
        env: baseEnv,
        platform: targetPlatform,
        paths: extra.paths,
        config: normalized,
        homeDir: extra.homeDir ?? input.homeDir,
      }).scopeKey
    } catch {
      // A row whose store cannot be scoped is not a usable managed identity;
      // the caller's launch-context resolution fails closed separately.
      scopeKey = ''
    }
    let generation = 0
    if (typeof input.generationOf === 'function' && scopeKey !== '') {
      try {
        const value = input.generationOf(scopeKey)
        if (Number.isSafeInteger(value) && value >= 0) generation = value
      } catch {
        generation = 0
      }
    }
    return {
      scopeKey,
      generation,
      proof: bindingProofFor(row),
    }
  }

  /** Unchanged legacy execution for an audited probe/sign-in overload. */
  function resolveLegacy(input = {}) {
    const provider = input.provider
    return {
      resolved: {
        kind: 'legacy',
        source: 'legacy',
        accountId: null,
        bindingKey: `legacy:${provider}`,
        scopeKey: '',
        generation: 0,
        proof: 'legacy',
      },
      context: resolveLaunchContext({
        provider,
        route: input.route,
        account: null,
        mode: 'legacy',
        baseEnv: input.baseEnv ?? input.env ?? process.env,
        platform: input.platform ?? platform,
      }),
      account: null,
    }
  }

  /** One explicit trusted account, used only when the caller names it. */
  function resolveAccount(input = {}) {
    const provider = input.provider
    if (typeof input.accountId !== 'string' || input.accountId === '') {
      throw new AccountError(ERROR_CODES.INVALID_INPUT, 'an account id is required')
    }
    let row
    try {
      row = getRegistry().get(input.accountId)
    } catch {
      throw new AccountError(ERROR_CODES.REGISTRY_DEGRADED, 'the account registry is unreadable')
    }
    if (!row || row.provider !== provider) {
      throw new AccountError(ERROR_CODES.CONFLICT, 'the selected account is no longer available')
    }
    const identity = managedIdentity(
      provider,
      row,
      input.route,
      input.baseEnv ?? input.env ?? process.env,
      input.platform ?? platform,
      { paths: input.paths, homeDir: input.homeDir },
    )
    // A `default` row is legacy execution, never a managed identity.
    if (identity.proof === null || identity.proof === 'legacy') {
      return resolveLegacy({
        provider,
        route: input.route,
        baseEnv: input.baseEnv ?? input.env ?? process.env,
        platform: input.platform ?? platform,
        paths: input.paths,
        homeDir: input.homeDir,
      })
    }
    return {
      resolved: {
        kind: 'selection',
        source: 'selection',
        accountId: row.id,
        bindingKey: bindingKeyOf(row, { provider, platform: input.platform ?? platform }),
        scopeKey: identity.scopeKey,
        generation: identity.generation,
        proof: identity.proof,
      },
      context: resolveLaunchContext({
        provider,
        route: input.route,
        account: row,
        mode: 'managed',
        baseEnv: input.baseEnv ?? input.env ?? process.env,
        platform: input.platform ?? platform,
      }),
      account: row,
    }
  }

  async function prepareLaunch(input = {}) {
    if (state.disposed) throw unavailable('session bindings')
    const prepared = resolveLaunch(input)
    let release = async () => {}
    // Legacy execution stays byte-identical and does not touch a lock. A
    // managed turn persists its binding at the same plan point as the CLI
    // session id and holds the store-use lease through the spawn.
    if (prepared.resolved.kind !== 'legacy' && input.dshSessionId) {
      const bindings = getBindings()
      await bindings.commit({
        dshSessionId: input.dshSessionId,
        provider: input.provider,
        resolved: prepared.resolved,
      })
      const lease = await bindings.acquire({
        dshSessionId: input.dshSessionId,
        provider: input.provider,
        resolved: prepared.resolved,
        metadata: { signal: input.signal },
      })
      release = () => lease.release()
    }
    return { ...prepared, release }
  }

  /**
   * Resolve one command operation and hold a store-use lease for its duration.
   * Unlike `prepare` (turns) this does not persist a binding: command bridges
   * write the identity at their own session/thread commit point, and a command
   * that fails closed (for example an unwired provider transport) must leave no
   * binding-only ref behind. The caller releases exactly once in its `finally`.
   */
  async function leaseLaunch(input = {}) {
    if (state.disposed) throw unavailable('session bindings')
    const prepared = resolveLaunch(input)
    if (prepared.resolved.kind === 'legacy') {
      return { ...prepared, release: async () => {} }
    }
    const bindings = getBindings()
    const lease = await bindings.acquire({
      dshSessionId: input.dshSessionId,
      provider: input.provider,
      resolved: prepared.resolved,
      metadata: { signal: input.signal },
    })
    return { ...prepared, release: () => lease.release() }
  }

  function getLaunch() {
    if (state.disposed) throw unavailable('launch')
    state.launch ??= Object.freeze({
      resolve: resolveLaunch,
      resolveSelection,
      resolveLegacy,
      resolveAccount,
      prepare: prepareLaunch,
      lease: leaseLaunch,
      apply: applyAccountLaunch,
      bindingKeyOf,
    })
    return state.launch
  }

  function componentInput(component) {
    const base = {
      config: normalized,
      normalized,
      accountsFile,
      accountsRoots,
      accountsRootsByProvider,
      setup: input.setup,
      signIn: input.signIn,
      adapter: input.adapter,
      transport: input.transport,
      locks,
      lockRoot,
      logger: input.logger,
      platform,
      now,
      getManager,
      getActions,
      getApi,
    }
    if (component === 'manager') {
      return { ...base, registry: getRegistry(), adapters: getAdapters() }
    }
    if (component === 'actions') return { ...base, manager: built.manager, registry: getRegistry() }
    return {
      ...base,
      manager: built.manager,
      actions: built.actions,
      registry: getRegistry(),
    }
  }

  async function construct(component) {
    if (state.disposed) throw unavailable(component)
    if (built[component] !== undefined) return built[component]
    if (pending[component] !== undefined) return pending[component]
    const creation = (async () => {
      let factory = factories[component]
      if (typeof factory !== 'function') {
        let module
        try {
          module = await importComponent(component)
        } catch (error) {
          if (error?.code === 'ERR_MODULE_NOT_FOUND') throw unavailable(component)
          throw error
        }
        factory = factoryFromModule(component, module)
      }
      if (typeof factory !== 'function') throw unavailable(component)
      const value = await factory(componentInput(component))
      if (value === undefined || value === null) throw unavailable(component)
      if (state.disposed) {
        await disposeValue(value).catch(() => {})
        throw unavailable(component)
      }
      built[component] = value
      return value
    })()
    pending[component] = creation
    try {
      return await creation
    } finally {
      if (pending[component] === creation) delete pending[component]
    }
  }

  async function getManager() {
    return construct('manager')
  }

  async function getActions() {
    if (built.manager === undefined) await getManager()
    return construct('actions')
  }

  async function getApi() {
    if (built.manager === undefined) await getManager()
    return construct('api')
  }

  function dispose() {
    if (state.disposePromise !== undefined) return state.disposePromise
    state.disposed = true
    state.disposePromise = (async () => {
      await Promise.allSettled(Object.values(pending))
      const values = COMPONENTS
        .map((component) => built[component])
        .filter((value) => value !== undefined)
      for (let index = values.length - 1; index >= 0; index -= 1) {
        await disposeValue(values[index]).catch(() => {})
      }
      if (state.bindings !== undefined) {
        await disposeValue(state.bindings).catch(() => {})
      }
      if (locksInstance !== undefined) {
        await disposeValue(locksInstance).catch(() => {})
      }
      built.api = undefined
      built.actions = undefined
      built.manager = undefined
      state.registry = undefined
      state.bindings = undefined
      state.adapters = undefined
      state.ompRpc = undefined
      state.launch = undefined
      locksInstance = undefined
    })()
    return state.disposePromise
  }

  const wiring = {
    get registry() { return state.registry },
    get manager() { return built.manager },
    get actions() { return built.actions },
    get api() { return built.api },
    get locks() { return locksInstance },
    get lockRoot() { return lockRoot },
    get bindings() { return state.bindings },
    get adapters() { return state.adapters },
    get launch() { return state.launch },
    getRegistry,
    getLocks,
    getAdapters,
    getBindings,
    getLaunch,
    getManager,
    getActions,
    getApi,
    dispose,
  }
  return wiring
}
