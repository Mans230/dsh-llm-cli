/**
 * WP33 account-scoped read sources.
 *
 * One resolver answers the question every read path asks: which physical roots
 * should model catalogs, quota and usage read for this provider/account? It
 * reuses the frozen WP08 path resolver, so a managed home/profile selected for
 * a turn is also the home read by its catalog and usage probes.
 *
 * The resolver never reads a credential store and never rewrites global history.
 * A legacy/default context stays explicitly unscoped and is not attributed to a
 * selected managed account. Cache keys contain only `provider`, `op`, opaque
 * `scopeKey` and the server-issued account id, never a path, label or secret.
 */
import { posix, win32 } from 'node:path'
import { accountsCacheKey } from './cache.js'
import { bindingKeyOf } from './launch.js'
import { accountPaths, effectiveDefaultPaths } from './paths.js'
import {
  AccountError,
  ERROR_CODES,
  PROVIDERS,
  isProviderId,
} from './types.js'

/** Operations that share one resolved physical source but keep distinct keys. */
export const SOURCE_OPERATIONS = Object.freeze(['models', 'quota', 'usage', 'route'])

const DEFAULT_CONTEXT_OPERATION = 'read'

function invalid(message) {
  return new AccountError(ERROR_CODES.INVALID_INPUT, message)
}

function conflict(message) {
  return new AccountError(ERROR_CODES.CONFLICT, message)
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function own(object, key) {
  return isPlainObject(object) && Object.hasOwn(object, key) ? object[key] : undefined
}

function pathApiFor(platform) {
  return platform === 'win32' ? win32 : posix
}

function requireProvider(provider) {
  if (!isProviderId(provider)) throw invalid('unknown account provider')
  return provider
}

function hasTraversal(value) {
  return value.split(/[\\/]+/).some((segment) => segment === '..' || segment === '.')
}

/**
 * Validate one trusted source path. Ambient values never reach this helper:
 * config/route/explicit overrides are operator input and fail closed.
 */
function trustedPath(value, field, platform) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(`invalid trusted ${field} path`)
  }
  if (value.trim() !== value || value.includes('\u0000') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw invalid(`invalid ${field} path`)
  }
  const api = pathApiFor(platform)
  if (!api.isAbsolute(value)) throw invalid(`${field} path must be absolute`)
  if (hasTraversal(value)) throw invalid(`${field} path must not contain traversal segments`)
  return api.normalize(value)
}

function selectionOf(registry, provider) {
  if (!registry) return undefined
  try {
    if (typeof registry.selection === 'function') return registry.selection(provider)
    return own(registry.selection, provider)
  } catch {
    return undefined
  }
}

function registryIsDegraded(registry) {
  if (!registry) return false
  try {
    return registry.degraded === true
  } catch {
    return true
  }
}

function registryGet(registry, id) {
  if (!registry || typeof registry.get !== 'function') return undefined
  try {
    return registry.get(id)
  } catch {
    return undefined
  }
}

function providerConfig(config, provider) {
  return own(own(config, 'providers'), provider)
}

/**
 * Pick the winning trusted override for one extra source field.
 *
 * Precedence matches WP08: explicit `overrides`, then a trusted `paths`
 * context, then the provider route, then `providers.<id>`, then the historical
 * top-level config spelling (`grokUsageDir`, ...). The winning label is kept so
 * a caller can mark the source external.
 */
function extraOverride(provider, field, input, config, platform) {
  const groups = []
  const explicit = own(input, 'overrides')
  const paths = own(input, 'paths')
  const route = own(input, 'route')
  if (isPlainObject(explicit)) groups.push({ values: explicit, label: 'overrides', prefixed: false })
  if (isPlainObject(paths)) groups.push({ values: paths, label: 'paths', prefixed: false })
  if (isPlainObject(route)) groups.push({ values: route, label: 'route', prefixed: false })
  const providerConfigValue = providerConfig(config, provider)
  if (isPlainObject(providerConfigValue)) {
    groups.push({ values: providerConfigValue, label: `providers.${provider}`, prefixed: false })
  }
  if (isPlainObject(config)) groups.push({ values: config, label: 'config', prefixed: true })

  const generic = field === 'modelsCacheFile'
    ? ['modelsCacheFile']
    : ['usageDir', 'sessionsDir', 'sessions']
  const prefixed = field === 'modelsCacheFile'
    ? [`${provider}ModelsCache`, `${provider}ModelsCacheFile`]
    : [`${provider}UsageDir`]

  for (const group of groups) {
    const keys = group.prefixed ? prefixed : [...generic, ...prefixed]
    for (const key of keys) {
      if (!Object.hasOwn(group.values, key)) continue
      const value = group.values[key]
      if (value === undefined || value === null) continue
      return {
        value: trustedPath(value, field, platform),
        label: `${group.label}.${key}`,
      }
    }
  }
  return undefined
}

function defaultModelsCacheFile(provider, paths, api) {
  if (provider === 'codex' || provider === 'grok') {
    return typeof paths.home === 'string' ? api.join(paths.home, 'models_cache.json') : undefined
  }
  if (provider === 'omp') {
    if (typeof paths.configFile === 'string') return paths.configFile
    return typeof paths.home === 'string'
      ? api.join(paths.home, 'agent', 'models.json')
      : undefined
  }
  return typeof paths.configFile === 'string' ? paths.configFile : undefined
}

function defaultUsageDir(provider, paths, api) {
  if (typeof paths.sessions === 'string' && paths.sessions !== '') return paths.sessions
  if (provider === 'opencode' && typeof paths.dataRoot === 'string') return paths.dataRoot
  if (typeof paths.home === 'string') {
    return provider === 'codex' || provider === 'grok'
      ? api.join(paths.home, 'sessions')
      : paths.home
  }
  return typeof paths.dataRoot === 'string'
    ? paths.dataRoot
    : typeof paths.configRoot === 'string'
      ? paths.configRoot
      : undefined
}

function uniqueStrings(values) {
  const result = []
  for (const value of values) {
    if (typeof value === 'string' && value !== '' && !result.includes(value)) result.push(value)
  }
  return result
}

/**
 * @param {{
 *   paths?: object,          // optional WP08 module injection (accountPaths)
 *   registry?: object,       // {get, selection, degraded}
 *   config?: object,         // trusted normalized host config
 *   now?: () => number,
 *   env?: object,
 *   platform?: string,
 *   homeDir?: string,
 * }} [options]
 */
export function createSourceResolver(options = {}) {
  if (!isPlainObject(options)) throw invalid('source resolver options must be an object')
  const config = isPlainObject(options.config) ? options.config : {}
  const registry = options.registry
  const now = typeof options.now === 'function' ? options.now : Date.now
  const platform = options.platform ?? process.platform
  const env = isPlainObject(options.env) ? options.env : process.env
  const homeDir = typeof options.homeDir === 'string' && options.homeDir !== ''
    ? options.homeDir
    : undefined
  const pathsApi = isPlainObject(options.paths) && typeof options.paths.accountPaths === 'function'
    ? options.paths
    : { accountPaths, effectiveDefaultPaths }
  const api = pathApiFor(platform)

  /** scopeKey -> invalidation generation. */
  const generations = new Map()

  function generationOf(scopeKey) {
    if (typeof scopeKey !== 'string' || scopeKey === '') return 0
    return generations.get(scopeKey) ?? 0
  }

  function accountFromRegistry(provider, accountId) {
    const row = registryGet(registry, accountId)
    if (!row || row.provider !== provider) {
      throw conflict('the selected account is no longer available')
    }
    return row
  }

  function resolve(input = {}) {
    if (!isPlainObject(input)) throw invalid('source resolve input must be an object')
    const provider = requireProvider(input.provider)
    const route = isPlainObject(input.route) ? input.route : undefined
    const warnings = []
    let account = null
    let source = 'legacy'

    const explicitId = input.accountId
    const accountIdWasSupplied = Object.hasOwn(input, 'accountId')
    if (accountIdWasSupplied && (explicitId === null || explicitId === '')) {
      // An explicit null/empty account id is the legacy default, not a request
      // to fall back to the current selection.
      source = 'legacy'
    } else if (explicitId !== undefined && explicitId !== null && explicitId !== '') {
      if (typeof explicitId !== 'string') throw invalid('account id must be a string')
      if (explicitId === `${provider}:default`) {
        source = 'explicit'
      } else {
        account = accountFromRegistry(provider, explicitId)
        source = 'explicit'
      }
    } else if (isPlainObject(input.account)) {
      if (input.account.provider !== provider) {
        throw conflict('account does not belong to this provider')
      }
      account = input.account
      source = 'explicit'
    } else {
      const selection = selectionOf(registry, provider)
      if (registryIsDegraded(registry)) {
        warnings.push({
          code: ERROR_CODES.REGISTRY_DEGRADED,
          message: 'the account registry is degraded; reading the legacy default',
        })
      } else if (
        typeof selection === 'string' &&
        selection !== '' &&
        selection !== `${provider}:default`
      ) {
        const row = registryGet(registry, selection)
        if (row && row.provider === provider) {
          account = row
          source = 'selection'
        } else {
          warnings.push({
            code: ERROR_CODES.CONFLICT,
            message: 'the selected account is no longer available; using the legacy default',
          })
        }
      }
    }

    const bindingKind = isPlainObject(account?.binding) ? account.binding.kind : undefined
    const managed = Boolean(account) &&
      bindingKind !== undefined &&
      bindingKind !== 'default' &&
      PROVIDERS[provider].bindingKinds.includes(bindingKind)
    if (account && bindingKind !== undefined && bindingKind !== 'default' && !managed) {
      throw invalid('account binding does not match provider')
    }

    const accountId = managed && typeof account.id === 'string' ? account.id : null
    const bindingKey = managed
      ? bindingKeyOf(account, { provider, platform })
      : `legacy:${provider}`

    const pathInput = {
      provider,
      account: managed ? account : null,
      mode: managed ? 'managed' : 'legacy',
      route,
      config,
      env,
      platform,
      homeDir,
      paths: isPlainObject(input.paths) ? input.paths : undefined,
      overrides: isPlainObject(input.overrides) ? input.overrides : undefined,
    }
    const resolved = typeof pathsApi.accountPaths === 'function'
      ? pathsApi.accountPaths(pathInput, input.overrides)
      : accountPaths(pathInput, input.overrides)
    const derivedScopeKey = typeof resolved.scopeKey === 'string' ? resolved.scopeKey : ''
    if (derivedScopeKey === '') throw invalid('effective account paths returned no scope')

    if (input.scopeKey !== undefined && input.scopeKey !== null && input.scopeKey !== '') {
      if (typeof input.scopeKey !== 'string') throw invalid('scope key must be a string')
      if (input.scopeKey !== derivedScopeKey) {
        throw conflict('the supplied scope does not match the resolved physical source')
      }
    }
    const scopeKey = derivedScopeKey

    const paths = { ...(isPlainObject(resolved.paths) ? resolved.paths : {}) }
    const modelOverride = extraOverride(provider, 'modelsCacheFile', input, config, platform)
    const usageOverride = extraOverride(provider, 'usageDir', input, config, platform)
    const modelsCacheFile = modelOverride?.value ??
      defaultModelsCacheFile(provider, paths, api)
    const usageDir = usageOverride?.value ?? defaultUsageDir(provider, paths, api)
    if (modelsCacheFile !== undefined) paths.modelsCacheFile = modelsCacheFile
    if (usageDir !== undefined) paths.usageDir = usageDir

    const sourceLabels = isPlainObject(resolved.sources) ? { ...resolved.sources } : {}
    if (modelOverride) sourceLabels.modelsCacheFile = { kind: 'config', label: modelOverride.label }
    if (usageOverride) sourceLabels.usageDir = { kind: 'config', label: usageOverride.label }

    const overrides = uniqueStrings([
      ...(Array.isArray(resolved.overrideLabels) ? resolved.overrideLabels : []),
      modelOverride?.label,
      usageOverride?.label,
    ])

    const accountScoped = managed
    const quotaPaths = {
      ...paths,
      ...(usageDir !== undefined ? { usageDir } : {}),
      ...(modelsCacheFile !== undefined ? { modelsCacheFile } : {}),
    }

    const context = {
      provider,
      cacheProvider: provider,
      accountId,
      bindingKey,
      bindingKind: managed ? bindingKind : 'default',
      scopeKey,
      mode: managed ? 'managed' : 'legacy',
      proof: managed ? resolved.proof ?? (bindingKind === 'grokHome' || bindingKind === 'codexHome' ? 'home' : 'provider-managed') : 'legacy',
      isDefault: !managed,
      profile: resolved.profile ?? null,
      source,
      pathSource: resolved.source,
      sources: sourceLabels,
      overrides,
      paths,
      models: {
        provider,
        accountId,
        scopeKey,
        cacheFile: modelsCacheFile,
        configFile: paths.configFile,
        home: paths.home,
        profile: resolved.profile ?? null,
        external: Boolean(modelOverride),
        source: modelOverride?.label,
      },
      quota: {
        provider,
        accountId,
        scopeKey,
        paths: quotaPaths,
        usageDir,
        external: Boolean(usageOverride),
      },
      usage: {
        provider,
        accountId,
        scopeKey,
        dir: usageDir,
        path: usageDir,
        external: Boolean(usageOverride),
        source: usageOverride?.label,
        historical: 'source-scoped',
      },
      attribution: {
        accountScoped,
        retrospective: false,
        historical: 'source-scoped',
        scopeKey,
        accountId,
      },
      generation: generationOf(scopeKey),
      checkedAt: now(),
      warnings: [
        ...(Array.isArray(resolved.warnings) ? resolved.warnings : []),
        ...warnings,
      ],
    }
    return context
  }

  /**
   * Stable cache key for one read operation. The operation defaults to the
   * context's `operation`/`op` field, then to `read`; callers normally pass
   * `models`, `quota` or `usage` explicitly.
   */
  function cacheKey(context, operation) {
    if (!isPlainObject(context)) throw invalid('cache key requires a source context')
    const provider = requireProvider(context.provider)
    if (typeof context.scopeKey !== 'string' || context.scopeKey === '') {
      throw invalid('cache key requires a source scope')
    }
    const op = operation ?? context.operation ?? context.op ?? DEFAULT_CONTEXT_OPERATION
    if (typeof op !== 'string' || op === '') throw invalid('cache key requires an operation')
    return accountsCacheKey({
      provider,
      op,
      scopeKey: context.scopeKey,
      accountId: typeof context.accountId === 'string' ? context.accountId : undefined,
    })
  }

  /**
   * Advance one physical scope's generation so an older in-flight read cannot
   * populate a cache after a mutation. Returns the new generation.
   */
  function invalidate(scopeKey) {
    if (typeof scopeKey !== 'string' || scopeKey === '') {
      throw invalid('cache invalidation requires a source scope')
    }
    const next = generationOf(scopeKey) + 1
    generations.set(scopeKey, next)
    return next
  }

  return { resolve, cacheKey, invalidate, generationOf }
}
