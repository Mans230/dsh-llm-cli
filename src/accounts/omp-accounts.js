/**
 * Read-only OMP account adapter.
 *
 * OMP keeps a multi-provider credential store behind a JSON-lines RPC. This
 * adapter reads two safe methods only:
 *
 * - `get_login_providers` for provider display names and the
 *   `authenticated` flag (a provider-level credential **source**, not an account
 *   count);
 * - `get_logout_accounts` for one row per stored credential, grouped by
 *   provider.
 *
 * It never calls `login`/`logout`, never asks for a token, and never reads
 * `agent.db`. The injected `rpc(method, params, options)` is expected to resolve
 * a parsed response frame (`{type:'response', success:true, data}`) or the bare
 * data object. Production can wrap the existing OMP JSON-lines session; tests
 * use a small fake.
 *
 * "Active" is session-relative in OMP. A no-session probe may mark the first
 * OAuth row active before any turn, so this adapter only exposes `active` when
 * the caller says the probe is session-scoped (`session`). Without that option
 * `activeKnown` is false and the row does not claim which account a session
 * used.
 */
import { projectAccountView, redactAccountText } from './adapter.js'
import {
  ACCOUNT_STATUS,
  AccountError,
  ERROR_CODES,
  OMP_RPC_TIMEOUT_MS,
  PROVIDERS,
} from './types.js'

export const OMP_PROVIDER = 'omp'
export const OMP_READ_ONLY_REASON =
  'Read-only: OMP add, use, remove, re-auth, and delete-data are not supported.'
export const OMP_AUTH_ONLY_NOTE =
  'Authenticated by the environment, models.yml, or an auth broker; no stored credential row.'

const PROVIDER = OMP_PROVIDER
const PROVIDER_CATALOG_METHOD = 'get_login_providers'
const PROVIDER_ACCOUNTS_METHOD = 'get_logout_accounts'
const DEFAULT_TIMEOUT_MS = OMP_RPC_TIMEOUT_MS
const MAX_DETAIL_LENGTH = 500
const MAX_CONNECTION_LENGTH = 300
const MAX_LABEL_LENGTH = 200
const MAX_PROFILE_LENGTH = 200
const NEUTRAL_LABEL = 'OMP credential'
const ACTIVE_SCOPE = PROVIDERS.omp.activeScope

const CAPABILITIES = Object.freeze({
  list: true,
  status: true,
  add: false,
  use: false,
  remove: false,
  reAuth: false,
  deleteData: false,
  binding: PROVIDERS.omp.binding,
  activeScope: ACTIVE_SCOPE,
  identity: false,
  quota: false,
  readOnly: true,
  unsupported: Object.freeze({
    add: ERROR_CODES.NOT_SUPPORTED,
    use: ERROR_CODES.NOT_SUPPORTED,
    remove: ERROR_CODES.NOT_SUPPORTED,
    reAuth: ERROR_CODES.NOT_SUPPORTED,
    deleteData: ERROR_CODES.NOT_SUPPORTED,
  }),
})

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(value, key) {
  return isPlainObject(value) && Object.hasOwn(value, key)
}

function cleanText(value, maxLength = 200) {
  if (typeof value !== 'string') return undefined
  const text = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text === '' ? undefined : text.slice(0, maxLength)
}

function cleanSafeText(value, maxLength = 200) {
  const text = cleanText(value, maxLength)
  if (text === undefined) return undefined
  const safe = redactAccountText(text, { maxLength })
  return safe === '' ? undefined : safe
}

/**
 * A primary display label may keep the account email (research §9 wants the
 * email as the UI label), but a credential-shaped label must not cross. Apply
 * every secret-shaped rule and skip only the email rewrite.
 */
function safeDisplayText(value, maxLength = MAX_LABEL_LENGTH) {
  if (typeof value !== 'string') return undefined
  const safe = redactAccountText(value, { maxLength, keepEmails: true })
  return safe === '' ? undefined : safe
}

/**
 * OMP profiles isolate the whole credential store (`--profile`/`OMP_PROFILE`).
 * `null` is the explicit root profile; `undefined` means "not specified", so a
 * route/factory scope can still apply. A flag-shaped, control-character or
 * over-long name is refused so it can never become a host argv flag.
 *
 * @returns {{profile?: string, invalid?: true}}
 */
function normalizeProfile(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'string') return { invalid: true }
  const text = value.trim()
  if (text === '') return {}
  if (text.length > MAX_PROFILE_LENGTH || text.startsWith('-') || /[\u0000-\u001f\u007f]/.test(text)) {
    return { invalid: true }
  }
  return { profile: text }
}

/**
 * Read an OMP credential binding's profile without collapsing an explicit
 * `null` (root) into "not specified". A persisted row records which store it
 * lives in only through its binding.
 *
 * @returns {{specified: boolean, profile?: string|null, invalid?: true}}
 */
function bindingProfileOf(binding) {
  if (!isPlainObject(binding) || !Object.hasOwn(binding, 'profile')) return { specified: false }
  if (binding.profile === null) return { specified: true, profile: null }
  const normalized = normalizeProfile(binding.profile)
  if (normalized.invalid) return { specified: true, invalid: true }
  return { specified: true, profile: normalized.profile ?? null }
}

/** Route profile wins over the factory default; an explicit route `null` is root. */
function profileScopeOf(route, factoryProfile) {
  if (isPlainObject(route) && Object.hasOwn(route, 'profile')) {
    if (route.profile === null) return { specified: true, profile: null }
    const normalized = normalizeProfile(route.profile)
    if (normalized.invalid) return { specified: true, invalid: true }
    if (normalized.profile !== undefined) return { specified: true, profile: normalized.profile }
  }
  return factoryProfile !== undefined
    ? { specified: true, profile: factoryProfile }
    : { specified: false, profile: null }
}

function parseChanged(method) {
  return new AccountError(
    ERROR_CODES.PARSE_CHANGED,
    `${method} response did not match the OMP account contract`,
  )
}

function cancelled(operation) {
  return new AccountError(ERROR_CODES.CANCELLED, `OMP ${operation} was cancelled`)
}

function timedOut(operation) {
  return new AccountError(ERROR_CODES.TIMEOUT, `OMP ${operation} timed out`)
}

function rpcFailed(method) {
  return new AccountError(ERROR_CODES.SPAWN_FAILED, `${method} failed in the OMP RPC session`)
}

function notSupported(operation) {
  return {
    status: 'error',
    ok: false,
    code: ERROR_CODES.NOT_SUPPORTED,
    error: {
      code: ERROR_CODES.NOT_SUPPORTED,
      message: `OMP ${operation} is not supported by the read-only account adapter`,
    },
    warnings: [],
    errors: [{ code: ERROR_CODES.NOT_SUPPORTED }],
  }
}

/**
 * A response frame is accepted only when it is a successful `response` for the
 * requested command. Bare data objects are accepted for small fakes and for a
 * production wrapper that resolves `data` directly.
 *
 * Unknown frames (ready/event/extension UI), a failed frame, or a mismatched
 * command fail closed instead of being guessed at.
 */
function responseData(method, value) {
  if (!isPlainObject(value)) throw parseChanged(method)
  if (value.success === false || (value.error !== undefined && value.success !== true)) {
    throw rpcFailed(method)
  }
  if (value.type !== undefined && value.type !== 'response') throw parseChanged(method)
  if (typeof value.command === 'string' && value.command !== method) throw parseChanged(method)
  if (isPlainObject(value.data)) return value.data
  if (hasOwn(value, 'data')) throw parseChanged(method)
  return value
}

function parseProviders(value) {
  const data = responseData(PROVIDER_CATALOG_METHOD, value)
  if (!Array.isArray(data.providers)) throw parseChanged(PROVIDER_CATALOG_METHOD)
  const providers = []
  const seen = new Set()
  for (const entry of data.providers) {
    if (!isPlainObject(entry)) throw parseChanged(PROVIDER_CATALOG_METHOD)
    const id = cleanText(entry.id, 120)
    if (!id) throw parseChanged(PROVIDER_CATALOG_METHOD)
    if (seen.has(id)) throw parseChanged(PROVIDER_CATALOG_METHOD)
    seen.add(id)
    providers.push({
      id,
      name: safeDisplayText(entry.name, MAX_LABEL_LENGTH) ?? id,
      authenticated: entry.authenticated === true,
      available: entry.available !== false,
    })
  }
  return providers
}

/** Only the three declared connection fields cross; everything else is dropped. */
function projectConnection(value) {
  if (value === undefined) return undefined
  if (!isPlainObject(value)) throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
  const connection = {}
  if (value.disconnectLabel !== undefined) {
    if (typeof value.disconnectLabel !== 'string') throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
    const label = cleanSafeText(value.disconnectLabel, MAX_CONNECTION_LENGTH)
    if (label) connection.disconnectLabel = label
  }
  if (value.manage !== undefined) {
    if (!isPlainObject(value.manage)) throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
    const manage = {}
    if (value.manage.label !== undefined) {
      if (typeof value.manage.label !== 'string') throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
      const label = cleanSafeText(value.manage.label, MAX_CONNECTION_LENGTH)
      if (label) manage.label = label
    }
    if (value.manage.url !== undefined) {
      if (typeof value.manage.url !== 'string') throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
      const url = cleanSafeText(value.manage.url, MAX_CONNECTION_LENGTH)
      if (url) manage.url = url
    }
    if (Object.keys(manage).length > 0) connection.manage = manage
  }
  return Object.keys(connection).length > 0 ? connection : undefined
}

/**
 * Parse the account list for one provider. The RPC contract requires an integer
 * `credentialId`, a matching provider id, a label, and an `oauth`/`api_key`
 * type. A row that does not match is a parse change, not something to drop:
 * silently losing a credential would make the panel lie about the store.
 */
function parseAccounts(providerId, value) {
  const data = responseData(PROVIDER_ACCOUNTS_METHOD, value)
  if (!Array.isArray(data.accounts)) throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
  const accounts = []
  const seen = new Set()
  for (const entry of data.accounts) {
    if (!isPlainObject(entry)) throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
    const credentialId = entry.credentialId
    if (!Number.isSafeInteger(credentialId) || credentialId < 0) {
      throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
    }
    if (seen.has(credentialId)) throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
    seen.add(credentialId)
    if (entry.provider !== providerId) throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
    if (typeof entry.label !== 'string') throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
    if (entry.type !== 'oauth' && entry.type !== 'api_key') {
      throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
    }
    if (entry.detail !== undefined && typeof entry.detail !== 'string') {
      throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
    }
    if (entry.active !== undefined && typeof entry.active !== 'boolean') {
      throw parseChanged(PROVIDER_ACCOUNTS_METHOD)
    }
    accounts.push({
      credentialId,
      provider: providerId,
      label: entry.label,
      detail: entry.detail ?? '',
      type: entry.type,
      active: entry.active === true,
      connection: projectConnection(entry.connection),
    })
  }
  return accounts
}

function isSessionScoped(value) {
  // Only a real session locator may turn on the session-relative active label.
  // A truthy flag, an empty object, an empty string, a number or an array is
  // not a session: a no-session probe must never claim an account.
  if (typeof value === 'string') return value.trim() !== ''
  if (isPlainObject(value)) {
    return [value.id, value.sessionId].some(
      (candidate) => typeof candidate === 'string' && candidate.trim() !== '',
    )
  }
  return false
}

function statusForType(type) {
  if (type === 'api_key') return 'api-key'
  if (type === 'oauth') return 'signed-in'
  return 'unknown'
}

function authTypeFor(type) {
  if (type === 'api_key') return 'api_key'
  if (type === 'oauth') return 'oauth'
  return 'unknown'
}

function accountIdFor(providerId, credentialId) {
  return `${PROVIDER}:${providerId}:${credentialId}`
}

function parseAccountId(id) {
  if (typeof id !== 'string') return undefined
  const match = /^omp:([^:]+):(-?\d+)$/.exec(id)
  if (!match) return undefined
  const credentialId = Number(match[2])
  if (!Number.isSafeInteger(credentialId) || credentialId < 0) return undefined
  return { providerId: match[1], credentialId }
}

/**
 * Rows are built through `projectAccountView`, so the output has no home path,
 * raw RPC frame, profile key, or unknown RPC fields. The few extra fields below
 * (`providerId`, `credentialId`, `activeKnown`) exist so a listed row can be
 * re-probed and so the dashboard can group rows without parsing the id.
 */
function rowFor(providerId, providerName, entry, options = {}) {
  const session = options.session === true
  // A row belongs to the store its query targeted; `null` is the root profile.
  const profile = typeof options.profile === 'string' ? options.profile : null
  const id = accountIdFor(providerId, entry.credentialId)
  const authType = authTypeFor(entry.type)
  const status = statusForType(entry.type)
  const safeDetail = redactAccountText(entry.detail ?? '', { maxLength: MAX_DETAIL_LENGTH })
  const account = {
    id,
    provider: PROVIDER,
    // An empty RPC label must never become an id-derived
    // `omp:<provider>:<credential>` primary label; the stable id stays in `id`
    // and the provider/detail carry the secondary context.
    label: safeDisplayText(entry.label) ?? NEUTRAL_LABEL,
    authType,
    status,
    binding: {
      kind: 'ompCredential',
      providerId,
      credentialId: entry.credentialId,
      profile,
    },
  }
  const view = projectAccountView(account, {
    selected: options.selected === true,
    status,
    statusDetail: safeDetail,
    activeScope: ACTIVE_SCOPE,
    inUseBySessions: 0,
    readOnlyReason: OMP_READ_ONLY_REASON,
  })
  if (!view) return undefined
  const row = {
    ...view,
    providerId,
    providerName,
    profile,
    credentialId: entry.credentialId,
    group: providerName,
    // Raw RPC type plus a display label; `authType` remains the contract value.
    type: entry.type,
    typeLabel: entry.type === 'api_key' ? 'API key' : 'OAuth',
    detail: view.statusDetail ?? '',
    readOnly: true,
    activeKnown: session,
  }
  if (session) {
    row.active = entry.active === true
    // "Active in this session" is a UI hint, never proof of the last request.
    row.activeLabel = row.active ? 'Active in this session' : 'Not active in this session'
  }
  if (entry.connection) row.connection = { ...entry.connection }
  return row
}

function registryRows(accounts) {
  if (Array.isArray(accounts)) return { rows: accounts }
  if (accounts && typeof accounts.list === 'function') {
    try {
      const rows = accounts.list(PROVIDER)
      return Array.isArray(rows) ? { rows } : { rows: [], degraded: true }
    } catch {
      return { rows: [], degraded: true }
    }
  }
  if (isPlainObject(accounts) && Array.isArray(accounts.accounts)) {
    return { rows: accounts.accounts }
  }
  return { rows: [] }
}

function registryRowFor(id, accounts) {
  const target = cleanText(id, 200)
  if (!target) return undefined
  for (const row of registryRows(accounts).rows) {
    if (isPlainObject(row) && row.id === target) return row
  }
  return undefined
}

function registryProviderIds(accounts) {
  const ids = new Set()
  for (const row of registryRows(accounts).rows) {
    if (!isPlainObject(row) || row.provider !== PROVIDER) continue
    const binding = row.binding
    if (binding?.kind === 'ompCredential' && typeof binding.providerId === 'string') {
      const providerId = cleanText(binding.providerId, 120)
      if (providerId) ids.add(providerId)
    } else if (typeof row.providerId === 'string') {
      const providerId = cleanText(row.providerId, 120)
      if (providerId) ids.add(providerId)
    }
  }
  return ids
}

function isCatalogArray(value) {
  return Array.isArray(value) &&
    value.every((entry) => isPlainObject(entry) && typeof entry.id === 'string')
}

function explicitProviderIds(args) {
  const ids = new Set()
  const add = (value) => {
    if (typeof value === 'string') {
      const id = cleanText(value, 120)
      if (id) ids.add(id)
      return
    }
    if (Array.isArray(value)) {
      for (const entry of value) add(entry)
      return
    }
    if (isPlainObject(value)) {
      if (typeof value.id === 'string') add(value.id)
      if (typeof value.providerId === 'string') add(value.providerId)
    }
  }
  add(args.providerIds)
  // A provider catalog is metadata, not an explicit request to query every
  // unauthenticated entry; `providerIds` is the explicit form.
  if (!isCatalogArray(args.providers)) add(args.providers)
  add(args.route?.providerIds)
  if (!isCatalogArray(args.route?.providers)) add(args.route?.providers)
  return ids
}

function explicitCatalog(args) {
  const candidate = args.providers ?? args.route?.providers
  return isCatalogArray(candidate) ? candidate : undefined
}

function providerNames(args) {
  const source = args.providerNames ?? args.route?.providerNames
  const names = new Map()
  if (!isPlainObject(source)) return names
  for (const [id, name] of Object.entries(source)) {
    const providerId = cleanText(id, 120)
    const providerName = safeDisplayText(name, MAX_LABEL_LENGTH)
    if (providerId && providerName) names.set(providerId, providerName)
  }
  return names
}

/**
 * Profile scopes recorded by registry bindings, per OMP provider. Only an
 * explicit binding profile (string or `null` root) is recorded; an invalid or
 * unspecified value contributes nothing.
 *
 * @returns {Map<string, Set<string|null>>}
 */
function registryProfileScopes(accounts) {
  const scopes = new Map()
  for (const row of registryRows(accounts).rows) {
    if (!isPlainObject(row) || row.provider !== PROVIDER) continue
    const binding = row.binding
    if (binding?.kind !== 'ompCredential') continue
    const providerId = cleanText(binding.providerId, 120)
    if (!providerId) continue
    const scope = bindingProfileOf(binding)
    if (!scope.specified || scope.invalid) continue
    if (!scopes.has(providerId)) scopes.set(providerId, new Set())
    scopes.get(providerId).add(scope.profile)
  }
  return scopes
}

/**
 * A registry selection usually names a persisted row (`omp:work`), while this
 * adapter's rows use the RPC credential id (`omp:<provider>:<credential>`).
 * Resolve the former through its `ompCredential` binding so selection still
 * marks the right row, carrying the binding profile so a same-id credential in
 * another profile is not marked by mistake. An already-stable id passes
 * through unchanged with an unspecified profile.
 *
 * @returns {{id: string, profile?: string|null}|undefined}
 */
function resolveSelection(raw, accounts) {
  const id = cleanText(raw, 200)
  if (!id) return undefined
  for (const row of registryRows(accounts).rows) {
    if (!isPlainObject(row) || row.id !== id) continue
    const binding = row.binding
    if (binding?.kind !== 'ompCredential') break
    const providerId = cleanText(binding.providerId, 120)
    if (providerId && Number.isSafeInteger(binding.credentialId) && binding.credentialId >= 0) {
      const scope = bindingProfileOf(binding)
      return {
        id: accountIdFor(providerId, binding.credentialId),
        profile: scope.specified && !scope.invalid ? scope.profile : undefined,
      }
    }
    break
  }
  return { id }
}

function selectionFrom(args, accounts) {
  const value = args.selection ?? args.selectedId
  if (typeof value === 'string') return resolveSelection(value, accounts)
  if (isPlainObject(value)) {
    const candidate = value[PROVIDER] ?? value.selectedAccountId
    if (typeof candidate === 'string') return resolveSelection(candidate, accounts)
  }
  if (accounts && typeof accounts.selection === 'function') {
    try {
      const selected = accounts.selection(PROVIDER)
      if (typeof selected === 'string') return resolveSelection(selected, accounts)
    } catch {
      // A registry read failure is reported by `registryRows`; selection is
      // allowed to fall back to the default row.
    }
  }
  if (isPlainObject(accounts) && isPlainObject(accounts.selection)) {
    const selected = accounts.selection[PROVIDER]
    if (typeof selected === 'string') return resolveSelection(selected, accounts)
  }
  if (typeof args.route?.selectedAccountId === 'string') {
    return resolveSelection(args.route.selectedAccountId, accounts)
  }
  if (typeof args.route?.accountId === 'string') {
    return resolveSelection(args.route.accountId, accounts)
  }
  return undefined
}

function listArgs(input, extra) {
  if (isPlainObject(input) && (
    hasOwn(input, 'route') ||
    hasOwn(input, 'accounts') ||
    hasOwn(input, 'signal') ||
    hasOwn(input, 'selection') ||
    hasOwn(input, 'providers') ||
    hasOwn(input, 'providerIds') ||
    hasOwn(input, 'session')
  )) {
    return { ...(isPlainObject(extra) ? extra : {}), ...input }
  }
  return { ...(isPlainObject(extra) ? extra : {}), ...(isPlainObject(input) ? input : {}) }
}

function statusArgs(input, extra) {
  const options = isPlainObject(extra) ? extra : {}
  if (typeof input === 'string') return { ...options, accountId: input }
  if (!isPlainObject(input)) return { ...options }
  if (hasOwn(input, 'route') || hasOwn(input, 'account') || hasOwn(input, 'accountId')) {
    return { ...options, ...input }
  }
  if (hasOwn(input, 'id') || hasOwn(input, 'provider') || hasOwn(input, 'binding')) {
    return { ...options, account: input }
  }
  return { ...options, ...input }
}

function descriptorFrom(args) {
  const supplied = args.account
  let account = supplied
  if (typeof account === 'string') account = { id: account }
  if (!isPlainObject(account) && typeof args.accountId === 'string') account = { id: args.accountId }
  if (!isPlainObject(account)) return undefined

  const binding = isPlainObject(account.binding) && account.binding.kind === 'ompCredential'
    ? account.binding
    : undefined
  let providerId = cleanText(account.providerId, 120) ?? cleanText(binding?.providerId, 120)
  let credentialId = account.credentialId ?? binding?.credentialId
  const id = cleanText(account.id, 200)
  const parsed = parseAccountId(id)
  if (parsed) {
    providerId = providerId ?? parsed.providerId
    if (credentialId === undefined) credentialId = parsed.credentialId
  }
  if (typeof credentialId === 'string' && /^\d+$/.test(credentialId)) {
    credentialId = Number(credentialId)
  }
  if (!Number.isSafeInteger(credentialId) || credentialId < 0) credentialId = undefined
  if (!providerId || credentialId === undefined) {
    if (id && ACCOUNT_STATUS.includes(account.status)) {
      // A static row can still be projected, but it cannot be re-probed without
      // a provider + credential locator.
      return { id, supplied: account, staticOnly: true }
    }
    return undefined
  }
  // A listed row carries its store scope in adapter metadata; a registry row
  // carries it in the credential binding. An explicit `null` is the root store.
  const profileScope = binding
    ? bindingProfileOf(binding)
    : (Object.hasOwn(account, 'profile') && account.profile !== undefined
      ? bindingProfileOf({ profile: account.profile })
      : { specified: false })
  return {
    // Always address the measured RPC credential rather than a registry alias:
    // one row has one canonical id in both the list and the status envelope.
    id: accountIdFor(providerId, credentialId),
    providerId,
    credentialId,
    profileSpecified: profileScope.specified,
    profile: profileScope.profile,
    profileInvalid: profileScope.invalid === true,
    supplied: account,
    staticOnly: false,
  }
}

function selectedForList(selection, row) {
  if (!selection) return false
  if (row.id !== selection.id) return false
  if (selection.profile !== undefined && row.profile !== selection.profile) return false
  return true
}

function errorResult(code, message, checkedAt) {
  const safeMessage = redactAccountText(message)
  return {
    provider: PROVIDER,
    status: 'error',
    accounts: [],
    groups: [],
    notes: [],
    warnings: safeMessage === '' ? [] : [safeMessage],
    errors: [{ code }],
    checkedAt,
    code,
    error: { code, message: safeMessage },
  }
}

/** Fixed, non-secret status failure used before any RPC is opened. */
function statusFailure(code, message, checkedAt, accountId) {
  const detail = redactAccountText(message)
  return {
    provider: PROVIDER,
    status: 'unknown',
    statusDetail: detail,
    detail,
    ...(accountId ? { accountId } : {}),
    checkedAt,
    code,
    error: { code, message: detail },
  }
}

function codeForError(error, operation) {
  if (error instanceof AccountError) {
    if (error.code === ERROR_CODES.CANCELLED) return ERROR_CODES.CANCELLED
    if (error.code === ERROR_CODES.TIMEOUT) return ERROR_CODES.TIMEOUT
    if (error.code === ERROR_CODES.PARSE_CHANGED) return ERROR_CODES.PARSE_CHANGED
    return error.code
  }
  if (error?.name === 'AbortError' || error?.code === ERROR_CODES.CANCELLED) {
    return ERROR_CODES.CANCELLED
  }
  if (error?.code === ERROR_CODES.TIMEOUT) return ERROR_CODES.TIMEOUT
  return ERROR_CODES.SPAWN_FAILED
}

function messageForCode(code, operation) {
  if (code === ERROR_CODES.CANCELLED) return `OMP ${operation} was cancelled`
  if (code === ERROR_CODES.TIMEOUT) return `OMP ${operation} timed out`
  if (code === ERROR_CODES.PARSE_CHANGED) return `OMP ${operation} output changed`
  if (code === ERROR_CODES.AUTH_FAILED) return 'OMP authentication probe failed'
  if (code === ERROR_CODES.REGISTRY_DEGRADED) return 'OMP account rows could not be read'
  return operation === 'status'
    ? 'OMP credential status is unknown'
    : 'OMP account listing failed'
}

/**
 * Create a read-only OMP adapter on the S0 account contract.
 *
 * A factory `profile` scopes every probe to one OMP store (`--profile`); a
 * route `profile` overrides it, and a registry row's `binding.profile` is used
 * when neither is set. `profile: null` means the explicit root store. The
 * resolved profile travels in the injected RPC options (`options.profile`) so
 * the caller can open the matching OMP session; a row queried that way records
 * the same profile in its binding instead of falsely claiming root.
 *
 * @param {{
 *   rpc: (method: string, params: object, options: {signal: AbortSignal, timeoutMs: number, profile?: string}) => Promise<unknown>,
 *   now?: () => number,
 *   timeoutMs?: number,
 *   session?: unknown,
 *   profile?: string,
 * }} options
 */
export function createOmpAccounts({
  rpc,
  now = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  session: factorySession,
  profile: factoryProfileValue,
} = {}) {
  if (typeof rpc !== 'function') throw new TypeError('createOmpAccounts requires rpc')
  const clock = typeof now === 'function' ? now : Date.now
  const limit = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS
  const factoryProfile = normalizeProfile(factoryProfileValue)
  if (factoryProfile.invalid) throw new TypeError('OMP profile must be a non-empty, non-flag string')

  /** Run one RPC call with a child signal plus a hard wall clock. */
  async function withDeadline(operation, start, callerSignal) {
    if (callerSignal?.aborted) throw cancelled(operation)
    const controller = new AbortController()
    let didTimeOut = false
    let callerAborted = false
    let interruptReject
    const interrupt = new Promise((_, reject) => {
      interruptReject = reject
    })
    const onAbort = () => {
      callerAborted = true
      controller.abort()
      // An RPC session that ignores its signal must not keep the call pending
      // until the deadline: cancellation rejects immediately.
      interruptReject(cancelled(operation))
    }
    callerSignal?.addEventListener('abort', onAbort, { once: true })

    let timer
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        didTimeOut = true
        controller.abort()
        reject(timedOut(operation))
      }, limit)
    })

    const work = Promise.resolve().then(() => start(controller.signal))
    try {
      return await Promise.race([work, deadline, interrupt])
    } catch (error) {
      if (callerAborted || callerSignal?.aborted) throw cancelled(operation)
      if (error instanceof AccountError) throw error
      if (didTimeOut) throw timedOut(operation)
      if (error?.name === 'AbortError') throw cancelled(operation)
      if (error?.code === ERROR_CODES.CANCELLED) throw cancelled(operation)
      if (error?.code === ERROR_CODES.TIMEOUT) throw timedOut(operation)
      throw error
    } finally {
      clearTimeout(timer)
      callerSignal?.removeEventListener('abort', onAbort)
    }
  }

  async function callRpc(method, params, signal, profile) {
    const operation = method === PROVIDER_ACCOUNTS_METHOD ? 'account status' : 'account listing'
    return await withDeadline(
      operation,
      (childSignal) => {
        const options = { signal: childSignal, timeoutMs: limit }
        // Root/unspecified probes add no profile key; a named profile tells the
        // injected RPC which OMP store to open.
        if (typeof profile === 'string') options.profile = profile
        return rpc(method, params ?? {}, options)
      },
      signal,
    )
  }

  async function fetchCatalog(signal, profile) {
    return parseProviders(await callRpc(PROVIDER_CATALOG_METHOD, {}, signal, profile))
  }

  async function fetchAccounts(providerId, profile, signal) {
    return parseAccounts(
      providerId,
      await callRpc(PROVIDER_ACCOUNTS_METHOD, { providerId }, signal, profile),
    )
  }

  function groupFor(providerId, meta, rows) {
    const providerName = meta?.name ?? providerId
    const authenticated = meta?.authenticated === true
    const group = {
      id: providerId,
      provider: PROVIDER,
      providerId,
      providerName,
      name: providerName,
      authenticated,
      available: meta?.available !== false,
      accounts: rows,
    }
    if (authenticated && rows.length === 0) {
      group.readOnly = true
      group.readOnlyReason = OMP_AUTH_ONLY_NOTE
      group.credentialSource = 'provider'
    }
    return group
  }

  function noteFor(group) {
    if (!group.readOnly) return undefined
    return {
      provider: PROVIDER,
      providerId: group.providerId,
      providerName: group.providerName,
      authenticated: true,
      readOnly: true,
      readOnlyReason: group.readOnlyReason,
      detail: group.readOnlyReason,
    }
  }

  /**
   * List one row per stored OMP credential, grouped by provider. The catalog is
   * read for names and provider-level auth-only notes; account rows always come
   * from `get_logout_accounts`. No row is synthesized for a provider that only
   * reports `authenticated: true`.
   *
   * @param {{route?: object, accounts?: object|object[], selection?: string|object, providers?: object[], providerIds?: string[], providerNames?: object, signal?: AbortSignal, session?: unknown}} [input]
   */
  async function listAccounts(input = {}, extra = {}) {
    const args = listArgs(input, extra)
    const checkedAt = clock()
    if (args.signal?.aborted) {
      return errorResult(
        ERROR_CODES.CANCELLED,
        messageForCode(ERROR_CODES.CANCELLED, 'listing'),
        checkedAt,
      )
    }

    const warnings = []
    const errors = []
    const registry = registryRows(args.accounts)
    if (registry.degraded) {
      errors.push({ code: ERROR_CODES.REGISTRY_DEGRADED })
      warnings.push(
        redactAccountText(`${ERROR_CODES.REGISTRY_DEGRADED}: registry account rows could not be read`),
      )
    }

    const explicitIds = explicitProviderIds(args)
    const registryIds = registryProviderIds(args.accounts)
    const suppliedCatalog = explicitCatalog(args)
    const names = providerNames(args)

    // Profile scope: an explicit route/factory profile owns every query.
    // Otherwise a registry binding's profile scopes that provider. Conflicting
    // binding profiles for one provider are ambiguous and fail closed rather
    // than silently reading a different store.
    const scope = profileScopeOf(args.route, factoryProfile.profile)
    if (scope.invalid) {
      return errorResult(ERROR_CODES.INVALID_INPUT, 'OMP profile is invalid', checkedAt)
    }
    const registryScopes = registryProfileScopes(args.accounts)
    if (!scope.specified) {
      const ambiguous = [...registryScopes.values()].some((profiles) => profiles.size > 1)
      if (ambiguous) {
        return errorResult(
          ERROR_CODES.INVALID_INPUT,
          'OMP profile scope is ambiguous for a provider',
          checkedAt,
        )
      }
    }
    const providerProfile = (providerId) => {
      if (scope.specified) return scope.profile
      const profiles = registryScopes.get(providerId)
      return profiles && profiles.size === 1 ? [...profiles][0] : null
    }

    let catalog
    try {
      if (suppliedCatalog) {
        catalog = parseProviders({ providers: suppliedCatalog })
      } else if (explicitIds.size > 0) {
        // An explicit provider scope does not need the catalog: the group label
        // falls back to the raw provider id when no name was supplied. This is
        // the "read the catalog only when its names are needed" path.
        catalog = [...explicitIds].map((id) => ({
          id,
          name: names.get(id) ?? id,
          authenticated: false,
          available: true,
        }))
      } else {
        catalog = await fetchCatalog(args.signal, scope.specified ? scope.profile : undefined)
      }
    } catch (error) {
      const code = codeForError(error, 'listing')
      return errorResult(code, messageForCode(code, 'listing'), checkedAt)
    }

    const byId = new Map(catalog.map((provider) => [provider.id, provider]))
    for (const id of [...explicitIds, ...registryIds]) {
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name: names.get(id) ?? id,
          authenticated: false,
          available: true,
        })
      }
    }

    // Query providers that can actually hold rows: catalog-authenticated
    // providers, registry bindings, and explicit caller requests. The 102-entry
    // catalog is not fanned out into 102 empty calls.
    const targets = []
    const targetSeen = new Set()
    const addTarget = (id) => {
      if (targetSeen.has(id)) return
      targetSeen.add(id)
      targets.push(id)
    }
    for (const provider of catalog) {
      if (provider.authenticated) addTarget(provider.id)
    }
    for (const id of explicitIds) addTarget(id)
    for (const id of registryIds) addTarget(id)
    for (const id of targetSeen) {
      if (!byId.has(id)) {
        byId.set(id, { id, name: names.get(id) ?? id, authenticated: false, available: true })
      }
    }

    const includeSession = isSessionScoped(args.session ?? args.sessionId ?? args.route?.session ?? args.route?.sessionId ?? factorySession)
    const listController = new AbortController()
    const onAbort = () => listController.abort()
    args.signal?.addEventListener('abort', onAbort, { once: true })

    let accountsByProvider
    try {
      const fetched = await Promise.all(
        targets.map(async (providerId) => ({
          providerId,
          accounts: await fetchAccounts(providerId, providerProfile(providerId), listController.signal),
        })),
      )
      accountsByProvider = new Map(fetched.map((entry) => [entry.providerId, entry.accounts]))
    } catch (error) {
      listController.abort()
      const code = codeForError(error, 'listing')
      return errorResult(code, messageForCode(code, 'listing'), checkedAt)
    } finally {
      args.signal?.removeEventListener('abort', onAbort)
    }

    if (args.signal?.aborted) {
      return errorResult(
        ERROR_CODES.CANCELLED,
        messageForCode(ERROR_CODES.CANCELLED, 'listing'),
        checkedAt,
      )
    }

    const explicitSelected = selectionFrom(args, args.accounts)
    // Build groups first, then sort rows and choose a default row globally: no
    // selection means the first session-active row, otherwise the first row.
    const groups = []
    const notes = []
    for (const providerId of targets) {
      const meta = byId.get(providerId)
      const entries = accountsByProvider.get(providerId) ?? []
      const profile = providerProfile(providerId)
      const rows = []
      for (const entry of entries) {
        const row = rowFor(providerId, meta?.name ?? providerId, entry, {
          session: includeSession,
          profile,
          selected: false,
        })
        if (!row) {
          errors.push({ id: accountIdFor(providerId, entry.credentialId), code: ERROR_CODES.INVALID_INPUT })
          warnings.push(
            redactAccountText(`${ERROR_CODES.INVALID_INPUT}: an OMP account row could not be projected`),
          )
          continue
        }
        rows.push(row)
      }
      // Research §4: active first (only when the probe is session-scoped), then
      // label, then credential id. Duplicate labels therefore stay stable.
      rows.sort((left, right) => {
        if (includeSession && left.active !== right.active) return left.active ? -1 : 1
        const byLabel = left.label.localeCompare(right.label)
        return byLabel !== 0 ? byLabel : left.credentialId - right.credentialId
      })
      const group = groupFor(providerId, meta, rows)
      if (group.readOnly || rows.length > 0) {
        groups.push(group)
        const note = noteFor(group)
        if (note) notes.push(note)
      }
    }

    groups.sort((left, right) => {
      const byName = left.providerName.localeCompare(right.providerName)
      return byName !== 0 ? byName : left.providerId.localeCompare(right.providerId)
    })

    const rows = groups.flatMap((group) => group.accounts)
    const defaultRow = includeSession
      ? rows.find((row) => row.active === true) ?? rows[0]
      : rows[0]
    for (const row of rows) {
      row.selected = selectedForList(explicitSelected, row)
      if (explicitSelected === undefined && defaultRow && row === defaultRow) row.selected = true
    }

    return {
      provider: PROVIDER,
      status: rows.length > 0 ? 'ok' : 'empty',
      accounts: rows,
      groups,
      notes,
      authenticatedProviders: groups.filter((group) => group.authenticated).map((group) => group.providerId),
      warnings,
      errors,
      ...(registry.degraded ? { degraded: true } : {}),
      checkedAt,
      code: rows.length > 0 ? ERROR_CODES.OK : ERROR_CODES.EMPTY,
    }
  }

  /**
   * Probe one row and return its S0 status projection. A row from
   * `listAccounts` (which has no binding) is resolved through its stable id; a
   * registry row can carry an `ompCredential` binding. Re-probing intentionally
   * asks only for that provider's safe account list.
   *
   * @param {{route?: object, account?: object|string, accountId?: string, accounts?: object|object[], selection?: string|object, signal?: AbortSignal, session?: unknown, selected?: boolean}} [input]
   */
  async function statusAccount(input = {}, extra = {}) {
    const args = statusArgs(input, extra)
    // A registry alias (`omp:work`) may also be passed as the address itself;
    // substituting its row keeps the canonical id and the binding profile.
    const address = typeof args.account === 'string'
      ? args.account
      : args.account === undefined
        ? args.accountId
        : undefined
    if (typeof address === 'string') {
      const alias = registryRowFor(address, args.accounts)
      if (alias) args.account = alias
    }
    const checkedAt = clock()
    const descriptor = descriptorFrom(args)
    if (!descriptor) {
      return {
        provider: PROVIDER,
        status: 'unknown',
        statusDetail: 'No usable OMP account row was provided',
        detail: 'No usable OMP account row was provided',
        checkedAt,
        code: ERROR_CODES.INVALID_INPUT,
        error: {
          code: ERROR_CODES.INVALID_INPUT,
          message: 'No usable OMP account row was provided',
        },
      }
    }

    const supplied = descriptor.supplied
    // Profile scope: route > factory > the row's binding. A row that records
    // an explicit profile (including `null` root) may only be probed against
    // the same store; probing it against another profile is refused before any
    // RPC so another credential's status can never be reported.
    const scope = profileScopeOf(args.route, factoryProfile.profile)
    if (scope.invalid || descriptor.profileInvalid) {
      return statusFailure(ERROR_CODES.INVALID_INPUT, 'OMP profile is invalid', checkedAt, descriptor.id)
    }
    let effectiveProfile = scope.specified ? scope.profile : null
    if (!descriptor.staticOnly && descriptor.profileSpecified) {
      if (scope.specified && scope.profile !== descriptor.profile) {
        return statusFailure(
          ERROR_CODES.INVALID_INPUT,
          'OMP account belongs to a different profile',
          checkedAt,
          descriptor.id,
        )
      }
      if (!scope.specified) effectiveProfile = descriptor.profile
    }

    const explicitSelected = selectionFrom(args, args.accounts)
    const suppliedSelection = typeof supplied.selected === 'boolean' ? supplied.selected : undefined
    let selectionMatches = explicitSelected !== undefined && explicitSelected.id === descriptor.id
    if (selectionMatches && !descriptor.staticOnly && explicitSelected.profile !== undefined) {
      selectionMatches = explicitSelected.profile === effectiveProfile
    }
    const selected = Object.hasOwn(args, 'selected')
      ? args.selected === true
      : suppliedSelection ?? (explicitSelected === undefined ? true : selectionMatches)

    if (descriptor.staticOnly) {
      const status = ACCOUNT_STATUS.includes(supplied.status) ? supplied.status : 'unknown'
      const detail = redactAccountText(supplied.statusDetail ?? supplied.detail ?? '', {
        maxLength: MAX_DETAIL_LENGTH,
      })
      const account = projectAccountView(supplied, {
        selected,
        status,
        statusDetail: detail,
        activeScope: ACTIVE_SCOPE,
        inUseBySessions: 0,
        readOnlyReason: OMP_READ_ONLY_REASON,
      })
      return {
        provider: PROVIDER,
        status,
        ...(detail !== '' ? { statusDetail: detail } : {}),
        detail,
        accountId: descriptor.id,
        activeKnown: false,
        checkedAt,
        ...(account ? { account } : {}),
      }
    }

    const includeSession = isSessionScoped(args.session ?? args.sessionId ?? args.route?.session ?? args.route?.sessionId ?? factorySession)
    let entries
    try {
      entries = await fetchAccounts(descriptor.providerId, effectiveProfile, args.signal)
    } catch (error) {
      if (args.signal?.aborted) {
        const code = ERROR_CODES.CANCELLED
        return {
          provider: PROVIDER,
          status: 'unknown',
          statusDetail: messageForCode(code, 'status'),
          detail: messageForCode(code, 'status'),
          accountId: descriptor.id,
          checkedAt,
          code,
          error: { code, message: messageForCode(code, 'status') },
        }
      }
      const code = codeForError(error, 'status')
      const message = messageForCode(code, 'status')
      return {
        provider: PROVIDER,
        status: 'unknown',
        statusDetail: message,
        detail: message,
        accountId: descriptor.id,
        checkedAt,
        code,
        error: { code, message },
      }
    }

    const entry = entries.find((candidate) => candidate.credentialId === descriptor.credentialId)
    if (!entry) {
      const detail = 'The OMP credential is no longer stored for this provider'
      const account = rowFor(
        descriptor.providerId,
        safeDisplayText(supplied.providerName) ?? descriptor.providerId,
        {
          credentialId: descriptor.credentialId,
          provider: descriptor.providerId,
          label: cleanText(supplied.label, MAX_LABEL_LENGTH) ?? NEUTRAL_LABEL,
          detail,
          type: supplied.authType === 'api_key' ? 'api_key' : 'oauth',
          active: false,
        },
        { session: includeSession, profile: effectiveProfile, selected },
      )
      return {
        provider: PROVIDER,
        status: 'signed-out',
        statusDetail: detail,
        detail,
        accountId: descriptor.id,
        profile: effectiveProfile ?? null,
        checkedAt,
        ...(account
          ? { account: { ...account, status: 'signed-out', statusDetail: detail, detail } }
          : {}),
      }
    }

    const account = rowFor(
      descriptor.providerId,
      safeDisplayText(supplied.providerName) ?? descriptor.providerId,
      entry,
      { session: includeSession, profile: effectiveProfile, selected },
    )
    const status = statusForType(entry.type)
    const detail = account?.detail ?? redactAccountText(entry.detail, { maxLength: MAX_DETAIL_LENGTH })
    return {
      provider: PROVIDER,
      status,
      ...(detail !== '' ? { statusDetail: detail } : {}),
      detail,
      accountId: descriptor.id,
      profile: effectiveProfile ?? null,
      credentialId: descriptor.credentialId,
      activeKnown: includeSession,
      ...(includeSession ? { active: entry.active === true } : {}),
      checkedAt,
      ...(account ? { account } : {}),
    }
  }

  return Object.freeze({
    id: PROVIDER,
    provider: PROVIDER,
    label: PROVIDERS.omp.label,
    readOnly: true,
    readOnlyReason: OMP_READ_ONLY_REASON,
    capabilities: CAPABILITIES,
    listAccounts,
    statusAccount,
    addAccount: async () => notSupported('add'),
    useAccount: async () => notSupported('use'),
    removeAccount: async () => notSupported('remove'),
    reAuthAccount: async () => notSupported('re-auth'),
    deleteAccountData: async () => notSupported('deleteData'),
    deleteDataAccount: async () => notSupported('deleteData'),
    deleteData: async () => notSupported('deleteData'),
    // The contract also names the short forms.
    list: listAccounts,
    status: statusAccount,
    add: async () => notSupported('add'),
    use: async () => notSupported('use'),
    remove: async () => notSupported('remove'),
    reAuth: async () => notSupported('re-auth'),
  })
}
