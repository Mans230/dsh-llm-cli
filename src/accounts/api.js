/**
 * WP21: accounts HTTP API owner/CSRF gate.
 *
 * This module owns only the trust boundary in front of the accounts read and
 * action handlers. It deliberately does not parse the POST body, build an
 * inventory, start a login or probe a CLI: those jobs belong to WP22/WP23/WP50.
 * A refused request therefore cannot create work or reveal operation state.
 *
 * Authentication is local-loopback or a live Harness owner peer. A dashboard
 * token, setup token, update token or the dedicated accounts action token is
 * never a principal. The action token is an additional POST guard that is
 * handed out only by an authenticated inventory GET, compared timing-safely,
 * and accepted only from `x-llm-cli-accounts`.
 *
 * The local-browser Origin fallback is intentionally narrow: `Host` must
 * already have passed the loopback check, and `Origin` must equal that
 * validated request origin (or the bound server origin). Remote requests must
 * match the configured trusted origin exactly; there is no forwarded-header or
 * Host fallback.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  DEFAULT_LIMITS,
  createRateLimiter,
  mapErrorToHttp,
  parseAccountsAction,
  parseAccountsQuery,
  retryAfterSeconds,
} from './api-validation.js'

/** The only request header allowed to carry the dedicated action token. */
export const ACCOUNTS_ACTION_HEADER = 'x-llm-cli-accounts'

/** Non-overridable headers for every accounts response. */
export const ACCOUNTS_COMMON_HEADERS = Object.freeze({
  'Cache-Control': 'no-store, private',
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  Vary: 'Cookie, Origin',
})
/** Contract spelling used by the clarifications/tests. */
export const COMMON_HEADERS = ACCOUNTS_COMMON_HEADERS

const CANONICAL_PATH = '/llm-cli/accounts.json'
const ALIAS_PATH = '/llm-cli/accounts'
const FORWARDED_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'cf-connecting-ip',
  'true-client-ip',
  'x-real-ip',
]
const ORIGIN_SOURCES = new Set(['absent', 'validated-local', 'configured-remote'])
const HTTP_STATUS = Object.freeze({
  OK: 200,
  EMPTY: 200,
  NOT_SUPPORTED: 200,
  AUTH_FAILED: 200,
  PARSE_CHANGED: 200,
  POLICY_BLOCKED: 200,
  PARTIAL: 200,
  INVALID_INPUT: 400,
  CANCELLED: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  CLI_MISSING: 409,
  REGISTRY_DEGRADED: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  SPAWN_FAILED: 502,
  UNAVAILABLE: 503,
  TIMEOUT: 504,
})

const NEVER_ABORTED = new AbortController().signal

function lowerHeaders(request) {
  const headers = Object.fromEntries(
    Object.entries(request?.headers ?? {}).map(([key, value]) => [String(key).toLowerCase(), value]),
  )
  return headers
}

function headerValue(headers, name) {
  const value = headers[name]
  if (Array.isArray(value)) return value.length === 1 ? value[0] : undefined
  return typeof value === 'string' ? value : undefined
}

/** Existing index.js/isLoopbackRequest semantics, copied so api.js stays independent. */
export function isLocalRequest(request) {
  const headers = lowerHeaders(request)
  if (FORWARDED_HEADERS.some((key) => headers[key] !== undefined)) return false
  if (headers.host !== undefined) {
    try {
      const hostname = new URL(`http://${headers.host}`).hostname.toLowerCase()
      if (hostname !== 'localhost' && hostname !== '[::1]' && !/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
        return false
      }
    } catch {
      return false
    }
  }
  const raw = String(request?.socket?.remoteAddress ?? '')
  const address = raw.startsWith('::ffff:') ? raw.slice(7) : raw
  return address === '::1' || address === 'localhost' || address.startsWith('127.')
}

/** A live Harness owner peer, or undefined. Token-only readers never qualify. */
export function isLiveOwnerPeer(peer) {
  const principal = peer?.principal
  if (principal?.kind !== 'owner') return undefined
  if (peer?.signal?.aborted !== false) return undefined
  const identity = principal.subject ?? principal.sub ?? principal.id ?? principal.name ?? 'peer'
  return { subject: String(identity), signal: peer.signal }
}

function originError(message) {
  const error = new Error(message)
  error.code = 'FORBIDDEN'
  error.status = 403
  return error
}

function parseOriginValue(raw, label = 'Origin') {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string' || raw.trim() === '') throw originError(`${label} is not a valid origin`)
  const text = raw.trim()
  if (text.toLowerCase() === 'null') throw originError(`${label} is null`)
  let url
  try {
    url = new URL(text)
  } catch {
    throw originError(`${label} is not a valid origin`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw originError(`${label} must be http or https`)
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw originError(`${label} must be a bare origin`)
  }
  return url.origin
}

function configuredOrigin(options) {
  const candidates = [
    options.trustedOrigin,
    options.publicOrigin,
    options.dashboardOrigin,
    options.serverOrigin,
    options.config?.trustedOrigin,
    options.config?.publicOrigin,
    options.config?.dashboardOrigin,
  ]
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue
    try {
      return parseOriginValue(candidate, 'configured origin')
    } catch {
      // A malformed configuration cannot be used as a trust anchor.
      return undefined
    }
  }
  return undefined
}

function boundOrigin(options) {
  const candidates = [
    options.boundOrigin,
    options.serverOrigin,
    options.webServer?.origin,
    options.webServer?.url,
    options.config?.boundOrigin,
    options.config?.publicUrl,
  ]
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue
    try {
      return parseOriginValue(candidate, 'bound origin')
    } catch {
      return undefined
    }
  }
  return undefined
}

function requestOrigins(request) {
  const headers = lowerHeaders(request)
  const host = headerValue(headers, 'host')
  if (!host) return []
  const scheme = request?.protocol === 'https' || request?.socket?.encrypted === true ? 'https' : 'http'
  try {
    const url = new URL(`${scheme}://${host}`)
    // Host must be a plain authority; URL normalization already rejects most
    // malformed values, but paths/credentials here would be contradictory.
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return []
    return [url.origin]
  } catch {
    // An unparseable Host cannot establish a local origin.
    return []
  }
}

function normalizeOriginResult(value, remote) {
  if (value === undefined || value === null) return { value: null, source: 'absent' }
  if (typeof value === 'string') {
    return {
      value: parseOriginValue(value),
      source: remote ? 'configured-remote' : 'validated-local',
    }
  }
  if (typeof value !== 'object') throw originError('origin helper returned an invalid value')
  const source = ORIGIN_SOURCES.has(value.source) ? value.source : 'absent'
  if (value.value === undefined || value.value === null) {
    if (source !== 'absent') throw originError('origin helper returned an empty origin')
    return { value: null, source: 'absent' }
  }
  const parsed = parseOriginValue(value.value)
  if (source === 'absent') throw originError('origin helper marked a present origin absent')
  return { value: parsed, source }
}

/** Default Origin validator: strict configured origin remotely, Host locally. */
export function validateRequestOrigin(request, context = {}, options = {}) {
  const remote = context.remote === true
  const headers = lowerHeaders(request)
  if (Array.isArray(headers.origin)) throw originError('multiple Origin headers are refused')
  const raw = headerValue(headers, 'origin')
  if (raw === undefined) return { value: null, source: 'absent' }
  const parsed = parseOriginValue(raw)
  if (remote) {
    const expected = configuredOrigin(options)
    if (!expected || parsed !== expected) throw originError('remote Origin is not the configured origin')
    const host = headerValue(headers, 'host')
    if (host) {
      let hostOrigin
      try {
        const hostUrl = new URL(`http://${host}`)
        if (hostUrl.username || hostUrl.password || hostUrl.pathname !== '/' || hostUrl.search || hostUrl.hash) {
          throw new Error('invalid host')
        }
        hostOrigin = hostUrl
      } catch {
        throw originError('remote Host is contradictory')
      }
      const expectedUrl = new URL(expected)
      const expectedPort = expectedUrl.port || (expectedUrl.protocol === 'https:' ? '443' : '80')
      const hostPort = hostOrigin.port || expectedPort
      if (hostOrigin.hostname.toLowerCase() !== expectedUrl.hostname.toLowerCase() || hostPort !== expectedPort) {
        throw originError('remote Host contradicts the configured origin')
      }
    }
    return { value: parsed, source: 'configured-remote' }
  }
  const allowed = new Set(requestOrigins(request))
  const bound = boundOrigin(options)
  if (bound) allowed.add(bound)
  if (allowed.size === 0 || !allowed.has(parsed)) throw originError('local Origin is not the validated request origin')
  return { value: parsed, source: 'validated-local' }
}

function buildHeaders(extra = {}, existing = {}) {
  const headers = {}
  const incoming = existing && typeof existing === 'object' ? existing : {}
  for (const [key, value] of Object.entries(incoming)) {
    const name = String(key).toLowerCase()
    if (name === 'etag' || name === 'last-modified') continue
    if (name.startsWith('access-control-')) continue
    if (value !== undefined) headers[name] = value
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    const name = String(key).toLowerCase()
    if (name === 'etag' || name === 'last-modified') continue
    if (name.startsWith('access-control-')) continue
    if (value !== undefined) headers[name] = value
  }
  const vary = []
  for (const part of String(headers.vary ?? '').split(',')) {
    const value = part.trim()
    if (!value) continue
    if (!vary.some((entry) => entry.toLowerCase() === value.toLowerCase())) vary.push(value)
  }
  for (const value of ['Cookie', 'Origin']) {
    if (!vary.some((entry) => entry.toLowerCase() === value.toLowerCase())) vary.push(value)
  }
  headers.vary = vary.join(', ')
  headers['cache-control'] = ACCOUNTS_COMMON_HEADERS['Cache-Control']
  headers['content-type'] = ACCOUNTS_COMMON_HEADERS['Content-Type']
  headers['x-content-type-options'] = ACCOUNTS_COMMON_HEADERS['X-Content-Type-Options']
  return headers
}

function send(response, status, body, extraHeaders = {}, existingHeaders = {}) {
  const headers = buildHeaders(extraHeaders, existingHeaders)
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? null)
  if (response && (typeof response.writeHead === 'function' || typeof response.end === 'function')) {
    if (response.headersSent || response.writableEnded) {
      try {
        response.end?.()
      } catch {
        // The socket is already gone.
      }
      return response
    }
    if (typeof response.writeHead === 'function') response.writeHead(status, headers)
    else {
      for (const [name, value] of Object.entries(headers)) response.setHeader?.(name, value)
    }
    response.end(text)
    return response
  }
  if (typeof Response === 'function') return new Response(text, { status, headers })
  return { status, headers, body: text }
}

function errorBody(code, message) {
  return { ok: false, status: 'error', code, error: { code, message } }
}

function sendError(response, status, code, message, extraHeaders = {}, existingHeaders = {}) {
  return send(response, status, errorBody(code, message), extraHeaders, existingHeaders)
}

function retryHeaders(retryAfterMs) {
  return { 'retry-after': retryAfterSeconds(retryAfterMs) }
}

function sendValidationFailure(response, result) {
  const extra = Number.isFinite(result?.retryAfterMs) ? retryHeaders(result.retryAfterMs) : {}
  const code = String(result?.code ?? 'INVALID_INPUT')
  const message = String(result?.message ?? 'the accounts request is invalid')
  return sendError(response, Number(result?.status ?? statusForError(result)), code, message, extra)
}

function statusForError(error) {
  const status = Number(error?.status ?? error?.httpStatus)
  if (Number.isSafeInteger(status) && status >= 400 && status <= 599) return status
  return mapErrorToHttp(error?.code)
}

function errorCodeFor(error, status) {
  const code = String(error?.code ?? '')
  if (Object.hasOwn(HTTP_STATUS, code) && typeof code === 'string') return code
  if (status === 403) return 'FORBIDDEN'
  if (status === 400) return 'INVALID_INPUT'
  if (status === 401) return 'UNAUTHORIZED'
  if (status === 404) return 'NOT_FOUND'
  if (status === 405) return 'METHOD_NOT_ALLOWED'
  if (status === 413) return 'PAYLOAD_TOO_LARGE'
  if (status === 415) return 'UNSUPPORTED_MEDIA_TYPE'
  if (status === 429) return 'RATE_LIMITED'
  if (status === 503) return 'UNAVAILABLE'
  return 'INTERNAL'
}

function jsonContentType(request) {
  const headers = lowerHeaders(request)
  const raw = headerValue(headers, 'content-type')
  if (typeof raw !== 'string') return false
  const parts = raw.split(';').map((part) => part.trim().toLowerCase()).filter(Boolean)
  if (parts[0] !== 'application/json') return false
  for (const parameter of parts.slice(1)) {
    const [name, rawValue] = parameter.split('=').map((part) => part.trim())
    const value = String(rawValue ?? '').replace(/^"|"$/g, '')
    if (name !== 'charset') return false
    if (!['utf-8', 'utf8'].includes(value)) return false
  }
  return true
}

function tokenMatches(given, expected) {
  if (typeof given !== 'string' || given.length === 0) return false
  if (typeof expected !== 'string' || expected.length === 0) return false
  const left = Buffer.from(given)
  const right = Buffer.from(expected)
  if (left.length !== right.length) {
    // Still touch both buffers once so an early length exit is not the only
    // work done; the token length itself is not secret.
    timingSafeEqual(left, left)
    return false
  }
  return timingSafeEqual(left, right)
}

function requestUrl(request) {
  try {
    return new URL(String(request?.url ?? ''), 'http://localhost')
  } catch {
    return new URL('http://localhost/')
  }
}

function isCrossSite(request) {
  return String(lowerHeaders(request)['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site'
}

async function delegatedPayload(value) {
  if (value === undefined || value === null) {
    return { status: HTTP_STATUS.UNAVAILABLE, body: errorBody('UNAVAILABLE', 'accounts handler is unavailable'), headers: {} }
  }
  if (
    typeof value === 'object' &&
    typeof value.status === 'number' &&
    value.headers &&
    typeof value.headers.get === 'function' &&
    typeof value.text === 'function'
  ) {
    const headers = {}
    value.headers.forEach((headerValue, name) => {
      headers[name] = headerValue
    })
    return { status: value.status, body: await value.text(), headers }
  }
  if (typeof value === 'object' && typeof value.status === 'number' && (typeof value.body === 'string' || value.json !== undefined)) {
    return {
      status: value.status,
      body: typeof value.body === 'string' ? value.body : JSON.stringify(value.json ?? null),
      headers: value.headers ?? {},
    }
  }
  if (typeof value === 'string') return { status: 200, body: value, headers: {} }
  return { status: 200, body: JSON.stringify(value), headers: {} }
}

function injectActionToken(body, token) {
  try {
    const value = JSON.parse(body)
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // The gate owns the token; never let a delegate advertise a different
      // value that the POST check would reject.
      value.actionToken = token
      return JSON.stringify(value)
    }
  } catch {
    // A handler that did not return JSON has no place for the token; the
    // response still gets the common headers below.
  }
  return body
}

function newActionToken(options) {
  if (typeof options.randomActionToken === 'function') {
    const value = options.randomActionToken()
    if (typeof value === 'string' && value.length >= 16) return value
  }
  return randomBytes(32).toString('base64url')
}

/**
 * Build the accounts API gate. `register(webServer)` attaches the two exact
 * routes; the other methods are exposed for host integration and tests.
 *
 * @param {{
 *   webServer?: {register?: Function, origin?: string, url?: string},
 *   manager?: object,
 *   actions?: object,
 *   read?: {inventory?: Function, operation?: Function},
 *   action?: Function|{post?: Function},
 *   local?: Function|boolean,
 *   owner?: Function,
 *   origin?: Function,
 *   trustedOrigin?: string,
 *   boundOrigin?: string,
 *   logger?: object,
 * }} [options]
 */
export function createAccountsApi(options = {}) {
  const limits = {
    ...DEFAULT_LIMITS,
    ...(options.limits ?? {}),
    rate: { ...DEFAULT_LIMITS.rate, ...(options.limits?.rate ?? {}) },
  }
  const rateLimiter = options.rateLimiter ?? createRateLimiter({ limits: limits.rate, now: options.now })
  const state = {
    disposed: false,
    disposers: [],
    registeredWith: undefined,
    token: newActionToken(options),
  }
  const webServer = options.webServer
  const ownerHelper = typeof options.owner === 'function'
    ? options.owner
    : (_request, peer) => isLiveOwnerPeer(peer)
  const originHelper = typeof options.origin === 'function'
    ? options.origin
    : (request, context) => validateRequestOrigin(request, context, {
      ...options,
      webServer: state.registeredWith ?? webServer,
    })

  function localCheck(request, peer) {
    if (typeof options.local === 'boolean') return options.local
    if (typeof options.local === 'function') return options.local(request, peer) === true
    return isLocalRequest(request)
  }

  async function ownerCheck(request, peer) {
    const value = await ownerHelper(request, peer)
    if (!value) return undefined
    if (value === true) {
      const fallback = isLiveOwnerPeer(peer)
      return fallback
    }
    if (typeof value === 'object') {
      const identity = value.subject ?? value.sub ?? value.id ?? value.name ?? peer?.principal?.subject ?? 'peer'
      const signal = value.signal ?? peer?.signal
      if (!signal || signal.aborted !== false) return undefined
      return { subject: String(identity), signal }
    }
    return undefined
  }

  async function originCheck(request, context) {
    const value = await originHelper(request, context)
    return normalizeOriginResult(value, context.remote === true)
  }

  function buildPrincipal(local, owner, origin) {
    const signal = local ? (owner?.signal ?? NEVER_ABORTED) : owner.signal
    const principal = {
      kind: local ? 'local' : 'owner',
      subject: local ? 'local' : `owner:${owner.subject}`,
      remote: !local,
      canManage: true,
      canEnterSecrets: local,
      canDeleteData: local,
      canResetRegistry: local,
      origin: Object.freeze({ value: origin.value, source: origin.source }),
      signal,
    }
    return Object.freeze(principal)
  }

  function unavailable(response, message = 'accounts endpoint is not configured') {
    return sendError(response, HTTP_STATUS.UNAVAILABLE, 'UNAVAILABLE', message)
  }

  async function authorized(request, peer, route, url) {
    const method = String(request?.method ?? 'GET').toUpperCase()
    const jsonRoute = route === 'json'
    if (jsonRoute ? !['GET', 'POST'].includes(method) : method !== 'POST') {
      return {
        error: {
          status: 405,
          code: 'METHOD_NOT_ALLOWED',
          message: 'method not allowed',
          extra: { allow: jsonRoute ? 'GET, POST' : 'POST' },
        },
      }
    }

    const forced = method === 'GET' && url.searchParams.get('force') === '1'
    if ((method === 'POST' || forced) && isCrossSite(request)) {
      return { error: { status: 403, code: 'FORBIDDEN', message: 'cross-site request refused' } }
    }

    let local
    try {
      local = localCheck(request, peer) === true
    } catch {
      local = false
    }
    let owner
    if (!local) {
      try {
        owner = await ownerCheck(request, peer)
      } catch {
        owner = undefined
      }
    }
    if (!local && !owner) {
      return { error: { status: 403, code: 'FORBIDDEN', message: 'owner access required' } }
    }

    let origin
    try {
      origin = await originCheck(request, { remote: !local })
    } catch {
      return { error: { status: 403, code: 'FORBIDDEN', message: 'request origin refused' } }
    }

    const principal = buildPrincipal(local, owner, origin)
    if (principal.signal.aborted) {
      return { error: { status: 403, code: 'FORBIDDEN', message: 'owner access revoked' } }
    }

    if (method === 'POST') {
      if (!jsonContentType(request)) {
        return { error: { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'application/json is required' } }
      }
      const presented = headerValue(lowerHeaders(request), ACCOUNTS_ACTION_HEADER)
      if (!tokenMatches(presented, state.token)) {
        return {
          error: {
            status: 403,
            code: 'FORBIDDEN',
            message: 'a valid accounts action token is required',
          },
        }
      }
    }

    return { method, principal, url }
  }

  async function handle(request, response, peer, route) {
    try {
      if (state.disposed) return unavailable(response, 'accounts endpoint is disposed')
      const url = requestUrl(request)
      const gate = await authorized(request, peer, route, url)
      if (gate.error) {
        const { status, code, message, extra } = gate.error
        return sendError(response, status, code, message, extra)
      }

      if (gate.method === 'GET') {
        const parsedQuery = parseAccountsQuery(request, { limits, url })
        if (!parsedQuery.ok) return sendValidationFailure(response, parsedQuery)
        const query = parsedQuery.value
        const key = query.kind === 'operation'
          ? `${gate.principal.subject}|${query.operationId}`
          : gate.principal.subject
        const bucket = query.kind === 'operation' ? 'poll' : query.force ? 'force' : 'read'
        const allowance = rateLimiter.take(bucket, key)
        if (!allowance.ok) return sendValidationFailure(response, allowance)

        if (query.kind === 'operation') {
          if (typeof options.read?.operation !== 'function') return unavailable(response)
          const result = await options.read.operation(request, gate.principal, query.operationId)
          if (gate.principal.signal.aborted) {
            return sendError(response, 403, 'FORBIDDEN', 'owner access revoked')
          }
          const payload = await delegatedPayload(result)
          return send(response, payload.status, payload.body, payload.headers)
        }
        if (typeof options.read?.inventory !== 'function') return unavailable(response)
        const result = await options.read.inventory(request, gate.principal, {
          actionToken: state.token,
          query,
        })
        if (gate.principal.signal.aborted) {
          return sendError(response, 403, 'FORBIDDEN', 'owner access revoked')
        }
        const payload = await delegatedPayload(result)
        const body = payload.status >= 200 && payload.status < 300
          ? injectActionToken(payload.body, state.token)
          : payload.body
        return send(response, payload.status, body, payload.headers)
      }

      const post = typeof options.action === 'function' ? options.action : options.action?.post
      if (typeof post !== 'function') return unavailable(response)
      const parsedAction = await parseAccountsAction(request, {
        limits,
        principal: gate.principal,
        signal: gate.principal.signal,
      })
      if (!parsedAction.ok) return sendValidationFailure(response, parsedAction)
      // A cancel is capped by its own bucket and never consumes a mutation
      // start slot; every other action is one mutation admission.
      const bucket = parsedAction.value.action === 'cancel' ? 'cancel' : 'mutation'
      const allowance = rateLimiter.take(bucket, gate.principal.subject)
      if (!allowance.ok) return sendValidationFailure(response, allowance)
      const result = await post(request, gate.principal, parsedAction.value)
      if (gate.principal.signal.aborted) {
        return sendError(response, 403, 'FORBIDDEN', 'owner access revoked')
      }
      const payload = await delegatedPayload(result)
      return send(response, payload.status, payload.body, payload.headers)
    } catch (error) {
      const status = statusForError(error)
      const code = errorCodeFor(error, status)
      const message = status >= 500
        ? 'accounts request failed'
        : String(error?.message ?? 'accounts request failed')
      // Do not echo internal paths, native ids or token material on 500.
      const extra = Number.isFinite(error?.retryAfterMs) ? retryHeaders(error.retryAfterMs) : {}
      return sendError(response, status, code, message, extra)
    }
  }

  function register(server = webServer) {
    if (state.disposed) return []
    if (!server || typeof server.register !== 'function') {
      throw new TypeError('accounts API needs a webServer with register()')
    }
    if (state.registeredWith === server) return state.disposers
    if (state.registeredWith !== undefined) {
      throw new TypeError('accounts API is already registered with another webServer')
    }
    state.registeredWith = server
    const add = (route) => {
      const dispose = server.register(route)
      state.disposers.push(typeof dispose === 'function' ? dispose : () => {})
    }
    add({
      kind: 'exact',
      path: CANONICAL_PATH,
      auth: 'required',
      allow: 'GET, POST',
      handler: (request, response, peer) => handle(request, response, peer, 'json'),
    })
    add({
      kind: 'exact',
      path: ALIAS_PATH,
      auth: 'required',
      allow: 'POST',
      handler: (request, response, peer) => handle(request, response, peer, 'alias'),
    })
    return state.disposers
  }

  function dispose() {
    if (state.disposed) return Promise.resolve()
    state.disposed = true
    state.token = ''
    for (const disposeRoute of state.disposers.splice(0)) {
      try {
        disposeRoute()
      } catch {
        // A host route disposer that is already gone is already released.
      }
    }
    return Promise.resolve()
  }

  return {
    get actionToken() { return state.token },
    get routes() { return [...state.disposers] },
    get limits() { return limits },
    get rateLimiter() { return rateLimiter },
    register,
    handle,
    dispose,
  }
}

/**
 * Contract export: attach the routes and return the host route disposers.
 * When called by the lazy wiring seam (no `webServer` yet), the API object is
 * returned so WP31a can call `register(webServer)` later.
 */
export function registerAccountsApi(options = {}) {
  const api = createAccountsApi(options)
  if (!options.webServer) return api
  const disposers = api.register(options.webServer)
  const disposeAll = () => api.dispose()
  disposers.dispose = disposeAll
  disposers.api = api
  return disposers
}
