/**
 * WP09 sticky account session bindings.
 *
 * One durable binding snapshot per `(DSH session id, provider)`, kept separate
 * from the in-memory process-use count:
 *
 *   - `resolve` reads the persisted binding first (`kind:'bound'`), then the
 *     registry selection for a fresh session (`kind:'selection'`), then falls
 *     back to an unchanged legacy launch (`kind:'legacy'`). A later registry
 *     selection never retargets a resumed session.
 *   - `commit` persists exactly `{accountId,bindingKey,generation,proof}` in the
 *     session ref, preserving every other field. It never writes env, paths,
 *     profile names, labels, identity or secrets, and never writes a new legacy
 *     binding merely because accounts mounted.
 *   - `acquire` takes the physical store-use lease and counts the active process
 *     use; `release`/`dispose` decrement exactly once. Sticky bindings are
 *     durable and survive `dispose`.
 *
 * Scope keys come from exactly one source: `accountPaths(...).scopeKey` (WP08),
 * which also consumes the trusted `scopeRoots`. The WP07 launch-context key is
 * never used here because it degrades to `default-home` when no trusted roots
 * are supplied and would split one physical store into two scopes.
 *
 * Error messages are value-free. No home path, profile, credential id, label or
 * token is ever logged, persisted by this module or returned in a snapshot.
 */
import { accountPaths } from './paths.js'
import {
  AccountError,
  ERROR_CODES,
  PROVIDERS,
  isProviderId,
} from './types.js'

const RESOLVED_KINDS = Object.freeze(['legacy', 'selection', 'bound', 'conflict'])
const SOURCES = Object.freeze(['session', 'selection', 'legacy'])
const PROOFS = Object.freeze(['legacy', 'home', 'profile', 'global', 'provider-managed'])
const PERSISTED_FIELDS = Object.freeze(['accountId', 'bindingKey', 'generation', 'proof'])
const DEFAULT_MAX_ACTIVE_LEASES = 256

function invalid(message) {
  return new AccountError(ERROR_CODES.INVALID_INPUT, message)
}

function conflict(message) {
  return new AccountError(ERROR_CODES.CONFLICT, message)
}

function degraded(message) {
  return new AccountError(ERROR_CODES.REGISTRY_DEGRADED, message)
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isAbortSignal(value) {
  return (
    value !== undefined &&
    value !== null &&
    typeof value.aborted === 'boolean' &&
    typeof value.addEventListener === 'function' &&
    typeof value.removeEventListener === 'function'
  )
}

function requireSessionId(value) {
  if (typeof value !== 'string' || value === '') throw invalid('a DSH session id is required')
  return value
}

function requireProvider(value) {
  if (!isProviderId(value)) throw invalid('unknown account provider')
  return value
}

function safeGeneration(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function warn(logger, message) {
  try {
    if (typeof logger === 'function') logger(message)
    else logger?.warn?.(message)
  } catch {
    // Logging must never change binding or lease semantics.
  }
}

function registryIsDegraded(registry) {
  try {
    return registry.degraded === true
  } catch {
    // An unreadable registry cannot verify a managed binding.
    return true
  }
}

/**
 * The trusted proof classification for one registry row. Exported so the host
 * launch resolver can project an explicit account selection to the same
 * four-field identity the binding manager persists (WP35/WP32 B1).
 */
export function bindingProofFor(row) {
  const binding = row?.binding
  switch (binding?.kind) {
    case 'codexHome':
    case 'grokHome':
      return 'home'
    case 'opencodeCredential':
      return 'global'
    case 'ompCredential':
      return 'provider-managed'
    case 'hermesCredential':
      return binding.profile === null || binding.profile === undefined ? 'provider-managed' : 'profile'
    case 'default':
      return 'legacy'
    default:
      return null
  }
}

const proofFor = bindingProofFor

function isProfileGlobal(provider) {
  return PROVIDERS[provider].activeScope === 'profile-global'
}

function snapshot(binding) {
  const out = {
    kind: binding.kind,
    source: binding.source,
    accountId: binding.accountId,
    bindingKey: binding.bindingKey,
    scopeKey: binding.scopeKey,
    generation: binding.generation,
    proof: binding.proof,
  }
  if (binding.warning) {
    out.warning = { code: binding.warning.code, message: binding.warning.message }
  }
  if (binding.error) {
    out.error = { code: binding.error.code, message: binding.error.message }
  }
  return out
}

function conflictBinding({ accountId = null, bindingKey = '', source = 'session', code, message }) {
  return snapshot({
    kind: 'conflict',
    source,
    accountId,
    bindingKey,
    scopeKey: '',
    generation: 0,
    proof: 'legacy',
    error: { code, message },
  })
}

function validatePersisted(value) {
  if (!isPlainObject(value)) return false
  const { accountId, bindingKey, generation, proof } = value
  if (!(typeof accountId === 'string' && accountId !== '') && accountId !== null) return false
  if (typeof bindingKey !== 'string' || bindingKey === '') return false
  if (!Number.isSafeInteger(generation) || generation < 0) return false
  if (!PROOFS.includes(proof)) return false
  return true
}

/**
 * Create the sticky binding manager.
 *
 * @param {{
 *   sessionMap: {get:Function,set:Function,remove:Function,removeForSession:Function},
 *   registry: {get:Function,selection:Function,degraded:boolean},
 *   launch: {bindingKeyOf:Function},
 *   stores: {acquire:Function,release:Function},
 *   generationOf?: (scopeKey: string) => number,
 *   now?: () => number,
 *   logger?: {warn?: (message: string) => void}|((message: string) => void),
 *   env?: object,
 *   platform?: string,
 *   paths?: object,
 *   config?: object,
 *   homeDir?: string,
 *   maxActiveLeases?: number,
 * }} options
 */
export function createSessionBindings(options = {}) {
  const {
    sessionMap,
    registry,
    launch,
    stores,
    generationOf = () => 0,
    now = Date.now,
    logger,
    env: defaultEnv = {},
    platform: defaultPlatform = process.platform,
    paths: defaultPaths,
    config: defaultConfig,
    homeDir: defaultHomeDir,
    maxActiveLeases: configuredMaxActive,
  } = options ?? {}

  if (!isPlainObject(sessionMap) ||
    typeof sessionMap.get !== 'function' ||
    typeof sessionMap.set !== 'function' ||
    typeof sessionMap.removeForSession !== 'function') {
    throw invalid('a session map is required')
  }
  if (!isPlainObject(registry) ||
    typeof registry.get !== 'function' ||
    typeof registry.selection !== 'function') {
    throw invalid('an account registry is required')
  }
  if (!isPlainObject(launch) || typeof launch.bindingKeyOf !== 'function') {
    throw invalid('the launch binding helper is required')
  }
  if (!isPlainObject(stores) ||
    typeof stores.acquire !== 'function' ||
    typeof stores.release !== 'function') {
    throw invalid('store locks are required')
  }
  if (typeof generationOf !== 'function' || typeof now !== 'function') {
    throw invalid('generationOf and now must be functions')
  }
  const maxActive = configuredMaxActive === undefined
    ? DEFAULT_MAX_ACTIVE_LEASES
    : configuredMaxActive
  if (!Number.isSafeInteger(maxActive) || maxActive < 1) {
    throw invalid('maxActiveLeases must be a positive integer')
  }

  /** Active process uses. Never written to the session map. */
  const active = new Set()
  /** Platform each resolved snapshot was derived with, for re-verification. */
  const resolvedPlatform = new WeakMap()
  let pendingLeases = 0
  let disposed = false
  let disposePromise = null

  /** Snapshot a resolved binding and remember the platform that derived it. */
  function remember(binding, platform = defaultPlatform) {
    const snap = snapshot(binding)
    resolvedPlatform.set(snap, platform)
    return snap
  }

  function platformOf(resolved) {
    return resolvedPlatform.get(resolved) ?? defaultPlatform
  }

  function generationFor(scopeKey) {
    try {
      return safeGeneration(generationOf(scopeKey))
    } catch {
      // A broken generation source must not make a home/profile binding look
      // newer; the conservative value is 0. Profile-global checks then compare
      // the persisted value against 0 (never a false stale conflict).
      return 0
    }
  }

  function bindingKeyFor(row, provider, platform) {
    try {
      const key = launch.bindingKeyOf(row, { provider, platform })
      if (typeof key !== 'string' || key === '') throw invalid('invalid account binding key')
      return key
    } catch (error) {
      if (error instanceof AccountError) throw error
      throw conflict('account binding could not be verified')
    }
  }

  /** The one authoritative physical scope: WP08 accountPaths(...), never WP07. */
  function scopeFor({ provider, account, mode, route, session }) {
    const env = session.env
    const platform = session.platform
    let resolved
    try {
      resolved = accountPaths({
        provider,
        account: account ?? null,
        mode,
        route,
        env,
        platform,
        paths: session.paths,
        config: session.config,
        homeDir: session.homeDir,
      })
    } catch (error) {
      if (error instanceof AccountError) throw error
      throw conflict('account store scope could not be resolved')
    }
    // Both values are intentional: `scopeRoots` is what WP08 used to derive the
    // key, and only its `scopeKey` is ever returned or leased.
    const { scopeKey, scopeRoots } = resolved
    if (typeof scopeKey !== 'string' || scopeKey === '' || !isPlainObject(scopeRoots)) {
      throw conflict('account store scope could not be resolved')
    }
    return scopeKey
  }

  function sessionContext(input) {
    const env = input.baseEnv ?? input.env ?? defaultEnv
    if (!isPlainObject(env)) throw invalid('session binding environment must be an object')
    const platform = input.platform ?? defaultPlatform
    if (typeof platform !== 'string' || platform === '') throw invalid('invalid account platform')
    if (input.paths !== undefined && input.paths !== null && !isPlainObject(input.paths)) {
      throw invalid('trusted account paths must be an object')
    }
    if (input.config !== undefined && input.config !== null && !isPlainObject(input.config)) {
      throw invalid('account config must be an object')
    }
    return {
      env,
      platform,
      paths: input.paths ?? defaultPaths,
      config: input.config ?? defaultConfig,
      homeDir: input.homeDir ?? defaultHomeDir,
    }
  }

  /**
   * True for a durable ref that already names a CLI session but has no
   * accountBinding: an old conversation from before managed selection existed.
   * D.4 requires a new managed selection to refuse such a ref rather than
   * attaching it to another store.
   */
  function hasLegacyCliSession(ref) {
    return Boolean(ref) &&
      typeof ref === 'object' &&
      (ref.accountBinding === undefined || ref.accountBinding === null) &&
      typeof ref.cliSessionId === 'string' &&
      ref.cliSessionId !== ''
  }

  function legacyBinding({ provider, route, session, source, warning }) {    let scopeKey
    try {
      scopeKey = scopeFor({ provider, account: null, mode: 'legacy', route, session })
    } catch (error) {
      const code = error instanceof AccountError ? error.code : ERROR_CODES.CONFLICT
      return conflictBinding({
        source: source === 'selection' ? 'selection' : 'legacy',
        bindingKey: `legacy:${provider}`,
        code,
        message: 'the legacy account store scope could not be resolved',
      })
    }
    return remember({
      kind: 'legacy',
      source: source ?? 'legacy',
      accountId: null,
      bindingKey: `legacy:${provider}`,
      scopeKey,
      generation: generationFor(scopeKey),
      proof: 'legacy',
      warning,
    }, session.platform)
  }

  function resolveSelection({ provider, row, route, session, legacyRef }) {
    const proof = proofFor(row)
    if (proof === null || proof === 'legacy') {
      return legacyBinding({ provider, route, session, source: 'selection' })
    }
    if (legacyRef) {
      return conflictBinding({
        accountId: null,
        bindingKey: `legacy:${provider}`,
        source: 'selection',
        code: ERROR_CODES.CONFLICT,
        message: 'start a new conversation to use the selected account',
      })
    }
    let bindingKey
    let scopeKey
    try {
      bindingKey = bindingKeyFor(row, provider, session.platform)
      scopeKey = scopeFor({ provider, account: row, mode: 'managed', route, session })
    } catch (error) {
      const code = error instanceof AccountError ? error.code : ERROR_CODES.CONFLICT
      return conflictBinding({
        accountId: row.id,
        bindingKey: '',
        source: 'selection',
        code,
        message: 'the selected account store could not be verified',
      })
    }
    return remember({
      kind: 'selection',
      source: 'selection',
      accountId: row.id,
      bindingKey,
      scopeKey,
      generation: generationFor(scopeKey),
      proof,
    }, session.platform)
  }

  function resolvePersisted({ provider, persisted, route, session }) {
    if (!validatePersisted(persisted)) {
      return conflictBinding({
        accountId: typeof persisted?.accountId === 'string' ? persisted.accountId : null,
        bindingKey: typeof persisted?.bindingKey === 'string' ? persisted.bindingKey : '',
        code: ERROR_CODES.INVALID_INPUT,
        message: 'the persisted account binding is invalid',
      })
    }
    const accountId = persisted.accountId
    const source = 'session'
    if (registryIsDegraded(registry)) {
      return conflictBinding({
        accountId,
        bindingKey: persisted.bindingKey,
        source,
        code: ERROR_CODES.REGISTRY_DEGRADED,
        message: 'the account registry is degraded',
      })
    }
    if (accountId === null) {
      // Per clarification §5, legacy bindings are never persisted. A hand-edited
      // legacy record fails closed rather than pretending to be managed.
      return conflictBinding({
        accountId: null,
        bindingKey: persisted.bindingKey,
        source,
        code: ERROR_CODES.INVALID_INPUT,
        message: 'a legacy binding must not be persisted',
      })
    }
    let row
    try {
      row = registry.get(accountId)
    } catch {
      return conflictBinding({
        accountId,
        bindingKey: persisted.bindingKey,
        source,
        code: ERROR_CODES.REGISTRY_DEGRADED,
        message: 'the account registry is unreadable',
      })
    }
    if (!row || row.provider !== provider) {
      return conflictBinding({
        accountId,
        bindingKey: persisted.bindingKey,
        source,
        code: ERROR_CODES.CONFLICT,
        message: 'the bound account is no longer available',
      })
    }
    const proof = proofFor(row)
    if (proof === null || proof === 'legacy') {
      return conflictBinding({
        accountId,
        bindingKey: persisted.bindingKey,
        source,
        code: ERROR_CODES.CONFLICT,
        message: 'the bound account is no longer a managed account',
      })
    }
    let bindingKey
    let scopeKey
    try {
      bindingKey = bindingKeyFor(row, provider, session.platform)
    } catch (error) {
      const code = error instanceof AccountError ? error.code : ERROR_CODES.CONFLICT
      return conflictBinding({
        accountId,
        bindingKey: persisted.bindingKey,
        source,
        code,
        message: 'the bound account identity could not be verified',
      })
    }
    if (bindingKey !== persisted.bindingKey) {
      return conflictBinding({
        accountId,
        bindingKey: persisted.bindingKey,
        source,
        code: ERROR_CODES.CONFLICT,
        message: 'the bound account identity changed',
      })
    }
    try {
      scopeKey = scopeFor({ provider, account: row, mode: 'managed', route, session })
    } catch (error) {
      const code = error instanceof AccountError ? error.code : ERROR_CODES.CONFLICT
      return conflictBinding({
        accountId,
        bindingKey,
        source,
        code,
        message: 'the bound account store could not be verified',
      })
    }
    const generation = generationFor(scopeKey)
    if (isProfileGlobal(provider) && persisted.generation < generation) {
      return conflictBinding({
        accountId,
        bindingKey,
        source,
        code: ERROR_CODES.CONFLICT,
        message: 'the bound account store generation changed',
      })
    }
    return remember({
      kind: 'bound',
      source,
      accountId,
      bindingKey,
      scopeKey,
      generation,
      proof,
    }, session.platform)
  }

  /**
   * Resolve one session/provider binding without side effects.
   *
   * @param {{dshSessionId:string, provider:string, route?:object|string, selection?:string|null,
   *          env?:object, baseEnv?:object, platform?:string, paths?:object, config?:object, homeDir?:string}} input
   */
  function resolve(input = {}) {
    if (!isPlainObject(input)) throw invalid('session binding input must be an object')
    const dshSessionId = requireSessionId(input.dshSessionId)
    const provider = requireProvider(input.provider)
    const session = sessionContext(input)

    let ref
    try {
      ref = sessionMap.get(dshSessionId, provider)
    } catch {
      return conflictBinding({
        code: ERROR_CODES.CONFLICT,
        message: 'the session binding store is unreadable',
      })
    }
    const persisted = ref?.accountBinding
    if (persisted !== undefined && persisted !== null) {
      return resolvePersisted({ provider, persisted, route: input.route, session })
    }

    if (registryIsDegraded(registry)) {
      return legacyBinding({
        provider,
        route: input.route,
        session,
        source: 'legacy',
        warning: {
          code: ERROR_CODES.REGISTRY_DEGRADED,
          message: 'the account registry is degraded; using the host default',
        },
      })
    }

    let selection
    if (input.selection !== undefined) {
      selection = input.selection
    } else {
      try {
        selection = registry.selection(provider)
      } catch {
        return legacyBinding({
          provider,
          route: input.route,
          session,
          source: 'legacy',
          warning: {
            code: ERROR_CODES.REGISTRY_DEGRADED,
            message: 'the account registry is unreadable; using the host default',
          },
        })
      }
    }
    if (selection === undefined || selection === null || selection === '') {
      return legacyBinding({ provider, route: input.route, session, source: 'legacy' })
    }
    if (typeof selection !== 'string') throw invalid('invalid account selection')
    if (selection === `${provider}:default`) {
      return legacyBinding({ provider, route: input.route, session, source: 'selection' })
    }

    let row
    try {
      row = registry.get(selection)
    } catch {
      return legacyBinding({
        provider,
        route: input.route,
        session,
        source: 'selection',
        warning: {
          code: ERROR_CODES.REGISTRY_DEGRADED,
          message: 'the account registry is unreadable; using the host default',
        },
      })
    }
    if (!row || row.provider !== provider) {
      return legacyBinding({
        provider,
        route: input.route,
        session,
        source: 'selection',
        warning: {
          code: ERROR_CODES.CONFLICT,
          message: 'the selected account is no longer available; using the host default',
        },
      })
    }
    return resolveSelection({
      provider,
      row,
      route: input.route,
      session,
      legacyRef: hasLegacyCliSession(ref),
    })
  }

  function requireResolved(resolved, provider) {
    if (!isPlainObject(resolved)) throw invalid('a resolved account binding is required')
    if (!RESOLVED_KINDS.includes(resolved.kind)) throw invalid('invalid resolved binding kind')
    if (!SOURCES.includes(resolved.source)) throw invalid('invalid resolved binding source')
    if (!PROOFS.includes(resolved.proof)) throw invalid('invalid resolved binding proof')
    if (typeof resolved.bindingKey !== 'string') {
      throw invalid('invalid resolved binding key')
    }
    if (resolved.kind !== 'conflict' && resolved.bindingKey === '') {
      throw invalid('a non-conflict binding needs a binding key')
    }
    if (typeof resolved.scopeKey !== 'string') throw invalid('invalid resolved binding scope')
    if (!Number.isSafeInteger(resolved.generation) || resolved.generation < 0) {
      throw invalid('invalid resolved binding generation')
    }
    if (!(typeof resolved.accountId === 'string' && resolved.accountId !== '') && resolved.accountId !== null) {
      throw invalid('invalid resolved account id')
    }
    if (resolved.kind !== 'conflict' && resolved.scopeKey === '') {
      throw invalid('a non-conflict binding needs a physical scope')
    }
    if (resolved.kind === 'legacy' && resolved.bindingKey !== `legacy:${provider}`) {
      throw invalid('invalid legacy binding key')
    }
    return resolved
  }

  function accountErrorFrom(resolved, fallback) {
    const code = resolved.error?.code
    const message = resolved.error?.message
    if (code === ERROR_CODES.CONFLICT || code === ERROR_CODES.REGISTRY_DEGRADED ||
      code === ERROR_CODES.INVALID_INPUT) {
      return new AccountError(code, typeof message === 'string' ? message : fallback)
    }
    return conflict(fallback)
  }

  /** Re-verify a resolved row that may have changed between resolve and use. */
  function verifyResolved(resolved, provider, platform = defaultPlatform) {
    if (resolved.kind === 'conflict') throw accountErrorFrom(resolved, 'account binding conflict')
    if (resolved.kind === 'legacy') {
      if (resolved.accountId !== null) throw invalid('a legacy binding has no account')
      return
    }
    if (registryIsDegraded(registry)) throw degraded('the account registry is degraded')
    let row
    try {
      row = registry.get(resolved.accountId)
    } catch {
      throw degraded('the account registry is unreadable')
    }
    if (!row || row.provider !== provider) throw conflict('the bound account is no longer available')
    const bindingKey = bindingKeyFor(row, provider, platform)
    if (bindingKey !== resolved.bindingKey) throw conflict('the bound account identity changed')
    if (isProfileGlobal(provider) && resolved.generation < generationFor(resolved.scopeKey)) {
      throw conflict('the bound account store generation changed')
    }
  }

  /**
   * Persist the durable binding snapshot. Legacy/conflict results never write.
   *
   * @param {{dshSessionId:string, provider:string, resolved:object, ref?:object, replace?:boolean}} input
   */
  async function commit(input = {}) {
    if (!isPlainObject(input)) throw invalid('session binding input must be an object')
    const dshSessionId = requireSessionId(input.dshSessionId)
    const provider = requireProvider(input.provider)
    const resolved = requireResolved(input.resolved, provider)
    const platform = platformOf(resolved)
    if (disposed) throw conflict('session bindings are disposed')
    if (resolved.kind === 'conflict') throw accountErrorFrom(resolved, 'account binding conflict')
    if (resolved.kind === 'legacy') return remember(resolved, platform)

    if (input.ref !== undefined && !isPlainObject(input.ref)) {
      throw invalid('session ref must be an object')
    }
    if (input.ref) {
      if (input.ref.dshSessionId !== undefined && input.ref.dshSessionId !== dshSessionId) {
        throw invalid('session ref belongs to another session')
      }
      if (input.ref.provider !== undefined && input.ref.provider !== provider) {
        throw invalid('session ref belongs to another provider')
      }
    }

    if (registryIsDegraded(registry)) throw degraded('the account registry is degraded')
    let row
    try {
      row = registry.get(resolved.accountId)
    } catch {
      throw degraded('the account registry is unreadable')
    }
    if (!row || row.provider !== provider) throw conflict('the bound account is no longer available')
    const bindingKey = bindingKeyFor(row, provider, platform)
    if (bindingKey !== resolved.bindingKey) throw conflict('the bound account identity changed')
    if (isProfileGlobal(provider) && resolved.generation < generationFor(resolved.scopeKey)) {
      throw conflict('the bound account store generation changed')
    }

    let current
    try {
      current = sessionMap.get(dshSessionId, provider)
    } catch {
      throw conflict('the session binding store is unreadable')
    }
    if (
      hasLegacyCliSession(current) ||
      (current === undefined && hasLegacyCliSession(input.ref))
    ) {
      throw conflict('start a new conversation to use the selected account')
    }
    const currentBinding = current?.accountBinding
    if (currentBinding !== undefined && currentBinding !== null) {
      if (!validatePersisted(currentBinding)) {
        throw invalid('the persisted account binding is invalid')
      }
      const sameBinding = currentBinding.bindingKey === bindingKey &&
        currentBinding.accountId === row.id
      if (!sameBinding && input.replace !== true && resolved.replace !== true) {
        throw conflict('a different account is already bound to this session')
      }
    }

    const proof = proofFor(row)
    if (proof === null || proof === 'legacy') throw conflict('the selected account is not managed')
    const binding = {
      accountId: row.id,
      bindingKey,
      generation: resolved.generation,
      proof,
    }
    const unchanged = currentBinding !== undefined &&
      currentBinding !== null &&
      currentBinding.accountId === binding.accountId &&
      currentBinding.bindingKey === binding.bindingKey &&
      currentBinding.generation === binding.generation &&
      currentBinding.proof === binding.proof
    if (unchanged) return remember({ ...resolved, accountId: row.id, bindingKey, proof }, platform)

    const base = isPlainObject(input.ref) ? { ...input.ref } : { ...(current ?? {}) }
    const nextRef = {
      ...base,
      dshSessionId,
      provider,
      accountBinding: binding,
    }
    try {
      // Prefer the leased commit path when the map provides it (addendum B6).
      // A plain/fake map still gets the legacy set surface; awaiting undefined
      // keeps the same semantics for callers.
      if (typeof sessionMap.commit === 'function') {
        await sessionMap.commit(nextRef, {
          accountBinding: binding,
          replace: input.replace === true || resolved.replace === true,
        })
      } else {
        await sessionMap.set(nextRef)
      }
    } catch {
      throw conflict('the session binding could not be persisted')
    }
    return remember({
      ...resolved,
      accountId: row.id,
      bindingKey,
      generation: binding.generation,
      proof,
    }, platform)
  }

  function releaseRecord(record) {
    if (record.releasePromise) return record.releasePromise
    record.released = true
    active.delete(record)
    record.releasePromise = (async () => {
      try {
        await stores.release(record.storeLease)
      } catch (error) {
        warn(logger, 'accounts: session lease release failed')
        throw error instanceof AccountError
          ? error
          : new AccountError(ERROR_CODES.CONFLICT, 'session lease release failed', { cause: error })
      } finally {
        record.ownController?.abort()
        record.ownController = null
      }
    })()
    return record.releasePromise
  }

  /**
   * Take the physical store-use lease and count one active process use.
   *
   * @param {{dshSessionId:string, provider:string, resolved:object, metadata?:object}} input
   */
  async function acquire(input = {}) {
    if (!isPlainObject(input)) throw invalid('session binding input must be an object')
    const dshSessionId = requireSessionId(input.dshSessionId)
    const provider = requireProvider(input.provider)
    const resolved = requireResolved(input.resolved, provider)
    if (disposed) throw conflict('session bindings are disposed')
    verifyResolved(resolved, provider, platformOf(resolved))
    if (input.metadata !== undefined && input.metadata !== null && !isPlainObject(input.metadata)) {
      throw invalid('session lease metadata must be an object')
    }
    const metadata = input.metadata ?? {}
    if (metadata.signal !== undefined && metadata.signal !== null && !isAbortSignal(metadata.signal)) {
      throw invalid('session lease signal must be an AbortSignal')
    }
    if (active.size + pendingLeases >= maxActive) {
      throw conflict('too many active account uses')
    }

    pendingLeases += 1
    let storeLease
    try {
      storeLease = await stores.acquire(resolved.scopeKey, {
        ...metadata,
        mode: 'use',
        provider,
        bindingKey: resolved.bindingKey,
      })
    } catch (error) {
      pendingLeases -= 1
      throw error instanceof AccountError
        ? error
        : new AccountError(ERROR_CODES.CONFLICT, 'account store lease failed', { cause: error })
    }
    pendingLeases -= 1
    if (disposed) {
      try {
        await stores.release(storeLease)
      } catch {
        // The manager is already terminal; a failed release cannot be re-queued.
      }
      throw conflict('session bindings are disposed')
    }

    const ownController = isAbortSignal(storeLease?.signal) || isAbortSignal(metadata.signal)
      ? null
      : new AbortController()
    const signal = isAbortSignal(storeLease?.signal)
      ? storeLease.signal
      : isAbortSignal(metadata.signal)
        ? metadata.signal
        : ownController.signal
    const record = {
      sessionId: dshSessionId,
      provider,
      accountId: resolved.accountId,
      bindingKey: resolved.bindingKey,
      scopeKey: resolved.scopeKey,
      generation: resolved.generation,
      proof: resolved.proof,
      storeLease,
      ownController,
      released: false,
      releasePromise: null,
    }
    active.add(record)

    const lease = {
      accountId: record.accountId,
      bindingKey: record.bindingKey,
      scopeKey: record.scopeKey,
      generation: record.generation,
      proof: record.proof,
      signal,
      release: () => releaseRecord(record),
    }
    return Object.freeze(lease)
  }

  /**
   * Count active process uses, optionally narrowed by physical/binding identity.
   *
   * @param {{scopeKey?:string, bindingKey?:string}} [filter]
   */
  function countActive(filter = {}) {
    if (filter === undefined || filter === null) filter = {}
    if (!isPlainObject(filter)) throw invalid('active-use filter must be an object')
    if (filter.scopeKey !== undefined && (typeof filter.scopeKey !== 'string' || filter.scopeKey === '')) {
      throw invalid('active-use scope filter must be a non-empty string')
    }
    if (filter.bindingKey !== undefined &&
      (typeof filter.bindingKey !== 'string' || filter.bindingKey === '')) {
      throw invalid('active-use binding filter must be a non-empty string')
    }
    let count = 0
    for (const record of active) {
      if (filter.scopeKey !== undefined && record.scopeKey !== filter.scopeKey) continue
      if (filter.bindingKey !== undefined && record.bindingKey !== filter.bindingKey) continue
      count += 1
    }
    return count
  }

  /**
   * Group active process uses by physical account identity.
   *
   * @param {{provider?:string}} [filter]
   */
  function listInUse(filter = {}) {
    if (filter === undefined || filter === null) filter = {}
    if (!isPlainObject(filter)) throw invalid('in-use filter must be an object')
    if (filter.provider !== undefined) requireProvider(filter.provider)
    const grouped = new Map()
    for (const record of active) {
      if (filter.provider !== undefined && record.provider !== filter.provider) continue
      const key = [
        record.provider,
        record.accountId ?? '',
        record.bindingKey,
        record.scopeKey,
      ].join('\u0000')
      const entry = grouped.get(key)
      if (entry) entry.count += 1
      else {
        grouped.set(key, {
          provider: record.provider,
          accountId: record.accountId,
          bindingKey: record.bindingKey,
          scopeKey: record.scopeKey,
          count: 1,
        })
      }
    }
    return [...grouped.values()].sort((left, right) => {
      if (left.provider !== right.provider) return left.provider < right.provider ? -1 : 1
      const leftId = left.accountId ?? ''
      const rightId = right.accountId ?? ''
      if (leftId !== rightId) return leftId < rightId ? -1 : 1
      if (left.bindingKey !== right.bindingKey) return left.bindingKey < right.bindingKey ? -1 : 1
      return left.scopeKey < right.scopeKey ? -1 : left.scopeKey > right.scopeKey ? 1 : 0
    })
  }

  /**
   * Release one logical session: its active uses and its durable bindings.
   * Call this only for a genuine session deletion, never a transport restart.
   *
   * @param {string} dshSessionId
   */
  async function releaseSession(dshSessionId) {
    const id = requireSessionId(dshSessionId)
    const leases = [...active].filter((record) => record.sessionId === id)
    await Promise.allSettled(leases.map((record) => releaseRecord(record)))
    try {
      await sessionMap.removeForSession(id)
    } catch {
      throw conflict('the session bindings could not be released')
    }
    return { released: leases.length }
  }

  /** Release every active use; sticky bindings are durable and stay intact. */
  function dispose() {
    if (disposePromise) return disposePromise
    disposed = true
    const records = [...active]
    active.clear()
    disposePromise = Promise.allSettled(records.map((record) => releaseRecord(record))).then(() => {})
    return disposePromise
  }

  return Object.freeze({
    resolve,
    commit,
    releaseSession,
    acquire,
    countActive,
    listInUse,
    dispose,
  })
}

/** Private, contract-only helpers for the suite. */
export const __test = Object.freeze({
  PERSISTED_FIELDS,
  DEFAULT_MAX_ACTIVE_LEASES,
})
