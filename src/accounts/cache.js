/**
 * Generation-aware account cache.
 *
 * Two jobs, deliberately kept together because they share one admission
 * decision:
 *
 * 1. A bounded TTL cache of projected account data, keyed by the physical
 *    store scope plus provider/operation/account/link. A hit is only fresh when
 *    the key, the caller's generation and the TTL all agree.
 * 2. Single-flight probe admission. Concurrent reads for one key share one
 *    loader; at most two loaders per provider and four host-wide run at once;
 *    excess work queues and can time out without spawning another probe.
 *
 * A waiter's `signal` detaches only that waiter. The shared loader is aborted
 * when the last waiter leaves or the cache is disposed. A loader result is
 * discarded when its scope generation changed while it was in flight, so an
 * old probe can never overwrite a newer mutation's state.
 *
 * Keys and logs are value-free: `accountsCacheKey` only accepts the five
 * non-secret identity fields, and log messages never include provider values,
 * paths, labels, credentials or loader error text.
 *
 * @typedef {Object} CacheResult
 * @property {*} value
 * @property {boolean} hit        // fresh cache hit
 * @property {boolean} shared     // joined an in-flight loader
 * @property {boolean} stale      // last-good value served after error/generation change
 * @property {number} checkedAt   // epoch ms of the value; 0 when never checked
 * @property {number} generation
 * @property {{code:string,message:string}} [error]
 */
import { AccountError, ERROR_CODES } from './types.js'

/** List/status outer TTL. */
export const DEFAULT_LIST_TTL_MS = 30_000
/** Per-account quota TTL (callers pass it as `ttlMs`). */
export const DEFAULT_QUOTA_TTL_MS = 60_000
/**
 * Minimum interval between real probes for one key. `force` bypasses the TTL
 * but not this cadence; the OpenCode active map keeps its own 5s TTL inside the
 * adapter as well.
 */
export const MIN_ACTIVE_FETCH_MS = 5_000

const KEY_PREFIX = 'acct:v1'
const KEY_SEPARATOR = '|'
const MAX_PART_LENGTH = Object.freeze({
  provider: 32,
  op: 32,
  scopeKey: 256,
  accountId: 256,
  linkId: 128,
})

function invalid(message) {
  return new AccountError(ERROR_CODES.INVALID_INPUT, message)
}

function cancelled(message, reason) {
  return new AccountError(ERROR_CODES.CANCELLED, message, reason === undefined ? {} : { cause: reason })
}

function timedOut(message) {
  return new AccountError(ERROR_CODES.TIMEOUT, message)
}

function encodePart(value) {
  try {
    return encodeURIComponent(value)
  } catch {
    throw invalid('accounts cache key contains an invalid string')
  }
}

function requirePart(value, name) {
  if (typeof value !== 'string' || value === '') {
    throw invalid(`accounts cache key needs a non-empty ${name}`)
  }
  if (value.length > MAX_PART_LENGTH[name]) {
    throw invalid(`accounts cache key ${name} is too long`)
  }
  return encodePart(value)
}

function optionalPart(value, name) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') throw invalid(`accounts cache key ${name} must be a string`)
  if (value.length > MAX_PART_LENGTH[name]) throw invalid(`accounts cache key ${name} is too long`)
  return encodePart(value)
}

/**
 * Pure stable key: JSON-free, delimiter-safe, no secret or PII.
 *
 * Only the five allowlisted identity fields are read; any additional property
 * on the input object is ignored, so a secret cannot enter the key by accident.
 * `accountId`/`linkId` absence is canonical (the same segment as an empty
 * string).
 *
 * @param {{provider?: string, op?: string, scopeKey?: string, accountId?: string|null, linkId?: string|null}} [identity]
 * @returns {string}
 */
export function accountsCacheKey(identity = {}) {
  const { provider, op, scopeKey, accountId, linkId } = identity ?? {}
  return [
    KEY_PREFIX,
    requirePart(provider, 'provider'),
    requirePart(op, 'op'),
    requirePart(scopeKey, 'scopeKey'),
    optionalPart(accountId, 'accountId'),
    optionalPart(linkId, 'linkId'),
  ].join(KEY_SEPARATOR)
}

/**
 * The physical scope a key was built for, when the key uses our format.
 * Unknown/custom keys return `undefined`; their in-flight results fall back to
 * a conservative global-generation check.
 */
function scopeOfKey(key) {
  if (typeof key !== 'string' || !key.startsWith(`${KEY_PREFIX}${KEY_SEPARATOR}`)) return undefined
  const parts = key.split(KEY_SEPARATOR)
  if (parts.length !== 6) return undefined
  try {
    return decodeURIComponent(parts[3])
  } catch {
    return undefined
  }
}

function normalizeError(error) {
  if (error instanceof AccountError) return error
  const name = error && typeof error === 'object' ? error.name : undefined
  if (name === 'AbortError') return cancelled('cache request aborted', error)
  if (name === 'TimeoutError') return timedOut('cache request timed out')
  return new AccountError(ERROR_CODES.SPAWN_FAILED, 'cache probe failed', { cause: error })
}

function safeError(error) {
  const normalized = normalizeError(error)
  return { code: normalized.code, message: normalized.message }
}

function numberOption(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function ttlOption(value, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback
  return value
}

function logDebug(logger, message) {
  try {
    logger?.debug?.(message)
  } catch {
    // A logger must never break a cache operation.
  }
}

function logWarn(logger, message) {
  try {
    logger?.warn?.(message)
  } catch {
    // A logger must never break a cache operation.
  }
}

/**
 * Create the account cache.
 *
 * Loaders are called as `loader(key, signal)` and may return a value or a
 * promise. Rejection preserves the typed `AccountError` code when the loader
 * supplied one; untyped failures become `SPAWN_FAILED` with a fixed message so
 * loader text (which may contain a secret) never reaches a caller or a log.
 *
 * @param {{
 *   now?: () => number,
 *   ttlMs?: number,
 *   maxEntries?: number,
 *   maxProbesPerProvider?: number,
 *   maxProbesHost?: number,
 *   queueTimeoutMs?: number,
 *   logger?: {debug?: (message: string) => void, warn?: (message: string) => void},
 * }} [options]
 */
export function createAccountsCache(options = {}) {
  const {
    now = Date.now,
    ttlMs = DEFAULT_LIST_TTL_MS,
    maxEntries = 128,
    maxProbesPerProvider = 2,
    maxProbesHost = 4,
    queueTimeoutMs = 12_000,
    logger,
  } = options ?? {}

  const clock = typeof now === 'function' ? now : Date.now
  const defaultTtl = ttlOption(ttlMs, DEFAULT_LIST_TTL_MS)
  const entryLimit = Math.max(0, Math.trunc(numberOption(maxEntries, 128)))
  const providerLimit = Math.max(1, Math.trunc(numberOption(maxProbesPerProvider, 2)))
  const hostLimit = Math.max(1, Math.trunc(numberOption(maxProbesHost, 4)))
  const queueLimit = Math.max(0, numberOption(queueTimeoutMs, 12_000))

  /** @type {Map<string, {value: *, checkedAt: number, storedAt: number, ttlMs: number, generation: number, provider: string, scope?: string}>} */
  const entries = new Map()
  /** Every unsettled flight, including detached/invalidated ones still consuming a probe slot. */
  const flights = new Set()
  /** The single joinable flight per key. Detached flights are removed from here but not from `flights`. */
  const inflightByKey = new Map()
  /** FIFO of flights waiting for a probe slot. */
  const queue = []
  /** scopeKey -> mutation generation. */
  const generations = new Map()
  /** provider -> running probe count. */
  const probesByProvider = new Map()
  let probesHost = 0
  let globalRevision = 0
  let disposed = false
  let pumping = false

  function currentGeneration(flight) {
    if (flight.scope !== undefined) return generations.get(flight.scope) ?? 0
    return flight.generation
  }

  function generationChanged(flight) {
    if (flight.scope !== undefined) {
      return (generations.get(flight.scope) ?? 0) !== flight.scopeGeneration
    }
    return globalRevision !== flight.globalRevision
  }

  function isFresh(entry, generation) {
    return entry.generation === generation && clock() - entry.storedAt < entry.ttlMs
  }

  function touchEntry(key, entry) {
    entries.delete(key)
    entries.set(key, entry)
  }

  function releaseProbe(flight) {
    if (!flight.counted) return
    flight.counted = false
    probesHost = Math.max(0, probesHost - 1)
    const remaining = (probesByProvider.get(flight.provider) ?? 0) - 1
    if (remaining > 0) probesByProvider.set(flight.provider, remaining)
    else probesByProvider.delete(flight.provider)
  }

  function storeEntry(flight, value) {
    if (entryLimit === 0) return undefined
    const checkedAt = clock()
    const entry = {
      value,
      checkedAt,
      storedAt: checkedAt,
      ttlMs: flight.ttlMs,
      generation: flight.generation,
      provider: flight.provider,
      scope: flight.scope,
    }
    entries.delete(flight.key)
    entries.set(flight.key, entry)
    while (entries.size > entryLimit) {
      const oldest = entries.keys().next().value
      entries.delete(oldest)
    }
    return entry
  }

  function canStart(provider) {
    return probesHost < hostLimit && (probesByProvider.get(provider) ?? 0) < providerLimit
  }

  function clearQueueTimer(waiter) {
    if (waiter.timer === null) return
    clearTimeout(waiter.timer)
    waiter.timer = null
  }

  function clearQueueTimers(flight) {
    for (const waiter of flight.waiters) clearQueueTimer(waiter)
  }

  function settleWaiter(waiter, outcome) {
    if (waiter.settled) return false
    waiter.settled = true
    clearQueueTimer(waiter)
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
    }
    waiter.flight.waiters.delete(waiter)
    if (outcome.error) waiter.reject(outcome.error)
    else waiter.resolve(outcome.result)
    return true
  }

  function staleResult(flight, lastGood, error) {
    return {
      value: lastGood ? lastGood.value : undefined,
      hit: false,
      shared: false,
      stale: true,
      checkedAt: lastGood ? lastGood.checkedAt : 0,
      generation: currentGeneration(flight),
      error,
    }
  }

  function conflictResult(waiter, flight, message) {
    return {
      value: undefined,
      hit: false,
      shared: waiter.shared,
      stale: true,
      checkedAt: 0,
      generation: currentGeneration(flight),
      error: { code: ERROR_CODES.CONFLICT, message },
    }
  }

  function removeFromQueue(flight) {
    const index = queue.indexOf(flight)
    if (index !== -1) queue.splice(index, 1)
  }

  /**
   * Remove a flight that never reached a loader. `mode` is `'conflict'` for an
   * invalidation/clear, or an `Error` for disposal. A flight with no waiters
   * (last waiter detached) passes `undefined` and simply disappears.
   */
  function discardQueuedFlight(flight, mode) {
    if (flight.done) return
    flight.done = true
    flight.state = 'settled'
    removeFromQueue(flight)
    flights.delete(flight)
    if (inflightByKey.get(flight.key) === flight) inflightByKey.delete(flight.key)
    const waiters = [...flight.waiters]
    for (const waiter of waiters) {
      if (waiter.settled) continue
      if (mode === 'conflict') {
        settleWaiter(waiter, {
          result: conflictResult(waiter, flight, 'cache entry was invalidated before the probe started'),
        })
      } else if (mode instanceof Error) {
        settleWaiter(waiter, { error: mode })
      } else {
        settleWaiter(waiter, { result: conflictResult(waiter, flight, 'cache entry was abandoned') })
      }
    }
  }

  function armQueueTimer(waiter) {
    waiter.timer = setTimeout(() => {
      waiter.timer = null
      detachWaiter(waiter, timedOut('cache probe queue timed out'))
    }, queueLimit)
  }

  /**
   * Detach one waiter. If it was the last one, the shared loader is cancelled
   * (running) or the queued flight is discarded. Sibling waiters keep both the
   * loader and its result.
   */
  function detachWaiter(waiter, error) {
    if (!settleWaiter(waiter, { error })) return
    const flight = waiter.flight
    if (flight.waiters.size > 0 || flight.done) return
    if (flight.state === 'queued') {
      discardQueuedFlight(flight, undefined)
      return
    }
    if (flight.state === 'running') {
      flight.orphaned = true
      if (inflightByKey.get(flight.key) === flight) inflightByKey.delete(flight.key)
      try {
        flight.controller?.abort(error)
      } catch {
        // The loader may already have completed; the abort is advisory.
      }
    }
  }

  function attachWaiter(flight, signal, shared) {
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        signal,
        onAbort: null,
        timer: null,
        settled: false,
        shared,
        flight,
      }
      flight.waiters.add(waiter)
      if (signal) {
        waiter.onAbort = () => detachWaiter(waiter, cancelled('cache request aborted', signal.reason))
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      if (flight.state === 'queued') armQueueTimer(waiter)
    })
  }

  function startFlight(flight) {
    if (flight.done) return
    flight.state = 'running'
    clearQueueTimers(flight)
    probesHost += 1
    probesByProvider.set(flight.provider, (probesByProvider.get(flight.provider) ?? 0) + 1)
    flight.counted = true
    const controller = new AbortController()
    flight.controller = controller

    let result
    try {
      result = flight.loader(flight.key, controller.signal)
    } catch (error) {
      settleFlight(flight, 'error', error)
      return
    }
    Promise.resolve(result).then(
      (value) => settleFlight(flight, 'value', value),
      (error) => settleFlight(flight, 'error', error),
    )
  }

  function settleFlight(flight, kind, payload) {
    if (flight.done) return
    flight.done = true
    flight.state = 'settled'
    releaseProbe(flight)
    flights.delete(flight)
    if (inflightByKey.get(flight.key) === flight) inflightByKey.delete(flight.key)

    const waiters = [...flight.waiters]
    const stale = flight.invalidated || flight.orphaned || generationChanged(flight)
    let result
    let rejection

    if (kind === 'value' && !stale) {
      const entry = storeEntry(flight, payload)
      result = {
        value: payload,
        hit: false,
        shared: false,
        stale: false,
        checkedAt: entry ? entry.checkedAt : clock(),
        generation: flight.generation,
      }
    } else if (kind === 'value') {
      logDebug(logger, 'accounts: cache result discarded after a generation change')
      // An invalidated flight must not fall back to an entry written after the
      // invalidation; only a genuine last-good from before the flight is safe.
      result = staleResult(flight, flight.invalidated ? undefined : entries.get(flight.key), {
        code: ERROR_CODES.CONFLICT,
        message: 'cache result was discarded after a generation change',
      })
    } else {
      const lastGood = flight.invalidated ? undefined : entries.get(flight.key)
      if (lastGood) {
        logWarn(logger, 'accounts: cache probe failed; serving last-good data')
        result = staleResult(flight, lastGood, safeError(payload))
      } else {
        logWarn(logger, 'accounts: cache probe failed')
        rejection = normalizeError(payload)
      }
    }

    for (const waiter of waiters) {
      if (waiter.settled) continue
      if (rejection) settleWaiter(waiter, { error: rejection })
      else settleWaiter(waiter, { result: { ...result, shared: waiter.shared } })
    }

    pumpQueue()
  }

  function pumpQueue() {
    if (disposed || pumping) return
    pumping = true
    try {
      let started = true
      while (started) {
        started = false
        for (let index = 0; index < queue.length; index += 1) {
          const flight = queue[index]
          if (flight.done) {
            queue.splice(index, 1)
            index -= 1
            continue
          }
          if (!canStart(flight.provider)) continue
          queue.splice(index, 1)
          startFlight(flight)
          started = true
          break
        }
      }
    } finally {
      pumping = false
    }
  }

  function createFlight({ key, provider, generation, loader, ttlMs: entryTtl }) {
    const scope = scopeOfKey(key)
    return {
      key,
      provider,
      generation,
      loader,
      ttlMs: entryTtl,
      scope,
      scopeGeneration: scope === undefined ? undefined : (generations.get(scope) ?? 0),
      globalRevision,
      state: 'queued',
      waiters: new Set(),
      controller: null,
      counted: false,
      done: false,
      invalidated: false,
      orphaned: false,
    }
  }

  function noteInvalidatedFlight(flight) {
    if (flight.state === 'queued') {
      discardQueuedFlight(flight, 'conflict')
      return
    }
    if (flight.state === 'running') {
      flight.invalidated = true
      if (inflightByKey.get(flight.key) === flight) inflightByKey.delete(flight.key)
    }
  }

  function matchesFlight(flight, filter) {
    if (filter.key !== undefined && flight.key !== filter.key) return false
    if (filter.prefix !== undefined && !flight.key.startsWith(filter.prefix)) return false
    if (filter.provider !== undefined && flight.provider !== filter.provider) return false
    if (filter.generation !== undefined && flight.generation !== filter.generation) return false
    return true
  }

  /**
   * Load one key. Concurrent calls for the same key share one loader.
   *
   * `generation` is the caller's freshness token, normally
   * `generationOf(scopeKey)`. A result only enters the cache when the scope
   * generation did not change while the loader ran.
   *
   * @param {{key: string, provider?: string, generation?: number, loader: (key: string, signal: AbortSignal) => *, ttlMs?: number, force?: boolean, signal?: AbortSignal}} request
   * @returns {Promise<CacheResult>}
   */
  function load(request = {}) {
    try {
      const {
        key: cacheKey,
        provider,
        generation = 0,
        loader,
        ttlMs: entryTtl,
        force = false,
        signal,
      } = request ?? {}

      if (disposed) return Promise.reject(cancelled('accounts cache is disposed'))
      if (typeof cacheKey !== 'string' || cacheKey === '') {
        return Promise.reject(invalid('cache key must be a non-empty string'))
      }
      if (typeof loader !== 'function') {
        return Promise.reject(invalid('cache loader must be a function'))
      }
      if (!Number.isSafeInteger(generation) || generation < 0) {
        return Promise.reject(invalid('cache generation must be a non-negative integer'))
      }
      const providerId = typeof provider === 'string' && provider !== '' ? provider : 'unknown'
      const entryTtlMs = ttlOption(entryTtl, defaultTtl)
      if (signal?.aborted) return Promise.reject(cancelled('cache request aborted', signal.reason))

      const stored = entries.get(cacheKey)
      if (!force && stored && isFresh(stored, generation)) {
        touchEntry(cacheKey, stored)
        return Promise.resolve({
          value: stored.value,
          hit: true,
          shared: false,
          stale: false,
          checkedAt: stored.checkedAt,
          generation: stored.generation,
        })
      }

      // `force` bypasses the TTL, but not the provider's active-fetch cadence.
      if (
        force &&
        stored &&
        stored.generation === generation &&
        clock() - stored.storedAt < MIN_ACTIVE_FETCH_MS
      ) {
        const fresh = isFresh(stored, generation)
        if (fresh) touchEntry(cacheKey, stored)
        return Promise.resolve({
          value: stored.value,
          hit: fresh,
          shared: false,
          stale: !fresh,
          checkedAt: stored.checkedAt,
          generation: stored.generation,
        })
      }

      const active = inflightByKey.get(cacheKey)
      if (active) return attachWaiter(active, signal, true)

      const flight = createFlight({
        key: cacheKey,
        provider: providerId,
        generation,
        loader,
        ttlMs: entryTtlMs,
      })
      flights.add(flight)
      inflightByKey.set(cacheKey, flight)

      if (canStart(providerId)) {
        flight.state = 'running'
        // Attach before invoking the loader so a synchronous loader throw still
        // has a waiter to settle.
        const promise = attachWaiter(flight, signal, false)
        startFlight(flight)
        return promise
      }

      flight.state = 'queued'
      const promise = attachWaiter(flight, signal, false)
      queue.push(flight)
      return promise
    } catch (error) {
      return Promise.reject(
        error instanceof AccountError
          ? error
          : new AccountError(ERROR_CODES.INVALID_INPUT, 'invalid cache request', { cause: error }),
      )
    }
  }

  /**
   * Read an entry without loading. `stale` is true when the entry expired or
   * belongs to a different generation; `generation` is the generation the value
   * actually belongs to, so a caller can tell last-good from current data.
   */
  function peek(request = {}) {
    const { key: cacheKey, generation = 0 } = request ?? {}
    if (typeof cacheKey !== 'string' || cacheKey === '') {
      throw invalid('cache key must be a non-empty string')
    }
    if (!Number.isSafeInteger(generation) || generation < 0) {
      throw invalid('cache generation must be a non-negative integer')
    }
    const entry = entries.get(cacheKey)
    if (!entry) return undefined
    const stale = entry.generation !== generation || clock() - entry.storedAt >= entry.ttlMs
    return {
      value: entry.value,
      checkedAt: entry.checkedAt,
      stale,
      generation: entry.generation,
    }
  }

  /**
   * Remove entries matching every supplied filter and discard matching
   * in-flight work so an old probe cannot repopulate the key. Returns the number
   * of stored entries removed.
   */
  function invalidate(filter = {}) {
    const { key: cacheKey, prefix, provider, generation } = filter ?? {}
    if (cacheKey !== undefined && (typeof cacheKey !== 'string' || cacheKey === '')) {
      throw invalid('cache key must be a non-empty string')
    }
    if (prefix !== undefined && (typeof prefix !== 'string' || prefix === '')) {
      throw invalid('cache key prefix must be a non-empty string')
    }
    if (provider !== undefined && (typeof provider !== 'string' || provider === '')) {
      throw invalid('cache provider must be a non-empty string')
    }
    if (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 0)) {
      throw invalid('cache generation must be a non-negative integer')
    }

    let removed = 0
    for (const [entryKey, entry] of entries) {
      if (cacheKey !== undefined && entryKey !== cacheKey) continue
      if (prefix !== undefined && !entryKey.startsWith(prefix)) continue
      if (provider !== undefined && entry.provider !== provider) continue
      if (generation !== undefined && entry.generation !== generation) continue
      entries.delete(entryKey)
      removed += 1
    }

    const match = { key: cacheKey, prefix, provider, generation }
    for (const flight of [...flights]) {
      if (matchesFlight(flight, match)) noteInvalidatedFlight(flight)
    }
    return removed
  }

  /** Advance a physical scope's mutation generation. Returns the new value. */
  function bumpGeneration(scope) {
    if (typeof scope !== 'string' || scope === '') {
      throw invalid('cache scope must be a non-empty string')
    }
    const next = (generations.get(scope) ?? 0) + 1
    generations.set(scope, next)
    globalRevision += 1
    return next
  }

  function generationOf(scope) {
    if (typeof scope !== 'string' || scope === '') return 0
    return generations.get(scope) ?? 0
  }

  function stats() {
    let waiters = 0
    for (const flight of flights) waiters += flight.waiters.size
    const byProvider = Object.fromEntries(
      [...probesByProvider].filter(([, count]) => count > 0),
    )
    return {
      entries: entries.size,
      inflight: flights.size,
      waiters,
      probesByProvider: byProvider,
      probesHost,
    }
  }

  /**
   * Drop cached data and stop it from being repopulated. Running probes are not
   * aborted (their callers may still be waiting); their results are discarded.
   * Use `dispose` for terminal shutdown.
   */
  function clear() {
    entries.clear()
    for (const flight of [...flights]) noteInvalidatedFlight(flight)
  }

  /** Abort all work, reject waiters, clear data and make the cache terminal. */
  function dispose() {
    if (disposed) return Promise.resolve()
    disposed = true
    const error = cancelled('accounts cache is disposed')
    for (const flight of [...flights]) {
      if (flight.state === 'queued') {
        discardQueuedFlight(flight, error)
        continue
      }
      if (flight.state !== 'running') continue
      flight.done = true
      flight.state = 'settled'
      releaseProbe(flight)
      flights.delete(flight)
      if (inflightByKey.get(flight.key) === flight) inflightByKey.delete(flight.key)
      for (const waiter of [...flight.waiters]) settleWaiter(waiter, { error })
      try {
        flight.controller?.abort(error)
      } catch {
        // The loader may already have completed.
      }
    }
    queue.length = 0
    entries.clear()
    probesByProvider.clear()
    probesHost = 0
    return Promise.resolve()
  }

  return {
    load,
    peek,
    invalidate,
    bumpGeneration,
    generationOf,
    stats,
    clear,
    dispose,
  }
}
