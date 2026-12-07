/**
 * Cross-process physical-store and registry-file leases.
 *
 * A lock is a private directory under `lockRoot` keyed by the canonical lock
 * key. Readers (`use`) publish one unique, owner-token file each and coexist.
 * A writer (`mutation`/`write`) publishes an atomic `writer` reservation and
 * then proves that no live reader remains. Both sides re-check the other's
 * marker, so a reader cannot slip in after a writer's scan and a writer cannot
 * slip in after a reader's check.
 *
 * Owner tokens carry `{pid, processStart, nonce}`. A stale marker is reclaimed
 * only after the OS proves the recorded process is dead: either the PID is gone,
 * or the PID is live with a different process-start identity (PID reuse). A
 * live matching identity is always contention, a malformed or unreadable token
 * is unknown ownership, and elapsed time alone never steals a lock.
 *
 * `withRegistryWrite` holds the file lease over the caller's fresh reload,
 * merge and unique-temp rename. It is deliberately not reentrant: a nested
 * acquisition of the same canonical file rejects `CONFLICT` instead of
 * deadlocking. Consumers must never hold this lease across a human login.
 */
import { createHash, randomUUID as nodeRandomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, posix, win32 } from 'node:path'
import { spawnSync } from 'node:child_process'
import { AccountError, ERROR_CODES } from './types.js'

const DEFAULT_TIMEOUT_MS = 5000
const MAX_TIMEOUT_MS = 5000
const POLL_MIN_MS = 10
const POLL_MAX_MS = 40
const MAX_SCOPE_BYTES = 4096

const WRITER_DIR = 'writer'
const OWNER_FILE = 'owner.json'
const USE_PREFIX = 'use-'
const USE_SUFFIX = '.json'

const pathApi = (platform) => (platform === 'win32' ? win32 : posix)

/**
 * A finite, non-negative timeout in milliseconds, capped at five seconds.
 * Callers may lower the bound but never raise it.
 */
function boundTimeout(value, fallback = DEFAULT_TIMEOUT_MS) {
  if (!Number.isFinite(value) || value < 0) return fallback
  return Math.min(Math.trunc(value), MAX_TIMEOUT_MS)
}

function invalid(message) {
  return new AccountError(ERROR_CODES.INVALID_INPUT, message)
}

function conflict(message) {
  return new AccountError(ERROR_CODES.CONFLICT, message)
}

function cancelled(message) {
  return new AccountError(ERROR_CODES.CANCELLED, message)
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function assertScope(scope) {
  if (typeof scope !== 'string' || scope.trim() === '') {
    throw invalid('store scope must be a non-empty string')
  }
  if (Buffer.byteLength(scope) > MAX_SCOPE_BYTES) {
    throw invalid('store scope is too long')
  }
  if (/[\u0000-\u001f\u007f]/.test(scope)) {
    throw invalid('store scope contains control characters')
  }
  return scope
}

function storeKey(scope) {
  return `store:${assertScope(scope)}`
}

function canonicalFile(file, platform) {
  const api = pathApi(platform)
  if (typeof file !== 'string' || file.trim() === '' || !api.isAbsolute(file)) {
    throw invalid('registry file must be an absolute path')
  }
  if (/[\u0000-\u001f\u007f]/.test(file)) {
    throw invalid('registry file contains control characters')
  }
  let canonical = api.normalize(api.resolve(file))
  if (platform === 'win32') canonical = canonical.toLowerCase()
  return canonical
}

function fileKey(file, platform) {
  return `file:${sha256(canonicalFile(file, platform))}`
}

function lockDirFor(lockRoot, key) {
  return join(lockRoot, `${sha256(key)}.lock`)
}

function writerDirFor(lockRoot, key) {
  return join(lockDirFor(lockRoot, key), WRITER_DIR)
}

function usePathFor(lockRoot, key, id) {
  return join(lockDirFor(lockRoot, key), `${USE_PREFIX}${id}${USE_SUFFIX}`)
}

function isAbortSignal(value) {
  return (
    value !== undefined &&
    value !== null &&
    typeof value.aborted === 'boolean' &&
    typeof value.addEventListener === 'function' &&
    typeof value.removeEventListener === 'function'
  )
}

function assertSignal(signal) {
  if (signal !== undefined && signal !== null && !isAbortSignal(signal)) {
    throw invalid('signal must be an AbortSignal')
  }
  return signal ?? undefined
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw cancelled('store lock acquisition cancelled')
}

function warn(logger, message) {
  try {
    if (typeof logger === 'function') logger(message)
    else logger?.warn?.(message)
  } catch {
    // Logging must never change lock semantics.
  }
}

/** Valid, non-secret owner token: OS process identity plus a random nonce. */
function isValidOwner(owner) {
  return (
    owner !== null &&
    typeof owner === 'object' &&
    Number.isInteger(owner.pid) &&
    owner.pid > 0 &&
    typeof owner.processStart === 'string' &&
    owner.processStart !== '' &&
    typeof owner.nonce === 'string' &&
    owner.nonce !== ''
  )
}

function sameOwner(a, b) {
  return (
    isValidOwner(a) &&
    isValidOwner(b) &&
    a.pid === b.pid &&
    a.processStart === b.processStart &&
    a.nonce === b.nonce
  )
}

function isValidRecord(record) {
  return (
    record !== null &&
    typeof record === 'object' &&
    typeof record.id === 'string' &&
    record.id !== '' &&
    typeof record.key === 'string' &&
    (record.mode === 'use' || record.mode === 'mutation' || record.mode === 'write') &&
    isValidOwner(record.owner)
  )
}

function recordMatches(record, lease) {
  return (
    isValidRecord(record) &&
    record.id === lease.id &&
    record.key === lease.key &&
    sameOwner(record.owner, lease.owner)
  )
}

function isLeaseShape(lease) {
  return (
    lease !== null &&
    typeof lease === 'object' &&
    typeof lease.id === 'string' &&
    lease.id !== '' &&
    typeof lease.key === 'string' &&
    lease.key !== '' &&
    (lease.mode === 'use' || lease.mode === 'mutation' || lease.mode === 'write') &&
    isValidOwner(lease.owner)
  )
}

let selfStartCache
let selfStartPlatform

/**
 * The OS creation identity for one process. On Linux this is `/proc` starttime;
 * on macOS and other POSIX hosts it is `ps lstart`; on Windows it is the
 * process StartTime from PowerShell. `null` means the identity cannot be
 * proven and callers must fail closed.
 */
function probeProcessStart(pid, platform) {
  if (platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      if (close < 0) return null
      const fields = stat.slice(close + 2).trim().split(/\s+/)
      return fields[19] ?? null
    } catch {
      return null
    }
  }
  if (platform === 'win32') {
    const script = `try { $p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().ToString('o') } catch { exit 3 }`
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    })
    if (result.error || result.status !== 0) return null
    const text = String(result.stdout ?? '').trim()
    return text === '' ? null : text
  }
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    timeout: 4000,
  })
  if (result.error || result.status !== 0) return null
  const text = String(result.stdout ?? '').trim()
  return text === '' ? null : text
}

function selfStart(platform) {
  if (selfStartCache !== undefined && selfStartPlatform === platform) return selfStartCache
  selfStartPlatform = platform
  selfStartCache = probeProcessStart(process.pid, platform)
  return selfStartCache
}

function processStartFor(pid, platform) {
  if (pid === process.pid) return selfStart(platform)
  return probeProcessStart(pid, platform)
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but this user may not signal it.
    return error?.code === 'EPERM'
  }
}

/**
 * True only when the recorded process is proven gone. `false` also covers every
 * unknown case, so callers treat it as live/unknown and keep failing closed.
 */
function ownerIsStale(owner, platform) {
  if (!isValidOwner(owner)) return false
  if (!isAlive(owner.pid)) return true
  const actual = processStartFor(owner.pid, platform)
  // A probe can lose a race with process exit; re-check before failing closed.
  if (actual === null || actual === undefined) return !isAlive(owner.pid)
  return actual !== owner.processStart
}

/** Read a lock record, distinguishing a missing file from an I/O failure. */
function readRecord(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' }
    return { status: 'error', error }
  }
  let record
  try {
    record = JSON.parse(text)
  } catch {
    return { status: 'unknown' }
  }
  if (!isValidRecord(record)) return { status: 'unknown' }
  return { status: 'ok', record }
}

function writeRecord(file, record) {
  writeFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: 'wx' })
}

function recordMetadata(metadata) {
  const safe = {}
  if (typeof metadata?.provider === 'string') safe.provider = metadata.provider
  if (typeof metadata?.bindingKey === 'string') safe.bindingKey = metadata.bindingKey
  if (typeof metadata?.operationId === 'string') safe.operationId = metadata.operationId
  return safe
}

function buildRecord(key, mode, metadata, now, randomUUID, platform) {
  const processStart = selfStart(platform)
  if (typeof processStart !== 'string' || processStart === '') {
    throw conflict('cannot prove the local process identity')
  }
  const acquiredAt = now()
  return {
    version: 1,
    id: randomUUID(),
    key,
    mode,
    owner: {
      pid: process.pid,
      processStart,
      nonce: randomUUID(),
    },
    acquiredAt: Number.isFinite(acquiredAt) ? acquiredAt : Date.now(),
    ...recordMetadata(metadata),
  }
}

function writerState(writerDir, platform) {
  if (!existsSync(writerDir)) return 'absent'
  const current = readRecord(join(writerDir, OWNER_FILE))
  if (current.status === 'missing') return 'absent'
  if (current.status !== 'ok') return 'unknown'
  return ownerIsStale(current.record.owner, platform) ? 'stale' : 'live'
}

/**
 * Reclaim one stale writer reservation. The token is read twice: the second
 * read must still name the same owner immediately before the atomic rename, so
 * a concurrently replaced reservation is never deleted by mistake.
 */
function reclaimWriter(writerDir, platform, logger) {
  const first = readRecord(join(writerDir, OWNER_FILE))
  if (first.status !== 'ok') return false
  if (!ownerIsStale(first.record.owner, platform)) return false
  const second = readRecord(join(writerDir, OWNER_FILE))
  if (second.status !== 'ok' || !recordMatches(second.record, first.record)) return false
  const tomb = `${writerDir}.stale-${process.pid}-${nodeRandomUUID().replaceAll('-', '')}`
  try {
    renameSync(writerDir, tomb)
  } catch (error) {
    // Another reclaimer may have won; a missing writer is equally free.
    return error?.code === 'ENOENT'
  }
  try {
    rmSync(tomb, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
  } catch {
    warn(logger, 'accounts: reclaimed lock tombstone could not be removed')
  }
  warn(logger, 'accounts: reclaimed a lock left by a dead process')
  return true
}

function removeStaleReader(file, platform) {
  const first = readRecord(file)
  if (first.status !== 'ok') return false
  if (!ownerIsStale(first.record.owner, platform)) return false
  const second = readRecord(file)
  if (second.status !== 'ok' || !recordMatches(second.record, first.record)) return false
  try {
    unlinkSync(file)
    return true
  } catch (error) {
    return error?.code === 'ENOENT'
  }
}

/** Scan readers after a writer reservation exists; true means one is active. */
function hasLiveReader(dir, platform) {
  let names
  try {
    names = readdirSync(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw conflict('store lock directory is unreadable')
  }
  for (const name of names) {
    if (!name.startsWith(USE_PREFIX) || !name.endsWith(USE_SUFFIX)) continue
    const file = join(dir, name)
    const current = readRecord(file)
    if (current.status === 'missing') continue
    if (current.status === 'error') return true
    if (current.status === 'unknown') return true
    if (ownerIsStale(current.record.owner, platform)) {
      if (removeStaleReader(file, platform)) continue
      // The stale file could not be removed; fail closed.
      if (!existsSync(file)) continue
      return true
    }
    return true
  }
  return false
}

function removeOwnedWriter(writerDir, lease) {
  const ownerFile = join(writerDir, OWNER_FILE)
  const current = readRecord(ownerFile)
  if (current.status === 'missing') return
  if (current.status === 'error') throw conflict('store lock release failed')
  if (current.status !== 'ok' || !recordMatches(current.record, lease)) return
  const tomb = `${writerDir}.released-${process.pid}-${nodeRandomUUID().replaceAll('-', '')}`
  try {
    renameSync(writerDir, tomb)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw conflict('store lock release failed')
  }
  try {
    rmSync(tomb, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
  } catch {
    // The reservation is atomically out of the way; a leftover tombstone is
    // harmless and must not turn a successful release into a failure.
  }
}

function removeOwnedReader(file, lease) {
  const current = readRecord(file)
  if (current.status === 'missing') return
  if (current.status === 'error') throw conflict('store lock release failed')
  if (current.status !== 'ok' || !recordMatches(current.record, lease)) return
  try {
    unlinkSync(file)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw conflict('store lock release failed')
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

/**
 * Create the shared lock domain.
 *
 * @param {{
 *   lockRoot: string,
 *   platform?: string,
 *   now?: () => number,
 *   randomUUID?: () => string,
 *   timeoutMs?: number,
 *   logger?: {warn?: (message: string) => void}|((message: string) => void),
 * }} options
 */
export function createStoreLocks(options = {}) {
  const {
    lockRoot,
    platform = process.platform,
    now = Date.now,
    randomUUID = nodeRandomUUID,
    logger,
  } = options
  const api = pathApi(platform)
  if (typeof lockRoot !== 'string' || lockRoot.trim() === '' || !api.isAbsolute(lockRoot)) {
    throw invalid('lockRoot must be an absolute path')
  }
  if (/[\u0000-\u001f\u007f]/.test(lockRoot)) {
    throw invalid('lockRoot contains control characters')
  }
  if (typeof now !== 'function' || typeof randomUUID !== 'function') {
    throw invalid('now and randomUUID must be functions')
  }
  const defaultTimeoutMs = boundTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const root = api.normalize(api.resolve(lockRoot))

  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new AccountError(ERROR_CODES.CONFLICT, 'lockRoot is not writable', { cause: error })
  }

  /** @type {Map<string, Set<object>>} */
  const active = new Map()
  const leaseState = new WeakMap()
  const releasedLeases = new WeakSet()
  let disposed = false

  function ensureDir(key) {
    const dir = lockDirFor(root, key)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (error) {
      throw new AccountError(ERROR_CODES.CONFLICT, 'store lock directory is unavailable', {
        cause: error,
      })
    }
    return dir
  }

  function checkReentrancy(key, mode) {
    const held = active.get(key)
    if (!held || held.size === 0) return
    if (mode === 'use') {
      for (const lease of held) {
        if (lease.mode !== 'use') throw conflict('store lock is already held by this process')
      }
      return
    }
    throw conflict('store lock is already held by this process')
  }

  function track(lease) {
    let held = active.get(lease.key)
    if (!held) {
      held = new Set()
      active.set(lease.key, held)
    }
    held.add(lease)
  }

  function untrack(lease) {
    const held = active.get(lease.key)
    if (!held) return
    held.delete(lease)
    if (held.size === 0) active.delete(lease.key)
  }

  function makeLease(record, path, mode, signal, controller) {
    const lease = {
      id: record.id,
      key: record.key,
      mode,
      owner: Object.freeze({ ...record.owner }),
      signal,
      release: () => release(lease),
    }
    Object.freeze(lease)
    leaseState.set(lease, { record, path, controller, released: false })
    track(lease)
    return lease
  }

  async function release(lease) {
    if (!isLeaseShape(lease)) throw invalid('invalid store lease')
    if (releasedLeases.has(lease)) return
    const state = leaseState.get(lease)
    if (state?.released) {
      releasedLeases.add(lease)
      return
    }
    try {
      const path = state?.path ?? (lease.mode === 'use'
        ? usePathFor(root, lease.key, lease.id)
        : writerDirFor(root, lease.key))
      if (lease.mode === 'use') removeOwnedReader(path, lease)
      else removeOwnedWriter(path, lease)
    } finally {
      state?.controller?.abort()
    }
    if (state) {
      state.released = true
      untrack(lease)
    }
    releasedLeases.add(lease)
  }

  function tryAcquireReader(key, metadata, mode) {
    const dir = ensureDir(key)
    const writerDir = join(dir, WRITER_DIR)

    const before = writerState(writerDir, platform)
    if (before === 'unknown') return { busy: true }
    if (before === 'stale') reclaimWriter(writerDir, platform, logger)
    if (existsSync(writerDir) && writerState(writerDir, platform) !== 'absent') {
      return { busy: true }
    }

    const record = buildRecord(key, mode, metadata, now, randomUUID, platform)
    const path = usePathFor(root, key, record.id)
    const temp = join(dir, `.tmp-${record.id}`)
    try {
      writeRecord(temp, record)
      renameSync(temp, path)
    } catch (error) {
      try {
        unlinkSync(temp)
      } catch {
        // The temp may already have moved or never been created.
      }
      throw new AccountError(ERROR_CODES.CONFLICT, 'store lock admission failed', {
        cause: error,
      })
    }

    // Re-check after publishing the reader: either the writer sees our reader
    // and aborts, or we see the writer and abort. Both aborting is harmless.
    let after
    try {
      after = writerState(writerDir, platform)
      if (after === 'stale') {
        reclaimWriter(writerDir, platform, logger)
        after = existsSync(writerDir) ? writerState(writerDir, platform) : 'absent'
      }
    } catch (error) {
      try {
        removeOwnedReader(path, record)
      } catch {
        // Best effort; the original I/O failure is the reported outcome.
      }
      throw error instanceof AccountError
        ? error
        : new AccountError(ERROR_CODES.CONFLICT, 'store lock admission failed', { cause: error })
    }
    if (after === 'absent') return { record, path }
    try {
      removeOwnedReader(path, record)
    } catch {
      throw conflict('store lock admission failed')
    }
    return { busy: true }
  }

  function tryAcquireWriter(key, mode, metadata) {
    const dir = ensureDir(key)
    const writerDir = join(dir, WRITER_DIR)
    const record = buildRecord(key, mode, metadata, now, randomUUID, platform)
    const temp = join(dir, `.tmp-writer-${record.id}`)
    try {
      mkdirSync(temp, { mode: 0o700 })
      writeRecord(join(temp, OWNER_FILE), record)
    } catch (error) {
      try {
        rmSync(temp, { recursive: true, force: true })
      } catch {
        // A leftover temp directory is inert.
      }
      throw new AccountError(ERROR_CODES.CONFLICT, 'store lock admission failed', {
        cause: error,
      })
    }

    try {
      renameSync(temp, writerDir)
    } catch (error) {
      try {
        rmSync(temp, { recursive: true, force: true })
      } catch {
        // A leftover temp directory is inert.
      }
      if (existsSync(writerDir)) {
        if (writerState(writerDir, platform) === 'stale') {
          reclaimWriter(writerDir, platform, logger)
        }
      } else if (error?.code !== 'ENOENT') {
        // A transient rename failure is contention, not permission to proceed.
      }
      return { busy: true }
    }

    let live
    try {
      live = hasLiveReader(dir, platform)
    } catch (error) {
      // The reservation we just created must not survive a failed scan.
      try {
        removeOwnedWriter(writerDir, record)
      } catch {
        // Best effort; the original I/O failure is the reported outcome.
      }
      throw error instanceof AccountError
        ? error
        : new AccountError(ERROR_CODES.CONFLICT, 'store lock admission failed', { cause: error })
    }
    if (live) {
      // Our reader files are owned by other processes; drop our reservation.
      const current = readRecord(join(writerDir, OWNER_FILE))
      if (current.status === 'ok' && recordMatches(current.record, record)) {
        removeOwnedWriter(writerDir, record)
      }
      return { busy: true }
    }
    return { record, path: writerDir }
  }

  async function acquireKey(key, mode, metadata, timeoutMs) {
    if (disposed) throw conflict('store locks are disposed')
    const signal = assertSignal(metadata?.signal)
    throwIfAborted(signal)
    checkReentrancy(key, mode)

    const budget = boundTimeout(timeoutMs, defaultTimeoutMs)
    const started = Date.now()
    // One attempt always runs, even with a zero budget.
    for (;;) {
      throwIfAborted(signal)
      let attempt
      try {
        attempt = mode === 'use'
          ? tryAcquireReader(key, metadata, mode)
          : tryAcquireWriter(key, mode, metadata)
      } catch (error) {
        if (error instanceof AccountError) throw error
        throw new AccountError(ERROR_CODES.CONFLICT, 'store lock admission failed', {
          cause: error,
        })
      }
      if (attempt.record) {
        const controller = signal ? undefined : new AbortController()
        const leaseSignal = signal ?? controller.signal
        return makeLease(attempt.record, attempt.path, mode, leaseSignal, controller)
      }
      const elapsed = Date.now() - started
      if (elapsed >= budget) {
        throw conflict('store lock is held by another process')
      }
      const remaining = budget - elapsed
      await sleep(Math.max(POLL_MIN_MS, Math.min(POLL_MAX_MS, remaining)))
    }
  }

  async function acquire(scope, metadata = {}) {
    const key = storeKey(scope)
    if (metadata !== null && typeof metadata !== 'object') {
      throw invalid('lock metadata must be an object')
    }
    const mode = metadata?.mode ?? 'use'
    if (mode !== 'use' && mode !== 'mutation') {
      throw invalid('lock mode must be use or mutation')
    }
    return acquireKey(key, mode, metadata, defaultTimeoutMs)
  }

  async function runWithLease(scope, mode, fn, options) {
    if (typeof fn !== 'function') throw invalid('lock callback must be a function')
    if (options !== undefined && (options === null || typeof options !== 'object')) {
      throw invalid('lock options must be an object')
    }
    const signal = assertSignal(options?.signal)
    const lease = await acquireKey(storeKey(scope), mode, { mode, signal }, defaultTimeoutMs)
    let value
    let failure
    try {
      value = await fn(lease)
    } catch (error) {
      failure = error
    }
    try {
      await lease.release()
    } catch (error) {
      warn(logger, 'accounts: store lock release failed')
      if (!failure) failure = error
    }
    if (failure) throw failure
    return value
  }

  function withLock(scope, fn, options = {}) {
    const mode = options?.mode ?? 'use'
    if (mode !== 'use' && mode !== 'mutation') {
      return Promise.reject(invalid('lock mode must be use or mutation'))
    }
    return runWithLease(scope, mode, fn, options)
  }

  async function acquireStoreUse(scope, metadata = {}) {
    const lease = await acquire(scope, { ...metadata, mode: 'use' })
    return () => lease.release()
  }

  function withStoreMutation(scope, fn, options = {}) {
    return runWithLease(scope, 'mutation', fn, options)
  }

  async function withRegistryWrite(file, fn, options = {}) {
    if (typeof fn !== 'function') throw invalid('lock callback must be a function')
    if (options !== undefined && (options === null || typeof options !== 'object')) {
      throw invalid('lock options must be an object')
    }
    const key = fileKey(file, platform)
    const signal = assertSignal(options?.signal)
    const timeoutMs = boundTimeout(options?.timeoutMs, defaultTimeoutMs)
    const lease = await acquireKey(key, 'write', { signal }, timeoutMs)
    let value
    let failure
    try {
      value = await fn(lease)
    } catch (error) {
      failure = error
    }
    try {
      await lease.release()
    } catch (error) {
      warn(logger, 'accounts: registry lock release failed')
      if (!failure) failure = error
    }
    if (failure) throw failure
    return value
  }

  async function dispose() {
    disposed = true
    const leases = []
    for (const held of active.values()) {
      for (const lease of held) leases.push(lease)
    }
    await Promise.allSettled(leases.map((lease) => lease.release()))
    active.clear()
  }

  return {
    acquire,
    release,
    withLock,
    acquireStoreUse,
    withStoreMutation,
    withRegistryWrite,
    dispose,
  }
}

/** Private helpers for the lock suite; not part of the consumer contract. */
export const __test = Object.freeze({
  storeKey,
  fileKey,
  lockDirFor,
  writerDirFor,
  boundTimeout,
})
