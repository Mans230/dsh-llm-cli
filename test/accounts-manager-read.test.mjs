/**
 * WP12: manager read orchestration.
 *
 * The manager aggregates the five read adapters, keeps a server-only directory
 * from opaque public ids to native locators, synthesizes the Codex/Grok host
 * default row, and returns a partial snapshot at a soft deadline without
 * blanking healthy providers. It never writes the registry or starts a login.
 *
 * Every adapter/registry here is a local fake; no CLI, credential store,
 * network or real account is touched.
 */
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { createAccountsManager } from '../src/accounts/manager.js'
import { accountsCacheKey } from '../src/accounts/cache.js'
import { projectAccountsPayload } from '../src/accounts/public-view.js'
import { AccountError } from '../src/accounts/types.js'

const NOW = 1_700_000_000_000
const PROVIDERS = ['codex', 'grok', 'opencode', 'omp', 'hermes']

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Deterministic account paths seam: no filesystem, no ambient env. */
function scopedPaths() {
  function resolveOne(input) {
    const provider = input.provider
    const account = input.account
    let suffix = 'default'
    if (account && account.binding) {
      const binding = account.binding
      if (typeof binding.codexHome === 'string') suffix = `home:${binding.codexHome}`
      else if (typeof binding.grokHome === 'string') suffix = `home:${binding.grokHome}`
      else if (typeof binding.profile === 'string') suffix = `profile:${binding.profile}`
      else if (binding.kind === 'opencodeCredential') suffix = `credential:${binding.credentialId}`
      else if (binding.kind === 'ompCredential') suffix = `credential:${binding.credentialId}`
      else if (binding.kind === 'hermesCredential') suffix = `credential:${binding.entryId}`
    }
    const scopeKey = `scope:${provider}:${suffix}`
    return {
      provider,
      id: account?.id ?? `${provider}:default`,
      accountId: account?.id ?? null,
      isDefault: !account,
      visible: true,
      bindingKind: account?.binding?.kind ?? 'default',
      mode: account ? 'managed' : 'legacy',
      profile: account?.binding?.profile ?? null,
      source: 'test',
      sources: {},
      overrideLabels: [],
      paths: {},
      scopeRoots: {},
      scopeKey,
      defaultRow: {
        id: `${provider}:default`,
        provider,
        label: 'Host default',
        authType: 'unknown',
        binding: { kind: 'default' },
        source: 'host-default',
        visible: true,
      },
      warnings: [],
    }
  }
  return {
    accountPaths(input) {
      return resolveOne(input)
    },
    effectiveDefaultPaths(provider, options = {}) {
      return resolveOne({ ...options, provider, account: null, mode: 'legacy' })
    },
  }
}

function emptyAdapter(provider, overrides = {}) {
  const calls = overrides.calls ?? []
  const capabilities = {
    list: true,
    add: false,
    use: false,
    remove: false,
    reAuth: false,
    deleteData: false,
    ...(overrides.capabilities ?? {}),
  }
  return {
    provider,
    capabilities,
    calls,
    async listAccounts(input = {}) {
      calls.push({ op: 'list', provider, input })
      if (typeof overrides.list === 'function') return overrides.list(input)
      const accounts = Array.isArray(input.accounts) ? input.accounts : []
      return {
        provider,
        status: accounts.length > 0 ? 'ok' : 'empty',
        accounts: [],
        warnings: [],
        errors: [],
        checkedAt: NOW,
      }
    },
    async statusAccount(input = {}) {
      calls.push({ op: 'status', provider, input })
      if (typeof overrides.status === 'function') return overrides.status(input)
      return { status: input.account?.status ?? 'unknown', checkedAt: NOW, account: input.account }
    },
    async addAccount() {
      calls.push({ op: 'add', provider })
      throw new AccountError('NOT_SUPPORTED', 'add is not supported')
    },
    async useAccount() {
      calls.push({ op: 'use', provider })
      throw new AccountError('NOT_SUPPORTED', 'use is not supported')
    },
    async removeAccount() {
      calls.push({ op: 'remove', provider })
      throw new AccountError('NOT_SUPPORTED', 'remove is not supported')
    },
    async reAuthAccount() {
      calls.push({ op: 'reauth', provider })
      throw new AccountError('NOT_SUPPORTED', 'reauth is not supported')
    },
    async deleteAccountData() {
      calls.push({ op: 'delete', provider })
      throw new AccountError('NOT_SUPPORTED', 'delete is not supported')
    },
  }
}

function allAdapters(overrides = {}) {
  const adapters = {}
  for (const provider of PROVIDERS) adapters[provider] = emptyAdapter(provider, overrides[provider])
  return adapters
}

function fakeRegistry({ rows = {}, selection = {}, degraded = false, calls = [], throwList = false } = {}) {
  const byProvider = (provider) => (Array.isArray(rows[provider]) ? rows[provider] : [])
  const all = () => PROVIDERS.flatMap(byProvider)
  return {
    calls,
    get degraded() {
      return degraded
    },
    get degradedReason() {
      return degraded ? 'corrupt' : null
    },
    list(provider) {
      calls.push({ op: 'list', provider })
      if (throwList) throw new AccountError('REGISTRY_DEGRADED', 'registry is unreadable')
      return clone(provider === undefined ? all() : byProvider(provider))
    },
    get(id) {
      return clone(all().find((row) => row.id === id))
    },
    selection(provider) {
      calls.push({ op: 'selection', provider })
      if (provider !== undefined) return selection[provider]
      return clone(selection)
    },
    async upsert() {
      calls.push({ op: 'upsert' })
      throw new Error('mutating GET')
    },
    async remove() {
      calls.push({ op: 'remove' })
      throw new Error('mutating GET')
    },
    async select() {
      calls.push({ op: 'select' })
      throw new Error('mutating GET')
    },
    async reset() {
      calls.push({ op: 'reset' })
      throw new Error('mutating GET')
    },
  }
}

function registryRow(provider, suffix, overrides = {}) {
  return {
    id: `${provider}:${suffix}`,
    provider,
    label: `Account ${suffix}`,
    binding:
      provider === 'codex'
        ? { kind: 'codexHome', codexHome: `C:\\accounts\\${provider}\\${suffix}` }
        : provider === 'grok'
          ? { kind: 'grokHome', grokHome: `C:\\accounts\\${provider}\\${suffix}` }
          : { kind: 'default' },
    authType: 'oauth',
    source: 'manual',
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    ...overrides,
  }
}

function adapterRow(provider, id, overrides = {}) {
  return {
    id,
    provider,
    label: overrides.label ?? id,
    authType: overrides.authType ?? 'oauth',
    status: overrides.status ?? 'signed-in',
    bindingKind: overrides.bindingKind ?? 'unknown',
    activeScope: overrides.activeScope ?? 'spawn',
    selected: overrides.selected ?? false,
    inUseBySessions: 0,
    checkedAt: overrides.checkedAt ?? NOW,
    ...overrides,
  }
}

function publicRow(payload, provider) {
  const group = payload.providers.find((entry) => entry.id === provider)
  assert(group, `public payload has provider ${provider}`)
  return group.accounts
}

/** A cache seam plus a real-ish load result shape. */
function spyCache() {
  const calls = []
  return {
    calls,
    load(request) {
      calls.push({
        op: 'load',
        key: request.key,
        provider: request.provider,
        generation: request.generation,
        force: request.force === true,
      })
      return Promise.resolve()
        .then(() => request.loader(request.key, request.signal))
        .then((value) => ({
          value,
          hit: false,
          shared: false,
          stale: false,
          checkedAt: typeof value?.checkedAt === 'number' ? value.checkedAt : NOW,
          generation: request.generation,
        }))
    },
    peek() {
      return undefined
    },
    generationOf() {
      return 0
    },
    invalidate() {
      return 0
    },
    bumpGeneration() {
      return 1
    },
    async dispose() {
      calls.push({ op: 'dispose' })
    },
  }
}

// ---------------------------------------------------------------------------
// 1. 64-home cap + host-wide bounded read concurrency
// ---------------------------------------------------------------------------
{
  const registryRows = []
  for (let index = 0; index < 80; index += 1) {
    registryRows.push(registryRow('codex', `home-${index}`))
  }
  const registry = fakeRegistry({ rows: { codex: registryRows } })
  let codexInputCount = 0
  let codexNonDefaultCount = 0
  let active = 0
  let maxActive = 0
  const adapters = allAdapters()
  for (const provider of PROVIDERS) {
    const original = adapters[provider].listAccounts
    adapters[provider].listAccounts = async (input = {}) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        if (provider === 'codex') {
          codexInputCount = Array.isArray(input.accounts) ? input.accounts.length : 0
          codexNonDefaultCount = (input.accounts ?? []).filter(
            (row) => row.id !== 'codex:default',
          ).length
          await delay(25)
          const accounts = (input.accounts ?? []).map((row) => ({
            ...row,
            status: 'signed-in',
            checkedAt: NOW,
          }))
          return { provider, status: 'ok', accounts, warnings: [], errors: [], checkedAt: NOW }
        }
        await delay(25)
        return original(input)
      } finally {
        active -= 1
      }
    }
  }
  const manager = createAccountsManager({
    registry,
    adapters,
    paths: scopedPaths(),
    env: {},
    idSalt: 'test-salt',
    now: () => NOW,
    deadlineMs: 2_000,
  })
  const snapshot = await manager.list({ force: true })
  assertEqual(snapshot.providers.length, 5, 'all five providers are aggregated')
  assert(codexNonDefaultCount <= 64, 'at most 64 explicit homes are handed to the adapter')
  assertEqual(codexNonDefaultCount, 64, 'the 64-home cap keeps exactly 64 explicit homes')
  assertEqual(codexInputCount, 65, 'the Codex host default is additional to the home cap')
  assert(maxActive <= 4, `host-wide probes stay bounded (saw ${maxActive})`)
  assert(maxActive >= 2, 'the bounded pool still runs probes concurrently')
  const codex = snapshot.providers.find((entry) => entry.id === 'codex')
  assertEqual(codex.accounts.length, 65, 'the capped homes plus the default row are returned')
  assert(codex.notes.some((note) => note.code === 'PARTIAL'), 'the cap is visible as a safe note')
  await manager.dispose()
}

// ---------------------------------------------------------------------------
// 2. One bad provider must not blank the rest
// ---------------------------------------------------------------------------
{
  const adapters = allAdapters({
    codex: {
      async list() {
        throw new AccountError('SPAWN_FAILED', 'Codex read could not start')
      },
    },
    grok: {
      list() {
        return {
          provider: 'grok',
          status: 'ok',
          accounts: [
            adapterRow('grok', 'grok:work', {
              label: 'Work',
              bindingKind: 'grokHome',
              binding: { kind: 'grokHome', grokHome: 'C:\\accounts\\grok\\work' },
            }),
          ],
          warnings: [],
          errors: [],
          checkedAt: NOW,
        }
      },
    },
  })
  const manager = createAccountsManager({
    adapters,
    paths: scopedPaths(),
    env: {},
    idSalt: 'test-salt',
    now: () => NOW,
    deadlineMs: 2_000,
  })
  const snapshot = await manager.list({ force: true })
  const codex = snapshot.providers.find((entry) => entry.id === 'codex')
  const grok = snapshot.providers.find((entry) => entry.id === 'grok')
  assertEqual(codex.status, 'error', 'the bad provider reports an error snapshot')
  assert(codex.errors.length > 0, 'the bad provider carries a safe error')
  assert(codex.accounts.some((row) => row.id === 'codex:default'), 'even a failed Codex keeps its default row')
  assertEqual(grok.accounts.filter((row) => row.id !== 'grok:default').length, 1, 'the healthy provider still lists rows')
  assertEqual(grok.accounts.find((row) => row.id === 'grok:work').status, 'signed-in', 'healthy row state survives')
  assert(!snapshot.partial, 'a completed mixed snapshot is not marked partial')
  await manager.dispose()
}

// ---------------------------------------------------------------------------
// 3. Default row synthesis for Codex/Grok, even alongside explicit rows
// ---------------------------------------------------------------------------
{
  const adapters = allAdapters({
    codex: {
      list() {
        return {
          provider: 'codex',
          status: 'ok',
          accounts: [
            adapterRow('codex', 'codex:work', {
              label: 'Work',
              bindingKind: 'codexHome',
              binding: { kind: 'codexHome', codexHome: 'C:\\accounts\\codex\\work' },
            }),
          ],
          warnings: [],
          errors: [],
          checkedAt: NOW,
        }
      },
    },
    grok: {
      list() {
        return { provider: 'grok', status: 'empty', accounts: [], warnings: [], errors: [], checkedAt: NOW }
      },
    },
  })
  const manager = createAccountsManager({
    adapters,
    paths: scopedPaths(),
    env: {},
    idSalt: 'test-salt',
    now: () => NOW,
    deadlineMs: 2_000,
  })
  const snapshot = await manager.list({ force: true })
  const codex = snapshot.providers.find((entry) => entry.id === 'codex')
  const grok = snapshot.providers.find((entry) => entry.id === 'grok')
  const codexDefault = codex.accounts.find((row) => row.id === 'codex:default')
  const grokDefault = grok.accounts.find((row) => row.id === 'grok:default')
  assert(codexDefault, 'Codex always gets the host-default row')
  assert(grokDefault, 'Grok always gets the host-default row')
  assertEqual(codexDefault.bindingKind, 'default', 'Codex default has the default binding kind')
  assertEqual(grokDefault.bindingKind, 'default', 'Grok default has the default binding kind')
  assertEqual(codexDefault.checkedAt, null, 'an unprobed default row has no invented timestamp')
  assertEqual(codexDefault.status, 'unknown', 'an unprobed default row is unknown, not empty')
  assertEqual(codexDefault.selected, true, 'no selection selects the host default')
  assertEqual(codex.accounts[0].id, 'codex:default', 'the default row is presented first')
  assertEqual(codex.status, 'ok', 'a provider with a default row is not empty')
  assertEqual(grok.status, 'ok', 'Grok stays visible with only its default row')
  const opencode = snapshot.providers.find((entry) => entry.id === 'opencode')
  assertEqual(opencode.accounts.length, 0, 'providers without a host-default row do not invent one')
  await manager.dispose()
}

// ---------------------------------------------------------------------------
// 4. Duplicate native IDs across two profiles get distinct scoped public IDs
// ---------------------------------------------------------------------------
{
  const nativeId = 'omp:openai-codex:7'
  const adapters = allAdapters({
    omp: {
      list() {
        return {
          provider: 'omp',
          status: 'ok',
          accounts: [
            adapterRow('omp', nativeId, {
              label: 'Work profile',
              bindingKind: 'ompCredential',
              activeScope: 'session-sticky',
              binding: {
                kind: 'ompCredential',
                providerId: 'openai-codex',
                credentialId: 7,
                profile: 'work',
              },
            }),
            adapterRow('omp', nativeId, {
              label: 'Home profile',
              bindingKind: 'ompCredential',
              activeScope: 'session-sticky',
              binding: {
                kind: 'ompCredential',
                providerId: 'openai-codex',
                credentialId: 7,
                profile: 'home',
              },
            }),
          ],
          warnings: [],
          errors: [],
          checkedAt: NOW,
        }
      },
    },
  })
  const manager = createAccountsManager({
    adapters,
    env: {},
    platform: process.platform,
    idSalt: 'test-salt',
    now: () => NOW,
    deadlineMs: 2_000,
  })
  const snapshot = await manager.list({ provider: 'omp', force: true })
  const omp = snapshot.providers.find((entry) => entry.id === 'omp')
  assertEqual(omp.accounts.length, 2, 'both native rows survive')
  const ids = omp.accounts.map((row) => row.publicId)
  assertEqual(new Set(ids).size, 2, 'duplicate native ids get distinct public ids')
  for (const id of ids) assertMatch(id, /^omp:[0-9a-f]{32}$/, 'a native locator is replaced by a scoped digest')
  assert(!ids.includes(nativeId), 'the raw native id never becomes the public id')
  const profiles = omp.accounts.map((row) => {
    const resolved = manager.resolveAccount(row.publicId)
    assert(resolved, 'the public id resolves through the server-only directory')
    return resolved.binding.profile
  })
  assertEqual(profiles.sort(), ['home', 'work'], 'each public id resolves to its own profile locator')
  const projected = projectAccountsPayload(snapshot, { canManage: true, canEnterSecrets: true })
  const rows = publicRow(projected, 'omp')
  assertEqual(rows.length, 2, 'both rows survive the public projection')
  assertEqual(new Set(rows.map((row) => row.id)).size, 2, 'public ids remain distinct')
  assert(!JSON.stringify(projected).includes('openai-codex'), 'the native composite id is not exposed')
  await manager.dispose()
}

// ---------------------------------------------------------------------------
// 5. Soft deadline returns completed rows and a last-good/unknown remainder
// ---------------------------------------------------------------------------
{
  const slow = deferred()
  let hermesCalls = 0
  const adapters = allAdapters({
    codex: {
      async list() {
        await delay(2)
        return {
          provider: 'codex',
          status: 'ok',
          accounts: [adapterRow('codex', 'codex:work', { label: 'Work' })],
          warnings: [],
          errors: [],
          checkedAt: NOW,
        }
      },
    },
    hermes: {
      list() {
        hermesCalls += 1
        if (hermesCalls === 1) return slow.promise
        return {
          provider: 'hermes',
          status: 'ok',
          accounts: [adapterRow('hermes', 'hermes:abcdef', { label: 'Claude' })],
          warnings: [],
          errors: [],
          checkedAt: NOW,
        }
      },
    },
  })
  const manager = createAccountsManager({
    adapters,
    paths: scopedPaths(),
    env: {},
    idSalt: 'test-salt',
    now: () => NOW,
    deadlineMs: 30,
  })
  const first = await manager.list({ force: true })
  assert(first.partial, 'a snapshot that hit the soft deadline is marked partial')
  const codex = first.providers.find((entry) => entry.id === 'codex')
  const hermes = first.providers.find((entry) => entry.id === 'hermes')
  assertEqual(codex.accounts.filter((row) => row.id === 'codex:work').length, 1, 'the completed provider is present')
  assertEqual(hermes.checkedAt, null, 'the unfinished first load has no invented timestamp')
  assertEqual(hermes.stale, true, 'the unfinished provider is honestly stale')
  assertEqual(hermes.deadlineExceeded, true, 'the provider records the deadline grace state')
  assertEqual(hermes.status, 'error', 'an unresolved first load is an honest per-provider error')
  assert(hermes.errors.some((entry) => entry.code === 'TIMEOUT'), 'the unresolved provider carries a TIMEOUT')
  slow.resolve({
    provider: 'hermes',
    status: 'ok',
    accounts: [adapterRow('hermes', 'hermes:abcdef', { label: 'Claude' })],
    warnings: [],
    errors: [],
    checkedAt: NOW,
  })
  await delay(30)
  const second = await manager.list({})
  const hermes2 = second.providers.find((entry) => entry.id === 'hermes')
  assertEqual(hermesCalls, 1, 'the shared in-flight probe was not duplicated after the caller returned')
  assertEqual(hermes2.accounts.filter((row) => row.id === 'hermes:abcdef').length, 1, 'the completed shared probe becomes visible')
  assert(!second.partial, 'the next completed snapshot is not partial')
  await manager.dispose()
}

// ---------------------------------------------------------------------------
// 6. Alias/label selection is resolved and exposed without a raw account parse
// ---------------------------------------------------------------------------
{
  const row = registryRow('codex', 'work', { label: 'Work seat' })
  const registry = fakeRegistry({ rows: { codex: [row] }, selection: { codex: 'codex:work' } })
  const adapters = allAdapters({
    codex: {
      list(input) {
        return {
          provider: 'codex',
          status: 'ok',
          accounts: [
            adapterRow('codex', 'codex:work', {
              label: 'native label',
              bindingKind: 'codexHome',
              binding: { kind: 'codexHome', codexHome: 'C:\\accounts\\codex\\work' },
              selected: false,
            }),
            adapterRow('codex', 'codex:default', { label: 'Host default', bindingKind: 'default' }),
          ],
          warnings: [],
          errors: [],
          checkedAt: NOW,
        }
      },
    },
  })
  const manager = createAccountsManager({
    registry,
    adapters,
    paths: scopedPaths(),
    env: {},
    idSalt: 'test-salt',
    now: () => NOW,
    deadlineMs: 2_000,
  })
  const snapshot = await manager.list({ provider: 'codex', force: true })
  const codex = snapshot.providers.find((entry) => entry.id === 'codex')
  const selected = codex.accounts.find((entryRow) => entryRow.id === 'codex:work')
  const defaultRow = codex.accounts.find((entryRow) => entryRow.id === 'codex:default')
  assertEqual(selected.selected, true, 'the registry alias selection marks its row')
  assertEqual(defaultRow.selected, false, 'the default row is not selected when an alias is selected')
  assertEqual(selected.label, 'Work seat', 'the trusted alias label wins over the adapter label')
  const resolved = manager.resolveAccount('codex:work')
  assert(resolved, 'the selected opaque id resolves')
  assertEqual(resolved.scopeKey, 'scope:codex:home:C:\\accounts\\codex\\work', 'the directory row keeps its effective scope')
  const projected = projectAccountsPayload(snapshot, { canManage: true })
  const publicSelected = publicRow(projected, 'codex').find((entryRow) => entryRow.id === 'codex:work')
  assertEqual(publicSelected.selected, true, 'selection survives projection')
  assertEqual(publicSelected.label, 'Work seat', 'the alias survives projection')
  assertEqual(publicSelected.id, 'codex:work', 'a server-issued registry id remains opaque and stable')
  const launch = manager.resolveLaunch({ provider: 'codex', route: {}, baseEnv: {} })
  assertEqual(launch.mode, 'managed', 'the selection resolves to a managed launch')
  assertEqual(launch.accountId, 'codex:work', 'the selected account is the launch target')
  await manager.dispose()
}

// ---------------------------------------------------------------------------
// 7. Cache keys come from accountPaths scopes, per provider and per status row
// ---------------------------------------------------------------------------
{
  const row = registryRow('codex', 'work')
  const registry = fakeRegistry({ rows: { codex: [row] }, selection: { codex: 'codex:work' } })
  const adapters = allAdapters({
    codex: {
      list(input) {
        return {
          provider: 'codex',
          status: 'ok',
          accounts: (input.accounts ?? []).map((account) => ({
            ...account,
            status: 'signed-in',
            checkedAt: NOW,
          })),
          warnings: [],
          errors: [],
          checkedAt: NOW,
        }
      },
      status(input) {
        return { status: 'signed-in', checkedAt: NOW, account: { ...input.account, status: 'signed-in' } }
      },
    },
  })
  const cache = spyCache()
  const manager = createAccountsManager({
    registry,
    adapters,
    cache,
    paths: scopedPaths(),
    env: {},
    idSalt: 'test-salt',
    now: () => NOW,
    deadlineMs: 2_000,
  })
  await manager.list({ provider: 'codex' })
  await manager.status({ provider: 'codex', accountId: 'codex:work' })
  const listKey = accountsCacheKey({
    provider: 'codex',
    op: 'list',
    scopeKey: 'scope:codex:home:C:\\accounts\\codex\\work',
    accountId: 'codex:work',
  })
  const statusKey = accountsCacheKey({
    provider: 'codex',
    op: 'status',
    scopeKey: 'scope:codex:home:C:\\accounts\\codex\\work',
    accountId: 'codex:work',
  })
  assert(
    cache.calls.some((call) => call.key === listKey),
    'the list cache key uses the selected account effective scope',
  )
  assert(cache.calls.some((call) => call.key === statusKey), 'the status cache key uses the row effective scope')
  const listCall = cache.calls.find((call) => call.key === listKey)
  assertEqual(listCall.provider, 'codex', 'the cache admission sees the provider')
  assertEqual(listCall.generation, 0, 'the cache generation comes from the scope generation')
  await manager.dispose()
  assert(cache.calls.some((call) => call.op === 'dispose'), 'manager disposal disposes the cache')
}

// ---------------------------------------------------------------------------
// 8. Local/private projection: identity local only, no locators or secrets
// ---------------------------------------------------------------------------
{
  const secret = 'sk-live-abcdef123456'
  const adapters = allAdapters({
    codex: {
      list() {
        return {
          provider: 'codex',
          status: 'ok',
          accounts: [
            adapterRow('codex', 'codex:work', {
              label: `Work ${secret}`,
              statusDetail: `token at C:\\very-secret-home\\auth.json (${secret})`,
              identity: { email: 'owner@example.com', planType: 'pro' },
              bindingKind: 'codexHome',
              binding: { kind: 'codexHome', codexHome: 'C:\\very-secret-home' },
            }),
          ],
          warnings: [`warning ${secret}`],
          errors: [],
          checkedAt: NOW,
        }
      },
    },
  })
  const manager = createAccountsManager({
    adapters,
    paths: scopedPaths(),
    env: {},
    idSalt: 'test-salt',
    now: () => NOW,
    deadlineMs: 2_000,
  })
  const snapshot = await manager.list({ provider: 'codex', force: true })
  const local = projectAccountsPayload(snapshot, { canManage: true, canEnterSecrets: true })
  const remote = projectAccountsPayload(snapshot, { remote: true, canManage: true, canEnterSecrets: true })
  const localRow = publicRow(local, 'codex').find((row) => row.id !== 'codex:default')
  const remoteRow = publicRow(remote, 'codex').find((row) => row.id !== 'codex:default')
  assertEqual(localRow.identity.email, 'owner@example.com', 'local owner sees registry identity')
  assertEqual(remoteRow.identity, undefined, 'remote projection omits identity')
  for (const payload of [local, remote]) {
    const serialized = JSON.stringify(payload)
    for (const marker of [secret, 'very-secret-home', '"binding":', '"codexHome":', 'sk-live']) {
      assert(!serialized.includes(marker), `public projection does not expose ${marker}`)
    }
  }
  assertMatch(localRow.label, /^Work/, 'the useful part of a secret-shaped label survives')
  assert(!localRow.label.includes(secret), 'the secret is scrubbed from the label')
  assert(!localRow.statusDetail.includes('very-secret-home'), 'a path in status detail is scrubbed')
  await manager.dispose()
}

// ---------------------------------------------------------------------------
// 9. Reads never mutate the registry or invoke adapter mutations
// ---------------------------------------------------------------------------
{
  const registry = fakeRegistry({ rows: { codex: [registryRow('codex', 'work')] } })
  const calls = []
  const adapters = allAdapters({ codex: { calls } })
  const manager = createAccountsManager({
    registry,
    adapters,
    paths: scopedPaths(),
    env: {},
    idSalt: 'test-salt',
    now: () => NOW,
    deadlineMs: 2_000,
  })
  await manager.list({ force: true })
  await manager.status({ provider: 'codex', accountId: 'codex:work' })
  const registryMutations = registry.calls.filter((call) =>
    ['upsert', 'remove', 'select', 'reset'].includes(call.op),
  )
  assertEqual(registryMutations, [], 'no registry mutation is attempted by a GET-equivalent read')
  const adapterMutations = calls.filter((call) =>
    ['add', 'use', 'remove', 'reauth', 'delete'].includes(call.op),
  )
  assertEqual(adapterMutations, [], 'no adapter mutation is attempted by a GET-equivalent read')
  assert(calls.some((call) => call.op === 'list'), 'the read path listed the provider')
  await manager.dispose()
}

// ---------------------------------------------------------------------------
// 10. Registry degradation is reported, and a list failure is not a crash
// ---------------------------------------------------------------------------
{
  const registry = fakeRegistry({ degraded: true, throwList: true })
  const manager = createAccountsManager({
    registry,
    adapters: allAdapters(),
    paths: scopedPaths(),
    env: {},
    idSalt: 'test-salt',
    now: () => NOW,
    deadlineMs: 2_000,
  })
  const snapshot = await manager.list({ force: true })
  assertEqual(snapshot.registry.degraded, true, 'registry degradation is surfaced')
  assertEqual(snapshot.registry.code, 'REGISTRY_DEGRADED', 'the safe registry code is surfaced')
  assertEqual(snapshot.providers.length, 5, 'all providers still report')
  await manager.dispose()
}

console.log('accounts manager read PASS')
