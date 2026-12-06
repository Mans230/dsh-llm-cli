/**
 * Command catalog cache: catalogs are expensive to produce (they may spawn a
 * CLI), so a fresh entry must be reused, concurrent reads for one provider must
 * share a single load, and failures or aborts must never poison the cache.
 *
 * Time is injected so TTL expiry is deterministic; loaders return controllable
 * promises so single-flight and abort behaviour can be observed while a load is
 * still pending.
 */
import { assert, assertEqual } from './_assert.mjs'
import { createCatalogCache } from '../src/command-bridge/catalog-cache.js'

function deferred() {
  let resolve
  const promise = new Promise((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function catalog(provider, extra = {}) {
  return { provider, commands: [], fetchedAt: 1, version: '1.0.0', ...extra }
}

async function rejection(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('assertion failed: expected the promise to reject')
}

// --- a fresh hit is served without touching the loader ----------------------
{
  let clock = 1_000
  const cache = createCatalogCache({ ttlMs: 1_000, now: () => clock })
  let calls = 0
  const loader = async (provider) => {
    calls += 1
    return catalog(provider)
  }

  const first = await cache.get('omp', loader)
  assertEqual(calls, 1, 'a cold provider loads once')
  assertEqual(first.provider, 'omp', 'the loaded catalog is returned')

  clock += 999
  const second = await cache.get('omp', loader)
  assertEqual(calls, 1, 'a fresh hit does not call the loader')
  assert(first === second, 'a fresh hit returns the cached catalog object')
}

// --- an expired entry loads again -------------------------------------------
{
  let clock = 1_000
  const cache = createCatalogCache({ ttlMs: 1_000, now: () => clock })
  let calls = 0
  const loader = async (provider) => {
    calls += 1
    return catalog(provider, { version: `v${calls}` })
  }

  await cache.get('omp', loader)
  clock += 1_000
  const refreshed = await cache.get('omp', loader)
  assertEqual(calls, 2, 'an entry at the TTL boundary is refreshed')
  assertEqual(refreshed.version, 'v2', 'the refreshed catalog replaces the stale one')

  // The refreshed entry gets its own fresh window.
  clock += 999
  await cache.get('omp', loader)
  assertEqual(calls, 2, 'the refreshed entry is cached for a new TTL window')
}

// --- concurrent gets for one provider share a single loader promise ---------
{
  let clock = 1_000
  const cache = createCatalogCache({ ttlMs: 1_000, now: () => clock })
  const gate = deferred()
  let calls = 0
  const loader = (provider) => {
    calls += 1
    assertEqual(provider, 'hermes', 'the loader receives the provider')
    return gate.promise
  }

  const one = cache.get('hermes', loader)
  const two = cache.get('hermes', loader)
  assertEqual(calls, 1, 'two concurrent gets start one loader')

  gate.resolve(catalog('hermes'))
  const [a, b] = await Promise.all([one, two])
  assert(a === b, 'both concurrent gets resolve with the shared catalog')

  await cache.get('hermes', loader)
  assertEqual(calls, 1, 'the shared result is cached after the flight settles')
}

// --- a rejected loader is not cached and clears the in-flight slot ----------
{
  const cache = createCatalogCache()
  let calls = 0
  const loader = async (provider) => {
    calls += 1
    if (calls === 1) throw new Error('catalog probe failed')
    return catalog(provider)
  }

  const error = await rejection(cache.get('codex', loader))
  assertEqual(error.message, 'catalog probe failed', 'the loader error reaches the caller')

  const recovered = await cache.get('codex', loader)
  assertEqual(calls, 2, 'a failed load is retried instead of cached')
  assertEqual(recovered.provider, 'codex', 'the retry returns a catalog')

  await cache.get('codex', loader)
  assertEqual(calls, 2, 'the successful retry is cached')
}

// --- an aborted signal rejects and clears the in-flight slot ----------------
{
  const cache = createCatalogCache()
  const gate = deferred()
  const controller = new AbortController()
  let calls = 0
  const loader = (provider, signal) => {
    calls += 1
    assert(signal instanceof AbortSignal, 'the loader receives the internal abort signal')
    assertEqual(signal.aborted, false, 'the internal signal starts un-aborted')
    return gate.promise
  }

  const pending = cache.get('grok', loader, controller.signal)
  assertEqual(calls, 1, 'the load starts before the abort')
  controller.abort()

  const error = await rejection(pending)
  assert(error instanceof Error, 'an aborted load rejects with an error')
  assertEqual(error.name, 'AbortError', 'an aborted load rejects with an AbortError')

  // The in-flight slot is free: a new get starts a new load, and the abandoned
  // loader resolving later must not populate the cache.
  let replacementCalls = 0
  const next = await cache.get('grok', async (provider) => {
    replacementCalls += 1
    return catalog(provider)
  })
  assertEqual(replacementCalls, 1, 'the replacement loader is used after the abort')
  assertEqual(next.provider, 'grok', 'the replacement load succeeds')

  gate.resolve(catalog('grok', { version: 'abandoned' }))
  // Let the abandoned loader's continuation run before reading the cache.
  await Promise.resolve()
  await Promise.resolve()
  const cached = await cache.get('grok', async () => catalog('grok', { version: 'never' }))
  assertEqual(cached.version, '1.0.0', 'an aborted load resolving later does not overwrite the cache')
}

// --- an already-aborted signal rejects without calling the loader -----------
{
  const cache = createCatalogCache()
  const controller = new AbortController()
  controller.abort()
  let calls = 0

  const error = await rejection(cache.get('omp', async () => {
    calls += 1
    return catalog('omp')
  }, controller.signal))
  assertEqual(error.name, 'AbortError', 'an already-aborted get rejects')
  assertEqual(calls, 0, 'an already-aborted get never calls the loader')
}

// --- providers are isolated --------------------------------------------------
{
  let clock = 1_000
  const cache = createCatalogCache({ ttlMs: 1_000, now: () => clock })
  const calls = new Map()
  const loader = async (provider) => {
    calls.set(provider, (calls.get(provider) ?? 0) + 1)
    return catalog(provider)
  }

  await cache.get('omp', loader)
  await cache.get('grok', loader)
  clock += 999
  const omp = await cache.get('omp', loader)
  const grok = await cache.get('grok', loader)

  assertEqual(omp.provider, 'omp', 'omp keeps its own cached catalog')
  assertEqual(grok.provider, 'grok', 'grok keeps its own cached catalog')
  assertEqual(calls.get('omp'), 1, 'omp loaded once')
  assertEqual(calls.get('grok'), 1, 'grok loaded once')
}

// --- invalidate drops only the requested provider ----------------------------
{
  let clock = 1_000
  const cache = createCatalogCache({ ttlMs: 1_000, now: () => clock })
  let ompCalls = 0
  let grokCalls = 0
  const ompLoader = async (provider) => {
    ompCalls += 1
    return catalog(provider)
  }
  const grokLoader = async (provider) => {
    grokCalls += 1
    return catalog(provider)
  }

  await cache.get('omp', ompLoader)
  await cache.get('grok', grokLoader)
  cache.invalidate('omp')

  await cache.get('omp', ompLoader)
  await cache.get('grok', grokLoader)
  assertEqual(ompCalls, 2, 'invalidate forces the named provider to reload')
  assertEqual(grokCalls, 1, 'invalidate leaves other providers cached')

  cache.invalidate('missing')
  await cache.get('grok', grokLoader)
  assertEqual(grokCalls, 1, 'invalidating an unknown provider is harmless')
}

// --- clear drops every provider ---------------------------------------------
{
  const cache = createCatalogCache()
  let calls = 0
  const loader = async (provider) => {
    calls += 1
    return catalog(provider)
  }

  await cache.get('omp', loader)
  await cache.get('grok', loader)
  cache.clear()
  await cache.get('omp', loader)
  await cache.get('grok', loader)
  assertEqual(calls, 4, 'clear drops every cached provider')
}

console.log('command-bridge catalog cache PASS')
