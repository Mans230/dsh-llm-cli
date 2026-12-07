/**
 * Managed OpenCode provider host.
 *
 * A live private server is optional. This wrapper acquires one lazily (menu
 * load or an actual command), reuses the same lease for catalog, session and
 * dispatch work, and falls back to the shipped static menu when startup or a
 * catalog read fails. The provider stays registered; only commands that need
 * the server are refused, with a sanitized catalog-only reason.
 */
import {
  OPENCODE_BUILTIN_NAMES,
  OPENCODE_TUI_SNAPSHOT,
  agentCwd,
  createCatalogState,
  createOpencodeBridge,
  dshSessionIdFromAgent,
} from './providers/opencode.js'
import { normalizeOpencodeScope } from './opencode-server.js'

function normalizeCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return ''
  let value = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  if (/^[A-Za-z]:\//.test(value) || value.startsWith('//')) value = value.toLowerCase()
  return value
}

function serverBaseUrl(server) {
  const value = server?.baseUrl ?? server?.url ?? server?.serverUrl ?? server?.origin
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function serverPort(server) {
  if (Number.isInteger(server?.port) && server.port > 0) return server.port
  try {
    const parsed = new URL(serverBaseUrl(server))
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
    return Number.isInteger(port) && port > 0 ? port : undefined
  } catch {
    return undefined
  }
}

function sanitizeReason(error, secrets = []) {
  let text = error instanceof Error ? error.message : String(error ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) text = text.split(secret).join('<redacted>')
  }
  text = text.replace(/[\r\n\t]+/g, ' ')
    .replace(/\bserver password\s+\S+/gi, 'server password <redacted>')
    .replace(/\bauthorization\s*[:=]\s*\S+/gi, 'authorization <redacted>')
    .replace(/\b(?:basic|bearer)\s+[A-Za-z0-9+/=._~-]+/gi, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 0 ? text.slice(0, 300) : 'unknown server failure'
}

function fallbackState(version) {
  return createCatalogState({
    provider: 'opencode',
    advertised: OPENCODE_BUILTIN_NAMES.map((name) => ({ name })),
    tui: OPENCODE_TUI_SNAPSHOT,
    version,
  })
}

function catalogOnlyError(reason) {
  return new Error(`OpenCode server unavailable; catalog-only: ${reason}`)
}

const REASON_RETRY_COOLDOWN_MS = 2_000

/**
 * @param {object} options
 * @param {object} [options.manager] `createOpencodeServerManager(...)` result.
 * @param {object|Function} [options.server] configured borrowed (or owned) handle.
 * @param {boolean} [options.serverOwned] transfer a configured handle's lifecycle.
 * @param {boolean} [options.autoStart] start a manager-owned server lazily.
 * @param {string} [options.profileKey] profile/config identity for manager keys.
 * @param {object} [options.logger]
 * @param {object} [options.catalog] configured static catalog override.
 * @param {object} providerOptions passed through to `createOpencodeBridge`.
 * @returns {object} provider bridge with `dispose()`.
 */
export function createManagedOpencodeBridge(options = {}) {
  const {
    manager,
    server: configuredServer,
    serverOwned = false,
    autoStart = true,
    profileKey = '',
    logger,
    catalog: configuredCatalog,
    scope: configuredScopeOption,
    platform = process.platform,
    ...providerOptions
  } = options

  const configuredScope = normalizeOpencodeScope(configuredScopeOption, platform)
  const version = providerOptions.version
  const fallbackProviderState = configuredCatalog == null ? fallbackState(version) : undefined
  const fallback = configuredCatalog == null ? fallbackProviderState.catalog : configuredCatalog
  const inner = createOpencodeBridge({ ...providerOptions, catalog: fallback })

  /** key -> {leases: Map<lease, Set<reason>>}. */
  const holds = new Map()
  /** key -> latest successful live catalog state (supports refresh). */
  const states = new Map()
  /** key -> latest successful live catalog. */
  const catalogs = new Map()
  /** key -> sanitized reason the server/catalog is unavailable. */
  const reasons = new Map()
  /** key -> when that failure was recorded, for transient retry. */
  const reasonAt = new Map()
  let disposalPromise

  /** The store an operation expects; a borrowed handle's own scope wins later. */
  function scopeFor(input = {}) {
    return normalizeOpencodeScope(input.scope, platform)
      ?? normalizeOpencodeScope(input.context?.scope, platform)
      ?? normalizeOpencodeScope(input.launch?.paths, platform)
      ?? configuredScope
  }

  function generationFor(input = {}) {
    const value = input.generation
      ?? input.binding?.generation
      ?? input.context?.binding?.generation
      ?? input.context?.resolved?.generation
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  }

  function keyFor(input = {}) {
    const agent = input.agent
    const dsh = dshSessionIdFromAgent(agent) ?? input.dshSessionId ?? input.sessionId ?? ''
    const cwd = agentCwd(agent) ?? input.cwd ?? providerOptions.cwd ?? ''
    const scope = scopeFor(input)
    const scopeKey = scope?.scopeKey
      ?? (scope === undefined ? 'unverified' : `${scope.configRoot ?? ''}\u0000${scope.dataRoot ?? ''}`)
    return JSON.stringify([String(dsh), normalizeCwd(cwd), scopeKey])
  }

  function stateFor(key) {
    return states.get(key)?.catalog ?? catalogs.get(key) ?? fallback
  }

  function stateFromCatalog(catalog) {
    const commands = catalog?.commands
    if (!Array.isArray(commands) || commands.length === 0) return undefined
    const advertised = commands.filter((command) => command?.execution === 'protocol')
    if (advertised.length === 0) return undefined
    const tui = commands.filter((command) => command?.execution !== 'protocol')
    try {
      return createCatalogState({
        provider: 'opencode',
        sessionId: catalog.sessionId,
        advertised,
        tui,
        version: catalog.version,
      })
    } catch {
      return undefined
    }
  }

  function recordReason(key, reason) {
    reasons.set(key, reason)
    reasonAt.set(key, Date.now())
  }

  function clearReason(key) {
    reasons.delete(key)
    reasonAt.delete(key)
  }

  function blockedReason(key) {
    if (heldLease(key) !== undefined) return undefined
    const reason = reasons.get(key)
    if (reason === undefined) return undefined
    const at = reasonAt.get(key) ?? 0
    if (Date.now() - at < REASON_RETRY_COOLDOWN_MS) return reason
    // A transient startup failure should get another lazy attempt rather than
    // sticking the key as catalog-only for the life of the provider.
    clearReason(key)
    return undefined
  }

  function heldLease(key) {
    const entry = holds.get(key)
    if (entry === undefined) return undefined
    for (const lease of entry.leases.keys()) return lease
    return undefined
  }

  function hold(key, lease, reason) {
    let entry = holds.get(key)
    if (entry === undefined) {
      entry = { leases: new Map() }
      holds.set(key, entry)
    }
    let reasons = entry.leases.get(lease)
    if (reasons === undefined) {
      reasons = new Set()
      entry.leases.set(lease, reasons)
    }
    reasons.add(reason)
    return entry
  }

  async function releaseLeaseReason(key, lease, reason) {
    const entry = holds.get(key)
    if (entry === undefined) return
    const reasons = entry.leases.get(lease)
    if (reasons === undefined) return
    reasons.delete(reason)
    if (reasons.size > 0) return
    entry.leases.delete(lease)
    if (entry.leases.size === 0) holds.delete(key)
    await lease.release()
  }

  async function releaseReason(key, reason, lease) {
    const entry = holds.get(key)
    if (entry === undefined) return
    const leases = lease === undefined ? [...entry.leases.keys()] : [lease]
    let failure
    for (const candidate of leases) {
      try {
        await releaseLeaseReason(key, candidate, reason)
      } catch (error) {
        failure ??= error
      }
    }
    if (failure !== undefined) throw failure
  }

  async function discardLease(key, lease) {
    const entry = holds.get(key)
    if (entry !== undefined && entry.leases.has(lease)) {
      entry.leases.delete(lease)
      if (entry.leases.size === 0) holds.delete(key)
    }
    await lease.release()
  }

  async function resolveConfigured(input) {
    const source = configuredServer
    if (typeof source === 'function') return await source(input)
    return source
  }

  function localLease(handle, owned, scope) {
    let releasePromise
    const leaseScope = normalizeOpencodeScope(scope, platform)
      ?? normalizeOpencodeScope(handle?.scope, platform)
    return {
      baseUrl: serverBaseUrl(handle),
      port: serverPort(handle),
      password: typeof handle?.password === 'string' ? handle.password : undefined,
      token: typeof handle?.token === 'string' ? handle.token : undefined,
      version: typeof handle?.version === 'string' ? handle.version : undefined,
      ...(handle?.headers && typeof handle.headers === 'object' ? { headers: handle.headers } : {}),
      ...(leaseScope !== undefined ? { scope: leaseScope } : {}),
      ...(leaseScope?.scopeKey !== undefined ? { scopeKey: leaseScope.scopeKey } : {}),
      scopeVerified: leaseScope !== undefined,
      owned,
      release() {
        if (releasePromise !== undefined) return releasePromise
        const attempt = (async () => {
          if (!owned) return
          if (typeof handle.close === 'function') await handle.close()
          else if (typeof handle.stop === 'function') await handle.stop()
          else if (typeof handle.release === 'function') await handle.release()
          else throw new Error('owned OpenCode server handle has no close, stop, or release')
        })()
        releasePromise = attempt
        attempt.catch(() => {
          if (releasePromise === attempt) releasePromise = undefined
        })
        return attempt
      },
    }
  }

  async function leaseFor(input) {
    const key = keyFor(input)
    const existing = heldLease(key)
    if (existing !== undefined) return { key, lease: existing, acquired: false }

    const configured = await resolveConfigured(input)
    if (configured !== undefined && configured !== null) {
      const borrowedScope = normalizeOpencodeScope(configured.scope, platform)
        ?? configuredScope
      if (manager !== undefined && typeof manager.acquire === 'function') {
        return {
          key,
          lease: await manager.acquire({
            profileKey,
            cwd: agentCwd(input.agent) ?? input.cwd ?? providerOptions.cwd,
            dshSessionId: dshSessionIdFromAgent(input.agent) ?? input.dshSessionId,
            signal: input.signal,
            generation: generationFor(input),
            server: configured,
            owned: serverOwned,
            scope: borrowedScope,
          }),
          acquired: true,
        }
      }
      const baseUrl = serverBaseUrl(configured)
      if (baseUrl === undefined) throw new Error('configured OpenCode server has no base URL')
      return {
        key,
        lease: localLease(configured, serverOwned || configured.owned === true, borrowedScope),
        acquired: true,
      }
    }

    if (!autoStart) {
      throw new Error('managed server autostart is disabled')
    }
    if (manager === undefined || typeof manager.acquire !== 'function') {
      throw new Error('no managed OpenCode server is available')
    }
    return {
      key,
      lease: await manager.acquire({
        profileKey,
        cwd: agentCwd(input.agent) ?? input.cwd ?? providerOptions.cwd,
        dshSessionId: dshSessionIdFromAgent(input.agent) ?? input.dshSessionId,
        signal: input.signal,
        scope: scopeFor(input),
        generation: generationFor(input),
        ...(input.env !== undefined ? { env: input.env } : {}),
      }),
      acquired: true,
    }
  }

  function withServer(context, lease, extra = {}) {
    return {
      ...context,
      server: lease,
      baseUrl: lease.baseUrl,
      ...(typeof lease.password === 'string' && lease.password.length > 0
        ? { password: lease.password }
        : {}),
      ...(typeof lease.token === 'string' && lease.token.length > 0
        ? { token: lease.token }
        : {}),
      ...(typeof lease.version === 'string' && lease.version.length > 0
        ? { version: lease.version }
        : {}),
      ...(lease.headers && typeof lease.headers === 'object'
        ? { headers: lease.headers }
        : {}),
      ...extra,
    }
  }

  async function loadCatalog(provider, signal, context = {}) {
    const key = keyFor(context)
    // An explicit catalog/update is self-contained; no server is needed.
    if (context.catalog !== undefined || context.update !== undefined) {
      return inner.loadCatalog(provider, signal, context)
    }
    let lease
    let found
    try {
      found = await leaseFor({ ...context, signal })
      lease = found.lease
      const catalog = await inner.loadCatalog(provider, signal, withServer(context, lease))
      const state = stateFromCatalog(catalog)
      if (state !== undefined) states.set(key, state)
      else states.delete(key)
      catalogs.set(key, catalog)
      clearReason(key)
      hold(key, lease, 'catalog')
      return catalog
    } catch (error) {
      if (found?.acquired === true && lease !== undefined) {
        try {
          await discardLease(key, lease)
        } catch {
          /* the manager retains failed cleanup for dispose/retry */
        }
      }
      if (signal?.aborted === true) {
        // A caller cancellation is not a server failure for the next waiter.
        return stateFor(key)
      }
      const reason = sanitizeReason(error, [lease?.password])
      recordReason(key, reason)
      states.delete(key)
      catalogs.set(key, fallback)
      logger?.warn?.(`llm-cli: OpenCode server unavailable; catalog-only: ${reason}`)
      return fallback
    }
  }

  async function ensureSession(input = {}) {
    const key = keyFor(input)
    if (input.server !== undefined) {
      return inner.ensureSession({ ...input, catalog: stateFor(key) })
    }
    const blocked = blockedReason(key)
    if (blocked !== undefined) throw catalogOnlyError(blocked)
    let found
    try {
      found = await leaseFor(input)
    } catch (error) {
      if (input.signal?.aborted === true) throw error
      const reason = reasons.get(key) ?? sanitizeReason(error)
      recordReason(key, reason)
      throw catalogOnlyError(reason)
    }
    try {
      const ref = await inner.ensureSession({
        ...input,
        server: found.lease,
        catalog: stateFor(key),
      })
      hold(key, found.lease, 'session')
      return ref
    } catch (error) {
      if (found.acquired) await discardLease(key, found.lease)
      throw error
    }
  }

  async function runCommand(input = {}) {
    const key = keyFor(input)
    if (input.server !== undefined) {
      return inner.runCommand({ ...input, catalog: stateFor(key) })
    }
    const blocked = blockedReason(key)
    if (blocked !== undefined) throw catalogOnlyError(blocked)
    let found
    try {
      found = await leaseFor(input)
    } catch (error) {
      if (input.signal?.aborted === true) throw error
      const reason = reasons.get(key) ?? sanitizeReason(error)
      recordReason(key, reason)
      throw catalogOnlyError(reason)
    }
    if (found.acquired) hold(key, found.lease, 'command')
    try {
      return await inner.runCommand({
        ...input,
        server: found.lease,
        catalog: stateFor(key),
      })
    } finally {
      await releaseReason(key, 'command', found?.lease)
      await releaseReason(key, 'session', found?.lease)
    }
  }

  async function preflightCommand(input = {}) {
    const key = keyFor(input)
    try {
      return await inner.preflightCommand({ ...input, catalog: stateFor(key) })
    } catch (error) {
      // Keep the OpenCode-specific catalog-only prefix that distinguishes a
      // missing server/TUI runner from a generic command failure. The original
      // actionable reason stays in the message.
      if (
        error instanceof Error
        && !error.message.startsWith('OpenCode server/PTY not configured:')
        && /TUI-aware PTY runner|pty\.tui/.test(error.message)
      ) {
        const wrapped = new Error(`OpenCode server/PTY not configured: ${error.message}`)
        wrapped.cause = error
        throw wrapped
      }
      throw error
    }
  }

  function refreshCatalog({ dshSessionId, update } = {}) {
    const id = typeof dshSessionId === 'string' ? dshSessionId : ''
    let key
    for (const candidate of new Set([...states.keys(), ...catalogs.keys()])) {
      try {
        if (JSON.parse(candidate)[0] === id) {
          key = candidate
          break
        }
      } catch {
        /* ignore malformed non-host keys */
      }
    }
    const state = key === undefined ? undefined : states.get(key)
    if (state === undefined || typeof state.refreshFromUpdate !== 'function') {
      return inner.refreshCatalog({ dshSessionId, update })
    }
    const refreshed = state.refreshFromUpdate(update)
    catalogs.set(key, state.catalog ?? refreshed)
    clearReason(key)
    return state.catalog ?? refreshed
  }

  function generationOf(scope) {
    if (manager === undefined || typeof manager.generationOf !== 'function') return 0
    return manager.generationOf(scope ?? configuredScope)
  }

  async function invalidate(scope) {
    if (manager === undefined || typeof manager.invalidate !== 'function') {
      const error = new Error('OpenCode store switching is unavailable without a managed server')
      error.code = 'NOT_SUPPORTED'
      throw error
    }
    return manager.invalidate(scope ?? configuredScope)
  }

  function dispose() {
    if (disposalPromise !== undefined) return disposalPromise
    const run = (async () => {
      const entries = [...holds.entries()]
      const failures = []
      for (const [key, entry] of entries) {
        for (const lease of [...entry.leases.keys()]) {
          try {
            await lease.release()
            entry.leases.delete(lease)
          } catch (error) {
            // Keep the hold so a later dispose() retries the same close.
            failures.push(error)
          }
        }
        if (entry.leases.size === 0) holds.delete(key)
      }
      if (manager !== undefined && typeof manager.dispose === 'function') {
        try {
          await manager.dispose()
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length > 0) {
        const error = new Error(
          `OpenCode managed host disposal left ${failures.length} cleanup failure(s): `
          + failures.map((failure) => sanitizeReason(failure)).join('; '),
        )
        error.errors = failures
        throw error
      }
    })()
    const wrapped = run.catch((error) => {
      disposalPromise = undefined
      throw error
    })
    disposalPromise = wrapped
    return disposalPromise
  }

  return {
    provider: inner.provider,
    catalogScope: inner.catalogScope,
    catalogKey: inner.catalogKey,
    loadCatalog,
    ensureSession,
    runCommand,
    preflightCommand,
    refreshCatalog,
    invalidate,
    generationOf,
    dispose,
  }
}
