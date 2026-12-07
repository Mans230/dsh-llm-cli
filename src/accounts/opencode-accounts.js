/**
 * Read-only OpenCode account adapter.
 *
 * OpenCode stores one `cred_...` credential row per linked account and keeps at
 * most one active row per integration. `opencode auth list --format json` is
 * the safe source for the rows but deliberately omits the active flag. When an
 * authenticated private-server handle is supplied we read
 * `GET /api/credential` only for that flag and immediately project each entry
 * to `{id, integrationID, label, active}`. The raw `value` (OAuth access and
 * refresh tokens, API keys, metadata) is never copied, cached or returned.
 *
 * This slice is deliberately read-only. Add, use, remove, re-auth and
 * delete-data return `NOT_SUPPORTED`; no login, switch, logout, write, billable
 * request or credential-store read happens here.
 */
import { createHash } from 'node:crypto'
import { projectAccountView, redactAccountText } from './adapter.js'
import { ACCOUNT_STATUS, ERROR_CODES, PROVIDERS, TIMEOUT_MS } from './types.js'

const PROVIDER = 'opencode'
/** Internal credential-store state; mapped to `ACCOUNT_STATUS` at the boundary. */
const STATUS = Object.freeze({
  stored: 'stored',
  needsSignIn: 'needs-sign-in',
  unknown: 'unknown',
})
const STATUS_VALUES = new Set(Object.values(STATUS))
const ACCOUNT_STATUS_VALUES = new Set(ACCOUNT_STATUS)
const READ_ONLY_REASON = 'OpenCode account changes are not supported by this read-only adapter'
/** Short cache for the active map only; the secret-bearing body is never stored. */
const ACTIVE_TTL_MS = 5_000
const AUTH_LIST_ARGS = Object.freeze(['auth', 'list', '--format', 'json'])
const CREDENTIAL_ROUTE = '/api/credential'

/** Methods OpenCode's `auth list` can report for a credential connection. */
const METHOD_LABELS = Object.freeze({
  oauth: 'OAuth',
  key: 'API key',
  apikey: 'API key',
  external: 'External',
  env: 'Environment',
  environment: 'Environment',
})

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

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
    .trim()
  return text === '' ? undefined : text.slice(0, maxLength)
}

function cleanLabel(value) {
  return cleanText(value, 200)
}

/** Normalize one method/type token to the display vocabulary. */
function methodOf(value) {
  const normalized = String(value ?? '').toLowerCase().replace(/[^a-z]/g, '')
  return METHOD_LABELS[normalized]
}

function authTypeOf(method, type) {
  if (type === 'env') return 'env'
  switch (method) {
    case 'OAuth':
      return 'oauth'
    case 'API key':
      return 'api_key'
    case 'Environment':
      return 'env'
    default:
      return 'unknown'
  }
}

/**
 * Only the CLI's connection `status` may make a row needs-sign-in. Tokens are
 * never inspected and an OAuth expiry timestamp is never inferred from a
 * credential body (research: expiry is not safely detectable from list APIs).
 */
function statusOf(type, connection) {
  if (type === 'env') return STATUS.stored
  const raw = typeof connection.status === 'string'
    ? connection.status
    : connection.status?.status
  if (typeof raw !== 'string' || raw.trim() === '') return STATUS.stored
  const value = raw.trim().toLowerCase().replace(/[\s_-]+/g, '')
  if (value === 'needsauth' || value === 'needsignin' || value === 'loginrequired') {
    return STATUS.needsSignIn
  }
  if (value === 'stored' || value === 'connected' || value === 'ready' || value === 'available') {
    return STATUS.stored
  }
  return STATUS.unknown
}

/**
 * Project the adapter's store state onto the S0 account vocabulary. A stored
 * API-key row is `api-key`; every other stored credential (OAuth, environment
 * or external) is `signed-in`. A row that needs sign-in is `signed-out`.
 */
function accountStatusOf(status, authType) {
  if (status === STATUS.needsSignIn) return 'signed-out'
  if (status === STATUS.stored) return authType === 'api_key' ? 'api-key' : 'signed-in'
  return 'unknown'
}

function statusDetailOf(status, existing) {
  if (status === 'signed-out') return existing ?? 'Needs sign-in'
  if (status === 'unknown') return existing ?? 'Unknown credential status'
  return existing
}

/** Accept either an adapter row's S0 status or a caller's raw store state. */
function normalizedAccountStatus(value, authType) {
  if (STATUS_VALUES.has(value)) return accountStatusOf(value, authType)
  return ACCOUNT_STATUS_VALUES.has(value) ? value : 'unknown'
}

/** Parse-change sentinel; the caller turns this into `PARSE_CHANGED`. */
function parseChanged() {
  const error = new Error('OpenCode auth list output changed')
  error.code = ERROR_CODES.PARSE_CHANGED
  return error
}

/**
 * Env connections have no credential id. Derive a deterministic, non-secret id
 * from the integration and the variable names so the row remains stable across
 * list calls and never keys on a display label.
 */
function envCredentialId(integrationId, names, occurrence) {
  const basis = `${integrationId}\u0000env\u0000${names.join('\u0000')}\u0000${occurrence}`
  return `env_${createHash('sha256').update(basis).digest('hex').slice(0, 16)}`
}

/**
 * Strict projection of the CLI JSON array. Any unexpected top-level or
 * connection shape fails closed so a CLI upgrade cannot turn into a guessed
 * account list. Unknown fields (including a defensive `value`/token field in a
 * test fixture) are ignored, never copied.
 */
function parseAuthList(text) {
  const cleaned = stripAnsi(text).replace(/^\uFEFF/, '').trim()
  if (cleaned === '') throw parseChanged()
  let parsed
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    throw parseChanged()
  }
  if (!Array.isArray(parsed)) throw parseChanged()

  const integrations = []
  const ids = new Set()
  for (const rawIntegration of parsed) {
    if (!isPlainObject(rawIntegration)) throw parseChanged()
    const integrationId = cleanText(rawIntegration.id)
    if (!integrationId) throw parseChanged()
    const integrationName = cleanLabel(rawIntegration.name) ?? integrationId
    if (!Array.isArray(rawIntegration.connections)) throw parseChanged()

    const connections = []
    const envOccurrences = new Map()
    for (const rawConnection of rawIntegration.connections) {
      if (!isPlainObject(rawConnection)) throw parseChanged()
      const type = typeof rawConnection.type === 'string' ? rawConnection.type.trim().toLowerCase() : ''
      if (type !== 'credential' && type !== 'env') throw parseChanged()

      if (type === 'env') {
        const names = Array.isArray(rawConnection.names)
          ? rawConnection.names.map((name) => cleanText(name)).filter(Boolean)
          : []
        const name = cleanText(rawConnection.name)
        if (name) names.push(name)
        // Sort before hashing and occurrence counting so a reordered names list
        // does not produce a different row id.
        const uniqueNames = [...new Set(names)].sort().slice(0, 20)
        const occurrenceKey = uniqueNames.join('\u0000')
        const occurrence = envOccurrences.get(occurrenceKey) ?? 0
        envOccurrences.set(occurrenceKey, occurrence + 1)
        connections.push({
          type,
          credentialId: envCredentialId(integrationId, uniqueNames, occurrence),
          label: cleanLabel(rawConnection.label) ?? uniqueNames[0] ?? integrationName,
          method: 'Environment',
          authType: 'env',
          status: STATUS.stored,
          envNames: uniqueNames,
          active: rawConnection.active === true || rawConnection.active === false
            ? rawConnection.active
            : undefined,
        })
        continue
      }

      const credentialId = cleanText(rawConnection.id)
      if (!credentialId) throw parseChanged()
      if (ids.has(credentialId)) throw parseChanged()
      ids.add(credentialId)
      const method = methodOf(rawConnection.method)
      // A credential without a recognized method is a changed shape. `external`
      // is a real method and maps to External, not a parse failure.
      if (!method) throw parseChanged()
      connections.push({
        type,
        credentialId,
        label: cleanLabel(rawConnection.label) ?? integrationName,
        method,
        authType: authTypeOf(method, type),
        status: statusOf(type, rawConnection),
        active: rawConnection.active === true || rawConnection.active === false
          ? rawConnection.active
          : undefined,
      })
    }
    if (connections.length > 0) integrations.push({ integrationId, integrationName, connections })
  }
  return integrations
}

/** A CLI JSON document may be the string itself or a captured process result. */
function stdoutOf(result) {
  if (typeof result === 'string') return result
  if (Buffer.isBuffer(result)) return result.toString('utf8')
  if (!isPlainObject(result)) throw parseChanged()
  const stdout = result.stdout ?? result.output ?? result.text
  if (typeof stdout === 'string') return stdout
  if (Buffer.isBuffer(stdout)) return stdout.toString('utf8')
  if (stdout === undefined) return ''
  throw parseChanged()
}

/**
 * Strict server projection. Only these four fields are read; `value`, `refresh`,
 * `access`, `key`, `token`, `metadata` and any other field never leave this
 * function. A malformed payload is a parse change for the optional active flag.
 */
function activeById(payload) {
  const entries = Array.isArray(payload) ? payload : payload?.data
  if (!Array.isArray(entries)) throw parseChanged()
  const active = new Map()
  for (const entry of entries) {
    if (!isPlainObject(entry)) throw parseChanged()
    const id = cleanText(entry.id)
    if (!id) throw parseChanged()
    // `active` is a boolean flag, nothing else from the credential body is read.
    // A missing flag is left unknown; a non-boolean active is a parse change.
    if (!Object.hasOwn(entry, 'active')) continue
    if (typeof entry.active !== 'boolean') throw parseChanged()
    active.set(id, entry.active)
  }
  return active
}

function notSupported(operation) {
  const message = `OpenCode ${operation} is not supported in this read-only build`
  return {
    provider: PROVIDER,
    status: 'error',
    ok: false,
    code: ERROR_CODES.NOT_SUPPORTED,
    error: { code: ERROR_CODES.NOT_SUPPORTED, message },
    warnings: [],
  }
}

function errorResult(code, message, checkedAt) {
  const detail = redactAccountText(message)
  return {
    provider: PROVIDER,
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
    return input
  }
  // Also tolerate the older positional shape `(route, { accounts, signal })`.
  return { ...(isPlainObject(extra) ? extra : {}), route: input }
}

function statusInput(input, extra) {
  if (isPlainObject(input) && (
    Object.hasOwn(input, 'route') ||
    Object.hasOwn(input, 'account') ||
    Object.hasOwn(input, 'accountId') ||
    Object.hasOwn(input, 'accounts')
  )) {
    return input
  }
  // A bare account row is a convenient one-argument call.
  if (isPlainObject(input) && (
    Object.hasOwn(input, 'id') ||
    Object.hasOwn(input, 'credentialId') ||
    Object.hasOwn(input, 'binding')
  )) {
    return { account: input, ...(isPlainObject(extra) ? extra : {}) }
  }
  if (typeof extra === 'string') return { route: input, account: extra }
  const options = isPlainObject(extra) ? extra : {}
  return { ...options, route: input }
}

function rowsFrom(value) {
  if (Array.isArray(value)) return value
  if (isPlainObject(value) && Array.isArray(value.accounts)) return value.accounts
  if (value && typeof value.list === 'function') {
    try {
      const rows = value.list(PROVIDER)
      return Array.isArray(rows) ? rows : []
    } catch {
      return []
    }
  }
  return []
}

function selectedIdsFrom(value) {
  const selected = new Set()
  if (typeof value === 'string' && value !== '') selected.add(value)
  for (const row of rowsFrom(value)) {
    if (!isPlainObject(row) || row.selected !== true) continue
    if (typeof row.id === 'string') selected.add(row.id)
    const credentialId = row.credentialId ?? row.binding?.credentialId
    if (typeof credentialId === 'string') selected.add(`${PROVIDER}:${credentialId}`)
  }
  if (isPlainObject(value) && typeof value.selection?.[PROVIDER] === 'string') {
    selected.add(value.selection[PROVIDER])
  }
  if (typeof value?.selection === 'function') {
    try {
      const id = value.selection(PROVIDER)
      if (typeof id === 'string') selected.add(id)
    } catch {
      // A registry that cannot answer selection just leaves the flags unknown.
    }
  }
  return selected
}

function serverHandleOf(server) {
  if (!server) return undefined
  if (typeof server === 'string') return { baseUrl: server }
  if (typeof server === 'function') return { fetch: server }
  if (!isPlainObject(server)) return undefined
  if (isPlainObject(server.handle)) return server.handle
  if (isPlainObject(server.lease)) return server.lease
  return server
}

function baseUrlOf(server) {
  const value = server?.baseUrl ?? server?.url ?? server?.serverUrl ?? server?.origin
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function headerMap(server, password) {
  const headers = { accept: 'application/json' }
  if (isPlainObject(server?.headers)) {
    for (const [key, value] of Object.entries(server.headers)) {
      if (typeof value === 'string' && value !== '') headers[key.toLowerCase()] = value
    }
  }
  if (typeof headers.authorization === 'string' && headers.authorization !== '') return headers
  if (typeof server?.token === 'string' && server.token !== '') {
    headers.authorization = `Bearer ${server.token}`
    return headers
  }
  if (typeof password === 'string' && password !== '') {
    headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
  }
  return headers
}

/**
 * Create a read-only adapter on the S0 account contract.
 *
 * @param {{
 *   runCapture?: (route: object|undefined, args: string[], options: object) => Promise<object|string>|object|string,
 *   fetch?: typeof fetch,
 *   route?: object|string,
 *   env?: Record<string, string|undefined>,
 *   timeoutMs?: number,
 *   server?: object|string,
 *   now?: () => number,
 * }} [options]
 */
export function createOpencodeAccounts({
  runCapture,
  fetch: fetchOption,
  route: factoryRoute,
  env = process.env,
  timeoutMs = TIMEOUT_MS.list,
  server,
  now = Date.now,
} = {}) {
  const runner = typeof runCapture === 'function' ? runCapture : undefined
  const baseEnv = isPlainObject(env) ? env : {}
  const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : TIMEOUT_MS.list
  const serverHandle = serverHandleOf(server)
  const serverBaseUrl = baseUrlOf(serverHandle)
  const fetchImpl = typeof serverHandle?.fetch === 'function'
    ? serverHandle.fetch.bind(serverHandle)
    : typeof server === 'function'
      ? server
      : typeof fetchOption === 'function'
        ? fetchOption
        : typeof globalThis.fetch === 'function'
          ? globalThis.fetch
          : undefined
  const serverPassword = typeof serverHandle?.password === 'string' && serverHandle.password !== ''
    ? serverHandle.password
    : typeof baseEnv.OPENCODE_PASSWORD === 'string' && baseEnv.OPENCODE_PASSWORD !== ''
      ? baseEnv.OPENCODE_PASSWORD
      : undefined
  /**
   * Only the projected `credentialId -> active` map is cached. The raw
   * `/api/credential` body (which carries secrets) is never kept.
   */
  let activeCache

  /**
   * Run the injected capture with a hard wall clock and a child AbortSignal. The
   * runner's rejection is reduced to a code; stdout/stderr never enter a result.
   */
  async function runAuthList(route, signal) {
    if (!runner) return { kind: 'error', code: ERROR_CODES.CLI_MISSING }
    if (signal?.aborted) return { kind: 'cancelled' }

    const controller = new AbortController()
    let timedOut = false
    let cancelled = false
    const onAbort = () => {
      cancelled = true
      controller.abort()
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
    const work = Promise.resolve().then(() => {
      if (controller.signal.aborted) {
        const error = new Error('OpenCode auth list was aborted')
        error.name = 'AbortError'
        throw error
      }
      return runner(route, [...AUTH_LIST_ARGS], {
        env: baseEnv,
        signal: controller.signal,
        timeoutMs: waitMs,
      })
    })
    work.catch(() => {})

    try {
      const result = await Promise.race([work, timeoutPromise])
      // Cancellation wins even when a timeout and an abort land together.
      if (cancelled || signal?.aborted) return { kind: 'cancelled' }
      if (result && result.timeout) return { kind: 'timeout' }
      return { kind: 'ok', result }
    } catch (error) {
      if (cancelled || signal?.aborted || error?.name === 'AbortError') return { kind: 'cancelled' }
      if (timedOut) return { kind: 'timeout' }
      const code = error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
        ? ERROR_CODES.CLI_MISSING
        : typeof error?.code === 'string' && Object.hasOwn(ERROR_CODES, error.code)
          ? error.code
          : ERROR_CODES.SPAWN_FAILED
      return { kind: 'error', code }
    } finally {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** Fetch and immediately project the active flag; the raw body never escapes. */
  async function readActiveFlags(signal) {
    // A bound `fetch` can be supplied without a handle; an explicit handle
    // without a fetch implementation is simply skipped.
    if (!fetchImpl || (serverHandle === undefined && typeof fetchOption !== 'function' && typeof server !== 'function')) {
      return { skipped: true }
    }
    if (signal?.aborted) return { code: ERROR_CODES.CANCELLED }
    if (activeCache && now() - activeCache.at < ACTIVE_TTL_MS) return { active: activeCache.map }
    // A malformed configured base URL is a config problem, not a reason to
    // reject the whole listing: degrade to a warning. Parsing here also keeps
    // any embedded credential out of a thrown TypeError.
    let url
    try {
      url = serverBaseUrl ? new URL(CREDENTIAL_ROUTE, serverBaseUrl).toString() : CREDENTIAL_ROUTE
    } catch {
      return { code: ERROR_CODES.INVALID_INPUT }
    }
    const controller = new AbortController()
    const TIMEOUT = Symbol('timeout')
    const CANCELLED = Symbol('cancelled')
    let timedOut = false
    let cancelled = false
    let interruptResolve
    const interrupt = new Promise((resolve) => {
      interruptResolve = resolve
    })
    const onAbort = () => {
      cancelled = true
      controller.abort()
      interruptResolve(CANCELLED)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    let timer = setTimeout(() => {
      timedOut = true
      controller.abort()
      interruptResolve(TIMEOUT)
    }, waitMs)
    const work = Promise.resolve().then(() => {
      if (controller.signal.aborted) {
        const error = new Error('OpenCode credential read was aborted')
        error.name = 'AbortError'
        throw error
      }
      return fetchImpl(url, {
        method: 'GET',
        headers: headerMap(serverHandle, serverPassword),
        signal: controller.signal,
      })
    })
    work.catch(() => {})
    try {
      const response = await Promise.race([work, interrupt])
      // Cancellation wins even when a timeout and an abort land together.
      if (cancelled || signal?.aborted || response === CANCELLED) return { code: ERROR_CODES.CANCELLED }
      if (response === TIMEOUT) return { code: ERROR_CODES.TIMEOUT }
      const status = typeof response?.status === 'number' ? response.status : undefined
      if (response?.ok === false || (status !== undefined && status >= 400)) {
        return { code: status === 401 || status === 403 ? ERROR_CODES.AUTH_FAILED : ERROR_CODES.SPAWN_FAILED }
      }
      // The body read is part of the bounded read. A server can send headers
      // and then stall the body forever, so it must race the same interrupt.
      const bodyWork = Promise.resolve().then(async () => {
        if (typeof response?.json === 'function') return await response.json()
        if (typeof response?.text === 'function') return JSON.parse(await response.text())
        return response
      })
      bodyWork.catch(() => {})
      const payload = await Promise.race([bodyWork, interrupt])
      if (cancelled || signal?.aborted || payload === CANCELLED) return { code: ERROR_CODES.CANCELLED }
      if (payload === TIMEOUT) return { code: ERROR_CODES.TIMEOUT }
      const map = activeById(payload)
      activeCache = { at: now(), map }
      return { active: map }
    } catch (error) {
      if (cancelled || signal?.aborted || error?.name === 'AbortError') return { code: ERROR_CODES.CANCELLED }
      if (timedOut) return { code: ERROR_CODES.TIMEOUT }
      return { code: error?.code === ERROR_CODES.PARSE_CHANGED ? ERROR_CODES.PARSE_CHANGED : ERROR_CODES.SPAWN_FAILED }
    } finally {
      clearTimeout(timer)
      timer = undefined
      signal?.removeEventListener('abort', onAbort)
    }
  }

  function rowFor(integration, connection, activeMap, selectedIds) {
    const isEnv = connection.type === 'env'
    const id = `${PROVIDER}:${connection.credentialId}`
    const status = accountStatusOf(connection.status, connection.authType)
    const row = {
      id,
      provider: PROVIDER,
      label: connection.label,
      authType: connection.authType,
      status,
      bindingKind: isEnv ? 'unknown' : 'opencodeCredential',
      activeScope: PROVIDERS.opencode.activeScope,
      selected: false,
      inUseBySessions: 0,
      readOnlyReason: isEnv
        ? `From ${connection.envNames.length > 0 ? connection.envNames.join(', ') : 'the environment'}; managed by the environment`
        : READ_ONLY_REASON,
      integrationId: integration.integrationId,
      integrationName: integration.integrationName,
      group: integration.integrationName,
      credentialId: connection.credentialId,
      method: connection.method,
    }
    if (!isEnv) {
      row.binding = {
        kind: 'opencodeCredential',
        integrationId: integration.integrationId,
        credentialId: connection.credentialId,
      }
    }
    const detail = statusDetailOf(status)
    if (detail) row.statusDetail = detail

    let active = connection.active
    if (activeMap && activeMap.has(connection.credentialId)) {
      active = activeMap.get(connection.credentialId) === true
    }
    if (active === true || active === false) row.active = active
    // `active` is authoritative when present. Without a server, a registry row
    // may still name the selected account; labels are never used as a key.
    row.selected = active === true || (active === undefined && selectedIds.has(id))
    return row
  }

  function activeRows(integrations, activeMap, selectedIds) {
    const accounts = []
    const groups = []
    for (const integration of integrations) {
      const rows = integration.connections.map((connection) =>
        rowFor(integration, connection, activeMap, selectedIds),
      )
      groups.push({
        integrationId: integration.integrationId,
        name: integration.integrationName,
        accounts: rows,
      })
      accounts.push(...rows)
    }
    return { accounts, groups }
  }

  /**
   * List OpenCode credentials grouped by integration. The CLI is the row
   * source; an optional private-server fetch only fills the active flag. A
   * failed optional fetch is a warning, never a reason to guess.
   *
   * @param {{route?: object|string, accounts?: object|object[], signal?: AbortSignal, selection?: object|string}} [input]
   */
  async function listAccounts(input = {}, extra = {}) {
    const args = listInput(input, extra)
    const checkedAt = now()
    const route = args.route ?? factoryRoute
    if (args.signal?.aborted) {
      return errorResult(ERROR_CODES.CANCELLED, 'OpenCode account listing was cancelled', checkedAt)
    }

    const captured = await runAuthList(route, args.signal)
    if (captured.kind === 'cancelled') {
      return errorResult(ERROR_CODES.CANCELLED, 'OpenCode account listing was cancelled', checkedAt)
    }
    if (captured.kind === 'timeout') {
      return errorResult(ERROR_CODES.TIMEOUT, 'OpenCode auth list timed out', checkedAt)
    }
    if (captured.kind === 'error') {
      const message = captured.code === ERROR_CODES.CLI_MISSING
        ? 'The OpenCode CLI is not available'
        : 'OpenCode auth list failed'
      return errorResult(captured.code, message, checkedAt)
    }

    // A non-zero exit is never trusted as a complete credential set, even when
    // the child happened to print parseable JSON.
    const exitCode = isPlainObject(captured.result) && Number.isInteger(captured.result.code)
      ? captured.result.code
      : 0
    if (exitCode !== 0) {
      return errorResult(ERROR_CODES.SPAWN_FAILED, 'OpenCode auth list failed', checkedAt)
    }

    let result
    try {
      result = stdoutOf(captured.result)
    } catch {
      return errorResult(ERROR_CODES.PARSE_CHANGED, 'OpenCode auth list output changed', checkedAt)
    }

    let integrations
    try {
      integrations = parseAuthList(result)
    } catch {
      return errorResult(ERROR_CODES.PARSE_CHANGED, 'OpenCode auth list output changed', checkedAt)
    }

    const warnings = []
    const selectedIds = new Set([
      ...selectedIdsFrom(args.accounts),
      ...selectedIdsFrom(args.selection),
    ])
    let activeMap
    const active = await readActiveFlags(args.signal)
    if (active.code === ERROR_CODES.CANCELLED) {
      return errorResult(ERROR_CODES.CANCELLED, 'OpenCode account listing was cancelled', checkedAt)
    }
    if (active.code) {
      warnings.push(redactAccountText(`${active.code}: the active OpenCode credential could not be read`))
    } else if (active.active) {
      activeMap = active.active
    }

    const { accounts, groups } = activeRows(integrations, activeMap, selectedIds)
    return {
      provider: PROVIDER,
      status: accounts.length > 0 ? 'ok' : 'empty',
      accounts,
      groups,
      // Friendly alias for consumers that call the grouping "integrations".
      integrations: groups,
      warnings,
      errors: [],
      checkedAt,
      code: accounts.length > 0 ? ERROR_CODES.OK : ERROR_CODES.EMPTY,
    }
  }

  function resolveAccount(args) {
    const candidates = rowsFrom(args.accounts)
    const accountId = typeof args.accountId === 'string'
      ? args.accountId
      : typeof args.account === 'string'
        ? args.account
        : undefined
    const id = typeof args.account?.id === 'string' ? args.account.id : accountId
    if (!id && !isPlainObject(args.account)) return undefined
    const match = candidates.find((row) => {
      if (!isPlainObject(row)) return false
      if (row.id === id) return true
      const credentialId = row.credentialId ?? row.binding?.credentialId
      return typeof credentialId === 'string'
        && (credentialId === id || `${PROVIDER}:${credentialId}` === id)
    })
    if (match) return match
    if (isPlainObject(args.account)) {
      const credentialId = args.account.credentialId ?? args.account.binding?.credentialId
      return {
        ...args.account,
        id: typeof args.account.id === 'string'
          ? args.account.id
          : typeof credentialId === 'string'
            ? `${PROVIDER}:${credentialId}`
            : undefined,
      }
    }
    if (accountId) return { id: accountId }
    return undefined
  }

  /**
   * Report one row's status in the S0 `ACCOUNT_STATUS` vocabulary. Callers may
   * pass a row from `listAccounts`, a registry row, an id, or a cached
   * `accounts` array. An expired OAuth token is not inferred; only an explicit
   * `needs_auth` status can produce `signed-out`.
   *
   * @param {{route?: object|string, account?: object|string, accountId?: string, accounts?: object|object[], signal?: AbortSignal}} [input]
   */
  async function statusAccount(input = {}, extra = {}) {
    const args = statusInput(input, extra)
    const checkedAt = now()
    let account = resolveAccount(args)
    let code

    const suppliedStatus = account && typeof account.status === 'string'
      && (STATUS_VALUES.has(account.status) || ACCOUNT_STATUS_VALUES.has(account.status))
      ? account.status
      : undefined
    if (!suppliedStatus) {
      const listed = await listAccounts({
        route: args.route,
        accounts: args.accounts,
        signal: args.signal,
      })
      if (listed.status === 'error') {
        return {
          provider: PROVIDER,
          status: 'unknown',
          statusDetail: 'OpenCode credential status is unknown',
          detail: 'OpenCode credential status is unknown',
          accountId: account?.id,
          checkedAt,
          code: listed.code,
          error: listed.error,
        }
      }
      account = listed.accounts.find((row) => {
        if (!isPlainObject(row)) return false
        if (row.id === account?.id) return true
        const credentialId = row.credentialId ?? row.binding?.credentialId
        return typeof credentialId === 'string'
          && (credentialId === account?.id || `${PROVIDER}:${credentialId}` === account?.id)
      })
    }

    if (!account) {
      return {
        provider: PROVIDER,
        status: 'unknown',
        statusDetail: 'No matching OpenCode credential was found',
        detail: 'No matching OpenCode credential was found',
        checkedAt,
        code: ERROR_CODES.INVALID_INPUT,
      }
    }

    const status = normalizedAccountStatus(account.status, account.authType)
    const detail = redactAccountText(statusDetailOf(status, account.statusDetail) ?? '')
    if (status === 'unknown' && !account.statusDetail && account.method) {
      code = ERROR_CODES.PARSE_CHANGED
    }
    const projected = projectAccountView(account, {
      selected: account.selected === true,
      status,
      statusDetail: detail,
      activeScope: account.activeScope,
      inUseBySessions: account.inUseBySessions,
      readOnlyReason: account.readOnlyReason,
    })
    return {
      provider: PROVIDER,
      status,
      ...(detail !== '' ? { statusDetail: detail } : {}),
      detail,
      accountId: account.id,
      credentialId: account.credentialId,
      checkedAt,
      ...(code ? { code, error: { code, message: 'OpenCode credential status is unknown' } } : {}),
      // Never echo the caller's raw row: only the AccountView allowlist crosses.
      ...(projected ? { account: projected } : {}),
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
    binding: PROVIDERS.opencode.binding,
    activeScope: PROVIDERS.opencode.activeScope,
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
    id: PROVIDER,
    provider: PROVIDER,
    label: PROVIDERS.opencode.label,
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
