/**
 * OpenCode private-server lifecycle.
 *
 * The command bridge owns no server by default. This module starts one only
 * when a catalog or command actually needs it, keys it by the profile route and
 * working directory, and closes a manager-created process after its last lease
 * is released (or on disposal). Configured `opencodeServer` handles are borrowed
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
  if (!child || child.exitCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = () => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve()
    }
    try {
      child.once?.('close', finish)
      child.once?.('exit', finish)
    } catch {
      finish()
      return
    }
    timer = setTimeout(finish, ms)
    timer.unref?.()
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
  /** active startup controllers for disposal. */
  const startups = new Set()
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
      release() {
        if (releasePromise !== undefined) return releasePromise
        releasePromise = releaseRecord(record)
        return releasePromise
      },
    }
  }

  function addLease(record) {
    record.leases += 1
    return makeLease(record)
  }

  async function closeRecord(record) {
    if (record.closed) return record.closePromise
    record.closed = true
    record.closePromise = (async () => {
      if (!record.owned) return
      if (record.externalHandle !== undefined) {
        const handle = record.externalHandle
        try {
          if (typeof handle.close === 'function') await handle.close()
          else if (typeof handle.stop === 'function') await handle.stop()
          else if (typeof handle.release === 'function') await handle.release()
          else if (handle.child) {
            try {
              await killTree(handle.child)
            } catch {
              /* reported below via the child exit wait */
            }
            await waitForChildExit(handle.child, CLOSE_GRACE_MS)
          }
        } finally {
          externalRecords.delete(handle)
        }
        return
      }
      const child = record.child
      if (child === undefined || child === null) return
      try {
        await killTree(child)
      } catch {
        /* the child may already be gone; wait below still bounds the close */
      }
      await waitForChildExit(child, CLOSE_GRACE_MS)
      try {
        child.stdout?.destroy?.()
        child.stderr?.destroy?.()
      } catch {
        /* already closed */
      }
    })()
    return record.closePromise
  }

  async function releaseRecord(record) {
    if (record.leases > 0) record.leases -= 1
    if (record.leases > 0) return
    if (record.owned) {
      if (record.key !== undefined && records.get(record.key) === record) records.delete(record.key)
      await closeRecord(record)
      return
    }
    if (record.externalHandle !== undefined) externalRecords.delete(record.externalHandle)
  }

  async function acquireExternal(server, { owned } = {}) {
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
    const recordOwned = owned === true || server?.owned === true
    const existing = externalRecords.get(server)
    if (existing !== undefined && !existing.closed) {
      if (recordOwned) existing.owned = true
      return addLease(existing)
    }
    const record = {
      key: undefined,
      externalHandle: server,
      baseUrl,
      port,
      password: typeof server?.password === 'string' ? server.password : undefined,
      token: typeof server?.token === 'string' ? server.token : undefined,
      version: typeof server?.version === 'string' ? server.version : undefined,
      owned: recordOwned,
      leases: 0,
      closed: false,
      closePromise: undefined,
    }
    externalRecords.set(server, record)
    return addLease(record)
  }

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
      let captured = ''
      let url
      let password = typeof initialPassword === 'string' && initialPassword.length > 0
        ? initialPassword
        : undefined
      let verifying = false
      let conflict = false
      let deadlineTimer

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

      const observe = (text) => {
        captured = (captured + text).slice(-STARTUP_CAPTURE_LIMIT)
        if (conflictEvidence(captured)) conflict = true
        if (url === undefined) {
          const match = /server listening on ((?:https?:\/\/)[^\s]+)/i.exec(captured)
          if (match !== null) url = match[1].replace(/[),.;]+$/, '')
        }
        if (url !== undefined && !isLoopbackUrl(url)) {
          fail(serverFailure('reported a non-loopback URL'))
          return
        }
        if (password === undefined) {
          const match = /server password ([^\s]+)/i.exec(captured)
          if (match !== null) password = match[1]
        }
        void check()
      }

      const onStdout = (chunk) => observe(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
      const onStderr = (chunk) => observe(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk))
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
      deadlineTimer.unref?.()
    })
  }

  async function startAttempt({ key, cwd, dshSessionId, controller, deadline }) {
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
        env,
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
        initialPassword: typeof env?.OPENCODE_PASSWORD === 'string' ? env.OPENCODE_PASSWORD : undefined,
        recordCancelled: (remove) => removeAbort.push(remove),
      })
      const password = ready.password || (typeof env?.OPENCODE_PASSWORD === 'string' && env.OPENCODE_PASSWORD.length > 0
        ? env.OPENCODE_PASSWORD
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
      try {
        await killTree(child)
      } catch {
        /* waiting below still bounds cleanup */
      }
      await waitForChildExit(child, CLOSE_GRACE_MS)
      throw error
    } finally {
      for (const remove of removeAbort) remove()
    }
  }

  async function startWithRetries({ key, cwd, dshSessionId, signal }) {
    const deadline = Date.now() + startupTimeoutMs
    const controller = new AbortController()
    controller.children = new Set()
    startups.add(controller)
    const onAbort = () => controller.abort(signal?.reason)
    if (signal?.aborted) controller.abort(signal.reason)
    else signal?.addEventListener('abort', onAbort, { once: true })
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
          return await startAttempt({ key, cwd, dshSessionId, controller, deadline })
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
      signal?.removeEventListener('abort', onAbort)
    }
  }

  async function acquire({ profileKey, cwd, dshSessionId, signal, server, owned } = {}) {
    if (disposed) throw serverFailure('is shutting down')
    if (server !== undefined) return acquireExternal(server, { owned })

    const key = JSON.stringify([
      String(profileKey ?? ''),
      routeKeyPart(route),
      normalizeCwd(cwd),
    ])
    const existing = records.get(key)
    if (existing !== undefined && !existing.closed) return addLease(existing)

    let pending = inFlight.get(key)
    if (pending === undefined) {
      pending = startWithRetries({ key, cwd: typeof cwd === 'string' ? cwd : undefined, dshSessionId, signal })
      inFlight.set(key, pending)
      void pending.then(
        () => { if (inFlight.get(key) === pending) inFlight.delete(key) },
        () => { if (inFlight.get(key) === pending) inFlight.delete(key) },
      )
    } else if (signal !== undefined) {
      // A second waiter must not be left hanging if its own caller cancels.
      pending = Promise.race([
        pending,
        new Promise((_, reject) => {
          if (signal.aborted) reject(serverFailure('startup was cancelled'))
          else signal.addEventListener('abort', () => reject(serverFailure('startup was cancelled')), { once: true })
        }),
      ])
    }
    const record = await pending
    return addLease(record)
  }

  function dispose() {
    if (disposalPromise !== undefined) return disposalPromise
    disposalPromise = (async () => {
      disposed = true
      const controllers = [...startups]
      for (const controller of controllers) {
        controller.abort(serverFailure('is shutting down'))
        for (const child of controller.children ?? []) {
          try {
            await killTree(child)
          } catch {
            /* the startup promise also awaits its own child close */
          }
        }
      }
      await Promise.allSettled([...inFlight.values()])
      const owned = [...records.values(), ...externalRecords.values()].filter((record) => record.owned)
      await Promise.allSettled(owned.map((record) => closeRecord(record)))
      records.clear()
      externalRecords.clear()
    })()
    return disposalPromise
  }

  return { acquire, dispose }
}
