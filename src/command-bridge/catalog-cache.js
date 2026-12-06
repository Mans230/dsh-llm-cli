/**
 * In-memory command catalog cache.
 *
 * Catalogs can require spawning a CLI, so they are cached per key for a
 * bounded TTL. Reads are single-flight: while one load for a key is pending
 * every other read joins it. Failures and aborts are never cached and always
 * free the in-flight slot, so the next read retries.
 *
 * The key is an opaque string. It is typically the provider name, but a
 * session-scoped catalog (see `catalog-key.js`) includes a session suffix, so
 * two sessions never share an entry.
 *
 * Loaders are invoked as `loader(key, signal)`. The signal handed to the loader
 * is an internal one; aborting the caller's signal aborts it and rejects the
 * shared read.
 */

function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(reason === undefined ? 'The operation was aborted' : String(reason))
  error.name = 'AbortError'
  return error
}

/**
 * @param {object} [options]
 * @param {number} [options.ttlMs] How long a loaded catalog stays fresh.
 * @param {() => number} [options.now] Clock, injectable for tests.
 * @returns {{
 *   get(key: string, loader: (key: string, signal: AbortSignal) => Promise<object>, signal?: AbortSignal): Promise<object>,
 *   invalidate(key: string): void,
 *   clear(): void,
 * }}
 */
export function createCatalogCache({ ttlMs = 300_000, now = Date.now } = {}) {
  /** @type {Map<string, { catalog: object, at: number }>} */
  const entries = new Map()
  /** @type {Map<string, { promise: Promise<object>, controller: AbortController }>} */
  const inflight = new Map()

  function fresh(entry) {
    return entry !== undefined && now() - entry.at < ttlMs
  }

  function get(key, loader, signal) {
    const cached = entries.get(key)
    if (fresh(cached)) return Promise.resolve(cached.catalog)

    const pending = inflight.get(key)
    if (pending) return pending.promise

    if (signal?.aborted) return Promise.reject(abortError(signal))

    const controller = new AbortController()
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    const entry = { promise, controller, done: false }
    inflight.set(key, entry)

    const finish = () => {
      if (inflight.get(key) === entry) inflight.delete(key)
      if (signal) signal.removeEventListener('abort', onAbort)
      entry.done = true
    }

    const onAbort = () => {
      if (entry.done) return
      const error = abortError(signal)
      controller.abort(error)
      finish()
      reject(error)
    }

    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    let result
    try {
      result = entry.done ? undefined : loader(key, controller.signal)
    } catch (error) {
      finish()
      reject(error)
      return promise
    }

    Promise.resolve(result).then(
      (catalog) => {
        if (entry.done) return
        if (inflight.get(key) === entry) {
          entries.set(key, { catalog, at: now() })
        }
        finish()
        resolve(catalog)
      },
      (error) => {
        if (entry.done) return
        finish()
        reject(error)
      },
    )

    return promise
  }

  function invalidate(key) {
    entries.delete(key)
    // Free the slot so the next read starts a fresh load. The current flight
    // still resolves for its callers, but it can no longer repopulate the cache
    // because it no longer owns the slot.
    inflight.delete(key)
  }

  function clear() {
    entries.clear()
    inflight.clear()
  }

  return { get, invalidate, clear }
}
