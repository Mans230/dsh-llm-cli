/**
 * Codex command execution (X3).
 *
 * Codex is PTY-first: the 60-command catalog is a TUI popup, so almost every
 * command must resume the durable thread in a real TUI. Only `/rename`
 * (`thread/name/set`) and `/usage` (`account/usage/read`, read-only) have a
 * verified protocol fast path. `/compact` is PTY and spends a model turn.
 *
 * Everything external is a fake: no Codex process, no PTY, no disk.
 */
import { readFileSync } from 'node:fs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { createCommandHandler } from '../src/command-bridge/handler.js'
import {
  CODEX_PROVIDER,
  DEFAULT_FIXTURE_PATH,
  buildCodexLaunchArgs,
  buildCodexLaunchCommand,
  createCodexBridge,
  createCodexCatalogState,
  isCodexTuiReady,
} from '../src/command-bridge/providers/codex.js'

const AGENT = {
  session: {
    id: 'dsh-session-1',
    header: { cwd: 'C:\\work\\codex' },
  },
}

function fixturePayload() {
  return JSON.parse(readFileSync(DEFAULT_FIXTURE_PATH, 'utf8'))
}

function catalogState(payload = fixturePayload()) {
  return createCodexCatalogState(payload)
}

function keyOf(dshSessionId, provider) {
  return JSON.stringify([dshSessionId, provider])
}

/** A C3-shaped session map with no file I/O. */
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
    remove(dshSessionId, provider) {
      entries.delete(keyOf(dshSessionId, provider))
    },
  }
}

function seededSession(overrides = {}) {
  return {
    dshSessionId: 'dsh-session-1',
    provider: CODEX_PROVIDER,
    cliSessionId: 'thread-abc',
    cwd: 'C:\\work\\codex',
    replayThroughSeq: -1,
    updatedAt: 1,
    ...overrides,
  }
}

/**
 * A fake PTY. `tui: true` marks it as a runner that understands `launch`
 * (it starts the Codex TUI and waits for the ready marker). A bare `{ run }`
 * is the generic one-send runner that must be rejected.
 */
function fakePty({ tui = true, result, handler } = {}) {
  const calls = []
  const pty = {
    calls,
    async run(agent, spec) {
      calls.push({ agent, spec })
      if (typeof handler === 'function') return handler({ agent, spec, calls })
      return typeof result === 'function' ? result({ agent, spec, calls }) : result
    },
  }
  if (tui) pty.tui = true
  return pty
}

function fakeProtocol(handler) {
  const calls = []
  const protocol = async (request) => {
    calls.push({ method: request.method, params: request.params })
    return handler(request, calls)
  }
  protocol.calls = calls
  return protocol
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

async function rejects(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('assertion failed: expected the promise to reject')
}

async function testPtyCommandResumesNativeCwd() {
  const sessions = memorySessions([seededSession()])
  const pty = fakePty({ result: { text: 'Session: thread-abc\nModel: GPT-6.1', needsInput: false, status: 'completed' } })
  const bridge = createCodexBridge({ terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    pty,
    bin: 'codex',
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'status' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(pty.calls.length, 1, 'the PTY runner was used')
  const spec = pty.calls[0].spec
  assertEqual(spec.cwd, 'C:\\work\\codex', 'the PTY runs in the mapped native cwd')
  assertMatch(spec.launch, /resume thread-abc/, 'the launch resumes the mapped Codex thread')
  assertMatch(spec.launch, /-C/, 'the launch passes the session cwd')
  assertMatch(spec.launch, /C:\\work\\codex/, 'the launch names the native cwd')
  assertEqual(
    spec.launchArgs,
    ['codex', 'resume', 'thread-abc', '-C', 'C:\\work\\codex', '-c', 'check_for_update_on_startup=false'],
    'the unambiguous argv form is passed too',
  )
  assertEqual(spec.readyMarker, 'Ask Codex to do anything', 'the TUI readiness marker is exposed')
  assertEqual(spec.text, '/status', 'the PTY receives one canonical command line')
  assertEqual(spec.submit, true, 'the command is submitted')
  assertEqual(result.text, 'Session: thread-abc\nModel: GPT-6.1', 'the final viewport is returned')
  assertEqual(result.status, 'completed', 'the PTY status is passed through')
}

async function testGenericOneSendRejectedBeforeSession() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'thread-new', cwd: 'C:\\work\\codex' })
  const pty = fakePty({ tui: false, result: { text: 'must not run' } })
  const bridge = createCodexBridge({ terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    pty,
    ensureThread,
    bin: 'codex',
  })

  const error = await rejects(bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'status' },
    rawInput: '',
    agent: AGENT,
  }))

  assertMatch(error.message, /TUI-aware/, 'a generic one-send runner is refused')
  assertEqual(ensureThread.calls.length, 0, 'no thread was created')
  assertEqual(sessions.writes.length, 0, 'no session was persisted')
  assertEqual(pty.calls.length, 0, 'the generic runner was never called')
}

async function testRenameUsesProtocolAndVerifiesName() {
  const sessions = memorySessions([seededSession()])
  const protocol = fakeProtocol(({ method }) => {
    if (method === 'thread/name/set') return {}
    if (method === 'thread/read') return { thread: { id: 'thread-abc', name: 'renamed-thread' } }
    throw new Error(`unexpected protocol method ${method}`)
  })
  const bridge = createCodexBridge({ terminalType: 'xterm-256color', catalog: catalogState(), sessions, protocol })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'rename' },
    rawInput: 'renamed-thread',
    agent: AGENT,
  })

  assertEqual(protocol.calls.length, 2, 'rename sets then reads back the name')
  assertEqual(protocol.calls[0].method, 'thread/name/set', 'the first call sets the name')
  assertEqual(protocol.calls[0].params.threadId, 'thread-abc', 'it targets the durable thread')
  assertEqual(protocol.calls[0].params.name, 'renamed-thread', 'it sends the requested name')
  assertEqual(protocol.calls[1].method, 'thread/read', 'the name is read back')
  assertMatch(result.text, /renamed-thread/, 'the confirmed name is returned')
  assertEqual(result.status, 'completed', 'rename completes')
}

async function testRenameWithoutNameAsksForInput() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'must-not-be-created', cwd: 'C:\\work\\codex' })
  const protocol = fakeProtocol(() => {
    throw new Error('rename with no name must not call the app server')
  })
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    protocol,
    ensureThread,
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'rename' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(result.needsInput, true, 'a bare rename needs input')
  assertMatch(result.text, /Open in CLI/, 'the fallback points at the CLI')
  assertEqual(protocol.calls.length, 0, 'no protocol call without a name')
  assertEqual(ensureThread.calls.length, 0, 'no thread was created for a bare rename')
  assertEqual(sessions.writes.length, 0, 'no mapping was persisted')
}

async function testUsageIsReadOnlyWithoutAThread() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'must-not-be-created', cwd: 'C:\\work\\codex' })
  const protocol = fakeProtocol(({ method }) => {
    if (method === 'account/usage/read') {
      return {
        summary: { plan: 'pro', credits: 5 },
        dailyUsageBuckets: [{ date: '2026-12-06', tokens: 10 }],
        threadUsage: { tokens: 42 },
      }
    }
    throw new Error(`unexpected protocol method ${method}`)
  })
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    protocol,
    ensureThread,
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'usage' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(protocol.calls.length, 1, 'usage makes exactly one protocol call')
  assertEqual(protocol.calls[0].method, 'account/usage/read', 'usage is a read-only call')
  assert(
    protocol.calls.every((call) => !/reset|consume/i.test(call.method)),
    'usage never calls the mutating reset path',
  )
  assertEqual(ensureThread.calls.length, 0, 'usage does not create a durable thread')
  assertEqual(sessions.writes.length, 0, 'usage does not persist a session mapping')
  assertMatch(result.text, /Codex account usage/, 'the result has a structural header')
  assertMatch(result.text, /plan: pro/, 'the summary fields are rendered')
  assertMatch(result.text, /daily usage buckets: 1 item/, 'arrays are summarized')
  assertMatch(result.text, /date=2026-12-06/, 'bucket scalars are rendered')
  assert(!result.text.includes('{'), 'usage never dumps raw JSON')
  assert(!result.text.includes('"plan"'), 'usage never dumps raw JSON keys')
}

async function testCompactUsesPtyAndSpendsTokens() {
  const sessions = memorySessions([seededSession()])
  const protocol = fakeProtocol(() => {
    throw new Error('compact must not use the protocol path')
  })
  const pty = fakePty({ result: { text: 'Context compacted · 2s', needsInput: false, status: 'completed' } })
  const bridge = createCodexBridge({ terminalType: 'xterm-256color', catalog: catalogState(), sessions, pty, protocol, bin: 'codex' })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'compact' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(pty.calls.length, 1, 'compact uses the PTY path')
  assertEqual(pty.calls[0].spec.text, '/compact', 'compact is typed as one line')
  assertEqual(protocol.calls.length, 0, 'compact never calls the app server')
  assertEqual(result.spendsTokens, true, 'compact is flagged as spending tokens')
  assertEqual(result.status, 'completed', 'the PTY result is returned')
  assertEqual(pty.calls.length, 1, 'compact is not automatically retried')
}

async function testUnknownFailsClosedWithoutSpawn() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'thread-new', cwd: 'C:\\work\\codex' })
  const pty = fakePty({ result: { text: 'must not run' } })
  const protocol = fakeProtocol(() => {
    throw new Error('unknown command must not call the app server')
  })
  const bridge = createCodexBridge({ terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    pty,
    protocol,
    ensureThread,
    bin: 'codex',
  })

  const error = await rejects(bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'definitely-not-a-codex-command' },
    rawInput: '',
    agent: AGENT,
  }))

  assertMatch(error.message, /not available/i, 'the error says the name is unknown')
  assertEqual(pty.calls.length, 0, 'no PTY was spawned')
  assertEqual(protocol.calls.length, 0, 'no protocol request was made')
  assertEqual(ensureThread.calls.length, 0, 'no thread was created')
  assertEqual(sessions.writes.length, 0, 'no session was persisted')
}

async function testInteractiveReturnsOpenInCli() {
  const sessions = memorySessions([seededSession()])
  const pty = fakePty({ result: { text: 'must not run' } })
  const protocol = fakeProtocol(() => {
    throw new Error('interactive command must not call the app server')
  })
  const bridge = createCodexBridge({ terminalType: 'xterm-256color', catalog: catalogState(), sessions, pty, protocol, bin: 'codex' })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'model' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(result.needsInput, true, 'the interactive command needs input')
  assertMatch(result.text, /Open in CLI/, 'the bridge tells the user to open Codex')
  assertEqual(pty.calls.length, 0, 'no PTY is opened for a picker')
  assertEqual(protocol.calls.length, 0, 'no protocol call is made for a picker')
}

async function testAliasResolvesToCanonical() {
  const sessions = memorySessions([seededSession()])
  const state = catalogState({
    codexVersion: '0.172.0',
    commands: [
      {
        name: 'rename',
        description: 'rename the current thread',
        source: 'builtin',
        execution: 'pty',
        aliases: ['retitle'],
      },
    ],
  })
  const protocol = fakeProtocol(({ method }) => {
    if (method === 'thread/name/set') return {}
    if (method === 'thread/read') return { thread: { name: 'alias-name' } }
    throw new Error(`unexpected protocol method ${method}`)
  })
  const bridge = createCodexBridge({ terminalType: 'xterm-256color', catalog: state, sessions, protocol })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'retitle' },
    rawInput: 'alias-name',
    agent: AGENT,
  })

  assertEqual(protocol.calls[0].method, 'thread/name/set', 'the alias resolves to the canonical path')
  assertEqual(protocol.calls[0].params.name, 'alias-name', 'the alias keeps the raw input')
  assertMatch(result.text, /alias-name/, 'the confirmed name is returned')
}

async function testTwoCommandsForOneSessionSerialize() {
  const sessions = memorySessions([seededSession()])
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let active = 0
  let maxActive = 0
  let sequence = 0
  const pty = fakePty({
    handler: async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      const number = ++sequence
      if (number === 1) await gate
      active -= 1
      return { text: `output-${number}`, needsInput: false, status: 'completed' }
    },
  })
  const bridge = createCodexBridge({ terminalType: 'xterm-256color', catalog: catalogState(), sessions, pty, bin: 'codex' })

  const first = bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'status' },
    rawInput: '',
    agent: AGENT,
  })
  await new Promise((resolve) => setImmediate(resolve))
  const second = bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'pwd' },
    rawInput: '',
    agent: AGENT,
  })
  await new Promise((resolve) => setImmediate(resolve))

  assertEqual(pty.calls.length, 1, 'the second command waits for the first')
  release()
  const [a, b] = await Promise.all([first, second])

  assertEqual(maxActive, 1, 'only one Codex command runs per session')
  assertEqual(a.text, 'output-1', 'the first command keeps its output')
  assertEqual(b.text, 'output-2', 'the second command keeps its output')
}

async function testLaunchAwarePtyIsAccepted() {
  const sessions = memorySessions([seededSession()])
  const pty = {
    launch: true,
    calls: [],
    async run(agent, spec) {
      this.calls.push({ agent, spec })
      return { text: 'launch-aware output', needsInput: false, status: 'completed' }
    },
  }
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    pty,
    bin: 'codex',
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'pwd' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(pty.calls.length, 1, 'a runner declaring launch: true is TUI-aware')
  assertEqual(result.text, 'launch-aware output', 'its output is returned')
}

async function testLaunchHelpersAndReadiness() {
  const ref = { cliSessionId: 'thread-1', cwd: 'C:\\work dir\\codex' }
  const bin = 'C:\\Program Files\\Codex\\codex.exe'

  assertEqual(
    buildCodexLaunchArgs(ref, bin),
    [bin, 'resume', 'thread-1', '-C', 'C:\\work dir\\codex', '-c', 'check_for_update_on_startup=false'],
    'the argv form is unquoted and unambiguous',
  )
  const command = buildCodexLaunchCommand(ref, bin)
  assertMatch(command, /["']C:\\Program Files\\Codex\\codex\.exe["']/, 'the binary is quoted for a shell')
  assertMatch(command, /-C ["'][^"']*work dir[^"']*["']/, 'the spaced cwd is quoted for a shell')

  assert(
    isCodexTuiReady('\x1b[32mAsk Codex to do anything\x1b[0m'),
    'the readiness hook ignores ANSI around the marker',
  )
  assert(!isCodexTuiReady('Resuming session'), 'the readiness hook rejects a pre-ready screen')
}

async function testEnsureSessionIsLazyAndPersistsOnCreate() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'thread-created', cwd: 'C:\\work\\codex' })
  const bridge = createCodexBridge({ terminalType: 'xterm-256color', catalog: catalogState(), sessions, ensureThread })

  // C7 calls ensureSession before runCommand. By default it must not create or
  // persist a thread; the command's own fail-closed checks run first.
  const lazy = await bridge.ensureSession({ provider: CODEX_PROVIDER, agent: AGENT })
  assertEqual(lazy.cliSessionId, '', 'ensureSession is lazy by default')
  assertEqual(ensureThread.calls.length, 0, 'no thread was created by the lazy call')
  assertEqual(sessions.writes.length, 0, 'no mapping was persisted by the lazy call')

  const ref = await bridge.ensureSession({ provider: CODEX_PROVIDER, agent: AGENT, create: true })

  assertEqual(ref.cliSessionId, 'thread-created', 'ensureSession(create: true) returns the mapped thread id')
  assertEqual(ref.provider, CODEX_PROVIDER, 'the ref is provider-scoped')
  assertEqual(ref.cwd, 'C:\\work\\codex', 'the native cwd is carried on the ref')
  assertEqual(ensureThread.calls.length, 1, 'the durable-thread seam was used')
  assertEqual(ensureThread.calls[0].cwd, 'C:\\work\\codex', 'the seam receives the native cwd')

  const stored = sessions.get('dsh-session-1', CODEX_PROVIDER)
  assert(stored, 'the mapping was persisted')
  assertEqual(stored.cliSessionId, 'thread-created', 'the thread id is persisted')
  assertEqual(stored.cwd, 'C:\\work\\codex', 'the cwd is persisted')
  assert(Number.isFinite(stored.updatedAt), 'the mapping has an updatedAt')

  const again = await bridge.ensureSession({ provider: CODEX_PROVIDER, agent: AGENT })
  assertEqual(again.cliSessionId, 'thread-created', 'a mapped thread is reused')
  assertEqual(ensureThread.calls.length, 1, 'no second thread was created')
}

async function testTerminalTypeIsRequiredBeforeSession() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'must-not-be-created', cwd: 'C:\\work\\codex' })
  const pty = fakePty({ result: { text: 'must not run' } })
  const bridge = createCodexBridge({ catalog: catalogState(), sessions, pty, ensureThread, bin: 'codex' })

  const error = await rejects(bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'status' },
    rawInput: '',
    agent: AGENT,
  }))

  assertMatch(error.message, /terminalType is required/, 'the host must name a terminal backend')
  assertEqual(ensureThread.calls.length, 0, 'no thread was created')
  assertEqual(sessions.writes.length, 0, 'no session was persisted')
  assertEqual(pty.calls.length, 0, 'no PTY was opened')
}

async function testUsageLabelsAreSanitized() {
  const sessions = memorySessions()
  const protocol = fakeProtocol(() => ({
    '\u001b[31mplan\u001b[0m': 'pro',
    '\u0007': 'bell',
    dailyUsageBuckets: [{
      '\u001b[1mdate\u001b[0m': '2026-12-06',
      '\u0007tokens': 10,
    }],
    summary: {
      '\u001b[32mcredits\u001b[0m': 5,
      '\u001b[33mnote\u001b[0m': '\u001b[31mred\u001b[0m',
    },
  }))
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    protocol,
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'usage' },
    rawInput: '',
    agent: AGENT,
  })

  assertMatch(result.text, /plan: pro/, 'an ANSI-wrapped key is readable without its escapes')
  assertMatch(result.text, /credits: 5/, 'a nested ANSI-wrapped key is readable')
  assertMatch(result.text, /date=2026-12-06/, 'an array item key is readable')
  assertMatch(result.text, /value: bell/, 'a control-only key falls back to a safe label')
  assertMatch(result.text, /note: red/, 'an ANSI-wrapped value is readable')
  assert(!result.text.includes('\u001b'), 'no ESC reaches the transcript')
  assert(
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(result.text),
    'no C0/C1 control reaches the transcript',
  )
  assert(
    !/\[(?:0|1|31|32|33)m/.test(result.text),
    'no residual ANSI parameter text reaches the transcript',
  )
}

async function testConfiguredLoadCatalogIsUsed() {
  const sessions = memorySessions()
  const loads = []
  const protocol = fakeProtocol(({ method }) => {
    if (method === 'account/usage/read') return { summary: { plan: 'pro' } }
    throw new Error(`unexpected protocol method ${method}`)
  })
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    sessions,
    protocol,
    loadCatalog: async (provider, signal, context) => {
      loads.push({ provider, signal, context })
      return catalogState()
    },
  })

  const result = await bridge.runCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'usage' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(loads.length, 1, 'the configured loadCatalog was used once')
  assertEqual(loads[0].provider, CODEX_PROVIDER, 'the provider is forwarded')
  assertEqual(loads[0].context.sessionId, 'dsh-session-1', 'the DSH session id is forwarded')
  assertMatch(result.text, /Codex account usage/, 'the loaded catalog gated the command')
}

async function testPreflightRefusesBeforeSessionWrites() {
  const sessions = memorySessions()
  const ensureThread = fakeEnsureThread({ threadId: 'must-not-be-created', cwd: 'C:\\work\\codex' })
  const pty = fakePty({ tui: false, result: { text: 'must not run' } })
  const bridge = createCodexBridge({
    terminalType: 'xterm-256color',
    catalog: catalogState(),
    sessions,
    pty,
    ensureThread,
    bin: 'codex',
  })

  const error = await rejects(bridge.preflightCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'status' },
    rawInput: '',
    agent: AGENT,
  }))
  assertMatch(error.message, /TUI-aware PTY runner/, 'preflight names the missing TUI runner')
  assertEqual(pty.calls.length, 0, 'preflight never invokes the generic runner')
  assertEqual(ensureThread.calls.length, 0, 'preflight creates no thread')
  assertEqual(sessions.writes.length, 0, 'preflight writes no session mapping')

  // Unaffected classes pass preflight: an interactive picker and a named
  // protocol rename do not need the TUI runner.
  await bridge.preflightCommand({ provider: CODEX_PROVIDER, command: { name: 'model' }, agent: AGENT })
  await bridge.preflightCommand({
    provider: CODEX_PROVIDER,
    command: { name: 'rename' },
    rawInput: 'renamed',
    agent: AGENT,
  })

  // The handler runs preflight before ensureSession/runCommand.
  const calls = { ensure: 0, run: 0 }
  const provider = {
    ...bridge,
    async ensureSession(input) {
      calls.ensure += 1
      return bridge.ensureSession(input)
    },
    async runCommand(input) {
      calls.run += 1
      return bridge.runCommand(input)
    },
  }
  const handler = createCommandHandler({ providers: { codex: provider }, confirm: async () => true })
  const result = await handler.run({
    provider: 'codex',
    command: { name: 'status' },
    rawInput: '',
    agent: AGENT,
    signal: new AbortController().signal,
  })
  assertEqual(result.kind, 'error', 'the handler maps the refusal to an error result')
  assertMatch(result.text, /TUI-aware PTY runner/, 'the handler preserves the actionable reason')
  assertEqual(calls.ensure, 0, 'ensureSession is not called before preflight refuses')
  assertEqual(calls.run, 0, 'runCommand is not called before preflight refuses')
  assertEqual(pty.calls.length, 0, 'the handler refusal never invokes the runner')
  assertEqual(ensureThread.calls.length, 0, 'the handler refusal creates no thread')
  assertEqual(sessions.writes.length, 0, 'the handler refusal writes no session mapping')

  // An unaffected interactive command still dispatches through the handler
  // with the same generic runner configured.
  const interactive = await handler.run({
    provider: 'codex',
    command: { name: 'model' },
    rawInput: '',
    agent: AGENT,
    signal: new AbortController().signal,
  })
  assertEqual(interactive.kind, 'success', 'an interactive command still succeeds')
  assertMatch(interactive.text, /Open in CLI/i, 'the interactive result still points at the CLI')
}

const tests = [
  ['PTY command resumes the native cwd and captures output', testPtyCommandResumesNativeCwd],
  ['generic one-send runner is rejected before a session', testGenericOneSendRejectedBeforeSession],
  ['preflight refuses before any session write', testPreflightRefusesBeforeSessionWrites],
  ['rename uses thread/name/set and verifies the name', testRenameUsesProtocolAndVerifiesName],
  ['bare rename asks for input without a protocol call', testRenameWithoutNameAsksForInput],
  ['usage is read-only, thread-free, and never resets', testUsageIsReadOnlyWithoutAThread],
  ['compact uses PTY and is flagged spendsTokens', testCompactUsesPtyAndSpendsTokens],
  ['unknown name fails closed with no spawn', testUnknownFailsClosedWithoutSpawn],
  ['terminalType is required before a session', testTerminalTypeIsRequiredBeforeSession],
  ['interactive command returns Open in CLI', testInteractiveReturnsOpenInCli],
  ['an alias resolves to the canonical command', testAliasResolvesToCanonical],
  ['two commands for one session serialize', testTwoCommandsForOneSessionSerialize],
  ['a launch-aware runner is accepted', testLaunchAwarePtyIsAccepted],
  ['launch helpers quote paths and expose readiness', testLaunchHelpersAndReadiness],
  ['usage labels are sanitized', testUsageLabelsAreSanitized],
  ['the configured loadCatalog is used', testConfiguredLoadCatalogIsUsed],
  ['ensureSession is lazy and persists on create', testEnsureSessionIsLazyAndPersistsOnCreate],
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
  console.error(`\n${failed}/${tests.length} Codex execution tests failed`)
  process.exit(1)
}
console.log('\ncommand-bridge codex run PASS')
