/**
 * Shared account plumbing: the spawn-binding env contract, one redaction
 * boundary and the allowlist projection that produces `AccountView`.
 *
 * This module contains no provider logic and never reads a credential store.
 * `bindingEnv` is pure: it returns the variables to add and the names to clear
 * from an inherited environment, leaving the caller's process env untouched.
 */
import { posix, win32 } from 'node:path'
import {
  ACCOUNT_STATUS,
  ACTIVE_SCOPES,
  AUTH_TYPES,
  BINDING_KINDS,
  MAX_LABEL_LENGTH,
  PROVIDERS,
  isProviderId,
} from './types.js'

/** Ambient Grok API-key variables that must not win over a home's stored login. */
export const GROK_API_KEY_ENV = Object.freeze([
  'XAI_API_KEY',
  'GROK_CODE_XAI_API_KEY',
  'GROK_AUTH',
  'GROK_DEPLOYMENT_KEY',
])

/** OMP's profile selector; a credential binding must not inherit it. */
export const OMP_PROFILE_ENV = 'OMP_PROFILE'

/** Hermes profile/config selectors; a credential binding must not inherit them. */
export const HERMES_PROFILE_ENV = Object.freeze([
  'HERMES_HOME',
  'HERMES_PROFILE',
  'HERMES_CONFIG',
  'HERMES_CONFIG_DIR',
])

/** Ambient per-account selectors cleared by the `default` binding. */
export const AMBIENT_PROFILE_ENV = Object.freeze([OMP_PROFILE_ENV, ...HERMES_PROFILE_ENV])

const REDACTED = '<redacted>'

/** Path flavour for a defensive absolute-path check inside `bindingEnv`. */
function pathApiFor(platform) {
  return platform === 'win32' ? win32 : posix
}

function requireAbsolute(value, api) {
  if (typeof value !== 'string' || value.trim() === '' || !api.isAbsolute(value)) {
    throw new TypeError('account binding path must be absolute')
  }
  return value
}

/**
 * Resolve the environment contribution of one account binding.
 *
 * - `grokHome`: sets `GROK_HOME` and clears ambient API-key variables, unless
 *   the row is an explicit API-key account (`authType: 'api_key'`).
 * - `codexHome`: sets `CODEX_HOME`.
 * - `ompCredential`: clears ambient `OMP_PROFILE` and returns the explicit
 *   `--profile <name>` argv prefix when the binding carries a profile.
 * - `hermesCredential`: clears ambient Hermes home/profile selectors and returns
 *   the explicit `-p <name>` argv prefix when the binding carries a profile.
 * - `default`: adds nothing but clears the ambient per-account profile
 *   selectors so the host's single sign-in cannot inherit another account.
 *
 * The caller merges `env` after its normal base env, deletes every name in
 * `clear`, and prepends `args` to the CLI argv.
 *
 * @param {import('./types.js').AccountBinding|undefined} binding
 * @param {{platform?: string, provider?: string, authType?: string, apiKey?: boolean}} [options]
 * @returns {import('./types.js').BindingEnv}
 */
export function bindingEnv(binding, options = {}) {
  const env = {}
  const clear = []
  const args = []
  if (!binding || typeof binding !== 'object') return { env, clear, args }
  const platform = options.platform ?? process.platform
  const api = pathApiFor(platform)
  if (options.provider !== undefined) {
    if (!isProviderId(options.provider)) throw new TypeError('unknown account provider')
    if (!PROVIDERS[options.provider].bindingKinds.includes(binding.kind)) {
      throw new TypeError('account binding does not match provider')
    }
  }
  switch (binding.kind) {
    case 'grokHome': {
      env.GROK_HOME = requireAbsolute(binding.grokHome, api)
      const apiKey = options.authType === 'api_key' || options.apiKey === true || binding.apiKey === true
      if (!apiKey) clear.push(...GROK_API_KEY_ENV)
      break
    }
    case 'codexHome':
      env.CODEX_HOME = requireAbsolute(binding.codexHome, api)
      break
    case 'ompCredential':
      clear.push(OMP_PROFILE_ENV)
      if (typeof binding.profile === 'string' && binding.profile !== '') args.push('--profile', binding.profile)
      break
    case 'hermesCredential':
      clear.push(...HERMES_PROFILE_ENV)
      if (typeof binding.profile === 'string' && binding.profile !== '') args.push('-p', binding.profile)
      break
    case 'default':
      clear.push(...AMBIENT_PROFILE_ENV)
      break
    case 'opencodeCredential':
      break
    default:
      // Unknown bindings are dropped by the registry; a stray one is a no-op
      // rather than an inherited-env change or an argv injection.
      break
  }
  return { env, clear: [...new Set(clear)], args }
}

// Ordered so a value is scrubbed before a broader assignment rule can leave
// part of it behind (for example `Authorization: Bearer <jwt>`).
const REDACTION_RULES = [
  // ANSI escapes from a CLI that colours status output.
  [/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, ''],
  [/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ''],
  // Double-quoted JSON fields whose value is a secret. The value pattern
  // consumes escaped quotes, so a trailing `\" leaked` cannot survive.
  // `value` covers OpenCode's `/api/credential` payload.
  [
    /("(?:api[_-]?key|key|token|access_token|refresh_token|client[_-]?secret|secret|password|credential|value)"\s*:\s*)"(?:\\.|[^"\\])*"/gi,
    `$1"${REDACTED}"`,
  ],
  // The same shape with single quotes (Python/CLI dicts).
  [
    /('(?:api[_-]?key|key|token|access_token|refresh_token|client[_-]?secret|secret|password|credential|value)'\s*:\s*)'(?:\\.|[^'\\])*'/gi,
    `$1'${REDACTED}'`,
  ],
  // Header-shaped values.
  [/\b(?:proxy-)?authorization\s*[:=]\s*(?:basic|bearer)?\s*\S+/gi, `authorization ${REDACTED}`],
  [/\b(?:basic|bearer)\s+[A-Za-z0-9+/=._~-]+/gi, REDACTED],
  // Well-known token prefixes and JWT triples.
  [/\bsk-[A-Za-z0-9_-]{6,}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, REDACTED],
  // `XAI_API_KEY=...`, `refresh_token: ...`, `password=...`.
  [/\b[A-Za-z0-9_]*(?:API_KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Za-z0-9_]*\s*[:=]\s*\S+/gi, REDACTED],
  [/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd)\s*[:=]\s*\S+/gi, REDACTED],
  [/\bserver password\s+\S+/gi, `server password ${REDACTED}`],
  // Space-form device/token/password values (`device token ABC123 shown`).
  // Requiring a digit keeps ordinary prose from being swallowed.
  [
    /\b(?:device\s+)?(?:token|password|passwd|secret|api[_-]?key)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{4,}\b/gi,
    REDACTED,
  ],
  // Hyphenated device codes.
  [/\b[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){1,2}\b/g, REDACTED],
]

/**
 * Identity PII is not needed in an error or warning line. Primary display
 * labels are the documented exception: an OMP account label *is* the account
 * email, so `keepEmails` skips this rule while still applying every
 * secret-shaped rule above.
 */
const EMAIL_REDACTION_RULE = [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>']

/**
 * Scrub one error/warning/detail line. Removes ANSI noise, bearer/basic
 * headers, `sk-`/JWT tokens, `KEY=value` assignments, server passwords and
 * (unless `keepEmails` is set) email addresses; collapses whitespace and caps
 * the result.
 *
 * @param {unknown} value
 * @param {{maxLength?: number, keepEmails?: boolean}} [options]
 * @returns {string}
 */
export function redactAccountText(value, options = {}) {
  const maxLength = Number.isSafeInteger(options.maxLength) && options.maxLength > 0 ? options.maxLength : 300
  if (value === undefined || value === null) return ''
  let text = String(value)
  for (const [pattern, replacement] of REDACTION_RULES) text = text.replace(pattern, replacement)
  if (options.keepEmails !== true) text = text.replace(...EMAIL_REDACTION_RULE)
  text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  return text.length > maxLength ? text.slice(0, maxLength) : text
}

/**
 * Display labels are the one documented place an operator-entered email may
 * remain, but they are still user text: secret-shaped values and ANSI escapes
 * are scrubbed before the string reaches any consumer.
 */
function cleanLabel(value) {
  if (typeof value !== 'string') return undefined
  const text = redactAccountText(value, {
    keepEmails: true,
    maxLength: MAX_LABEL_LENGTH,
  })
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (text === '') return undefined
  return text.length > MAX_LABEL_LENGTH ? text.slice(0, MAX_LABEL_LENGTH) : text
}

function cleanIdentityText(value) {
  if (typeof value !== 'string') return undefined
  const text = redactAccountText(value, { keepEmails: true, maxLength: 200 })
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
  return text === '' ? undefined : text.slice(0, 200)
}

/** Identity allowlist: no user id, no token, no raw account object. */
function projectIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const identity = {}
  const email = cleanIdentityText(value.email)
  if (email) identity.email = email
  const planType = cleanIdentityText(value.planType)
  if (planType) identity.planType = planType
  const workspaceName = cleanIdentityText(value.workspaceName)
  if (workspaceName) identity.workspaceName = workspaceName
  const principalType = cleanIdentityText(value.principalType)
  if (principalType) identity.principalType = principalType
  return Object.keys(identity).length > 0 ? identity : undefined
}

/**
 * Sanitized display label for a public row. Exposed so the final projection
 * (`public-view.js`) uses the same scrubber without importing adapter
 * internals.
 *
 * @param {unknown} value
 * @returns {string|undefined}
 */
export function projectAccountLabel(value) {
  return cleanLabel(value)
}

/**
 * Four-field display identity allowlist (email/plan/workspace/principal).
 * Host-only by contract; callers must omit it for a remote projection.
 *
 * @param {unknown} value
 * @returns {{email?: string, planType?: string, workspaceName?: string, principalType?: string}|undefined}
 */
export function projectAccountIdentity(value) {
  return projectIdentity(value)
}

/** Exact secret-named quota keys, plus camel/snake token/secret suffixes. */
const QUOTA_SECRET_KEYS = new Set([
  'value',
  'key',
  'token',
  'secret',
  'password',
  'passwd',
  'credential',
  'apikey',
  'access',
  'refresh',
  'authorization',
  'cookie',
  'refreshtoken',
  'accesstoken',
  'clientsecret',
  'authtoken',
])

function isQuotaSecretKey(key) {
  const normalized = String(key).replace(/[_-]/g, '').toLowerCase()
  if (QUOTA_SECRET_KEYS.has(normalized)) return true
  // `inputTokens`/`tokensUsed`/`accessTier`/`refreshedAt` all survive; only
  // names that literally end in a secret noun are dropped.
  return /(?:token|secret|password|credential)$/.test(normalized)
}

/** Bounded, secret-free copy of adapter-supplied quota data. */
function projectQuota(value, depth = 0) {
  if (depth > 4) return undefined
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') return redactAccountText(value, { maxLength: 200 })
  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map((entry) => projectQuota(entry, depth + 1))
      .filter((entry) => entry !== undefined)
  }
  if (!value || typeof value !== 'object') return undefined
  const projected = {}
  for (const [key, child] of Object.entries(value)) {
    if (isQuotaSecretKey(key)) continue
    const next = projectQuota(child, depth + 1)
    if (next !== undefined) projected[key] = next
  }
  return Object.keys(projected).length > 0 ? projected : undefined
}

/**
 * Build the only account row shape allowed to cross to the dashboard. The
 * output has no home path, credential id, profile key or raw CLI output; even
 * a binding object with extra secret fields projects to `bindingKind` alone.
 *
 * @param {object} account normalized or adapter-supplied account row
 * @param {{
 *   selected?: boolean,
 *   status?: string,
 *   statusDetail?: string,
 *   identity?: object,
 *   quota?: object,
 *   activeScope?: string,
 *   inUseBySessions?: number,
 *   readOnlyReason?: string,
 *   remote?: boolean,
 * }} [extra]
 * @returns {import('./types.js').AccountView|undefined}
 */
export function projectAccountView(account, extra = {}) {
  if (!account || typeof account !== 'object' || Array.isArray(account)) return undefined
  const provider = isProviderId(account.provider) ? account.provider : undefined
  if (!provider) return undefined
  const id = typeof account.id === 'string' ? account.id.trim() : ''
  if (id === '' || id.length > 200 || !id.startsWith(`${provider}:`)) return undefined
  const label = cleanLabel(account.label) ?? id
  const bindingKind = BINDING_KINDS.includes(account.binding?.kind) ? account.binding.kind : 'unknown'
  const status = ACCOUNT_STATUS.includes(extra.status)
    ? extra.status
    : ACCOUNT_STATUS.includes(account.status)
      ? account.status
      : 'unknown'
  const activeScope = ACTIVE_SCOPES.includes(extra.activeScope)
    ? extra.activeScope
    : PROVIDERS[provider].activeScope ?? 'none'
  // Identity is host-only by contract; a remote projection must omit it.
  const identity = extra.remote === true ? undefined : projectIdentity(extra.identity ?? account.identity)
  const quota = projectQuota(extra.quota ?? account.quota)
  const statusDetail = redactAccountText(extra.statusDetail ?? account.statusDetail)
  const readOnlyReason = redactAccountText(extra.readOnlyReason)
  const inUse = Number.isSafeInteger(extra.inUseBySessions) && extra.inUseBySessions > 0 ? extra.inUseBySessions : 0

  const view = {
    id,
    provider,
    label,
    authType: AUTH_TYPES.includes(account.authType) ? account.authType : 'unknown',
    status,
  }
  if (statusDetail !== '') view.statusDetail = statusDetail
  if (identity) view.identity = identity
  if (quota) view.quota = quota
  view.bindingKind = bindingKind
  view.activeScope = activeScope
  view.selected = extra.selected === true
  view.inUseBySessions = inUse
  if (readOnlyReason !== '') view.readOnlyReason = readOnlyReason
  return view
}
