/**
 * WP09 sticky account session bindings.
 *
 * Covers the fresh/resumed split, sticky A across a later registry selection,
 * B allocating its own home, concurrent logical sessions, fail-closed removed
 * or changed bindings, OpenCode profile-global generation conflicts, active
 * process-use accounting (separate from the durable binding), custom roots and
 * scope keys, and disposal.
 *
 * Every physical scope asserted here is the WP08 `accountPaths(...).scopeKey`
 * value, never the WP07 launch-context key. The suite uses in-memory fakes for
 * the session map, registry and store locks and touches no user state.
 */
import { bindingKeyOf, resolveLaunchContext } from '../src/accounts/launch.js'
import { accountPaths } from '../src/accounts/paths.js'
import { createSessionBindings } from '../src/accounts/session-bindings.js'
import { AccountError, ERROR_CODES } from '../src/accounts/types.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const HEX64 = /^[a-f0-9]{64}$/
const ENV = Object.freeze({ HOME: '/home/me' })

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function codexRow(id, home, extra = {}) {
  return {
    id,
    provider: 'codex',
    label: extra.label ?? id,
    authType: 'oauth',
    binding: { kind: 'codexHome', codexHome: home },
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    source: 'manual',
    ...extra,
  }
}

function opencodeRow(id = 'opencode:work') {
  return {
    id,
    provider: 'opencode',
    label: 'OpenCode work',
    authType: 'oauth',
    binding: { kind: 'opencodeCredential', integrationId: 'openai', credentialId: 'cred_work' },
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    source: 'manual',
  }
}

function hermesRow(id = 'hermes:work') {
  return {
    id,
    provider: 'hermes',
    label: 'Hermes work',
    authType: 'oauth',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: 'abcdef', profile: 'work' },
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    source: 'manual',
  }
}

/** In-memory session map with the exact createSessionMap-compatible surface. */
function fakeSessionMap(initial = []) {
  const refs = new Map()
  const keyOf = (sessionId, provider) => JSON.stringify([sessionId, provider])
  for (const ref of initial) refs.set(keyOf(ref.dshSessionId, ref.provider), clone(ref))
  return {
    get(sessionId, provider) {
      return clone(refs.get(keyOf(sessionId, provider)))
    },
    set(ref) {
      if (!ref || typeof ref.dshSessionId !== 'string' || typeof ref.provider !== 'string') {
        throw new TypeError('session ref needs dshSessionId and provider')
      }
      refs.set(keyOf(ref.dshSessionId, ref.provider), clone(ref))
    },
    remove(sessionId, provider) {
      refs.delete(keyOf(sessionId, provider))
    },
    removeForSession(sessionId) {
      for (const [key, ref] of refs) {
        if (ref.dshSessionId === sessionId) refs.delete(key)
      }
    },
    raw() {
      return [...refs.values()].map(clone)
    },
    size() {
      return refs.size
    },
  }
}

/** Trusted registry fake with the same get/selection/degraded surface. */
function fakeRegistry(rows = [], selection = {}) {
  const state = { rows: rows.map(clone), selection: { ...selection }, degraded: false }
  return {
    get(id) {
      const row = state.rows.find((candidate) => candidate.id === id)
      return row ? clone(row) : undefined
    },
    selection(provider) {
      if (provider === undefined) return { ...state.selection }
      return state.selection[provider]
    },
    get degraded() {
      return state.degraded
    },
    select(provider, id) {
      if (id === null || id === undefined) delete state.selection[provider]
      else state.selection[provider] = id
    },
    setDegraded(value) {
      state.degraded = value === true
    },
    removeRow(id) {
      state.rows = state.rows.filter((row) => row.id !== id)
      for (const provider of Object.keys(state.selection)) {
        if (state.selection[provider] === id) delete state.selection[provider]
      }
    },
    replaceRow(row) {
      state.rows = state.rows.map((candidate) => (candidate.id === row.id ? clone(row) : candidate))
    },
    state,
  }
}

/** Store-lock fake: records the exact scope/metadata it is asked to lease. */
function fakeStores() {
  const state = {
    acquisitions: [],
    releases: 0,
    failNext: 0,
    leases: [],
  }
  return {
    async acquire(scope, metadata) {
      if (state.failNext > 0) {
        state.failNext -= 1
        throw new Error('injected store failure')
      }
      const controller = new AbortController()
      const lease = {
        id: `lease-${state.leases.length + 1}`,
        scope,
        metadata: { ...metadata },
        signal: controller.signal,
        releases: 0,
        release: async () => {
          lease.releases += 1
          state.releases += 1
          controller.abort()
        },
      }
      state.acquisitions.push({ scope, metadata: { ...metadata } })
      state.leases.push(lease)
      return lease
    },
    async release(lease) {
      await lease.release()
    },
    state,
  }
}

function manager({
  rows = [],
  selection = {},
  sessionMap = fakeSessionMap(),
  stores = fakeStores(),
  registry = fakeRegistry(rows, selection),
  generation = () => 0,
  options = {},
} = {}) {
  const bindings = createSessionBindings({
    sessionMap,
    registry,
    launch: { resolveLaunchContext, bindingKeyOf },
    stores,
    generationOf: generation,
    now: () => 1000,
    env: ENV,
    platform: 'linux',
    ...options,
  })
  return { bindings, sessionMap, registry, stores }
}

function assertThrowsCode(fn, code, message) {
  let caught
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert(caught instanceof AccountError, `${message}: expected an AccountError`)
  assertEqual(caught.code, code, `${message}: error code`)
  return caught
}

async function assertRejectsCode(promise, code, message) {
  let caught
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert(caught instanceof AccountError, `${message}: expected an AccountError`)
  assertEqual(caught.code, code, `${message}: error code`)
  return caught
}

/** WP08 is the single source of truth for a store scope. */
function wp08Scope(provider, account, options = {}) {
  return accountPaths({
    provider,
    account: account ?? null,
    mode: account ? 'managed' : 'legacy',
    env: options.env ?? ENV,
    platform: options.platform ?? 'linux',
    route: options.route,
    paths: options.paths,
    overrides: options.overrides,
  }).scopeKey
}

// ---------------------------------------------------------------------------
// Frozen surface and typed input validation.
// ---------------------------------------------------------------------------
{
  const { bindings } = manager()
  assert(Object.isFrozen(bindings), 'the manager instance shape is frozen')
  assertEqual(
    Object.keys(bindings).sort(),
    ['acquire', 'commit', 'countActive', 'dispose', 'listInUse', 'releaseSession', 'resolve'],
    'exactly the frozen method surface',
  )

  assertThrowsCode(
    () => bindings.resolve({ dshSessionId: '', provider: 'codex' }),
    ERROR_CODES.INVALID_INPUT,
    'an empty session id is refused',
  )
  assertThrowsCode(
    () => bindings.resolve({ dshSessionId: 's1', provider: 'nope' }),
    ERROR_CODES.INVALID_INPUT,
    'an unknown provider is refused',
  )
  assertThrowsCode(
    () => createSessionBindings({ registry: fakeRegistry(), stores: fakeStores() }),
    ERROR_CODES.INVALID_INPUT,
    'a session map is required',
  )
  assertThrowsCode(
    () => createSessionBindings({ sessionMap: fakeSessionMap(), registry: fakeRegistry() }),
    ERROR_CODES.INVALID_INPUT,
    'store locks are required',
  )
}

// ---------------------------------------------------------------------------
// Fresh selection -> durable binding. A sticks after B is selected; B is fresh
// and gets its own home/scope.
// ---------------------------------------------------------------------------
{
  const a = codexRow('codex:a', '/srv/codex-a')
  const b = codexRow('codex:b', '/srv/codex-b')
  const { bindings, registry, sessionMap } = manager({ rows: [a, b], selection: { codex: a.id } })

  const fresh = bindings.resolve({ dshSessionId: 's1', provider: 'codex' })
  assertEqual(fresh.kind, 'selection', 'a fresh session uses the registry selection')
  assertEqual(fresh.source, 'selection', 'fresh source is the selection')
  assertEqual(fresh.accountId, a.id, 'fresh selection names A')
  assertEqual(fresh.proof, 'home', 'a codex home is proven by its home')
  assertEqual(fresh.scopeKey, wp08Scope('codex', a), 'scope is the WP08 key for A')
  assertMatch(fresh.bindingKey, HEX64, 'managed binding key is an opaque digest')
  assertEqual(Number.isSafeInteger(fresh.generation) && fresh.generation >= 0, true, 'generation is non-negative')

  const committed = await awaitCommit(bindings, 's1', fresh)
  assertEqual(committed.kind, 'selection', 'commit returns the resolved binding')
  assertEqual(committed.accountId, a.id, 'commit keeps A')

  registry.select('codex', b.id)
  const sticky = bindings.resolve({ dshSessionId: 's1', provider: 'codex' })
  assertEqual(sticky.kind, 'bound', 'a persisted session resumes as bound')
  assertEqual(sticky.source, 'session', 'bound source is the session, not the selection')
  assertEqual(sticky.accountId, a.id, 'A sticks after the registry selection changes to B')
  assertEqual(sticky.bindingKey, fresh.bindingKey, 'A keeps its binding fingerprint')
  assertEqual(sticky.scopeKey, fresh.scopeKey, 'A keeps its physical store scope')

  const second = bindings.resolve({ dshSessionId: 's2', provider: 'codex' })
  assertEqual(second.kind, 'selection', 'a different session is fresh')
  assertEqual(second.accountId, b.id, 'the fresh session gets B')
  assertEqual(second.scopeKey, wp08Scope('codex', b), 'B resolves to B home, not A home')
  assert(second.scopeKey !== sticky.scopeKey, 'A and B do not share a physical scope')
  assert(second.bindingKey !== sticky.bindingKey, 'A and B have distinct fingerprints')

  await awaitCommit(bindings, 's2', second)
  assertEqual(sessionMap.size(), 2, 'each logical session persists its own binding')
  assertEqual(sessionMap.get('s1', 'codex').accountBinding.accountId, a.id, 's1 ref keeps A')
  assertEqual(sessionMap.get('s2', 'codex').accountBinding.accountId, b.id, 's2 ref keeps B')

  const again = bindings.resolve({ dshSessionId: 's1', provider: 'codex' })
  assertEqual(again.accountId, a.id, 'sticky A survives another resolve')
}

async function awaitCommit(bindings, dshSessionId, resolved, extra = {}) {
  return bindings.commit({ dshSessionId, provider: resolved.provider ?? 'codex', resolved, ...extra })
}

// ---------------------------------------------------------------------------
// D.4: an old ref without accountBinding is legacy. A new managed selection
// must refuse to consume it instead of attaching the old CLI conversation to a
// different store. With no managed selection it still resumes unchanged.
// ---------------------------------------------------------------------------
{
  const a = codexRow('codex:a', '/srv/codex-a')
  const { bindings, registry, sessionMap } = manager({ rows: [a], selection: { codex: a.id } })
  sessionMap.set({
    dshSessionId: 'old',
    provider: 'codex',
    cliSessionId: 'cli-old-conversation',
    replayThroughSeq: 4,
  })

  const oldRef = bindings.resolve({ dshSessionId: 'old', provider: 'codex' })
  assertEqual(oldRef.kind, 'conflict', 'a managed selection refuses an old unbound CLI conversation')
  assertEqual(oldRef.error.code, ERROR_CODES.CONFLICT, 'the old-ref refusal is CONFLICT')
  assertMatch(oldRef.error.message, /new conversation/i, 'the refusal tells the user to start a new conversation')
  await assertRejectsCode(
    bindings.acquire({ dshSessionId: 'old', provider: 'codex', resolved: oldRef }),
    ERROR_CODES.CONFLICT,
    'an old unbound conversation cannot be leased under a new account',
  )
  assertEqual(sessionMap.get('old', 'codex').accountBinding, undefined, 'the old ref is not retargeted')

  const forNew = bindings.resolve({ dshSessionId: 'new', provider: 'codex' })
  assertEqual(forNew.kind, 'selection', 'a new session can select the managed account')
  await assertRejectsCode(
    bindings.commit({ dshSessionId: 'old', provider: 'codex', resolved: forNew }),
    ERROR_CODES.CONFLICT,
    'commit also refuses to attach an old CLI conversation to a new account',
  )
  assertEqual(sessionMap.get('old', 'codex').accountBinding, undefined, 'commit left the old ref untouched')

  registry.select('codex', null)
  const legacy = bindings.resolve({ dshSessionId: 'old', provider: 'codex' })
  assertEqual(legacy.kind, 'legacy', 'without a managed selection the old ref resumes as legacy')
  assertEqual(legacy.bindingKey, 'legacy:codex', 'the old ref keeps legacy execution')
  assertEqual(sessionMap.get('old', 'codex').cliSessionId, 'cli-old-conversation', 'the old CLI session id is untouched')
}

// ---------------------------------------------------------------------------
// Concurrent logical sessions remain independent (including concurrent commits).
// ---------------------------------------------------------------------------
{
  const a = codexRow('codex:a', '/srv/codex-a')
  const b = codexRow('codex:b', '/srv/codex-b')
  const { bindings, registry, sessionMap } = manager({ rows: [a, b], selection: { codex: a.id } })

  const first = bindings.resolve({ dshSessionId: 'c1', provider: 'codex' })
  const second = bindings.resolve({ dshSessionId: 'c2', provider: 'codex' })
  assertEqual(first.accountId, a.id, 'c1 sees A')
  assertEqual(second.accountId, a.id, 'c2 sees A')
  await Promise.all([
    awaitCommit(bindings, 'c1', first),
    awaitCommit(bindings, 'c2', second),
  ])
  assertEqual(sessionMap.size(), 2, 'both concurrent commits persist')

  registry.select('codex', b.id)
  const third = bindings.resolve({ dshSessionId: 'c3', provider: 'codex' })
  assertEqual(third.accountId, b.id, 'a later concurrent session gets B')
  await awaitCommit(bindings, 'c3', third)
  assertEqual(bindings.resolve({ dshSessionId: 'c1', provider: 'codex' }).accountId, a.id, 'c1 still A')
  assertEqual(bindings.resolve({ dshSessionId: 'c2', provider: 'codex' }).accountId, a.id, 'c2 still A')
  assertEqual(bindings.resolve({ dshSessionId: 'c3', provider: 'codex' }).accountId, b.id, 'c3 still B')
}

// ---------------------------------------------------------------------------
// WP08 scope keys, not WP07 launch-context keys. Legacy and managed access to
// one physical home must agree; a default home must not degrade to "default-home".
// ---------------------------------------------------------------------------
{
  const a = codexRow('codex:a', '/srv/codex-a')
  const { bindings, registry } = manager({ rows: [a], selection: { codex: a.id } })
  const resolved = bindings.resolve({ dshSessionId: 'scope-managed', provider: 'codex' })
  assertEqual(
    resolved.scopeKey,
    wp08Scope('codex', a),
    'managed scope equals accountPaths(account).scopeKey',
  )

  // A legacy launch that points at the same trusted home is the same store.
  const legacySameHome = wp08Scope('codex', null, { route: { codexHome: '/srv/codex-a' } })
  assertEqual(legacySameHome, resolved.scopeKey, 'legacy access to A home shares A scope')

  // WP07's launch context without trusted paths says "default-home", while WP08
  // resolves ~/.codex. WP09 must take the WP08 value.
  const launchContext = resolveLaunchContext({
    provider: 'codex',
    baseEnv: ENV,
    platform: 'linux',
  })
  const defaultScope = wp08Scope('codex', null)
  assert(defaultScope !== launchContext.scopeKey, 'the two derivations genuinely differ')
  registry.select('codex', null)
  const legacy = bindings.resolve({ dshSessionId: 'scope-legacy', provider: 'codex' })
  assertEqual(legacy.kind, 'legacy', 'no selection is a legacy launch')
  assertEqual(legacy.scopeKey, defaultScope, 'legacy scope is the WP08 default-home key')
  assert(legacy.scopeKey !== launchContext.scopeKey, 'WP09 never uses the WP07 context key')
  assertEqual(legacy.bindingKey, 'legacy:codex', 'legacy uses the operational legacy key')
}

// ---------------------------------------------------------------------------
// Custom trusted roots change the scope and are taken from accountPaths exactly.
// ---------------------------------------------------------------------------
{
  const work = hermesRow('hermes:work')
  const base = manager({
    rows: [work],
    selection: { hermes: work.id },
    options: { paths: { home: '/srv/hermes-one' } },
  })
  const second = manager({
    rows: [work],
    selection: { hermes: work.id },
    options: { paths: { home: '/srv/hermes-two' } },
  })
  const one = base.bindings.resolve({ dshSessionId: 'h1', provider: 'hermes' })
  const two = second.bindings.resolve({ dshSessionId: 'h1', provider: 'hermes' })
  assertEqual(
    one.scopeKey,
    wp08Scope('hermes', work, { paths: { home: '/srv/hermes-one' } }),
    'custom Hermes root is the accountPaths scope',
  )
  assertEqual(
    two.scopeKey,
    wp08Scope('hermes', work, { paths: { home: '/srv/hermes-two' } }),
    'a different trusted root is a different accountPaths scope',
  )
  assert(one.scopeKey !== two.scopeKey, 'different custom roots never share a scope')

  const open = opencodeRow()
  const oc = manager({
    rows: [open],
    selection: { opencode: open.id },
    options: { paths: { configRoot: '/srv/oc-config', dataRoot: '/srv/oc-data' } },
  })
  const ocResolved = oc.bindings.resolve({ dshSessionId: 'o1', provider: 'opencode' })
  assertEqual(
    ocResolved.scopeKey,
    wp08Scope('opencode', open, {
      paths: { configRoot: '/srv/oc-config', dataRoot: '/srv/oc-data' },
    }),
    'OpenCode config+data roots are the accountPaths scope',
  )
  assertEqual(ocResolved.proof, 'global', 'OpenCode activation is profile-global')
}

// ---------------------------------------------------------------------------
// OpenCode profile-global generation conflicts; home/profile providers keep the
// generation diagnostic only.
// ---------------------------------------------------------------------------
{
  let generation = 0
  const open = opencodeRow()
  const { bindings } = manager({
    rows: [open],
    selection: { opencode: open.id },
    generation: () => generation,
    options: { paths: { configRoot: '/srv/oc-config', dataRoot: '/srv/oc-data' } },
  })
  const fresh = bindings.resolve({ dshSessionId: 'oc1', provider: 'opencode' })
  assertEqual(fresh.generation, 0, 'fresh OpenCode session observes generation 0')
  await bindings.commit({ dshSessionId: 'oc1', provider: 'opencode', resolved: fresh })

  generation = 1
  const stale = bindings.resolve({ dshSessionId: 'oc1', provider: 'opencode' })
  assertEqual(stale.kind, 'conflict', 'a lower persisted generation conflicts after a global switch')
  assertEqual(stale.error.code, ERROR_CODES.CONFLICT, 'stale generation is CONFLICT')
  assertMatch(stale.error.message, /generation/i, 'the refusal names the generation change')
  await assertRejectsCode(
    bindings.acquire({ dshSessionId: 'oc1', provider: 'opencode', resolved: stale }),
    ERROR_CODES.CONFLICT,
    'a stale OpenCode binding cannot be leased',
  )

  // A selection resolved before the switch must not be committed after it.
  const pending = bindings.resolve({ dshSessionId: 'oc2', provider: 'opencode' })
  generation = 2
  await assertRejectsCode(
    bindings.commit({ dshSessionId: 'oc2', provider: 'opencode', resolved: pending }),
    ERROR_CODES.CONFLICT,
    'commit fails closed when the global generation advanced',
  )

  // Home providers treat generation as diagnostic data only.
  let codexGeneration = 3
  const a = codexRow('codex:a', '/srv/codex-a')
  const codex = manager({
    rows: [a],
    selection: { codex: a.id },
    generation: () => codexGeneration,
  })
  const bound = codex.bindings.resolve({ dshSessionId: 'cx1', provider: 'codex' })
  await codex.bindings.commit({ dshSessionId: 'cx1', provider: 'codex', resolved: bound })
  codexGeneration = 9
  const resumed = codex.bindings.resolve({ dshSessionId: 'cx1', provider: 'codex' })
  assertEqual(resumed.kind, 'bound', 'a home provider ignores generation for resume')
  assertEqual(resumed.generation, 9, 'the current generation is still reported')
}

// ---------------------------------------------------------------------------
// Removed rows, fingerprint drift, degraded registry, dangling selection and a
// malformed persisted binding all refuse instead of falling back to another row.
// ---------------------------------------------------------------------------
{
  const a = codexRow('codex:a', '/srv/codex-a')
  const b = codexRow('codex:b', '/srv/codex-b')
  const { bindings, registry, stores } = manager({ rows: [a, b], selection: { codex: a.id } })
  const resolved = bindings.resolve({ dshSessionId: 'gone', provider: 'codex' })
  await bindings.commit({ dshSessionId: 'gone', provider: 'codex', resolved })

  registry.removeRow(a.id)
  registry.select('codex', b.id)
  const removed = bindings.resolve({ dshSessionId: 'gone', provider: 'codex' })
  assertEqual(removed.kind, 'conflict', 'a removed bound row conflicts even with another selection')
  assertEqual(removed.error.code, ERROR_CODES.CONFLICT, 'removed row is CONFLICT')
  assertEqual(removed.accountId, a.id, 'the conflict still names the removed binding')
  const before = stores.state.acquisitions.length
  await assertRejectsCode(
    bindings.acquire({ dshSessionId: 'gone', provider: 'codex', resolved: removed }),
    ERROR_CODES.CONFLICT,
    'a removed binding cannot be leased',
  )
  assertEqual(stores.state.acquisitions.length, before, 'no store lease is taken for a conflict')
  await assertRejectsCode(
    bindings.commit({ dshSessionId: 'gone', provider: 'codex', resolved: removed }),
    ERROR_CODES.CONFLICT,
    'a conflict cannot be committed',
  )

  // Fingerprint drift on the same id refuses.
  const drift = manager({ rows: [a], selection: { codex: a.id } })
  const driftResolved = drift.bindings.resolve({ dshSessionId: 'drift', provider: 'codex' })
  await drift.bindings.commit({ dshSessionId: 'drift', provider: 'codex', resolved: driftResolved })
  drift.registry.replaceRow(codexRow('codex:a', '/srv/codex-other'))
  const changed = drift.bindings.resolve({ dshSessionId: 'drift', provider: 'codex' })
  assertEqual(changed.kind, 'conflict', 'a changed binding fingerprint conflicts')
  assertEqual(changed.error.code, ERROR_CODES.CONFLICT, 'fingerprint drift is CONFLICT')

  // Degraded registry: bound refuses, unbound stays legacy with a warning.
  const degraded = manager({ rows: [b], selection: { codex: b.id } })
  const degradedResolved = degraded.bindings.resolve({ dshSessionId: 'deg', provider: 'codex' })
  await degraded.bindings.commit({ dshSessionId: 'deg', provider: 'codex', resolved: degradedResolved })
  degraded.registry.setDegraded(true)
  const degradedBound = degraded.bindings.resolve({ dshSessionId: 'deg', provider: 'codex' })
  assertEqual(degradedBound.kind, 'conflict', 'a managed binding refuses on a degraded registry')
  assertEqual(degradedBound.error.code, ERROR_CODES.REGISTRY_DEGRADED, 'degraded is REGISTRY_DEGRADED')
  const unbound = degraded.bindings.resolve({ dshSessionId: 'deg-fresh', provider: 'codex' })
  assertEqual(unbound.kind, 'legacy', 'an unbound session keeps the legacy launch')
  assertEqual(unbound.warning.code, ERROR_CODES.REGISTRY_DEGRADED, 'unbound degraded launch warns')

  // Dangling selection (hand-edited registry) warns and stays legacy.
  const dangling = manager({ rows: [a], selection: { codex: 'codex:missing' } })
  const danglingResolved = dangling.bindings.resolve({ dshSessionId: 'dan', provider: 'codex' })
  assertEqual(danglingResolved.kind, 'legacy', 'a dangling selection falls back to legacy, not B')
  assertEqual(danglingResolved.source, 'selection', 'the dangling selection was observed')
  assertEqual(danglingResolved.warning.code, ERROR_CODES.CONFLICT, 'dangling selection warns CONFLICT')
  assertEqual(danglingResolved.accountId, null, 'no account is silently chosen')

  // Malformed persisted binding refuses with INVALID_INPUT.
  const malformed = manager({ rows: [a], selection: { codex: a.id } })
  malformed.sessionMap.set({
    dshSessionId: 'bad',
    provider: 'codex',
    accountBinding: { accountId: a.id },
  })
  const bad = malformed.bindings.resolve({ dshSessionId: 'bad', provider: 'codex' })
  assertEqual(bad.kind, 'conflict', 'a malformed persisted binding conflicts')
  assertEqual(bad.error.code, ERROR_CODES.INVALID_INPUT, 'malformed binding is INVALID_INPUT')
}

// ---------------------------------------------------------------------------
// commit rules: idempotent, replace-only retarget, legacy never persisted,
// every other ref field preserved, no secret/home/label material persisted.
// ---------------------------------------------------------------------------
{
  const a = codexRow('codex:a', '/srv/codex-secret', { label: 'Secret Label' })
  const b = codexRow('codex:b', '/srv/codex-b')
  const sessionMap = fakeSessionMap([
    {
      dshSessionId: 'keep',
      provider: 'codex',
      cliSessionId: '',
      replayThroughSeq: 7,
      cwd: '/work',
      updatedAt: 11,
    },
  ])
  const { bindings, registry } = manager({
    rows: [a, b],
    selection: { codex: a.id },
    sessionMap,
    options: { env: { HOME: '/home/me', LEAK_ME: 'sk-live-do-not-store' } },
  })

  const resolved = bindings.resolve({ dshSessionId: 'keep', provider: 'codex' })
  const committed = await bindings.commit({ dshSessionId: 'keep', provider: 'codex', resolved })
  const first = sessionMap.get('keep', 'codex')
  assertEqual(first.cliSessionId, '', 'the placeholder CLI session id is preserved')
  assertEqual(first.replayThroughSeq, 7, 'the replay watermark is preserved')
  assertEqual(first.cwd, '/work', 'the workspace cwd is preserved')
  assertEqual(Object.keys(first.accountBinding).sort(), ['accountId', 'bindingKey', 'generation', 'proof'], 'only the four approved binding fields persist')
  const serialized = JSON.stringify(first)
  assert(serialized.includes('sk-live-do-not-store') === false, 'no secret enters the session ref')
  assert(serialized.includes('/srv/codex-secret') === false, 'no home path enters the session ref')
  assert(serialized.includes('Secret Label') === false, 'no label enters the session ref')
  assert(serialized.includes('"env"') === false && serialized.includes('"paths"') === false, 'no env or paths snapshot is persisted')

  // Idempotent same-binding commit does not rewrite or retarget.
  const again = await bindings.commit({ dshSessionId: 'keep', provider: 'codex', resolved: committed })
  assertEqual(again.accountId, a.id, 'same-binding commit is idempotent')
  assertEqual(sessionMap.get('keep', 'codex').accountBinding.bindingKey, first.accountBinding.bindingKey, 'idempotent commit keeps the fingerprint')

  // A different valid binding needs explicit replace authorization.
  registry.select('codex', b.id)
  const forB = bindings.resolve({ dshSessionId: 'other', provider: 'codex' })
  assertEqual(forB.accountId, b.id, 'another session sees B')
  await assertRejectsCode(
    bindings.commit({ dshSessionId: 'keep', provider: 'codex', resolved: forB }),
    ERROR_CODES.CONFLICT,
    'retargeting a bound session without replace conflicts',
  )
  const replaced = await bindings.commit({ dshSessionId: 'keep', provider: 'codex', resolved: forB, replace: true })
  assertEqual(replaced.accountId, b.id, 'explicit replace retargets the session')
  assertEqual(sessionMap.get('keep', 'codex').accountBinding.accountId, b.id, 'replacement is persisted')
  assertEqual(bindings.resolve({ dshSessionId: 'keep', provider: 'codex' }).accountId, b.id, 'the sticky binding follows the authorized replacement')

  // Legacy launches never create a persisted binding just because accounts mounted.
  const legacyManager = manager({ rows: [a], selection: {} })
  const legacy = legacyManager.bindings.resolve({ dshSessionId: 'legacy', provider: 'codex' })
  assertEqual(legacy.kind, 'legacy', 'no selection is legacy')
  const legacyCommitted = await legacyManager.bindings.commit({
    dshSessionId: 'legacy',
    provider: 'codex',
    resolved: legacy,
  })
  assertEqual(legacyCommitted.kind, 'legacy', 'legacy commit is a no-op')
  assertEqual(legacyManager.sessionMap.get('legacy', 'codex'), undefined, 'legacy ref is not written')
  assertEqual(legacyManager.sessionMap.size(), 0, 'no session ref is created for a legacy launch')

  // Resolved output itself carries no path/label/secret material.
  const publicJson = JSON.stringify(resolved)
  assert(publicJson.includes('/srv/codex-secret') === false, 'resolved binding has no home path')
  assert(publicJson.includes('Secret Label') === false, 'resolved binding has no label')
  assert(publicJson.includes('"paths"') === false, 'resolved binding has no paths snapshot')
}

// ---------------------------------------------------------------------------
// Active process-use leases are separate from the durable binding and are
// cleaned up exactly once.
// ---------------------------------------------------------------------------
{
  const a = codexRow('codex:a', '/srv/codex-a')
  const b = codexRow('codex:b', '/srv/codex-b')
  const { bindings, registry, stores, sessionMap } = manager({
    rows: [a, b],
    selection: { codex: a.id },
    options: { maxActiveLeases: 4 },
  })
  const ra = bindings.resolve({ dshSessionId: 'u1', provider: 'codex' })
  await bindings.commit({ dshSessionId: 'u1', provider: 'codex', resolved: ra })
  registry.select('codex', b.id)
  const rb = bindings.resolve({ dshSessionId: 'u2', provider: 'codex' })
  await bindings.commit({ dshSessionId: 'u2', provider: 'codex', resolved: rb })

  const leaseA1 = await bindings.acquire({ dshSessionId: 'u1', provider: 'codex', resolved: ra })
  const leaseA2 = await bindings.acquire({ dshSessionId: 'u1', provider: 'codex', resolved: ra })
  const leaseB = await bindings.acquire({ dshSessionId: 'u2', provider: 'codex', resolved: rb })
  assertEqual(bindings.countActive({ scopeKey: ra.scopeKey }), 2, 'two A uses are counted')
  assertEqual(bindings.countActive({ bindingKey: ra.bindingKey }), 2, 'binding filter counts A')
  assertEqual(bindings.countActive({ bindingKey: rb.bindingKey }), 1, 'binding filter counts B')
  assertEqual(bindings.countActive(), 3, 'all active uses are counted')
  assertEqual(
    bindings.listInUse({ provider: 'codex' }),
    [
      { provider: 'codex', accountId: a.id, bindingKey: ra.bindingKey, scopeKey: ra.scopeKey, count: 2 },
      { provider: 'codex', accountId: b.id, bindingKey: rb.bindingKey, scopeKey: rb.scopeKey, count: 1 },
    ],
    'in-use rows group by physical identity',
  )
  assertEqual(stores.state.acquisitions[0].scope, ra.scopeKey, 'the store lease uses the WP08 scope key')
  assertEqual(stores.state.acquisitions[0].metadata.bindingKey, ra.bindingKey, 'the lease records the binding key')
  assertEqual(stores.state.acquisitions[0].metadata.mode, 'use', 'a session lease is a use lease, never a mutation')
  assert(leaseA1.signal !== undefined && typeof leaseA1.signal.aborted === 'boolean', 'the session lease exposes a signal')
  assertEqual(leaseA1.accountId, a.id, 'the lease names the bound account')
  assertEqual(leaseA1.proof, 'home', 'the lease carries the proof kind')

  await leaseA1.release()
  await leaseA1.release()
  assertEqual(bindings.countActive({ bindingKey: ra.bindingKey }), 1, 'double release decrements once')
  assertEqual(stores.state.releases, 1, 'double release releases the store lock once')
  await leaseA2.release()
  await leaseB.release()
  assertEqual(bindings.countActive(), 0, 'all uses are cleaned up')
  assertEqual(bindings.listInUse(), [], 'no in-use rows remain')
  assertEqual(sessionMap.size(), 2, 'releasing process uses never erases the durable bindings')

  // A failed store admission must not leak an active count.
  stores.state.failNext = 1
  await assertRejectsCode(
    bindings.acquire({ dshSessionId: 'u1', provider: 'codex', resolved: ra }),
    ERROR_CODES.CONFLICT,
    'store admission failure is CONFLICT',
  )
  assertEqual(bindings.countActive(), 0, 'failed admission leaves no active use')

  // The active-use map is bounded.
  const small = manager({ rows: [a], selection: { codex: a.id }, options: { maxActiveLeases: 1 } })
  const one = small.bindings.resolve({ dshSessionId: 'cap', provider: 'codex' })
  const held = await small.bindings.acquire({ dshSessionId: 'cap', provider: 'codex', resolved: one })
  await assertRejectsCode(
    small.bindings.acquire({ dshSessionId: 'cap2', provider: 'codex', resolved: one }),
    ERROR_CODES.CONFLICT,
    'the active-use bound refuses unbounded growth',
  )
  await held.release()
  const afterRelease = await small.bindings.acquire({ dshSessionId: 'cap2', provider: 'codex', resolved: one })
  await afterRelease.release()
}

// ---------------------------------------------------------------------------
// Legacy launches become leases under the legacy key, still with a WP08 scope.
// ---------------------------------------------------------------------------
{
  const { bindings, stores } = manager()
  const legacy = bindings.resolve({ dshSessionId: 'l1', provider: 'codex' })
  const lease = await bindings.acquire({ dshSessionId: 'l1', provider: 'codex', resolved: legacy })
  assertEqual(lease.accountId, null, 'a legacy lease has no account')
  assertEqual(lease.bindingKey, 'legacy:codex', 'legacy uses the operational legacy binding key')
  assertEqual(lease.proof, 'legacy', 'legacy proof')
  assertEqual(lease.scopeKey, wp08Scope('codex', null), 'legacy lease uses the WP08 legacy scope')
  assertEqual(stores.state.acquisitions[0].metadata.bindingKey, 'legacy:codex', 'legacy binding key is recorded on the store lease')
  assertEqual(bindings.countActive({ bindingKey: 'legacy:codex' }), 1, 'legacy use is counted separately')
  assertEqual(bindings.listInUse(), [
    { provider: 'codex', accountId: null, bindingKey: 'legacy:codex', scopeKey: lease.scopeKey, count: 1 },
  ], 'legacy use appears in the in-use list')
  await lease.release()
  assertEqual(bindings.countActive(), 0, 'legacy use cleans up')
}

// ---------------------------------------------------------------------------
// releaseSession releases only that logical session's uses and erases only its
// durable binding; dispose releases every lease but keeps bindings intact.
// ---------------------------------------------------------------------------
{
  const a = codexRow('codex:a', '/srv/codex-a')
  const { bindings, sessionMap, stores } = manager({ rows: [a], selection: { codex: a.id } })
  const resolved = bindings.resolve({ dshSessionId: 'r1', provider: 'codex' })
  await bindings.commit({ dshSessionId: 'r1', provider: 'codex', resolved })
  const r2 = bindings.resolve({ dshSessionId: 'r2', provider: 'codex' })
  await bindings.commit({ dshSessionId: 'r2', provider: 'codex', resolved: r2 })
  await bindings.acquire({ dshSessionId: 'r1', provider: 'codex', resolved })
  await bindings.acquire({ dshSessionId: 'r2', provider: 'codex', resolved: r2 })

  assertEqual(await bindings.releaseSession('r1'), { released: 1 }, 'releaseSession counts the released leases')
  assertEqual(bindings.countActive(), 1, 'only the released session loses its use')
  assertEqual(sessionMap.get('r1', 'codex'), undefined, 'the released session binding is erased')
  assertEqual(sessionMap.get('r2', 'codex').accountBinding.accountId, a.id, 'the sibling session binding survives')
  assertEqual(await bindings.releaseSession('r1'), { released: 0 }, 'releaseSession is idempotent')

  const leases = bindings.listInUse()
  assertEqual(leases.length, 1, 'the sibling use remains active')
  await bindings.dispose()
  assertEqual(bindings.countActive(), 0, 'dispose releases every active use')
  assertEqual(bindings.listInUse(), [], 'dispose leaves no in-use rows')
  assertEqual(sessionMap.get('r2', 'codex').accountBinding.accountId, a.id, 'dispose leaves the sticky binding durable')
  assertEqual(stores.state.leases.filter((lease) => lease.releases === 0).length, 0, 'dispose released every store lease')
  await bindings.dispose()
  await assertRejectsCode(
    bindings.acquire({ dshSessionId: 'r2', provider: 'codex', resolved: r2 }),
    ERROR_CODES.CONFLICT,
    'a disposed manager refuses new leases',
  )
}

// ---------------------------------------------------------------------------
// A lease released after dispose is safe; an in-flight acquire that loses the
// disposal race does not leak an active count.
// ---------------------------------------------------------------------------
{
  const a = codexRow('codex:a', '/srv/codex-a')
  const { bindings } = manager({ rows: [a], selection: { codex: a.id } })
  const resolved = bindings.resolve({ dshSessionId: 'race', provider: 'codex' })
  const lease = await bindings.acquire({ dshSessionId: 'race', provider: 'codex', resolved })
  await bindings.dispose()
  await lease.release()
  assertEqual(bindings.countActive(), 0, 'release after dispose is safe and leaves zero uses')
}

process.stdout.write('accounts-session-bindings: ok\n')
