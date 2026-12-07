/**
 * Shared account contract: typedefs, provider capability table, error
 * taxonomy and timeout constants.
 *
 * Accounts are non-secret locators (a home directory, a credential id, a
 * priority entry). Secrets stay in each CLI's own credential store. Everything
 * in this module is plain data and frozen so a consumer cannot mutate the
 * capability table at runtime.
 */

/** Registry schema version written to disk. */
export const REGISTRY_VERSION = 1

/** Arithmetic guard per provider; OMP can have many provider x credential rows. */
export const MAX_ACCOUNTS_PER_PROVIDER = 64

/** Display labels are user text, never a secret, and bounded. */
export const MAX_LABEL_LENGTH = 200

/** Stable account ids are `<provider>:<slug>`. */
export const MAX_ID_LENGTH = 200

/** Every binding variant the registry can persist. */
export const BINDING_KINDS = Object.freeze([
  'default',
  'grokHome',
  'codexHome',
  'ompCredential',
  'opencodeCredential',
  'hermesCredential',
])

/** How a CLI records the credential behind a row. */
export const AUTH_TYPES = Object.freeze(['oauth', 'api_key', 'env', 'unknown'])

/** Where a registry row came from. */
export const SOURCES = Object.freeze(['manual', 'discovered', 'imported'])

/** What "Use" means for a provider. */
export const ACTIVE_SCOPES = Object.freeze([
  'spawn',
  'profile-global',
  'session-sticky',
  'pool-next-up',
  'none',
])

/** The physical kind of locator a row carries. */
export const BINDING_SCOPES = Object.freeze(['home', 'credential', 'none'])

/** Row status reported by an adapter. */
export const ACCOUNT_STATUS = Object.freeze([
  'signed-in',
  'limited',
  'signed-out',
  'expired',
  'api-key',
  'unreadable',
  'policy-blocked',
  'unknown',
])

/** Closed envelope status for one provider list/status result. */
export const PROVIDER_STATUS = Object.freeze(['ok', 'empty', 'error'])

/** Mutating actions a public account row may expose. */
export const ACCOUNT_ACTIONS = Object.freeze([
  'add',
  'use',
  'remove',
  'reAuth',
  'deleteData',
  'rename',
])

/** How an adapter can add an account. */
export const ADD_KINDS = Object.freeze(['device', 'oauth', 'key', 'pty', 'cli'])

/** How an adapter can change the active account. */
export const USE_KINDS = Object.freeze(['home', 'activate', 'priority', 'profile'])

/**
 * One code per failure class. Keep the message pre-redacted; the code is the
 * only value safe to log or return to a remote reader.
 */
export const ERROR_CODES = Object.freeze({
  OK: 'OK',
  EMPTY: 'EMPTY',
  NOT_SUPPORTED: 'NOT_SUPPORTED',
  CLI_MISSING: 'CLI_MISSING',
  SPAWN_FAILED: 'SPAWN_FAILED',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  PARSE_CHANGED: 'PARSE_CHANGED',
  AUTH_FAILED: 'AUTH_FAILED',
  PARTIAL: 'PARTIAL',
  CONFLICT: 'CONFLICT',
  POLICY_BLOCKED: 'POLICY_BLOCKED',
  INVALID_INPUT: 'INVALID_INPUT',
  REGISTRY_DEGRADED: 'REGISTRY_DEGRADED',
})

/** HTTP mapping used by the future accounts endpoint. */
export const ERROR_HTTP_STATUS = Object.freeze({
  OK: 200,
  EMPTY: 200,
  NOT_SUPPORTED: 200,
  CLI_MISSING: 409,
  SPAWN_FAILED: 502,
  TIMEOUT: 504,
  CANCELLED: 400,
  PARSE_CHANGED: 200,
  AUTH_FAILED: 200,
  PARTIAL: 200,
  CONFLICT: 409,
  POLICY_BLOCKED: 200,
  INVALID_INPUT: 400,
  REGISTRY_DEGRADED: 409,
})

/** Bounded waits, each inherited from an existing CLI convention. */
export const TIMEOUT_MS = Object.freeze({
  list: 30_000,
  status: 30_000,
  mutation: 30_000,
  ompRpc: 60_000,
  ompRemove: 90_000,
  codexQuota: 8_000,
  instructions: 15_000,
  pending: 600_000,
})

export const LIST_TIMEOUT_MS = TIMEOUT_MS.list
export const STATUS_TIMEOUT_MS = TIMEOUT_MS.status
export const MUTATION_TIMEOUT_MS = TIMEOUT_MS.mutation
export const OMP_RPC_TIMEOUT_MS = TIMEOUT_MS.ompRpc
export const OMP_REMOVE_TIMEOUT_MS = TIMEOUT_MS.ompRemove
export const CODEX_QUOTA_TIMEOUT_MS = TIMEOUT_MS.codexQuota
export const INSTRUCTION_TIMEOUT_MS = TIMEOUT_MS.instructions
export const PENDING_TTL_MS = TIMEOUT_MS.pending

/** Recursively freeze a small literal table. */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/**
 * Provider capability table. `binding` is the physical locator kind, `add` and
 * `use` mirror the adapter contract, `activeScope` says what "Active" may mean.
 * The table is descriptive only; adapters still validate their own inputs.
 */
export const PROVIDERS = deepFreeze({
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    binding: 'credential',
    bindingKinds: ['default', 'opencodeCredential'],
    activeScope: 'profile-global',
    capabilities: {
      list: true,
      add: 'oauth',
      use: 'activate',
      remove: true,
      reAuth: true,
      deleteData: false,
      identity: true,
      quota: true,
    },
  },
  grok: {
    id: 'grok',
    label: 'Grok',
    binding: 'home',
    bindingKinds: ['default', 'grokHome'],
    activeScope: 'spawn',
    capabilities: {
      list: true,
      add: 'device',
      use: 'home',
      remove: true,
      reAuth: true,
      deleteData: true,
      identity: true,
      quota: false,
    },
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    binding: 'home',
    bindingKinds: ['default', 'codexHome'],
    activeScope: 'spawn',
    capabilities: {
      list: true,
      add: 'device',
      use: 'home',
      remove: true,
      reAuth: true,
      deleteData: true,
      identity: true,
      quota: true,
    },
  },
  omp: {
    id: 'omp',
    label: 'OMP',
    binding: 'credential',
    bindingKinds: ['default', 'ompCredential'],
    activeScope: 'session-sticky',
    capabilities: {
      list: true,
      add: 'cli',
      use: false,
      remove: true,
      reAuth: true,
      deleteData: false,
      identity: true,
      quota: true,
    },
  },
  hermes: {
    id: 'hermes',
    label: 'Hermes',
    binding: 'credential',
    bindingKinds: ['default', 'hermesCredential'],
    activeScope: 'pool-next-up',
    capabilities: {
      list: true,
      add: 'pty',
      use: 'priority',
      remove: true,
      reAuth: true,
      deleteData: false,
      identity: true,
      quota: true,
    },
  },
})

export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS))

/** True for one of the five provider route ids. */
export function isProviderId(value) {
  return typeof value === 'string' && Object.hasOwn(PROVIDERS, value)
}

/**
 * Typed failure raised by the registry. The message must stay value-free; use
 * `code` for programmatic handling and logging.
 */
export class AccountError extends Error {
  /**
   * @param {string} code one of `ERROR_CODES`
   * @param {string} message pre-redacted, value-free text
   * @param {{cause?: unknown}} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'AccountError'
    this.code = Object.hasOwn(ERROR_CODES, code) ? code : ERROR_CODES.INVALID_INPUT
  }
}

/** Narrowing helper for consumers that catch errors across module boundaries. */
export function isAccountError(error) {
  return error instanceof AccountError
}

/**
 * @typedef {'opencode'|'grok'|'codex'|'omp'|'hermes'} ProviderId
 * @typedef {'default'|'grokHome'|'codexHome'|'ompCredential'|'opencodeCredential'|'hermesCredential'} BindingKind
 * @typedef {'oauth'|'api_key'|'env'|'unknown'} AuthType
 * @typedef {'manual'|'discovered'|'imported'} AccountSource
 * @typedef {'spawn'|'profile-global'|'session-sticky'|'pool-next-up'|'none'} ActiveScope
 */

/**
 * @typedef {Object} DefaultBinding
 * @property {'default'} kind
 * @property {boolean} [apiKey] explicit API-key account marker used by bindingEnv
 */

/**
 * @typedef {Object} GrokHomeBinding
 * @property {'grokHome'} kind
 * @property {string} grokHome absolute, normalized path under the profile root
 * @property {boolean} [apiKey] explicit API-key account marker
 */

/**
 * @typedef {Object} CodexHomeBinding
 * @property {'codexHome'} kind
 * @property {string} codexHome absolute, normalized path under the profile root
 */

/**
 * @typedef {Object} OmpCredentialBinding
 * @property {'ompCredential'} kind
 * @property {string} providerId OMP provider id (for example `openai-codex`)
 * @property {number} credentialId RPC-stable integer id
 * @property {string|null} profile OMP profile, or null for the root profile
 */

/**
 * @typedef {Object} OpencodeCredentialBinding
 * @property {'opencodeCredential'} kind
 * @property {string} integrationId integration id (for example `openai`)
 * @property {string} credentialId stable `cred_...` id
 */

/**
 * @typedef {Object} HermesCredentialBinding
 * @property {'hermesCredential'} kind
 * @property {string} providerId Hermes provider id
 * @property {string} entryId six-hex pool entry id
 * @property {string|null} profile Hermes profile, or null for the root profile
 */

/**
 * @typedef {DefaultBinding|GrokHomeBinding|CodexHomeBinding|OmpCredentialBinding|OpencodeCredentialBinding|HermesCredentialBinding} AccountBinding
 */

/**
 * @typedef {Object} AccountRow
 * @property {string} id stable `<provider>:<slug>` id
 * @property {ProviderId} provider
 * @property {string} label display label, never a secret
 * @property {AccountBinding} binding exactly one non-secret locator variant
 * @property {AuthType} authType
 * @property {number} createdAt epoch milliseconds
 * @property {number} updatedAt epoch milliseconds
 * @property {number|null} lastUsedAt epoch milliseconds or null
 * @property {AccountSource} source
 */

/**
 * @typedef {Object} RegistryDocument
 * @property {1} version
 * @property {AccountRow[]} accounts
 * @property {Partial<Record<ProviderId, string>>} selection
 */

/**
 * The only row shape allowed to cross to the dashboard. It deliberately has no
 * home path, credential id, profile key or raw CLI output.
 *
 * @typedef {Object} AccountView
 * @property {string} id
 * @property {ProviderId} provider
 * @property {string} label
 * @property {AuthType} authType
 * @property {string} status
 * @property {string} [statusDetail]
 * @property {{email?: string, planType?: string, workspaceName?: string, principalType?: string}} [identity]
 * @property {Record<string, unknown>} [quota]
 * @property {BindingKind|'unknown'} bindingKind
 * @property {ActiveScope} activeScope
 * @property {boolean} selected
 * @property {number} inUseBySessions
 * @property {string} [readOnlyReason]
 */

/**
 * @typedef {Object} BindingEnv
 * @property {Record<string, string>} env environment variables to add
 * @property {string[]} clear environment variable names to remove
 * @property {string[]} args explicit argv prefix for profile-scoped bindings
 */

/**
 * @typedef {Object} Definition
 * @property {string} id
 * @property {ProviderId} provider
 * @property {AccountBinding} binding
 * @property {string} label
 * @property {AuthType} [authType]
 * @property {AccountSource} [source]
 */

/**
 * One safe error or warning line. `code` is closed; `message` is already
 * redacted and value-free.
 *
 * @typedef {Object} SafeError
 * @property {string} code
 * @property {string} message
 */

/**
 * One safe provider note (for example an authenticated provider that has no
 * credential rows). Same shape as `SafeError` but carries no failure meaning.
 *
 * @typedef {SafeError} SafeNote
 */

/**
 * Capability flags advertised by an adapter factory. Values are deliberately
 * loose because the runtime table is authoritative and may offer a concrete
 * method id, an add-method array, or a use mode string.
 *
 * @typedef {Object} RuntimeCapabilities
 * @property {boolean} [list]
 * @property {boolean|string|string[]} [add]
 * @property {boolean|string} [use]
 * @property {boolean} [remove]
 * @property {boolean} [reAuth]
 * @property {boolean} [deleteData]
 * @property {boolean} [rename]
 */

/**
 * Concrete provider capabilities after intersecting the factory table with any
 * envelope restriction. Never sourced from the aspirational `PROVIDERS` table.
 *
 * @typedef {Object} ConcreteCapabilities
 * @property {boolean} list
 * @property {false|string[]} add
 * @property {false|'home'|'activate'|'priority'} use
 * @property {boolean} remove
 * @property {boolean} reAuth
 * @property {boolean} deleteData
 */

/**
 * One normalized internal account row. It deliberately has no home path,
 * credential value, profile key or raw CLI output; `binding` is an internal
 * locator validated by the normalizer and never crosses the public projection.
 *
 * @typedef {Object} InternalAccount
 * @property {string} id
 * @property {ProviderId} provider
 * @property {string} label
 * @property {AuthType} authType
 * @property {string} status one of `ACCOUNT_STATUS`
 * @property {string} [statusDetail]
 * @property {BindingKind|'unknown'} bindingKind
 * @property {ActiveScope} activeScope
 * @property {boolean} selected
 * @property {boolean} activeKnown
 * @property {boolean} [active]
 * @property {boolean} [nextUp]
 * @property {number} inUseBySessions
 * @property {number} checkedAt epoch milliseconds
 * @property {string} [readOnlyReason]
 * @property {{email?: string, planType?: string, workspaceName?: string, principalType?: string}} [identity]
 * @property {Record<string, unknown>} [quota]
 * @property {{add:boolean,use:boolean,remove:boolean,reAuth:boolean,deleteData:boolean,rename:boolean}} actions
 * @property {AccountBinding} [binding] internal locator, never public
 * @property {SafeError} [error] row-scoped inherited error
 */

/**
 * Normalized list result. `errors` keeps inherited per-provider/per-row errors
 * separate from non-failure warnings, matching the frozen provider payload.
 *
 * @typedef {Object} ListResult
 * @property {ProviderId} provider
 * @property {'ok'|'empty'|'error'} status
 * @property {InternalAccount[]} accounts
 * @property {SafeNote[]} notes
 * @property {SafeError[]} warnings
 * @property {SafeError[]} errors
 * @property {number} checkedAt epoch milliseconds
 * @property {string} code one of `ERROR_CODES`
 * @property {ConcreteCapabilities} capabilities
 */

/**
 * Normalized single-account status result.
 *
 * @typedef {Object} StatusResult
 * @property {ProviderId} provider
 * @property {'ok'|'empty'|'error'} status
 * @property {InternalAccount|null} account
 * @property {SafeNote[]} notes
 * @property {SafeError[]} warnings
 * @property {number} checkedAt epoch milliseconds
 * @property {string} code one of `ERROR_CODES`
 */

/**
 * Trusted normalization context supplied by the manager. `accounts` and
 * `account` are server registry rows, never an adapter-supplied view or
 * WeakMap; `selection` is the persisted registry selection (or null).
 *
 * @typedef {Object} NormalizeContext
 * @property {object} [route]
 * @property {readonly object[]|object} [accounts]
 * @property {object} [account]
 * @property {string|null} [selection]
 * @property {string} scopeKey
 * @property {RuntimeCapabilities} [capabilities]
 * @property {number} [checkedAt] trusted completion epoch-ms fallback
 */
