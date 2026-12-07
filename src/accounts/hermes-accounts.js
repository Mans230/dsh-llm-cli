/**
 * Read-only Hermes account adapter.
 *
 * Hermes stores provider credentials in a per-profile credential pool and the
 * only secret-free, per-entry view is the human `hermes auth list` text. This
 * adapter runs that one command (with an optional `-p <profile>` prefix),
 * parses the documented block grammar defensively, and never reads `auth.json`,
 * `.env`, a token file or any other credential store.
 *
 * The transient `\u2190` marker in `auth list` is a "next up" peek, not a persisted
 * active account; rows expose it as `nextUp` and never as "Active". Mutations
 * (add/use/remove/re-auth/delete-data) are deliberately unsupported in this
 * slice and return `NOT_SUPPORTED`; no add/remove/priority/logout command is
 * ever spawned.
 *
 * The injected `runCapture` uses the host's existing signature:
 * `(route, args, { env, signal, timeoutMs })` resolving to
 * `{ code, stdout, stderr }`. Passing `signal` is what lets the runner kill the
 * child process on timeout or caller cancellation.
 */
import { HERMES_PROFILE_ENV, projectAccountView, redactAccountText } from './adapter.js'
import { ACCOUNT_STATUS, ERROR_CODES, PROVIDERS, TIMEOUT_MS } from './types.js'

export const HERMES_PROVIDER = 'hermes'
export const HERMES_LIST_ARGS = Object.freeze(['auth', 'list'])

const READ_ONLY_REASON = 'Hermes account changes are not supported by this read-only adapter'
const PROFILE_ENV_NAME = 'HERMES_PROFILE'
const MAX_OUTPUT_BYTES = 512 * 1024
const MAX_PROFILE_LENGTH = 200
const MAX_SOURCE_LENGTH = 200

/**
 * The DSH registry's `AccountSource` is not the Hermes pool source. Every row
 * this adapter reads from `auth list` is discovered by DSH, even when Hermes
 * itself seeded it from `.env` or the user added it manually inside Hermes.
 * Keep the raw Hermes value in `poolSource` and persist this value in
 * `AccountRow.source` if a caller promotes a display row into the registry.
 */
const REGISTRY_SOURCE = 'discovered'

/** Internal status forms documented by Hermes research §2.1. */
const FORM = Object.freeze({
  ready: 'ready',
  rateLimited: 'rate-limited',
  authFailed: 'auth-failed',
  signedOut: 'signed-out',
})

const STATUS_VALUES = new Set(ACCOUNT_STATUS)

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Strip terminal colour/OSC noise so a coloured list still parses. */
function stripAnsi(value) {
  return String(value ?? '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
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

function cleanLabel(value) {
  return cleanText(value, 200)
}

function parseChanged() {
  const error = new Error('Hermes auth list output changed')
  error.code = ERROR_CODES.PARSE_CHANGED
  return error
}

/**
 * A profile is a single argv value, so the only unsafe forms are a leading
 * dash (flag injection), a control character or an over-long name. It is never
 * interpolated into a shell string.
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
 * Read one environment variable case-insensitively on Windows, matching the
 * way the child environment is scrubbed.
 */
function envValueFor(env, name, platform) {
  const wanted = platform === 'win32' ? name.toUpperCase() : name
  for (const key of Object.keys(env)) {
    const candidate = platform === 'win32' ? key.toUpperCase() : key
    if (candidate === wanted) return env[key]
  }
  return undefined
}

/**
 * A valid ambient `HERMES_PROFILE` is the last-resort profile fallback when
 * neither the route nor the factory names one. An invalid ambient value is
 * ignored (and still removed from the child environment) rather than becoming
 * an argv flag.
 */
function ambientProfileFrom(env, platform) {
  return normalizeProfile(envValueFor(env, PROFILE_ENV_NAME, platform))
}

/** The route profile wins over the factory default, exactly once. */
function profileFrom(route, fallback) {
  if (isPlainObject(route) && typeof route.profile === 'string' && route.profile.trim() !== '') {
    return normalizeProfile(route.profile)
  }
  return normalizeProfile(fallback)
}

/**
 * A clean probe environment: the injected base env is copied, every ambient
 * Hermes install/profile selector is removed, and Python's stdio encoding is
 * forced to UTF-8 because Hermes prints `\u2190`.
 *
 * The cleared names are exactly `bindingEnv`'s `HERMES_PROFILE_ENV` table
 * (`HERMES_HOME`, `HERMES_PROFILE`, `HERMES_CONFIG`, `HERMES_CONFIG_DIR`).
 * `bindingEnv` deliberately clears `HERMES_HOME` for a `hermesCredential`
 * binding, so a spawn runs against the default install root plus the explicit
 * `-p <profile>`. The probe clears the same names to guarantee it reads the
 * root a spawn would use; an inherited custom `HERMES_HOME` is an install-level
 * selection that the account model does not own.
 */
function probeEnvFor(baseEnv, platform) {
  const env = { ...(baseEnv ?? {}) }
  const cleared = new Set(HERMES_PROFILE_ENV)
  for (const key of Object.keys(env)) {
    const name = platform === 'win32' ? key.toUpperCase() : key
    if (cleared.has(name)) delete env[key]
  }
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONUTF8 = '1'
  env.PYTHONLEGACYWINDOWSSTDIO = '0'
  return env
}

/** A CLI JSON/string capture may be the text itself or a process result. */
function stdoutOf(result) {
  if (typeof result === 'string') return result
  if (Buffer.isBuffer(result)) return result.toString('utf8')
  if (result instanceof Uint8Array) return Buffer.from(result).toString('utf8')
  if (!isPlainObject(result)) throw parseChanged()
  const stdout = result.stdout ?? result.output ?? result.text
  if (typeof stdout === 'string') return stdout
  if (Buffer.isBuffer(stdout)) return stdout.toString('utf8')
  if (stdout instanceof Uint8Array) return Buffer.from(stdout).toString('utf8')
  if (stdout === undefined || stdout === null) return ''
  throw parseChanged()
}

/** stderr is diagnostic only; it is never used as a row source. */
function stderrOf(result) {
  if (!isPlainObject(result)) return ''
  const stderr = result.stderr
  if (typeof stderr === 'string') return stderr
  if (Buffer.isBuffer(stderr)) return stderr.toString('utf8')
  if (stderr instanceof Uint8Array) return Buffer.from(stderr).toString('utf8')
  return ''
}

/** A bounded, redacted stderr/repair line for a failed CLI exit. */
function repairLineOf(result) {
  return redactAccountText(stderrOf(result), { maxLength: 300 })
}

/** The user-facing failure copy for a non-zero (or malformed) exit. */
function exitFailureOf(result) {
  const repair = repairLineOf(result)
  return repair === '' ? 'Hermes auth list failed' : `Hermes auth list failed: ${repair}`
}

/**
 * A process result with an explicit `code` must have a real exit status.
 * `null` is the runner's "killed" signal (normally its own timeout); a
 * non-null, non-integer code is a malformed capture.
 *
 * @returns {number|null|undefined}
 */
function exitCodeOf(result) {
  if (!isPlainObject(result)) return 0
  if (!Object.hasOwn(result, 'code')) return 0
  if (Number.isInteger(result.code)) return result.code
  return result.code === null ? null : undefined
}

/** Map the CLI's auth_type token onto the S0 `AUTH_TYPES` vocabulary. */
function authTypeOf(token) {
  const normalized = String(token ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
  if (normalized === 'apikey' || normalized === 'key') return 'api_key'
  if (normalized === 'oauth' || normalized === 'oauth2') return 'oauth'
  if (normalized === 'env' || normalized === 'environment') return 'env'
  // `external_process` and provider-plugin values are authenticated but not a
  // key/OAuth credential this adapter can classify. Keep them unknown.
  return 'unknown'
}

/** A stable, display-safe source class. The raw source is kept in poolSource. */
function sourceKindOf(source) {
  if (/^env:/i.test(source)) return 'env'
  if (/^config:/i.test(source)) return 'config'
  // `manual:hermes_pkce` is a Hermes-owned OAuth PKCE source. Check it before
  // the generic `manual:` prefix so the PKCE origin is not flattened to manual.
  if (/^(?:manual:)?(?:hermes_)?pkce\b/i.test(source)) return 'pkce'
  if (/^(?:claude_code|borrowed|external)/i.test(source)) return 'external'
  if (/^(?:device_code|oauth)/i.test(source)) return 'oauth'
  if (/^manual(?::|$)/i.test(source)) return 'manual'
  return 'unknown'
}

/**
 * Classify only the four documented per-entry status forms. An unknown form is
 * a parse change, never `unknown`/`signed-out` by heuristic.
 */
function statusFormOf(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value === '' || /^ready$/i.test(value)) return FORM.ready
  if (/^rate-limited\b/i.test(value)) {
    if (!/\bleft\b/i.test(value)) throw parseChanged()
    return FORM.rateLimited
  }
  if (/^auth failed\b/i.test(value)) {
    if (!/\bre-?auth\b/i.test(value)) throw parseChanged()
    return FORM.authFailed
  }
  if (/^signed[ -]out\b/i.test(value)) return FORM.signedOut
  throw parseChanged()
}

/** Project the internal form onto the S0 `ACCOUNT_STATUS` enum. */
function accountStatusOf(form, authType) {
  switch (form) {
    case FORM.ready:
      return authType === 'api_key' || authType === 'env' ? 'api-key' : 'signed-in'
    case FORM.rateLimited:
      return 'limited'
    case FORM.authFailed:
      // The credential is no longer usable until it is re-authenticated.
      return 'expired'
    case FORM.signedOut:
      return 'signed-out'
    default:
      return 'unknown'
  }
}

function statusDetailOf(form, text) {
  switch (form) {
    case FORM.ready:
      return 'Ready'
    case FORM.rateLimited: {
      // Extract only the documented `(42m 3s left)` duration, never arbitrary
      // provider text that could contain a credential fragment.
      const duration = /(\d+\s*[smhd](?:\s*\d+\s*[smhd])*)\s+left/i.exec(String(text ?? ''))
      return duration ? `Rate limited; ${duration[1]} left` : 'Rate limited; window resets soon'
    }
    case FORM.authFailed:
      return 'Auth failed; re-auth may be required'
    case FORM.signedOut:
      return 'Signed out; sign in again'
    default:
      return 'Unknown credential status'
  }
}

/**
 * Parse the body of one `#<index>` row (everything after the index). The
 * trailing `←` marker is not part of the body grammar: it is stripped by
 * `parseRow` only when the remaining text still parses. A label that itself
 * ends in `\u2190` is therefore preserved instead of being mistaken for the
 * next-up hint.
 */
function parseRowBody(body, providerId) {
  const pair = /(?:^|\s)id=([0-9a-fA-F]{6})\s+priority=([0-9]+)(?=\s|$)/g
  let match
  let last
  while ((match = pair.exec(body)) !== null) last = match
  if (!last) throw parseChanged()

  const entryId = last[1].toLowerCase()
  const priority = Number(last[2])
  if (!Number.isSafeInteger(priority) || priority < 0) throw parseChanged()

  const prefix = body.slice(0, last.index).trim()
  const suffix = body.slice(last.index + last[0].length).trim()
  if (prefix === '' || suffix === '') throw parseChanged()

  const labelAndType = /^(.*?)\s+([^\s]+)\s*$/s.exec(prefix)
  if (!labelAndType) throw parseChanged()
  const label = cleanLabel(redactAccountText(labelAndType[1], { maxLength: 200 }))
  if (!label) throw parseChanged()
  const authType = authTypeOf(labelAndType[2])

  const sourceAndStatus = /^(\S+)(?:\s+(.*))?$/s.exec(suffix)
  if (!sourceAndStatus) throw parseChanged()
  const sourceRaw = sourceAndStatus[1]
  const poolSource = redactAccountText(sourceRaw, { maxLength: MAX_SOURCE_LENGTH })
  if (poolSource === '') throw parseChanged()
  const form = statusFormOf(sourceAndStatus[2] ?? '')

  return {
    providerId,
    entryId,
    index: 0,
    label,
    authType,
    priority,
    poolSource,
    sourceKind: sourceKindOf(sourceRaw),
    state: form,
    status: accountStatusOf(form, authType),
    statusDetail: statusDetailOf(form, sourceAndStatus[2] ?? ''),
    nextUp: false,
  }
}

/**
 * Parse one `#<index> ...` row. Labels may contain spaces, so the id/priority
 * pair is anchored (taking the last match) and the auth type is the final token
 * before `id=`.
 *
 * A trailing `←` is the CLI's next-up peek. It is accepted only when the body
 * is still a complete row after removal; otherwise the arrow belongs to the
 * label/source text and the row is parsed verbatim with `nextUp: false`.
 */
function parseRow(line, providerId) {
  const rowMatch = /^#([0-9]+)\s+(.*)$/.exec(line)
  if (!rowMatch) throw parseChanged()
  const index = Number(rowMatch[1])
  if (!Number.isSafeInteger(index) || index <= 0) throw parseChanged()

  const body = rowMatch[2].trimEnd()
  const marker = /\s*\u2190\s*$/u
  if (marker.test(body)) {
    const withoutMarker = body.replace(marker, '').trimEnd()
    try {
      const parsed = parseRowBody(withoutMarker, providerId)
      return { ...parsed, index, nextUp: true }
    } catch (error) {
      if (error?.code !== ERROR_CODES.PARSE_CHANGED) throw error
      // The arrow is text (for example a label ending in `←`), not the marker.
    }
  }
  return { ...parseRowBody(body, providerId), index }
}

/**
 * Parse `hermes auth list` text. A block header declares its row count and a
 * mismatch, malformed row, duplicate entry id or header-like line fails closed
 * as `PARSE_CHANGED`. Notice lines (`note: ...`) are ignored; no row is ever
 * synthesized from a header, config or the environment.
 */
export function parseHermesAuthList(input) {
  const text = stripAnsi(input).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (text.length > MAX_OUTPUT_BYTES) throw parseChanged()
  const lines = text.split('\n')

  const rows = []
  const seen = new Set()
  let providerId
  let expected
  let counted = 0
  let inBlock = false

  const finishBlock = () => {
    if (!inBlock) return
    if (expected !== undefined && counted !== expected) throw parseChanged()
    inBlock = false
    providerId = undefined
    expected = undefined
    counted = 0
  }

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line === '') continue
    if (/^note:/i.test(line)) continue

    const header = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s+\((\d+)\s+credentials?\):$/i.exec(line)
    if (header) {
      finishBlock()
      providerId = header[1]
      if (providerId.length > 100) throw parseChanged()
      expected = Number(header[2])
      if (!Number.isSafeInteger(expected) || expected < 0 || expected > 10_000) throw parseChanged()
      inBlock = true
      counted = 0
      continue
    }

    if (/^#\s*\d+/.test(line)) {
      if (!providerId) throw parseChanged()
      const row = parseRow(line, providerId)
      const id = `${HERMES_PROVIDER}:${row.providerId}:${row.entryId}`
      if (seen.has(id)) throw parseChanged()
      seen.add(id)
      rows.push(row)
      counted += 1
      continue
    }

    // A header-shaped line with a changed count/colon is not notice text.
    if (/^[A-Za-z0-9][A-Za-z0-9_.-]*\s+\(/.test(line)) throw parseChanged()
    // An unrecognized data-shaped line (an id/priority/count that did not match
    // the block grammar) is a parse change, not an empty pool.
    if (/\bid=[A-Za-z0-9]|\bpriority=\d|credentials?:/i.test(line)) throw parseChanged()
    // An indented row-looking line that failed the row grammar is a change, as
    // is any other unexpected indented line inside a declared credential block.
    if (/^\s*#/.test(rawLine) || (inBlock && /^\s+/.test(rawLine))) throw parseChanged()
  }
  finishBlock()
  return rows
}

/** Registry rows, whether the caller passed an array or a registry object. */
function registryRows(accounts) {
  if (Array.isArray(accounts)) return accounts
  if (accounts && typeof accounts.list === 'function') {
    try {
      const rows = accounts.list(HERMES_PROVIDER)
      return Array.isArray(rows) ? rows : []
    } catch {
      return []
    }
  }
  if (isPlainObject(accounts) && Array.isArray(accounts.accounts)) return accounts.accounts
  return []
}

function registryRowFor(id, accounts) {
  const target = typeof id === 'string' ? id.trim() : ''
  if (target === '') return undefined
  return registryRows(accounts).find((row) => isPlainObject(row) && row.id === target)
}

/**
 * A registry selection names a persisted row (`hermes:work`), while this
 * adapter's rows use the synthesized `<provider>:<entryId>` id. Resolve the
 * former through its `hermesCredential` binding so selection still marks the
 * right pool entry in both the list and the status envelope. An already-stable
 * id passes through unchanged.
 */
function resolveSelectionId(raw, accounts) {
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (id === '') return undefined
  for (const row of registryRows(accounts)) {
    if (!isPlainObject(row) || row.id !== id) continue
    const binding = row.binding
    if (binding?.kind !== 'hermesCredential') break
    const providerId = typeof binding.providerId === 'string' ? binding.providerId : ''
    const entryId = typeof binding.entryId === 'string' ? binding.entryId.toLowerCase() : ''
    if (
      providerId.length > 0 &&
      providerId.length <= 100 &&
      /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(providerId) &&
      /^[0-9a-f]{6}$/.test(entryId)
    ) {
      return `${HERMES_PROVIDER}:${providerId}:${entryId}`
    }
    break
  }
  return id
}

/** Resolve the registry/host selection with the same precedence as the others. */
function selectedIdFrom({ route, accounts, selection }) {
  const raw = selectedRawFrom({ route, accounts, selection })
  return resolveSelectionId(raw, accounts)
}

function selectedRawFrom({ route, accounts, selection }) {
  if (typeof selection === 'string') return selection
  if (isPlainObject(selection) && typeof selection[HERMES_PROVIDER] === 'string') {
    return selection[HERMES_PROVIDER]
  }
  if (accounts && typeof accounts.selection === 'function') {
    try {
      return accounts.selection(HERMES_PROVIDER)
    } catch {
      return undefined
    }
  }
  if (isPlainObject(accounts) && isPlainObject(accounts.selection)) {
    const value = accounts.selection[HERMES_PROVIDER]
    if (typeof value === 'string') return value
  }
  if (typeof route?.selectedAccountId === 'string') return route.selectedAccountId
  if (typeof route?.accountId === 'string') return route.accountId
  return undefined
}

/** One row per pooled credential; the id is provider-prefixed and stable. */
function rowView(row, profile, selected) {
  const id = `${HERMES_PROVIDER}:${row.providerId}:${row.entryId}`
  const binding = {
    kind: 'hermesCredential',
    providerId: row.providerId,
    entryId: row.entryId,
    profile: profile ?? null,
  }
  const view = projectAccountView(
    {
      id,
      provider: HERMES_PROVIDER,
      label: row.label,
      authType: row.authType,
      status: row.status,
      binding,
    },
    {
      selected: selected === true,
      status: row.status,
      statusDetail: row.statusDetail,
      activeScope: PROVIDERS.hermes.activeScope,
      inUseBySessions: 0,
      readOnlyReason: READ_ONLY_REASON,
    },
  )
  if (!view) throw parseChanged()
  return {
    ...view,
    index: row.index,
    providerId: row.providerId,
    entryId: row.entryId,
    priority: row.priority,
    poolSource: row.poolSource,
    sourceKind: row.sourceKind,
    registrySource: REGISTRY_SOURCE,
    state: row.state,
    nextUp: row.nextUp === true,
    binding,
  }
}

function groupRows(rows) {
  const groups = []
  const byProvider = new Map()
  for (const row of rows) {
    let group = byProvider.get(row.providerId)
    if (!group) {
      group = { providerId: row.providerId, name: row.providerId, accounts: [] }
      byProvider.set(row.providerId, group)
      groups.push(group)
    }
    group.accounts.push(row)
  }
  return groups
}

function errorResult(code, message, checkedAt) {
  const detail = redactAccountText(message)
  return {
    provider: HERMES_PROVIDER,
    status: 'error',
    accounts: [],
    groups: [],
    warnings: detail === '' ? [] : [detail],
    errors: [{ code }],
    checkedAt,
    code,
    error: { code, message: detail },
  }
}

function listInput(input, extra) {
  if (isPlainObject(input) && (
    Object.hasOwn(input, 'route') ||
    Object.hasOwn(input, 'accounts') ||
    Object.hasOwn(input, 'signal') ||
    Object.hasOwn(input, 'selection')
  )) {
    return { ...(isPlainObject(extra) ? extra : {}), ...input }
  }
  return { ...(isPlainObject(extra) ? extra : {}), route: input }
}

function statusInput(input, extra) {
  if (isPlainObject(input) && (
    Object.hasOwn(input, 'route') ||
    Object.hasOwn(input, 'account') ||
    Object.hasOwn(input, 'accounts')
  )) {
    return { ...(isPlainObject(extra) ? extra : {}), ...input }
  }
  if (isPlainObject(input) && Object.hasOwn(input, 'accountId')) {
    return { ...(isPlainObject(extra) ? extra : {}), ...input }
  }
  if (isPlainObject(input) && (
    Object.hasOwn(input, 'id') ||
    Object.hasOwn(input, 'entryId') ||
    Object.hasOwn(input, 'providerId') ||
    Object.hasOwn(input, 'binding')
  )) {
    return { ...(isPlainObject(extra) ? extra : {}), account: input }
  }
  if (typeof input === 'string') return { ...(isPlainObject(extra) ? extra : {}), accountId: input }
  if (typeof extra === 'string') return { route: input, accountId: extra }
  return { ...(isPlainObject(extra) ? extra : {}), route: input }
}

function addressFromString(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return { invalid: true }
  const full = /^hermes:([A-Za-z0-9][A-Za-z0-9_.-]*):([0-9a-fA-F]{6})$/.exec(text)
  if (full && full[1].length <= 100) {
    return { providerId: full[1], entryId: full[2].toLowerCase() }
  }
  // A bare entry id is still an id, not an index or a label.
  if (/^[0-9a-fA-F]{6}$/.test(text)) return { entryId: text.toLowerCase() }
  return { invalid: true }
}

/**
 * Resolve only id-shaped addresses. A numeric index, a label, a priority or a
 * display name is deliberately invalid and never reaches the CLI.
 */
function addressOf(value) {
  if (typeof value === 'string') return addressFromString(value)
  if (!isPlainObject(value)) return { invalid: true }

  let providerId
  let entryId
  let profile
  let profileSpecified = false
  const binding = isPlainObject(value.binding) ? value.binding : undefined
  if (binding?.kind === 'hermesCredential') {
    providerId = binding.providerId
    entryId = binding.entryId
    profile = binding.profile
    // `profile: null` is the explicit root store, which is not the same as a
    // row that never named a profile (an unspecified route/factory scope wins).
    profileSpecified = Object.hasOwn(binding, 'profile') && binding.profile !== undefined
  } else if (value.providerId !== undefined || value.entryId !== undefined) {
    providerId = value.providerId
    entryId = value.entryId
    profile = value.profile
    profileSpecified = value.profile !== undefined
    if ((providerId === undefined || entryId === undefined) && typeof value.id === 'string') {
      const parsed = addressFromString(value.id)
      if (!parsed.invalid) {
        if (providerId === undefined) providerId = parsed.providerId
        if (entryId === undefined) entryId = parsed.entryId
      }
    }
  } else if (typeof value.id === 'string') {
    const parsed = addressFromString(value.id)
    if (parsed.invalid) return parsed
    providerId = parsed.providerId
    entryId = parsed.entryId
    profile = value.profile
    profileSpecified = value.profile !== undefined
  } else if (typeof value.accountId === 'string') {
    const parsed = addressFromString(value.accountId)
    if (parsed.invalid) return parsed
    providerId = parsed.providerId
    entryId = parsed.entryId
    profile = value.profile
    profileSpecified = value.profile !== undefined
  } else {
    return { invalid: true }
  }

  if (providerId !== undefined && (
    typeof providerId !== 'string' ||
    providerId.length > 100 ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(providerId)
  )) {
    return { invalid: true }
  }
  if (typeof entryId !== 'string' || !/^[0-9a-fA-F]{6}$/.test(entryId)) return { invalid: true }
  return {
    providerId: providerId === undefined ? undefined : providerId,
    entryId: entryId.toLowerCase(),
    profile,
    profileSpecified,
  }
}

/**
 * Create a read-only Hermes adapter on the S0 account contract.
 *
 * @param {{
 *   runCapture?: (route: object|string|undefined, args: string[], options: object) => Promise<object|string>|object|string,
 *   env?: Record<string, string|undefined>,
 *   profile?: string,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} [options]
 */
export function createHermesAccounts({
  runCapture,
  env = process.env,
  profile,
  timeoutMs = TIMEOUT_MS.list,
  now = Date.now,
} = {}) {
  const runner = typeof runCapture === 'function' ? runCapture : undefined
  const baseEnv = isPlainObject(env) ? env : {}
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : TIMEOUT_MS.list
  const platform = process.platform
  const factoryProfile = normalizeProfile(profile)
  if (factoryProfile.invalid) throw new TypeError('Hermes profile must be a non-empty, non-flag string')
  // Precedence: route profile > factory profile > valid ambient HERMES_PROFILE
  // > the CLI's root profile. An invalid ambient value is ignored; it is still
  // removed from the child env and never becomes an argv flag.
  const ambientProfile = ambientProfileFrom(baseEnv, platform)
  const fallbackProfile = factoryProfile.profile
    ?? (ambientProfile.invalid ? undefined : ambientProfile.profile)
  const probeEnv = probeEnvFor(baseEnv, platform)
  const clock = typeof now === 'function' ? now : Date.now

  /**
   * The host's `runCapture` prepends `route.profile` itself through
   * `spawnCommand`. This adapter owns the explicit `-p` argument, so strip the
   * route copy before handing it to the injected runner; otherwise a real host
   * would see `-p work -p work auth list`.
   */
  function runnerRouteFor(route) {
    if (!isPlainObject(route) || !Object.hasOwn(route, 'profile')) return route
    const copy = { ...route }
    delete copy.profile
    return copy
  }

  /** Run one `auth list` with a hard wall clock and caller cancellation. */
  async function runAuthList(route, profileValue, providerId, signal) {
    if (!runner) return { kind: 'error', code: ERROR_CODES.CLI_MISSING }
    if (signal?.aborted) return { kind: 'cancelled' }

    const args = []
    if (profileValue) args.push('-p', profileValue)
    args.push(...HERMES_LIST_ARGS)
    if (providerId) args.push(providerId)
    const runnerRoute = runnerRouteFor(route)

    const controller = new AbortController()
    const CANCELLED = Symbol('cancelled')
    const TIMEOUT = Symbol('timeout')
    let timedOut = false
    let cancelled = false
    let interruptResolve
    const interrupt = new Promise((resolve) => {
      interruptResolve = resolve
    })
    const onAbort = () => {
      cancelled = true
      controller.abort()
      // A runner that ignores its child signal must not keep the call pending.
      interruptResolve(CANCELLED)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    let timer
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        interruptResolve(TIMEOUT)
      }, limit)
    })
    const work = Promise.resolve().then(() =>
      runner(runnerRoute, args, {
        env: probeEnv,
        signal: controller.signal,
        timeoutMs: limit,
      }),
    )
    // If the runner ignores the signal and settles after the race, its rejection
    // must not become an unhandled rejection.
    work.catch(() => {})

    try {
      const result = await Promise.race([work, interrupt, timeoutPromise])
      // Cancellation wins even when a timeout and an abort land together.
      if (cancelled || signal?.aborted || result === CANCELLED) return { kind: 'cancelled' }
      if (result === TIMEOUT || timedOut) return { kind: 'timeout' }
      return { kind: 'ok', result }
    } catch (error) {
      // Caller cancellation always wins. A runner-owned abort (its own
      // deadline killed the child) is a timeout, not a caller cancellation.
      if (cancelled || signal?.aborted) return { kind: 'cancelled' }
      if (
        timedOut ||
        error?.name === 'AbortError' ||
        error?.name === 'TimeoutError' ||
        error?.code === ERROR_CODES.TIMEOUT
      ) {
        return { kind: 'timeout' }
      }
      const code = typeof error?.code === 'string' && Object.hasOwn(ERROR_CODES, error.code)
        ? error.code
        : error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
          ? ERROR_CODES.CLI_MISSING
          : ERROR_CODES.SPAWN_FAILED
      return { kind: 'error', code }
    } finally {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * List every pooled credential in the selected profile. Rows come only from
   * `auth list`; a registry row or an ambient `.env` never synthesizes a row.
   *
   * @param {{route?: object|string, accounts?: object|object[], selection?: string|object, signal?: AbortSignal}} [input]
   */
  async function listAccounts(input = {}, extra = {}) {
    const args = listInput(input, extra)
    const checkedAt = clock()
    const route = args.route
    const profileResult = profileFrom(route, fallbackProfile)
    if (profileResult.invalid) {
      return errorResult(ERROR_CODES.INVALID_INPUT, 'Hermes profile is invalid', checkedAt)
    }

    const captured = await runAuthList(route, profileResult.profile, undefined, args.signal)
    if (captured.kind === 'cancelled') {
      return errorResult(ERROR_CODES.CANCELLED, 'Hermes account listing was cancelled', checkedAt)
    }
    if (captured.kind === 'timeout') {
      return errorResult(ERROR_CODES.TIMEOUT, 'Hermes auth list timed out', checkedAt)
    }
    if (captured.kind === 'error') {
      const message = captured.code === ERROR_CODES.CLI_MISSING
        ? 'The Hermes CLI is not available'
        : 'Hermes auth list failed'
      return errorResult(captured.code, message, checkedAt)
    }

    const exitCode = exitCodeOf(captured.result)
    if (exitCode === null) {
      if (args.signal?.aborted) {
        return errorResult(ERROR_CODES.CANCELLED, 'Hermes account listing was cancelled', checkedAt)
      }
      return errorResult(ERROR_CODES.TIMEOUT, 'Hermes auth list timed out', checkedAt)
    }
    if (exitCode !== 0) {
      return errorResult(ERROR_CODES.SPAWN_FAILED, exitFailureOf(captured.result), checkedAt)
    }

    let parsed
    try {
      parsed = parseHermesAuthList(stdoutOf(captured.result))
    } catch {
      return errorResult(ERROR_CODES.PARSE_CHANGED, 'Hermes auth list output changed', checkedAt)
    }
    if (args.signal?.aborted) {
      return errorResult(ERROR_CODES.CANCELLED, 'Hermes account listing was cancelled', checkedAt)
    }

    const selectedId = selectedIdFrom({ route, accounts: args.accounts, selection: args.selection })
    const accounts = parsed.map((row) =>
      rowView(row, profileResult.profile, selectedId === `${HERMES_PROVIDER}:${row.providerId}:${row.entryId}`),
    )
    const groups = groupRows(accounts)
    return {
      provider: HERMES_PROVIDER,
      status: accounts.length > 0 ? 'ok' : 'empty',
      accounts,
      groups,
      warnings: [],
      errors: [],
      checkedAt,
      code: accounts.length > 0 ? ERROR_CODES.OK : ERROR_CODES.EMPTY,
    }
  }

  /** Fixed, non-secret status result for a failed or cancelled probe. */
  function statusFailure(code, message, checkedAt, extra = {}) {
    const detail = redactAccountText(message)
    return {
      provider: HERMES_PROVIDER,
      status: 'unknown',
      statusDetail: detail,
      detail,
      checkedAt,
      code,
      error: { code, message: detail },
      ...extra,
    }
  }

  /**
   * Probe one pooled entry by id. The row is always re-read from
   * `hermes [-p P] auth list [provider]`; supplied labels, indices, priorities
   * and status strings are never trusted as an address or a status.
   *
   * @param {{route?: object|string, account?: object|string, accountId?: string, accounts?: object|object[], selection?: string|object, signal?: AbortSignal, selected?: boolean}} [input]
   */
  async function statusAccount(input = {}, extra = {}) {
    const args = statusInput(input, extra)
    // A registry alias (`hermes:work`) may also be passed as the address
    // itself; substituting its row preserves the binding's provider, entry id
    // and explicit profile for the probe.
    const rawAddress = typeof args.account === 'string'
      ? args.account
      : args.account === undefined
        ? args.accountId
        : undefined
    if (typeof rawAddress === 'string') {
      const alias = registryRowFor(rawAddress, args.accounts)
      if (alias) args.account = alias
    }
    const checkedAt = clock()
    const address = addressOf(args.account ?? args.accountId ?? args.id)
    if (address.invalid || !address.entryId) {
      return statusFailure(
        ERROR_CODES.INVALID_INPUT,
        'Hermes accounts are addressed by entry id',
        checkedAt,
      )
    }

    const profileResult = profileFrom(args.route, fallbackProfile)
    if (profileResult.invalid) {
      return statusFailure(ERROR_CODES.INVALID_INPUT, 'Hermes profile is invalid', checkedAt)
    }
    const bindingProfile = normalizeProfile(address.profile)
    if (bindingProfile.invalid) {
      return statusFailure(ERROR_CODES.INVALID_INPUT, 'Hermes profile is invalid', checkedAt)
    }
    // An explicit `profile: null` binding means the root/default store. It is
    // *not* the same as an unspecified profile, which follows the route,
    // factory or ambient scope. A root row must never be probed as `-p work`.
    const bindingIsRoot = address.profileSpecified && address.profile === null
    if (bindingIsRoot) {
      if (profileResult.profile !== undefined) {
        return statusFailure(
          ERROR_CODES.INVALID_INPUT,
          'Hermes account belongs to a different profile',
          checkedAt,
        )
      }
    } else if (
      profileResult.profile !== undefined &&
      bindingProfile.profile !== undefined &&
      profileResult.profile !== bindingProfile.profile
    ) {
      return statusFailure(
        ERROR_CODES.INVALID_INPUT,
        'Hermes account belongs to a different profile',
        checkedAt,
      )
    }
    const profileValue = bindingIsRoot
      ? undefined
      : profileResult.profile ?? bindingProfile.profile
    const providerFilter = address.providerId === undefined
      ? undefined
      : address.providerId.toLowerCase()

    const captured = await runAuthList(args.route, profileValue, providerFilter, args.signal)
    if (captured.kind === 'cancelled') {
      return statusFailure(ERROR_CODES.CANCELLED, 'Hermes account status was cancelled', checkedAt)
    }
    if (captured.kind === 'timeout') {
      return statusFailure(ERROR_CODES.TIMEOUT, 'Hermes account status timed out', checkedAt)
    }
    if (captured.kind === 'error') {
      const message = captured.code === ERROR_CODES.CLI_MISSING
        ? 'The Hermes CLI is not available'
        : 'Hermes auth list failed'
      return statusFailure(captured.code, message, checkedAt)
    }

    const exitCode = exitCodeOf(captured.result)
    if (exitCode === null) {
      if (args.signal?.aborted) {
        return statusFailure(ERROR_CODES.CANCELLED, 'Hermes account status was cancelled', checkedAt)
      }
      return statusFailure(ERROR_CODES.TIMEOUT, 'Hermes account status timed out', checkedAt)
    }
    if (exitCode !== 0) {
      return statusFailure(ERROR_CODES.SPAWN_FAILED, exitFailureOf(captured.result), checkedAt)
    }

    let parsed
    try {
      parsed = parseHermesAuthList(stdoutOf(captured.result))
    } catch {
      return statusFailure(ERROR_CODES.PARSE_CHANGED, 'Hermes auth list output changed', checkedAt)
    }
    if (args.signal?.aborted) {
      return statusFailure(ERROR_CODES.CANCELLED, 'Hermes account status was cancelled', checkedAt)
    }

    const matches = parsed.filter((row) =>
      row.entryId === address.entryId &&
      (address.providerId === undefined || row.providerId.toLowerCase() === address.providerId.toLowerCase()),
    )
    if (matches.length === 0) {
      return statusFailure(ERROR_CODES.INVALID_INPUT, 'No matching Hermes credential was found', checkedAt)
    }
    if (matches.length > 1) {
      return statusFailure(
        ERROR_CODES.INVALID_INPUT,
        'Hermes entry id is ambiguous; address it with its provider',
        checkedAt,
      )
    }

    const row = matches[0]
    const id = `${HERMES_PROVIDER}:${row.providerId}:${row.entryId}`
    const selectedId = selectedIdFrom({ route: args.route, accounts: args.accounts, selection: args.selection })
    const selected = Object.hasOwn(args, 'selected')
      ? args.selected === true
      : isPlainObject(args.account) && args.account.selected === true
        ? true
        : selectedId === id
    const account = rowView(row, profileValue, selected)
    if (!STATUS_VALUES.has(account.status)) {
      return statusFailure(ERROR_CODES.PARSE_CHANGED, 'Hermes auth list output changed', checkedAt)
    }
    return {
      provider: HERMES_PROVIDER,
      status: row.status,
      state: row.state,
      statusDetail: row.statusDetail,
      detail: row.statusDetail,
      accountId: id,
      providerId: row.providerId,
      entryId: row.entryId,
      checkedAt,
      account,
    }
  }

  function notSupported(operation) {
    const message = `Hermes ${operation} is not supported in this read-only build`
    return {
      provider: HERMES_PROVIDER,
      status: 'error',
      ok: false,
      code: ERROR_CODES.NOT_SUPPORTED,
      error: { code: ERROR_CODES.NOT_SUPPORTED, message },
      warnings: [],
    }
  }

  // Authority note: PROVIDERS.hermes.capabilities describes the eventual
  // provider surface (add: 'pty', use: 'priority', remove/reAuth: true). This
  // read-only build is authoritative for the current adapter and deliberately
  // narrows add/use/remove/reAuth/deleteData to false until that slice lands.
  const capabilities = Object.freeze({
    list: true,
    status: true,
    add: false,
    use: false,
    remove: false,
    reAuth: false,
    deleteData: false,
    binding: PROVIDERS.hermes.binding,
    activeScope: PROVIDERS.hermes.activeScope,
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

  return Object.freeze({
    id: HERMES_PROVIDER,
    provider: HERMES_PROVIDER,
    label: PROVIDERS.hermes.label,
    readOnly: true,
    readOnlyReason: READ_ONLY_REASON,
    capabilities,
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
