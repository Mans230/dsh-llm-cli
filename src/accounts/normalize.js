/**
 * Normalize the five adapter result envelopes into one internal list/status
 * contract.
 *
 * Adapters intentionally keep their provider-specific shapes: some return
 * projected views, one spreads a raw row at the top level, some report strings
 * as warnings and `{id, code}` entries as errors. This module is the single
 * boundary that:
 *
 * - accepts every current shape, including a thrown `AccountError`, a fatal
 *   `{status:'error'}` envelope, a per-row error, `EMPTY`, and `CANCELLED`;
 * - merges trusted registry alias/selection/binding context from the manager
 *   (adapter views and WeakMaps are never trusted as mutation locators);
 * - preserves the closed status enum, including `limited`, and validates an
 *   unknown status down to `unknown` + `PARSE_CHANGED`;
 * - produces safe, redacted errors/warnings/notes;
 * - resolves a finite epoch-ms `checkedAt` from the adapter completion time or
 *   the trusted context fallback;
 * - narrows the runtime capability table with envelope and row restrictions.
 *   The aspirational `PROVIDERS` table is never consulted for capabilities.
 *
 * The module is synchronous and side-effect free. Callers await the adapter,
 * catch a throw if needed, and pass the value/error here.
 */
import { posix, win32 } from 'node:path'
import { projectAccountView, redactAccountText } from './adapter.js'
import {
  ACCOUNT_ACTIONS,
  ACCOUNT_STATUS,
  BINDING_KINDS,
  ERROR_CODES,
  PROVIDER_STATUS,
  PROVIDERS,
  isAccountError,
  isProviderId,
} from './types.js'

const VALID_CODES = new Set(Object.values(ERROR_CODES))
const STATUS_VALUES = new Set(ACCOUNT_STATUS)
const ENVELOPE_VALUES = new Set(PROVIDER_STATUS)
const USE_MODES = new Set(['home', 'activate', 'priority'])
const PROVIDER_CAPABILITY_KEYS = Object.freeze([
  'list',
  'add',
  'use',
  'remove',
  'reAuth',
  'deleteData',
])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isSpecificCode(value) {
  return (
    typeof value === 'string'
    && VALID_CODES.has(value)
    && value !== ERROR_CODES.OK
    && value !== ERROR_CODES.EMPTY
  )
}

function safeText(value, fallback = '') {
  if (typeof value !== 'string' || value.trim() === '') return fallback
  return redactAccountText(value, { maxLength: 300 })
}

/** One safe error/warning line from a string or an adapter-shaped object. */
function safeEntry(value, fallbackCode = ERROR_CODES.PARTIAL) {
  if (typeof value === 'string') {
    const match = /^([A-Z][A-Z0-9_]*):\s*(.*)$/.exec(value)
    if (match && VALID_CODES.has(match[1])) {
      return {
        code: match[1],
        message: safeText(match[2], match[1]),
      }
    }
    return {
      code: fallbackCode,
      message: safeText(value, fallbackCode),
    }
  }
  if (!isPlainObject(value)) {
    return { code: fallbackCode, message: fallbackCode }
  }
  const code = VALID_CODES.has(value.code)
    ? value.code
    : VALID_CODES.has(value.error?.code)
      ? value.error.code
      : fallbackCode
  const source = typeof value.message === 'string'
    ? value.message
    : typeof value.detail === 'string'
      ? value.detail
      : typeof value.statusDetail === 'string'
        ? value.statusDetail
        : typeof value.readOnlyReason === 'string'
          ? value.readOnlyReason
          : typeof value.error?.message === 'string'
            ? value.error.message
            : code
  return { code, message: safeText(source, code) }
}

function dedupeEntries(entries) {
  const seen = new Set()
  const out = []
  for (const entry of entries) {
    if (!entry || typeof entry.code !== 'string' || typeof entry.message !== 'string') continue
    const key = `${entry.code}\u0000${entry.message}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

function safeEntries(values, fallbackCode = ERROR_CODES.PARTIAL) {
  if (!Array.isArray(values)) return []
  return dedupeEntries(values.map((value) => safeEntry(value, fallbackCode)))
}

function mapNotes(values) {
  if (!Array.isArray(values)) return []
  const notes = []
  for (const value of values) {
    if (typeof value === 'string') {
      notes.push(safeEntry(value, ERROR_CODES.PARTIAL))
      continue
    }
    if (!isPlainObject(value)) continue
    const fallback = value.readOnly === true ? ERROR_CODES.NOT_SUPPORTED : ERROR_CODES.PARTIAL
    notes.push(safeEntry(value, fallback))
  }
  return dedupeEntries(notes)
}

/** A finite, non-negative integer epoch-ms, or the fallback. */
function epochMs(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value)
  }
  return fallback
}

function resolveTimestamp(result, context) {
  const trusted = epochMs(context?.checkedAt, Date.now())
  return epochMs(isPlainObject(result) ? result.checkedAt : undefined, trusted)
}

/** Trusted registry rows from the context; never an adapter view or WeakMap. */
function trustedAccounts(value) {
  if (Array.isArray(value)) return value
  if (isPlainObject(value) && Array.isArray(value.accounts)) return value.accounts
  return []
}

function trustedAccount(context, id) {
  const direct = context?.account
  if (isPlainObject(direct) && typeof direct.id === 'string' && direct.id === id) return direct
  for (const row of trustedAccounts(context?.accounts)) {
    if (isPlainObject(row) && row.id === id) return row
  }
  return undefined
}

function isAbsolutePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  if (!posix.isAbsolute(value) && !win32.isAbsolute(value)) return false
  return !value.split(/[\\/]+/).includes('..')
}

function normalizeProfile(value) {
  if (value === undefined || value === null) return { ok: true, profile: null }
  if (typeof value === 'string') return { ok: true, profile: value }
  return { ok: false }
}

/**
 * Structurally validate a provider binding. Full path containment and registry
 * policy remain the registry's job; this only guarantees the normalizer never
 * forwards a binding of the wrong provider kind or a malformed locator.
 */
function normalizeBinding(provider, candidate) {
  if (!isPlainObject(candidate) || !isProviderId(provider)) return undefined
  if (!PROVIDERS[provider].bindingKinds.includes(candidate.kind)) return undefined
  switch (candidate.kind) {
    case 'default':
      return candidate.apiKey === true
        ? { kind: 'default', apiKey: true }
        : { kind: 'default' }
    case 'codexHome':
      return isAbsolutePath(candidate.codexHome)
        ? { kind: 'codexHome', codexHome: candidate.codexHome }
        : undefined
    case 'grokHome': {
      if (!isAbsolutePath(candidate.grokHome)) return undefined
      return candidate.apiKey === true
        ? { kind: 'grokHome', grokHome: candidate.grokHome, apiKey: true }
        : { kind: 'grokHome', grokHome: candidate.grokHome }
    }
    case 'ompCredential': {
      const profile = normalizeProfile(candidate.profile)
      if (
        typeof candidate.providerId !== 'string'
        || candidate.providerId === ''
        || !Number.isSafeInteger(candidate.credentialId)
        || candidate.credentialId < 0
        || !profile.ok
      ) {
        return undefined
      }
      return {
        kind: 'ompCredential',
        providerId: candidate.providerId,
        credentialId: candidate.credentialId,
        profile: profile.profile,
      }
    }
    case 'opencodeCredential':
      if (
        typeof candidate.integrationId !== 'string'
        || candidate.integrationId === ''
        || typeof candidate.credentialId !== 'string'
        || candidate.credentialId === ''
      ) {
        return undefined
      }
      return {
        kind: 'opencodeCredential',
        integrationId: candidate.integrationId,
        credentialId: candidate.credentialId,
      }
    case 'hermesCredential': {
      const profile = normalizeProfile(candidate.profile)
      if (
        typeof candidate.providerId !== 'string'
        || candidate.providerId === ''
        || typeof candidate.entryId !== 'string'
        || !/^[0-9a-f]{6}$/i.test(candidate.entryId)
        || !profile.ok
      ) {
        return undefined
      }
      return {
        kind: 'hermesCredential',
        providerId: candidate.providerId,
        entryId: candidate.entryId,
        profile: profile.profile,
      }
    }
    default:
      return undefined
  }
}

function selectionFor(provider, id, rawSelected, context) {
  if (isPlainObject(context) && Object.hasOwn(context, 'selection')) {
    const selection = context.selection
    if (typeof selection === 'string') return selection === id
    if (isPlainObject(selection) && typeof selection[provider] === 'string') {
      return selection[provider] === id
    }
    return false
  }
  return rawSelected === true
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

function normalizeCapabilityValue(value, kind) {
  if (value === undefined || value === null || value === false) return false
  if (kind === 'add') {
    if (Array.isArray(value)) {
      const methods = [...new Set(value.filter((entry) => typeof entry === 'string' && entry.trim() !== ''))]
      return methods.length > 0 ? methods : false
    }
    if (typeof value === 'string' && value.trim() !== '') return [value]
    // `true` would advertise an unbounded method set, which the public
    // contract does not allow. Fail closed instead.
    return false
  }
  if (kind === 'use') {
    return typeof value === 'string' && USE_MODES.has(value) ? value : false
  }
  return value === true
}

function intersectCapability(base, restriction, kind) {
  if (base === false || restriction === false) return false
  if (kind === 'add') {
    const left = base === true ? undefined : base
    const right = restriction === true ? undefined : restriction
    if (!left) return right ?? false
    if (!right) return left
    const methods = left.filter((method) => right.includes(method))
    return methods.length > 0 ? methods : false
  }
  if (kind === 'use') {
    const left = base === true ? undefined : base
    const right = restriction === true ? undefined : restriction
    if (!left) return right ?? false
    if (!right) return left
    return left === right ? left : false
  }
  return base === true && restriction === true
}

function capabilityKind(key) {
  if (key === 'add') return 'add'
  if (key === 'use') return 'use'
  return 'bool'
}

function normalizerRestriction(container, key) {
  const values = []
  if (isPlainObject(container?.capabilities) && Object.hasOwn(container.capabilities, key)) {
    values.push(container.capabilities[key])
  }
  if (isPlainObject(container?.actions) && Object.hasOwn(container.actions, key)) {
    values.push(container.actions[key])
  }
  return values
}

function containerRestriction(container, key) {
  const values = normalizerRestriction(container, key)
  if (container?.readOnly === true && key !== 'list') values.push(false)
  return values
}

function combineRestrictions(values, kind) {
  let combined
  let any = false
  for (const value of values) {
    if (value === undefined || value === null) continue
    const normalized = normalizeCapabilityValue(value, kind)
    combined = any ? intersectCapability(combined, normalized, kind) : normalized
    any = true
  }
  return any ? combined : undefined
}

function narrowCapability(base, restrictions, kind) {
  let value = normalizeCapabilityValue(base, kind)
  for (const restriction of restrictions) {
    if (restriction === undefined || restriction === null) continue
    value = intersectCapability(value, normalizeCapabilityValue(restriction, kind), kind)
  }
  return value
}

/**
 * Concrete provider capabilities = runtime factory ∩ envelope restriction.
 * Missing factory capability is false; the aspirational table is not read.
 */
function providerCapabilities(context, envelope) {
  const factory = isPlainObject(context?.capabilities) ? context.capabilities : {}
  const capabilities = {
    list: false,
    add: false,
    use: false,
    remove: false,
    reAuth: false,
    deleteData: false,
  }
  capabilities.list = factory.list === true
  for (const key of PROVIDER_CAPABILITY_KEYS) {
    if (key === 'list') continue
    const kind = capabilityKind(key)
    const restrictions = containerRestriction(envelope, key)
    capabilities[key] = narrowCapability(factory[key], restrictions, kind)
  }
  // An envelope-only `list:false` restriction also disables listing.
  if (capabilities.list) {
    const listRestriction = combineRestrictions(normalizerRestriction(envelope, 'list'), 'bool')
    if (listRestriction === false) capabilities.list = false
  }
  return capabilities
}

/** Per-row actions = concrete provider capabilities ∩ row restriction. */
function rowActions(context, row, capabilities, envelope) {
  const factory = isPlainObject(context?.capabilities) ? context.capabilities : {}
  const actions = {}
  for (const key of ACCOUNT_ACTIONS) {
    const kind = capabilityKind(key)
    const base = key === 'rename'
      ? narrowCapability(
        factory.rename,
        containerRestriction(envelope, key),
        kind,
      )
      : capabilities[key]
    const restrictions = containerRestriction(row, key)
    const value = narrowCapability(base, restrictions, kind)
    actions[key] = value !== false
  }
  return actions
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function rowErrorFor(raw) {
  if (isSpecificCode(raw?.errorCode)) {
    return {
      code: raw.errorCode,
      message: safeText(raw.statusDetail ?? raw.detail, raw.errorCode),
    }
  }
  if (isPlainObject(raw?.error)) {
    const entry = safeEntry(raw.error, ERROR_CODES.PARTIAL)
    if (isSpecificCode(entry.code)) return entry
  }
  return undefined
}

function invalidRow(issues, code, message) {
  issues.errors.push({ code, message })
  return undefined
}

function normalizeRow(
  provider,
  raw,
  context,
  checkedAt,
  rowErrors,
  capabilities,
  issues,
  envelope,
) {
  if (!isPlainObject(raw)) {
    return invalidRow(issues, ERROR_CODES.PARSE_CHANGED, 'account row was malformed')
  }
  if (raw.provider !== undefined && raw.provider !== provider) {
    return invalidRow(issues, ERROR_CODES.PARSE_CHANGED, 'account row provider did not match the requested provider')
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (id === '' || id.length > 200 || !id.startsWith(`${provider}:`)) {
    return invalidRow(issues, ERROR_CODES.PARSE_CHANGED, 'account row id was not valid for the provider')
  }

  const trusted = trustedAccount(context, id)
  const rawStatus = raw.status
  const status = STATUS_VALUES.has(rawStatus) ? rawStatus : 'unknown'
  if (rawStatus !== status) {
    issues.warnings.push({
      code: ERROR_CODES.PARSE_CHANGED,
      message: 'account status was not recognized',
    })
  }

  let binding = normalizeBinding(provider, trusted?.binding)
  if (!binding) {
    binding = normalizeBinding(provider, raw.binding)
    if (!binding && isPlainObject(raw.binding)) {
      issues.warnings.push({
        code: ERROR_CODES.INVALID_INPUT,
        message: 'account binding could not be validated',
      })
    }
  }
  if (!binding && id === `${provider}:default`) binding = { kind: 'default' }

  const label = typeof trusted?.label === 'string' && trusted.label.trim() !== ''
    ? trusted.label
    : raw.label
  const view = projectAccountView(
    {
      id,
      provider,
      label,
      authType: raw.authType ?? trusted?.authType,
      status,
      binding,
      identity: raw.identity,
      quota: raw.quota,
    },
    {
      selected: selectionFor(provider, id, raw.selected, context),
      status,
      statusDetail: raw.statusDetail ?? trusted?.statusDetail,
      identity: raw.identity,
      quota: raw.quota,
      activeScope: raw.activeScope,
      inUseBySessions: raw.inUseBySessions,
      readOnlyReason: raw.readOnlyReason ?? trusted?.readOnlyReason,
    },
  )
  if (!view) {
    return invalidRow(issues, ERROR_CODES.PARSE_CHANGED, 'account row could not be projected')
  }
  if (!binding && BINDING_KINDS.includes(raw.bindingKind)) {
    view.bindingKind = raw.bindingKind
  }

  const normalized = {
    ...view,
    checkedAt: epochMs(raw.checkedAt, checkedAt),
    activeKnown: raw.activeKnown === true || typeof raw.active === 'boolean',
    actions: rowActions(context, raw, capabilities, envelope),
  }
  if (typeof raw.active === 'boolean') normalized.active = raw.active
  if (raw.nextUp === true) normalized.nextUp = true
  const rowError = rowErrors.get(id) ?? rowErrorFor(raw)
  if (rowError) normalized.error = rowError
  if (binding) normalized.binding = binding
  return normalized
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

function envelopeErrorCode(result) {
  const candidates = [
    result?.code,
    result?.error?.code,
    ...(Array.isArray(result?.errors) ? result.errors.map((entry) => entry?.code) : []),
  ]
  for (const candidate of candidates) {
    if (isSpecificCode(candidate)) return candidate
  }
  return ERROR_CODES.PARSE_CHANGED
}

function listCodeFor(status, result, errors) {
  if (status === 'empty') return ERROR_CODES.EMPTY
  if (status === 'error') {
    if (result?.status === 'error') return envelopeErrorCode(result)
    for (const entry of errors) {
      if (isSpecificCode(entry.code)) return entry.code
    }
    return ERROR_CODES.PARSE_CHANGED
  }
  const explicit = isSpecificCode(result?.code) ? result.code : undefined
  if (explicit) return explicit
  return errors.length > 0 ? ERROR_CODES.PARTIAL : ERROR_CODES.OK
}

function errorResult(provider, checkedAt, code, message, capabilities, extra = {}) {
  const entry = { code, message: safeText(message, code) }
  return {
    provider,
    status: 'error',
    accounts: [],
    notes: [],
    warnings: [{ ...entry }],
    errors: [entry],
    checkedAt,
    code,
    capabilities,
    ...extra,
  }
}

function thrownErrorCode(error) {
  if (isAccountError(error)) return error.code
  if (error?.name === 'AbortError') return ERROR_CODES.CANCELLED
  return ERROR_CODES.PARSE_CHANGED
}

/**
 * @param {import('./types.js').ProviderId} provider
 * @param {unknown} result adapter list result or a caught error
 * @param {import('./types.js').NormalizeContext} context
 * @returns {import('./types.js').ListResult}
 */
export function normalizeList(provider, result, context = {}) {
  const checkedAt = resolveTimestamp(result, context)
  const capabilities = providerCapabilities(context, isPlainObject(result) ? result : {})

  if (result instanceof Error) {
    return errorResult(
      provider,
      checkedAt,
      thrownErrorCode(result),
      result.message,
      capabilities,
    )
  }
  if (!isPlainObject(result)) {
    return errorResult(
      provider,
      checkedAt,
      ERROR_CODES.PARSE_CHANGED,
      'account list result was malformed',
      capabilities,
    )
  }
  if (!ENVELOPE_VALUES.has(result.status)) {
    return errorResult(
      provider,
      checkedAt,
      ERROR_CODES.PARSE_CHANGED,
      'account list result had no recognized status',
      capabilities,
    )
  }

  const warnings = safeEntries(result.warnings)
  const errors = safeEntries(result.errors)
  if (result.error !== undefined) {
    const entry = safeEntry(result.error, ERROR_CODES.PARTIAL)
    if (isSpecificCode(entry.code) || entry.code === ERROR_CODES.PARTIAL) errors.push(entry)
  }
  if (result.degraded === true && !errors.some((entry) => entry.code === ERROR_CODES.REGISTRY_DEGRADED)) {
    errors.push({
      code: ERROR_CODES.REGISTRY_DEGRADED,
      message: ERROR_CODES.REGISTRY_DEGRADED,
    })
  }
  const notes = mapNotes(result.notes)

  const rawAccounts = Array.isArray(result.accounts) ? result.accounts : []
  if (!Array.isArray(result.accounts) && result.status !== 'error' && result.status !== 'empty') {
    return errorResult(
      provider,
      checkedAt,
      ERROR_CODES.PARSE_CHANGED,
      'account list result had no account rows',
      capabilities,
    )
  }

  const rowErrors = new Map()
  for (const entry of Array.isArray(result.errors) ? result.errors : []) {
    if (isPlainObject(entry) && typeof entry.id === 'string') {
      rowErrors.set(entry.id, safeEntry(entry, ERROR_CODES.PARTIAL))
    }
  }

  const issues = { warnings: [], errors: [] }
  const accounts = []
  for (const raw of rawAccounts) {
    const row = normalizeRow(
      provider,
      raw,
      context,
      checkedAt,
      rowErrors,
      capabilities,
      issues,
      result,
    )
    if (row) accounts.push(row)
  }

  const allWarnings = dedupeEntries([...warnings, ...issues.warnings])
  const allErrors = dedupeEntries([...errors, ...issues.errors])

  let status
  if (result.status === 'error') status = 'error'
  else if (accounts.length > 0) status = 'ok'
  else if (allErrors.length > 0) status = 'error'
  else status = 'empty'

  return {
    provider,
    status,
    accounts,
    notes,
    warnings: allWarnings,
    errors: allErrors,
    checkedAt,
    code: listCodeFor(status, result, allErrors),
    capabilities,
  }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

function statusRowFrom(provider, result) {
  if (isPlainObject(result.account)) return result.account
  if (
    result.provider === provider
    && (Object.hasOwn(result, 'id') || Object.hasOwn(result, 'bindingKind'))
  ) {
    return result
  }
  return undefined
}

function statusCodeFor(result, account, issueCode) {
  if (isSpecificCode(result?.code)) return result.code
  if (isSpecificCode(account?.errorCode)) return account.errorCode
  if (isSpecificCode(issueCode)) return issueCode
  return ERROR_CODES.OK
}

/**
 * @param {import('./types.js').ProviderId} provider
 * @param {unknown} result adapter status result or a caught error
 * @param {import('./types.js').NormalizeContext & {account?: object}} context
 * @returns {import('./types.js').StatusResult}
 */
export function normalizeStatus(provider, result, context = {}) {
  const checkedAt = resolveTimestamp(result, context)

  if (result instanceof Error) {
    const code = thrownErrorCode(result)
    return {
      provider,
      status: 'error',
      account: null,
      notes: [],
      warnings: [{ code, message: safeText(result.message, code) }],
      checkedAt,
      code,
    }
  }
  if (!isPlainObject(result)) {
    return {
      provider,
      status: 'error',
      account: null,
      notes: [],
      warnings: [{
        code: ERROR_CODES.PARSE_CHANGED,
        message: 'account status result was malformed',
      }],
      checkedAt,
      code: ERROR_CODES.PARSE_CHANGED,
    }
  }

  const notes = mapNotes(result.notes)
  const warnings = safeEntries(result.warnings)
  if (result.error !== undefined) {
    warnings.push(safeEntry(result.error, ERROR_CODES.PARTIAL))
  }

  if (result.status === 'empty') {
    return {
      provider,
      status: 'empty',
      account: null,
      notes,
      warnings: dedupeEntries(warnings),
      checkedAt,
      code: ERROR_CODES.EMPTY,
    }
  }
  if (result.status === 'error') {
    const code = envelopeErrorCode(result)
    if (!warnings.some((entry) => entry.code === code)) {
      warnings.push({
        code,
        message: safeText(result.error?.message ?? result.error, code),
      })
    }
    return {
      provider,
      status: 'error',
      account: null,
      notes,
      warnings: dedupeEntries(warnings),
      checkedAt,
      code,
    }
  }

  const candidate = statusRowFrom(provider, result)
  if (!candidate) {
    const code = envelopeErrorCode(result)
    warnings.push({
      code,
      message: safeText(result.error?.message, code),
    })
    return {
      provider,
      status: 'error',
      account: null,
      notes,
      warnings: dedupeEntries(warnings),
      checkedAt,
      code,
    }
  }

  // Cancellation is a transport event, not a row state. Grok reports it on the
  // row; every provider must surface the same normalized CANCELLED result.
  if (
    result.code === ERROR_CODES.CANCELLED
    || result.error?.code === ERROR_CODES.CANCELLED
    || candidate.errorCode === ERROR_CODES.CANCELLED
  ) {
    warnings.push({
      code: ERROR_CODES.CANCELLED,
      message: safeText(candidate.statusDetail ?? result.detail, ERROR_CODES.CANCELLED),
    })
    return {
      provider,
      status: 'error',
      account: null,
      notes,
      warnings: dedupeEntries(warnings),
      checkedAt,
      code: ERROR_CODES.CANCELLED,
    }
  }

  const issues = { warnings: [], errors: [] }
  let accountStatus
  if (STATUS_VALUES.has(result.status)) {
    accountStatus = result.status
  } else if (STATUS_VALUES.has(candidate.status)) {
    accountStatus = candidate.status
  } else {
    accountStatus = 'unknown'
    issues.warnings.push({
      code: ERROR_CODES.PARSE_CHANGED,
      message: 'account status was not recognized',
    })
  }

  const merged = {
    ...candidate,
    provider: candidate.provider ?? provider,
    status: accountStatus,
    statusDetail: result.statusDetail ?? result.detail ?? candidate.statusDetail,
  }
  if (typeof merged.id !== 'string' && typeof context.account?.id === 'string') {
    merged.id = context.account.id
  }

  const capabilities = providerCapabilities(context, result)
  const account = normalizeRow(
    provider,
    merged,
    context,
    checkedAt,
    new Map(),
    capabilities,
    issues,
    result,
  )
  if (!account) {
    return {
      provider,
      status: 'error',
      account: null,
      notes,
      warnings: dedupeEntries([...warnings, ...issues.warnings, ...issues.errors]),
      checkedAt,
      code: ERROR_CODES.PARSE_CHANGED,
    }
  }

  if (isSpecificCode(candidate.errorCode)) {
    warnings.push({
      code: candidate.errorCode,
      message: safeText(candidate.statusDetail ?? result.detail, candidate.errorCode),
    })
  }
  warnings.push(...issues.warnings)

  const issueCode = issues.warnings[0]?.code
  return {
    provider,
    status: 'ok',
    account,
    notes,
    warnings: dedupeEntries(warnings),
    checkedAt,
    code: statusCodeFor(result, candidate, issueCode),
  }
}
