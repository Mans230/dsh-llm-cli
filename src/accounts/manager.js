/**
 * Manager read orchestration for the accounts slice.
 *
 * The manager is the one server-side seam that knows both the public, opaque
 * account ids and the native adapter rows. It aggregates the five read
 * adapters, synthesizes the Codex/Grok host-default display row, caches by the
 * effective `accountPaths` scope, and returns a partial snapshot at a soft
 * deadline without letting one provider blank the others.
 *
 * It performs reads only: it never calls a registry mutation, an adapter
 * mutation, a login or a filesystem write. A GET-equivalent `list`/`status`
 * therefore cannot change an account.
 */
import { randomUUID } from 'node:crypto'
import {
  ERROR_CODES,
  MAX_ACCOUNTS_PER_PROVIDER,
  PROVIDERS,
  AccountError,
  isAccountError,
  isProviderId,
} from './types.js'
import { accountPaths, effectiveDefaultPaths } from './paths.js'
import { accountsCacheKey, createAccountsCache } from './cache.js'
import { normalizeList, normalizeStatus } from './normalize.js'
import { derivePublicAccountId } from './public-view.js'
import { resolveLaunchContext } from './launch.js'

const PROVIDER_ORDER = Object.freeze(['codex', 'grok', 'opencode', 'omp', 'hermes'])
const DEFAULT_PROVIDERS = new Set(['codex', 'grok'])
const DEFAULT_SUFFIX = ':default'
const LIST_OP = 'list'
const STATUS_OP = 'status'
const DEFAULT_DEADLINE_MS = 12_000
const SAFE_NOTE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/
const ACTIVE_SCOPES = new Set(['spawn', 'profile-global', 'session-sticky', 'pool-next-up', 'none'])
const USE_MODES = new Set(['home', 'activate', 'priority'])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clockOption(value) {
  return typeof value === 'function' ? value : Date.now
}

function integerOption(value, fallback, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum) return fallback
  return maximum === undefined ? value : Math.min(value, maximum)
}

function safeText(value, fallback) {
  if (typeof value !== 'string' || value.trim() === '') return fallback
  return value.trim().slice(0, 300)
}

function note(code, message) {
  return {
    code: SAFE_NOTE_CODE.test(code) ? code : 'NOTE',
    message: safeText(message, code),
  }
}

function dedupeNotes(entries) {
  const seen = new Set()
  const out = []
  for (const entry of entries) {
    const projected = note(entry?.code, entry?.message)
    const key = `${projected.code}\u0000${projected.message}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(projected)
  }
  return out
}

function cloneBinding(binding) {
  return isPlainObject(binding) ? { ...binding } : undefined
}

function cancelledError() {
  return new AccountError(ERROR_CODES.CANCELLED, 'account read was cancelled')
}

function isCancellation(error) {
  return (isAccountError(error) && error.code === ERROR_CODES.CANCELLED)
    || error?.name === 'AbortError'
}

function concreteCapabilities(factory = {}) {
  const addRaw = factory.add
  let add = false
  if (Array.isArray(addRaw)) {
    add = addRaw
      .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
      .slice(0, 8)
  } else if (typeof addRaw === 'string' && addRaw.trim() !== '') {
    add = [addRaw.trim()]
  }
  const use = USE_MODES.has(factory.use) ? factory.use : false
  return {
    list: factory.list === true,
    add,
    use,
    remove: factory.remove === true,
    reAuth: factory.reAuth === true,
    deleteData: factory.deleteData === true,
  }
}

function zeroActions() {
  return {
    add: false,
    use: false,
    remove: false,
    reAuth: false,
    deleteData: false,
    rename: false,
  }
}

function activeScopeOf(provider) {
  const scope = PROVIDERS[provider]?.activeScope
  return ACTIVE_SCOPES.has(scope) ? scope : 'spawn'
}

function defaultId(provider) {
  return `${provider}${DEFAULT_SUFFIX}`
}

function isDefaultProvider(provider) {
  return DEFAULT_PROVIDERS.has(provider)
}

function defaultDescriptor(provider) {
  return {
    id: defaultId(provider),
    provider,
    label: 'Host default',
    authType: 'unknown',
    binding: { kind: 'default' },
    source: 'host-default',
    createdAt: 0,
    updatedAt: 0,
    lastUsedAt: null,
  }
}

function providerOfAdapter(value) {
  if (!isPlainObject(value)) return undefined
  if (isProviderId(value.provider)) return value.provider
  if (isProviderId(value.id)) return value.id
  return undefined
}

function readAdapter(adapters, provider) {
  if (!adapters) return undefined
  if (adapters instanceof Map) {
    const value = adapters.get(provider)
    return isPlainObject(value) ? value : undefined
  }
  if (Array.isArray(adapters)) {
    return adapters.find((entry) => providerOfAdapter(entry) === provider)
  }
  const direct = adapters[provider]
  if (isPlainObject(direct)) return direct
  for (const value of Object.values(adapters)) {
    if (providerOfAdapter(value) === provider) return value
  }
  return undefined
}

function readRegistryRows(registry, provider) {
  if (!registry) return { rows: [], degraded: false }
  let rows
  try {
    rows = typeof registry.list === 'function' ? registry.list(provider) : []
  } catch {
    return { rows: [], degraded: true }
  }
  if (!Array.isArray(rows)) return { rows: [], degraded: true }
  return {
    rows: rows.filter((row) => isPlainObject(row) && typeof row.id === 'string'),
    degraded: false,
  }
}

function readRegistrySelection(registry, provider) {
  if (!registry || typeof registry.selection !== 'function') return undefined
  try {
    const value = registry.selection(provider)
    if (typeof value === 'string' && value !== '') return value
    if (isPlainObject(value) && typeof value[provider] === 'string') return value[provider]
  } catch {
    // A selection read failure is handled as registry degradation by the caller.
  }
  return undefined
}

function registryIsDegraded(registry) {
  if (!registry) return false
  try {
    return registry.degraded === true
  } catch {
    return true
  }
}

function readPending(pending, provider) {
  if (!pending || typeof pending.list !== 'function') return []
  try {
    const value = pending.list({ provider })
    return Array.isArray(value) ? value.filter(isPlainObject) : []
  } catch {
    return []
  }
}

function generationOf(cache, scopeKey) {
  if (!cache || typeof cache.generationOf !== 'function') return 0
  try {
    const value = cache.generationOf(scopeKey)
    return Number.isSafeInteger(value) && value >= 0 ? value : 0
  } catch {
    return 0
  }
}

function scopeFallback(provider) {
  return `scope:${provider}:default`
}

function firstScope(provider, account, request, pathsApi) {
  const bindingKind = isPlainObject(account?.binding) ? account.binding.kind : undefined
  const managed = Boolean(account) && bindingKind !== undefined && bindingKind !== 'default'
  const input = {
    provider,
    account: account ?? null,
    mode: managed ? 'managed' : 'legacy',
    route: request.route,
    config: request.config,
    env: request.env,
    platform: request.platform,
    homeDir: request.homeDir,
    paths: request.paths,
    overrides: request.overrides,
  }
  if (pathsApi && typeof pathsApi.accountPaths === 'function') {
    return pathsApi.accountPaths(input, request.overrides)
  }
  return accountPaths(input, request.overrides)
}

function defaultScope(provider, request, pathsApi) {
  const input = {
    provider,
    route: request.route,
    config: request.config,
    env: request.env,
    platform: request.platform,
    homeDir: request.homeDir,
    paths: request.paths,
    overrides: request.overrides,
  }
  if (pathsApi && typeof pathsApi.effectiveDefaultPaths === 'function') {
    return pathsApi.effectiveDefaultPaths(provider, input)
  }
  if (pathsApi && typeof pathsApi.accountPaths === 'function') {
    return pathsApi.accountPaths({
      ...input,
      account: null,
      mode: 'legacy',
    }, request.overrides)
  }
  return effectiveDefaultPaths(provider, input)
}

function safeResolvePaths(provider, account, request, pathsApi, warnings) {
  try {
    const resolved = firstScope(provider, account, request, pathsApi)
    if (resolved && typeof resolved.scopeKey === 'string' && resolved.scopeKey !== '') return resolved
  } catch {
    warnings.push(note(ERROR_CODES.INVALID_INPUT, 'effective account paths could not be resolved'))
  }
  return {
    provider,
    scopeKey: scopeFallback(provider),
    defaultRow: defaultDescriptor(provider),
    warnings: [],
  }
}

function createManager(options = {}) {
  const {
    config = {},
    registry,
    adapters,
    locks,
    bindings,
    pending,
    setup,
    onChanged,
    logger,
  } = options
  const now = clockOption(options.now)
  const platform = options.platform ?? process.platform
  const env = isPlainObject(options.env) ? options.env : {}
  const pathsApi = isPlainObject(options.paths) ? options.paths : undefined
  const cache = options.cache ?? createAccountsCache({
    now,
    ...(isPlainObject(options.cacheOptions) ? options.cacheOptions : {}),
    logger,
  })
  const idSalt = typeof options.idSalt === 'string' && options.idSalt !== ''
    ? options.idSalt
    : randomUUID().replace(/-/g, '')
  const randomId = typeof options.randomUUID === 'function' ? options.randomUUID : randomUUID
  const maxHomes = integerOption(
    options.maxHomesPerProvider,
    MAX_ACCOUNTS_PER_PROVIDER,
    1,
    MAX_ACCOUNTS_PER_PROVIDER,
  )
  const deadlineMs = Number.isFinite(options.deadlineMs) && options.deadlineMs >= 0
    ? options.deadlineMs
    : DEFAULT_DEADLINE_MS

  /** @type {Map<string, {publicId:string,provider:string,accountId:string,scopeKey:string,selected:boolean,row:object,normalized?:object}>} */
  const directory = new Map()
  /** @type {Map<string, Set<string>>} */
  const directoryByProvider = new Map()
  let disposed = false

  function assertUsable() {
    if (disposed) throw cancelledError()
  }

  function addDirectoryEntries(provider, entries, { replace = false } = {}) {
    if (replace) {
      const previous = directoryByProvider.get(provider)
      if (previous) {
        for (const publicId of previous) directory.delete(publicId)
      }
      directoryByProvider.set(provider, new Set())
    }
    let set = directoryByProvider.get(provider)
    if (!set) {
      set = new Set()
      directoryByProvider.set(provider, set)
    }
    for (const entry of entries) {
      // A provisional placeholder must not overwrite an already-resolved
      // entry for the same public id.
      if (!replace && directory.has(entry.publicId)) continue
      directory.set(entry.publicId, entry)
      set.add(entry.publicId)
    }
  }

  function makeRequest(input = {}) {
    return {
      route: isPlainObject(input.route) ? input.route : undefined,
      config,
      env,
      platform,
      homeDir: input.homeDir,
      paths: input.paths,
      overrides: input.overrides,
      signal: input.signal,
      force: input.force === true,
    }
  }

  function makeProviderContext(provider, request) {
    const warnings = []
    const registryResult = readRegistryRows(registry, provider)
    const registryDegraded = registryResult.degraded || registryIsDegraded(registry)
    if (registryDegraded) {
      warnings.push(note(ERROR_CODES.REGISTRY_DEGRADED, 'the account registry is degraded'))
    }

    let defaultInfo
    try {
      defaultInfo = defaultScope(provider, request, pathsApi)
    } catch {
      warnings.push(note(ERROR_CODES.INVALID_INPUT, 'effective default paths could not be resolved'))
      defaultInfo = {
        provider,
        scopeKey: scopeFallback(provider),
        defaultRow: defaultDescriptor(provider),
        warnings: [],
      }
    }
    const defaultScopeKey =
      typeof defaultInfo.scopeKey === 'string' && defaultInfo.scopeKey !== ''
        ? defaultInfo.scopeKey
        : scopeFallback(provider)

    const selection = readRegistrySelection(registry, provider)
    const allRows = registryResult.rows.filter((row) => row.provider === provider || row.provider === undefined)
    let rows = allRows.slice(0, maxHomes)
    const selectedFromRegistry =
      selection && selection !== defaultId(provider)
        ? allRows.find((row) => row.id === selection)
        : undefined
    if (selectedFromRegistry && !rows.includes(selectedFromRegistry)) {
      rows = [selectedFromRegistry, ...rows.slice(0, Math.max(0, maxHomes - 1))]
    }
    if (allRows.length > maxHomes) {
      warnings.push(note(ERROR_CODES.PARTIAL, `only the first ${maxHomes} registered accounts are read`))
    }

    let scopeKey = defaultScopeKey
    if (selectedFromRegistry) {
      const resolved = safeResolvePaths(provider, selectedFromRegistry, request, pathsApi, warnings)
      scopeKey = resolved.scopeKey
    }

    return {
      provider,
      request,
      rows,
      allRows,
      selection,
      selectedFromRegistry,
      defaultInfo,
      defaultScopeKey,
      scopeKey,
      registryDegraded,
      warnings,
    }
  }

  function adapterAccounts(ctx) {
    const rows = [...ctx.rows]
    if (isDefaultProvider(ctx.provider)) rows.unshift(defaultDescriptor(ctx.provider))
    return rows
  }

  function cacheKey(provider, op, scopeKey, accountId) {
    return accountsCacheKey({
      provider,
      op,
      scopeKey,
      accountId: typeof accountId === 'string' && accountId !== '' ? accountId : undefined,
    })
  }

  function scopeForRow(ctx, row, trusted) {
    if (row.id === defaultId(ctx.provider)) return ctx.defaultScopeKey
    const account = trusted ?? row
    const warnings = []
    const resolved = safeResolvePaths(ctx.provider, account, ctx.request, pathsApi, warnings)
    // Row-scope failures are value-free; do not let a bad managed locator hide
    // the row or claim it belongs to another account.
    ctx.warnings.push(...warnings)
    return resolved.scopeKey
  }

  function publicIdFor(ctx, row, trusted, scopeKey) {
    if (row.id === defaultId(ctx.provider)) return row.id
    // A registry id is already a server-issued opaque id. Everything discovered
    // from a CLI is digest-scoped so identical native ids in two profiles never
    // collide and the raw locator never becomes a public id.
    if (trusted) return row.id
    return derivePublicAccountId(ctx.provider, `${scopeKey}\u0000${row.id}`, { salt: idSalt })
  }

  function selectedFor(ctx, row) {
    if (ctx.selection !== undefined && ctx.selection !== null) return ctx.selection === row.id
    if (row.id === defaultId(ctx.provider)) return true
    return row.selected === true
  }

  function rawQueues(rawAccounts) {
    const queues = new Map()
    for (const raw of Array.isArray(rawAccounts) ? rawAccounts : []) {
      if (!isPlainObject(raw) || typeof raw.id !== 'string') continue
      const list = queues.get(raw.id)
      if (list) list.push(raw)
      else queues.set(raw.id, [raw])
    }
    return queues
  }

  function takeRaw(queues, id) {
    const list = queues.get(id)
    return list && list.length > 0 ? list.shift() : undefined
  }

  function entryRowFor(ctx, normalizedRow, raw, trusted) {
    const binding = normalizedRow.binding
      ?? cloneBinding(raw?.binding)
      ?? cloneBinding(trusted?.binding)
    const base = trusted ? { ...trusted } : {}
    const rawCopy = raw ? { ...raw } : {}
    return {
      ...base,
      ...rawCopy,
      id: normalizedRow.id,
      provider: ctx.provider,
      label: normalizedRow.label,
      authType: normalizedRow.authType,
      status: normalizedRow.status,
      selected: normalizedRow.selected === true,
      checkedAt: normalizedRow.checkedAt,
      ...(binding ? { binding } : {}),
      ...(normalizedRow.identity ? { identity: { ...normalizedRow.identity } } : {}),
      ...(normalizedRow.quota ? { quota: normalizedRow.quota } : {}),
    }
  }

  function synthesizedDefault(ctx) {
    const id = defaultId(ctx.provider)
    const selected = selectedFor(ctx, { id, selected: false })
    return {
      id,
      provider: ctx.provider,
      label: 'Host default',
      authType: 'unknown',
      status: 'unknown',
      bindingKind: 'default',
      activeScope: activeScopeOf(ctx.provider),
      selected,
      activeKnown: false,
      inUseBySessions: 0,
      checkedAt: null,
      actions: zeroActions(),
      publicId: id,
      scopeKey: ctx.defaultScopeKey,
      binding: { kind: 'default' },
    }
  }

  function placeholderRow(ctx, row, scopeKey, publicId) {
    const id = row.id
    return {
      id,
      provider: ctx.provider,
      label: typeof row.label === 'string' && row.label !== '' ? row.label : id,
      authType: typeof row.authType === 'string' ? row.authType : 'unknown',
      status: 'unknown',
      bindingKind: isPlainObject(row.binding) && typeof row.binding.kind === 'string'
        ? row.binding.kind
        : 'unknown',
      activeScope: activeScopeOf(ctx.provider),
      selected: selectedFor(ctx, { id, selected: false }),
      activeKnown: false,
      inUseBySessions: 0,
      checkedAt: null,
      actions: zeroActions(),
      publicId,
      scopeKey,
      ...(isPlainObject(row.binding) ? { binding: cloneBinding(row.binding) } : {}),
    }
  }

  function provisionalEntries(ctx) {
    const entries = []
    const rows = []
    if (isDefaultProvider(ctx.provider)) {
      const row = synthesizedDefault(ctx)
      rows.push(row)
      entries.push({
        publicId: row.publicId,
        provider: ctx.provider,
        accountId: row.id,
        scopeKey: row.scopeKey,
        selected: row.selected,
        row: { ...row, binding: { kind: 'default' } },
        normalized: row,
      })
    }
    for (const registered of ctx.rows) {
      const scopeKey = scopeForRow(ctx, registered, registered)
      const publicId = publicIdFor(ctx, registered, registered, scopeKey)
      const row = placeholderRow(ctx, registered, scopeKey, publicId)
      rows.push(row)
      entries.push({
        publicId,
        provider: ctx.provider,
        accountId: row.id,
        scopeKey,
        selected: row.selected,
        row: { ...registered, ...(isPlainObject(registered.binding) ? { binding: cloneBinding(registered.binding) } : {}) },
        normalized: row,
      })
    }
    addDirectoryEntries(ctx.provider, entries)
    return { rows, entries }
  }

  function finalizeProvider(ctx, normalized, meta = {}) {
    const queues = rawQueues(meta.rawAccounts)
    const entries = []
    const accounts = []
    const seen = new Set()
    let duplicates = 0

    for (const row of Array.isArray(normalized.accounts) ? normalized.accounts : []) {
      const trusted = ctx.rows.find((candidate) => candidate.id === row.id)
      const raw = takeRaw(queues, row.id)
      const scopeKey = scopeForRow(ctx, row, trusted)
      const publicId = publicIdFor(ctx, row, trusted, scopeKey)
      if (seen.has(publicId)) {
        duplicates += 1
        continue
      }
      seen.add(publicId)
      const selected = selectedFor(ctx, row)
      const view = { ...row, selected, publicId, scopeKey }
      const entryRow = entryRowFor(ctx, view, raw, trusted)
      entries.push({
        publicId,
        provider: ctx.provider,
        accountId: row.id,
        scopeKey,
        selected,
        row: entryRow,
        normalized: view,
      })
      accounts.push(view)
    }

    if (isDefaultProvider(ctx.provider) && !accounts.some((row) => row.id === defaultId(ctx.provider))) {
      const row = synthesizedDefault(ctx)
      accounts.unshift(row)
      entries.unshift({
        publicId: row.publicId,
        provider: ctx.provider,
        accountId: row.id,
        scopeKey: row.scopeKey,
        selected: row.selected,
        row: { ...row, binding: { kind: 'default' } },
        normalized: row,
      })
    } else {
      const index = accounts.findIndex((row) => row.id === defaultId(ctx.provider))
      if (index > 0) {
        const [defaultRow] = accounts.splice(index, 1)
        accounts.unshift(defaultRow)
        const entryIndex = entries.findIndex((entry) => entry.publicId === defaultRow.publicId)
        if (entryIndex > 0) {
          const [defaultEntry] = entries.splice(entryIndex, 1)
          entries.unshift(defaultEntry)
        }
      }
    }

    // With no explicit selection, a host default is only marked selected when
    // no adapter already identified a different row as active. This keeps one
    // truthful selection per provider.
    if (isDefaultProvider(ctx.provider) && ctx.selection === undefined) {
      const defaultRow = accounts.find((row) => row.id === defaultId(ctx.provider))
      const explicitSelected = accounts.some(
        (row) => row.id !== defaultId(ctx.provider) && row.selected === true,
      )
      if (defaultRow && explicitSelected) {
        defaultRow.selected = false
        const defaultEntry = entries.find((entry) => entry.publicId === defaultRow.publicId)
        if (defaultEntry) defaultEntry.selected = false
      }
    }

    addDirectoryEntries(ctx.provider, entries, { replace: true })

    const warnings = dedupeNotes([
      ...(Array.isArray(normalized.warnings) ? normalized.warnings : []),
      ...ctx.warnings,
    ])
    const errors = dedupeNotes([
      ...(Array.isArray(normalized.errors) ? normalized.errors : []),
      ...(ctx.registryDegraded
        ? [note(ERROR_CODES.REGISTRY_DEGRADED, 'the account registry is degraded')]
        : []),
    ])
    if (duplicates > 0) {
      warnings.push(note(ERROR_CODES.PARTIAL, 'duplicate account rows were collapsed'))
    }
    const notes = dedupeNotes([
      ...(Array.isArray(normalized.notes) ? normalized.notes : []),
      ...ctx.warnings,
    ])
    if (ctx.selection && ctx.selection !== defaultId(ctx.provider) && !ctx.rows.some((row) => row.id === ctx.selection)) {
      notes.push(note(ERROR_CODES.CONFLICT, 'the selected account is no longer available'))
    }

    const capabilities = isPlainObject(normalized.capabilities)
      ? normalized.capabilities
      : concreteCapabilities(readAdapter(adapters, ctx.provider)?.capabilities)
    const status = normalized.status === 'error'
      ? 'error'
      : accounts.length > 0
        ? 'ok'
        : 'empty'
    const checkedAt = Number.isFinite(normalized.checkedAt) ? normalized.checkedAt : null
    const installed = Boolean(readAdapter(adapters, ctx.provider))
      && !errors.some((entry) => entry.code === ERROR_CODES.CLI_MISSING)

    return {
      id: ctx.provider,
      installed,
      status,
      checkedAt,
      stale: meta.stale === true,
      capabilities,
      accounts,
      notes: dedupeNotes([...notes, ...(Array.isArray(meta.notes) ? meta.notes : [])]),
      errors,
      pending: readPending(pending, ctx.provider),
      degraded: meta.degraded === true
        || ctx.registryDegraded
        || errors.some((entry) => entry.code === ERROR_CODES.REGISTRY_DEGRADED),
      deadlineExceeded: meta.deadlineExceeded === true,
    }
  }

  function missingAdapterSnapshot(ctx) {
    const placeholders = provisionalEntries(ctx)
    const error = note(ERROR_CODES.CLI_MISSING, 'the account adapter is not available')
    const errors = ctx.registryDegraded
      ? [note(ERROR_CODES.REGISTRY_DEGRADED, 'the account registry is degraded'), error]
      : [error]
    return {
      id: ctx.provider,
      installed: false,
      status: 'error',
      checkedAt: null,
      stale: true,
      capabilities: concreteCapabilities(undefined),
      accounts: placeholders.rows,
      notes: dedupeNotes([...ctx.warnings]),
      errors: dedupeNotes(errors),
      pending: readPending(pending, ctx.provider),
      degraded: ctx.registryDegraded,
      deadlineExceeded: false,
    }
  }

  function provisionalSnapshot(ctx, { deadline = false, lastGood } = {}) {
    if (lastGood) {
      return finalizeProvider(ctx, lastGood.normalized, {
        stale: true,
        deadlineExceeded: deadline,
        degraded: deadline,
        rawAccounts: lastGood.rawAccounts,
        notes: deadline
          ? [note(ERROR_CODES.TIMEOUT, 'showing the last known state after the snapshot deadline')]
          : [],
      })
    }
    const placeholders = provisionalEntries(ctx)
    const code = deadline ? ERROR_CODES.TIMEOUT : ERROR_CODES.EMPTY
    const errors = deadline
      ? [note(ERROR_CODES.TIMEOUT, 'account listing did not finish before the snapshot deadline')]
      : []
    if (ctx.registryDegraded) {
      errors.unshift(note(ERROR_CODES.REGISTRY_DEGRADED, 'the account registry is degraded'))
    }
    return {
      id: ctx.provider,
      installed: Boolean(readAdapter(adapters, ctx.provider)),
      status: errors.length > 0 ? 'error' : 'empty',
      checkedAt: null,
      stale: true,
      capabilities: concreteCapabilities(readAdapter(adapters, ctx.provider)?.capabilities),
      accounts: placeholders.rows,
      notes: dedupeNotes(ctx.warnings),
      errors: dedupeNotes(errors),
      pending: readPending(pending, ctx.provider),
      degraded: deadline || ctx.registryDegraded,
      deadlineExceeded: deadline,
      code,
    }
  }

  function lastGoodSnapshot(ctx) {
    const adapter = readAdapter(adapters, ctx.provider)
    if (!adapter) return undefined
    const key = cacheKey(ctx.provider, LIST_OP, ctx.scopeKey, ctx.selection)
    const generation = generationOf(cache, ctx.scopeKey)
    let peeked
    try {
      peeked = cache.peek({ key, generation })
    } catch {
      return undefined
    }
    if (!peeked || peeked.value === undefined) return undefined
    const normalized = normalizeList(ctx.provider, peeked.value, {
      route: ctx.request.route,
      accounts: ctx.rows,
      selection: ctx.selection ?? null,
      scopeKey: ctx.scopeKey,
      capabilities: adapter.capabilities,
      checkedAt: peeked.checkedAt,
    })
    return {
      normalized,
      rawAccounts: Array.isArray(peeked.value?.accounts) ? peeked.value.accounts : [],
    }
  }

  async function runProvider(ctx) {
    const adapter = readAdapter(adapters, ctx.provider)
    if (!adapter) return missingAdapterSnapshot(ctx)
    const key = cacheKey(ctx.provider, LIST_OP, ctx.scopeKey, ctx.selection)
    const generation = generationOf(cache, ctx.scopeKey)
    const rows = adapterAccounts(ctx)
    let loaded
    try {
      loaded = await cache.load({
        key,
        provider: ctx.provider,
        generation,
        force: ctx.request.force,
        signal: ctx.request.signal,
        loader: (loaderKey, loaderSignal) => adapter.listAccounts({
          route: ctx.request.route,
          accounts: rows,
          selection: ctx.selection ?? null,
          scope: ctx.scopeKey,
          signal: loaderSignal,
        }),
      })
    } catch (error) {
      if (ctx.request.signal?.aborted) throw cancelledError()
      const normalized = normalizeList(ctx.provider, error, {
        route: ctx.request.route,
        accounts: ctx.rows,
        selection: ctx.selection ?? null,
        scopeKey: ctx.scopeKey,
        capabilities: adapter.capabilities,
        checkedAt: now(),
      })
      return finalizeProvider(ctx, normalized, {
        stale: false,
        rawAccounts: [],
        notes: ctx.warnings,
        degraded: ctx.registryDegraded,
      })
    }

    let raw = loaded.value
    if (raw === undefined && loaded.error) {
      raw = new AccountError(
        isAccountError(loaded.error) ? loaded.error.code : ERROR_CODES.SPAWN_FAILED,
        loaded.error.message ?? 'account listing failed',
      )
    }
    const normalized = normalizeList(ctx.provider, raw, {
      route: ctx.request.route,
      accounts: ctx.rows,
      selection: ctx.selection ?? null,
      scopeKey: ctx.scopeKey,
      capabilities: adapter.capabilities,
      checkedAt: loaded.value?.checkedAt ?? loaded.checkedAt ?? now(),
    })
    return finalizeProvider(ctx, normalized, {
      stale: loaded.stale === true,
      rawAccounts: isPlainObject(loaded.value) && Array.isArray(loaded.value.accounts)
        ? loaded.value.accounts
        : [],
      notes: ctx.warnings,
      degraded: ctx.registryDegraded,
    })
  }

  function waitForProviders(tasks, signal) {
    if (signal?.aborted) return Promise.reject(cancelledError())
    const parts = [Promise.all(tasks).then(() => 'complete')]
    let timer
    let onAbort
    if (Number.isFinite(deadlineMs)) {
      parts.push(new Promise((resolve) => {
        timer = setTimeout(() => resolve('deadline'), Math.max(0, deadlineMs))
      }))
    }
    if (signal && typeof signal.addEventListener === 'function') {
      parts.push(new Promise((_, reject) => {
        onAbort = () => reject(cancelledError())
        signal.addEventListener('abort', onAbort, { once: true })
      }))
    }
    return Promise.race(parts).then((winner) => ({ partial: winner === 'deadline' })).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
    })
  }

  async function list(input = {}) {
    assertUsable()
    if (!isPlainObject(input)) {
      throw new AccountError(ERROR_CODES.INVALID_INPUT, 'account list options must be an object')
    }
    if (input.provider !== undefined && !isProviderId(input.provider)) {
      throw new AccountError(ERROR_CODES.INVALID_INPUT, 'unknown account provider')
    }
    if (input.signal?.aborted) throw cancelledError()
    const requested = input.provider ? [input.provider] : [...PROVIDER_ORDER]
    const request = makeRequest(input)
    const contexts = new Map()
    for (const provider of requested) contexts.set(provider, makeProviderContext(provider, request))

    const settled = new Map()
    const tasks = requested.map((provider) => {
      const task = runProvider(contexts.get(provider))
        .then((snapshot) => {
          settled.set(provider, snapshot)
          return snapshot
        })
        .catch((error) => {
          if (isCancellation(error) && request.signal?.aborted) throw error
          const ctx = contexts.get(provider)
          const normalized = normalizeList(provider, error, {
            route: ctx.request.route,
            accounts: ctx.rows,
            selection: ctx.selection ?? null,
            scopeKey: ctx.scopeKey,
            capabilities: readAdapter(adapters, provider)?.capabilities,
            checkedAt: now(),
          })
          const snapshot = finalizeProvider(ctx, normalized, {
            stale: false,
            rawAccounts: [],
            notes: ctx.warnings,
            degraded: ctx.registryDegraded,
          })
          settled.set(provider, snapshot)
          return snapshot
        })
      task.catch(() => {})
      return task
    })

    let outcome = { partial: false }
    try {
      outcome = await waitForProviders(tasks, request.signal)
    } catch (error) {
      if (isCancellation(error)) throw cancelledError()
      // A provider already isolates its own failure; anything reaching here is
      // an unexpected manager bug, not a reason to invent account data.
      throw error
    }

    const providers = requested.map((provider) => {
      const done = settled.get(provider)
      if (done) return done
      const ctx = contexts.get(provider)
      const lastGood = lastGoodSnapshot(ctx)
      return provisionalSnapshot(ctx, { deadline: true, lastGood: lastGood?.normalized })
    })

    const registryDegraded = registryIsDegraded(registry)
      || requested.some((provider) => contexts.get(provider).registryDegraded)
    const partial = outcome.partial || providers.some((entry) => entry.deadlineExceeded === true)
    const degraded = registryDegraded || providers.some((entry) => entry.degraded === true)
    return {
      version: 1,
      revision: typeof randomId === 'function' ? String(randomId()) : randomUUID(),
      generatedAt: now(),
      registry: registryDegraded
        ? { degraded: true, code: ERROR_CODES.REGISTRY_DEGRADED }
        : { degraded: false },
      providers,
      partial,
      degraded,
      deadline: { ms: deadlineMs, exceeded: outcome.partial === true },
    }
  }

  function findTrustedRow(provider, id) {
    const result = readRegistryRows(registry, provider)
    return result.rows.find((row) => row.id === id)
  }

  function provisionalEntryForId(ctx, id) {
    if (id === defaultId(ctx.provider)) {
      const row = synthesizedDefault(ctx)
      const entry = {
        publicId: row.publicId,
        provider: ctx.provider,
        accountId: row.id,
        scopeKey: row.scopeKey,
        selected: row.selected,
        row: { ...row, binding: { kind: 'default' } },
        normalized: row,
      }
      addDirectoryEntries(ctx.provider, [entry])
      return entry
    }
    const trusted = findTrustedRow(ctx.provider, id)
    if (!trusted) return undefined
    const scopeKey = scopeForRow(ctx, trusted, trusted)
    const publicId = publicIdFor(ctx, trusted, trusted, scopeKey)
    const row = placeholderRow(ctx, trusted, scopeKey, publicId)
    const entry = {
      publicId,
      provider: ctx.provider,
      accountId: row.id,
      scopeKey,
      selected: row.selected,
      row: { ...trusted, ...(isPlainObject(trusted.binding) ? { binding: cloneBinding(trusted.binding) } : {}) },
      normalized: row,
    }
    addDirectoryEntries(ctx.provider, [entry])
    return entry
  }

  async function status(input = {}) {
    assertUsable()
    if (!isPlainObject(input)) {
      throw new AccountError(ERROR_CODES.INVALID_INPUT, 'account status options must be an object')
    }
    if (!isProviderId(input.provider)) {
      throw new AccountError(ERROR_CODES.INVALID_INPUT, 'unknown account provider')
    }
    if (input.signal?.aborted) throw cancelledError()
    const provider = input.provider
    const request = makeRequest(input)
    const ctx = makeProviderContext(provider, request)
    const requestedId = typeof input.accountId === 'string' && input.accountId !== ''
      ? input.accountId
      : typeof input.account?.id === 'string'
        ? input.account.id
        : ctx.selection
    if (typeof requestedId !== 'string' || !requestedId.startsWith(`${provider}:`)) {
      return {
        provider,
        status: 'error',
        account: null,
        notes: [],
        warnings: [note(ERROR_CODES.INVALID_INPUT, 'account id is not valid for this provider')],
        checkedAt: now(),
        code: ERROR_CODES.INVALID_INPUT,
        stale: false,
      }
    }

    let entry = directory.get(requestedId)
    if (!entry) entry = provisionalEntryForId(ctx, requestedId)
    if (!entry && isPlainObject(input.account)
      && input.account.id === requestedId
      && input.account.provider === provider) {
      const trusted = findTrustedRow(provider, requestedId)
      const scopeKey = scopeForRow(ctx, input.account, trusted)
      const publicId = publicIdFor(ctx, input.account, trusted, scopeKey)
      const row = placeholderRow(ctx, input.account, scopeKey, publicId)
      entry = {
        publicId,
        provider,
        accountId: row.id,
        scopeKey,
        selected: row.selected,
        row: { ...input.account, ...(isPlainObject(input.account.binding) ? { binding: cloneBinding(input.account.binding) } : {}) },
        normalized: row,
      }
      addDirectoryEntries(provider, [entry])
    }
    if (!entry) {
      await list({ provider, route: input.route, force: input.force, signal: input.signal })
      entry = directory.get(requestedId)
    }
    if (!entry) {
      return {
        provider,
        status: 'error',
        account: null,
        notes: [],
        warnings: [note(ERROR_CODES.INVALID_INPUT, 'account is not available')],
        checkedAt: now(),
        code: ERROR_CODES.INVALID_INPUT,
        stale: false,
      }
    }

    const adapter = readAdapter(adapters, provider)
    if (!adapter || typeof adapter.statusAccount !== 'function') {
      return {
        provider,
        status: 'error',
        account: null,
        notes: [],
        warnings: [note(ERROR_CODES.CLI_MISSING, 'the account adapter is not available')],
        checkedAt: now(),
        code: ERROR_CODES.CLI_MISSING,
        stale: false,
      }
    }

    const key = cacheKey(provider, STATUS_OP, entry.scopeKey, entry.publicId)
    const generation = generationOf(cache, entry.scopeKey)
    let loaded
    try {
      loaded = await cache.load({
        key,
        provider,
        generation,
        force: request.force,
        signal: request.signal,
        loader: (loaderKey, loaderSignal) => adapter.statusAccount({
          route: request.route,
          account: entry.row,
          accounts: ctx.rows,
          selection: ctx.selection ?? null,
          selected: entry.selected,
          scope: entry.scopeKey,
          signal: loaderSignal,
        }),
      })
    } catch (error) {
      if (request.signal?.aborted) throw cancelledError()
      const normalizedError = normalizeStatus(provider, error, {
        route: request.route,
        account: entry.row,
        accounts: ctx.rows,
        selection: ctx.selection ?? null,
        scopeKey: entry.scopeKey,
        capabilities: adapter.capabilities,
        checkedAt: now(),
      })
      return { ...normalizedError, stale: false }
    }

    let raw = loaded.value
    if (raw === undefined && loaded.error) {
      raw = new AccountError(
        isAccountError(loaded.error) ? loaded.error.code : ERROR_CODES.SPAWN_FAILED,
        loaded.error.message ?? 'account status failed',
      )
    }
    const normalized = normalizeStatus(provider, raw, {
      route: request.route,
      account: entry.row,
      accounts: ctx.rows,
      selection: ctx.selection ?? null,
      scopeKey: entry.scopeKey,
      capabilities: adapter.capabilities,
      checkedAt: loaded.value?.checkedAt ?? loaded.checkedAt ?? now(),
    })

    if (normalized.account) {
      const selected = selectedFor(ctx, normalized.account)
      const view = {
        ...normalized.account,
        selected,
        publicId: entry.publicId,
        scopeKey: entry.scopeKey,
      }
      const updated = {
        ...entry,
        selected,
        row: entryRowFor(ctx, view, entry.row, findTrustedRow(provider, normalized.account.id)),
        normalized: view,
      }
      directory.set(entry.publicId, updated)
      return { ...normalized, account: view, stale: loaded.stale === true }
    }

    return { ...normalized, stale: loaded.stale === true }
  }

  function resolveAccount(id) {
    if (typeof id !== 'string') return undefined
    const entry = directory.get(id)
    if (!entry) return undefined
    const binding = isPlainObject(entry.row.binding) ? cloneBinding(entry.row.binding) : undefined
    return {
      publicId: entry.publicId,
      provider: entry.provider,
      accountId: entry.accountId,
      scopeKey: entry.scopeKey,
      selected: entry.selected,
      ...(binding ? { binding } : {}),
      row: { ...entry.row, ...(binding ? { binding: cloneBinding(binding) } : {}) },
    }
  }

  /** Resolve the registry selection to its server-only directory entry. */
  function resolveSelection(provider) {
    if (!isProviderId(provider)) {
      throw new AccountError(ERROR_CODES.INVALID_INPUT, 'unknown account provider')
    }
    const selection = readRegistrySelection(registry, provider)
    if (!selection) return undefined
    return directory.get(selection)
  }

  function selectionForLaunch(provider, requested) {
    if (typeof requested === 'string') return requested
    if (isPlainObject(requested) && typeof requested[provider] === 'string') return requested[provider]
    return readRegistrySelection(registry, provider)
  }

  function resolveLaunch(input = {}) {
    assertUsable()
    if (!isPlainObject(input)) {
      throw new AccountError(ERROR_CODES.INVALID_INPUT, 'launch input must be an object')
    }
    if (bindings && typeof bindings.resolve === 'function') {
      return bindings.resolve(input)
    }
    if (!isProviderId(input.provider)) {
      throw new AccountError(ERROR_CODES.INVALID_INPUT, 'unknown account provider')
    }
    const provider = input.provider
    const selection = selectionForLaunch(provider, input.selection)
    let account
    if (selection && selection !== defaultId(provider)) {
      account = typeof registry?.get === 'function' ? registry.get(selection) : undefined
      if (!account) account = directory.get(selection)?.row
    }
    const baseEnv = input.baseEnv ?? input.env ?? env
    return resolveLaunchContext({
      provider,
      route: input.route,
      account: account ?? null,
      mode: account ? 'managed' : 'legacy',
      baseEnv,
      platform,
    })
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    directory.clear()
    directoryByProvider.clear()
    if (cache && typeof cache.dispose === 'function') {
      try {
        await cache.dispose()
      } catch {
        // Disposal is best effort and must stay idempotent.
      }
    }
  }

  return {
    list,
    status,
    resolveAccount,
    resolveSelection,
    resolveLaunch,
    dispose,
    idSalt,
    providerOrder: [...PROVIDER_ORDER],
    // Accepted for composition parity; reads never use them.
    config,
    locks,
    bindings,
    setup,
    onChanged,
    logger,
  }
}

/**
 * @param {{
 *   config?: object,
 *   registry?: object,
 *   adapters?: Record<string, object>|Map<string, object>|object[],
 *   locks?: object,
 *   bindings?: object,
 *   pending?: object,
 *   setup?: object,
 *   onChanged?: Function,
 *   logger?: object,
 *   cache?: object,
 *   cacheOptions?: object,
 *   paths?: object,
 *   env?: object,
 *   platform?: string,
 *   now?: () => number,
 *   idSalt?: string,
 *   randomUUID?: () => string,
 *   maxHomesPerProvider?: number,
 *   deadlineMs?: number,
 * }} [options]
 */
export function createAccountsManager(options = {}) {
  if (!isPlainObject(options)) {
    throw new AccountError(ERROR_CODES.INVALID_INPUT, 'manager options must be an object')
  }
  return createManager(options)
}
