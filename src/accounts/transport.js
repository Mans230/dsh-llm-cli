/**
 * Bounded transport boundary for account reads and mutations.
 *
 * Three seams are exposed to the provider adapters (WP15-19, WP41-46):
 *
 *   - `runCapture(route, args, options)` spawns one CLI and captures stdout /
 *     stderr with a hard wall clock, a byte cap and a process-tree kill. It is
 *     signature-compatible with the host's `runCapture` so adapters can accept
 *     either, but it never adds a shell and never spawns unbounded.
 *   - `createRpc(config).rpc(method, params, options)` speaks newline-delimited
 *     JSON to one allowlisted set of methods. There is no arbitrary method or
 *     endpoint: a name outside `methods` is refused before any process starts.
 *   - `createBoundedFetch(config).fetch(routeId, options)` calls one fixed
 *     origin and one declared method per route. The caller supplies route
 *     parameters only; path segments are percent-encoded and traversal is
 *     refused. Bodies are read through the same deadline/abort race as process
 *     output and are hard-capped.
 *
 * Every error message is value-free. CLI output, HTTP bodies, URLs, argv and
 * remote RPC error text never enter an error, so a caller cannot accidentally
 * echo a credential into a log or an HTTP response.
 *
 * Cancellation wins over a timeout that lands in the same turn, matching the
 * existing adapter convention ("cancellation wins even when a timeout and an
 * abort land together").
 */
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { AccountError, ERROR_CODES } from './types.js'

/** Finite defaults used when a caller does not request a lower budget. */
export const TRANSPORT_LIMITS = Object.freeze({
  /** Capture defaults and absolute ceiling (ms). */
  captureMs: 30_000,
  rpcMs: 60_000,
  httpMs: 10_000,
  maxTimeoutMs: 600_000,
  /** Capture caps (bytes). stdout over the cap rejects; stderr keeps a tail. */
  captureBytes: 8 * 1024 * 1024,
  stderrBytes: 64 * 1024,
  httpBytes: 1024 * 1024,
  rpcBytes: 8 * 1024 * 1024,
  rpcLineBytes: 1024 * 1024,
  httpBodyBytes: 64 * 1024,
  /** Bounded settle windows so a wedged pipe cannot keep a call pending. */
  closeGraceMs: 250,
  killSettleMs: 1_500,
  /** Longest single URL path parameter. */
  maxSegmentLength: 512,
})

const CAPTURE = 'capture'
const RPC = 'rpc call'
const HTTP = 'http request'

/** Transport-only codes from the contract's §4.8 additions. */
const TRANSPORT_ONLY_CODES = Object.freeze([
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'INTERNAL',
  'UNAVAILABLE',
])
const KNOWN_CODES = new Set([...Object.values(ERROR_CODES), ...TRANSPORT_ONLY_CODES])

/**
 * A transport failure. It is still an `AccountError` for every inherited code,
 * so adapters that narrow with `isAccountError` keep working; the transport
 * additions preserve their code instead of being coerced to INVALID_INPUT.
 */
export class TransportError extends AccountError {
  /**
   * @param {string} code one of `ERROR_CODES` or the transport additions
   * @param {string} message pre-redacted, value-free text
   */
  constructor(code, message) {
    super(code, message)
    this.name = 'TransportError'
    if (KNOWN_CODES.has(code)) this.code = code
  }
}

function transportError(code, message) {
  return new TransportError(code, message)
}

function invalid(message = 'invalid transport input') {
  return transportError(ERROR_CODES.INVALID_INPUT, message)
}

function cancelled(operation) {
  return transportError(ERROR_CODES.CANCELLED, `${operation} was cancelled`)
}

function timedOut(operation) {
  return transportError(ERROR_CODES.TIMEOUT, `${operation} timed out`)
}

function spawnFailed(operation) {
  return transportError(ERROR_CODES.SPAWN_FAILED, `${operation} failed`)
}

function tooLarge() {
  return transportError('PAYLOAD_TOO_LARGE', 'transport output exceeded the byte cap')
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw invalid(`${label} must be an array of strings`)
  }
}

/** Resolve a finite budget. Infinity, zero and non-numbers are rejected. */
function resolveTimeout(value, fallback, ceiling = TRANSPORT_LIMITS.maxTimeoutMs) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw invalid('transport timeout must be a positive finite number')
  }
  return Math.min(Math.floor(value), ceiling)
}

/**
 * A route is either an executable name or `{bin, binArgs}`. A `route.profile`
 * is deliberately ignored: the accounts launch layer owns explicit `-p`
 * arguments, and duplicating them here would double the profile.
 */
function normalizeRoute(route) {
  if (typeof route === 'string' && route.length > 0) return { bin: route, binArgs: [] }
  if (isPlainObject(route)) {
    if (typeof route.bin !== 'string' || route.bin.length === 0) {
      throw invalid('route.bin must be a non-empty string')
    }
    if (route.binArgs !== undefined) assertStringArray(route.binArgs, 'route.binArgs')
    return { bin: route.bin, binArgs: route.binArgs ?? [] }
  }
  throw invalid('route must be an executable name or a {bin, binArgs} object')
}

/** Map a spawn/stream error to a value-free transport code. */
function mapSpawnError(error) {
  const code = error?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return transportError(ERROR_CODES.CLI_MISSING, 'CLI executable was not found')
  }
  return spawnFailed(CAPTURE)
}

const killedChildren = new WeakSet()

function directKill(child) {
  try {
    child.kill('SIGKILL')
  } catch {
    // Already gone.
  }
}

/**
 * Kill a whole tree. Windows needs `taskkill /T` because a direct kill leaves
 * grandchildren holding the pipes; POSIX children are spawned detached so a
 * negative-PID signal reaches the group.
 */
function killProcessTree(child, platform, spawnImpl) {
  if (!child || typeof child !== 'object' || killedChildren.has(child)) return
  killedChildren.add(child)
  const pid = child.pid
  if (platform === 'win32' && Number.isSafeInteger(pid) && pid > 0) {
    try {
      const killer = spawnImpl('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => directKill(child))
      killer.on('exit', (code) => {
        if (code !== 0) directKill(child)
      })
      killer.unref?.()
      const fallback = setTimeout(() => directKill(child), 1_000)
      fallback.unref?.()
      return
    } catch {
      // Fall through to the direct kill.
    }
  }
  if (platform !== 'win32' && Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, 'SIGKILL')
      return
    } catch {
      // The group may already be gone; fall back to the direct child.
    }
  }
  directKill(child)
}

function spawnOptions(config, platform, stdio) {
  return {
    cwd: config.cwd,
    env: config.env ?? process.env,
    windowsHide: true,
    shell: false,
    stdio,
    detached: platform !== 'win32',
  }
}

/**
 * Spawn one CLI and collect stdout/stderr to completion.
 *
 * Resolves `{code, stdout, stderr}` for any exit, including non-zero, so an
 * adapter can classify the CLI's own status text. Rejects with TIMEOUT,
 * CANCELLED, CLI_MISSING, SPAWN_FAILED or PAYLOAD_TOO_LARGE; those messages
 * never contain argv, stdout, stderr or a path.
 *
 * @param {string|{bin: string, binArgs?: string[]}} route
 * @param {string[]} args
 * @param {{
 *   cwd?: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal,
 *   timeoutMs?: number, maxBytes?: number, stderrBytes?: number,
 *   spawn?: Function, platform?: NodeJS.Platform,
 * }} [options]
 */
export function runCapture(route, args, options = {}) {
  const config = options ?? {}
  if (!isPlainObject(config)) throw invalid('capture options must be an object')
  const { bin, binArgs } = normalizeRoute(route)
  assertStringArray(args, 'CLI arguments')
  const {
    signal,
    maxBytes = TRANSPORT_LIMITS.captureBytes,
    stderrBytes = TRANSPORT_LIMITS.stderrBytes,
    closeGraceMs = TRANSPORT_LIMITS.closeGraceMs,
    killSettleMs = TRANSPORT_LIMITS.killSettleMs,
    spawn: spawnImpl = spawn,
    platform = process.platform,
  } = config
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw invalid('capture maxBytes must be positive')
  const timeoutMs = resolveTimeout(config.timeoutMs, TRANSPORT_LIMITS.captureMs)
  if (signal?.aborted) return Promise.reject(cancelled(CAPTURE))

  let child
  try {
    child = spawnImpl(bin, [...binArgs, ...args], spawnOptions(config, platform, ['ignore', 'pipe', 'pipe']))
  } catch (error) {
    return Promise.reject(mapSpawnError(error))
  }

  return new Promise((resolve, reject) => {
    let settled = false
    let didTimeOut = false
    let didAbort = false
    let overflow = false
    let stdout = ''
    let stdoutBytes = 0
    let stderr = ''
    let timer
    let graceTimer
    let settleTimer

    const currentError = () => {
      if (didAbort) return cancelled(CAPTURE)
      if (didTimeOut) return timedOut(CAPTURE)
      if (overflow) return tooLarge()
      return null
    }

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      if (settleTimer !== undefined) clearTimeout(settleTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    const settle = (error, value) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(value)
    }

    const settleWithState = (value) => {
      const error = currentError()
      if (error) settle(error)
      else settle(null, value)
    }

    const killNow = () => {
      killProcessTree(child, platform, spawnImpl)
      // A pipe held by an orphaned grandchild must not keep the promise open.
      if (settleTimer === undefined) {
        settleTimer = setTimeout(() => settle(currentError() ?? spawnFailed(CAPTURE)), killSettleMs)
      }
    }

    function onAbort() {
      if (settled) return
      didAbort = true
      killNow()
    }

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    }

    timer = setTimeout(() => {
      if (settled) return
      didTimeOut = true
      killNow()
    }, timeoutMs)

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')

    child.stdout?.on('data', (chunk) => {
      if (settled) return
      const size = Buffer.byteLength(chunk, 'utf8')
      if (stdoutBytes + size > maxBytes) {
        overflow = true
        killNow()
        return
      }
      stdoutBytes += size
      stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      if (settled) return
      stderr = (stderr + chunk).slice(-stderrBytes)
    })
    // Stream errors arrive before `close`; treat them as a bounded failure.
    const onStreamError = () => {
      killProcessTree(child, platform, spawnImpl)
      settle(currentError() ?? spawnFailed(CAPTURE))
    }
    child.stdout?.on('error', onStreamError)
    child.stderr?.on('error', onStreamError)

    child.once('error', (error) => {
      settle(currentError() ?? mapSpawnError(error))
    })

    child.once('exit', (code, signalName) => {
      if (settled) return
      graceTimer = setTimeout(() => {
        settleWithState({ code, stdout, stderr, signal: signalName ?? null })
      }, closeGraceMs)
    })

    child.once('close', (code, signalName) => {
      settleWithState({ code, stdout, stderr, signal: signalName ?? null })
    })
  })
}

/**
 * Percent-encode exactly one URL path segment.
 *
 * `encodeURIComponent` leaves dots alone, so `.` and `..` are refused outright:
 * the WHATWG URL parser normalizes even percent-encoded dot segments and would
 * otherwise escape the fixed route.
 */
export function encodePathSegment(value) {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value
  if (typeof text !== 'string' || text.length === 0) throw invalid('path segment must be a non-empty string')
  if (text.length > TRANSPORT_LIMITS.maxSegmentLength) throw invalid('path segment is too long')
  if (text === '.' || text === '..') throw invalid('path segment cannot traverse')
  if (/[\u0000-\u001f\u007f]/.test(text)) throw invalid('path segment contains a control character')
  return encodeURIComponent(text)
}

function parseBaseUrl(value) {
  if (typeof value !== 'string' || value.length === 0) throw invalid('baseUrl must be a non-empty string')
  let url
  try {
    url = new URL(value)
  } catch {
    throw invalid('baseUrl must be an absolute HTTP URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid('baseUrl must use http or https')
  if (url.username !== '' || url.password !== '') throw invalid('baseUrl must not embed credentials')
  if (url.search !== '' || url.hash !== '') throw invalid('baseUrl must not carry a query or fragment')
  const path = url.pathname.replace(/\/+$/, '')
  return { origin: url.origin, path }
}

const FETCH_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

function compileRoutes(routes) {
  if (!isPlainObject(routes) || Object.keys(routes).length === 0) throw invalid('routes must be a non-empty object')
  const compiled = new Map()
  for (const [id, spec] of Object.entries(routes)) {
    if (!/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(id)) throw invalid('route id is invalid')
    if (!isPlainObject(spec)) throw invalid('route specification must be an object')
    for (const key of Object.keys(spec)) {
      if (key !== 'method' && key !== 'path') throw invalid('route specification has an unknown key')
    }
    const method = typeof spec.method === 'string' ? spec.method.toUpperCase() : ''
    if (!FETCH_METHODS.has(method)) throw invalid('route method is not allowed')
    if (!Array.isArray(spec.path) || spec.path.length === 0) throw invalid('route path must be a non-empty array')
    const segments = []
    const params = new Set()
    for (const segment of spec.path) {
      if (typeof segment !== 'string' || segment.length === 0) throw invalid('route path segments must be strings')
      if (segment.startsWith(':')) {
        const name = segment.slice(1)
        if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) throw invalid('route parameter name is invalid')
        if (params.has(name)) throw invalid('route parameter is duplicated')
        params.add(name)
        segments.push({ type: 'param', name })
        continue
      }
      if (segment === '.' || segment === '..' || /[\/\\?#]/.test(segment) || /[\u0000-\u001f\u007f]/.test(segment)) {
        throw invalid('route path segment is invalid')
      }
      segments.push({ type: 'literal', value: segment })
    }
    compiled.set(id, { id, method, segments, params })
  }
  return compiled
}

function validateHeaders(input, label) {
  if (input === undefined) return {}
  if (!isPlainObject(input)) throw invalid(`${label} must be an object`)
  const headers = {}
  for (const [name, value] of Object.entries(input)) {
    if (!HEADER_NAME.test(name)) throw invalid('header name is invalid')
    if (typeof value !== 'string' || /[\r\n]/.test(value)) throw invalid('header value is invalid')
    headers[name.toLowerCase()] = value
  }
  return headers
}

function buildUrl(base, route, params) {
  if (!isPlainObject(params)) throw invalid('route parameters must be an object')
  const supplied = new Set(Object.keys(params))
  for (const name of supplied) {
    if (!route.params.has(name)) throw invalid('unknown route parameter')
  }
  const parts = []
  for (const segment of route.segments) {
    if (segment.type === 'param') {
      if (!Object.hasOwn(params, segment.name)) throw invalid('missing route parameter')
      parts.push(encodePathSegment(params[segment.name]))
    } else {
      parts.push(segment.value)
    }
  }
  const expected = base.path === '' ? `/${parts.join('/')}` : `${base.path}/${parts.join('/')}`
  const url = new URL(expected, base.origin)
  // Reject any URL that normalized a segment away (for example a dot segment or
  // an encoded slash that the parser reclassified).
  if (url.origin !== base.origin || url.pathname !== expected) throw invalid('route path is invalid')
  return url
}

function statusError(status) {
  if (status === 401 || status === 403) {
    return transportError(ERROR_CODES.AUTH_FAILED, 'http request was not authorized')
  }
  if (status === 404) return transportError('NOT_FOUND', 'http route was not found')
  if (status === 413) return transportError('PAYLOAD_TOO_LARGE', 'http response exceeded the byte cap')
  if (status === 429) return transportError('RATE_LIMITED', 'http request was rate limited')
  if (status >= 500) return transportError('UNAVAILABLE', 'http service is unavailable')
  return transportError(ERROR_CODES.SPAWN_FAILED, `http request failed with status ${status}`)
}

function parseJsonBody(text) {
  const trimmed = text.trim()
  if (trimmed === '') return null
  try {
    return JSON.parse(trimmed)
  } catch {
    throw transportError(ERROR_CODES.PARSE_CHANGED, 'http response was not valid JSON')
  }
}

/**
 * Create a fetch restricted to one origin and a fixed route table.
 *
 * The returned `fetch(routeId, options)` takes no method or URL. It accepts
 * `{params, headers, body, signal, timeoutMs}` only; an unknown option is
 * refused. Redirects are disabled, bodies are read through the deadline race
 * and capped by bytes.
 *
 * @param {{
 *   baseUrl: string,
 *   routes: Record<string, {method: string, path: string[]}>,
 *   fetch?: Function, headers?: Record<string, string>,
 *   timeoutMs?: number, maxBytes?: number,
 * }} config
 */
export function createBoundedFetch(config = {}) {
  if (!isPlainObject(config)) throw invalid('fetch config must be an object')
  const base = parseBaseUrl(config.baseUrl)
  const routes = compileRoutes(config.routes)
  const fetchImpl = config.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw invalid('fetch implementation is required')
  const baseHeaders = validateHeaders(config.headers, 'headers')
  const ceiling = resolveTimeout(config.timeoutMs, TRANSPORT_LIMITS.httpMs, TRANSPORT_LIMITS.httpMs)
  const maxBytes = config.maxBytes ?? TRANSPORT_LIMITS.httpBytes
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw invalid('fetch maxBytes must be positive')

  async function fetchRoute(routeId, options = {}) {
    const route = typeof routeId === 'string' ? routes.get(routeId) : undefined
    if (!route) throw invalid('unknown transport route')
    const opts = options ?? {}
    if (!isPlainObject(opts)) throw invalid('fetch options must be an object')
    for (const key of Object.keys(opts)) {
      if (!['signal', 'timeoutMs', 'params', 'headers', 'body'].includes(key)) {
        throw invalid('fetch option is not allowed')
      }
    }
    const signal = opts.signal
    if (signal?.aborted) throw cancelled(HTTP)
    const timeoutMs = resolveTimeout(opts.timeoutMs, ceiling, ceiling)
    const url = buildUrl(base, route, opts.params ?? {})
    const headers = { ...baseHeaders, ...validateHeaders(opts.headers, 'headers') }
    let body
    if (opts.body !== undefined) {
      if (!isPlainObject(opts.body)) throw invalid('fetch body must be a JSON object')
      body = JSON.stringify(opts.body)
      if (Buffer.byteLength(body, 'utf8') > TRANSPORT_LIMITS.httpBodyBytes) throw tooLarge()
      headers['content-type'] = headers['content-type'] ?? 'application/json'
    }

    const controller = new AbortController()
    let didTimeOut = false
    let didAbort = false
    let resolveInterrupt
    const interrupt = new Promise((resolve) => {
      resolveInterrupt = resolve
    })
    const onAbort = () => {
      didAbort = true
      resolveInterrupt(cancelled(HTTP))
      controller.abort()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    const timer = setTimeout(() => {
      didTimeOut = true
      resolveInterrupt(timedOut(HTTP))
      controller.abort()
    }, timeoutMs)

    const currentError = () => {
      if (didAbort || signal?.aborted) return cancelled(HTTP)
      if (didTimeOut) return timedOut(HTTP)
      return null
    }
    const withPrecedence = (error) => currentError() ?? error

    const cancelReader = (reader) => {
      if (!reader) return
      try {
        Promise.resolve(reader.cancel()).catch(() => {})
      } catch {
        // The stream may already be closed.
      }
    }

    try {
      const work = Promise.resolve().then(() => fetchImpl(url.toString(), {
        method: route.method,
        headers,
        body,
        signal: controller.signal,
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
      }))
      work.catch(() => {})
      const response = await Promise.race([work, interrupt])
      if (response instanceof TransportError) throw withPrecedence(response)

      const status = response?.status
      if (!Number.isInteger(status) || status < 100 || status > 599) {
        throw withPrecedence(spawnFailed(HTTP))
      }
      if (status < 200 || status >= 300) {
        try {
          Promise.resolve(response.body?.cancel?.()).catch(() => {})
        } catch {
          // The body may already be gone.
        }
        throw withPrecedence(statusError(status))
      }

      let text
      if (status === 204 || status === 205) {
        text = ''
      } else {
        const declared = Number(response?.headers?.get?.('content-length'))
        if (Number.isFinite(declared) && declared > maxBytes) {
          cancelReader(response.body?.getReader?.())
          throw tooLarge()
        }
        const reader = response?.body?.getReader?.()
        if (!reader) {
          const fallback = typeof response?.text === 'function' ? response.text() : ''
          fallback?.catch?.(() => {})
          const value = await Promise.race([Promise.resolve(fallback), interrupt])
          if (value instanceof TransportError) throw withPrecedence(value)
          text = String(value ?? '')
          if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge()
        } else {
          const decoder = new TextDecoder()
          let size = 0
          text = ''
          try {
            for (;;) {
              const outcome = await Promise.race([reader.read(), interrupt])
              if (outcome instanceof TransportError) {
                cancelReader(reader)
                throw withPrecedence(outcome)
              }
              if (outcome.done) break
              size += outcome.value.byteLength
              if (size > maxBytes) {
                cancelReader(reader)
                throw tooLarge()
              }
              text += decoder.decode(outcome.value, { stream: true })
            }
            text += decoder.decode()
          } finally {
            try {
              reader.releaseLock?.()
            } catch {
              // A pending read may already have released the lock.
            }
          }
        }
      }
      return { status, body: parseJsonBody(text) }
    } catch (error) {
      if (didAbort || signal?.aborted) throw cancelled(HTTP)
      if (didTimeOut) throw timedOut(HTTP)
      if (error instanceof TransportError) throw error
      if (error?.name === 'AbortError') throw cancelled(HTTP)
      throw spawnFailed(HTTP)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  return Object.freeze({ fetch: fetchRoute, encodeSegment: encodePathSegment })
}

const RPC_OPTION_KEYS = ['signal', 'timeoutMs']

/**
 * Create a bounded JSON-lines RPC session.
 *
 * A single process is spawned lazily on the first call and reused. Every call
 * names an allowlisted method, carries a hard deadline and can be aborted. A
 * timeout/abort poisons the current process tree (all in-flight calls settle
 * once) but a later call may open a fresh session. `close()` is idempotent.
 *
 * @param {{
 *   route: string|{bin: string, binArgs?: string[]}, args?: string[],
 *   cwd?: string, env?: NodeJS.ProcessEnv,
 *   methods: string[], timeoutMs?: number,
 *   maxBytes?: number, maxLineBytes?: number,
 *   spawn?: Function, platform?: NodeJS.Platform,
 *   onNotification?: (message: object) => void,
 * }} config
 */
export function createRpc(config = {}) {
  if (!isPlainObject(config)) throw invalid('rpc config must be an object')
  const { bin, binArgs } = normalizeRoute(config.route)
  const args = config.args ?? []
  assertStringArray(args, 'RPC arguments')
  if (!Array.isArray(config.methods) || config.methods.length === 0) {
    throw invalid('rpc methods must be a non-empty array')
  }
  if (config.methods.some((method) => typeof method !== 'string' || method.length === 0)) {
    throw invalid('rpc method names must be non-empty strings')
  }
  const methods = new Set(config.methods)
  const ceiling = resolveTimeout(config.timeoutMs, TRANSPORT_LIMITS.rpcMs)
  const maxBytes = config.maxBytes ?? TRANSPORT_LIMITS.rpcBytes
  const maxLineBytes = config.maxLineBytes ?? TRANSPORT_LIMITS.rpcLineBytes
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw invalid('rpc maxBytes must be positive')
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes <= 0) throw invalid('rpc maxLineBytes must be positive')
  if (config.onNotification !== undefined && typeof config.onNotification !== 'function') {
    throw invalid('rpc onNotification must be a function')
  }
  const spawnImpl = config.spawn ?? spawn
  const platform = config.platform ?? process.platform
  const onNotification = config.onNotification

  let current = null
  let closed = false
  let nextId = 1
  const pending = new Map()

  const failPending = (error) => {
    for (const entry of [...pending.values()]) entry.reject(error)
  }

  const dropSession = (error) => {
    const session = current
    current = null
    if (session?.child) killProcessTree(session.child, platform, spawnImpl)
    failPending(error)
  }

  const handleLine = (session, line) => {
    if (current !== session) return
    const trimmed = line.trim()
    if (trimmed === '') return
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      // A CLI may print diagnostics on stdout. They are ignored, never echoed,
      // and still count against the byte caps.
      return
    }
    if (!isPlainObject(message)) return
    if (message.id === undefined) {
      if (onNotification && typeof message.method === 'string') {
        try {
          onNotification(message)
        } catch {
          // A consumer callback cannot break the session.
        }
      }
      return
    }
    const entry = pending.get(message.id)
    if (!entry) return
    if (message.error !== undefined) entry.reject(spawnFailed(`rpc ${entry.method} call`))
    else entry.resolve(message.result)
  }

  const handleData = (session, chunk) => {
    if (current !== session) return
    session.bytes += chunk.length
    if (session.bytes > maxBytes) {
      dropSession(tooLarge())
      return
    }
    session.buffer += session.decoder.write(chunk)
    for (;;) {
      const index = session.buffer.indexOf('\n')
      if (index < 0) break
      const line = session.buffer.slice(0, index)
      session.buffer = session.buffer.slice(index + 1)
      if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
        dropSession(tooLarge())
        return
      }
      handleLine(session, line)
    }
    if (Buffer.byteLength(session.buffer, 'utf8') > maxLineBytes) dropSession(tooLarge())
  }

  const ensureSession = () => {
    if (closed) throw cancelled(RPC)
    if (current) return current.child
    let child
    try {
      child = spawnImpl(bin, [...binArgs, ...args], spawnOptions(config, platform, ['pipe', 'pipe', 'pipe']))
    } catch (error) {
      throw mapSpawnError(error)
    }
    const session = { child, decoder: new StringDecoder('utf8'), buffer: '', bytes: 0 }
    current = session
    child.stdout?.on('data', (chunk) => handleData(session, chunk))
    child.stdout?.on('error', () => {
      if (current === session) dropSession(spawnFailed(RPC))
    })
    child.stderr?.resume()
    child.stdin?.on('error', () => {})
    child.once('error', (error) => {
      if (current === session) dropSession(mapSpawnError(error))
    })
    child.once('close', () => {
      if (current === session) dropSession(spawnFailed(RPC))
    })
    return child
  }

  async function rpc(method, params, options = {}) {
    if (closed) throw cancelled(RPC)
    if (typeof method !== 'string' || !methods.has(method)) {
      throw invalid('rpc method is not allowed')
    }
    const opts = options ?? {}
    if (!isPlainObject(opts)) throw invalid('rpc options must be an object')
    for (const key of Object.keys(opts)) {
      if (!RPC_OPTION_KEYS.includes(key)) throw invalid('rpc option is not allowed')
    }
    const signal = opts.signal
    if (signal?.aborted) throw cancelled(RPC)
    if (params !== undefined && !isPlainObject(params)) throw invalid('rpc params must be an object')
    let payload
    try {
      payload = JSON.stringify(params ?? {})
    } catch {
      throw invalid('rpc params must be JSON-serializable')
    }
    if (Buffer.byteLength(payload, 'utf8') > maxLineBytes) throw tooLarge()
    const timeoutMs = resolveTimeout(opts.timeoutMs, ceiling, ceiling)

    const child = ensureSession()
    const id = nextId
    nextId += 1
    const frame = `${JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} })}\n`

    return await new Promise((resolve, reject) => {
      let settled = false
      let timer
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const settle = (error, value) => {
        if (settled) return
        settled = true
        cleanup()
        pending.delete(id)
        if (error) reject(error)
        else resolve(value)
      }
      const entry = {
        method,
        resolve: (value) => settle(null, value),
        reject: (error) => settle(error),
      }
      function onAbort() {
        dropSession(cancelled(RPC))
      }
      pending.set(id, entry)
      timer = setTimeout(() => dropSession(timedOut(RPC)), timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
      try {
        child.stdin?.write(frame, (error) => {
          if (error && pending.has(id)) dropSession(spawnFailed(RPC))
        })
      } catch {
        dropSession(spawnFailed(RPC))
      }
    })
  }

  async function close() {
    if (closed) return
    closed = true
    const session = current
    current = null
    failPending(cancelled(RPC))
    if (session?.child) killProcessTree(session.child, platform, spawnImpl)
  }

  return Object.freeze({ rpc, close })
}
