/**
 * Hermes command execution (H3).
 *
 * The headless P2 path runs a registry command with
 * `hermes chat [--resume <id>] -q "/<name> [args]" --oneshot --format stream-json`.
 * The terminal `result` event is the only place the new session id appears
 * (the `init` event's id is empty). Exec-only commands return `result.text`;
 * `sendsPrompt` commands stream `text` deltas that must be collected, flagged
 * as a model turn, and budgeted.
 *
 * Routing follows the fixture's `driver` classification that the H3 brief
 * fixes: 67 headless, 14 pty, 9 interactive. `approve`/`deny` are
 * `gateway_only` in the registry but headless on a local session, so driver
 * routing is what makes them reachable. PTY commands use the injected runner
 * on the shared session cwd; interactive commands return "Open in CLI".
 *
 * Everything external is a fake: no Hermes process, no PTY, no disk.
 */
import { EventEmitter } from 'node:events'
import { spawn as realSpawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { createCommandHandler } from '../src/command-bridge/handler.js'
import {
  HERMES_PROVIDER,
  DEFAULT_REGISTRY_FILE,
  createHermesBridge,
  createHermesCatalogState,
  defaultHermesBinary,
  ensureSession,
  runCommand,
} from '../src/command-bridge/providers/hermes.js'
import { createLoopbackServer } from './probes/hermes-loopback.mjs'

const AGENT = {
  session: {
    id: 'dsh-session-1',
    header: { cwd: 'C:\\work\\project' },
  },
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

function jsonl(frames) {
  return `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`
}

function resultFrame(overrides = {}) {
  return {
    type: 'result',
    session_id: 'local-default',
    exit_code: 0,
    text: '',
    tokens: { input: 0, output: 0, total: 0 },
    ...overrides,
  }
}

function fakeHeadless(handler) {
  const calls = []
  return {
    calls,
    async run(spec) {
      calls.push(spec)
      const response = typeof handler === 'function'
        ? await handler(spec, calls.length)
        : handler
      if (response instanceof Error) throw response
      return response
    },
  }
}

/** A minimal child_process-compatible fake for the default headless runner. */
function fakeSpawn({ stdout, code = 0, spawnCalls }) {
  return (bin, args, options) => {
    spawnCalls.push({ bin, args, options })
    const child = new EventEmitter()
    child.pid = 424242
    child.exitCode = null
    child.signalCode = null
    child.stdin = null
    child.stdout = new EventEmitter()
    child.stdout.setEncoding = () => {}
    child.stderr = new EventEmitter()
    child.stderr.setEncoding = () => {}
    setImmediate(() => {
      child.stdout.emit('data', stdout)
      child.stderr.emit('data', '')
      child.exitCode = code
      child.emit('close', code, null)
    })
    return child
  }
}

function seededSession(overrides = {}) {
  return {
    dshSessionId: 'dsh-session-1',
    provider: HERMES_PROVIDER,
    cliSessionId: 'local-mapped',
    profile: 'default',
    cwd: 'C:\\work\\project',
    replayThroughSeq: -1,
    updatedAt: 1,
    ...overrides,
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

async function testExecCapturesSessionId() {
  const sessions = memorySessions()
  const headless = fakeHeadless({
    code: 0,
    stdout: jsonl([
      { type: 'system', subtype: 'init', model: '', session_id: '' },
      resultFrame({ session_id: 'local-exec', text: 'Hermes Agent v0.23.6' }),
    ]),
    stderr: '',
  })
  const bridge = createHermesBridge({ sessions, headless })

  const result = await bridge.runCommand({
    provider: HERMES_PROVIDER,
    command: { name: 'version' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(result.text, 'Hermes Agent v0.23.6', 'exec output is the result text')
  assertEqual(result.status, 'completed', 'exec command completes')
  assertEqual(result.modelTurn, undefined, 'exec command is not a model turn')
  assertEqual(headless.calls.length, 1, 'one headless run')
  assertEqual(
    headless.calls[0].args,
    ['chat', '-q', '/version', '--oneshot', '--format', 'stream-json'],
    'fresh session omits --resume and asks for stream-json',
  )
  assertEqual(headless.calls[0].cwd, 'C:\\work\\project', 'runs in the session cwd')

  const ref = sessions.get('dsh-session-1', HERMES_PROVIDER)
  assert(ref, 'the session mapping was written')
  assertEqual(ref.cliSessionId, 'local-exec', 'the result session id was captured')
  assertEqual(ref.provider, HERMES_PROVIDER, 'the mapping is provider-scoped')
  assertEqual(ref.profile, 'default', 'the profile is persisted')
  assertEqual(ref.cwd, 'C:\\work\\project', 'the cwd is persisted')
}

async function testSecondCommandResumes() {
  const sessions = memorySessions()
  const headless = fakeHeadless((spec) => {
    if (spec.args.includes('/status')) {
      return {
        code: 0,
        stdout: jsonl([resultFrame({ session_id: 'local-exec', text: 'Session: local-exec' })]),
        stderr: '',
      }
    }
    return {
      code: 0,
      stdout: jsonl([resultFrame({ session_id: 'local-exec', text: 'Hermes Agent v0.23.6' })]),
      stderr: '',
    }
  })
  const bridge = createHermesBridge({ sessions, headless })

  await bridge.runCommand({ command: { name: 'version' }, agent: AGENT })
  const result = await bridge.runCommand({ command: { name: 'status' }, agent: AGENT })

  assertEqual(headless.calls.length, 2, 'two headless runs')
  assertEqual(
    headless.calls[1].args,
    ['chat', '--resume', 'local-exec', '-q', '/status', '--oneshot', '--format', 'stream-json'],
    'the second command resumes the captured id',
  )
  assertEqual(result.text, 'Session: local-exec', 'resumed output is returned')
}

async function testSendsPromptIsFlaggedAndBounded() {
  const sessions = memorySessions()
  const long = 'x'.repeat(13_000)
  const headless = fakeHeadless({
    code: 0,
    stdout: jsonl([
      { type: 'system', subtype: 'init', model: 'loopback-model', session_id: '' },
      { type: 'text', text: 'Plan: ' },
      { type: 'text', text: long },
      resultFrame({
        session_id: 'local-plan',
        text: 'FINAL',
        tokens: { input: 10, output: 20, total: 30, cache_read: 0, cache_write: 0 },
      }),
    ]),
    stderr: '',
  })
  const bridge = createHermesBridge({ sessions, headless })

  const result = await bridge.runCommand({
    command: { name: 'plan' },
    rawInput: 'write a haiku about terminals',
    agent: AGENT,
  })

  assertEqual(
    headless.calls[0].args[2],
    '/plan write a haiku about terminals',
    'the command and raw input form the -q query',
  )
  assertEqual(result.modelTurn, true, 'a sendsPrompt command is flagged as a model turn')
  assertEqual(result.totalTokens, 30, 'token use is reported for budgeting')
  assertEqual(result.tokens.output, 20, 'the token breakdown is preserved')
  assertEqual(result.text.length, 12_000, 'model output is bounded')
  assert(result.text.endsWith('x'), 'the newest model text is kept')
  assertEqual(sessions.get('dsh-session-1', HERMES_PROVIDER).cliSessionId, 'local-plan', 'the model turn session is captured')
}

async function testSpendsTokensCommandIsBudgeted() {
  const sessions = memorySessions([seededSession({ cliSessionId: 'local-compress' })])
  const headless = fakeHeadless({
    code: 0,
    stdout: jsonl([
      resultFrame({
        session_id: 'local-compress',
        text: 'Compressed summary',
        tokens: { input: 5, output: 7, total: 12 },
      }),
    ]),
    stderr: '',
  })
  const bridge = createHermesBridge({ sessions, headless })

  const result = await bridge.runCommand({ command: { name: 'compress' }, agent: AGENT })

  assertEqual(result.text, 'Compressed summary', 'the summary is returned')
  assertEqual(result.spendsTokens, true, 'a token-spending command is flagged')
  assertEqual(result.totalTokens, 12, 'its token use is reported for budgeting')
  assertEqual(result.modelTurn, undefined, 'summarization is not a conversation turn')
}

async function testUnknownIsRejectedWithoutSpawn() {
  const sessions = memorySessions()
  const headless = fakeHeadless(() => {
    throw new Error('headless must not run for an unknown command')
  })
  const bridge = createHermesBridge({ sessions, headless })

  const error = await rejects(bridge.runCommand({
    command: { name: 'definitely-not-a-hermes-command' },
    agent: AGENT,
  }))

  assertMatch(error.message, /not in the catalog/, 'the error says the name is unknown')
  assertEqual(headless.calls.length, 0, 'no process was spawned')
  assertEqual(sessions.writes.length, 0, 'no session was created')

  const gatewayError = await rejects(bridge.runCommand({
    command: { name: 'start' },
    agent: AGENT,
  }))
  assertMatch(gatewayError.message, /not runnable/, 'a messaging-only gateway command is refused')
  assertEqual(headless.calls.length, 0, 'a gateway-only command never spawns')
}

async function testProfileIsPersistedAndPassed() {
  const sessions = memorySessions()
  const headless = fakeHeadless({
    code: 0,
    stdout: jsonl([resultFrame({ session_id: 'local-work', text: 'Hermes Agent v0.23.6' })]),
    stderr: '',
  })
  const bridge = createHermesBridge({ sessions, headless, profile: 'work' })

  await bridge.runCommand({ command: { name: 'version' }, agent: AGENT })

  assertEqual(
    headless.calls[0].args.slice(0, 4),
    ['-p', 'work', 'chat', '-q'],
    'the profile flag precedes the chat subcommand',
  )
  const ref = sessions.get('dsh-session-1', HERMES_PROVIDER)
  assertEqual(ref.profile, 'work', 'the non-default profile is persisted')
}

async function testApprovalsAreReachable() {
  const catalog = createHermesCatalogState(DEFAULT_REGISTRY_FILE)
  for (const name of ['approve', 'deny']) {
    const entry = catalog.resolve(name)
    assert(entry, `/${name} is in the catalog`)
    assertEqual(entry.gateway_only, true, `/${name} keeps its gateway_only source fact`)
    assertEqual(entry.localReachable, true, `/${name} is locally reachable`)
    assertEqual(entry.driver, 'headless', `/${name} runs on the headless driver`)
  }

  const sessions = memorySessions([seededSession()])
  const headless = fakeHeadless({
    code: 0,
    stdout: jsonl([resultFrame({ session_id: 'local-mapped', text: 'No pending command to approve.' })]),
    stderr: '',
  })
  const bridge = createHermesBridge({ sessions, headless })

  const result = await bridge.runCommand({ command: { name: 'approve' }, agent: AGENT })
  assertEqual(result.text, 'No pending command to approve.', 'the approval handler ran headlessly')
}

async function testPtyAndInteractivePaths() {
  const sessions = memorySessions([seededSession({ cliSessionId: 'local-pty' })])
  const ptyCalls = []
  const pty = {
    tui: true,
    async run(agent, spec) {
      ptyCalls.push({ agent, spec })
      return { text: 'History\n1. hello', needsInput: false, status: 'completed' }
    },
  }
  const headless = fakeHeadless(() => {
    throw new Error('headless must not run for a PTY command')
  })
  const bridge = createHermesBridge({ sessions, headless, pty, terminalType: 'bash' })

  const ptyResult = await bridge.runCommand({
    command: { name: 'history' },
    rawInput: '',
    agent: AGENT,
  })

  assertEqual(ptyCalls.length, 1, 'the PTY runner was used')
  assertEqual(ptyCalls[0].spec.cwd, 'C:\\work\\project', 'the PTY runs in the session cwd')
  assertEqual(ptyCalls[0].spec.type, 'bash', 'the configured terminal type is passed through')
  assertEqual(ptyCalls[0].spec.text, '/history', 'the PTY receives the one-line command')
  assertMatch(ptyCalls[0].spec.launch, /--tui/, 'the PTY launches the Hermes TUI')
  assertMatch(ptyCalls[0].spec.launch, /--resume local-pty/, 'the PTY resumes the mapped session')
  assertEqual(headless.calls.length, 0, 'no headless run for a PTY command')
  assertEqual(ptyResult.text, 'History\n1. hello', 'the PTY output is returned')

  const interactive = await bridge.runCommand({
    command: { name: 'prompt' },
    rawInput: '',
    agent: AGENT,
  })
  assertMatch(interactive.text, /Open in CLI/, 'interactive commands point at the CLI')
  assertEqual(interactive.needsInput, true, 'interactive commands ask for user input')
  assertEqual(ptyCalls.length, 1, 'interactive commands do not open a PTY')
  assertEqual(headless.calls.length, 0, 'interactive commands do not run headless')
}

async function testPreflightRefusesBeforeSessionWrites() {
  const sessions = memorySessions([seededSession({ cliSessionId: 'local-pty' })])
  const generic = {
    async run() {
      throw new Error('a generic one-send runner must never be used')
    },
  }
  const headless = fakeHeadless(() => ({
    code: 0,
    stdout: jsonl([resultFrame({ session_id: 'local-pty', text: 'Status OK' })]),
    stderr: '',
  }))
  const bridge = createHermesBridge({ sessions, headless, pty: generic, terminalType: 'bash' })

  // `history` is protocol-classified but PTY-driven: routing must follow
  // `driver`, so a generic runner is refused for it.
  const error = await rejects(bridge.preflightCommand({
    command: { name: 'history' },
    rawInput: '',
    agent: AGENT,
  }))
  assertMatch(error.message, /TUI-aware PTY runner/, 'preflight names the missing TUI runner')
  assertEqual(sessions.writes.length, 0, 'preflight writes no session mapping')
  assertEqual(headless.calls.length, 0, 'preflight starts no headless bootstrap')

  // Unaffected driver classes still pass preflight: a headless command and an
  // interactive picker do not need a TUI runner.
  await bridge.preflightCommand({ command: { name: 'status' }, agent: AGENT })
  await bridge.preflightCommand({ command: { name: 'prompt' }, agent: AGENT })

  // The handler runs preflight before ensureSession, so the same refusal leaves
  // the shared session untouched.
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
  const handler = createCommandHandler({ providers: { hermes: provider }, confirm: async () => true })
  const result = await handler.run({
    provider: 'hermes',
    command: { name: 'history' },
    rawInput: '',
    agent: AGENT,
    signal: new AbortController().signal,
  })
  assertEqual(result.kind, 'error', 'the handler maps the refusal to an error result')
  assertMatch(result.text, /TUI-aware PTY runner/, 'the handler preserves the actionable reason')
  assertEqual(calls.ensure, 0, 'ensureSession is not called before preflight refuses')
  assertEqual(calls.run, 0, 'runCommand is not called before preflight refuses')
  assertEqual(sessions.writes.length, 0, 'the handler refusal writes no session mapping')

  // Unaffected driver classes still dispatch with the generic runner
  // configured: a headless command runs, an interactive command opens the CLI.
  const status = await bridge.runCommand({ command: { name: 'status' }, agent: AGENT })
  assertEqual(status.text, 'Status OK', 'the headless command still runs')
  assertEqual(headless.calls.length, 1, 'the headless transport ran once')
  const prompt = await bridge.runCommand({ command: { name: 'prompt' }, agent: AGENT })
  assertMatch(prompt.text, /Open in CLI/i, 'the interactive command still opens the CLI')
  assertEqual(headless.calls.length, 1, 'the interactive command never runs headless')
}

async function testGenericPtyRunnerIsRejectedBeforeSession() {
  const sessions = memorySessions()
  const headless = fakeHeadless(() => {
    throw new Error('headless must not run for a rejected PTY command')
  })
  const generic = {
    async run() {
      throw new Error('a generic one-send runner must never be used')
    },
  }
  const bridge = createHermesBridge({ sessions, headless, pty: generic, terminalType: 'bash' })

  const error = await rejects(bridge.runCommand({ command: { name: 'history' }, agent: AGENT }))
  assertMatch(error.message, /TUI-aware PTY runner/, 'a generic runner is refused')
  assertEqual(headless.calls.length, 0, 'no headless bootstrap ran')
  assertEqual(sessions.writes.length, 0, 'no session was created before the runner check')

  const launchOnly = createHermesBridge({
    sessions: memorySessions(),
    headless,
    pty: { launch: true, run: generic.run },
    terminalType: 'bash',
  })
  const launchError = await rejects(launchOnly.runCommand({ command: { name: 'history' }, agent: AGENT }))
  assertMatch(launchError.message, /TUI-aware PTY runner/, 'a launch-only runner is not Hermes TUI-aware')

  const noType = createHermesBridge({
    sessions: memorySessions(),
    headless,
    pty: { tui: true, run: generic.run },
  })
  const typeError = await rejects(noType.runCommand({ command: { name: 'history' }, agent: AGENT }))
  assertMatch(typeError.message, /terminalType is required/, 'terminalType is never guessed')
}

async function testMissingProviderFailsClearly() {
  const headless = fakeHeadless(() => {
    throw new Error('no process may start without a configured provider')
  })
  const bridge = createHermesBridge({
    sessions: memorySessions(),
    headless,
    hasProviderConfigured: false,
  })

  const error = await rejects(bridge.runCommand({ command: { name: 'version' }, agent: AGENT }))
  assertMatch(error.message, /not set up/i, 'the error says Hermes is not set up')
  assertMatch(error.message, /hermes setup/i, 'the error names the setup command')
  assertEqual(headless.calls.length, 0, 'the setup guard prevents dispatch')

  const guardHeadless = fakeHeadless({
    code: 1,
    stdout: "It looks like Hermes isn't configured yet -- no API keys or providers found.\n",
    stderr: '',
  })
  const guardBridge = createHermesBridge({ sessions: memorySessions(), headless: guardHeadless })
  const guardError = await rejects(guardBridge.runCommand({ command: { name: 'version' }, agent: AGENT }))
  assertMatch(guardError.message, /not set up/i, 'the first-run guard is translated to a setup error')
  assertMatch(guardError.message, /profile "default"/i, 'the error names the profile')
}

async function testCommandsForOneSessionSerialize() {
  const sessions = memorySessions([seededSession({ cliSessionId: 'local-serial' })])
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let active = 0
  let maxActive = 0
  let sequence = 0
  const headless = {
    calls: [],
    async run(spec) {
      this.calls.push(spec)
      active += 1
      maxActive = Math.max(maxActive, active)
      const number = ++sequence
      if (number === 1) await gate
      active -= 1
      return {
        code: 0,
        stdout: jsonl([resultFrame({ session_id: 'local-serial', text: `output-${number}` })]),
        stderr: '',
      }
    },
  }
  const bridge = createHermesBridge({ sessions, headless })

  const first = bridge.runCommand({ command: { name: 'status' }, agent: AGENT })
  await new Promise((resolve) => setImmediate(resolve))
  const second = bridge.runCommand({ command: { name: 'version' }, agent: AGENT })
  await new Promise((resolve) => setImmediate(resolve))

  assertEqual(headless.calls.length, 1, 'the second command waits for the first')
  release()
  const [a, b] = await Promise.all([first, second])

  assertEqual(maxActive, 1, 'only one Hermes process runs per session')
  assertEqual(a.text, 'output-1', 'the first command keeps its output')
  assertEqual(b.text, 'output-2', 'the second command keeps its output')
}

async function testEnsureSessionIsLazyThenCaptures() {
  const sessions = memorySessions()
  const headless = fakeHeadless({
    code: 0,
    stdout: jsonl([resultFrame({ session_id: 'local-created', text: 'Hermes Agent v0.23.6' })]),
    stderr: 'session_id: local-created\n',
  })
  const bridge = createHermesBridge({ sessions, headless })

  const ref = await bridge.ensureSession({ provider: HERMES_PROVIDER, agent: AGENT })
  assertEqual(ref.cliSessionId, '', 'ensureSession is lazy without create:true')
  assertEqual(headless.calls.length, 0, 'the lazy ensureSession starts no process')
  assertEqual(sessions.writes.length, 0, 'a placeholder is not persisted')

  const result = await bridge.runCommand({ command: { name: 'version' }, agent: AGENT })
  assertEqual(result.text, 'Hermes Agent v0.23.6', 'the first command still returns output')
  assertEqual(headless.calls.length, 1, 'the first command pays one cold start, not two')
  assert(!headless.calls[0].args.includes('--resume'), 'the first command creates the session')
  assertEqual(
    sessions.get('dsh-session-1', HERMES_PROVIDER).cliSessionId,
    'local-created',
    'the first command captures and persists the id',
  )

  const again = await bridge.ensureSession({ provider: HERMES_PROVIDER, agent: AGENT })
  assertEqual(again.cliSessionId, 'local-created', 'a mapped session is reused')
  assertEqual(headless.calls.length, 1, 'no second bootstrap process')
}

async function testEnsureSessionEagerCreation() {
  const sessions = memorySessions()
  const headless = fakeHeadless({
    code: 0,
    stdout: jsonl([resultFrame({ session_id: 'local-eager', text: 'Hermes Agent v0.23.6' })]),
    stderr: '',
  })
  const bridge = createHermesBridge({ sessions, headless })

  const ref = await bridge.ensureSession({
    provider: HERMES_PROVIDER,
    agent: AGENT,
    create: true,
  })
  assertEqual(ref.cliSessionId, 'local-eager', 'create:true bootstraps a real id')
  assertEqual(headless.calls[0].args[2], '/version', 'the bootstrap uses /version')
  assertEqual(
    sessions.get('dsh-session-1', HERMES_PROVIDER).cliSessionId,
    'local-eager',
    'the eager id is persisted',
  )
}

async function testDefaultRunnerWithoutInjectedTransport() {
  const sessions = memorySessions()
  const spawnCalls = []
  const bridge = createHermesBridge({
    sessions,
    bin: 'fake-hermes',
    binArgs: ['--shim'],
    spawn: fakeSpawn({
      spawnCalls,
      stdout: jsonl([resultFrame({ session_id: 'local-spawn', text: 'spawned output' })]),
    }),
    killTree: async () => {},
    timeoutMs: 2_000,
  })

  const result = await bridge.runCommand({ command: { name: 'version' }, agent: AGENT })
  assertEqual(result.text, 'spawned output', 'the default runner is actually used')
  assertEqual(spawnCalls.length, 1, 'one child process was spawned')
  assertEqual(spawnCalls[0].bin, 'fake-hermes', 'the configured binary is spawned')
  assertEqual(
    spawnCalls[0].args,
    ['--shim', 'chat', '-q', '/version', '--oneshot', '--format', 'stream-json'],
    'binArgs precede the Hermes argv',
  )
  assertEqual(
    sessions.get('dsh-session-1', HERMES_PROVIDER).cliSessionId,
    'local-spawn',
    'the default runner captures the session id',
  )
}

async function testTopLevelWrappersUseInjectedSessions() {
  const sessions = memorySessions()
  const firstHeadless = fakeHeadless({
    code: 0,
    stdout: jsonl([resultFrame({ session_id: 'local-wrapper', text: 'first wrapper output' })]),
    stderr: '',
  })

  const result = await runCommand({
    sessions,
    headless: firstHeadless,
    command: { name: 'version' },
    agent: AGENT,
  })
  assertEqual(result.text, 'first wrapper output', 'the top-level runCommand uses the injected map')

  const ref = await ensureSession({ sessions, headless: firstHeadless, agent: AGENT })
  assertEqual(ref.cliSessionId, 'local-wrapper', 'the top-level ensureSession reuses the cached bridge')

  const secondHeadless = fakeHeadless({
    code: 0,
    stdout: jsonl([resultFrame({ session_id: 'local-wrapper', text: 'second wrapper output' })]),
    stderr: '',
  })
  const second = await runCommand({
    sessions,
    headless: secondHeadless,
    command: { name: 'status' },
    agent: AGENT,
  })
  assertEqual(second.text, 'second wrapper output', 'a later transport option is not ignored')
  assertEqual(firstHeadless.calls.length, 1, 'the earlier bridge was not reused for the new transport')
  assertEqual(secondHeadless.calls.length, 1, 'the new headless transport ran the command')

  const error = await rejects(runCommand({ command: { name: 'version' }, agent: AGENT }))
  assertMatch(error.message, /input\.sessions/, 'a map-less top-level call fails clearly')
}

function stopScratchGateway(directory) {
  let pid
  try {
    const state = JSON.parse(readFileSync(join(directory, 'gateway.pid'), 'utf8'))
    pid = Number(state?.pid)
  } catch {
    return
  }
  if (!Number.isFinite(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5_000,
    })
    return
  }
  try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
}

/**
 * The closest real proof available without a model call: the installed Hermes
 * binary in a scratch HERMES_HOME, with the H1 loopback server as the configured
 * provider. Skips only when this host has no Hermes install.
 */
async function testLiveScratchHomeSmoke() {
  const bin = defaultHermesBinary()
  if (!existsSync(bin)) {
    console.log('  (skip: no installed Hermes binary at ' + bin + ')')
    return
  }

  const directory = mkdtempSync(join(tmpdir(), 'hermes-h3-live-'))
  const loopback = createLoopbackServer({ log: () => {} })
  await new Promise((resolve, reject) => {
    loopback.once('error', reject)
    loopback.listen(0, '127.0.0.1', resolve)
  })
  const { port } = loopback.address()
  writeFileSync(join(directory, 'config.yaml'), [
    'model:',
    '  default: "loopback-model"',
    '  provider: "custom"',
    `  base_url: "http://127.0.0.1:${port}/v1"`,
    '  api_key: "sk-loopback"',
    'telemetry:',
    '  shared_metrics:',
    '    enabled: false',
    '',
  ].join('\n'))

  const sessions = memorySessions()
  const spawns = []
  const bridge = createHermesBridge({
    sessions,
    bin,
    cwd: directory,
    env: { ...process.env, HERMES_HOME: directory },
    spawn: (binPath, args, options) => {
      spawns.push({ bin: binPath, args })
      return realSpawn(binPath, args, options)
    },
    timeoutMs: 180_000,
  })

  try {
    const result = await bridge.runCommand({ command: { name: 'version' }, agent: AGENT })
    assertMatch(result.text, /Hermes Agent v\d+\.\d+\.\d+/, 'the installed Hermes ran headlessly')
    assertEqual(spawns.length, 1, 'one real child process ran')
    assertEqual(
      spawns[0].args,
      ['chat', '-q', '/version', '--oneshot', '--format', 'stream-json'],
      'the exact headless argv crossed the real installed-binary boundary',
    )
    const ref = sessions.get('dsh-session-1', HERMES_PROVIDER)
    assertMatch(ref.cliSessionId, /^local-/, 'the real result event supplied a Hermes session id')
    assertEqual(result.sessionId, ref.cliSessionId, 'the result and mapping agree on the session id')
  } finally {
    await new Promise((resolve) => loopback.close(resolve))
    stopScratchGateway(directory)
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // The idle gateway can hold a Windows handle briefly; the temp dir is safe.
    }
  }
}

async function testRealSpawnSmokeWithFakeHermes() {
  const directory = mkdtempSync(join(tmpdir(), 'hermes-h3-smoke-'))
  const script = join(directory, 'fake-hermes.mjs')
  const argsFile = join(directory, 'args.json')
  const sessions = memorySessions()

  try {
    writeFileSync(script, [
      "import { writeFileSync } from 'node:fs'",
      'const args = process.argv.slice(2)',
      'writeFileSync(process.env.HERMES_FAKE_ARGS, JSON.stringify(args))',
      "const q = args[args.indexOf('-q') + 1]",
      "const r = args.indexOf('--resume')",
      'const resume = r >= 0 ? args[r + 1] : ""',
      "process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', model: '', session_id: '' }) + '\\n')",
      "process.stdout.write(JSON.stringify({ type: 'result', session_id: resume || 'local-smoke', exit_code: 0, text: `SMOKE ${q}`, tokens: { input: 1, output: 2, total: 3 } }) + '\\n')",
      '',
    ].join('\n'))

    const bridge = createHermesBridge({
      sessions,
      bin: process.execPath,
      binArgs: [script],
      cwd: directory,
      env: { ...process.env, HERMES_FAKE_ARGS: argsFile },
      timeoutMs: 10_000,
    })

    const result = await bridge.runCommand({ command: { name: 'version' }, agent: AGENT })
    assertEqual(result.text, 'SMOKE /version', 'the real spawn path parsed the result event')
    assertEqual(
      JSON.parse(readFileSync(argsFile, 'utf8')),
      ['chat', '-q', '/version', '--oneshot', '--format', 'stream-json'],
      'the exact headless argv crossed the real spawn boundary',
    )
    assertEqual(
      sessions.get('dsh-session-1', HERMES_PROVIDER).cliSessionId,
      'local-smoke',
      'the real result event supplied the session id',
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const tests = [
  ['exec command captures the session id', testExecCapturesSessionId],
  ['second command resumes the same id', testSecondCommandResumes],
  ['sendsPrompt command is flagged and bounded', testSendsPromptIsFlaggedAndBounded],
  ['token-spending command is budgeted', testSpendsTokensCommandIsBudgeted],
  ['unknown command fails closed without a spawn', testUnknownIsRejectedWithoutSpawn],
  ['the profile flag is passed and persisted', testProfileIsPersistedAndPassed],
  ['approve and deny are locally reachable', testApprovalsAreReachable],
  ['PTY and interactive driver paths', testPtyAndInteractivePaths],
  ['generic PTY runner is rejected before a session', testGenericPtyRunnerIsRejectedBeforeSession],
  ['preflight refuses before any session write', testPreflightRefusesBeforeSessionWrites],
  ['missing configured provider fails clearly', testMissingProviderFailsClearly],
  ['two commands for one session serialize', testCommandsForOneSessionSerialize],
  ['ensureSession is lazy, then the command captures the id', testEnsureSessionIsLazyThenCaptures],
  ['ensureSession create:true bootstraps eagerly', testEnsureSessionEagerCreation],
  ['default headless runner without an injected transport', testDefaultRunnerWithoutInjectedTransport],
  ['top-level wrappers use the injected C3 map', testTopLevelWrappersUseInjectedSessions],
  ['real spawn smoke with a fake hermes script', testRealSpawnSmokeWithFakeHermes],
  ['live scratch-home smoke with installed Hermes', testLiveScratchHomeSmoke],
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
  console.error(`\n${failed}/${tests.length} Hermes execution tests failed`)
  process.exit(1)
}
console.log('\ncommand-bridge hermes run PASS')
