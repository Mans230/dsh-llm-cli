/**
 * Manager-owned pending operation lifecycle.
 *
 * A mutation may outlive the HTTP request that accepted it: once an action is
 * admitted with a 202 response, the accounts manager owns its state. This
 * module is that owner. It keeps a bounded in-memory map of operations,
 * idempotency keys and short-lived display instructions (a device URL/code),
 * and never starts, retries or reconciles provider work itself.
 *
 * Invariants:
 *
 * - `reserve` is synchronous admission. The same requestId with the same
 *   action/provider/account/subject returns the existing operation (and its
 *   sanitized result). Any other reuse is `CONFLICT`. Secret material never
 *   participates in that identity and is never stored.
 * - The deadline is `startedAt + ttlMs` (default and maximum 600s) and is
 *   immutable. Polling, replay and instruction changes cannot extend it.
 * - Non-terminal states move only forward: starting -> pending -> verifying.
 *   Terminal states are immutable and settle exactly once.
 * - An instruction exists only while starting/pending. Completion, cancel,
 *   expiry and dispose erase it. A terminal operation retains only safe
 *   metadata and a positively allowlisted MutationResult.
 * - Pending operations are bounded (5 by default) and completed retention is
 *   bounded (32 by default, 10 minutes from completion).
 * - `dispose` cancels pending work and clears timers; it never restarts work.
 *
 * No log line contains a subject, account id, request id, provider output,
 * instruction URL/code or result detail.
 */
import { randomUUID } from 'node:crypto'
import {
  AccountError,
  ERROR_CODES,
  PENDING_TTL_MS,
  isProviderId,
} from './types.js'
import { projectError, projectPublicOperation } from './public-view.js'

/** Sanitized terminal results are reusable for 10 minutes. */
export const DEFAULT_COMPLETED_RETENTION_MS = 600_000
/** At most five pending operations per manager instance. */
export const DEFAULT_MAX_PENDING = 5
/** At most 32 completed operations retained per manager instance. */
export const DEFAULT_MAX_COMPLETED = 32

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
const TERMINAL_STATES = new Set(['succeeded', 'failed', 'cancelled', 'expired'])
const STATE_RANK = Object.freeze({ starting: 0, pending: 1, verifying: 2 })
const INSTRUCTION_STATES = new Set(['starting', 'pending'])

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_OPERATION_ID = /^[A-Za-z0-9][A-Za-z0-9._~:-]{0,199}$/
const SAFE_RESULT_CODE = /^[A-Z][A-Z0-9_]{0,63}$/
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const MAX_SUBJECT_LENGTH = 512
const MAX_ACCOUNT_ID_LENGTH = 200
const MAX_URL_LENGTH = 2048
const MAX_INSTRUCTION_CODE_LENGTH = 512
const MAX_NOTE_LENGTH = 300
const MAX_WARNINGS = 32
const MAX_TIMER_MS = 2_147_483_647

function invalid(message) {
  return new AccountError(ERROR_CODES.INVALID_INPUT, message)
}

function cancelled(message) {
  return new AccountError(ERROR_CODES.CANCELLED, message)
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isTerminal(record) {
  return TERMINAL_STATES.has(record.state)
}

/** A safe operation result code; anything else falls back by state. */
function safeResultCode(value) {
  return typeof value === 'string' && SAFE_RESULT_CODE.test(value) ? value : undefined
}

function resultCodeForState(state) {
  if (state === 'succeeded') return ERROR_CODES.OK
  if (state === 'cancelled') return ERROR_CODES.CANCELLED
  if (state === 'expired') return ERROR_CODES.TIMEOUT
  return 'ERROR'
}

/**
 * Provider-scoped public account id, or undefined. Reuses the frozen public
 * projection so a native/secret/path-shaped value is never retained.
 */
function publicAccountId(value, provider) {
  if (typeof value !== 'string') return undefined
  const probe = projectPublicOperation({
    id: 'pending-account',
    provider,
    action: 'add',
    state: 'starting',
    expiresAt: 0,
    accountId: value,
  })
  return probe?.accountId
}

function safeOpaque(value) {
  return typeof value === 'string' && SAFE_OPERATION_ID.test(value) ? value : undefined
}

function boundedInteger(value, fallback, name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const actual = value === undefined ? fallback : value
  if (!Number.isSafeInteger(actual) || actual < minimum) {
    throw invalid(`pending ${name} must be an integer of at least ${minimum}`)
  }
  // A hard maximum may only lower a caller's request (the 600s deadline), never
  // be exceeded.
  return Math.min(actual, maximum)
}

function requireUuid(value) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalid('requestId must be a UUID')
  }
  return value.toLowerCase()
}

function requireAction(value) {
  if (!OPERATION_ACTIONS.includes(value)) {
    throw invalid('action must be a supported operation action')
  }
  return value
}

function requireProvider(value) {
  if (!isProviderId(value)) throw invalid('provider must be one of the enabled providers')
  return value
}

function requireSubject(value) {
  if (typeof value !== 'string' || value === '') throw invalid('subject must be a non-empty string')
  if (value.length > MAX_SUBJECT_LENGTH || CONTROL_CHARS.test(value)) {
    throw invalid('subject is too long or contains control characters')
  }
  return value
}

function canonicalAccountId(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw invalid('accountId must be a string when present')
  if (value.length > MAX_ACCOUNT_ID_LENGTH || CONTROL_CHARS.test(value)) {
    throw invalid('accountId is too long or contains control characters')
  }
  return value
}

function requireTimestamp(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid('pending time must be a non-negative integer epoch-millisecond value')
  }
  return value
}

/** Positive allowlist for a display instruction after the caller sanitizer. */
function copyInstruction(value) {
  if (!isPlainObject(value)) return undefined
  const instruction = {}
  if (typeof value.url === 'string' && value.url !== '' && value.url.length <= MAX_URL_LENGTH) {
    instruction.url = value.url
  }
  if (
    typeof value.code === 'string' &&
    value.code !== '' &&
    value.code.length <= MAX_INSTRUCTION_CODE_LENGTH
  ) {
    instruction.code = value.code
  }
  if (typeof value.note === 'string' && value.note !== '' && value.note.length <= MAX_NOTE_LENGTH) {
    instruction.note = value.note
  }
  return Object.keys(instruction).length === 0 ? undefined : instruction
}

/**
 * Default instruction sanitizer. Reuses the frozen public-operation allowlist
 * without requiring every caller to pass a helper: a URL must be verified
 * HTTPS, a device code is bounded/display-only, and a note is safe text.
 */
function defaultSanitizeInstruction(value) {
  if (value === undefined || value === null) return undefined
  const probe = projectPublicOperation({
    id: 'pending-instruction',
    provider: 'codex',
    action: 'add',
    state: 'starting',
    expiresAt: 0,
    instruction: value,
  })
  return probe?.instruction
}

/** Detached copy of a stored sanitized MutationResult. */
function cloneResult(value) {
  if (value === undefined) return undefined
  const clone = {
    status: value.status,
    code: value.code,
  }
  if (value.accountId !== undefined) clone.accountId = value.accountId
  if (value.operationId !== undefined) clone.operationId = value.operationId
  clone.warnings = Array.isArray(value.warnings) ? value.warnings.map((warning) => ({ ...warning })) : []
  if (value.error !== undefined) clone.error = { ...value.error }
  return clone
}

/**
 * Create one manager-owned pending operation registry.
 *
 * @param {{
 *   now?: () => number,
 *   ttlMs?: number,
 *   completedRetentionMs?: number,
 *   maxPending?: number,
 *   maxCompleted?: number,
 *   idFactory?: () => string,
 *   sanitizeInstruction?: (value: unknown) => object|undefined,
 *   logger?: {debug?: Function, warn?: Function, error?: Function},
 * }} [options]
 */
export function createPendingManager(options = {}) {
  const source = options ?? {}
  const nowOption = source.now ?? Date.now
  const idFactory = source.idFactory ?? randomUUID
  const sanitizeInstruction = source.sanitizeInstruction ?? defaultSanitizeInstruction
  const logger = source.logger

  if (typeof nowOption !== 'function') throw invalid('pending now must be a function')
  if (typeof idFactory !== 'function') throw invalid('pending idFactory must be a function')
  if (typeof sanitizeInstruction !== 'function') {
    throw invalid('pending sanitizeInstruction must be a function')
  }

  const ttlMs = boundedInteger(source.ttlMs, PENDING_TTL_MS, 'ttlMs', 1, PENDING_TTL_MS)
  const completedRetentionMs = boundedInteger(
    source.completedRetentionMs,
    DEFAULT_COMPLETED_RETENTION_MS,
    'completedRetentionMs',
    0,
  )
  const maxPending = boundedInteger(source.maxPending, DEFAULT_MAX_PENDING, 'maxPending', 0)
  const maxCompleted = boundedInteger(source.maxCompleted, DEFAULT_MAX_COMPLETED, 'maxCompleted', 1)

  /** @type {Map<string, object>} */
  const byId = new Map()
  /** Manager-wide requestId index, canonical lowercase UUID. */
  const byRequestId = new Map()
  let completionSeq = 0
  let disposed = false
  let disposePromise

  function log(message) {
    try {
      logger?.debug?.(message)
    } catch {
      // A logger must never break lifecycle state.
    }
  }

  function clock() {
    return requireTimestamp(nowOption())
  }

  function countPending() {
    let pending = 0
    for (const record of byId.values()) {
      if (!isTerminal(record)) pending += 1
    }
    return pending
  }

  function sameAdmission(record, action, provider, accountId, subject) {
    return (
      record.action === action &&
      record.provider === provider &&
      record.requestAccountId === accountId &&
      record.subject === subject
    )
  }

  function newOperationId() {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const id = idFactory()
      if (typeof id !== 'string' || !SAFE_OPERATION_ID.test(id)) {
        throw invalid('idFactory must return an opaque operation id')
      }
      if (!byId.has(id)) return id
    }
    throw new AccountError(ERROR_CODES.CONFLICT, 'pending id generator produced a duplicate operation id')
  }

  function retryAfterMs(at) {
    let soonest = Number.POSITIVE_INFINITY
    for (const record of byId.values()) {
      if (isTerminal(record)) continue
      soonest = Math.min(soonest, record.expiresAt - at)
    }
    if (!Number.isFinite(soonest)) return maxPending === 0 ? ttlMs : 0
    return Math.max(0, Math.ceil(soonest))
  }

  function purgeRecord(record) {
    clearDeadline(record)
    clearRetention(record)
    if (byId.get(record.id) === record) byId.delete(record.id)
    if (byRequestId.get(record.requestId) === record) byRequestId.delete(record.requestId)
  }

  function purgeExpiredRetention(at) {
    for (const record of [...byId.values()]) {
      if (!isTerminal(record)) continue
      if (at - record.completedAt >= completedRetentionMs) purgeRecord(record)
    }
  }

  function evictCompleted() {
    const completed = []
    for (const record of byId.values()) {
      if (isTerminal(record)) completed.push(record)
    }
    if (completed.length <= maxCompleted) return
    completed.sort((left, right) => left.completedSeq - right.completedSeq)
    const excess = completed.length - maxCompleted
    for (let index = 0; index < excess; index += 1) purgeRecord(completed[index])
  }

  /** Expire due operations and purge terminal records past retention. */
  function expireDue(at) {
    purgeExpiredRetention(at)
    let expired = 0
    for (const record of [...byId.values()]) {
      if (isTerminal(record)) continue
      if (at >= record.expiresAt) {
        settle(record, 'expired', { at })
        expired += 1
      }
    }
    return expired
  }

  function sanitizeResult(value, { state, code, accountId, warnings, error, provider, operationId }) {
    const sourceResult = isPlainObject(value) ? value : {}
    const status =
      sourceResult.status === 'ok' || sourceResult.status === 'partial' || sourceResult.status === 'error'
        ? sourceResult.status
        : state === 'succeeded'
          ? 'ok'
          : 'error'
    const result = {
      status,
      code: safeResultCode(code) ?? safeResultCode(sourceResult.code) ?? resultCodeForState(state),
    }
    const finalAccountId =
      publicAccountId(accountId, provider) ?? publicAccountId(sourceResult.accountId, provider)
    if (finalAccountId !== undefined) result.accountId = finalAccountId
    // An adapter may echo the operation id, but it must be this manager's own
    // id; anything else could smuggle secret-shaped text into the result.
    const echoedOperationId = safeOpaque(sourceResult.operationId)
    if (echoedOperationId !== undefined && echoedOperationId === operationId) {
      result.operationId = echoedOperationId
    }

    const warningSource = Array.isArray(warnings)
      ? warnings
      : Array.isArray(sourceResult.warnings)
        ? sourceResult.warnings
        : []
    result.warnings = []
    for (const warning of warningSource) {
      if (result.warnings.length >= MAX_WARNINGS) break
      const safe = projectError(warning, 'WARNING')
      if (safe !== undefined) result.warnings.push(safe)
    }

    const safeError = projectError(error ?? sourceResult.error, 'ERROR')
    if (safeError !== undefined) result.error = safeError
    return result
  }

  function settle(record, state, settleOptions = {}) {
    if (isTerminal(record)) return project(record)
    const at = settleOptions.at ?? clock()
    const optionsState = settleOptions.state ?? state
    record.state = optionsState
    record.completedAt = at
    record.completedSeq = ++completionSeq
    clearDeadline(record)
    record.instruction = undefined

    const resultInput = settleOptions.result
    const shouldStoreResult =
      resultInput !== undefined || optionsState === 'succeeded' || optionsState === 'failed'
    if (shouldStoreResult) {
      record.result = sanitizeResult(resultInput, {
        state: optionsState,
        code: settleOptions.code,
        accountId: settleOptions.accountId,
        warnings: settleOptions.warnings,
        error: settleOptions.error,
        provider: record.provider,
        operationId: record.id,
      })
    } else {
      record.result = undefined
    }

    const discoveredAccountId =
      publicAccountId(settleOptions.accountId, record.provider) ??
      (isPlainObject(resultInput) ? publicAccountId(resultInput.accountId, record.provider) : undefined) ??
      record.result?.accountId
    if (discoveredAccountId !== undefined) record.accountId = discoveredAccountId

    const errorSource =
      settleOptions.error ?? (isPlainObject(resultInput) ? resultInput.error : undefined)
    const safeError =
      record.result?.error ??
      projectError(errorSource, optionsState === 'expired' ? ERROR_CODES.TIMEOUT : 'ERROR')
    if (safeError !== undefined) {
      record.error = { ...safeError }
    } else if (optionsState === 'expired') {
      record.error = { code: ERROR_CODES.TIMEOUT, message: 'operation deadline expired' }
    } else {
      record.error = undefined
    }

    if (!disposed) armRetention(record)
    evictCompleted()
    log(`accounts: pending operation ${optionsState}`)
    return project(record)
  }

  /** Detached public projection. projectPublicOperation is the final allowlist. */
  function project(record) {
    const operation = projectPublicOperation({
      id: record.id,
      provider: record.provider,
      accountId: record.accountId,
      action: record.action,
      state: record.state,
      expiresAt: record.expiresAt,
      instruction: record.instruction,
      error: record.error,
    })
    if (operation !== undefined) return operation
    // Defensive only: an internally valid record must always project.
    return {
      id: record.id,
      provider: record.provider,
      action: record.action,
      state: record.state,
      expiresAt: record.expiresAt,
    }
  }

  function clearDeadline(record) {
    if (record.timer !== undefined) {
      clearTimeout(record.timer)
      record.timer = undefined
    }
  }

  function clearRetention(record) {
    if (record.retentionTimer !== undefined) {
      clearTimeout(record.retentionTimer)
      record.retentionTimer = undefined
    }
  }

  function armDeadline(record) {
    clearDeadline(record)
    if (disposed || isTerminal(record)) return
    const at = clock()
    const delay = record.expiresAt - at
    if (delay <= 0) {
      settle(record, 'expired', { at })
      return
    }
    const timer = setTimeout(() => {
      record.timer = undefined
      if (disposed || isTerminal(record)) return
      let current
      try {
        current = clock()
      } catch {
        return
      }
      if (current < record.expiresAt) {
        // The injected clock and the real timer disagree; re-arm without
        // treating an early callback as expiry.
        armDeadline(record)
        return
      }
      settle(record, 'expired', { at: current })
    }, Math.min(delay, MAX_TIMER_MS))
    timer.unref?.()
    record.timer = timer
  }

  function armRetention(record) {
    clearRetention(record)
    if (disposed || completedRetentionMs <= 0 || !isTerminal(record)) return
    const at = clock()
    const delay = record.completedAt + completedRetentionMs - at
    if (delay <= 0) return
    const timer = setTimeout(() => {
      record.retentionTimer = undefined
      if (disposed) return
      let current
      try {
        current = clock()
      } catch {
        return
      }
      if (!isTerminal(record) || current < record.completedAt + completedRetentionMs) return
      purgeRecord(record)
    }, Math.min(delay, MAX_TIMER_MS))
    timer.unref?.()
    record.retentionTimer = timer
  }

  function find(operationId) {
    if (typeof operationId !== 'string') return undefined
    return byId.get(operationId)
  }

  /**
   * Synchronous admission. See the module-level invariants.
   *
   * @param {{requestId: string, action: string, provider: string, accountId?: string|null, subject: string}} input
   */
  function reserve(input = {}) {
    if (disposed) throw cancelled('pending manager is disposed')
    const { requestId, action, provider, accountId, subject } = input ?? {}
    const key = requireUuid(requestId)
    const admittedAction = requireAction(action)
    const admittedProvider = requireProvider(provider)
    const rawAccountId = canonicalAccountId(accountId)
    const admittedAccountId =
      rawAccountId === undefined ? undefined : publicAccountId(rawAccountId, admittedProvider)
    if (rawAccountId !== undefined && admittedAccountId === undefined) {
      throw invalid('accountId must be a provider-scoped public account id')
    }
    const admittedSubject = requireSubject(subject)
    const at = clock()
    expireDue(at)

    const existing = byRequestId.get(key)
    if (existing !== undefined) {
      if (sameAdmission(existing, admittedAction, admittedProvider, admittedAccountId, admittedSubject)) {
        const replay = { status: 'replay', operation: project(existing) }
        if (existing.result !== undefined) replay.result = cloneResult(existing.result)
        return replay
      }
      return {
        status: 'conflict',
        code: ERROR_CODES.CONFLICT,
        message: 'request id was reused for a different operation',
      }
    }

    if (countPending() >= maxPending) {
      return {
        status: 'rate_limited',
        code: 'RATE_LIMITED',
        retryAfterMs: retryAfterMs(at),
      }
    }

    const id = newOperationId()
    const record = {
      id,
      requestId: key,
      subject: admittedSubject,
      action: admittedAction,
      provider: admittedProvider,
      accountId: admittedAccountId,
      // Replay identity stays fixed even if completion discovers an account id.
      requestAccountId: admittedAccountId,
      startedAt: at,
      expiresAt: at + ttlMs,
      state: 'starting',
      instruction: undefined,
      result: undefined,
      error: undefined,
      completedAt: undefined,
      completedSeq: 0,
      timer: undefined,
      retentionTimer: undefined,
    }
    byId.set(id, record)
    byRequestId.set(key, record)
    armDeadline(record)
    log('accounts: pending operation admitted')
    return { status: 'started', operation: project(record) }
  }

  /** Detached inspection of one retained operation. */
  function get(operationId) {
    expireDue(clock())
    const record = find(operationId)
    return record === undefined ? undefined : project(record)
  }

  /** Detached list with the frozen provider/account/state filters. */
  function list(filter = {}) {
    const { provider, accountId, state } = filter ?? {}
    if (provider !== undefined) requireProvider(provider)
    if (state !== undefined && !OPERATION_STATES.includes(state)) {
      throw invalid('state must be a known operation state')
    }
    let accountFilter
    if (accountId !== undefined) {
      if (accountId === null || accountId === '') accountFilter = null
      else if (
        typeof accountId === 'string' &&
        accountId.length <= MAX_ACCOUNT_ID_LENGTH &&
        !CONTROL_CHARS.test(accountId)
      ) {
        accountFilter = accountId
      } else {
        throw invalid('accountId filter must be a bounded string without control characters')
      }
    }

    expireDue(clock())
    const operations = []
    for (const record of byId.values()) {
      if (provider !== undefined && record.provider !== provider) continue
      if (state !== undefined && record.state !== state) continue
      if (accountFilter !== undefined) {
        if (accountFilter === null) {
          if (record.accountId !== undefined) continue
        } else if (record.accountId !== accountFilter) continue
      }
      operations.push(project(record))
    }
    return operations
  }

  /** Replace or clear the transient instruction on a non-terminal operation. */
  function setInstruction(operationId, instruction) {
    expireDue(clock())
    const record = find(operationId)
    if (record === undefined) return undefined
    if (isTerminal(record) || !INSTRUCTION_STATES.has(record.state)) return project(record)

    let sanitized
    try {
      sanitized = sanitizeInstruction(instruction)
    } catch {
      sanitized = undefined
    }
    record.instruction = copyInstruction(sanitized)
    return project(record)
  }

  /** Clear a transient instruction without changing the state. */
  function clearInstruction(operationId) {
    expireDue(clock())
    const record = find(operationId)
    if (record === undefined) return undefined
    if (!isTerminal(record) && INSTRUCTION_STATES.has(record.state)) {
      record.instruction = undefined
    }
    return project(record)
  }

  /** Forward-only non-terminal transition. */
  function transition(operationId, target) {
    if (target !== 'pending' && target !== 'verifying') {
      throw invalid('transition target must be pending or verifying')
    }
    expireDue(clock())
    const record = find(operationId)
    if (record === undefined) return undefined
    if (isTerminal(record)) return project(record)
    if (STATE_RANK[target] > STATE_RANK[record.state]) {
      record.state = target
      // Verifying means the human code has been submitted, so the code/URL is
      // no longer displayable.
      if (target === 'verifying') record.instruction = undefined
    }
    return project(record)
  }

  /**
   * Settle an operation once. A second terminal completion is ignored and the
   * first truthful state/result wins.
   */
  function complete(operationId, completeOptions = {}) {
    const state = completeOptions?.state
    if (!TERMINAL_STATES.has(state)) {
      throw invalid('complete state must be a terminal state')
    }
    expireDue(clock())
    const record = find(operationId)
    // The frozen signature returns a PublicOperation (not `undefined`). An
    // authorized-unknown id is a caller error; the HTTP layer should `get`
    // first when it needs a typed NOT_FOUND response.
    if (record === undefined) throw invalid('pending operation was not found')
    if (isTerminal(record)) return project(record)
    return settle(record, state, completeOptions)
  }

  /** Cancel pending work. Already-terminal operations are returned unchanged. */
  function cancel(operationId) {
    expireDue(clock())
    const record = find(operationId)
    if (record === undefined) return undefined
    if (isTerminal(record)) return project(record)
    return settle(record, 'cancelled', { at: clock() })
  }

  /** Expire due operations and purge retention. Returns newly expired count. */
  function sweep(at) {
    const current = at === undefined ? clock() : requireTimestamp(at)
    return expireDue(current)
  }

  /** Counts for one provider/requester without exposing operation details. */
  function counts(filter = {}) {
    const { provider, subject } = filter ?? {}
    if (provider !== undefined) requireProvider(provider)
    if (subject !== undefined) requireSubject(subject)
    expireDue(clock())
    let pending = 0
    let total = 0
    for (const record of byId.values()) {
      if (provider !== undefined && record.provider !== provider) continue
      if (subject !== undefined && record.subject !== subject) continue
      total += 1
      if (!isTerminal(record)) pending += 1
    }
    return { pending, total }
  }

  /**
   * Cancel pending operations, erase instructions and clear every timer. Safe
   * to call repeatedly; no new work can start afterwards.
   */
  function dispose() {
    if (disposePromise !== undefined) return disposePromise
    disposed = true
    let at
    try {
      at = clock()
    } catch {
      at = Date.now()
    }
    for (const record of [...byId.values()]) {
      if (!isTerminal(record)) settle(record, 'cancelled', { at })
      else {
        clearDeadline(record)
        clearRetention(record)
      }
    }
    for (const record of byId.values()) {
      clearDeadline(record)
      clearRetention(record)
    }
    log('accounts: pending manager disposed')
    disposePromise = Promise.resolve()
    return disposePromise
  }

  return {
    reserve,
    get,
    list,
    setInstruction,
    clearInstruction,
    transition,
    complete,
    cancel,
    sweep,
    counts,
    dispose,
  }
}
