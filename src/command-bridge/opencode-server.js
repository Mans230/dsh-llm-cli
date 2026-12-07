/**
 * OpenCode private-server lifecycle.
 *
 * The bridge starts one lazily for a catalog or command when autostart is
 * enabled (the host default), keys it by the profile route and working
 * directory, and closes a manager-created process after its last lease is
 * released (or on disposal). Configured `opencodeServer` handles are borrowed
 * unless the caller explicitly transfers ownership with `owned: true`.
 *
 * Startup grammar is the externally probed OpenCode 2.4.2 form:
 *
 *   server listening on http://127.0.0.1:<port>
 *   server password <password>
 *
 * A printed URL is not readiness. The manager requires an authenticated,
 * successful `GET /api/command?location[directory]=...` before a lease exists.
 * Startup output is bounded and never logged; only sanitized failure reasons are
 * exposed to callers.
 */
import { createServer as createNetServer } from 'node:net'
import { accountPaths } from '../accounts/paths.js'
import { scopeKeyOf } from '../accounts/launch.js'

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000
const DEFAULT_MAX_ATTEMPTS = 3
const STARTUP_CAPTURE_LIMIT = 64 * 1024
const CLOSE_GRACE_MS = 2_000
const READY_POLL_MS = 25
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return ''
  let value = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  // Windows paths are case-insensitive; POSIX paths are not.
  if (/^[A-Za-z]:\//.test(value) || value.startsWith('//')) value = value.toLowerCase()
  return value
}

function routeKeyPart(route) {
  if (!route || typeof route !== 'object') return [String(route ?? '')]
  return [
    String(route.bin ?? ''),
    Array.isArray(route.binArgs) ? route.binArgs.map(String) : [],
    String(route.profile ?? ''),
  ]
}

function serverBaseUrl(server) {
  const value = server?.baseUrl ?? server?.url ?? server?.serverUrl ?? server?.origin
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function pathKey(value, platform) {
  if (typeof value !== 'string' || value === '') return undefined
  let text = value.replace(/\\/g, '/')
  while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1)
  return platform === 'win32' ? text.toLowerCase() : text
}

/**
 * Normalize a trusted OpenCode store scope. The digest is always derived from
 * both roots when they are present; a bare opaque `scopeKey` is accepted only
 * when the caller already computed it from the same trusted roots.
 */
export function normalizeOpencodeScope(scope, platform = process.platform) {
  if (!isPlainObject(scope)) return undefined
  const paths = isPlainObject(scope.paths) ? scope.paths : undefined
  const configRoot = firstString(scope.configRoot, paths?.configRoot)
  const dataRoot = firstString(scope.dataRoot, paths?.dataRoot)
  let scopeKey = firstString(scope.scopeKey)
  if (!scopeKey && configRoot && dataRoot) {
    try {
      scopeKey = scopeKeyOf(null, {
        provider: 'opencode',
        platform,
        paths: { configRoot, dataRoot },
      })
    } catch {
      return undefined
    }
  }
  if (!scopeKey && !(configRoot && dataRoot)) return undefined
  return Object.freeze({
    ...(scopeKey ? { scopeKey } : {}),
    ...(configRoot ? { configRoot } : {}),
    ...(dataRoot ? { dataRoot } : {}),
  })
}

function deriveOpencodeScope({ env, platform, route, homeDir, config, paths }) {
  try {
    const resolved = accountPaths({
      provider: 'opencode',
      mode: 'legacy',
      env,
      platform,
      route,
      homeDir,
      config,
      paths,
    })
    return normalizeOpencodeScope({
      scopeKey: resolved.scopeKey,
      configRoot: resolved.paths.configRoot,
      dataRoot: resolved.paths.dataRoot,
    }, platform)
  } catch {
    return undefined
  }
}

function scopeIdentity(scope, platform) {
  if (scope === undefined) return undefined
  return scope.scopeKey ?? [
    'roots',
    pathKey(scope.configRoot, platform) ?? '',
    pathKey(scope.dataRoot, platform) ?? '',
  ].join(':')
}

function scopeKeyPart(scope, platform) {
  return scopeIdentity(scope, platform) ?? 'unverified'
}

function safeGeneration(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function scopeConflict(detail) {
  const error = serverFailure('cannot switch', detail)
  error.code = 'CONFLICT'
  return error
}

function parsePort(url, fallback) {
  try {
    const parsed = new URL(url)
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
    return Number.isInteger(port) && port > 0 ? port : fallback
  } catch {
    return fallback
  }
}

function isLoopbackUrl(url) {
  try {
    const parsed = new URL(url)
    return LOOPBACK_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

function basicAuth(password) {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
}

function payloadHasCommands(payload) {
  if (Array.isArray(payload)) return payload.length > 0
  for (const key of ['availableCommands', 'commands', 'data']) {
    if (Array.isArray(payload?.[key])) return payload[key].length > 0
  }
  return false
}

function payloadLooksEmpty(payload) {
  if (Array.isArray(payload)) return payload.length === 0
  for (const key of ['availableCommands', 'commands', 'data']) {
    if (Array.isArray(payload?.[key])) return payload[key].length === 0
  }
  return false
}

function serverFailure(kind, detail) {
  const suffix = typeof detail === 'string' && detail.length > 0 ? `: ${detail}` : ''
  return new Error(`OpenCode server ${kind}${suffix}`)
}

function conflictEvidence(text) {
  return /EADDRINUSE|address already in use|only one usage of each socket address|port .* in use/i.test(text)
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error ?? '')
}

/**
 * Allocate a loopback port with a temporary `node:net` listener. The listener
 * is closed before the CLI binds; the unavoidable race is why bind conflicts
 * retry on a fresh port.
 */
export function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : undefined
      server.close(() => {
        if (Number.isInteger(port) && port > 0) resolve(port)
        else reject(new Error('could not allocate a loopback port'))
      })
    })
  })
}

function waitForChildExit(child, ms) {
  if (!child) return Promise.resolve(false)
  if (child.exitCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = (exited) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(exited)
    }
    try {
      child.once?.('close', () => finish(true))
      child.once?.('exit', () => finish(true))
    } catch {
      finish(child.exitCode !== null)
      return
    }
    timer = setTimeout(() => finish(child.exitCode !== null), ms)
    // Keep the grace timer referenced: a caller awaiting this promise in an
    // otherwise idle process must still settle (an unref'd timer lets the
    // event loop empty and strands the promise).
  })
}

function closeFailure(record, detail) {
  const label = record?.externalHandle !== undefined ? 'configured handle' : 'server process'
  return serverFailure('could not close', `${label}: ${detail}`)
}

function raceWithin(promise, ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    Promise.resolve(promise).catch(() => {
      /* cleanup continues in the background; the startup deadline is primary */
    })
    return Promise.resolve(false)
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, ms)
    // Keep the race timer referenced: callers await this promise and must not
    // strand it when the event loop is otherwise idle.
    Promise.resolve(promise).then(
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(true)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * @param {object} options
 * @param {(route: object|string, args: string[], options: object) => object} options.spawnProcess
 * @param {(child: object) => void|Promise<void>} [options.killTree]
 * @param {() => number|Promise<number>} [options.allocatePort]
 * @param {typeof fetch} [options.fetch]
 * @param {object|string} [options.route] normalized CLI route (`bin`, `binArgs`)
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {number} [options.startupTimeoutMs]
 * @param {number} [options.maxAttempts]
 * @returns {{acquire: Function, dispose: Function}}
 */
export function createOpencodeServerManager({
  spawnProcess,
  killTree = (child) => child?.kill?.(),
  allocatePort = allocateLoopbackPort,
  fetch: fetchImpl = globalThis.fetch,
  route,
  env = process.env,
  scope,
  platform = process.platform,
  homeDir,
  config,
  paths,
  startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
} = {}) {
  if (typeof spawnProcess !== 'function') {
    throw new TypeError('OpenCode server manager: spawnProcess must be a function')
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('OpenCode server manager: fetch must be a function')
  }
  if (typeof killTree !== 'function') {
    throw new TypeError('OpenCode server manager: killTree must be a function')
  }
  if (typeof allocatePort !== 'function') {
    throw new TypeError('OpenCode server manager: allocatePort must be a function')
  }
  if (!Number.isFinite(startupTimeoutMs) || startupTimeoutMs <= 0) {
    throw new TypeError('OpenCode server manager: startupTimeoutMs must be positive')
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError('OpenCode server manager: maxAttempts must be at least 1')
  }

  /** key -> manager-created record. */
  const records = new Map()
  /** key -> in-flight startup Promise. */
  const inFlight = new Map()
  /** external handle -> borrowed/owned record. */
  const externalRecords = new Map()
  /** key -> number of callers still waiting for that startup. */
  const waiters = new Map()
  /** active startup controllers for disposal. */
  const startups = new Set()
  /** scope identity -> generation advanced by an explicit switch/invalidate. */
  const scopeGenerations = new Map()
  const declaredScope = normalizeOpencodeScope(scope, platform)
  let startupFailureSequence = 0
  let disposed = false
  let disposalPromise

  function makeLease(record) {
    let releasePromise
    return {
      baseUrl: record.baseUrl,
      port: record.port,
      password: record.password,
      ...(record.token !== undefined ? { token: record.token } : {}),
      ...(record.version !== undefined ? { version: record.version } : {}),
      owned: record.owned,
      ...(record.headers !== undefined ? { headers: record.headers } : {}),
      ...(record.scope !== undefined ? { scope: record.scope } : {}),
      ...(record.scopeKey !== undefined ? { scopeKey: record.scopeKey } : {}),
      scopeVerified: record.scopeVerified === true,
      generation: record.generation ?? 0,
      release() {
        if (releasePromise !== undefined) return releasePromise
        const attempt = releaseRecord(record)
        releasePromise = attempt
        attempt.catch(() => {
          if (releasePromise === attempt) releasePromise = undefined
        })
        return attempt
      },
    }
  }

  function addLease(record) {
    record.leases += 1
    return makeLease(record)
  }

  async function closeRecord(record) {
    if (record.closed) return
    if (record.closePromise !== undefined) return record.closePromise
    record.retiring = true
    const attempt = (async () => {
      if (!record.owned) {
        if (record.externalHandle !== undefined) externalRecords.delete(record.externalHandle)
        record.closed = true
        return
      }
      if (record.externalHandle !== undefined) {
        const handle = record.externalHandle
        if (typeof handle.close === 'function') await handle.close()
        else if (typeof handle.stop === 'function') await handle.stop()
        else if (typeof handle.release === 'function') await handle.release()
        else if (handle.child) {
          let killError
          try {
            await killTree(handle.child)
          } catch (error) {
            killError = error
          }
          const exited = await waitForChildExit(handle.child, CLOSE_GRACE_MS)
          if (killError !== undefined || !exited) {
            throw closeFailure(record, killError !== undefined
              ? 'the process-tree kill failed'
              : 'the child process did not exit')
          }
        } else {
          throw closeFailure(record, 'it has no close, stop, release, or child')
        }
        externalRecords.delete(handle)
        record.closed = true
        return
      }
      const child = record.child
      if (child === undefined || child === null) {
        throw closeFailure(record, 'it has no child process')
      }
      let killError
      try {
        await killTree(child)
      } catch (error) {
        killError = error
      }
      const exited = await waitForChildExit(child, CLOSE_GRACE_MS)
      if (killError !== undefined) {
        throw closeFailure(record, 'the process-tree kill failed')
      }
      if (!exited) {
        throw closeFailure(record, 'the child process did not exit')
      }
      try {
        child.stdout?.destroy?.()
        child.stderr?.destroy?.()
      } catch {
        /* already closed */
      }
      if (record.key !== undefined && records.get(record.key) === record) records.delete(record.key)
      record.closed = true
    })()
    record.closePromise = attempt
    attempt.catch(() => {
      // Keep the record and allow a later retry instead of pretending success.
      if (record.closePromise === attempt) record.closePromise = undefined
    })
    return attempt
  }

  async function releaseRecord(record) {
    if (record.leases > 0) record.leases -= 1
    if (record.leases > 0) return
    if (record.owned) {
      await closeRecord(record)
      return
    }
    if (record.externalHandle !== undefined) externalRecords.delete(record.externalHandle)
  }

  async function acquireExternal(server, { owned, scope: requestedScope, generation } = {}) {
    if (disposed) throw serverFailure('is shutting down')
    const baseUrl = serverBaseUrl(server)
    if (baseUrl === undefined) {
      throw serverFailure('handle is malformed', 'it has no baseUrl')
    }
    let port = server?.port
    if (!Number.isInteger(port) || port <= 0) port = parsePort(baseUrl, 0)
    if (!Number.isInteger(port) || port <= 0) {
      throw serverFailure('handle is malformed', 'it has no usable port')
    }
    // A borrowed handle is verified only by its own explicit scope or by a
    // trusted scope passed with it. A URL is never proof of a store.
    const externalScope = normalizeOpencodeScope(requestedScope, platform)
      ?? normalizeOpencodeScope(server?.scope, platform)
    const identity = scopeIdentity(externalScope, platform)
    const requestedGeneration = safeGeneration(generation)
    if (identity !== undefined && requestedGeneration !== undefined
      && requestedGeneration < (scopeGenerations.get(identity) ?? 0)) {
      throw scopeConflict('the bound OpenCode store generation is stale')
    }
    const recordOwned = owned === true || server?.owned === true
    const existing = externalRecords.get(server)
    if (existing !== undefined && !existing.closed) {
      if (existing.retiring) await closeRecord(existing)
      else {
        if (recordOwned) existing.owned = true
        if (externalScope !== undefined) {
          existing.scope = externalScope
          existing.scopeKey = identity
          existing.scopeVerified = true
        }
        return addLease(existing)
      }
    }
    const record = {
      key: undefined,
      externalHandle: server,
      baseUrl,
      port,
      password: typeof server?.password === 'string' ? server.password : undefined,
      token: typeof server?.token === 'string' ? server.token : undefined,
      version: typeof server?.version === 'string' ? server.version : undefined,
      headers: server?.headers && typeof server.headers === 'object' ? server.headers : undefined,
      owned: recordOwned,
      leases: 0,
      closed: false,
      closePromise: undefined,
      ...(externalScope !== undefined ? { scope: externalScope } : {}),
      ...(identity !== undefined ? { scopeKey: identity } : {}),
      scopeVerified: externalScope !== undefined,
      generation: requestedGeneration ?? (identity === undefined ? 0 : (scopeGenerations.get(identity) ?? 0)),
    }
    externalRecords.set(server, record)
    return addLease(record)
  }

  /**
   * Bootstrap the project session when the catalog endpoint is empty. The
   * created id is deliberately not written to any durable DSH map here: this
   * manager only proves the server is ready at the requested cwd, and the
   * provider creates/adopts its own scoped session from the command catalog.
   * The bootstrap title records the requesting DSH session for traceability.
   */
  async function bootstrapSession(baseUrl, password, cwd, dshSessionId, signal) {
    const response = await fetchImpl(new URL('/api/session', baseUrl), {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: basicAuth(password),
      },
      body: JSON.stringify({
        title: typeof dshSessionId === 'string' && dshSessionId.length > 0
          ? `DSH OpenCode session ${dshSessionId}`
          : 'DSH OpenCode session',
        location: { directory: cwd },
      }),
      signal,
    })
    if (!response?.ok) {
      const status = response?.status ?? 'unknown'
      throw serverFailure('session bootstrap was rejected', `HTTP ${status}`)
    }
  }

  async function fetchCatalog(baseUrl, password, cwd, signal) {
    const url = new URL('/api/command', baseUrl)
    if (typeof cwd === 'string' && cwd.length > 0) {
      url.searchParams.set('location[directory]', cwd)
    }
    const response = await fetchImpl(url, {
      headers: {
        accept: 'application/json',
        authorization: basicAuth(password),
      },
      signal,
    })
    return response
  }

  async function verifyReady({ baseUrl, password, port, cwd, dshSessionId, controller, deadline }) {
    let bootstrapped = false
    for (;;) {
      if (disposed || controller.signal.aborted) {
        throw serverFailure('startup was cancelled')
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw serverFailure('did not become ready before the startup deadline')
      }
      const requestController = new AbortController()
      const onAbort = () => requestController.abort(controller.signal.reason)
      controller.signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => requestController.abort(serverFailure('readiness request timed out')), Math.min(remaining, 1_000))
      timer.unref?.()
      let response
      try {
        response = await fetchCatalog(baseUrl, password, cwd, requestController.signal)
      } catch (error) {
        if (disposed || controller.signal.aborted) throw serverFailure('startup was cancelled')
        if (Date.now() >= deadline) {
          throw serverFailure('did not become ready before the startup deadline')
        }
        await delay(Math.min(READY_POLL_MS, Math.max(1, deadline - Date.now())))
        continue
      } finally {
        clearTimeout(timer)
        controller.signal.removeEventListener('abort', onAbort)
      }

      if (response.status === 401 || response.status === 403) {
        throw serverFailure('credential check failed', `HTTP ${response.status}`)
      }
      if (!response.ok) {
        throw serverFailure('readiness check failed', `HTTP ${response.status}`)
      }
      let payload
      try {
        payload = await response.json()
      } catch {
        throw serverFailure('readiness response was not valid JSON')
      }
      if (payloadHasCommands(payload)) {
        return { baseUrl, port }
      }
      if (!payloadLooksEmpty(payload)) {
        throw serverFailure('readiness response had no command list')
      }

      if (bootstrapped) {
        throw serverFailure('did not advertise any commands')
      }
      bootstrapped = true
      try {
        await bootstrapSession(baseUrl, password, cwd, dshSessionId, controller.signal)
      } catch (error) {
        if (disposed || controller.signal.aborted) throw serverFailure('startup was cancelled')
        throw error
      }
    }
  }

  function awaitReady(child, { port, cwd, dshSessionId, controller, deadline, initialPassword, recordCancelled }) {
    return new Promise((resolve, reject) => {
      let settled = false
      let url
      let password = typeof initialPassword === 'string' && initialPassword.length > 0
        ? initialPassword
        : undefined
      let verifying = false
      let conflict = false
      let deadlineTimer
      let stdoutPending = ''
      let stderrPending = ''

      const cleanup = () => {
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
        try {
          child.stdout?.off?.('data', onStdout)
          child.stderr?.off?.('data', onStderr)
          child.off?.('error', onError)
          child.off?.('exit', onExit)
          child.off?.('close', onExit)
        } catch {
          /* listeners may already be gone */
        }
      }

      const finish = (error, value) => {
        if (settled) return
        settled = true
        cleanup()
        if (error) reject(error)
        else resolve(value)
      }

      const fail = (error) => {
        if (error && typeof error === 'object') error.conflict = conflict
        finish(error)
      }

      const check = async () => {
        if (settled || verifying) return
        if (url === undefined || password === undefined) return
        if (!isLoopbackUrl(url)) {
          fail(serverFailure('reported a non-loopback URL'))
          return
        }
        verifying = true
        try {
          const ready = await verifyReady({ baseUrl: url, password, port, cwd, dshSessionId, controller, deadline })
          finish(undefined, { baseUrl: ready.baseUrl, port: ready.port, password })
        } catch (error) {
          fail(error)
        }
      }

      const parseLine = (line) => {
        if (settled) return
        if (conflictEvidence(line)) conflict = true
        if (url === undefined) {
          const match = /server listening on ((?:https?:\/\/)[^\s]+)/i.exec(line)
          if (match !== null) url = match[1].replace(/[),.;]+$/, '')
        }
        if (url !== undefined && !isLoopbackUrl(url)) {
          fail(serverFailure('reported a non-loopback URL'))
          return
        }
        if (password === undefined) {
          const match = /server password ([^\s]+)/i.exec(line)
          if (match !== null) password = match[1]
        }
      }

      const takeLines = (pending, text) => {
        const combined = pending + text
        const lines = combined.split(/\r?\n/)
        const rest = lines.pop()
        for (const line of lines) {
          if (settled) break
          parseLine(line)
        }
        return rest.length > STARTUP_CAPTURE_LIMIT ? rest.slice(-STARTUP_CAPTURE_LIMIT) : rest
      }

      const onStdout = (chunk) => {
        if (settled) return
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        if (conflictEvidence(text)) conflict = true
        stdoutPending = takeLines(stdoutPending, text)
        void check()
      }
      const onStderr = (chunk) => {
        if (settled) return
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        if (conflictEvidence(text)) conflict = true
        stderrPending = takeLines(stderrPending, text)
        void check()
      }
      const onError = (error) => {
        if (conflictEvidence(errorText(error))) {
          const failure = serverFailure('could not bind its loopback port', 'the CLI reported an occupied port')
          failure.conflict = true
          fail(failure)
          return
        }
        fail(serverFailure('could not start', 'the CLI process failed to spawn'))
      }
      const onExit = (code, signal) => {
        if (settled) return
        if (conflict) {
          const error = serverFailure(
            'could not bind its loopback port',
            `exit ${code ?? signal ?? 'unknown'}`,
          )
          error.conflict = true
          fail(error)
          return
        }
        fail(serverFailure(
          'exited before it was ready',
          `exit ${code ?? signal ?? 'unknown'}`,
        ))
      }

      if (controller.signal.aborted) {
        fail(serverFailure('startup was cancelled'))
        return
      }
      const onAbort = () => fail(serverFailure('startup was cancelled'))
      controller.signal.addEventListener('abort', onAbort, { once: true })
      recordCancelled(() => controller.signal.removeEventListener('abort', onAbort))

      child.stdout?.on?.('data', onStdout)
      child.stderr?.on?.('data', onStderr)
      child.once?.('error', onError)
      child.once?.('exit', onExit)
      child.once?.('close', onExit)
      if (child.exitCode !== null && child.exitCode !== undefined) {
        onExit(child.exitCode, undefined)
        return
      }
      deadlineTimer = setTimeout(() => {
        if (settled) return
        if (url !== undefined && password === undefined) {
          fail(serverFailure('did not print a password'))
          return
        }
        fail(serverFailure('did not become ready before the startup deadline'))
      }, Math.max(1, deadline - Date.now()))
      // Referenced so an awaited startup deadline always fires.
    })
  }

  function retainStartupFailure(key, child) {
    startupFailureSequence += 1
    const retainedKey = `\u0000startup-failure:${String(key)}:${startupFailureSequence}`
    const record = {
      key: retainedKey,
      child,
      baseUrl: undefined,
      port: undefined,
      password: undefined,
      token: undefined,
      version: undefined,
      owned: true,
      externalHandle: undefined,
      leases: 0,
      closed: false,
      closePromise: undefined,
      retainedStartup: true,
    }
    records.set(retainedKey, record)
    child.once?.('exit', () => {
      record.closed = true
      if (records.get(retainedKey) === record) records.delete(retainedKey)
    })
    return record
  }

  async function startAttempt({ key, cwd, dshSessionId, controller, deadline, effectiveEnv, scope: verifiedScope, generation }) {
    if (route?.launchError) {
      throw serverFailure('cannot start', String(route.launchError))
    }
    const port = await allocatePort()
    if (disposed || controller.signal.aborted) {
      throw serverFailure('startup was cancelled')
    }
    if (!Number.isInteger(port) || port <= 0) {
      throw serverFailure('could not allocate a loopback port')
    }

    let child
    try {
      child = await spawnProcess(route, [
        'serve',
        '--hostname',
        '127.0.0.1',
        '--port',
        String(port),
      ], {
        cwd,
        env: effectiveEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      const message = errorText(error)
      const conflict = conflictEvidence(message)
      const failure = conflict
        ? serverFailure('could not bind its loopback port', 'the CLI reported an occupied port')
        : serverFailure('could not start', 'the CLI process could not be spawned')
      failure.conflict = conflict
      throw failure
    }
    if (child === undefined || child === null) {
      throw serverFailure('could not start', 'the spawner returned no child')
    }
    controller.children.add(child)
    const removeAbort = []
    try {
      const ready = await awaitReady(child, {
        port,
        cwd,
        dshSessionId,
        controller,
        deadline,
        initialPassword: typeof effectiveEnv?.OPENCODE_PASSWORD === 'string' ? effectiveEnv.OPENCODE_PASSWORD : undefined,
        recordCancelled: (remove) => removeAbort.push(remove),
      })
      const password = ready.password || (typeof effectiveEnv?.OPENCODE_PASSWORD === 'string' && effectiveEnv.OPENCODE_PASSWORD.length > 0
        ? effectiveEnv.OPENCODE_PASSWORD
        : undefined)
      if (password === undefined) {
        throw serverFailure('did not print a password')
      }
      const record = {
        key,
        child,
        baseUrl: ready.baseUrl,
        port: ready.port,
        password,
        token: undefined,
        version: undefined,
        owned: true,
        externalHandle: undefined,
        leases: 0,
        closed: false,
        closePromise: undefined,
        ...(verifiedScope !== undefined ? { scope: verifiedScope } : {}),
        ...(verifiedScope?.scopeKey !== undefined ? { scopeKey: verifiedScope.scopeKey } : {}),
        scopeVerified: verifiedScope !== undefined,
        generation: generation ?? 0,
      }
      records.set(key, record)
      // A server that later exits is not healthy for the next acquire.
      child.once?.('exit', () => {
        if (records.get(key) === record) records.delete(key)
        record.closed = true
      })
      return record
    } catch (error) {
      controller.children.delete(child)
      const budget = Math.max(0, Math.min(CLOSE_GRACE_MS, deadline - Date.now()))
      try {
        await raceWithin(killTree(child), budget)
      } catch {
        /* the startup error is the primary failure; cleanup is deadline-bounded */
      }
      const exited = await waitForChildExit(child, Math.max(0, Math.min(budget, deadline - Date.now())))
      if (!exited) {
        // A failed/hung cleanup must remain visible to a later dispose(). Keep
        // the child in a retryable owned record instead of dropping it.
        retainStartupFailure(key, child)
      }
      throw error
    } finally {
      for (const remove of removeAbort) remove()
    }
  }

  async function startWithRetries({ key, cwd, dshSessionId, effectiveEnv, scope: verifiedScope, generation }) {
    const deadline = Date.now() + startupTimeoutMs
    const controller = new AbortController()
    controller.children = new Set()
    startups.add(controller)
    let lastConflict
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (disposed || controller.signal.aborted) {
          throw serverFailure('startup was cancelled')
        }
        if (Date.now() >= deadline) {
          throw serverFailure('did not become ready before the startup deadline')
        }
        try {
          return await startAttempt({
            key,
            cwd,
            dshSessionId,
            controller,
            deadline,
            effectiveEnv,
            scope: verifiedScope,
            generation,
          })
        } catch (error) {
          if (disposed || controller.signal.aborted) {
            throw serverFailure('startup was cancelled')
          }
          if (error?.conflict === true && attempt < maxAttempts) {
            lastConflict = error
            if (Date.now() >= deadline) break
            continue
          }
          throw error
        }
      }
      throw lastConflict ?? serverFailure('could not bind a loopback port')
    } finally {
      startups.delete(controller)
    }
  }

  function waitForStartup(pending, signal) {
    if (signal === undefined) return pending
    if (signal.aborted) return Promise.reject(serverFailure('startup was cancelled'))
    return new Promise((resolve, reject) => {
      let settled = false
      const onAbort = () => finish(reject, serverFailure('startup was cancelled'))
      const finish = (settle, value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        settle(value)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      pending.then(
        (record) => finish(resolve, record),
        (error) => finish(reject, error),
      )
    })
  }

  function waiterCount(key) {
    return waiters.get(key) ?? 0
  }

  function addWaiter(key) {
    waiters.set(key, waiterCount(key) + 1)
  }

  function removeWaiter(key) {
    const count = waiterCount(key)
    if (count <= 1) waiters.delete(key)
    else waiters.set(key, count - 1)
  }

  function closeUnclaimed(key, record) {
    if (record === undefined || record.closed || record.retiring) return
    if (waiterCount(key) > 0 || record.leases > 0) return
    if (records.get(key) !== record) return
    void closeRecord(record).catch(() => {
      /* a close failure remains tracked for dispose/retry */
    })
  }

  async function acquire({
    profileKey,
    cwd,
    dshSessionId,
    signal,
    server,
    owned,
    scope: requestedScope,
    generation,
    env: envOverride,
  } = {}) {
    if (disposed) throw serverFailure('is shutting down')
    if (server !== undefined) {
      return acquireExternal(server, { owned, scope: requestedScope, generation })
    }
    if (signal?.aborted) throw serverFailure('startup was cancelled')

    const effectiveEnv = envOverride ?? env
    const verifiedScope = normalizeOpencodeScope(requestedScope, platform)
      ?? declaredScope
      ?? deriveOpencodeScope({
        env: effectiveEnv,
        platform,
        route,
        homeDir,
        config,
        paths,
      })
    if (verifiedScope === undefined) {
      throw serverFailure('cannot start', 'the OpenCode store scope is unverified')
    }
    const identity = scopeIdentity(verifiedScope, platform)
    const requestedGeneration = safeGeneration(generation)
    const currentGeneration = identity === undefined
      ? 0
      : (scopeGenerations.get(identity) ?? 0)
    if (requestedGeneration !== undefined && requestedGeneration < currentGeneration) {
      throw scopeConflict('the bound OpenCode store generation is stale')
    }
    const recordGeneration = requestedGeneration ?? currentGeneration

    const key = JSON.stringify([
      String(profileKey ?? ''),
      routeKeyPart(route),
      normalizeCwd(cwd),
      scopeKeyPart(verifiedScope, platform),
    ])
    const existing = records.get(key)
    if (existing !== undefined && !existing.closed) {
      if (requestedGeneration !== undefined && requestedGeneration < (existing.generation ?? 0)) {
        throw scopeConflict('the bound OpenCode store generation is stale')
      }
      if (!existing.retiring) {
        if (requestedGeneration !== undefined) existing.generation = requestedGeneration
        return addLease(existing)
      }
      await closeRecord(existing)
      records.delete(key)
    }

    addWaiter(key)
    let pending = inFlight.get(key)
    if (pending === undefined) {
      pending = startWithRetries({
        key,
        cwd: typeof cwd === 'string' ? cwd : undefined,
        dshSessionId,
        effectiveEnv,
        scope: verifiedScope,
        generation: recordGeneration,
      })
      inFlight.set(key, pending)
      void pending.then(
        (record) => {
          if (inFlight.get(key) === pending) inFlight.delete(key)
          closeUnclaimed(key, record)
        },
        () => { if (inFlight.get(key) === pending) inFlight.delete(key) },
      )
    }
    try {
      const record = await waitForStartup(pending, signal)
      const lease = addLease(record)
      removeWaiter(key)
      closeUnclaimed(key, record)
      return lease
    } catch (error) {
      removeWaiter(key)
      closeUnclaimed(key, records.get(key))
      throw error
    }
  }

  function generationOf(scopeArg) {
    const normalized = normalizeOpencodeScope(scopeArg, platform) ?? declaredScope
    const identity = scopeIdentity(normalized, platform)
    if (identity === undefined) return 0
    return scopeGenerations.get(identity) ?? 0
  }

  /**
   * Advance one store generation after a credential switch. The switch is
   * refused while any lease on that store is live: an active session cannot
   * silently change credential underneath its own request.
   */
  async function invalidate(scopeArg) {
    const normalized = normalizeOpencodeScope(scopeArg, platform) ?? declaredScope
    const identity = scopeIdentity(normalized, platform)
    if (identity === undefined) {
      throw scopeConflict('the OpenCode store scope is unverified')
    }
    const affected = [...records.values(), ...externalRecords.values()].filter((record) =>
      !record.closed
      && (record.scopeKey === identity || scopeIdentity(record.scope, platform) === identity))
    if (affected.some((record) => record.leases > 0)) {
      throw scopeConflict('the OpenCode store is in use by an active session')
    }
    const next = (scopeGenerations.get(identity) ?? 0) + 1
    scopeGenerations.set(identity, next)
    for (const record of affected) {
      await closeRecord(record)
    }
    return { scopeKey: identity, generation: next }
  }

  function dispose() {
    if (disposalPromise !== undefined) return disposalPromise
    const run = (async () => {
      disposed = true
      const failures = []
      const controllers = [...startups]
      for (const controller of controllers) {
        controller.abort(serverFailure('is shutting down'))
        for (const child of controller.children ?? []) {
          try {
            await killTree(child)
          } catch (error) {
            failures.push(error)
          }
        }
      }
      await Promise.allSettled([...inFlight.values()])
      const owned = [...records.values(), ...externalRecords.values()].filter((record) => record.owned)
      const results = await Promise.allSettled(owned.map((record) => closeRecord(record)))
      for (const result of results) {
        if (result.status === 'rejected') failures.push(result.reason)
      }
      // Borrowed handles are caller-owned; forget them without closing.
      for (const [handle, record] of externalRecords) {
        if (!record.owned) externalRecords.delete(handle)
      }
      if (failures.length > 0) {
        const error = new Error(
          `OpenCode server disposal left ${failures.length} cleanup failure(s): `
          + failures.map((failure) => errorText(failure)).join('; ').slice(0, 600),
        )
        error.errors = failures
        throw error
      }
      records.clear()
      externalRecords.clear()
    })()
    const wrapped = run.catch((error) => {
      // A failed cleanup keeps its records so a later dispose() can retry.
      disposalPromise = undefined
      throw error
    })
    disposalPromise = wrapped
    return disposalPromise
  }

  return { acquire, invalidate, generationOf, dispose }
}
