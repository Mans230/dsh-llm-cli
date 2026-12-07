/**
 * Final public projection for the accounts endpoint.
 *
 * The manager snapshot is internal: it carries adapter rows, registry
 * bindings, native locators, quota bodies and group copies. This module is the
 * only place allowed to turn that snapshot into the frozen 0.8.8 HTTP schema.
 * Every level is a positive allowlist, so an unexpected field on an adapter
 * row (a home path, a native credential id, an OAuth token, a raw cause) can
 * never ride along by accident.
 *
 * The projection is provider-aware but does not read a credential store and
 * performs no I/O. It reuses the redaction/label/identity primitives from
 * `adapter.js`; the legacy `AccountView` remains a compatibility subset.
 */
import { createHash } from 'node:crypto'
import {
  ACCOUNT_STATUS,
  ACTIVE_SCOPES,
  MAX_ACCOUNTS_PER_PROVIDER,
  MAX_ID_LENGTH,
  MAX_LABEL_LENGTH,
  PROVIDER_IDS,
  isProviderId,
} from './types.js'
import {
  projectAccountIdentity,
  projectAccountLabel,
  projectAccountView,
  redactAccountText,
} from './adapter.js'

export const PUBLIC_INVENTORY_VERSION = 1

/**
 * Provider groups are emitted in this stable product order, independent of
 * snapshot/insertion order. The public schema itself lists providers in this
 * order (`codex|grok|opencode|omp|hermes`).
 */
export const PUBLIC_PROVIDER_ORDER = Object.freeze(['codex', 'grok', 'opencode', 'omp', 'hermes'])

if (PUBLIC_PROVIDER_ORDER.length !== PROVIDER_IDS.length || PUBLIC_PROVIDER_ORDER.some((id) => !isProviderId(id))) {
  throw new Error('public provider order must cover exactly the enabled providers')
}

const PROVIDER_STATUS = Object.freeze(['ok', 'empty', 'error'])
const PUBLIC_USE_MODES = Object.freeze(['home', 'activate', 'priority'])
const OPERATION_ACTIONS = Object.freeze([
  'add',
  'use',
  'remove',
  'reauth',
  'rename',
  'cancel',
  'complete',
  'deleteData',
  'resetRegistry',
])
const OPERATION_STATES = Object.freeze([
  'starting',
  'pending',
  'verifying',
  'succeeded',
  'failed',
  'cancelled',
  'expired',
])
const PENDING_INSTRUCTION_STATES = new Set(['starting', 'pending'])
const ERROR_OPERATION_STATES = new Set(['failed', 'expired'])

const MAX_REVISION_LENGTH = 200
const MAX_URL_LENGTH = 2048
const MAX_NOTE_LENGTH = 300
const MAX_NOTE_COUNT = 32
const MAX_PENDING_COUNT = 5
const MAX_LINK_IDS = 16
const MAX_ADD_METHODS = 8
const MAX_QUOTA_LIMITS = 50
const MAX_INSTRUCTION_CODE_LENGTH = 512

/** A server-issued slug: no colon, path segment or whitespace. */
const SAFE_ID_SLUG = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/
/** Opaque operation/revision text. Colons are permitted for UUID/version shapes. */
const SAFE_OPAQUE_TEXT = /^[A-Za-z0-9][A-Za-z0-9._~:-]{0,199}$/
/** Per-plugin action token. */
const SAFE_ACTION_TOKEN = /^[A-Za-z0-9._~+/=-]{16,512}$/
/** Closed, value-free note/error codes. */
const SAFE_NOTE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/
/** Provider-advertised add method id. */
const SAFE_METHOD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** Curated provider-link id. */
const SAFE_LINK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** Stable quota-limit id. */
const SAFE_QUOTA_ID = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/
/** A pending device/user code: display-only and never persisted. */
const SAFE_INSTRUCTION_CODE = /^[A-Za-z0-9][A-Za-z0-9 ._~-]{0,511}$/
/**
 * Secret-shaped opaque ids are dropped instead of echoed. This deliberately
 * omits the broad `redactAccountText` device-code rule: a UUID is not a device
 * code, and operation ids/revisions use hyphenated UUID shapes.
 */
const SECRET_SHAPED = /(?:^|[^A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{6,}|eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.|Bearer\s+|Basic\s+|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|credential)\s*[:=])/i
const NATIVE_ID_SHAPED = /(?:^|:)(?:cred|env)_[A-Za-z0-9]/

function looksSecretShaped(value) {
  return SECRET_SHAPED.test(value) || NATIVE_ID_SHAPED.test(value)
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Finite, non-negative epoch-ms-like number. */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * Remove filesystem paths and obvious native credential ids from public text.
 * Adapters already redact secrets; this is the final "no home/native id"
 * defense for labels, notes, details and reasons supplied by a hostile adapter.
 *
 * @param {string} text
 * @returns {string}
 */
function stripLocatorsAndNativeIds(text) {
  return String(text)
    // Windows drive paths (`C:\Users\me\.codex`, `C:/Users/me`).
    .replace(/\b[A-Za-z]:[\\/][^\s"'<>]*/g, '<path>')
    // UNC/device paths.
    .replace(/\\\\[^\s"'<>]+/g, '<path>')
    // Well-known POSIX home/system roots.
    .replace(/(^|[\s("'=:])\/(?:home|Users|root|var|tmp|etc|opt|mnt|private)\/[^\s"'<>)]*/g, '$1<path>')
    // `~/.codex`-style home references.
    .replace(/(^|[\s("'=])~[\\/][^\s"'<>)]*/g, '$1<path>')
    // OpenCode/derived native credential ids.
    .replace(/\b(?:cred|env)_[A-Za-z0-9_-]{4,}\b/g, '<native-id>')
    // Composite provider native ids (`omp:openai-codex:7`).
    .replace(/\b(?:omp|hermes|opencode):[A-Za-z0-9._~-]+(?::[A-Za-z0-9._~-]+)+\b/g, '<native-id>')
}

/**
 * Scrub one bounded public text value.
 *
 * @param {unknown} value
 * @param {{maxLength?: number, keepEmails?: boolean}} [options]
 * @returns {string}
 */
function publicText(value, options = {}) {
  // Strings (and harmless primitives) are the only public text shapes; an
  // object/array/symbol is absent and its toString must never run.
  let input
  if (typeof value === 'string') input = value
  else if (typeof value === 'number' || typeof value === 'boolean') input = String(value)
  else return ''
  const maxLength =
    Number.isSafeInteger(options.maxLength) && options.maxLength > 0 ? options.maxLength : MAX_NOTE_LENGTH
  let text = redactAccountText(input, {
    maxLength,
    keepEmails: options.keepEmails === true,
  })
  if (text === '') return ''
  text = stripLocatorsAndNativeIds(text).replace(/\s+/g, ' ').trim()
  return text.length > maxLength ? text.slice(0, maxLength) : text
}

/** Deterministic opaque digest used when an adapter row exposes a native id. */
function digestAccountId(provider, basis, salt) {
  const seed = `${provider}\u0000${typeof salt === 'string' ? salt : ''}\u0000${basis}`
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 32)
  return `${provider}:${hex}`
}

function nativeLookingSlug(slug) {
  if (slug.startsWith('cred_') || slug.startsWith('env_')) return true
  // A bare six-hex Hermes entry id is an id, not a display slug.
  return /^[0-9a-f]{6}$/i.test(slug)
}

function safePublicId(value, provider) {
  if (!isProviderId(provider) || typeof value !== 'string') return undefined
  const text = value.trim()
  if (text.length === 0 || text.length > MAX_ID_LENGTH) return undefined
  const prefix = `${provider}:`
  if (!text.startsWith(prefix)) return undefined
  const slug = text.slice(prefix.length)
  if (!SAFE_ID_SLUG.test(slug) || nativeLookingSlug(slug)) return undefined
  // An id is opaque, never a secret carrier.
  if (looksSecretShaped(text)) return undefined
  return text
}

/**
 * Public id for one account row. A server-issued `publicId` or already-opaque
 * `id` is preserved; a native/composite/path-shaped id is replaced by a
 * deterministic `provider:<digest>` so the native locator never crosses.
 *
 * @param {import('./types.js').ProviderId} provider
 * @param {string} nativeId
 * @param {{salt?: string}} [options]
 * @returns {string}
 */
export function derivePublicAccountId(provider, nativeId, options = {}) {
  if (!isProviderId(provider) || typeof nativeId !== 'string') return ''
  const text = nativeId.trim()
  if (text === '') return ''
  const alreadySafe = safePublicId(text, provider)
  if (alreadySafe) return alreadySafe
  return digestAccountId(provider, text, options.salt)
}

function publicAccountId(provider, row, options) {
  for (const candidate of [options.publicId, row.publicId, row.id]) {
    const safe = safePublicId(candidate, provider)
    if (safe) return safe
  }
  const basis =
    typeof row.id === 'string' && row.id.trim() !== ''
      ? row.id.trim()
      : typeof row.publicId === 'string'
        ? row.publicId.trim()
        : ''
  return basis === '' ? undefined : digestAccountId(provider, basis, options.idSalt)
}

function safeNoteCode(value, fallback) {
  if (typeof value !== 'string') return fallback
  const code = value.trim()
  return SAFE_NOTE_CODE.test(code) ? code : 'UNKNOWN'
}

/**
 * Allowlisted `{code,message}` note. Extra fields are ignored.
 *
 * @param {unknown} value
 * @param {string} [fallbackCode]
 * @returns {{code: string, message: string}|undefined}
 */
export function projectNote(value, fallbackCode = 'NOTE') {
  if (value === undefined || value === null) return undefined
  let code = fallbackCode
  let message
  if (typeof value === 'string') {
    message = value
  } else if (isPlainObject(value)) {
    code = safeNoteCode(value.code, fallbackCode)
    message = value.message
  } else {
    return undefined
  }
  const text = publicText(message, { maxLength: MAX_NOTE_LENGTH })
  if (text === '') return undefined
  return { code, message: text }
}

/**
 * Allowlisted `{code,message}` error. A raw `cause`, `stack`, frame or extra
 * field never crosses.
 *
 * @param {unknown} value
 * @param {string} [fallbackCode]
 * @returns {{code: string, message: string}|undefined}
 */
export function projectError(value, fallbackCode = 'ERROR') {
  if (value === undefined || value === null) return undefined
  let code = fallbackCode
  let message
  if (typeof value === 'string') {
    message = value
  } else if (isPlainObject(value)) {
    code = safeNoteCode(value.code, fallbackCode)
    message = value.message
  } else {
    return undefined
  }
  const text = publicText(message, { maxLength: MAX_NOTE_LENGTH })
  if (text === '') return undefined
  return { code, message: text }
}

/**
 * Project a provider instruction URL. Only a bounded, credential-free HTTPS
 * URL with a routable-looking host is accepted.
 *
 * @param {unknown} value
 * @returns {string|undefined}
 */
export function projectSafeUrl(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || text.length > MAX_URL_LENGTH) return undefined
  if (/[\u0000-\u001f\u007f]/.test(text) || /\s/.test(text)) return undefined
  let url
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:') return undefined
  if (url.username !== '' || url.password !== '') return undefined
  if (url.hostname === '') return undefined
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  // A loopback "verification" URL is a local phishing surface, not a device
  // authorization page.
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '0.0.0.0' ||
    /^127\./.test(host)
  ) {
    return undefined
  }
  return text
}

function projectInstruction(value) {
  if (!isPlainObject(value)) return undefined
  const instruction = {}
  const url = projectSafeUrl(value.url)
  if (url !== undefined) instruction.url = url
  if (typeof value.code === 'string') {
    const code = value.code.trim()
    if (code !== '' && code.length <= MAX_INSTRUCTION_CODE_LENGTH && SAFE_INSTRUCTION_CODE.test(code)) {
      // A pending device code is intentionally shown; never run it through the
      // secret scrubber because hyphenated codes are its normal shape.
      instruction.code = code
    }
  }
  const note = publicText(value.note, { maxLength: MAX_NOTE_LENGTH })
  if (note !== '') instruction.note = note
  return Object.keys(instruction).length === 0 ? undefined : instruction
}

function safeOperationText(value, maxLength) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || text.length > maxLength || !SAFE_OPAQUE_TEXT.test(text)) return undefined
  if (looksSecretShaped(text)) return undefined
  return text
}

/**
 * Projected pending/completed operation. Instructions exist only while
 * `starting`/`pending`; a terminal operation retains no URL or code.
 *
 * @param {unknown} value
 * @returns {import('./types.js').PublicOperation|undefined}
 */
export function projectPublicOperation(value) {
  if (!isPlainObject(value)) return undefined
  const provider = isProviderId(value.provider) ? value.provider : undefined
  if (!provider) return undefined
  const id = safeOperationText(value.id, 200)
  if (!id) return undefined
  if (!OPERATION_ACTIONS.includes(value.action)) return undefined
  if (!OPERATION_STATES.includes(value.state)) return undefined
  const operation = {
    id,
    provider,
    action: value.action,
    state: value.state,
    expiresAt: finiteNumber(value.expiresAt) ?? 0,
  }
  const accountId = safePublicId(value.accountId, provider)
  if (accountId !== undefined) operation.accountId = accountId
  if (PENDING_INSTRUCTION_STATES.has(value.state)) {
    const instruction = projectInstruction(value.instruction)
    if (instruction !== undefined) operation.instruction = instruction
  }
  if (ERROR_OPERATION_STATES.has(value.state)) {
    const error = projectError(value.error)
    if (error !== undefined) operation.error = error
  }
  return operation
}

function projectAddMethods(value) {
  const source =
    typeof value === 'string' ? [value] : Array.isArray(value) ? value : value === true ? ['default'] : []
  const methods = []
  for (const entry of source) {
    if (typeof entry !== 'string') continue
    const method = entry.trim()
    if (!SAFE_METHOD_ID.test(method) || methods.includes(method)) continue
    if (looksSecretShaped(method)) continue
    methods.push(method)
    if (methods.length >= MAX_ADD_METHODS) break
  }
  return methods
}

function projectCapabilities(value) {
  const source = isPlainObject(value) ? value : {}
  const methods = projectAddMethods(source.add)
  return {
    // The endpoint only exists for adapters that can list; the field is a
    // fixed literal in the frozen schema.
    list: true,
    add: methods.length > 0 ? methods : false,
    use: PUBLIC_USE_MODES.includes(source.use) ? source.use : false,
    remove: source.remove === true,
    reAuth: source.reAuth === true,
    deleteData: source.deleteData === true,
  }
}

function projectRegistryAccountIdentity(value, remote) {
  if (remote) return undefined
  const identity = projectAccountIdentity(value)
  if (!identity) return undefined
  const projected = {}
  for (const key of ['email', 'planType', 'workspaceName', 'principalType']) {
    if (typeof identity[key] !== 'string') continue
    const text = publicText(identity[key], { maxLength: 200, keepEmails: true })
    if (text !== '') projected[key] = text
  }
  return Object.keys(projected).length === 0 ? undefined : projected
}

function projectPublicQuota(value) {
  if (!isPlainObject(value)) return undefined
  const checkedAt = finiteNumber(value.checkedAt) ?? null
  const quota = {
    checkedAt,
    stale: value.stale === true || checkedAt === null,
    limits: [],
  }
  if (Array.isArray(value.limits)) {
    for (const entry of value.limits) {
      if (!isPlainObject(entry)) continue
      const id =
        typeof entry.id === 'string' && SAFE_QUOTA_ID.test(entry.id.trim()) ? entry.id.trim() : undefined
      if (!id || looksSecretShaped(id)) continue
      const limit = {
        id,
        label: publicText(entry.label, { maxLength: 120 }) || id,
      }
      const usedPercent = finiteNumber(entry.usedPercent)
      if (usedPercent !== undefined && usedPercent <= 100) limit.usedPercent = usedPercent
      const resetsAt = finiteNumber(entry.resetsAt)
      if (resetsAt !== undefined) limit.resetsAt = resetsAt
      const windowMinutes = finiteNumber(entry.windowMinutes)
      if (windowMinutes !== undefined && windowMinutes > 0) limit.windowMinutes = windowMinutes
      quota.limits.push(limit)
      if (quota.limits.length >= MAX_QUOTA_LIMITS) break
    }
  }
  const note = publicText(value.note, { maxLength: 200 })
  if (note !== '') quota.note = note
  const error = projectError(value.error)
  if (error !== undefined) quota.error = error
  return quota
}

function projectLinkIds(value) {
  const source = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  const linkIds = []
  for (const entry of source) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (!SAFE_LINK_ID.test(id) || looksSecretShaped(id) || linkIds.includes(id)) continue
    linkIds.push(id)
    if (linkIds.length >= MAX_LINK_IDS) break
  }
  return linkIds
}

function activeState(provider, account, options) {
  // Hermes reports "next up", never an active credential; a hostile active
  // flag must not become a false use claim.
  if (provider === 'hermes') return { known: false }
  let known
  if (typeof options.activeKnown === 'boolean') known = options.activeKnown
  else if (typeof account.activeKnown === 'boolean') known = account.activeKnown
  else if (typeof account.active === 'boolean' || typeof options.active === 'boolean') known = true
  else known = false
  if (!known) return { known: false }
  const active = typeof options.active === 'boolean' ? options.active : account.active
  return typeof active === 'boolean' ? { known: true, active } : { known: true }
}

function explicitActionSources(account, options) {
  return [options.actions, account.actions].filter(isPlainObject)
}

function explicitActionAllows(sources, name) {
  let declared = false
  for (const source of sources) {
    if (!Object.hasOwn(source, name)) continue
    declared = true
    if (source[name] !== true) return false
  }
  return declared
}

/** Capability sources that actually declare one key (missing inherits). */
function declaredCapabilities(account, options, key) {
  return [options.capabilities, account.capabilities].filter(
    (capabilities) => isPlainObject(capabilities) && Object.hasOwn(capabilities, key),
  )
}

function projectActions({ provider, account, options, readOnly, inUse, activeScope }) {
  const result = {
    add: false,
    use: false,
    remove: false,
    reAuth: false,
    deleteData: false,
    rename: false,
  }
  if (options.canManage !== true) return result
  const explicit = explicitActionSources(account, options)

  const allow = (name, capabilityAllows) => {
    if (readOnly) return false
    const declared = explicit.some((source) => Object.hasOwn(source, name))
    if (declared && !explicitActionAllows(explicit, name)) return false
    if (capabilityAllows === false) return false
    if (capabilityAllows === true || Array.isArray(capabilityAllows) || typeof capabilityAllows === 'string') {
      // Runtime capability (or an explicit row manager decision) enables it.
      return true
    }
    // No capability information: only a manager-approved explicit action.
    return declared
  }

  const addSources = declaredCapabilities(account, options, 'add')
  let capabilityAdd
  if (addSources.length > 0) {
    if (addSources.some((source) => source.add === false)) {
      capabilityAdd = false
    } else {
      const methodSets = addSources.map((source) => projectAddMethods(source.add))
      if (methodSets.some((methods) => methods.length === 0)) {
        capabilityAdd = false
      } else {
        capabilityAdd = methodSets[0].filter((method) => methodSets.every((methods) => methods.includes(method)))
        if (capabilityAdd.length === 0) capabilityAdd = false
      }
    }
  }

  const useSources = declaredCapabilities(account, options, 'use')
  let capabilityUse
  if (useSources.length > 0) {
    const values = useSources.map((source) => source.use)
    capabilityUse =
      values.every((value) => PUBLIC_USE_MODES.includes(value) && value === values[0]) ? values[0] : false
  }

  const capabilityFlag = (key) => {
    const sources = declaredCapabilities(account, options, key)
    if (sources.length === 0) return undefined
    return sources.every((source) => source[key] === true)
  }

  result.add = allow('add', capabilityAdd)
  result.use = allow('use', capabilityUse)
  result.remove = allow('remove', capabilityFlag('remove'))
  result.reAuth = allow('reAuth', capabilityFlag('reAuth'))
  result.deleteData = allow('deleteData', capabilityFlag('deleteData'))
  result.rename = allow('rename', undefined)

  if (options.remote === true) {
    // The remote owner may not destroy local data or enter secrets. A provider
    // that only offers local key entry therefore has no remote Add action.
    result.deleteData = false
    if (Array.isArray(capabilityAdd)) {
      const nonSecretMethod = capabilityAdd.some((method) => /^(?:device|oauth|cli)$/i.test(method))
      if (!nonSecretMethod) result.add = false
    }
  }

  // A profile-global switch cannot safely run while a session uses the current
  // credential (OpenCode). Home/profile bindings keep their own launch rules.
  if (activeScope === 'profile-global' && inUse > 0) {
    // Adding a credential auto-activates it (OpenCode), so the same in-use
    // reservation that blocks a switch also blocks Add.
    result.add = false
    result.use = false
    result.remove = false
    result.reAuth = false
  }
  return result
}

/**
 * Project one adapter/manager row to the frozen `PublicAccount` shape.
 *
 * @param {object} account internal adapter or registry row
 * @param {{
 *   provider?: import('./types.js').ProviderId,
 *   remote?: boolean,
 *   canManage?: boolean,
 *   canEnterSecrets?: boolean,
 *   capabilities?: object,
 *   actions?: object,
 *   selected?: boolean,
 *   active?: boolean,
 *   activeKnown?: boolean,
 *   nextUp?: boolean,
 *   activeScope?: string,
 *   inUseBySessions?: number,
 *   checkedAt?: number|null,
 *   stale?: boolean,
 *   status?: string,
 *   statusDetail?: string,
 *   identity?: object,
 *   quota?: object,
 *   linkIds?: string[]|string,
 *   publicId?: string,
 *   idSalt?: string,
 * }} [options]
 * @returns {object|undefined}
 */
export function projectPublicAccount(account, options = {}) {
  if (!isPlainObject(account)) return undefined
  const accountProvider = isProviderId(account.provider) ? account.provider : undefined
  if (account.provider !== undefined && !accountProvider) return undefined
  const optionProvider = isProviderId(options.provider) ? options.provider : undefined
  if (accountProvider && optionProvider && accountProvider !== optionProvider) return undefined
  const provider = accountProvider ?? optionProvider
  if (!provider) return undefined

  const id = publicAccountId(provider, account, options)
  if (!id) return undefined

  const selected =
    typeof options.selected === 'boolean'
      ? options.selected
      : typeof account.selected === 'boolean'
        ? account.selected
        : false
  const inUse =
    nonNegativeInteger(options.inUseBySessions) ??
    nonNegativeInteger(account.inUseBySessions) ??
    0
  const requestedScope = ACTIVE_SCOPES.includes(options.activeScope)
    ? options.activeScope
    : ACTIVE_SCOPES.includes(account.activeScope)
      ? account.activeScope
      : undefined

  // Reuse the already-tested legacy allowlist boundary for provider/id/status/
  // binding/scope validation; the richer public fields are built below.
  const base = projectAccountView(
    {
      id,
      provider,
      label: id,
      authType: account.authType,
      status: account.status,
      binding: isPlainObject(account.binding) ? account.binding : { kind: account.bindingKind },
    },
    {
      selected,
      inUseBySessions: inUse,
      activeScope: requestedScope,
      status: options.status,
      statusDetail: options.statusDetail,
    },
  )
  if (!base) return undefined

  const checkedAt =
    finiteNumber(options.checkedAt) ??
    finiteNumber(account.checkedAt) ??
    null
  const stale = options.stale === true || account.stale === true || checkedAt === null
  const readOnlyReasonText = publicText(account.readOnlyReason ?? account.manageNote, { maxLength: 200 })
  const readOnly = account.readOnly === true || readOnlyReasonText !== ''
  const active = activeState(provider, account, options)
  const nextUp = provider === 'hermes' && (options.nextUp === true || account.nextUp === true)
  const identity = projectRegistryAccountIdentity(
    account.identity ?? options.identity,
    options.remote === true,
  )
  const quota = projectPublicQuota(account.quota ?? options.quota)
  const statusDetail = publicText(options.statusDetail ?? account.statusDetail, { maxLength: 300 })
  const label =
    publicText(projectAccountLabel(account.label), {
      maxLength: MAX_LABEL_LENGTH,
      keepEmails: true,
    }) || id

  const view = {
    id,
    provider,
    label,
    linkIds: projectLinkIds(account.linkIds ?? options.linkIds),
    authType: base.authType,
    status: base.status,
    bindingKind: base.bindingKind,
    activeScope: base.activeScope,
    selected: base.selected,
    activeKnown: active.known,
    nextUp,
    inUseBySessions: base.inUseBySessions,
    checkedAt,
    stale,
    actions: projectActions({
      provider,
      account,
      options,
      readOnly,
      inUse: base.inUseBySessions,
      activeScope: base.activeScope,
    }),
  }
  if (statusDetail !== '') view.statusDetail = statusDetail
  if (active.known && typeof active.active === 'boolean') view.active = active.active
  if (readOnlyReasonText !== '') view.readOnlyReason = readOnlyReasonText
  if (identity !== undefined) view.identity = identity
  if (quota !== undefined) view.quota = quota
  return view
}

function projectPending(value, provider) {
  if (!Array.isArray(value)) return []
  const pending = []
  const seen = new Set()
  for (const entry of value) {
    const operation = projectPublicOperation(entry)
    if (!operation || operation.provider !== provider || seen.has(operation.id)) continue
    seen.add(operation.id)
    pending.push(operation)
    if (pending.length >= MAX_PENDING_COUNT) break
  }
  return pending
}

function projectNoteList(value, fallbackCode) {
  if (!Array.isArray(value)) return []
  const notes = []
  for (const entry of value) {
    const note = projectNote(entry, fallbackCode)
    if (note === undefined) continue
    notes.push(note)
    if (notes.length >= MAX_NOTE_COUNT) break
  }
  return notes
}

function projectProvider(value, options) {
  if (!isPlainObject(value)) return undefined
  const id = isProviderId(value.id) ? value.id : undefined
  if (!id) return undefined
  const checkedAt = finiteNumber(value.checkedAt) ?? null
  const stale = value.stale === true || checkedAt === null
  const capabilities = projectCapabilities(value.capabilities)
  const accounts = []
  const seenAccounts = new Set()
  if (Array.isArray(value.accounts)) {
    for (const row of value.accounts) {
      const account = projectPublicAccount(row, {
        ...options,
        provider: id,
        capabilities,
        activeScope: isPlainObject(row) ? row.activeScope : undefined,
        checkedAt: isPlainObject(row) ? finiteNumber(row.checkedAt) ?? checkedAt : checkedAt,
        stale: isPlainObject(row) ? row.stale : undefined,
      })
      if (!account || seenAccounts.has(account.id)) continue
      seenAccounts.add(account.id)
      accounts.push(account)
      if (accounts.length >= MAX_ACCOUNTS_PER_PROVIDER) break
    }
  }
  const status = PROVIDER_STATUS.includes(value.status) ? value.status : 'error'
  return {
    id,
    installed: value.installed === true,
    status,
    checkedAt,
    stale,
    capabilities,
    accounts,
    notes: projectNoteList(value.notes, 'NOTE'),
    errors: projectNoteList(value.errors, 'ERROR'),
    pending: projectPending(value.pending, id),
  }
}

function projectActionToken(value) {
  if (typeof value !== 'string') return ''
  const token = value.trim()
  return SAFE_ACTION_TOKEN.test(token) ? token : ''
}

function projectRevision(value) {
  return safeOperationText(value, MAX_REVISION_LENGTH) ?? ''
}

/**
 * Final recursive allowlist from a manager snapshot to the frozen inventory
 * payload. Groups, raw rows, `binding`, paths, native ids and nested tokens are
 * never copied: providers and accounts are rebuilt field by field.
 *
 * @param {object} snapshot trusted server-side manager snapshot
 * @param {{remote?: boolean, canManage?: boolean, canEnterSecrets?: boolean,
 *          idSalt?: string}} [options]
 * @returns {object}
 */
export function projectAccountsPayload(snapshot, options = {}) {
  const source = isPlainObject(snapshot) ? snapshot : {}
  const remote = options.remote === true
  const canManage = options.canManage === true
  const canEnterSecrets = remote ? false : options.canEnterSecrets === true
  const providerOptions = {
    remote,
    canManage,
    canEnterSecrets,
    idSalt: typeof options.idSalt === 'string' ? options.idSalt : undefined,
  }

  const byProvider = new Map()
  if (Array.isArray(source.providers)) {
    for (const entry of source.providers) {
      const provider = projectProvider(entry, providerOptions)
      if (!provider || byProvider.has(provider.id)) continue
      byProvider.set(provider.id, provider)
    }
  }
  const providers = PUBLIC_PROVIDER_ORDER.filter((id) => byProvider.has(id)).map((id) => byProvider.get(id))

  const registrySource = isPlainObject(source.registry) ? source.registry : {}
  const degraded = registrySource.degraded === true || source.registryDegraded === true
  const registry = { degraded }
  if (degraded) registry.code = 'REGISTRY_DEGRADED'

  return {
    version: PUBLIC_INVENTORY_VERSION,
    revision: projectRevision(source.revision),
    generatedAt: finiteNumber(source.generatedAt) ?? 0,
    remote,
    canManage,
    canEnterSecrets,
    // Only a top-level server token is eligible; nested account/group tokens
    // are never consulted. A missing/invalid token is the empty string, not a
    // plausible-looking authorization.
    actionToken: projectActionToken(source.actionToken),
    registry,
    providers,
  }
}
