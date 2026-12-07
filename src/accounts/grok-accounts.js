/**
 * Read-only Grok account adapter.
 *
 * Grok has no account list of its own: one `GROK_HOME` is one credential set,
 * and `grok models` is the only status probe. This adapter therefore lists the
 * host default (no `GROK_HOME`) plus every registry `grokHome`, probes each
 * home with a clean environment, and reads only the non-secret metadata from
 * `<home>/auth.json`.
 *
 * This slice is deliberately read-only. Add, use, remove, re-auth and
 * delete-data return `NOT_SUPPORTED` until the mutation slice lands. No login,
 * logout, billable turn or `auth.json.lock` access happens here.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { GROK_API_KEY_ENV, redactAccountText } from './adapter.js'
import { effectiveDefaultPaths } from './paths.js'
import { ERROR_CODES, PROVIDERS, STATUS_TIMEOUT_MS } from './types.js'

const PROVIDER = 'grok'
const DEFAULT_ACCOUNT_ID = `${PROVIDER}:default`
const DEFAULT_LABEL = 'Host default'
const READ_ONLY_REASON = 'Read-only: add, use, remove, and re-auth are not supported.'

/**
 * `auth.json` is metadata, not a catalog: it must be tiny. A file over this
 * cap is treated as unreadable instead of being parsed into memory. The cap is
 * injectable for tests but the default is the real budget.
 */
const DEFAULT_METADATA_MAX_BYTES = 256 * 1024

/** Shared sentinel so a cancellation wins a same-turn timeout race. */
const CANCELLED = Symbol('cancelled')

/** Status vocabulary for this adapter (not the older `signed-out` placeholder). */
const STATUS = Object.freeze({
  signedIn: 'signed-in',
  apiKey: 'api-key',
  signedOut: 'signed-out',
  expired: 'expired',
  unreadable: 'unreadable',
  unknown: 'unknown',
})

/** Variables a status probe must not inherit from the host. */
const PROBE_CLEAR_ENV = Object.freeze(
  [...GROK_API_KEY_ENV, 'GROK_HOME'].map((name) => name.toUpperCase()),
)

/** Path flavour is injectable so a test can pin `platform` on any host. */
function pathApiFor(platform) {
  return platform === 'win32' ? win32 : posix
}

/** Host default home, independent of an ambient `GROK_HOME`. */
function defaultHomeFor(env, platform) {
  const api = pathApiFor(platform)
  const base = env?.USERPROFILE || env?.HOME || homedir()
  return api.join(base, '.grok')
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read one own property without running a prototype getter. A hostile or
 * corrupt metadata object must not be able to throw through the allowlist.
 */
function safeGet(value, key) {
  if (!isPlainObject(value) || !Object.hasOwn(value, key)) return undefined
  try {
    return value[key]
  } catch {
    return undefined
  }
}

function cleanLabel(value) {
  if (typeof value !== 'string') return undefined
  const text = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text === '' ? undefined : text.slice(0, 200)
}

function cleanText(value, maxLength = 200) {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return text === '' ? undefined : text.slice(0, maxLength)
}

/**
 * Build a copy of the base environment with every ambient account selector
 * removed. A profile adds only `GROK_HOME`; the host default adds nothing.
 * The base object is never mutated.
 */
function probeEnvFor(baseEnv, platform, home) {
  const next = { ...(baseEnv ?? {}) }
  const clear = new Set(PROBE_CLEAR_ENV)
  // Windows environment names are case-insensitive, so a differently-cased
  // `grok_home` must not survive a "clean" probe either.
  for (const key of Object.keys(next)) {
    const normalized = platform === 'win32' ? key.toUpperCase() : key
    if (clear.has(normalized)) delete next[key]
  }
  if (typeof home === 'string' && home !== '') next.GROK_HOME = home
  return next
}

function stripAnsi(value) {
  return String(value ?? '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

/**
 * Parse only the first non-empty line of `grok models`. The exit code is always
 * 0, so the status line is the only auth signal. Anything else is a parse
 * change and fails closed to `unknown` rather than guessing "signed in".
 */
function parseStatusLine(stdout) {
  const text = stripAnsi(stdout)
  const first = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!first) return { kind: 'unknown' }

  const loggedIn = /^You are logged in with ([A-Za-z0-9._-]+)\.?$/i.exec(first)
  if (loggedIn) return { kind: 'signed-in', method: loggedIn[1] }
  if (/^You are using XAI_API_KEY\.?$/i.test(first)) return { kind: 'api-key' }
  if (/^You are not authenticated\.?$/i.test(first)) return { kind: 'signed-out' }
  return { kind: 'unknown' }
}

/** Clean and scrub a non-identity metadata value. */
function redactedText(value) {
  const text = cleanText(value)
  if (text === undefined) return undefined
  const redacted = redactAccountText(text)
  return redacted === '' ? undefined : redacted
}

/** Allowlist one credential scope's metadata; secrets are never copied. */
function metadataOf(value) {
  if (!isPlainObject(value)) return undefined
  const email = cleanText(safeGet(value, 'email'))
  const principalType = cleanText(safeGet(value, 'principal_type') ?? safeGet(value, 'principalType'))
  // Non-identity fields are scrubbed too: a corrupt auth.json must not smuggle
  // a token through `team_id`/`expires_at`/`auth_mode`.
  const teamId = redactedText(safeGet(value, 'team_id') ?? safeGet(value, 'teamId'))
  const expiresAt = redactedText(safeGet(value, 'expires_at') ?? safeGet(value, 'expiresAt'))
  const authMode = redactedText(safeGet(value, 'auth_mode') ?? safeGet(value, 'authMode'))
  if (!email && !principalType && !teamId && !expiresAt && !authMode) return undefined
  return { email, principalType, teamId, expiresAt, authMode }
}

/** Field names a scope-keyed document must never treat as a scope. */
const NON_SCOPE_FIELDS = new Set(['key', 'refresh_token', 'access_token', 'id_token', 'token'])

/**
 * `auth.json` is a scope-keyed object (`<issuer>::<principal_id>`), but the
 * scope key is not stable and this install held only one entry. Scan the
 * values without keying on the scope. `key` and `refresh_token` are never
 * read.
 *
 * When more than one scope carries metadata, the CLI offers no selector and
 * `auth.json` documents no active-scope rule. Collapsing to the first entry
 * would silently mislabel the row, so the caller receives `ambiguous: true`
 * and must not claim a single identity.
 */
function metadataFromAuthDocument(parsed) {
  const candidates = []
  const top = metadataOf(parsed)
  if (top) candidates.push(top)
  let keys = []
  try {
    keys = Object.keys(parsed)
  } catch {
    keys = []
  }
  for (const key of keys) {
    if (NON_SCOPE_FIELDS.has(key.toLowerCase())) continue
    let value
    try {
      value = parsed[key]
    } catch {
      // An accessor trap is not metadata; skip it without surfacing the error.
      continue
    }
    const metadata = metadataOf(value)
    if (metadata) candidates.push(metadata)
  }
  if (candidates.length === 0) return undefined
  const metadata =
    candidates.find((candidate) => candidate.email) ??
    candidates.find((candidate) => candidate.expiresAt) ??
    candidates[0]
  return {
    metadata,
    ambiguous: candidates.length > 1,
    scopeCount: candidates.length,
  }
}

function expiryMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function isExpired(metadata, nowValue) {
  const expiresAt = expiryMs(metadata?.expiresAt)
  return expiresAt !== undefined && expiresAt <= nowValue
}

function identityOf(metadata) {
  if (!metadata) return undefined
  const identity = {}
  if (metadata.email) identity.email = metadata.email
  if (metadata.principalType) identity.principalType = metadata.principalType
  return Object.keys(identity).length > 0 ? identity : undefined
}

function metadataViewOf(metadata) {
  if (!metadata) return undefined
  const view = {}
  if (metadata.teamId) view.teamId = metadata.teamId
  if (metadata.expiresAt) view.expiresAt = metadata.expiresAt
  if (metadata.authMode) view.authMode = metadata.authMode
  return Object.keys(view).length > 0 ? view : undefined
}

/** Redacted, value-free detail strings. */
function outcomeFor(probe, auth, nowValue) {
  if (probe.kind === 'unknown') {
    return {
      status: STATUS.unknown,
      statusDetail: 'Unrecognized grok models status output',
      authType: 'unknown',
      errorCode: ERROR_CODES.PARSE_CHANGED,
    }
  }
  if (probe.kind === 'timeout') {
    return {
      status: STATUS.unknown,
      statusDetail: 'Grok status probe timed out',
      authType: 'unknown',
      errorCode: ERROR_CODES.TIMEOUT,
    }
  }
  if (probe.kind === 'cancelled') {
    return {
      status: STATUS.unknown,
      statusDetail: 'Grok status probe was cancelled',
      authType: 'unknown',
      errorCode: ERROR_CODES.CANCELLED,
    }
  }
  if (probe.kind === 'error') {
    return {
      status: STATUS.unknown,
      statusDetail: 'Grok status probe failed',
      authType: 'unknown',
      errorCode: probe.code ?? ERROR_CODES.SPAWN_FAILED,
    }
  }
  if (probe.kind === 'api-key') {
    return {
      status: STATUS.apiKey,
      statusDetail: 'Using XAI_API_KEY from the environment',
      authType: 'api_key',
    }
  }

  // A bounded metadata read can fail independently of the status probe. Those
  // states stay distinct from a credential-store answer.
  if (auth.state === 'cancelled') {
    return {
      status: STATUS.unknown,
      statusDetail: 'Grok credential metadata read was cancelled',
      authType: 'unknown',
      errorCode: ERROR_CODES.CANCELLED,
    }
  }
  if (auth.state === 'timeout') {
    return {
      status: STATUS.unknown,
      statusDetail: 'Grok credential metadata read timed out',
      authType: 'unknown',
      errorCode: ERROR_CODES.TIMEOUT,
    }
  }
  if (auth.state === 'oversize') {
    return {
      status: STATUS.unreadable,
      statusDetail: 'Grok credential metadata is too large',
      authType: 'unknown',
      errorCode: ERROR_CODES.AUTH_FAILED,
    }
  }

  // Missing and unreadable metadata are credential-store states, not "not
  // signed in": a missing/unreadable auth.json is reported distinctly.
  if (auth.state === 'missing') {
    return {
      status: STATUS.unreadable,
      statusDetail: 'Grok credential metadata is missing',
      authType: 'unknown',
      errorCode: ERROR_CODES.AUTH_FAILED,
    }
  }
  if (auth.state === 'unreadable') {
    return {
      status: STATUS.unreadable,
      statusDetail: 'Grok credential metadata is unreadable',
      authType: 'unknown',
      errorCode: ERROR_CODES.AUTH_FAILED,
    }
  }

  const metadata = auth.metadata
  const ambiguous = auth.ambiguous === true
  const ambiguity = ambiguous
    ? {
        scopeAmbiguous: true,
        scopeCount: Number.isSafeInteger(auth.scopeCount) ? auth.scopeCount : undefined,
      }
    : {}
  const ambiguitySuffix = '; multiple credential scopes are present'
  if (isExpired(metadata, nowValue)) {
    return {
      status: STATUS.expired,
      statusDetail: ambiguous
        ? `Grok session has expired${ambiguitySuffix}`
        : 'Grok session has expired',
      authType: 'oauth',
      identity: ambiguous ? undefined : identityOf(metadata),
      metadata: ambiguous ? undefined : metadata,
      ...ambiguity,
    }
  }
  if (probe.kind === 'signed-in') {
    return {
      status: STATUS.signedIn,
      statusDetail: ambiguous
        ? `Signed in with ${probe.method}${ambiguitySuffix}`
        : `Signed in with ${probe.method}`,
      authType: 'oauth',
      identity: ambiguous ? undefined : identityOf(metadata),
      metadata: ambiguous ? undefined : metadata,
      ...ambiguity,
    }
  }
  return {
    status: STATUS.signedOut,
    statusDetail: 'No stored Grok session',
    authType: 'unknown',
  }
}

/**
 * @param {{
 *   runCapture?: Function,
 *   readFile?: (file: string) => string|Buffer|object|Promise<string|Buffer|object>,
 *   env?: Record<string, string|undefined>,
 *   platform?: string,
 *   defaultHome?: string,
 *   timeoutMs?: number,
 *   metadataMaxBytes?: number,
 *   now?: () => number,
 * }} [options]
 */
export function createGrokAccounts({
  runCapture,
  readFile,
  env = process.env,
  platform = process.platform,
  defaultHome,
  timeoutMs = STATUS_TIMEOUT_MS,
  metadataMaxBytes = DEFAULT_METADATA_MAX_BYTES,
  now = Date.now,
} = {}) {
  const api = pathApiFor(platform)
  const read = typeof readFile === 'function' ? readFile : (file) => readFileSync(file, 'utf8')
  const runner = typeof runCapture === 'function' ? runCapture : undefined
  const baseEnv = isPlainObject(env) ? env : {}
  // An explicit `defaultHome` is a trusted test/resolver override and keeps the
  // historical "no GROK_HOME" probe. Otherwise the default is resolved through
  // WP08 so it is the same physical home an actual legacy turn inherits.
  const explicitHostHome =
    typeof defaultHome === 'string' && defaultHome.trim() !== '' ? defaultHome : undefined
  const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : STATUS_TIMEOUT_MS
  const metadataCap =
    Number.isFinite(metadataMaxBytes) && metadataMaxBytes > 0
      ? Math.floor(metadataMaxBytes)
      : DEFAULT_METADATA_MAX_BYTES
  /** Views returned by this adapter keep their home only in memory. */
  const homeByView = new WeakMap()

  /**
   * Resolve the effective host-default home for this call. `home` is the
   * metadata home; `probeHome` is set as `GROK_HOME` only when the effective
   * home differs from the platform default, so a default probe is still clean.
   */
  function defaultHomeContext(args = {}) {
    if (explicitHostHome) return { home: explicitHostHome, probeHome: undefined, warnings: [] }
    try {
      const resolved = effectiveDefaultPaths(PROVIDER, {
        route: args.route,
        config: args.config,
        env: baseEnv,
        platform,
        paths: args.paths,
        overrides: args.overrides,
      })
      const home = resolved?.paths?.home
      if (typeof home !== 'string' || home.trim() === '') throw new Error('missing effective home')
      const sourceKind = resolved?.sources?.home?.kind
      return {
        home,
        probeHome: sourceKind === 'default' ? undefined : home,
        warnings: Array.isArray(resolved.warnings) ? resolved.warnings : [],
      }
    } catch {
      // A trusted override that cannot resolve must not make the read throw or
      // silently claim a different physical home. Fall back to the platform
      // default with a value-free warning.
      return {
        home: defaultHomeFor(baseEnv, platform),
        probeHome: undefined,
        warnings: [{ code: ERROR_CODES.INVALID_INPUT, message: 'ignored an unusable effective Grok home' }],
      }
    }
  }

  /**
   * Run one `grok models` probe with a clean env, a bounded wait and caller
   * cancellation. The injected runner gets the same timeout and an
   * AbortSignal so it can kill its child process.
   */
  async function probe(home, route, signal) {
    if (!runner) return { kind: 'error', code: ERROR_CODES.CLI_MISSING }
    if (signal?.aborted) return { kind: 'cancelled' }

    const controller = new AbortController()
    let timedOut = false
    let cancelled = false
    let interruptResolve
    const interrupt = new Promise((resolve) => {
      interruptResolve = resolve
    })
    const onAbort = () => {
      cancelled = true
      controller.abort()
      // Resolve immediately: a runner that ignores its signal must not keep the
      // probe pending until the timeout wins.
      interruptResolve(CANCELLED)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    let timer
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        resolve({ timeout: true })
      }, waitMs)
    })
    const runPromise = Promise.resolve().then(() =>
      runner(route, ['models'], {
        env: probeEnvFor(baseEnv, platform, home),
        signal: controller.signal,
        timeoutMs: waitMs,
      }),
    )
    // If the runner ignores the signal and settles after the race, its rejection
    // must not become an unhandled rejection.
    runPromise.catch(() => {})

    try {
      const result = await Promise.race([runPromise, timeoutPromise, interrupt])
      // Cancellation wins even when a timeout and an abort land together.
      if (cancelled || signal?.aborted || result === CANCELLED) return { kind: 'cancelled' }
      if (result && result.timeout) return { kind: 'timeout' }
      return parseStatusLine(result?.stdout)
    } catch (error) {
      if (cancelled || signal?.aborted || error?.name === 'AbortError') return { kind: 'cancelled' }
      if (timedOut) return { kind: 'timeout' }
      const code = typeof error?.code === 'string' && Object.hasOwn(ERROR_CODES, error.code)
        ? error.code
        : ERROR_CODES.SPAWN_FAILED
      return { kind: 'error', code }
    } finally {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Read only the metadata allowlist from `<home>/auth.json`. The read is
   * bounded in bytes and time, with missing/unreadable/oversized/timeout/
   * cancelled states kept separate. The parsed document (and every secret in
   * it) is discarded before returning.
   */
  async function readAuth(home, signal) {
    if (signal?.aborted) return { state: 'cancelled' }
    const file = api.join(home, 'auth.json')
    let timedOut = false
    let cancelled = false
    let interruptResolve
    const interrupt = new Promise((resolve) => {
      interruptResolve = resolve
    })
    const onAbort = () => {
      cancelled = true
      interruptResolve(CANCELLED)
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    let timer
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        resolve({ timeout: true })
      }, waitMs)
    })
    const readPromise = Promise.resolve().then(() => read(file))
    // A late rejection after the timeout/abort race must not become unhandled.
    readPromise.catch(() => {})

    try {
      const outcome = await Promise.race([readPromise, timeoutPromise, interrupt])
      if (cancelled || signal?.aborted || outcome === CANCELLED) return { state: 'cancelled' }
      if (outcome && outcome.timeout) return { state: 'timeout' }
      if (outcome === undefined || outcome === null) return { state: 'missing' }
      if (typeof outcome === 'string' || Buffer.isBuffer(outcome)) {
        const bytes = Buffer.byteLength(outcome, 'utf8')
        if (bytes > metadataCap) return { state: 'oversize' }
      }
      let parsed
      if (typeof outcome === 'object' && !Buffer.isBuffer(outcome)) parsed = outcome
      else parsed = JSON.parse(String(outcome))
      if (!isPlainObject(parsed)) return { state: 'unreadable' }
      const metadata = metadataFromAuthDocument(parsed)
      if (!metadata) return { state: 'empty' }
      return {
        state: 'ok',
        metadata: metadata.metadata,
        ambiguous: metadata.ambiguous,
        scopeCount: metadata.scopeCount,
      }
    } catch (error) {
      if (cancelled || signal?.aborted || error?.name === 'AbortError') return { state: 'cancelled' }
      if (timedOut) return { state: 'timeout' }
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { state: 'missing' }
      return { state: 'unreadable' }
    } finally {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async function inspectAccount({
    id,
    label,
    bindingKind,
    home,
    authHome,
    apiKey,
    account,
    route,
    signal,
    checkedAt,
    selected,
  }) {
    let outcome
    if (apiKey) {
      // An explicit API-key profile has no stored session to probe: the key is
      // supplied at spawn, and reading auth.json would only invent an error.
      outcome = {
        status: STATUS.apiKey,
        statusDetail: 'API key profile; key supplied at spawn',
        authType: 'api_key',
      }
    } else {
      const probeResult = await probe(home, route, signal)
      const metadataHome = typeof authHome === 'string' && authHome !== '' ? authHome : home
      const auth =
        probeResult.kind === 'signed-in' || probeResult.kind === 'signed-out'
          ? await readAuth(metadataHome, signal)
          : { state: 'not-read' }
      outcome = outcomeFor(probeResult, auth, checkedAt)
    }
    const row = {
      id,
      provider: PROVIDER,
      label,
      authType: outcome.authType,
      status: outcome.status,
      bindingKind,
      activeScope: PROVIDERS.grok.activeScope,
      selected: selected === true,
      inUseBySessions: 0,
      readOnlyReason: READ_ONLY_REASON,
      checkedAt,
    }
    if (outcome.statusDetail) row.statusDetail = redactAccountText(outcome.statusDetail)
    if (outcome.identity) row.identity = outcome.identity
    const metadata = metadataViewOf(outcome.metadata)
    if (metadata) {
      row.metadata = metadata
      // The research row sketch also names these at the top level; both forms
      // are non-secret and safe to expose.
      if (metadata.teamId) row.teamId = metadata.teamId
      if (metadata.expiresAt) row.expiresAt = metadata.expiresAt
      if (metadata.authMode) row.authMode = metadata.authMode
    }
    if (outcome.errorCode) row.errorCode = outcome.errorCode
    if (outcome.scopeAmbiguous) {
      row.scopeAmbiguous = true
      if (Number.isSafeInteger(outcome.scopeCount)) row.scopeCount = outcome.scopeCount
    }
    if (account && typeof account === 'object') homeByView.set(row, home ?? null)
    return row
  }

  function defaultAccount() {
    return {
      id: DEFAULT_ACCOUNT_ID,
      provider: PROVIDER,
      label: DEFAULT_LABEL,
      binding: { kind: 'default' },
      authType: 'unknown',
    }
  }

  function profileHome(account) {
    if (!isPlainObject(account)) return undefined
    if (account.provider !== undefined && account.provider !== PROVIDER) return undefined
    const binding = account.binding
    const kind = binding?.kind
    const home = kind === 'grokHome' ? binding?.grokHome : account.grokHome
    if (typeof home !== 'string' || home.trim() === '') return undefined
    return home
  }

  /** A row that carries its own API-key marker instead of a stored session. */
  function isExplicitApiKey(account) {
    if (!isPlainObject(account)) return false
    return account.binding?.apiKey === true || account.authType === 'api_key'
  }

  function registryRows(value) {
    let rows = []
    let degraded = false
    if (Array.isArray(value)) rows = value
    else if (Array.isArray(value?.accounts)) rows = value.accounts
    else if (typeof value?.list === 'function') {
      // Tolerate a registry instance; the array form is the documented input.
      try {
        const listed = value.list(PROVIDER)
        if (Array.isArray(listed)) rows = listed
        else degraded = true
      } catch {
        // A registry read failure is surfaced as REGISTRY_DEGRADED by the
        // caller instead of silently looking like "no profiles".
        rows = []
        degraded = true
      }
    }
    const filtered = rows.filter((row) => {
      if (!isPlainObject(row)) return false
      if (row.provider !== undefined && row.provider !== PROVIDER) return false
      if (row.binding?.kind === 'grokHome') return true
      return typeof row.grokHome === 'string' && row.grokHome.trim() !== ''
    })
    return { rows: filtered, degraded }
  }

  /** The registry/host selection, in the same precedence Codex uses. */
  function selectedIdFrom({ route, accounts, selection, selectedId }) {
    if (typeof selection === 'string') return selection
    if (typeof selectedId === 'string') return selectedId
    if (isPlainObject(selection) && typeof selection[PROVIDER] === 'string') return selection[PROVIDER]
    if (isPlainObject(selectedId) && typeof selectedId[PROVIDER] === 'string') return selectedId[PROVIDER]
    if (accounts && typeof accounts.selection === 'function') {
      try {
        return accounts.selection(PROVIDER)
      } catch {
        return undefined
      }
    }
    if (isPlainObject(accounts) && isPlainObject(accounts.selection)) {
      const value = accounts.selection[PROVIDER]
      if (typeof value === 'string') return value
    }
    if (typeof route?.selectedAccountId === 'string') return route.selectedAccountId
    if (typeof route?.accountId === 'string') return route.accountId
    return undefined
  }

  function listArgs(input, extra) {
    if (isPlainObject(input) && (
      Object.hasOwn(input, 'route') ||
      Object.hasOwn(input, 'accounts') ||
      Object.hasOwn(input, 'signal') ||
      Object.hasOwn(input, 'selection') ||
      Object.hasOwn(input, 'selectedId') ||
      Object.hasOwn(input, 'config') ||
      Object.hasOwn(input, 'paths') ||
      Object.hasOwn(input, 'overrides')
    )) {
      return input
    }
    // Tolerate the older positional shape `(route, { accounts, signal })`.
    return { ...(isPlainObject(extra) ? extra : {}), route: input }
  }

  function statusArgs(input, extra) {
    if (
      isPlainObject(input) &&
      (Object.hasOwn(input, 'route') ||
        Object.hasOwn(input, 'account') ||
        Object.hasOwn(input, 'accountId') ||
        Object.hasOwn(input, 'config') ||
        Object.hasOwn(input, 'paths') ||
        Object.hasOwn(input, 'overrides'))
    ) {
      return input
    }
    const options = isPlainObject(extra) ? extra : {}
    if (typeof input === 'string' && options.account === undefined) {
      return { ...options, account: input }
    }
    return { ...options, route: input, account: options.account }
  }

  function resolveStatusAccount(args) {
    let account = args.account ?? args.accountId ?? args.id
    if (typeof account === 'string') {
      account = registryRows(args.accounts).rows.find((row) => row.id === account)
    }
    if (!isPlainObject(account)) return undefined
    const id = typeof account.id === 'string' && account.id.startsWith(`${PROVIDER}:`)
      ? account.id
      : undefined
    if (!id) return undefined
    let home = homeByView.has(account) ? homeByView.get(account) : profileHome(account)
    if (typeof home !== 'string' && !homeByView.has(account)) {
      // A view that crossed JSON has no binding or WeakMap entry; recover its
      // home from the caller's registry rows by id.
      const registryRow = registryRows(args.accounts).rows.find((row) => row.id === id)
      if (registryRow) home = profileHome(registryRow)
    }
    const isDefault = id === DEFAULT_ACCOUNT_ID || account.binding?.kind === 'default'
    if (isDefault) {
      const host = defaultHomeContext(args)
      return {
        id,
        label: cleanLabel(account.label) ?? DEFAULT_LABEL,
        bindingKind: 'default',
        // The default row keeps its display binding, but the probe still uses
        // the effective inherited home so status and turns agree.
        home: host.probeHome,
        authHome: host.home,
        hostWarnings: host.warnings,
        apiKey: isExplicitApiKey(account),
        account,
        selected: account.selected === true,
      }
    }
    if (typeof home !== 'string') return undefined
    return {
      id,
      label: cleanLabel(account.label) ?? id,
      bindingKind: 'grokHome',
      home,
      authHome: home,
      apiKey: isExplicitApiKey(account),
      account,
      selected: account.selected === true,
    }
  }

  /**
   * List the host default plus every registry `grokHome`. Rows are always
   * returned even when one probe fails; each row carries its own status.
   *
   * @param {{route?: object, accounts?: object[]|{accounts: object[]}, signal?: AbortSignal, selection?: string|Record<string, string>, selectedId?: string|Record<string, string>}} [input]
   */
  async function listAccounts(input = {}, extra = {}) {
    const args = listArgs(input, extra)
    const checkedAt = now()
    const warnings = []
    const errors = []
    const source = registryRows(args.accounts)
    const rows = source.rows
    if (source.degraded) {
      errors.push({ code: ERROR_CODES.REGISTRY_DEGRADED })
      warnings.push(redactAccountText(`${ERROR_CODES.REGISTRY_DEGRADED}: registry account rows could not be read`))
    }

    // The registry/host selection marks exactly one row. With no selection the
    // host default is the active credential, as Grok research §4.2 requires.
    const selectedId = selectedIdFrom(args) ?? DEFAULT_ACCOUNT_ID
    const host = defaultHomeContext(args)
    for (const warning of host.warnings) {
      const message = typeof warning?.message === 'string' ? warning.message : undefined
      if (message && !warnings.includes(message)) warnings.push(redactAccountText(message))
    }
    const descriptors = [
      {
        id: DEFAULT_ACCOUNT_ID,
        label: DEFAULT_LABEL,
        bindingKind: 'default',
        // `home` is the probe home; `authHome` is where metadata is read. A
        // non-default effective home (ambient/config/route override) must be
        // passed as GROK_HOME so the probe matches the actual legacy turn.
        home: host.probeHome,
        authHome: host.home,
        apiKey: false,
        account: defaultAccount(),
        selected: selectedId === DEFAULT_ACCOUNT_ID,
      },
    ]

    // One row per physical Grok home; the first registry row wins.
    const seenHomes = new Set()
    let skipped = false
    for (const account of rows) {
      const home = profileHome(account)
      const id = typeof account.id === 'string' && account.id.startsWith(`${PROVIDER}:`)
        ? account.id
        : undefined
      if (!id || !home || id === DEFAULT_ACCOUNT_ID) {
        skipped = true
        continue
      }
      const normalized = api.normalize(home)
      const homeKey = platform === 'win32' ? normalized.toLowerCase() : normalized
      if (seenHomes.has(homeKey)) continue
      seenHomes.add(homeKey)
      descriptors.push({
        id,
        label: cleanLabel(account.label) ?? id,
        bindingKind: 'grokHome',
        home,
        authHome: home,
        apiKey: isExplicitApiKey(account),
        account,
        selected: selectedId === id,
      })
    }
    if (skipped) warnings.push('grok: skipped an account without a usable Grok home')

    const accounts = await Promise.all(
      descriptors.map((descriptor) =>
        inspectAccount({
          ...descriptor,
          route: args.route,
          signal: args.signal,
          checkedAt,
        }),
      ),
    )
    return {
      status: accounts.length > 0 ? 'ok' : 'empty',
      accounts,
      warnings,
      errors,
      ...(source.degraded ? { degraded: true } : {}),
      checkedAt,
      code: ERROR_CODES.OK,
    }
  }

  /**
   * Probe one registry row (or a row previously returned by `listAccounts`).
   * Returns the same row shape as `listAccounts` plus a `detail` alias.
   *
   * @param {{route?: object, account?: object|string, accounts?: object[], signal?: AbortSignal}} [input]
   */
  async function statusAccount(input = {}, extra = {}) {
    const args = statusArgs(input, extra)
    const checkedAt = now()
    const resolved = resolveStatusAccount(args)
    if (!resolved) {
      return {
        id: DEFAULT_ACCOUNT_ID,
        provider: PROVIDER,
        label: DEFAULT_LABEL,
        authType: 'unknown',
        status: STATUS.unknown,
        statusDetail: 'No usable Grok account was provided',
        bindingKind: 'unknown',
        activeScope: PROVIDERS.grok.activeScope,
        selected: false,
        inUseBySessions: 0,
        readOnlyReason: READ_ONLY_REASON,
        checkedAt,
        detail: 'No usable Grok account was provided',
        errorCode: ERROR_CODES.INVALID_INPUT,
      }
    }
    const row = await inspectAccount({
      ...resolved,
      route: args.route,
      signal: args.signal,
      checkedAt,
    })
    return { ...row, detail: row.statusDetail ?? '' }
  }

  function notSupported(operation) {
    return {
      status: 'error',
      ok: false,
      code: ERROR_CODES.NOT_SUPPORTED,
      error: {
        code: ERROR_CODES.NOT_SUPPORTED,
        message: `Grok ${operation} is not supported in this read-only build`,
      },
      warnings: [],
    }
  }

  const capabilities = Object.freeze({
    list: true,
    status: true,
    add: false,
    use: false,
    remove: false,
    reAuth: false,
    deleteData: false,
    binding: PROVIDERS.grok.binding,
    activeScope: PROVIDERS.grok.activeScope,
    identity: true,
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
    id: PROVIDER,
    provider: PROVIDER,
    label: PROVIDERS.grok.label,
    capabilities,
    listAccounts,
    statusAccount,
    addAccount: async () => notSupported('add'),
    useAccount: async () => notSupported('use'),
    removeAccount: async () => notSupported('remove'),
    reAuthAccount: async () => notSupported('re-auth'),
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
