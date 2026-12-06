/**
 * Top-level `runCommand` / `ensureSession` wrappers (X3 fix).
 *
 * The wrappers must require a real host bridge or C3 session map and must never
 * fall back to an ephemeral in-memory map. A bridge built from a map is cached
 * per map, so repeated calls share the same mapping/serialization state.
 */
import { readFileSync } from 'node:fs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import {
  CODEX_PROVIDER,
  DEFAULT_FIXTURE_PATH,
  createCodexBridge,
  createCodexCatalogState,
  ensureSession,
  runCommand,
} from '../src/command-bridge/providers/codex.js'

const AGENT = { session: { id: 'dsh-wrapper', header: { cwd: 'C:\\work\\codex' } } }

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

function fakeEnsureThread(value) {
  const calls = []
  const ensureThread = async (input) => {
    calls.push(input)
    return typeof value === 'function' ? value(input, calls) : value
  }
  ensureThread.calls = calls
  return ensureThread
}

function fakePty(result) {
  const calls = []
  return {
    tui: true,
    calls,
    async run(agent, spec) {
      calls.push({ agent, spec })
      return result
    },
  }
}

async function rejects(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('assertion failed: expected the promise to reject')
}

async function testWrappersRequireBridgeOrSessions() {
  const runError = await rejects(runCommand({ command: { name: 'usage' }, agent: AGENT }))
  assertMatch(runError.message, /input\.bridge or a C3 input\.sessions map/, 'runCommand refuses an ephemeral map')

  const sessionError = await rejects(ensureSession({ agent: AGENT }))
  assertMatch(sessionError.message, /input\.bridge or a C3 input\.sessions map/, 'ensureSession refuses an ephemeral map')
}

async function testWrapperDelegatesToSuppliedBridge() {
  const calls = []
  const bridge = {
    async ensureSession(input) {
      calls.push({ method: 'ensureSession', input })
      return { cliSessionId: 'x' }
    },
    async runCommand(input) {
      calls.push({ method: 'runCommand', input })
      return { text: 'delegated', status: 'completed' }
    },
  }

  const result = await runCommand({
    bridge,
    sessions: memorySessions(),
    provider: CODEX_PROVIDER,
    command: { name: 'status' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(result.text, 'delegated', 'the supplied bridge handled the command')
  assertEqual(calls.length, 1, 'only runCommand was called')
  assertEqual(calls[0].method, 'runCommand', 'runCommand was delegated')
  assert(!Object.prototype.hasOwnProperty.call(calls[0].input, 'bridge'), 'the wrapper strips input.bridge')
  assert(!Object.prototype.hasOwnProperty.call(calls[0].input, 'sessions'), 'the wrapper strips input.sessions')
}

async function testWrapperBuildsAndCachesPerSessionMap() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'thread-wrapper', cwd: 'C:\\work\\codex' })
  const pty = fakePty({ text: 'Session: thread-wrapper', needsInput: false, status: 'completed' })

  const first = await runCommand({
    sessions,
    catalog: catalogState(),
    ensureThread,
    pty,
    terminalType: 'xterm-256color',
    bin: 'codex',
    provider: CODEX_PROVIDER,
    command: { name: 'status' },
    rawInput: '',
    agent: AGENT,
  })
  const second = await runCommand({
    sessions,
    provider: CODEX_PROVIDER,
    command: { name: 'status' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(first.text, 'Session: thread-wrapper', 'the first wrapped command ran')
  assertEqual(second.text, 'Session: thread-wrapper', 'the cached bridge reused the mapping')
  assertEqual(ensureThread.calls.length, 1, 'the cached bridge did not create a second thread')
  assertEqual(pty.calls.length, 2, 'both commands used the PTY')
  assertEqual(sessions.writes.length, 2, 'the mapped session was refreshed, not recreated')
}

async function testWrapperBuildsFromSessionsForLazyEnsureSession() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'thread-lazy', cwd: 'C:\\work\\codex' })

  const lazy = await ensureSession({
    sessions,
    catalog: catalogState(),
    ensureThread,
    provider: CODEX_PROVIDER,
    agent: AGENT,
  })

  assertEqual(lazy.cliSessionId, '', 'the wrapper respects the lazy default')
  assertEqual(ensureThread.calls.length, 0, 'no thread was created')
  assertEqual(sessions.writes.length, 0, 'no mapping was persisted')
}

const tests = [
  ['wrappers require input.bridge or a sessions map', testWrappersRequireBridgeOrSessions],
  ['runCommand delegates to a supplied bridge', testWrapperDelegatesToSuppliedBridge],
  ['wrappers build and cache a bridge per session map', testWrapperBuildsAndCachesPerSessionMap],
  ['ensureSession wrapper stays lazy', testWrapperBuildsFromSessionsForLazyEnsureSession],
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
  console.error(`\n${failed}/${tests.length} Codex wrapper tests failed`)
  process.exit(1)
}
console.log('\ncommand-bridge codex wrappers PASS')
