/**
 * WP33 account-scoped read sources.
 *
 * These tests pin the physical roots that model catalogs, quota and usage
 * reads must share with the launch context. The resolver is pure; it never
 * spawns a CLI, reads a credential store or rewrites global history.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSourceResolver, SOURCE_OPERATIONS } from '../src/accounts/sources.js'
import { accountsCacheKey } from '../src/accounts/cache.js'
import { createGrokAccounts } from '../src/accounts/grok-accounts.js'
import { AccountError } from '../src/accounts/types.js'

const PLATFORM = 'linux'
const ENV = { HOME: '/home/tester', PATH: '/usr/bin' }

function row(provider, suffix, binding) {
  return { id: `${provider}:${suffix}`, provider, label: suffix, binding }
}

function registryFor(rows, selection = {}) {
  const byId = new Map(rows.map((entry) => [entry.id, entry]))
  return {
    degraded: false,
    get(id) {
      return byId.get(id)
    },
    selection(provider) {
      return selection[provider]
    },
  }
}

function resolverFor(rows, selection, config = {}, extra = {}) {
  return createSourceResolver({
    registry: registryFor(rows, selection),
    config,
    now: () => 1234,
    platform: PLATFORM,
    env: ENV,
    ...extra,
  })
}

function grokRows() {
  return [
    row('grok', 'work', { kind: 'grokHome', grokHome: '/profiles/grok-work' }),
    row('grok', 'personal', { kind: 'grokHome', grokHome: '/profiles/grok-personal' }),
  ]
}

test('five CLIs resolve model, quota and usage roots from the same account scope', () => {
  const routes = {
    codex: { home: '/profiles/codex-work' },
    grok: { home: '/profiles/grok-work' },
    omp: { home: '/profiles/omp-work' },
    hermes: { home: '/profiles/hermes-work' },
    opencode: { configRoot: '/profiles/opencode-config', dataRoot: '/profiles/opencode-data' },
  }
  const rows = [
    row('codex', 'work', { kind: 'codexHome', codexHome: '/profiles/codex-work' }),
    row('grok', 'work', { kind: 'grokHome', grokHome: '/profiles/grok-work' }),
    row('omp', 'work', {
      kind: 'ompCredential', providerId: 'xai', credentialId: 7, profile: 'work',
    }),
    row('hermes', 'work', {
      kind: 'hermesCredential', providerId: 'xai', entryId: 'abc123', profile: 'work',
    }),
    row('opencode', 'work', {
      kind: 'opencodeCredential', integrationId: 'xai', credentialId: 'cred-1',
    }),
  ]
  const selector = Object.fromEntries(rows.map((entry) => [entry.provider, entry.id]))
  const resolver = resolverFor(rows, selector)

  for (const provider of ['codex', 'grok', 'omp', 'hermes', 'opencode']) {
    const context = resolver.resolve({ provider, route: routes[provider] })
    assert.equal(context.provider, provider)
    assert.equal(context.accountId, `${provider}:work`)
    assert.equal(context.mode, 'managed')
    assert.equal(context.scopeKey.length, 64, `${provider} scope is an opaque digest`)
    assert.equal(context.cacheProvider, provider)

    for (const operation of SOURCE_OPERATIONS) {
      const key = resolver.cacheKey(context, operation)
      assert.equal(key, accountsCacheKey({
        provider,
        op: operation,
        scopeKey: context.scopeKey,
        accountId: context.accountId,
      }))
      assert.ok(!key.includes('/profiles/'), 'keys never expose a physical path')
    }

    const accountRoots = [
      context.paths.home,
      context.paths.configRoot,
      context.paths.dataRoot,
      context.paths.sessions,
      context.models.cacheFile,
      context.usage.dir,
    ].filter((value) => typeof value === 'string' && value !== '')
    assert.ok(accountRoots.length > 0, `${provider} exposes at least one physical root`)
    assert.equal(context.models.scopeKey, context.scopeKey)
    assert.equal(context.quota.scopeKey, context.scopeKey)
    assert.equal(context.usage.scopeKey, context.scopeKey)
    assert.equal(context.attribution.retrospective, false)
    assert.equal(context.attribution.historical, 'source-scoped')
  }
})

test('two Grok homes get distinct catalogs, quota paths and cache keys', () => {
  const [work, personal] = grokRows()
  const resolver = resolverFor([work, personal])

  const a = resolver.resolve({ provider: 'grok', accountId: work.id })
  const b = resolver.resolve({ provider: 'grok', accountId: personal.id })

  assert.equal(a.paths.home, '/profiles/grok-work')
  assert.equal(b.paths.home, '/profiles/grok-personal')
  assert.equal(a.models.cacheFile, '/profiles/grok-work/models_cache.json')
  assert.equal(b.models.cacheFile, '/profiles/grok-personal/models_cache.json')
  assert.equal(a.usage.dir, '/profiles/grok-work/sessions')
  assert.equal(b.usage.dir, '/profiles/grok-personal/sessions')
  assert.notEqual(a.scopeKey, b.scopeKey)
  assert.notEqual(resolver.cacheKey(a, 'models'), resolver.cacheKey(b, 'models'))
})

test('selection resolves a managed account; a dangling selection stays legacy with a warning', () => {
  const [work] = grokRows()
  const selected = resolverFor([work], { grok: 'grok:work' })
  const context = selected.resolve({ provider: 'grok' })
  assert.equal(context.accountId, 'grok:work')
  assert.equal(context.source, 'selection')

  const dangling = resolverFor([work], { grok: 'grok:missing' })
  const legacy = dangling.resolve({ provider: 'grok' })
  assert.equal(legacy.accountId, null)
  assert.equal(legacy.mode, 'legacy')
  assert.equal(legacy.source, 'legacy')
  assert.equal(legacy.warnings[0].code, 'CONFLICT')
  assert.equal(legacy.attribution.retrospective, false)
})

test('an unknown explicit account fails closed instead of reading another store', () => {
  const resolver = resolverFor(grokRows())
  assert.throws(
    () => resolver.resolve({ provider: 'grok', accountId: 'grok:missing' }),
    (error) => error instanceof AccountError && error.code === 'CONFLICT',
  )
  assert.throws(
    () => resolver.resolve({ provider: 'grok', accountId: 'codex:work' }),
    (error) => error instanceof AccountError && error.code === 'CONFLICT',
  )
})

test('trusted route/config overrides win and are labeled external', () => {
  const resolver = resolverFor([], {}, {
    providers: { grok: { home: '/config/grok-home' } },
    grokUsageDir: '/config/grok-usage',
  })

  const context = resolver.resolve({
    provider: 'grok',
    route: {
      modelsCacheFile: '/route/grok-models.json',
      usageDir: '/route/grok-usage',
    },
  })

  assert.equal(context.paths.home, '/config/grok-home')
  assert.equal(context.models.cacheFile, '/route/grok-models.json')
  assert.equal(context.usage.dir, '/route/grok-usage')
  assert.ok(context.overrides.includes('route.modelsCacheFile'))
  assert.ok(context.overrides.includes('route.usageDir'))
  assert.ok(context.overrides.includes('providers.grok.home'))
  assert.equal(context.models.external, true)
  assert.equal(context.usage.external, true)
})

test('a supplied scopeKey must match the derived scope', () => {
  const [work] = grokRows()
  const resolver = resolverFor([work])
  const context = resolver.resolve({ provider: 'grok', accountId: work.id })

  const same = resolver.resolve({
    provider: 'grok', accountId: work.id, scopeKey: context.scopeKey,
  })
  assert.equal(same.scopeKey, context.scopeKey)

  assert.throws(
    () => resolver.resolve({ provider: 'grok', accountId: work.id, scopeKey: 'f'.repeat(64) }),
    (error) => error instanceof AccountError && error.code === 'CONFLICT',
  )
})

test('cache keys are stable per operation and invalidate advances the scope generation', () => {
  const [work] = grokRows()
  const resolver = resolverFor([work])
  const first = resolver.resolve({ provider: 'grok', accountId: work.id })
  assert.equal(first.generation, 0)

  assert.equal(resolver.cacheKey(first, 'quota'), resolver.cacheKey(first, 'quota'))
  assert.notEqual(resolver.cacheKey(first, 'quota'), resolver.cacheKey(first, 'usage'))
  assert.equal(resolver.invalidate(first.scopeKey), 1)
  assert.equal(resolver.invalidate(first.scopeKey), 2)

  const next = resolver.resolve({ provider: 'grok', accountId: work.id })
  assert.equal(next.generation, 2)
  assert.equal(next.paths.home, first.paths.home, 'invalidation never changes the physical source')
})

test('the legacy default is never attributed to the selected account', () => {
  const [work] = grokRows()
  const resolver = resolverFor([work], { grok: work.id })

  const legacy = resolver.resolve({ provider: 'grok', accountId: null })
  assert.equal(legacy.accountId, null)
  assert.equal(legacy.mode, 'legacy')
  assert.equal(legacy.paths.home, '/home/tester/.grok')
  assert.equal(legacy.usage.dir, '/home/tester/.grok/sessions')
  assert.equal(legacy.attribution.accountScoped, false)

  const managed = resolver.resolve({ provider: 'grok' })
  assert.equal(managed.accountId, work.id)
  assert.notEqual(managed.scopeKey, legacy.scopeKey)
  assert.equal(managed.attribution.accountScoped, true)
})

test('the resolver shares the effective default home with the Grok read adapter', async () => {
  const resolver = resolverFor([], {}, { providers: { grok: { home: '/config/grok-home' } } })
  const context = resolver.resolve({ provider: 'grok' })
  assert.equal(context.paths.home, '/config/grok-home')

  const adapter = createGrokAccounts({
    env: { ...ENV },
    platform: PLATFORM,
    config: { providers: { grok: { home: '/config/grok-home' } } },
    runCapture: async () => ({ stdout: 'You are not authenticated.\n' }),
    readFile: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    },
  })
  const result = await adapter.listAccounts()
  assert.equal(result.accounts[0].bindingKind, 'default')
})
