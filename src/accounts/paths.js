/**
 * WP08 effective paths and managed-home allocation.
 *
 * This module answers one question without touching a credential store: which
 * physical home/config/data roots would this provider actually use, and why?
 * It is the single source of truth for the synthetic host-default row, the
 * managed-home allocator and the trusted roots a physical scope key needs.
 *
 * Precedence (highest first), documented here and enforced per field:
 *   1. a managed registry binding (managed launches only)
 *   2. an explicit trusted resolver override (`overrides`)
 *   3. a trusted `paths` context supplied by the caller (WP09)
 *   4. a trusted provider route override (`route.codexHome`, ...)
 *   5. trusted provider configuration (`providers.<id>.home`, ...)
 *   6. the provider's ambient environment selector (`CODEX_HOME`, ...)
 *   7. the platform user-profile default (`~/.codex`, ...)
 *
 * No `~` expansion is performed, no label is ever interpolated into a path and
 * a path containing `..`/`.` segments, a NUL or a control character is refused.
 * Ambient values are untrusted input: an unusable ambient value is ignored with
 * a value-free warning rather than breaking an otherwise working legacy launch.
 * Trusted config/route overrides are operator input and fail closed.
 */
import { randomUUID as cryptoRandomUUID } from 'node:crypto'
import {
  chmodSync as fsChmodSync,
  existsSync as fsExistsSync,
  mkdirSync as fsMkdirSync,
  realpathSync as fsRealpathSync,
  statSync as fsStatSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, posix, win32 } from 'node:path'
import { HERMES_PROFILE_ENV, OMP_PROFILE_ENV } from './adapter.js'
import { scopeKeyOf } from './launch.js'
import { defaultAccountRegistryFile } from './registry.js'
import {
  AccountError,
  BINDING_KINDS,
  ERROR_CODES,
  PROVIDERS,
  isProviderId,
} from './types.js'

/** Private directory name under the registry's parent. */
export const MANAGED_ROOT_NAME = 'llm-cli-accounts'

/** Default per-provider home directory names under the user profile. */
const DEFAULT_HOME_NAMES = Object.freeze({
  codex: '.codex',
  grok: '.grok',
  omp: '.omp',
  hermes: '.hermes',
})

const HOME_FIELDS = Object.freeze(['home', 'configRoot', 'dataRoot', 'configFile', 'sessions', 'profile'])
const OPERATIONS = Object.freeze(['read', 'write', 'delete'])
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function invalid(message) {
  return new AccountError(ERROR_CODES.INVALID_INPUT, message)
}

function conflict(message) {
  return new AccountError(ERROR_CODES.CONFLICT, message)
}

function pathApiFor(platform) {
  return platform === 'win32' ? win32 : posix
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function own(object, key) {
  return isPlainObject(object) && Object.hasOwn(object, key) ? object[key] : undefined
}

function requireProvider(provider) {
  if (!isProviderId(provider)) throw invalid('unknown account provider')
  return provider
}

function source(kind, label) {
  return { kind, label }
}

/**
 * One environment entry, case-insensitively on Windows. The returned `name`
 * preserves the caller's spelling so a source label never invents a name.
 */
function envEntry(env, name, platform) {
  if (!isPlainObject(env)) return undefined
  if (platform !== 'win32') {
    return typeof env[name] === 'string' && env[name] !== ''
      ? { name, value: env[name] }
      : undefined
  }
  if (typeof env[name] === 'string' && env[name] !== '') return { name, value: env[name] }
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === wanted && typeof value === 'string' && value !== '') {
      return { name: key, value }
    }
  }
  return undefined
}

function hasTraversal(value) {
  return value.split(/[\\/]+/).some((segment) => segment === '..' || segment === '.')
}

/**
 * Validate and normalize one absolute path. `trusted` controls only the error
 * message; the checks are identical because an ambient value that reaches a
 * child process is just as dangerous as a configured one.
 */
function normalizePath(value, { platform, field, trusted = true }) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(trusted ? `invalid trusted ${field} path` : `invalid ambient ${field} path`)
  }
  if (value.trim() !== value || value.includes('\u0000') || /[\u0000-\u001f\u007f]/.test(value)) {
    throw invalid(`invalid ${field} path`)
  }
  const api = pathApiFor(platform)
  if (!api.isAbsolute(value)) throw invalid(`${field} path must be absolute`)
  if (hasTraversal(value)) throw invalid(`${field} path must not contain traversal segments`)
  const normalized = api.normalize(value)
  const root = api.parse(normalized).root
  let result = normalized
  while (
    result.length > root.length &&
    (result.endsWith('/') || result.endsWith('\\'))
  ) {
    result = result.slice(0, -1)
  }
  return result
}

/** Validate a profile name; it must never become a path or argv escape. */
function normalizeProfile(value, { field, trusted = true } = {}) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') {
    throw invalid(trusted ? `invalid trusted ${field ?? 'profile'}` : 'invalid ambient profile')
  }
  const text = value.trim()
  if (
    text === '' ||
    text !== value ||
    text.length > 200 ||
    text.startsWith('-') ||
    /[\u0000-\u001f\u007f]/.test(text) ||
    text.split(/[\\/]+/).some((segment) => segment === '..' || segment === '.' || segment === '') ||
    text.includes('..') ||
    /[\\/]/.test(text)
  ) {
    throw invalid(trusted ? `invalid trusted ${field ?? 'profile'}` : 'invalid ambient profile')
  }
  return text
}

/** Path comparison key: normalized, no trailing separator, case-folded on Windows. */
function comparisonKey(value, platform) {
  const api = pathApiFor(platform)
  let text = api.normalize(value)
  const root = api.parse(text).root
  while (text.length > root.length && (text.endsWith('/') || text.endsWith('\\'))) {
    text = text.slice(0, -1)
  }
  return platform === 'win32' ? text.toLowerCase() : text
}

function samePath(left, right, platform) {
  return comparisonKey(left, platform) === comparisonKey(right, platform)
}

function isWithin(child, root, platform) {
  const foldedChild = comparisonKey(child, platform)
  const foldedRoot = comparisonKey(root, platform)
  const separator = platform === 'win32' ? '\\' : '/'
  const prefix = foldedRoot.endsWith(separator) ? foldedRoot : `${foldedRoot}${separator}`
  return foldedChild === foldedRoot || foldedChild.startsWith(prefix)
}

/** The platform's user-profile root, used only to derive defaults. */
function userRoot(env, platform, homeDir) {
  const api = pathApiFor(platform)
  const candidates = platform === 'win32'
    ? [own(env, 'USERPROFILE'), own(env, 'HOME')]
    : [own(env, 'HOME'), own(env, 'USERPROFILE')]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue
    try {
      return normalizePath(candidate, { platform, field: 'user profile root' })
    } catch {
      // Try the next spelling, then the process/home-directory fallback.
    }
  }
  return normalizePath(homeDir ?? homedir(), { platform, field: 'user profile root' })
}

function readAmbientPath(env, name, platform, warnings, field) {
  const entry = envEntry(env, name, platform)
  if (!entry) return undefined
  try {
    return {
      value: normalizePath(entry.value, { platform, field, trusted: false }),
      label: entry.name,
    }
  } catch {
    warnings.push({
      code: ERROR_CODES.INVALID_INPUT,
      message: `ignored an unusable ${entry.name} value from the environment`,
    })
    return undefined
  }
}

function readAmbientProfile(env, name, platform, warnings) {
  const entry = envEntry(env, name, platform)
  if (!entry) return undefined
  try {
    return { value: normalizeProfile(entry.value, { trusted: false }), label: entry.name }
  } catch {
    warnings.push({
      code: ERROR_CODES.INVALID_INPUT,
      message: `ignored an unusable ${entry.name} value from the environment`,
    })
    return undefined
  }
}

/** Route/override aliases for one canonical field. */
function keyCandidates(provider, field) {
  const keys = []
  if (field === 'home') keys.push(`${provider}Home`)
  keys.push(field)
  if (field === 'configFile') keys.push('configPath')
  if (field === 'sessions') keys.push('sessionsDir', 'usageDir')
  return keys
}

/**
 * Resolve the winning trusted override per field. Only the field that actually
 * wins is recorded, so a shadowed config value does not appear as a label.
 */
function collectOverrides(provider, input) {
  const overrides = {}
  const explicit = isPlainObject(input.overrides) ? input.overrides : {}
  const contextPaths = isPlainObject(input.paths) ? input.paths : {}
  const route = isPlainObject(input.route) ? input.route : {}
  const config = isPlainObject(input.config)
    ? own(own(input.config, 'providers'), provider)
    : undefined
  const configProvider = isPlainObject(config) ? config : {}

  for (const field of HOME_FIELDS) {
    const candidates = keyCandidates(provider, field)
    let found
    for (const key of candidates) {
      if (Object.hasOwn(explicit, key) && explicit[key] !== undefined && explicit[key] !== null) {
        found = { value: explicit[key], label: `overrides.${key}` }
        break
      }
    }
    if (!found) {
      for (const key of candidates) {
        if (Object.hasOwn(contextPaths, key) && contextPaths[key] !== undefined && contextPaths[key] !== null) {
          found = { value: contextPaths[key], label: `paths.${key}` }
          break
        }
      }
    }
    if (!found) {
      for (const key of candidates) {
        if (Object.hasOwn(route, key) && route[key] !== undefined && route[key] !== null) {
          found = { value: route[key], label: `route.${key}` }
          break
        }
      }
    }
    if (!found) {
      for (const key of candidates) {
        if (
          Object.hasOwn(configProvider, key) &&
          configProvider[key] !== undefined &&
          configProvider[key] !== null
        ) {
          found = { value: configProvider[key], label: `providers.${provider}.${key}` }
          break
        }
      }
    }
    if (found) overrides[field] = { ...found, kind: 'config' }
  }
  return overrides
}

function trustedPathOverride(entry, platform, field) {
  if (!entry) return undefined
  return {
    value: normalizePath(entry.value, { platform, field }),
    source: source(entry.kind, entry.label),
  }
}

function trustedProfileOverride(entry) {
  if (!entry) return undefined
  return {
    value: normalizeProfile(entry.value, { field: 'profile' }),
    source: source(entry.kind, entry.label),
  }
}

function bindingProfile(binding) {
  if (!isPlainObject(binding)) return null
  return normalizeProfile(binding.profile ?? null, { field: 'profile' })
}

function validateBinding(provider, account) {
  if (!isPlainObject(account)) throw invalid('managed account row is required')
  if (!isProviderId(account.provider)) throw invalid('invalid account provider')
  if (account.provider !== provider) throw conflict('account does not belong to this provider')
  const kind = account.binding?.kind
  if (!BINDING_KINDS.includes(kind)) throw invalid('unsupported account binding')
  if (!PROVIDERS[provider].bindingKinds.includes(kind)) {
    throw invalid('account binding does not match provider')
  }
  return kind
}

function bindingHome(provider, binding, platform) {
  if (provider === 'codex') {
    return normalizePath(binding.codexHome, { platform, field: 'codex home' })
  }
  if (provider === 'grok') {
    return normalizePath(binding.grokHome, { platform, field: 'grok home' })
  }
  throw invalid('provider does not use a home binding')
}

function derived(field) {
  return source('derived', field)
}

function defaultRowFor(provider) {
  return {
    id: `${provider}:default`,
    provider,
    label: 'Host default',
    authType: 'unknown',
    binding: { kind: 'default' },
    source: 'host-default',
    isDefault: true,
    visible: true,
  }
}

function overallSource(mode, sources) {
  if (mode === 'managed') return 'managed'
  const values = Object.values(sources)
  if (values.some((entry) => entry?.kind === 'config')) return 'config'
  if (values.some((entry) => entry?.kind === 'ambient')) return 'ambient'
  return 'default'
}

function overrideLabels(sources) {
  const labels = []
  for (const entry of Object.values(sources)) {
    if (!entry || entry.kind !== 'config') continue
    if (!labels.includes(entry.label)) labels.push(entry.label)
  }
  return labels
}

/**
 * Resolve provider roots given an already validated binding/mode.
 *
 * Returns `{paths, profile, sources, scopeRoots, warnings}`. `paths` holds the
 * actual effective roots for probes/catalogs; `scopeRoots` is the trusted,
 * non-secret identity used to derive a physical scope key.
 */
function resolveRoots({
  provider,
  mode,
  binding,
  overrides,
  env,
  platform,
  homeDir,
  warnings,
}) {
  const api = pathApiFor(platform)
  const root = userRoot(env, platform, homeDir)
  const paths = {}
  const sources = {}
  let profile = null
  let scopeRoots = {}

  if (provider === 'codex' || provider === 'grok') {
    const name = provider === 'codex' ? 'CODEX_HOME' : 'GROK_HOME'
    let home
    let homeSource
    if (mode === 'managed' && binding?.kind === `${provider}Home`) {
      home = bindingHome(provider, binding, platform)
      homeSource = source('binding', 'registry binding')
    } else {
      const configured = trustedPathOverride(overrides.home, platform, 'home')
      const ambient = readAmbientPath(env, name, platform, warnings, 'home')
      if (configured) {
        home = configured.value
        homeSource = configured.source
      } else if (ambient) {
        home = ambient.value
        homeSource = source('ambient', ambient.label)
      } else {
        home = api.join(root, DEFAULT_HOME_NAMES[provider])
        homeSource = source('default', 'default')
      }
    }
    const sessions = trustedPathOverride(overrides.sessions, platform, 'sessions')
    paths.home = home
    paths.sessions = sessions ? sessions.value : api.join(home, 'sessions')
    sources.home = homeSource
    sources.sessions = sessions ? sessions.source : derived('home')
    scopeRoots = { home }
  } else if (provider === 'omp') {
    const configuredHome = trustedPathOverride(overrides.home, platform, 'home')
    const ambientHome = readAmbientPath(env, 'OMP_HOME', platform, warnings, 'home')
    const home = configuredHome
      ? configuredHome.value
      : ambientHome
        ? ambientHome.value
        : api.join(root, DEFAULT_HOME_NAMES.omp)
    const profileOverride = trustedProfileOverride(overrides.profile)
    const ambientProfile = readAmbientProfile(env, OMP_PROFILE_ENV, platform, warnings)
    if (mode === 'managed') {
      profile = bindingProfile(binding)
    } else {
      profile = profileOverride
        ? profileOverride.value
        : ambientProfile
          ? ambientProfile.value
          : null
    }
    const configFile = trustedPathOverride(overrides.configFile, platform, 'configFile')
    const sessions = trustedPathOverride(overrides.sessions, platform, 'sessions')
    paths.home = home
    paths.configFile = configFile ? configFile.value : api.join(home, 'agent', 'config.yml')
    paths.sessions = sessions ? sessions.value : api.join(home, 'agent', 'sessions')
    sources.home = configuredHome
      ? configuredHome.source
      : ambientHome
        ? source('ambient', ambientHome.label)
        : source('default', 'default')
    if (mode === 'managed') {
      sources.profile = source('binding', 'registry binding')
    } else if (profileOverride) {
      sources.profile = profileOverride.source
    } else if (ambientProfile) {
      sources.profile = source('ambient', ambientProfile.label)
    } else {
      sources.profile = source('default', 'default')
    }
    sources.configFile = configFile ? configFile.source : derived('home')
    sources.sessions = sessions ? sessions.source : derived('home')
    scopeRoots = { home, profile }
  } else if (provider === 'hermes') {
    const localAppData = platform === 'win32'
      ? readAmbientPath(env, 'LOCALAPPDATA', platform, warnings, 'local app data')
      : undefined
    const defaultRoot = localAppData
      ? api.join(localAppData.value, 'hermes')
      : api.join(root, DEFAULT_HOME_NAMES.hermes)
    const configuredHome = trustedPathOverride(overrides.home, platform, 'home')
    const ambientHome = readAmbientPath(env, HERMES_PROFILE_ENV[0], platform, warnings, 'home')
    let home
    let homeSource
    if (configuredHome) {
      home = configuredHome.value
      homeSource = configuredHome.source
    } else if (mode !== 'managed' && ambientHome) {
      home = ambientHome.value
      homeSource = source('ambient', ambientHome.label)
    } else {
      home = defaultRoot
      homeSource = source('default', 'default')
    }
    const profileOverride = trustedProfileOverride(overrides.profile)
    const ambientProfile = readAmbientProfile(env, HERMES_PROFILE_ENV[1], platform, warnings)
    if (mode === 'managed') {
      profile = bindingProfile(binding)
    } else {
      profile = profileOverride
        ? profileOverride.value
        : ambientProfile
          ? ambientProfile.value
          : null
    }
    const configured = trustedPathOverride(overrides.configFile, platform, 'configFile')
    const ambientConfig = readAmbientPath(env, HERMES_PROFILE_ENV[2], platform, warnings, 'config file')
    const ambientConfigDir = readAmbientPath(env, HERMES_PROFILE_ENV[3], platform, warnings, 'config dir')
    const derivedConfig = profile
      ? api.join(home, 'profiles', profile, 'config.yaml')
      : api.join(home, 'config.yaml')
    paths.home = home
    paths.configFile = configured
      ? configured.value
      : ambientConfig
        ? ambientConfig.value
        : ambientConfigDir
          ? api.join(ambientConfigDir.value, 'config.yaml')
          : derivedConfig
    sources.home = homeSource
    if (mode === 'managed') {
      sources.profile = source('binding', 'registry binding')
    } else if (profileOverride) {
      sources.profile = profileOverride.source
    } else if (ambientProfile) {
      sources.profile = source('ambient', ambientProfile.label)
    } else {
      sources.profile = source('default', 'default')
    }
    sources.configFile = configured
      ? configured.source
      : ambientConfig
        ? source('ambient', ambientConfig.label)
        : ambientConfigDir
          ? source('ambient', ambientConfigDir.label)
          : derived(profile ? 'profile' : 'home')
    scopeRoots = { home, profile }
  } else if (provider === 'opencode') {
    const configuredConfig = trustedPathOverride(overrides.configRoot, platform, 'config root')
    const configuredData = trustedPathOverride(overrides.dataRoot, platform, 'data root')
    const ambientConfigDir = readAmbientPath(env, 'OPENCODE_CONFIG_DIR', platform, warnings, 'config root')
    const xdgConfig = readAmbientPath(env, 'XDG_CONFIG_HOME', platform, warnings, 'config root')
    const xdgData = readAmbientPath(env, 'XDG_DATA_HOME', platform, warnings, 'data root')
    const configRoot = configuredConfig
      ? configuredConfig.value
      : ambientConfigDir
        ? ambientConfigDir.value
        : xdgConfig
          ? api.join(xdgConfig.value, 'opencode')
          : api.join(root, '.config', 'opencode')
    const dataRoot = configuredData
      ? configuredData.value
      : xdgData
        ? api.join(xdgData.value, 'opencode')
        : api.join(root, '.local', 'share', 'opencode')
    const configuredFile = trustedPathOverride(overrides.configFile, platform, 'config file')
    const ambientFile = readAmbientPath(env, 'OPENCODE_CONFIG', platform, warnings, 'config file')
    paths.configRoot = configRoot
    paths.dataRoot = dataRoot
    paths.configFile = configuredFile
      ? configuredFile.value
      : ambientFile
        ? ambientFile.value
        : api.join(configRoot, 'opencode.json')
    sources.configRoot = configuredConfig
      ? configuredConfig.source
      : ambientConfigDir
        ? source('ambient', ambientConfigDir.label)
        : xdgConfig
          ? source('ambient', xdgConfig.label)
          : source('default', 'default')
    sources.dataRoot = configuredData
      ? configuredData.source
      : xdgData
        ? source('ambient', xdgData.label)
        : source('default', 'default')
    sources.configFile = configuredFile
      ? configuredFile.source
      : ambientFile
        ? source('ambient', ambientFile.label)
        : derived('configRoot')
    scopeRoots = { configRoot, dataRoot }
  } else {
    throw invalid('unknown account provider')
  }

  return { paths, profile, sources, scopeRoots, warnings }
}

function scopePathsFor(provider, scopeRoots) {
  if (provider === 'opencode') {
    return { configRoot: scopeRoots.configRoot, dataRoot: scopeRoots.dataRoot }
  }
  if (provider === 'omp') return { profile: scopeRoots.profile }
  if (provider === 'hermes') return { profile: scopeRoots.profile, home: scopeRoots.home }
  return { home: scopeRoots.home }
}

/**
 * Resolve effective paths for one account/launch context.
 *
 * `input` accepts the frozen `LaunchContext` fields plus the trusted resolution
 * inputs: `provider`, `account`, `route`, `config`, `env`/`baseEnv`, `platform`,
 * `homeDir`, `paths` and `overrides`. The optional second argument is an
 * additional trusted override set and wins over `input.overrides`.
 *
 * @param {object} input
 * @param {object} [overrides]
 * @returns {object}
 */
export function accountPaths(input = {}, overrides) {
  if (!isPlainObject(input)) throw invalid('path input must be an object')
  const provider = requireProvider(input.provider)
  const platform = input.platform ?? process.platform
  const env = input.env ?? input.baseEnv ?? {}
  if (!isPlainObject(env)) throw invalid('account environment must be an object')
  const homeDir = homeDirOf(input)
  const warnings = []
  const account = input.account ?? null
  let mode = input.mode
  if (mode === undefined) {
    mode = account && account.binding?.kind !== 'default' ? 'managed' : 'legacy'
  }
  if (mode !== 'legacy' && mode !== 'managed') throw invalid('unknown launch mode')
  if (mode === 'managed' && !account) throw invalid('managed paths require a trusted account row')

  let binding = null
  let bindingKind = 'default'
  if (mode === 'managed') {
    bindingKind = validateBinding(provider, account)
    if (bindingKind === 'default') {
      mode = 'legacy'
    } else {
      binding = account.binding
    }
  }

  const mergedOverrides = {
    ...(isPlainObject(input.overrides) ? input.overrides : {}),
    ...(isPlainObject(overrides) ? overrides : {}),
  }
  if (input.overrides !== undefined && input.overrides !== null && !isPlainObject(input.overrides)) {
    throw invalid('path overrides must be an object')
  }
  if (input.paths !== undefined && input.paths !== null && !isPlainObject(input.paths)) {
    throw invalid('path context must be an object')
  }
  if (overrides !== undefined && overrides !== null && !isPlainObject(overrides)) {
    throw invalid('path overrides must be an object')
  }

  const resolved = resolveRoots({
    provider,
    mode,
    binding,
    overrides: collectOverrides(provider, { ...input, overrides: mergedOverrides }),
    env,
    platform,
    homeDir,
    warnings,
  })

  const accountForScope = mode === 'managed' ? account : null
  const scopeKey = scopeKeyOf(accountForScope, {
    provider,
    platform,
    baseEnv: env,
    paths: scopePathsFor(provider, resolved.scopeRoots),
  })

  const isDefault = mode !== 'managed'
  return {
    provider,
    id: isDefault ? `${provider}:default` : account.id,
    accountId: isDefault ? null : (typeof account.id === 'string' ? account.id : null),
    isDefault,
    visible: true,
    bindingKind,
    mode,
    profile: resolved.profile,
    source: overallSource(mode, resolved.sources),
    sources: resolved.sources,
    overrideLabels: overrideLabels(resolved.sources),
    paths: resolved.paths,
    scopeRoots: resolved.scopeRoots,
    scopeKey,
    defaultRow: defaultRowFor(provider),
    warnings,
  }
}

function homeDirOf(input) {
  const value = input.homeDir ?? input.homeDirectory
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * Effective host-default paths for a provider. Always returns the visible
 * `<provider>:default` descriptor, even when the registry also has explicit
 * rows; callers supplement rather than replace the registry's synthesis.
 *
 * @param {string} provider
 * @param {{route?:object,config?:object,env?:object,baseEnv?:object,platform?:string,homeDir?:string,overrides?:object,paths?:object}} [options]
 * @returns {object}
 */
export function effectiveDefaultPaths(provider, options = {}) {
  if (!isPlainObject(options)) throw invalid('default path options must be an object')
  return accountPaths({
    provider,
    account: null,
    mode: 'legacy',
    route: options.route,
    config: options.config,
    env: options.env ?? options.baseEnv,
    platform: options.platform,
    homeDir: options.homeDir,
    paths: options.paths,
    overrides: options.overrides,
  })
}

/** Task-facing alias for `effectiveDefaultPaths` (homes/roots are plural). */
export const effectiveDefaultHomes = effectiveDefaultPaths

/**
 * Provider-scoped managed root: `<registry parent>/llm-cli-accounts/<provider>`.
 *
 * @param {string} provider
 * @param {{registryFile?:string,platform?:string}} [options]
 * @returns {string}
 */
export function managedRootFor(provider, options = {}) {
  requireProvider(provider)
  const platform = options.platform ?? process.platform
  const registryFile = options.registryFile ?? defaultAccountRegistryFile()
  const api = pathApiFor(platform)
  if (typeof registryFile !== 'string' || !api.isAbsolute(registryFile)) {
    throw invalid('accounts registry file must be an absolute path')
  }
  return api.join(api.dirname(registryFile), MANAGED_ROOT_NAME, provider)
}

function defaultFs() {
  return {
    existsSync: fsExistsSync,
    mkdirSync: fsMkdirSync,
    chmodSync: fsChmodSync,
    statSync: fsStatSync,
    realpathSync: fsRealpathSync,
  }
}

function fsHooks(value) {
  const base = defaultFs()
  if (!isPlainObject(value)) return base
  return {
    existsSync: typeof value.existsSync === 'function' ? value.existsSync : base.existsSync,
    mkdirSync: typeof value.mkdirSync === 'function' ? value.mkdirSync : base.mkdirSync,
    chmodSync: typeof value.chmodSync === 'function' ? value.chmodSync : base.chmodSync,
    statSync: typeof value.statSync === 'function' ? value.statSync : base.statSync,
    realpathSync: typeof value.realpathSync === 'function' ? value.realpathSync : base.realpathSync,
  }
}

/**
 * Allocate one private managed home.
 *
 * The directory name is a fresh random UUID; a user label, account id or
 * profile never contributes a path segment. Collisions are retried with a new
 * UUID and then fail closed. Creating the directory does not create or modify
 * the registry file and has no credential effect.
 *
 * @param {string} provider
 * @param {{registryFile?:string,randomUUID?:()=>string,platform?:string,fs?:object}} [options]
 * @returns {{provider:string,home:string,root:string,managedRoot:string,registryFile:string,created:boolean,mode:number}}
 */
export function allocateHome(provider, options = {}) {
  requireProvider(provider)
  const platform = options.platform ?? process.platform
  const api = pathApiFor(platform)
  const registryFile = options.registryFile ?? defaultAccountRegistryFile()
  if (typeof registryFile !== 'string' || !api.isAbsolute(registryFile)) {
    throw invalid('accounts registry file must be an absolute path')
  }
  const root = managedRootFor(provider, { registryFile, platform })
  const nextUuid = typeof options.randomUUID === 'function' ? options.randomUUID : cryptoRandomUUID
  const fs = fsHooks(options.fs)

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const uuid = String(nextUuid()).toLowerCase()
    if (!UUID_V4.test(uuid)) throw invalid('managed home name must be a random UUID')
    const home = api.join(root, uuid)
    if (fs.existsSync(home)) continue
    try {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 })
      fs.mkdirSync(home, { mode: 0o700 })
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      throw conflict('could not create a private managed home')
    }
    // Windows ignores POSIX mode bits; asking for 0700 is still correct and
    // clearly non-public on hosts that honour them.
    for (const directory of [root, home]) {
      try {
        fs.chmodSync(directory, 0o700)
      } catch {
        // Best effort only; the mkdir mode above is the portable request.
      }
    }
    return {
      provider,
      home,
      root,
      managedRoot: root,
      registryFile,
      created: true,
      mode: 0o700,
    }
  }
  throw conflict('could not allocate a unique managed home')
}

/**
 * Validate one registry row as a plugin-created managed home.
 *
 * The home must be exactly `<managed-root>/<provider>/<uuid>`, must match the
 * row's provider/binding kind, and must not resolve through a symlink/reparse
 * point to another directory. Ambient and arbitrary custom roots are refused.
 * `delete` is the only extra operation in 0.8.8; WP47 still adds the
 * plugin-created manifest proof before any recursive removal.
 *
 * @param {object} row
 * @param {{operation?:'read'|'write'|'delete',registryFile?:string,managedRoot?:string,platform?:string,fs?:object}} [options]
 * @returns {string} normalized home
 */
export function validateManagedHome(row, options = {}) {
  if (!isPlainObject(row)) throw invalid('managed home row is required')
  const provider = requireProvider(row.provider)
  const operation = options.operation ?? 'read'
  if (!OPERATIONS.includes(operation)) throw invalid('unknown managed home operation')
  const platform = options.platform ?? process.platform
  const api = pathApiFor(platform)
  const binding = row.binding
  if (!isPlainObject(binding)) throw invalid('managed home row has no binding')
  const expectedKind = provider === 'codex' ? 'codexHome' : provider === 'grok' ? 'grokHome' : undefined
  if (!expectedKind || binding.kind !== expectedKind) {
    throw invalid('managed home binding does not match provider')
  }
  const home = normalizePath(
    provider === 'codex' ? binding.codexHome : binding.grokHome,
    { platform, field: 'managed home' },
  )
  const root = options.managedRoot !== undefined
    ? normalizePath(options.managedRoot, { platform, field: 'managed root' })
    : managedRootFor(provider, { registryFile: options.registryFile, platform })
  const providerRoot = normalizePath(root, { platform, field: 'managed root' })
  const parent = api.dirname(home)
  if (!samePath(parent, providerRoot, platform)) {
    throw invalid('managed home is outside its provider root')
  }
  const name = basename(home)
  if (!UUID_V4.test(name.toLowerCase())) throw invalid('managed home name is not a random UUID')

  const fs = fsHooks(options.fs)
  if (fs.existsSync(home)) {
    const stat = fs.statSync(home, { throwIfNoEntry: false })
    if (!stat || (typeof stat.isDirectory === 'function' && !stat.isDirectory())) {
      throw invalid('managed home is not a directory')
    }
    const realHome = fs.realpathSync(home)
    const realRoot = fs.existsSync(providerRoot) ? fs.realpathSync(providerRoot) : providerRoot
    if (
      !isWithin(realHome, realRoot, platform) ||
      !samePath(api.dirname(realHome), realRoot, platform)
    ) {
      throw conflict('managed home resolves outside its provider root')
    }
  }
  return home
}
