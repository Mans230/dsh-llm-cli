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
    ...providerOptions
  } = options

  const version = providerOptions.version
  const fallback = configuredCatalog ?? fallbackState(version).catalog
  const inner = createOpencodeBridge({ ...providerOptions, catalog: fallback })

  /** key -> {lease, reasons:Set<string>}. */
  const holds = new Map()
  /** key -> latest successful live catalog. */
  const catalogs = new Map()
  /** key -> sanitized reason the server/catalog is unavailable. */
  const reasons = new Map()
  let disposalPromise

  function keyFor(input = {}) {
    const agent = input.agent
    const dsh = dshSessionIdFromAgent(agent) ?? input.dshSessionId ?? input.sessionId ?? ''
    const cwd = agentCwd(agent) ?? input.cwd ?? providerOptions.cwd ?? ''
    return JSON.stringify([String(dsh), normalizeCwd(cwd)])
  }

  function stateFor(key) {
    return catalogs.get(key) ?? fallback
  }

  function heldLease(key) {
    return holds.get(key)?.lease
  }

  function hold(key, lease, reason) {
    let entry = holds.get(key)
    if (entry === undefined) {
      entry = { lease, reasons: new Set() }
      holds.set(key, entry)
    }
    entry.reasons.add(reason)
    return entry
  }

  async function releaseReason(key, reason) {
    const entry = holds.get(key)
    if (entry === undefined) return
    entry.reasons.delete(reason)
    if (entry.reasons.size > 0) return
    holds.delete(key)
    await entry.lease.release()
  }

  async function dropKey(key) {
    const entry = holds.get(key)
    if (entry === undefined) return
    holds.delete(key)
    await entry.lease.release()
  }

  async function discardLease(key, lease) {
    const entry = holds.get(key)
    if (entry !== undefined && entry.lease === lease) {
      await dropKey(key)
      return
    }
    await lease.release()
  }

  async function resolveConfigured(input) {
    const source = configuredServer
    if (typeof source === 'function') return await source(input)
    return source
  }

  function localLease(handle, owned) {
    let releasePromise
    return {
      baseUrl: serverBaseUrl(handle),
      port: serverPort(handle),
      password: typeof handle?.password === 'string' ? handle.password : undefined,
      token: typeof handle?.token === 'string' ? handle.token : undefined,
      version: typeof handle?.version === 'string' ? handle.version : undefined,
      owned,
      release() {
        if (releasePromise !== undefined) return releasePromise
        releasePromise = (async () => {
          if (!owned) return
          if (typeof handle.close === 'function') await handle.close()
          else if (typeof handle.stop === 'function') await handle.stop()
          else if (typeof handle.release === 'function') await handle.release()
        })()
        return releasePromise
      },
    }
  }

  async function leaseFor(input) {
    const key = keyFor(input)
    const existing = heldLease(key)
    if (existing !== undefined) return { key, lease: existing, acquired: false }

    const configured = await resolveConfigured(input)
    if (configured !== undefined && configured !== null) {
      if (manager !== undefined && typeof manager.acquire === 'function') {
        return {
          key,
          lease: await manager.acquire({
            profileKey,
            cwd: agentCwd(input.agent) ?? input.cwd ?? providerOptions.cwd,
            dshSessionId: dshSessionIdFromAgent(input.agent) ?? input.dshSessionId,
            signal: input.signal,
            server: configured,
            owned: serverOwned,
          }),
          acquired: true,
        }
      }
      const baseUrl = serverBaseUrl(configured)
      if (baseUrl === undefined) throw new Error('configured OpenCode server has no base URL')
      return { key, lease: localLease(configured, serverOwned || configured.owned === true), acquired: true }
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
    try {
      const found = await leaseFor({ ...context, signal })
      lease = found.lease
      const catalog = await inner.loadCatalog(provider, signal, withServer(context, lease))
      catalogs.set(key, catalog)
      reasons.delete(key)
      hold(key, lease, 'catalog')
      return catalog
    } catch (error) {
      if (lease !== undefined) await discardLease(key, lease)
      const reason = sanitizeReason(error, [lease?.password])
      reasons.set(key, reason)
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
    if (heldLease(key) === undefined && reasons.has(key)) {
      throw catalogOnlyError(reasons.get(key))
    }
    let found
    try {
      found = await leaseFor(input)
    } catch (error) {
      const reason = reasons.get(key) ?? sanitizeReason(error)
      reasons.set(key, reason)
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
    if (heldLease(key) === undefined && reasons.has(key)) {
      throw catalogOnlyError(reasons.get(key))
    }
    let found
    try {
      found = await leaseFor(input)
    } catch (error) {
      const reason = reasons.get(key) ?? sanitizeReason(error)
      reasons.set(key, reason)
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
      await releaseReason(key, 'command')
      await releaseReason(key, 'session')
    }
  }

  async function preflightCommand(input = {}) {
    const key = keyFor(input)
    return inner.preflightCommand({ ...input, catalog: stateFor(key) })
  }

  function dispose() {
    if (disposalPromise !== undefined) return disposalPromise
    disposalPromise = (async () => {
      const entries = [...holds.values()]
      holds.clear()
      await Promise.allSettled(entries.map((entry) => entry.lease.release()))
      if (manager !== undefined && typeof manager.dispose === 'function') {
        await manager.dispose()
      }
    })()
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
    refreshCatalog: inner.refreshCatalog,
    dispose,
  }
}
