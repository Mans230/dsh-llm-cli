/**
 * Catalog cache keys: OMP's catalog is provider-scoped, but Grok's ACP catalog
 * is session-scoped (cwd/trust/memory/skills). `catalogCacheKey` turns a bridge
 * and a catalog context into the string C2 caches under so two sessions never
 * share a catalog. The last scenario verifies C2 really isolates those keys.
 */
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { catalogCacheKey } from '../src/command-bridge/catalog-key.js'
import { createCatalogCache } from '../src/command-bridge/catalog-cache.js'

function throws(fn) {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('assertion failed: expected the call to throw')
}

function catalog(provider, extra = {}) {
  return { provider, commands: [], fetchedAt: 1, version: '1.0.0', ...extra }
}

// --- a provider-scoped bridge keys by provider alone -------------------------
{
  const explicit = { catalogScope: 'provider' }
  assertEqual(catalogCacheKey(explicit, 'omp'), 'omp', 'an explicit provider scope keys by provider')

  // No scope at all is the backward-compatible provider-scoped default.
  assertEqual(catalogCacheKey({}, 'omp'), 'omp', 'an omitted scope defaults to provider')

  // A session id is irrelevant when the catalog is provider-scoped.
  assertEqual(
    catalogCacheKey(explicit, 'omp', { sessionId: 'sess-1', cwd: 'C:\\work' }),
    'omp',
    'a provider-scoped key ignores the session id',
  )
}

// --- a session-scoped bridge adds the session id -----------------------------
{
  const grok = { catalogScope: 'session' }
  assertEqual(
    catalogCacheKey(grok, 'grok', { sessionId: 'sess-1', cwd: 'C:\\work' }),
    'grok:sess-1',
    'a session-scoped key is provider plus session id',
  )
  assertEqual(
    catalogCacheKey(grok, 'grok', { sessionId: 'sess-2' }),
    'grok:sess-2',
    'different sessions produce different keys',
  )
  assert(
    catalogCacheKey(grok, 'grok', { sessionId: 'sess-1' }) !==
      catalogCacheKey(grok, 'grok', { sessionId: 'sess-2' }),
    'two sessions never share a key',
  )
}

// --- the DSH id keys a catalog even when a CLI id is also supplied -----------
{
  const grok = { catalogScope: 'session' }

  // `sessionId` is the DSH id; `cliSessionId` is the provider/CLI's own id and
  // exists only so a bridge can validate a session-scoped payload. The cache
  // key must keep using the DSH id.
  const both = { sessionId: 'dsh-1', cliSessionId: 'ses_4f2a', cwd: 'C:\\work' }
  assertEqual(
    catalogCacheKey(grok, 'grok', both),
    'grok:dsh-1',
    'a context with both ids is accepted and keys on the DSH session id',
  )
  assertEqual(
    catalogCacheKey(grok, 'grok', { sessionId: 'dsh-1', cliSessionId: 'ses_other' }),
    catalogCacheKey(grok, 'grok', { sessionId: 'dsh-1', cliSessionId: 'ses_4f2a' }),
    'the CLI session id never changes the cache key',
  )

  // A custom hook still sees the CLI id, so a provider can cross-check its
  // payload against the right CLI session.
  let hookContext
  const hook = {
    catalogKey(provider, context) {
      hookContext = context
      return `${provider}:${context.sessionId}`
    },
  }
  assertEqual(
    catalogCacheKey(hook, 'opencode', both),
    'opencode:dsh-1',
    'a custom hook keys on the DSH session id with both ids present',
  )
  assertEqual(hookContext.cliSessionId, 'ses_4f2a', 'a custom hook receives the CLI session id')
}

// --- an explicit catalogKey wins over the scope rules ------------------------
{
  let seenProvider
  let seenContext
  const bridge = {
    catalogScope: 'session',
    catalogKey(provider, context) {
      seenProvider = provider
      seenContext = context
      return `custom:${provider}:${context.sessionId}`
    },
  }
  assertEqual(
    catalogCacheKey(bridge, 'grok', { sessionId: 'sess-1', cwd: 'C:\\work' }),
    'custom:grok:sess-1',
    'catalogKey overrides the built-in session key',
  )
  assertEqual(seenProvider, 'grok', 'catalogKey receives the provider')
  assertEqual(seenContext.sessionId, 'sess-1', 'catalogKey receives the context')

  // It also wins on a provider-scoped bridge.
  const providerScoped = { catalogScope: 'provider', catalogKey: (provider) => `by:${provider}` }
  assertEqual(catalogCacheKey(providerScoped, 'omp'), 'by:omp', 'catalogKey overrides provider scoping')
}

// --- a session-scoped bridge without a session id fails loudly --------------
{
  const grok = { catalogScope: 'session' }

  const missing = throws(() => catalogCacheKey(grok, 'grok', {}))
  assertMatch(missing.message, /sessionId/i, 'a missing session id names sessionId in the error')
  assertMatch(missing.message, /session-scoped/i, 'the error explains the catalog is session-scoped')

  const omitted = throws(() => catalogCacheKey(grok, 'grok'))
  assertMatch(omitted.message, /sessionId/i, 'an omitted context still reports the missing session id')

  const blank = throws(() => catalogCacheKey(grok, 'grok', { sessionId: '   ' }))
  assertMatch(blank.message, /sessionId/i, 'a blank session id is treated as missing')
}

// --- an empty key is never returned -----------------------------------------
{
  const emptyFromHook = throws(() => catalogCacheKey({ catalogKey: () => '' }, 'grok'))
  assertMatch(emptyFromHook.message, /non-empty/i, 'an empty catalogKey result throws')

  const blankFromHook = throws(() => catalogCacheKey({ catalogKey: () => '   ' }, 'grok'))
  assertMatch(blankFromHook.message, /non-empty/i, 'a whitespace-only catalogKey result throws')

  const nonString = throws(() => catalogCacheKey({ catalogKey: () => undefined }, 'grok'))
  assertMatch(nonString.message, /non-empty/i, 'a non-string catalogKey result throws')

  const emptyProvider = throws(() => catalogCacheKey({}, ''))
  assertMatch(emptyProvider.message, /provider/i, 'an empty provider throws instead of returning an empty key')
}

// --- C2 caches two session keys independently -------------------------------
{
  let clock = 1_000
  const cache = createCatalogCache({ ttlMs: 1_000, now: () => clock })
  const grok = { catalogScope: 'session' }
  const calls = new Map()
  const loader = async (key) => {
    calls.set(key, (calls.get(key) ?? 0) + 1)
    return catalog('grok', { sessionId: key })
  }

  const keyA = catalogCacheKey(grok, 'grok', { sessionId: 'a' })
  const keyB = catalogCacheKey(grok, 'grok', { sessionId: 'b' })
  assertEqual(keyA, 'grok:a', 'first session key')
  assertEqual(keyB, 'grok:b', 'second session key')

  const [catA, catB] = await Promise.all([cache.get(keyA, loader), cache.get(keyB, loader)])
  assertEqual(catA.sessionId, 'grok:a', 'session A gets its own catalog')
  assertEqual(catB.sessionId, 'grok:b', 'session B gets its own catalog')
  assertEqual(calls.get('grok:a'), 1, 'session A loaded once')
  assertEqual(calls.get('grok:b'), 1, 'session B loaded once')

  // Re-reading each key is a cache hit, and one key expiring does not drop the
  // other: the two sessions are independent entries.
  clock += 999
  assert((await cache.get(keyA, loader)).sessionId === 'grok:a', 'session A is served from cache')
  assert((await cache.get(keyB, loader)).sessionId === 'grok:b', 'session B is served from cache')
  assertEqual(calls.get('grok:a'), 1, 'session A cache hit did not reload')
  assertEqual(calls.get('grok:b'), 1, 'session B cache hit did not reload')

  cache.invalidate(keyA)
  await cache.get(keyA, loader)
  await cache.get(keyB, loader)
  assertEqual(calls.get('grok:a'), 2, 'invalidating session A reloads only session A')
  assertEqual(calls.get('grok:b'), 1, 'invalidating session A leaves session B cached')
}

console.log('command-bridge catalog key PASS')
