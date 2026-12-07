/**
 * WP20: manager-owned pending operation lifecycle.
 *
 * The pending manager is the only owner of 202-accepted operation state. This
 * suite covers the frozen `createPendingManager` contract: synchronous
 * admission with requestId replay, a deadline fixed at start, monotonic
 * terminal states, transient instruction/code erasure, bounded pending and
 * completed maps, cancellation/expiry races that settle once, disposal without
 * restart, and no secret retention in results, errors or logs.
 *
 * The clock is injected, so deadlines and retention windows are exact. Real
 * timers are only an implementation detail; every assertion advances the fake
 * clock and reads or sweeps.
 */
import { AccountError, ERROR_CODES, PENDING_TTL_MS } from '../src/accounts/types.js'
import { createPendingManager } from '../src/accounts/pending.js'
import { assert, assertEqual } from './_assert.mjs'

const BASE = 1_700_000_000_000
let clock = BASE
const now = () => clock
const advance = (ms) => {
  clock += ms
}

function sequentialIds() {
  let index = 0
  return () => `00000000-0000-4000-8000-${String(++index).padStart(12, '0')}`
}

let requestCounter = 0
function nextRequestId() {
  return `10000000-0000-4000-8000-${String(++requestCounter).padStart(12, '0')}`
}

function makeManager(options = {}) {
  return createPendingManager({
    now,
    idFactory: sequentialIds(),
    ...options,
  })
}

function request(overrides = {}) {
  return {
    requestId: nextRequestId(),
    action: 'add',
    provider: 'codex',
    subject: 'local',
    ...overrides,
  }
}

function keys(value) {
  return Object.keys(value).sort()
}

function throwsWithCode(fn, code, message) {
  try {
    fn()
  } catch (error) {
    assert(error instanceof AccountError, `${message}: expected AccountError`)
    assertEqual(error.code, code, message)
    return error
  }
  throw new Error(`assertion failed: ${message}: expected ${code}`)
}

const OPERATION_BASE_KEYS = ['action', 'expiresAt', 'id', 'provider', 'state'].sort()
const INSTRUCTION_KEYS = ['code', 'note', 'url'].sort()

function assertNoKey(value, key, message) {
  assert(!Object.hasOwn(value, key), message)
}

// ---------------------------------------------------------------------------
// Admission: 202-owned record, subject identity, immutable 600s deadline.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager()
  const input = request()
  const admitted = pending.reserve(input)

  assertEqual(admitted.status, 'started', 'a first request is admitted')
  assertEqual(admitted.operation.state, 'starting', 'admission starts in starting')
  assertEqual(admitted.operation.provider, 'codex', 'the provider is projected')
  assertEqual(admitted.operation.action, 'add', 'the action is projected')
  assertEqual(admitted.operation.expiresAt, BASE + PENDING_TTL_MS, 'the deadline is exactly ttl from start')
  assertEqual(PENDING_TTL_MS, 600_000, 'the frozen pending deadline is 600s')
  assertEqual(keys(admitted.operation), OPERATION_BASE_KEYS, 'a starting operation has only frozen public keys')
  assertNoKey(admitted.operation, 'accountId', 'absent accountId stays absent')
  assertNoKey(admitted.operation, 'instruction', 'no instruction is invented')
  assertNoKey(admitted.operation, 'error', 'a starting operation has no error')
  assertNoKey(admitted.operation, 'subject', 'the requester subject is private')
  assertNoKey(admitted.operation, 'requestId', 'the idempotency key is private')

  assertEqual(pending.counts({}), { pending: 1, total: 1 }, 'one pending operation is counted')
  assertEqual(pending.counts({ provider: 'codex' }), { pending: 1, total: 1 }, 'provider counts include it')
  assertEqual(pending.counts({ provider: 'grok' }), { pending: 0, total: 0 }, 'unrelated providers are empty')
  assertEqual(pending.counts({ subject: 'local' }), { pending: 1, total: 1 }, 'the subject filter matches')
  assertEqual(pending.counts({ subject: 'owner:other' }), { pending: 0, total: 0 }, 'another subject sees nothing')
}

// ---------------------------------------------------------------------------
// requestId replay: manager-wide idempotency with canonical account absence.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager()
  const input = request()
  const first = pending.reserve(input)
  assertEqual(first.status, 'started', 'the first request starts')

  advance(5_000)
  const replay = pending.reserve({ ...input, apiKey: 'sk-live-SECRET', token: 'bearer SECRET' })
  assertEqual(replay.status, 'replay', 'the same request id replays')
  assertEqual(replay.operation.id, first.operation.id, 'replay returns the original operation id')
  assertEqual(replay.operation.state, 'starting', 'replay returns the current state')
  assertEqual(replay.operation.expiresAt, first.operation.expiresAt, 'replay cannot extend the deadline')
  assertNoKey(replay, 'result', 'an unfinished operation has no terminal result')
  assert(!JSON.stringify(replay).includes('SECRET'), 'extra secret fields never enter a replay')

  const conflicts = [
    [{ action: 'use' }, 'a different action conflicts'],
    [{ provider: 'grok' }, 'a different provider conflicts'],
    [{ accountId: 'codex:one' }, 'an absent vs present account conflicts'],
    [{ subject: 'owner:another' }, 'a different subject conflicts'],
  ]
  for (const [patch, message] of conflicts) {
    const conflict = pending.reserve({ ...input, ...patch })
    assertEqual(conflict.status, 'conflict', message)
    assertEqual(conflict.code, ERROR_CODES.CONFLICT, `${message}: typed conflict`)
    assertEqual(typeof conflict.message, 'string', `${message}: message is present`)
  }
  assertEqual(pending.counts({}), { pending: 1, total: 1 }, 'conflicting reuse never creates a second operation')

  // Absent accountId is canonical: undefined, null and empty all mean absence.
  const absent = pending.reserve({ ...input, accountId: '' })
  assertEqual(absent.status, 'replay', 'an empty accountId is canonical absence')
  const absentNull = pending.reserve({ ...input, accountId: null })
  assertEqual(absentNull.status, 'replay', 'a null accountId is canonical absence')

  const withAccount = request({ accountId: 'codex:one' })
  const accountStarted = pending.reserve(withAccount)
  assertEqual(accountStarted.status, 'started', 'a present account id is a distinct operation')
  const accountReplay = pending.reserve({ ...withAccount })
  assertEqual(accountReplay.status, 'replay', 'the same present account id replays')
  const accountConflict = pending.reserve({ ...withAccount, accountId: 'codex:two' })
  assertEqual(accountConflict.status, 'conflict', 'a different account id conflicts')
}

// ---------------------------------------------------------------------------
// Instructions: safe replacement, deadline immutability, terminal erasure.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager()
  const input = request()
  const started = pending.reserve(input)
  const operationId = started.operation.id

  const withInstruction = pending.setInstruction(operationId, {
    url: 'https://github.com/login/device',
    code: 'ABCD-EFGH',
    note: 'enter the code',
    apiKey: 'sk-live-SECRET',
    nested: { token: 'SECRET' },
  })
  assertEqual(withInstruction.instruction, {
    url: 'https://github.com/login/device',
    code: 'ABCD-EFGH',
    note: 'enter the code',
  }, 'only safe instruction fields are retained')
  assertEqual(keys(withInstruction.instruction), INSTRUCTION_KEYS, 'instruction has exactly frozen keys')
  assert(!JSON.stringify(withInstruction).includes('SECRET'), 'instruction extras never enter the projection')

  const replaced = pending.setInstruction(operationId, {
    url: 'https://example.com/device',
    code: 'WXYZ-1234',
  })
  assertEqual(replaced.instruction.url, 'https://example.com/device', 'setInstruction replaces the URL')
  assertEqual(replaced.instruction.code, 'WXYZ-1234', 'setInstruction replaces the code')
  assertNoKey(replaced.instruction, 'note', 'the replaced note is not merged')

  advance(10_000)
  const replay = pending.reserve(input)
  assertEqual(replay.status, 'replay', 'instruction changes do not affect idempotency')
  assertEqual(replay.operation.expiresAt, BASE + PENDING_TTL_MS, 'polling/replay/instructions never extend the deadline')
  assertEqual(pending.get(operationId).expiresAt, BASE + PENDING_TTL_MS, 'inspection shows the immutable deadline')

  const done = pending.complete(operationId, {
    state: 'succeeded',
    code: 'OK',
    accountId: 'codex:one',
    warnings: [{ code: 'WARN', message: 'safe warning', token: 'SECRET' }],
    result: {
      status: 'ok',
      code: 'OK',
      accountId: 'codex:one',
      warnings: [],
      apiKey: 'sk-live-SECRET',
      nested: { token: 'SECRET' },
      instruction: { code: 'SHOULD-NOT-SURVIVE' },
    },
  })
  assertEqual(done.state, 'succeeded', 'completion is terminal')
  assertEqual(done.accountId, 'codex:one', 'a completed operation may expose its account id')
  assertNoKey(done, 'instruction', 'terminal completion erases the URL/code/note immediately')
  assertNoKey(done, 'error', 'a successful completion has no error')
  assertEqual(done.expiresAt, BASE + PENDING_TTL_MS, 'completion keeps the original deadline')
  assert(!JSON.stringify(done).includes('SHOULD-NOT-SURVIVE'), 'a terminal projection has no code')

  const terminalReplay = pending.reserve(input)
  assertEqual(terminalReplay.status, 'replay', 'a terminal operation still replays')
  assertEqual(terminalReplay.operation.id, operationId, 'replay keeps the original operation')
  assertEqual(terminalReplay.operation.state, 'succeeded', 'replay returns the terminal state')
  assertEqual(terminalReplay.result, {
    status: 'ok',
    code: 'OK',
    accountId: 'codex:one',
    warnings: [{ code: 'WARN', message: 'safe warning' }],
  }, 'replay returns only a sanitized terminal result')
  assert(!JSON.stringify(terminalReplay).includes('SECRET'), 'no secret survives in the replay result')
  assertEqual(pending.counts({}), { pending: 0, total: 1 }, 'completion leaves one retained operation')

  // Detached projections: callers cannot mutate another caller's view.
  const viewed = pending.get(operationId)
  viewed.state = 'failed'
  viewed.expiresAt = 1
  const viewedAgain = pending.get(operationId)
  assertEqual(viewedAgain.state, 'succeeded', 'get returns a detached projection')
  assertEqual(viewedAgain.expiresAt, BASE + PENDING_TTL_MS, 'a mutated projection cannot change the record')

  // A second completion is ignored; the first truthful result wins.
  const late = pending.complete(operationId, {
    state: 'failed',
    code: 'CONFLICT',
    error: { code: 'CONFLICT', message: 'too late' },
    result: { status: 'error', code: 'CONFLICT', warnings: [] },
  })
  assertEqual(late.state, 'succeeded', 'the first terminal state is immutable')
  const stillOriginal = pending.reserve(input)
  assertEqual(stillOriginal.result.code, 'OK', 'the first result is preserved')
}

// ---------------------------------------------------------------------------
// Failed terminal states retain only a sanitized error, never a code or secret.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager()
  const input = request({ action: 'remove', accountId: 'codex:one' })
  const started = pending.reserve(input)
  const operationId = started.operation.id
  pending.transition(operationId, 'pending')
  pending.setInstruction(operationId, { code: 'ABCD-EFGH' })

  const failed = pending.complete(operationId, {
    state: 'failed',
    code: 'AUTH_FAILED',
    error: {
      code: 'AUTH_FAILED',
      message: 'token sk-live-SECRET at C:\\Users\\private\\auth.json',
      token: 'SECRET',
    },
  })
  assertEqual(failed.state, 'failed', 'a failure is terminal')
  assertNoKey(failed, 'instruction', 'a failed operation retains no device code')
  assertEqual(failed.error.code, 'AUTH_FAILED', 'the safe error code survives')
  assert(!failed.error.message.includes('SECRET'), 'the safe error message redacts secrets')
  assert(!failed.error.message.includes('C:\\Users'), 'the safe error message strips private paths')
  assertNoKey(failed.error, 'token', 'extra error fields never survive')

  const replay = pending.reserve(input)
  assertEqual(replay.result.status, 'error', 'the failed result replays')
  assertEqual(replay.result.code, 'AUTH_FAILED', 'the failed result keeps its code')
  assert(!JSON.stringify(replay.result).includes('SECRET'), 'the failed result retains no secret')
}

// ---------------------------------------------------------------------------
// State machine: forward-only non-terminal transitions, instruction lifetime.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager()
  const started = pending.reserve(request())
  const operationId = started.operation.id

  const toPending = pending.transition(operationId, 'pending')
  assertEqual(toPending.state, 'pending', 'starting moves to pending')
  assertEqual(pending.setInstruction(operationId, { code: 'ABCD-EFGH' }).instruction.code, 'ABCD-EFGH',
    'pending may carry a device code')
  const cleared = pending.clearInstruction(operationId)
  assertNoKey(cleared, 'instruction', 'clearInstruction removes the transient code')
  assertEqual(cleared.state, 'pending', 'clearInstruction does not change state')
  pending.setInstruction(operationId, { code: 'ABCD-EFGH' })

  const toVerifying = pending.transition(operationId, 'verifying')
  assertEqual(toVerifying.state, 'verifying', 'pending moves to verifying')
  assertNoKey(toVerifying, 'instruction', 'verifying erases the transient instruction')
  assertEqual(pending.setInstruction(operationId, { code: 'LATE-CODE' }), toVerifying,
    'verifying rejects a late instruction and returns the unchanged operation')

  const backwards = pending.transition(operationId, 'pending')
  assertEqual(backwards.state, 'verifying', 'a backwards transition is ignored')
  const same = pending.transition(operationId, 'verifying')
  assertEqual(same.state, 'verifying', 'a same-state transition is harmless')
  throwsWithCode(() => pending.transition(operationId, 'succeeded'), 'INVALID_INPUT',
    'terminal states are not transition targets')
}

// ---------------------------------------------------------------------------
// Cancellation and disposal: manager-owned terminal states, no restart.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager()
  const input = request()
  const started = pending.reserve(input)
  const operationId = started.operation.id
  pending.setInstruction(operationId, { code: 'ABCD-EFGH' })

  const cancelled = pending.cancel(operationId, { reason: 'operator cancelled' })
  assertEqual(cancelled.state, 'cancelled', 'cancel settles the operation as cancelled')
  assertNoKey(cancelled, 'instruction', 'cancel erases the transient code')
  assertNoKey(cancelled, 'error', 'cancellation is not a failure')
  assertEqual(pending.cancel(operationId).state, 'cancelled', 'cancel is idempotent')
  assertEqual(pending.complete(operationId, { state: 'succeeded', code: 'OK' }).state, 'cancelled',
    'completion after cancel is ignored')
  assertEqual(pending.counts({}), { pending: 0, total: 1 }, 'a cancelled operation is terminal, not pending')

  const replay = pending.reserve(input)
  assertEqual(replay.status, 'replay', 'a cancelled request id replays instead of restarting')
  assertEqual(replay.operation.state, 'cancelled', 'replay reports the cancellation')
  assertNoKey(replay, 'result', 'cancel does not fabricate a terminal result')
}

{
  clock = BASE
  const pending = makeManager()
  const a = pending.reserve(request())
  const b = pending.reserve(request({ provider: 'grok' }))
  pending.setInstruction(a.operation.id, { code: 'ABCD-EFGH' })
  pending.setInstruction(b.operation.id, { code: 'IJKL-MNOP' })

  const firstDispose = pending.dispose()
  const secondDispose = pending.dispose()
  assertEqual(firstDispose, secondDispose, 'dispose is idempotent')
  await firstDispose

  assertEqual(pending.get(a.operation.id).state, 'cancelled', 'dispose cancels pending work instead of failing it')
  assertNoKey(pending.get(a.operation.id), 'instruction', 'dispose erases pending instructions')
  assertNoKey(pending.get(b.operation.id), 'error', 'disposed cancellation keeps no error')
  assertEqual(pending.counts({}), { pending: 0, total: 2 }, 'dispose leaves safe terminal metadata')

  throwsWithCode(() => pending.reserve(request()), ERROR_CODES.CANCELLED, 'no operation starts after dispose')
  assertEqual(pending.sweep(BASE + PENDING_TTL_MS * 10), 0, 'dispose leaves no pending operation to sweep')
}

// ---------------------------------------------------------------------------
// Deadline and expiry: exact from start, unaffected by activity, settle once.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager()
  const input = request()
  const started = pending.reserve(input)
  const operationId = started.operation.id
  pending.transition(operationId, 'pending')
  pending.setInstruction(operationId, { code: 'ABCD-EFGH' })

  advance(PENDING_TTL_MS - 1)
  assertEqual(pending.sweep(), 0, 'the operation is not expired before its deadline')
  assertEqual(pending.get(operationId).state, 'pending', 'one millisecond before the deadline is still pending')
  assertEqual(pending.sweep(), 0, 'repeated sweeps do not extend the deadline')

  advance(1)
  assertEqual(pending.sweep(), 1, 'the operation expires exactly at the deadline')
  const expired = pending.get(operationId)
  assertEqual(expired.state, 'expired', 'deadline expiry is terminal')
  assertNoKey(expired, 'instruction', 'expiry erases the transient code')
  assertEqual(expired.error.code, 'TIMEOUT', 'expiry carries a safe timeout code')
  assertEqual(pending.counts({}), { pending: 0, total: 1 }, 'an expired operation is no longer pending')

  assertEqual(pending.complete(operationId, { state: 'succeeded', code: 'OK' }).state, 'expired',
    'a completion arriving at/after the deadline loses to expiry')
  assertEqual(pending.cancel(operationId).state, 'expired', 'a cancel arriving after expiry does not rewrite history')
  assertEqual(pending.reserve(input).operation.state, 'expired', 'the expired request id replays, never restarts')
}

{
  clock = BASE
  const pending = makeManager()

  const early = pending.reserve(request())
  advance(PENDING_TTL_MS - 1)
  assertEqual(pending.complete(early.operation.id, { state: 'succeeded', code: 'OK' }).state, 'succeeded',
    'a completion before the deadline wins')
  advance(1)
  assertEqual(pending.sweep(), 0, 'a completed operation never expires later')

  const atDeadline = pending.reserve(request())
  advance(PENDING_TTL_MS)
  assertEqual(pending.complete(atDeadline.operation.id, { state: 'succeeded', code: 'OK' }).state, 'expired',
    'a completion exactly at the deadline loses to expiry')
}

// ---------------------------------------------------------------------------
// Bounded pending admission and retry hint.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager({ maxPending: 2 })
  const firstInput = request()
  const secondInput = request({ provider: 'grok' })
  const thirdInput = request({ action: 'use', accountId: 'codex:one' })

  const first = pending.reserve(firstInput)
  const second = pending.reserve(secondInput)
  assertEqual(first.status, 'started', 'the first operation fits the pending budget')
  assertEqual(second.status, 'started', 'the second operation fills the pending budget')

  advance(1_000)
  const limited = pending.reserve(thirdInput)
  assertEqual(limited.status, 'rate_limited', 'a sixth pending operation is refused by the start budget')
  assertEqual(limited.code, 'RATE_LIMITED', 'the refusal is typed rate-limited')
  assertEqual(limited.retryAfterMs, PENDING_TTL_MS - 1_000, 'the retry hint is the nearest deadline')
  assertEqual(pending.reserve(firstInput).status, 'replay', 'an idempotent replay is not rate-limited')
  assertEqual(pending.counts({}).pending, 2, 'a refused start creates no record')

  pending.complete(first.operation.id, { state: 'succeeded', code: 'OK' })
  assertEqual(pending.reserve(thirdInput).status, 'started', 'a terminal operation frees pending capacity')

  advance(PENDING_TTL_MS - 1_000)
  assertEqual(pending.sweep(), 1, 'the second pending operation expires at its own deadline')
  assertEqual(pending.reserve(request()).status, 'started', 'expiry also frees pending capacity')
}

// ---------------------------------------------------------------------------
// Bounded completed retention and idempotency window.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager({ maxCompleted: 2 })
  const inputs = [request(), request({ provider: 'grok' }), request({ provider: 'omp' })]
  const operations = inputs.map((input) => pending.reserve(input).operation)
  for (const operation of operations) {
    pending.complete(operation.id, { state: 'succeeded', code: 'OK' })
  }
  assertEqual(pending.get(operations[0].id), undefined, 'the oldest completed operation is evicted')
  assertEqual(pending.get(operations[1].id).state, 'succeeded', 'the newest completed operations remain')
  assertEqual(pending.get(operations[2].id).state, 'succeeded', 'the newest completed operations remain')
  assertEqual(pending.counts({}).total, 2, 'the completed map never exceeds its bound')
  assertEqual(pending.list({}).length, 2, 'list is bounded with the completed map')
}

{
  clock = BASE
  const pending = makeManager({ completedRetentionMs: 1_000 })
  const input = request()
  const started = pending.reserve(input)
  pending.complete(started.operation.id, { state: 'succeeded', code: 'OK' })

  advance(999)
  assertEqual(pending.get(started.operation.id).state, 'succeeded', 'a terminal result survives the retention window')
  assertEqual(pending.reserve(input).status, 'replay', 'the idempotency key replays inside retention')

  advance(1)
  assertEqual(pending.get(started.operation.id), undefined, 'the terminal result is purged at the retention boundary')
  assertEqual(pending.counts({}).total, 0, 'purged operations leave the completed map')
  const restarted = pending.reserve(input)
  assertEqual(restarted.status, 'started', 'the same request id may start fresh after retention ends')
  assert(restarted.operation.id !== started.operation.id, 'the post-retention operation is genuinely new')
}

// ---------------------------------------------------------------------------
// list/inspect filters, detached projections and unknown ids.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager()
  const codexInput = request({ accountId: 'codex:one' })
  const grokInput = request({ provider: 'grok', accountId: 'grok:two', action: 'use' })
  const codex = pending.reserve(codexInput).operation
  const grok = pending.reserve(grokInput).operation
  pending.transition(codex.id, 'pending')
  pending.complete(grok.id, { state: 'succeeded', code: 'OK' })

  assertEqual(pending.list({ provider: 'codex' }).map((entry) => entry.id), [codex.id],
    'list filters by provider')
  assertEqual(pending.list({ accountId: 'grok:two' }).map((entry) => entry.id), [grok.id],
    'list filters by account id')
  assertEqual(pending.list({ state: 'pending' }).map((entry) => entry.id), [codex.id],
    'list filters by state')
  assertEqual(pending.list({}).length, 2, 'unfiltered list returns retained operations')

  const listed = pending.list({})
  listed[0].state = 'failed'
  assertEqual(pending.list({})[0].state, 'pending', 'list returns detached projections')

  assertEqual(pending.get('ffffffff-ffff-4fff-8fff-ffffffffffff'), undefined, 'an unknown operation is absent')
  assertEqual(pending.get(undefined), undefined, 'a non-string operation id is absent')
  assertEqual(pending.cancel('ffffffff-ffff-4fff-8fff-ffffffffffff'), undefined, 'cancel of an unknown operation is absent')
  assertEqual(pending.setInstruction('ffffffff-ffff-4fff-8fff-ffffffffffff', { code: 'ABCD' }), undefined,
    'instruction on an unknown operation is absent')

  throwsWithCode(() => pending.list({ provider: 'bogus' }), 'INVALID_INPUT', 'list rejects an unknown provider')
  throwsWithCode(() => pending.list({ state: 'evil' }), 'INVALID_INPUT', 'list rejects an unknown state')
  throwsWithCode(() => pending.counts({ provider: 'bogus' }), 'INVALID_INPUT', 'counts rejects an unknown provider')
  throwsWithCode(() => pending.counts({ subject: 7 }), 'INVALID_INPUT', 'counts rejects a non-string subject')
}

// ---------------------------------------------------------------------------
// Input validation and constructor bounds.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const pending = makeManager()
  throwsWithCode(() => pending.reserve({}), 'INVALID_INPUT', 'requestId is required')
  throwsWithCode(() => pending.reserve(request({ requestId: 'not-a-uuid' })), 'INVALID_INPUT',
    'requestId must be a UUID')
  throwsWithCode(() => pending.reserve(request({ provider: 'bogus' })), 'INVALID_INPUT',
    'provider must be enabled')
  throwsWithCode(() => pending.reserve(request({ action: 'evil' })), 'INVALID_INPUT',
    'action must be part of the frozen union')
  throwsWithCode(() => pending.reserve(request({ subject: '' })), 'INVALID_INPUT',
    'subject is required')
  throwsWithCode(() => pending.reserve(request({ subject: 'local\nsecret' })), 'INVALID_INPUT',
    'subject rejects control characters')
  throwsWithCode(() => pending.reserve(request({ accountId: 7 })), 'INVALID_INPUT',
    'accountId must be a string when present')
  throwsWithCode(() => pending.reserve(request({ accountId: 'codex:sk-live-SECRET' })), 'INVALID_INPUT',
    'a secret-shaped accountId is rejected before it can be retained')
  throwsWithCode(() => pending.reserve(request({ accountId: 'grok:other' })), 'INVALID_INPUT',
    'an accountId belongs to its provider')
  throwsWithCode(() => pending.complete('ffffffff-ffff-4fff-8fff-ffffffffffff', { state: 'evil' }), 'INVALID_INPUT',
    'complete rejects an unknown terminal state')
  throwsWithCode(() => pending.complete('ffffffff-ffff-4fff-8fff-ffffffffffff', { state: 'succeeded' }), 'INVALID_INPUT',
    'complete of an authorized-unknown operation is a typed caller error')
  throwsWithCode(() => createPendingManager({ ttlMs: 0 }), 'INVALID_INPUT', 'ttl must be positive')
  throwsWithCode(() => createPendingManager({ ttlMs: -1 }), 'INVALID_INPUT', 'ttl must be positive')
  throwsWithCode(() => createPendingManager({ maxPending: -1 }), 'INVALID_INPUT', 'maxPending must be non-negative')
  throwsWithCode(() => createPendingManager({ maxCompleted: 0 }), 'INVALID_INPUT', 'maxCompleted must be positive')

  const capped = makeManager({ ttlMs: PENDING_TTL_MS * 10 })
  const cappedStart = capped.reserve(request()).operation
  assertEqual(cappedStart.expiresAt, BASE + PENDING_TTL_MS, 'ttl may be lowered but never raised above 600s')

  const lowered = makeManager({ ttlMs: 1_000 })
  const loweredStart = lowered.reserve(request()).operation
  assertEqual(loweredStart.expiresAt, BASE + 1_000, 'a lower ttl is honored')
}

// ---------------------------------------------------------------------------
// No secret material in logs or retained results.
// ---------------------------------------------------------------------------
{
  clock = BASE
  const logs = []
  const logger = {
    debug: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
    error: (...args) => logs.push(args.join(' ')),
  }
  const pending = makeManager({ logger })
  const input = request()
  const started = pending.reserve({ ...input, apiKey: 'sk-live-RESERVE-SECRET', token: 'bearer SECRET' })
  pending.setInstruction(started.operation.id, { code: 'ABCD-EFGH', note: 'safe note' })
  pending.complete(started.operation.id, {
    state: 'succeeded',
    code: 'OK',
    result: {
      status: 'ok',
      code: 'OK',
      warnings: [],
      apiKey: 'sk-live-RESULT-SECRET',
      accountId: 'codex:sk-live-ACCOUNT-SECRET',
      operationId: 'sk-live-OPERATION-SECRET',
    },
  })
  const replay = pending.reserve(input)
  assertEqual(replay.status, 'replay', 'the completed secret result replays')
  assert(!Object.hasOwn(replay.result, 'accountId'), 'a secret-shaped result account id is dropped')
  assert(!Object.hasOwn(replay.result, 'operationId'), 'an echoed foreign operation id is dropped')
  assert(!JSON.stringify(replay.result).includes('SECRET'), 'no secret-shaped result field survives')
  pending.dispose()

  const text = logs.join('\n')
  for (const secret of ['sk-live-RESERVE-SECRET', 'sk-live-RESULT-SECRET', 'bearer SECRET', 'ABCD-EFGH']) {
    assert(!text.includes(secret), `logs never contain ${secret.includes('ABCD') ? 'a device code' : 'secret material'}`)
  }
}

process.stdout.write('ok  accounts-pending.test\n')
