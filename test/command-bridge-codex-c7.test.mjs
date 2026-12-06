/**
 * Codex C7 integration (X3 fix).
 *
 * C7 calls `ensureSession` before `runCommand`, and it holds the shared
 * `withSessionLock` around both. These tests use the C7 handler/session-lock
 * snapshot (byte-identical to command-bridge-core `e5ec307`) to prove:
 *
 * - the lazy `ensureSession` does not create or persist a thread by itself;
 * - unknown, interactive and generic-one-send commands never reach thread
 *   creation through the handler;
 * - a real PTY command completes under `withSessionLock` without deadlocking
 *   the bridge's own serialization.
 */
import { assertEqual, assertMatch } from './_assert.mjs'
import { createCommandHandler } from './support/c7/handler.js'
import { withSessionLock } from './support/c7/session-lock.js'
import {
  CODEX_PROVIDER,
  DEFAULT_FIXTURE_PATH,
  createCodexBridge,
  createCodexCatalogState,
} from '../src/command-bridge/providers/codex.js'
import { readFileSync } from 'node:fs'

function catalogState() {
  return createCodexCatalogState(JSON.parse(readFileSync(DEFAULT_FIXTURE_PATH, 'utf8')))
}

function keyOf(dshSessionId, provider) {
  return JSON.stringify([dshSessionId, provider])
}

function memorySessions(seed = []) {
  const entries = new Map()
  const writes = []
  for (const ref of seed) entries.set(keyOf(ref.dshSessionId, ref.provider), { ...ref })
  return {
    writes,
    get(dshSessionId, provider) {
      const ref = entries.get(keyOf(dshSessionId, provider))
      return ref ? { ...ref } : undefined
    },
    set(ref) {
      const stored = { ...ref, updatedAt: ref.updatedAt ?? 1 }
      entries.set(keyOf(ref.dshSessionId, ref.provider), stored)
      writes.push({ ...stored })
    },
  }
}

function fakePty({ tui = true, result, handler, calls = [] } = {}) {
  const pty = {
    calls,
    async run(agent, spec) {
      calls.push({ agent, spec })
      if (typeof handler === 'function') return handler({ agent, spec, calls })
      return result
    },
  }
  if (tui) pty.tui = true
  return pty
}

function fakeEnsureThread(value) {
  const calls = []
  const ensureThread = async (input) => {
    calls.push(input)
    return typeof value === 'function' ? value(input, calls) : value
  }
  ensureThread.calls = calls
  return ensureThread
}

function agentFor(id) {
  return { session: { id, header: { cwd: 'C:\\work\\codex' } } }
}

function withDeadline(promise, ms, label) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} deadlocked after ${ms}ms`)), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

async function testHandlerUnknownCreatesNoThread() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'must-not-exist' })
  const pty = fakePty({ result: { text: 'must not run' } })
  const bridge = createCodexBridge({
    catalog: catalogState(),
    sessions,
    pty,
    ensureThread,
    terminalType: 'xterm-256color',
    bin: 'codex',
  })
  const handler = createCommandHandler({ providers: { codex: bridge }, confirm: async () => true })

  const result = await handler.run({
    provider: CODEX_PROVIDER,
    command: { name: 'definitely-not-a-codex-command' },
    rawInput: '',
    agent: agentFor('dsh-c7-unknown'),
  })

  assertEqual(result.kind, 'error', 'the handler returns an error result')
  assertMatch(result.text, /not available/i, 'the unknown name fails closed')
  assertEqual(ensureThread.calls.length, 0, 'C7 ensureSession did not create a thread')
  assertEqual(sessions.writes.length, 0, 'C7 ensureSession did not persist a mapping')
  assertEqual(pty.calls.length, 0, 'no PTY was opened')
}

async function testHandlerInteractiveCreatesNoThread() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'must-not-exist' })
  const pty = fakePty({ result: { text: 'must not run' } })
  const bridge = createCodexBridge({
    catalog: catalogState(),
    sessions,
    pty,
    ensureThread,
    terminalType: 'xterm-256color',
    bin: 'codex',
  })
  const handler = createCommandHandler({ providers: { codex: bridge }, confirm: async () => true })

  const result = await handler.run({
    provider: CODEX_PROVIDER,
    command: { name: 'model' },
    rawInput: '',
    agent: agentFor('dsh-c7-interactive'),
  })

  assertEqual(result.kind, 'success', 'the interactive command succeeds as a fallback')
  assertMatch(result.text, /Open in CLI/, 'the handler tells the user to open Codex')
  assertEqual(ensureThread.calls.length, 0, 'C7 ensureSession did not create a thread')
  assertEqual(sessions.writes.length, 0, 'C7 ensureSession did not persist a mapping')
  assertEqual(pty.calls.length, 0, 'no PTY was opened for a picker')
}

async function testHandlerRejectsGenericRunnerBeforeSession() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'must-not-exist' })
  const pty = fakePty({ tui: false, result: { text: 'must not run' } })
  const bridge = createCodexBridge({
    catalog: catalogState(),
    sessions,
    pty,
    ensureThread,
    terminalType: 'xterm-256color',
    bin: 'codex',
  })
  const handler = createCommandHandler({ providers: { codex: bridge }, confirm: async () => true })

  const result = await handler.run({
    provider: CODEX_PROVIDER,
    command: { name: 'status' },
    rawInput: '',
    agent: agentFor('dsh-c7-generic'),
  })

  assertEqual(result.kind, 'error', 'the generic runner is refused')
  assertMatch(result.text, /TUI-aware/, 'the error names the TUI-aware requirement')
  assertEqual(ensureThread.calls.length, 0, 'no thread was created')
  assertEqual(sessions.writes.length, 0, 'no mapping was persisted')
  assertEqual(pty.calls.length, 0, 'the generic runner was never called')
}

async function testHandlerUnderSessionLockCompletes() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'thread-c7', cwd: 'C:\\work\\codex' })
  const pty = fakePty({ result: { text: 'Session: thread-c7', needsInput: false, status: 'completed' } })
  const bridge = createCodexBridge({
    catalog: catalogState(),
    sessions,
    pty,
    ensureThread,
    terminalType: 'xterm-256color',
    bin: 'codex',
  })
  const handler = createCommandHandler({ providers: { codex: bridge }, confirm: async () => true })

  // C7's handler already acquires `withSessionLock` around ensureSession +
  // runCommand. Wrapping it in a second `withSessionLock` would deadlock the
  // non-reentrant C7 lock itself, so the integration test calls the handler
  // that owns the lock.
  const result = await withDeadline(
    handler.run({
      provider: CODEX_PROVIDER,
      command: { name: 'status' },
      rawInput: '',
      agent: agentFor('dsh-c7-lock'),
    }),
    3_000,
    'C7 handler under withSessionLock',
  )

  assertEqual(result.kind, 'success', 'the command completes under the C7 lock')
  assertMatch(result.text, /Session: thread-c7/, 'the PTY output is returned')
  assertEqual(ensureThread.calls.length, 1, 'exactly one thread was created after the checks')
  assertEqual(sessions.writes.length, 1, 'exactly one mapping was persisted')
  assertEqual(pty.calls.length, 1, 'the TUI-aware runner ran once')
  assertEqual(pty.calls[0].spec.cwd, 'C:\\work\\codex', 'the PTY runs in the native cwd')
  assertMatch(pty.calls[0].spec.launch, /resume thread-c7/, 'the launch resumes the mapped thread')
}

async function testBridgeDirectlyUnderSessionLock() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'thread-lock', cwd: 'C:\\work\\codex' })
  const pty = fakePty({ result: { text: 'Session: thread-lock', needsInput: false, status: 'completed' } })
  const bridge = createCodexBridge({
    catalog: catalogState(),
    sessions,
    pty,
    ensureThread,
    terminalType: 'xterm-256color',
    bin: 'codex',
  })

  // The bridge uses its own serialize chain, never C7's lock. Holding the C7
  // lock around a direct provider call must still complete.
  const result = await withDeadline(
    withSessionLock('dsh-c7-direct', () => bridge.runCommand({
      provider: CODEX_PROVIDER,
      command: { name: 'status' },
      rawInput: '',
      agent: agentFor('dsh-c7-direct'),
    })),
    3_000,
    'bridge under withSessionLock',
  )

  assertEqual(result.text, 'Session: thread-lock', 'the direct provider call completes under the lock')
  assertEqual(ensureThread.calls.length, 1, 'one thread was created')
}

async function testHandlerUnknownUnderSessionLockCreatesNoThread() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'must-not-exist' })
  const pty = fakePty({ result: { text: 'must not run' } })
  const bridge = createCodexBridge({
    catalog: catalogState(),
    sessions,
    pty,
    ensureThread,
    terminalType: 'xterm-256color',
    bin: 'codex',
  })
  const handler = createCommandHandler({ providers: { codex: bridge }, confirm: async () => true })

  const result = await withDeadline(
    handler.run({
      provider: CODEX_PROVIDER,
      command: { name: 'not-a-command' },
      rawInput: '',
      agent: agentFor('dsh-c7-lock-unknown'),
    }),
    3_000,
    'unknown command under withSessionLock',
  )

  assertEqual(result.kind, 'error', 'the unknown command fails closed')
  assertEqual(ensureThread.calls.length, 0, 'the lock path created no thread')
  assertEqual(sessions.writes.length, 0, 'the lock path persisted no mapping')
}

const tests = [
  ['C7 unknown command creates no thread', testHandlerUnknownCreatesNoThread],
  ['C7 interactive command creates no thread', testHandlerInteractiveCreatesNoThread],
  ['C7 generic runner is rejected before a session', testHandlerRejectsGenericRunnerBeforeSession],
  ['C7 handler (which holds withSessionLock) completes', testHandlerUnderSessionLockCompletes],
  ['bridge directly under withSessionLock completes', testBridgeDirectlyUnderSessionLock],
  ['C7 unknown under withSessionLock creates no thread', testHandlerUnknownUnderSessionLockCreatesNoThread],
]

let failed = 0
for (const [name, run] of tests) {
  try {
    await run()
    console.log(`ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`not ok  ${name}`)
    console.error(`  ${error?.stack || error}`)
  }
}

if (failed > 0) {
  console.error(`\n${failed}/${tests.length} Codex C7 integration tests failed`)
  process.exit(1)
}
console.log('\ncommand-bridge codex C7 PASS')
