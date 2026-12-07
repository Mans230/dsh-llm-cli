/**
 * WP11: generation-aware account cache.
 *
 * Covers the frozen `createAccountsCache` / `accountsCacheKey` contract:
 * deterministic TTLs (30s list/status, 60s quota, 5s force cadence), one loader
 * per key, waiter detach without cancelling siblings, generation-aware stale
 * discard, bounded entries and probe admission, plus no-secret keys/logs.
 *
 * The clock is injected, so every TTL assertion is exact. Real timers are used
 * only for the queue-timeout case, with a deliberately tiny budget.
 */
import { AccountError } from '../src/accounts/types.js'
import {
  DEFAULT_LIST_TTL_MS,
  DEFAULT_QUOTA_TTL_MS,
  MIN_ACTIVE_FETCH_MS,
  accountsCacheKey,
  createAccountsCache,
} from '../src/accounts/cache.js'
import { assert, assertEqual } from './_assert.mjs'

let clock = 1_000_000
const now = () => clock
const advance = (ms) => {
  clock += ms
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function rejectsWithCode(promise, code, message) {
  try {
    await promise
  } catch (error) {
    assert(error instanceof AccountError, `${message}: expected AccountError`)
    assertEqual(error.code, code, message)
    return error
  }
  throw new Error(`assertion failed: ${message}: expected rejection ${code}`)
}

function throwsWithCode(fn, code, message) {
  try {
    fn()
  } catch (error) {
    assert(error instanceof AccountError, `${message}: expected AccountError`)
    assertEqual(error.code, code, message)
    return error
  }
  throw new Error(`assertion failed: ${message}: expected ${code}`)
}

const key = (provider, op, scopeKey, extra = {}) =>
  accountsCacheKey({ provider, op, scopeKey, ...extra })

// ---------------------------------------------------------------------------
// Key shape: stable, delimiter-safe, bounded, and free of non-allowlisted data.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const base = key('codex', 'list', 'scope-a')
  assertEqual(base, key('codex', 'list', 'scope-a'), 'the key is stable for the same inputs')
  assert(base !== key('codex', 'status', 'scope-a'), 'the operation is part of the key')
  assert(base !== key('codex', 'list', 'scope-b'), 'the physical scope is part of the key')
  assert(base !== key('grok', 'list', 'scope-a'), 'the provider is part of the key')
  assert(base !== key('codex', 'list', 'scope-a', { accountId: 'codex:one' }), 'the account is part of the key')
  assert(base !== key('codex', 'list', 'scope-a', { linkId: 'link' }), 'the link is part of the key')
  assert(base.includes('codex') && base.includes('list'), 'the key stays readable without JSON')

  const withSecret = accountsCacheKey({
    provider: 'codex',
    op: 'list',
    scopeKey: 'scope-a',
    accountId: 'codex:one',
    apiKey: 'sk-live-SECRET',
    token: 'bearer SECRET',
    home: 'C:\\Users\\private',
  })
  assert(
    !withSecret.includes('SECRET') && !withSecret.includes('private'),
    'non-allowlisted secret/PII fields never enter the key',
  )

  const delimiterA = key('codex', 'list', 'a|b')
  const delimiterB = key('codex', 'list', 'a', { accountId: 'b' })
  assert(delimiterA !== delimiterB, 'a delimiter in a value cannot collide with a field separator')

  throwsWithCode(() => accountsCacheKey({ op: 'list', scopeKey: 's' }), 'INVALID_INPUT', 'provider is required')
  throwsWithCode(() => accountsCacheKey({ provider: 'codex', scopeKey: 's' }), 'INVALID_INPUT', 'op is required')
  throwsWithCode(() => accountsCacheKey({ provider: 'codex', op: 'list' }), 'INVALID_INPUT', 'scope is required')
  throwsWithCode(
    () => accountsCacheKey({ provider: 'codex', op: 'list', scopeKey: 'x'.repeat(257) }),
    'INVALID_INPUT',
    'pathological scope keys are rejected instead of growing without bound',
  )
}

// ---------------------------------------------------------------------------
// 30s list/status TTL, exact boundaries.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const cacheKey = key('codex', 'list', 'scope-ttl')
  let loads = 0
  const load = () =>
    cache.load({
      key: cacheKey,
      provider: 'codex',
      generation: 0,
      loader: async () => {
        loads += 1
        return `value-${loads}`
      },
    })

  const first = await load()
  assertEqual(first.hit, false, 'a cold load is not a cache hit')
  assertEqual(first.shared, false, 'a cold load is not shared')
  assertEqual(first.stale, false, 'a cold successful load is not stale')
  assertEqual(first.value, 'value-1', 'the loader value is returned')
  assertEqual(first.checkedAt, clock, 'checkedAt is the adapter completion epoch')
  assertEqual(loads, 1, 'the loader ran once')

  advance(DEFAULT_LIST_TTL_MS - 1)
  const fresh = await load()
  assertEqual(fresh.hit, true, 'the entry is fresh one millisecond before the TTL')
  assertEqual(fresh.stale, false, 'a fresh hit is not stale')
  assertEqual(fresh.checkedAt, first.checkedAt, 'a hit keeps the original checkedAt')
  assertEqual(loads, 1, 'a fresh hit does not run the loader')

  advance(1)
  const expired = await load()
  assertEqual(expired.hit, false, 'the entry expires exactly at the TTL boundary')
  assertEqual(expired.value, 'value-2', 'expiry reloads the value')
  assertEqual(loads, 2, 'expiry runs the loader again')
  assertEqual(cache.stats().entries, 1, 'the refreshed key replaces its entry')
}

// ---------------------------------------------------------------------------
// 60s quota TTL via the per-call override.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const cacheKey = key('codex', 'quota', 'scope-quota', { accountId: 'codex:one' })
  let loads = 0
  const load = () =>
    cache.load({
      key: cacheKey,
      provider: 'codex',
      generation: 0,
      ttlMs: DEFAULT_QUOTA_TTL_MS,
      loader: async () => {
        loads += 1
        return { usedPercent: 10 + loads }
      },
    })

  await load()
  advance(DEFAULT_QUOTA_TTL_MS - 1)
  const fresh = await load()
  assertEqual(fresh.hit, true, 'a quota entry is fresh before 60s')
  assertEqual(loads, 1, 'a fresh quota hit does not probe')

  advance(1)
  const expired = await load()
  assertEqual(expired.hit, false, 'a quota entry expires at 60s')
  assertEqual(expired.value.usedPercent, 12, 'the quota refresh returns new data')
  assertEqual(loads, 2, 'the quota refresh probes once')
}

// ---------------------------------------------------------------------------
// Force bypasses freshness but honours the 5s active-fetch cadence.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const cacheKey = key('opencode', 'active-map', 'scope-active')
  let loads = 0
  const load = (force) =>
    cache.load({
      key: cacheKey,
      provider: 'opencode',
      generation: 0,
      force,
      loader: async () => {
        loads += 1
        return `active-${loads}`
      },
    })

  await load(false)
  advance(MIN_ACTIVE_FETCH_MS - 1)
  const throttled = await load(true)
  assertEqual(throttled.hit, true, 'force inside the active cadence serves the last fetch')
  assertEqual(throttled.value, 'active-1', 'the throttled force result is the last-good value')
  assertEqual(loads, 1, 'force inside the cadence does not spawn a probe')

  advance(1)
  const forced = await load(true)
  assertEqual(forced.hit, false, 'force at the cadence boundary performs a real refresh')
  assertEqual(forced.value, 'active-2', 'the forced refresh returns the new value')
  assertEqual(loads, 2, 'the cadence boundary allows one probe')
}

// A force request cannot pretend expired data is fresh just because it is
// inside the 5s cadence.
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const cacheKey = key('opencode', 'active-map', 'scope-expired')
  await cache.load({
    key: cacheKey,
    provider: 'opencode',
    generation: 0,
    ttlMs: 1_000,
    loader: async () => 'short-lived',
  })
  advance(2_000)
  const result = await cache.load({
    key: cacheKey,
    provider: 'opencode',
    generation: 0,
    ttlMs: 1_000,
    force: true,
    loader: async () => 'must-not-run',
  })
  assertEqual(result.hit, false, 'expired data is not a fresh hit')
  assertEqual(result.stale, true, 'expired data served under cadence is marked stale')
  assertEqual(result.value, 'short-lived', 'the last-good value is returned truthfully')
}

// ---------------------------------------------------------------------------
// Concurrent acquires share one loader; one waiter abort leaves the other.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const cacheKey = key('codex', 'list', 'scope-concurrent')
  const flight = deferred()
  let loads = 0
  const loader = () => {
    loads += 1
    return flight.promise
  }

  const first = cache.load({ key: cacheKey, provider: 'codex', generation: 0, loader })
  const second = cache.load({ key: cacheKey, provider: 'codex', generation: 0, loader })
  assertEqual(loads, 1, 'concurrent acquires share one loader')
  assertEqual(cache.stats().inflight, 1, 'only one flight exists for the key')
  assertEqual(cache.stats().waiters, 2, 'both callers are waiters on the flight')

  flight.resolve('shared-value')
  const [firstResult, secondResult] = await Promise.all([first, second])
  assertEqual(firstResult.value, 'shared-value', 'the initiating waiter receives the value')
  assertEqual(secondResult.value, 'shared-value', 'the joining waiter receives the value')
  assertEqual(firstResult.shared, false, 'the initiator did not join an existing flight')
  assertEqual(secondResult.shared, true, 'the second caller joined the existing flight')
  assertEqual(cache.stats().entries, 1, 'the shared result is cached once')
  assertEqual(cache.stats().waiters, 0, 'settling clears the waiters')
}

{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const cacheKey = key('codex', 'list', 'scope-detach')
  const flight = deferred()
  let loaderSignal
  const loader = (_key, signal) => {
    loaderSignal = signal
    return flight.promise
  }
  const firstController = new AbortController()
  const secondController = new AbortController()
  const first = cache.load({
    key: cacheKey,
    provider: 'codex',
    generation: 0,
    loader,
    signal: firstController.signal,
  })
  const second = cache.load({
    key: cacheKey,
    provider: 'codex',
    generation: 0,
    loader,
    signal: secondController.signal,
  })

  firstController.abort()
  await rejectsWithCode(first, 'CANCELLED', 'an aborted waiter rejects as CANCELLED')
  assert(!loaderSignal.aborted, 'one waiter abort must not cancel the shared loader')
  assertEqual(cache.stats().waiters, 1, 'the surviving waiter is still attached')

  flight.resolve('kept-alive')
  const result = await second
  assertEqual(result.value, 'kept-alive', 'the surviving waiter still receives the value')
  assertEqual(result.shared, true, 'the survivor was a joining waiter')

  // The last waiter leaving is the only condition that cancels the loader.
  const secondFlight = deferred()
  let aborted = false
  const secondLoader = (_key, signal) => {
    signal.addEventListener('abort', () => {
      aborted = true
    })
    return secondFlight.promise
  }
  const keyTwo = key('codex', 'list', 'scope-last-waiter')
  const controllerA = new AbortController()
  const controllerB = new AbortController()
  const waiterA = cache.load({
    key: keyTwo,
    provider: 'codex',
    generation: 0,
    loader: secondLoader,
    signal: controllerA.signal,
  })
  const waiterB = cache.load({
    key: keyTwo,
    provider: 'codex',
    generation: 0,
    loader: secondLoader,
    signal: controllerB.signal,
  })
  controllerA.abort()
  await rejectsWithCode(waiterA, 'CANCELLED', 'the first waiter aborts')
  assert(!aborted, 'a sibling waiter keeps the loader running')
  controllerB.abort()
  await rejectsWithCode(waiterB, 'CANCELLED', 'the final waiter aborts')
  assert(aborted, 'the loader is aborted when the last waiter leaves')

  secondFlight.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
  await sleep(0)
  assertEqual(cache.stats().inflight, 0, 'the aborted flight is released')
  assertEqual(cache.stats().probesHost, 0, 'the aborted probe frees its slot')
}

// ---------------------------------------------------------------------------
// Generation bump discards a late result; no last-good means CONFLICT.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const scope = 'scope-generation'
  const cacheKey = key('codex', 'list', scope)
  assertEqual(cache.generationOf(scope), 0, 'an unseen scope starts at generation 0')

  const flight = deferred()
  let loads = 0
  const pending = cache.load({
    key: cacheKey,
    provider: 'codex',
    generation: 0,
    loader: () => {
      loads += 1
      return flight.promise
    },
  })
  assertEqual(cache.bumpGeneration(scope), 1, 'bumping returns the new generation')
  assertEqual(cache.generationOf(scope), 1, 'the scope reports the new generation')
  flight.resolve('late-result')

  const discarded = await pending
  assertEqual(discarded.stale, true, 'a result from an old generation is stale')
  assertEqual(discarded.hit, false, 'a discarded result is not a hit')
  assertEqual(discarded.value, undefined, 'a discarded result with no last-good has no value')
  assertEqual(discarded.error.code, 'CONFLICT', 'a discarded result without last-good is CONFLICT')
  assert(loads === 1, 'the loader still ran exactly once')
  assert(cache.peek({ key: cacheKey, generation: 1 }) === undefined, 'the late result did not enter the cache')

  const fresh = await cache.load({
    key: cacheKey,
    provider: 'codex',
    generation: 1,
    loader: async () => 'fresh-value',
  })
  assertEqual(fresh.value, 'fresh-value', 'the new generation loads normally')
  assertEqual(fresh.stale, false, 'the new generation result is not stale')
  const freshPeek = cache.peek({ key: cacheKey, generation: 1 })
  assertEqual(freshPeek.stale, false, 'peek reports the current generation as fresh')
  const freshCheckedAt = freshPeek.checkedAt

  // A late result after a bump serves the current last-good value.
  advance(MIN_ACTIVE_FETCH_MS)
  const secondFlight = deferred()
  const pendingTwo = cache.load({
    key: cacheKey,
    provider: 'codex',
    generation: 1,
    force: true,
    loader: () => secondFlight.promise,
  })
  assertEqual(cache.bumpGeneration(scope), 2, 'the second bump advances the generation')
  secondFlight.resolve('late-again')
  const stale = await pendingTwo
  assertEqual(stale.stale, true, 'the second late result is stale')
  assertEqual(stale.value, 'fresh-value', 'the last-good value is served')
  assertEqual(stale.checkedAt, freshCheckedAt, 'the last-good checkedAt is preserved')
  assertEqual(stale.error.code, 'CONFLICT', 'the generation conflict is reported')
  assertEqual(stale.generation, 2, 'the stale result reports the current generation')

  const stalePeek = cache.peek({ key: cacheKey, generation: 2 })
  assertEqual(stalePeek.value, 'fresh-value', 'the last-good value remains available to peek')
  assertEqual(stalePeek.stale, true, 'peek marks the old-generation value stale')
  assertEqual(stalePeek.generation, 1, 'peek reports the generation the value actually belongs to')

  // A bump for an unrelated scope must not discard this scope's in-flight work.
  const otherScopeKey = key('codex', 'list', 'scope-unrelated')
  const unrelatedFlight = deferred()
  const unrelated = cache.load({
    key: otherScopeKey,
    provider: 'codex',
    generation: cache.generationOf('scope-unrelated'),
    loader: () => unrelatedFlight.promise,
  })
  cache.bumpGeneration('scope-somewhere-else')
  unrelatedFlight.resolve('still-valid')
  const unrelatedResult = await unrelated
  assertEqual(unrelatedResult.stale, false, 'an unrelated generation bump does not poison the flight')
  assertEqual(unrelatedResult.value, 'still-valid', 'the unrelated result is used')
}

// ---------------------------------------------------------------------------
// A failed refresh keeps last-good; a first failure is a real rejection.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const cacheKey = key('codex', 'list', 'scope-failure')
  await cache.load({
    key: cacheKey,
    provider: 'codex',
    generation: 0,
    loader: async () => 'last-good',
  })
  const lastGoodCheckedAt = cache.peek({ key: cacheKey, generation: 0 }).checkedAt

  advance(DEFAULT_LIST_TTL_MS)
  const stale = await cache.load({
    key: cacheKey,
    provider: 'codex',
    generation: 0,
    loader: async () => {
      throw new AccountError('TIMEOUT', 'probe timed out')
    },
  })
  assertEqual(stale.stale, true, 'a failed refresh serves stale data')
  assertEqual(stale.hit, false, 'a failed refresh is not a hit')
  assertEqual(stale.value, 'last-good', 'a failed refresh preserves the last-good value')
  assertEqual(stale.checkedAt, lastGoodCheckedAt, 'a failed refresh preserves checkedAt')
  assertEqual(stale.error.code, 'TIMEOUT', 'the refresh error code is preserved')
  assertEqual(cache.peek({ key: cacheKey, generation: 0 }).value, 'last-good', 'the last-good entry is retained')

  const emptyKey = key('codex', 'list', 'scope-first-failure')
  await rejectsWithCode(
    cache.load({
      key: emptyKey,
      provider: 'codex',
      generation: 0,
      loader: async () => {
        throw new AccountError('CLI_MISSING', 'CLI is not installed')
      },
    }),
    'CLI_MISSING',
    'a first-load failure with no last-good rejects',
  )

  const unsafeKey = key('codex', 'list', 'scope-unsafe-failure')
  const unsafe = await rejectsWithCode(
    cache.load({
      key: unsafeKey,
      provider: 'codex',
      generation: 0,
      loader: async () => {
        throw new Error('boom sk-live-SECRET')
      },
    }),
    'SPAWN_FAILED',
    'an untyped loader failure is normalized',
  )
  assert(!String(unsafe.message).includes('sk-live-SECRET'), 'the normalized error does not leak loader text')
}

// ---------------------------------------------------------------------------
// Bounds: LRU eviction, a zero-entry cache, and bounded probes.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now, maxEntries: 2 })
  const load = (cacheKey, value) =>
    cache.load({ key: cacheKey, provider: 'codex', generation: 0, loader: async () => value })
  const one = key('codex', 'list', 'one')
  const two = key('codex', 'list', 'two')
  const three = key('codex', 'list', 'three')

  await load(one, 'one')
  await load(two, 'two')
  advance(1)
  const touched = await load(one, 'one-refreshed')
  assertEqual(touched.hit, true, 'the refreshed read was a hit')
  await load(three, 'three')

  assertEqual(cache.stats().entries, 2, 'entries never exceed maxEntries')
  assertEqual(cache.peek({ key: one, generation: 0 }).value, 'one', 'the recently used entry survives')
  assertEqual(cache.peek({ key: three, generation: 0 }).value, 'three', 'the newest entry is present')
  assert(cache.peek({ key: two, generation: 0 }) === undefined, 'the least recently used entry is evicted')

  const zero = createAccountsCache({ now, maxEntries: 0 })
  const zeroKey = key('codex', 'list', 'zero')
  let zeroLoads = 0
  const zeroLoad = () =>
    zero.load({
      key: zeroKey,
      provider: 'codex',
      generation: 0,
      loader: async () => {
        zeroLoads += 1
        return 'zero'
      },
    })
  await zeroLoad()
  await zeroLoad()
  assertEqual(zeroLoads, 2, 'maxEntries:0 still coalesces but never retains data')
  assertEqual(zero.stats().entries, 0, 'maxEntries:0 keeps no entries')
}

// At most two probes per provider; the third waits without spawning.
{
  clock = 1_000_000
  const cache = createAccountsCache({ now, maxProbesPerProvider: 2, maxProbesHost: 4 })
  const flights = new Map()
  let loads = 0
  const start = (name) => {
    const flight = deferred()
    flights.set(name, flight)
    return cache.load({
      key: key('codex', 'list', name),
      provider: 'codex',
      generation: 0,
      loader: () => {
        loads += 1
        return flight.promise
      },
    })
  }
  const first = start('probe-one')
  const second = start('probe-two')
  const third = start('probe-three')

  assertEqual(loads, 2, 'only two probes start for one provider')
  assertEqual(cache.stats().probesHost, 2, 'host count reflects the two running probes')
  assertEqual(cache.stats().probesByProvider.codex, 2, 'provider count reflects the two running probes')
  assertEqual(cache.stats().inflight, 3, 'the third acquire is queued as an inflight flight')
  assertEqual(cache.stats().waiters, 3, 'all three acquires are waiters')

  flights.get('probe-one').resolve('one')
  await first
  assertEqual(loads, 3, 'a settled probe admits the queued probe')
  assertEqual(cache.stats().probesByProvider.codex, 2, 'the provider stays at its probe cap')
  assertEqual(cache.stats().probesHost, 2, 'the host stays at its probe cap')

  flights.get('probe-two').resolve('two')
  flights.get('probe-three').resolve('three')
  await Promise.all([second, third])
  assertEqual(cache.stats().probesHost, 0, 'all probes settle')
  assertEqual(cache.stats().inflight, 0, 'all flights settle')
}

// Host-wide admission caps across different providers.
{
  clock = 1_000_000
  const cache = createAccountsCache({ now, maxProbesPerProvider: 10, maxProbesHost: 2 })
  const flights = new Map()
  const loads = new Map()
  const start = (provider, name) => {
    const flight = deferred()
    flights.set(name, flight)
    loads.set(
      name,
      cache.load({
        key: key(provider, 'list', name),
        provider,
        generation: 0,
        loader: () => flight.promise,
      }),
    )
  }
  start('codex', 'host-one')
  start('grok', 'host-two')
  start('omp', 'host-three')

  assertEqual(cache.stats().probesHost, 2, 'only two probes run host-wide')
  assertEqual(cache.stats().inflight, 3, 'the third provider waits')

  flights.get('host-one').resolve('one')
  await loads.get('host-one')
  assertEqual(cache.stats().probesHost, 2, 'a freed host slot admits the queued provider')
  flights.get('host-two').resolve('two')
  flights.get('host-three').resolve('three')
  await Promise.all([loads.get('host-two'), loads.get('host-three')])
  assertEqual(cache.stats().probesHost, 0, 'the host-wide count drains')
}

// ---------------------------------------------------------------------------
// A queued probe times out with TIMEOUT and never spawns.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({
    now,
    maxProbesPerProvider: 1,
    maxProbesHost: 1,
    queueTimeoutMs: 25,
  })
  const running = deferred()
  let queuedLoads = 0
  const first = cache.load({
    key: key('codex', 'list', 'queue-running'),
    provider: 'codex',
    generation: 0,
    loader: () => running.promise,
  })
  const queued = cache.load({
    key: key('grok', 'list', 'queue-waiting'),
    provider: 'grok',
    generation: 0,
    loader: async () => {
      queuedLoads += 1
      return 'never'
    },
  })
  assertEqual(cache.stats().probesHost, 1, 'the first probe owns the only slot')
  await rejectsWithCode(queued, 'TIMEOUT', 'a queued acquire times out')
  assertEqual(queuedLoads, 0, 'a timed-out queued acquire never spawns')
  assertEqual(cache.stats().inflight, 1, 'the timed-out flight is removed')
  assertEqual(cache.stats().waiters, 1, 'only the running waiter remains')

  running.resolve('running-value')
  await first
  await sleep(10)
  assertEqual(queuedLoads, 0, 'settling the running probe does not start the timed-out probe')
  assertEqual(cache.stats().inflight, 0, 'the cache is idle after the timeout')
}

// ---------------------------------------------------------------------------
// Invalidation filters and in-flight discard.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const load = (cacheKey, value, provider = 'codex', generation = 0) =>
    cache.load({ key: cacheKey, provider, generation, loader: async () => value })

  const codexList = key('codex', 'list', 'scope-invalidate')
  const codexStatus = key('codex', 'status', 'scope-invalidate')
  const grokList = key('grok', 'list', 'scope-invalidate')
  await load(codexList, 'codex-list')
  await load(codexStatus, 'codex-status')
  await load(grokList, 'grok-list', 'grok')

  assertEqual(cache.invalidate({ key: codexList }), 1, 'invalidate by key removes one entry')
  assertEqual(cache.stats().entries, 2, 'the other entries remain')
  assertEqual(cache.invalidate({ provider: 'codex' }), 1, 'invalidate by provider removes its remaining entry')
  assertEqual(cache.stats().entries, 1, 'the unrelated provider entry remains')
  assertEqual(cache.invalidate({ prefix: 'acct:v1|grok' }), 1, 'invalidate by prefix removes the provider namespace')
  assertEqual(cache.stats().entries, 0, 'the cache is empty')

  await load(codexList, 'one', 'codex', 0)
  await load(codexStatus, 'two', 'codex', 0)
  assertEqual(cache.invalidate({ generation: 0 }), 2, 'invalidate by generation removes matching entries')

  // An in-flight result cannot repopulate an invalidated key.
  const inFlight = deferred()
  const inFlightKey = key('codex', 'list', 'scope-invalidate-flight')
  const pending = cache.load({
    key: inFlightKey,
    provider: 'codex',
    generation: 0,
    loader: () => inFlight.promise,
  })
  assertEqual(cache.invalidate({ key: inFlightKey }), 0, 'there is no stored entry to remove yet')
  inFlight.resolve('must-not-land')
  const discarded = await pending
  assertEqual(discarded.stale, true, 'an invalidated in-flight result is stale')
  assertEqual(discarded.value, undefined, 'the invalidated value is not served')
  assertEqual(discarded.error.code, 'CONFLICT', 'an invalidated flight reports CONFLICT')
  assert(cache.peek({ key: inFlightKey, generation: 0 }) === undefined, 'the invalidated result is not cached')

  // A newer entry written after invalidation is not passed off as the old
  // flight's last-good value.
  const oldFlight = deferred()
  const oldKey = key('codex', 'list', 'scope-invalidate-superseded')
  const oldPending = cache.load({
    key: oldKey,
    provider: 'codex',
    generation: 0,
    loader: () => oldFlight.promise,
  })
  cache.invalidate({ key: oldKey })
  const newEntry = await cache.load({
    key: oldKey,
    provider: 'codex',
    generation: 0,
    loader: async () => 'new-entry',
  })
  assertEqual(newEntry.value, 'new-entry', 'new work proceeds after invalidation')
  oldFlight.resolve('old-late')
  const superseded = await oldPending
  assertEqual(superseded.value, undefined, 'the invalidated flight does not serve a post-invalidation value')
  assertEqual(superseded.stale, true, 'the superseded flight is stale')
  assertEqual(superseded.error.code, 'CONFLICT', 'the superseded flight reports CONFLICT')
  assertEqual(cache.peek({ key: oldKey, generation: 0 }).value, 'new-entry', 'the newer entry is retained')
}

// ---------------------------------------------------------------------------
// clear drops data and prevents an old in-flight result from repopulating it.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const storedKey = key('codex', 'list', 'scope-clear')
  const flightKey = key('codex', 'list', 'scope-clear-flight')
  await cache.load({ key: storedKey, provider: 'codex', generation: 0, loader: async () => 'stored' })
  const flight = deferred()
  const pending = cache.load({
    key: flightKey,
    provider: 'codex',
    generation: 0,
    loader: () => flight.promise,
  })
  cache.clear()
  assertEqual(cache.stats().entries, 0, 'clear removes stored entries')
  flight.resolve('late-after-clear')
  const discarded = await pending
  assertEqual(discarded.stale, true, 'an in-flight result after clear is stale')
  assertEqual(discarded.value, undefined, 'an in-flight result after clear is not served as fresh data')
  assertEqual(discarded.error.code, 'CONFLICT', 'clear discards in-flight work')
  assert(cache.peek({ key: flightKey, generation: 0 }) === undefined, 'clear leaves no repopulated entry')

  const fresh = await cache.load({
    key: flightKey,
    provider: 'codex',
    generation: 0,
    loader: async () => 'fresh-after-clear',
  })
  assertEqual(fresh.value, 'fresh-after-clear', 'the cache remains usable after clear')
  assertEqual(fresh.stale, false, 'new work after clear is fresh')
}

// ---------------------------------------------------------------------------
// peek is read-only and reports freshness truthfully.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const cacheKey = key('codex', 'list', 'scope-peek')
  const first = await cache.load({
    key: cacheKey,
    provider: 'codex',
    generation: 0,
    loader: async () => 'peeked',
  })
  assertEqual(
    cache.peek({ key: cacheKey, generation: 0 }),
    { value: 'peeked', checkedAt: first.checkedAt, stale: false, generation: 0 },
    'peek returns the cached entry shape',
  )
  advance(DEFAULT_LIST_TTL_MS)
  const expired = cache.peek({ key: cacheKey, generation: 0 })
  assertEqual(expired.stale, true, 'peek marks an expired entry stale')
  assertEqual(expired.value, 'peeked', 'peek still returns the last-good value')
  assertEqual(cache.peek({ key: cacheKey, generation: 1 }).stale, true, 'peek marks a generation mismatch stale')
  assert(cache.peek({ key: 'missing', generation: 0 }) === undefined, 'peek returns undefined for an unknown key')
  assertEqual(cache.stats().entries, 1, 'peek does not create entries')
}

// ---------------------------------------------------------------------------
// Dispose rejects waiters, aborts the probe and makes the cache terminal.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const cache = createAccountsCache({ now })
  const flight = deferred()
  let loaderSignal
  const pending = cache.load({
    key: key('codex', 'list', 'scope-dispose'),
    provider: 'codex',
    generation: 0,
    loader: (_key, signal) => {
      loaderSignal = signal
      return flight.promise
    },
  })
  const disposal = cache.dispose()
  await rejectsWithCode(pending, 'CANCELLED', 'dispose rejects an active waiter')
  assert(loaderSignal.aborted, 'dispose aborts the shared loader')
  await disposal
  assertEqual(cache.stats().entries, 0, 'dispose clears entries')
  assertEqual(cache.stats().inflight, 0, 'dispose clears flights')
  assertEqual(cache.stats().probesHost, 0, 'dispose clears the host probe count')
  assertEqual(cache.stats().waiters, 0, 'dispose clears waiters')
  await rejectsWithCode(
    cache.load({
      key: key('codex', 'list', 'scope-after-dispose'),
      provider: 'codex',
      generation: 0,
      loader: async () => 'nope',
    }),
    'CANCELLED',
    'a disposed cache is terminal',
  )
}

// ---------------------------------------------------------------------------
// Logs never contain loader text or secrets; only fixed, value-free messages.
// ---------------------------------------------------------------------------
{
  clock = 1_000_000
  const logs = []
  const logger = {
    debug: (message) => logs.push(String(message)),
    warn: (message) => logs.push(String(message)),
  }
  const cache = createAccountsCache({ now, logger })
  const cacheKey = key('codex', 'list', 'scope-logging')
  await cache.load({
    key: cacheKey,
    provider: 'codex',
    generation: 0,
    loader: async () => 'safe-value',
  })
  advance(DEFAULT_LIST_TTL_MS)
  const stale = await cache.load({
    key: cacheKey,
    provider: 'codex',
    generation: 0,
    loader: async () => {
      throw new Error('probe failed with sk-live-SECRET and /home/private')
    },
  })
  assertEqual(stale.stale, true, 'the failure was served as stale')
  assertEqual(stale.error.code, 'SPAWN_FAILED', 'the safe error keeps a typed code')
  assert(!String(stale.error.message).includes('sk-live-SECRET'), 'the safe error message is value-free')

  const text = logs.join('\n')
  assert(text.length > 0, 'a failed probe is reported to the logger')
  assert(!text.includes('sk-live-SECRET'), 'logs never contain secret material')
  assert(!text.includes('/home/private'), 'logs never contain private paths')
  assert(!text.includes('probe failed with'), 'logs never echo loader error text')
}

process.stdout.write('ok  accounts-cache.test\n')
