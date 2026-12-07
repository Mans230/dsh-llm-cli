/**
 * WP07 launch env/argv core.
 *
 * `resolveLaunchContext` turns a trusted provider route plus an optional
 * trusted account row into a pure `LaunchContext`. `applyAccountLaunch` folds
 * that context once into a spawn route/argv/env without mutating the caller.
 *
 * The legacy path is deliberately a byte-for-byte passthrough (D5): no account
 * selection means the resolver reports `mode:'legacy'`, contributes no env or
 * argv, and the applier returns the original objects. It never calls
 * `bindingEnv({kind:'default'})`, so ambient `CODEX_HOME`, `GROK_HOME`,
 * `OMP_PROFILE` or `HERMES_HOME` are preserved exactly as before this feature.
 *
 * Keys are opaque sha-256 digests of canonical, non-secret locators. No token,
 * API key, email, label, raw CLI body or path ever appears in a key, and this
 * module does not log.
 */
import { createHash } from 'node:crypto'
import { posix, win32 } from 'node:path'
import {
  HERMES_PROFILE_ENV,
  OMP_PROFILE_ENV,
  bindingEnv,
} from './adapter.js'
import {
  AccountError,
  BINDING_KINDS,
  ERROR_CODES,
  PROVIDERS,
  isProviderId,
} from './types.js'

const MODES = Object.freeze(['legacy', 'managed'])

// The shared selector list is ordered `HERMES_HOME`, `HERMES_PROFILE`, ...
const HERMES_HOME_ENV = HERMES_PROFILE_ENV[0]
const HERMES_PROFILE_NAME = HERMES_PROFILE_ENV[1]

function invalid(message) {
  return new AccountError(ERROR_CODES.INVALID_INPUT, message)
}

function conflict(message) {
  return new AccountError(ERROR_CODES.CONFLICT, message)
}

function pathApiFor(platform) {
  return platform === 'win32' ? win32 : posix
}

/** Lowercase hex digest; the only shape a binding/scope key may expose. */
function digest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Canonical identity form of an absolute locator: platform-normalized,
 * trailing separators removed and case-folded only on Windows. The original
 * path is still what an actual spawn uses; this is only for key derivation.
 */
function canonicalPath(value, platform) {
  const api = pathApiFor(platform)
  if (typeof value !== 'string' || value.trim() === '' || !api.isAbsolute(value)) {
    throw invalid('account binding path must be an absolute path')
  }
  let normalized = api.normalize(value)
  const root = api.parse(normalized).root
  while (
    normalized.length > root.length &&
    (normalized.endsWith('/') || normalized.endsWith('\\'))
  ) {
    normalized = normalized.slice(0, -1)
  }
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** One env value, case-insensitively on Windows, only when it is usable. */
function envValue(env, name, platform) {
  if (!env || typeof env !== 'object') return undefined
  if (platform !== 'win32') {
    return typeof env[name] === 'string' && env[name] !== '' ? env[name] : undefined
  }
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function requireProvider(provider) {
  if (!isProviderId(provider)) throw invalid('unknown account provider')
  return provider
}

function routeProfile(route) {
  if (!route || typeof route !== 'object' || Array.isArray(route)) return null
  if (typeof route.profile !== 'string') return null
  const profile = route.profile.trim()
  return profile === '' ? null : profile
}

function profileValue(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw invalid('account profile must be a string')
  return value
}

function requireBinding(account, provider) {
  if (!account || typeof account !== 'object' || Array.isArray(account)) {
    throw invalid('managed launch requires a trusted account row')
  }
  if (!isProviderId(account.provider)) throw invalid('invalid account provider')
  if (account.provider !== provider) throw conflict('account does not belong to this provider')
  const kind = account.binding?.kind
  if (!BINDING_KINDS.includes(kind)) throw invalid('unsupported account binding')
  if (!PROVIDERS[provider].bindingKinds.includes(kind)) {
    throw invalid('account binding does not match provider')
  }
  return kind
}

function requireLocatorString(value, label) {
  if (typeof value !== 'string' || value === '') {
    throw invalid(`invalid account ${label}`)
  }
  return value
}

function requireLocatorId(value, label) {
  if (
    (typeof value !== 'string' || value === '') &&
    !(typeof value === 'number' && Number.isSafeInteger(value))
  ) {
    throw invalid(`invalid account ${label}`)
  }
  return String(value)
}

/** The non-secret locator identity inside a binding fingerprint. */
function bindingIdentity(kind, binding, platform) {
  switch (kind) {
    case 'grokHome':
      return `home:${canonicalPath(binding.grokHome, platform)}`
    case 'codexHome':
      return `home:${canonicalPath(binding.codexHome, platform)}`
    case 'ompCredential':
      return [
        'provider',
        requireLocatorString(binding.providerId, 'provider id'),
        'credential',
        requireLocatorId(binding.credentialId, 'credential id'),
        'profile',
        profileValue(binding.profile) ?? '',
      ].join(':')
    case 'hermesCredential':
      return [
        'provider',
        requireLocatorString(binding.providerId, 'provider id'),
        'entry',
        requireLocatorString(binding.entryId, 'entry id'),
        'profile',
        profileValue(binding.profile) ?? '',
      ].join(':')
    case 'opencodeCredential':
      return [
        'integration',
        requireLocatorString(binding.integrationId, 'integration id'),
        'credential',
        requireLocatorString(binding.credentialId, 'credential id'),
      ].join(':')
    default:
      throw invalid('unsupported account binding')
  }
}

/** Optional trusted roots passed by WP08 when resolving a physical scope. */
function scopedRoots(options) {
  const paths = options.paths
  if (paths === undefined || paths === null) return {}
  if (typeof paths !== 'object' || Array.isArray(paths)) {
    throw invalid('launch paths must be an object')
  }
  return paths
}

function optionalRoot(value, platform) {
  if (value === undefined || value === null || value === '') return 'default'
  return canonicalPath(value, platform)
}

function legacyScopeIdentity(provider, baseEnv, paths, platform) {
  switch (provider) {
    case 'codex': {
      const home = paths.home ?? envValue(baseEnv, 'CODEX_HOME', platform)
      return home
        ? `home:${canonicalPath(home, platform)}`
        : 'default-home'
    }
    case 'grok': {
      const home = paths.home ?? envValue(baseEnv, 'GROK_HOME', platform)
      return home
        ? `home:${canonicalPath(home, platform)}`
        : 'default-home'
    }
    case 'omp': {
      const profile = paths.profile ?? envValue(baseEnv, OMP_PROFILE_ENV, platform) ?? ''
      return `profile:${profile}`
    }
    case 'hermes': {
      const profile = paths.profile ?? envValue(baseEnv, HERMES_PROFILE_NAME, platform) ?? ''
      const home = paths.home ?? envValue(baseEnv, HERMES_HOME_ENV, platform)
      return `profile:${profile}|root:${optionalRoot(home, platform)}`
    }
    case 'opencode':
      return [
        'config',
        optionalRoot(paths.configRoot, platform),
        'data',
        optionalRoot(paths.dataRoot, platform),
      ].join(':')
    default:
      throw invalid('unknown account provider')
  }
}

function managedScopeIdentity(kind, binding, paths, platform) {
  switch (kind) {
    case 'grokHome':
      return `home:${canonicalPath(binding.grokHome, platform)}`
    case 'codexHome':
      return `home:${canonicalPath(binding.codexHome, platform)}`
    case 'ompCredential':
      return `profile:${profileValue(binding.profile) ?? ''}`
    case 'hermesCredential':
      return `profile:${profileValue(binding.profile) ?? ''}|root:${optionalRoot(paths.home, platform)}`
    case 'opencodeCredential':
      return [
        'config',
        optionalRoot(paths.configRoot, platform),
        'data',
        optionalRoot(paths.dataRoot, platform),
      ].join(':')
    default:
      throw invalid('unsupported account binding')
  }
}

/**
 * Opaque fingerprint of an account binding. A changed home, credential id,
 * provider id or profile changes the key, so session refs fail closed instead
 * of resuming under another store. `default`/missing rows use the literal
 * `legacy:<provider>` operational key.
 *
 * @param {object|null|undefined} account trusted account row
 * @param {{provider?: string, platform?: string}} [options]
 * @returns {string}
 */
export function bindingKeyOf(account, options = {}) {
  const provider = requireProvider(options.provider ?? account?.provider)
  const platform = options.platform ?? process.platform
  if (account === undefined || account === null) return `legacy:${provider}`
  if (typeof account !== 'object' || Array.isArray(account)) throw invalid('invalid account row')
  if (account.provider !== provider) throw invalid('account does not belong to this provider')
  const kind = account.binding?.kind
  if (kind === 'default') return `legacy:${provider}`
  if (!BINDING_KINDS.includes(kind)) throw invalid('unsupported account binding')
  if (!PROVIDERS[provider].bindingKinds.includes(kind)) {
    throw invalid('account binding does not match provider')
  }
  return digest(`binding:${provider}:${bindingIdentity(kind, account.binding, platform)}`)
}

/**
 * Opaque physical-store scope. Legacy ambient access and managed access to the
 * same home/profile must produce the same key so store leases and caches agree.
 *
 * @param {object|null|undefined} account trusted account row
 * @param {{provider?: string, platform?: string, baseEnv?: object, paths?: object}} [options]
 * @returns {string}
 */
export function scopeKeyOf(account, options = {}) {
  const provider = requireProvider(options.provider ?? account?.provider)
  const platform = options.platform ?? process.platform
  const baseEnv = options.baseEnv ?? options.env ?? {}
  if (!baseEnv || typeof baseEnv !== 'object' || Array.isArray(baseEnv)) {
    throw invalid('launch base environment must be an object')
  }
  const paths = scopedRoots(options)
  if (account === undefined || account === null) {
    return digest(`scope:${provider}:${legacyScopeIdentity(provider, baseEnv, paths, platform)}`)
  }
  if (typeof account !== 'object' || Array.isArray(account)) throw invalid('invalid account row')
  if (account.provider !== provider) throw invalid('account does not belong to this provider')
  const kind = account.binding?.kind
  if (kind === 'default') {
    return digest(`scope:${provider}:${legacyScopeIdentity(provider, baseEnv, paths, platform)}`)
  }
  if (!BINDING_KINDS.includes(kind)) throw invalid('unsupported account binding')
  if (!PROVIDERS[provider].bindingKinds.includes(kind)) {
    throw invalid('account binding does not match provider')
  }
  return digest(`scope:${provider}:${managedScopeIdentity(kind, account.binding, paths, platform)}`)
}

/** Internal, non-enumerable plumbing the applier needs without widening the
 * public context shape (and without serializing an env that may hold secrets). */
function attachInternals(context, platform, baseEnv) {
  Object.defineProperty(context, 'platform', {
    value: platform,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  Object.defineProperty(context, 'baseEnv', {
    value: baseEnv,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return context
}

function legacyContext(provider, route, baseEnv, platform) {
  const context = {
    provider,
    accountId: null,
    bindingKey: `legacy:${provider}`,
    scopeKey: scopeKeyOf(null, { provider, baseEnv, platform }),
    mode: 'legacy',
    envDelta: { env: {}, clear: [] },
    argsPrefix: [],
    effectiveProfile: routeProfile(route) ?? legacyProfile(provider, baseEnv, platform),
    paths: {},
    proof: 'legacy',
  }
  return attachInternals(context, platform, baseEnv)
}

function legacyProfile(provider, baseEnv, platform) {
  if (provider === 'omp') return envValue(baseEnv, OMP_PROFILE_ENV, platform) ?? null
  if (provider === 'hermes') return envValue(baseEnv, HERMES_PROFILE_NAME, platform) ?? null
  return null
}

function proofFor(kind, binding) {
  switch (kind) {
    case 'grokHome':
    case 'codexHome':
      return 'home'
    case 'opencodeCredential':
      return 'global'
    case 'ompCredential':
      return 'provider-managed'
    case 'hermesCredential':
      return profileValue(binding.profile) === null ? 'provider-managed' : 'profile'
    default:
      throw invalid('unsupported account binding')
  }
}

function effectiveProfileFor(kind, binding) {
  if (kind === 'ompCredential' || kind === 'hermesCredential') {
    return profileValue(binding.profile)
  }
  return null
}

function pathsFor(kind, binding) {
  if (kind === 'grokHome') return { home: binding.grokHome }
  if (kind === 'codexHome') return { home: binding.codexHome }
  return {}
}

/**
 * Resolve the launch context for one provider/account.
 *
 * @param {{
 *   provider: string,
 *   route?: object|string,
 *   account?: object|null,
 *   mode?: 'legacy'|'managed',
 *   baseEnv?: object,
 *   platform?: string,
 * }} input
 * @returns {object} LaunchContext
 */
export function resolveLaunchContext(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('launch input must be an object')
  }
  const provider = requireProvider(input.provider)
  const platform = input.platform ?? process.platform
  const baseEnv = input.baseEnv ?? {}
  if (!baseEnv || typeof baseEnv !== 'object' || Array.isArray(baseEnv)) {
    throw invalid('launch base environment must be an object')
  }
  const account = input.account ?? null
  const requestedMode = input.mode ?? (account ? 'managed' : 'legacy')
  if (!MODES.includes(requestedMode)) throw invalid('unknown launch mode')
  if (requestedMode === 'managed' && !account) {
    throw invalid('managed launch requires a trusted account row')
  }
  if (requestedMode === 'legacy') {
    return legacyContext(provider, input.route, baseEnv, platform)
  }

  const kind = requireBinding(account, provider)
  // Selecting `<provider>:default` restores unchanged legacy execution; it is
  // a display-row selection, never an operational managed binding.
  if (kind === 'default') {
    return legacyContext(provider, input.route, baseEnv, platform)
  }

  const binding = account.binding
  const paths = pathsFor(kind, binding)
  // Validate locators (absolute homes, profile types) before deriving env.
  const bindingKey = bindingKeyOf(account, { provider, platform })
  const scopeKey = scopeKeyOf(account, { provider, platform, paths })

  let delta
  try {
    delta = bindingEnv(binding, {
      platform,
      provider,
      authType: account.authType,
      apiKey: binding.apiKey === true,
    })
  } catch (error) {
    if (error instanceof TypeError) throw invalid(error.message)
    throw error
  }

  const context = {
    provider,
    accountId: typeof account.id === 'string' && account.id !== '' ? account.id : null,
    bindingKey,
    scopeKey,
    mode: 'managed',
    envDelta: { env: { ...delta.env }, clear: [...delta.clear] },
    argsPrefix: [...delta.args],
    effectiveProfile: effectiveProfileFor(kind, binding),
    paths,
    proof: proofFor(kind, binding),
  }
  return attachInternals(context, platform, baseEnv)
}

/** Remove every matching env name; Windows env names are case-insensitive. */
function deleteEnvNames(env, names, platform) {
  if (!Array.isArray(names) || names.length === 0) return
  if (platform !== 'win32') {
    for (const name of names) delete env[name]
    return
  }
  const wanted = new Set(names.map((name) => String(name).toLowerCase()))
  for (const key of Object.keys(env)) {
    if (wanted.has(key.toLowerCase())) delete env[key]
  }
}

/**
 * Apply a resolved context once.
 *
 * Legacy: returns the original `route`, `args` and `options` references.
 * Managed: copies the base env, removes `clear` names (case-insensitively on
 * Windows), sets each canonical variable once, prepends `argsPrefix` before
 * the CLI verbs, and strips a copied `route.profile` so `spawnCommand` cannot
 * emit a second Hermes `-p` on top of the resolver's provider-specific prefix.
 *
 * @param {object|string} route
 * @param {string[]} args
 * @param {object} [options]
 * @param {object} context
 * @returns {{route: object|string, args: string[], options: object}}
 */
export function applyAccountLaunch(route, args, options, context) {
  if (!context || typeof context !== 'object' || !MODES.includes(context.mode)) {
    throw invalid('invalid launch context')
  }
  if (context.mode === 'legacy') return { route, args, options }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw invalid('CLI arguments must be an array of strings')
  }
  const platform = context.platform ?? process.platform
  const baseOptions = options && typeof options === 'object' && !Array.isArray(options)
    ? options
    : {}
  const baseEnv = baseOptions.env ?? context.baseEnv ?? process.env
  if (!baseEnv || typeof baseEnv !== 'object' || Array.isArray(baseEnv)) {
    throw invalid('launch base environment must be an object')
  }
  const envDelta = context.envDelta
  if (!envDelta || typeof envDelta !== 'object') throw invalid('invalid launch context')

  const env = { ...baseEnv }
  deleteEnvNames(env, envDelta.clear, platform)
  for (const [name, value] of Object.entries(envDelta.env ?? {})) {
    if (typeof value !== 'string') throw invalid('launch env values must be strings')
    // On Windows a differently-cased inherited variable must not survive next
    // to the canonical name. On POSIX this is an exact-name replacement.
    deleteEnvNames(env, [name], platform)
    env[name] = value
  }

  const prefix = Array.isArray(context.argsPrefix) ? context.argsPrefix : []
  if (prefix.some((arg) => typeof arg !== 'string')) throw invalid('invalid launch argv prefix')

  let nextRoute = route
  if (route && typeof route === 'object' && !Array.isArray(route)) {
    const { profile: _ignoredProfile, ...rest } = route
    nextRoute = rest
  }

  return {
    route: nextRoute,
    args: [...prefix, ...args],
    options: { ...baseOptions, env },
  }
}
