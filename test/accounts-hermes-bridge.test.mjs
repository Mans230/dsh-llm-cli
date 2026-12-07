/**
 * WP39: Hermes bridge launch binding.
 *
 * A managed Hermes account launches with exactly one `-p <profile>` and the
 * same root `accountPaths` resolves for discovery. The shim/binArgs prefix is
 * emitted once. A legacy route keeps its inherited `HERMES_HOME` byte-for-byte
 * and is never silently redirected to a managed profile. A mapped session is
 * tied to its profile so another account cannot resume it.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { accountPaths } from '../src/accounts/paths.js'
import { resolveLaunchContext } from '../src/accounts/launch.js'
import {
  HERMES_PROVIDER,
  createHermesBridge,
} from '../src/command-bridge/providers/hermes.js'

const ROOT = mkdtempSync(join(tmpdir(), 'wp39-hermes-'))
after(() => rmSync(ROOT, { recursive: true, force: true }))

const CUSTOM_HOME = join(ROOT, 'custom-hermes-home')
const AGENT = { session: { id: 'dsh-hermes', header: { cwd: ROOT } } }

const hermesRow = {
  id: 'hermes:team',
  provider: 'hermes',
  label: 'Hermes team',
  authType: 'oauth',
  binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: 'abcdef', profile: 'team' },
}

function hermesContext({ baseEnv = {}, route = {} } = {}) {
  return resolveLaunchContext({
    provider: 'hermes',
    account: hermesRow,
    route,
    baseEnv,
  })
}

function memorySessions(seed) {
  const refs = new Map()
  if (seed) refs.set(`${seed.dshSessionId}:${seed.provider}`, { ...seed })
  return {
    get(dshSessionId, provider) {
      return refs.get(`${dshSessionId}:${provider}`)
    },
    set(ref) {
      refs.set(`${ref.dshSessionId}:${ref.provider}`, { ...ref })
    },
    remove(dshSessionId, provider) {
      refs.delete(`${dshSessionId}:${provider}`)
    },
  }
}

function jsonl(frames) {
  return `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`
}

function resultFrame(sessionId = 'local-team', text = 'Hermes Agent test') {
  return {
    type: 'result',
    session_id: sessionId,
    exit_code: 0,
    text,
    tokens: { input: 0, output: 0, total: 0 },
  }
}

function fakeHeadless() {
  const calls = []
  return {
    calls,
    async run(spec) {
      calls.push(spec)
      return {
        code: 0,
        stdout: jsonl([
          { type: 'system', subtype: 'init', model: '', session_id: '' },
          resultFrame(),
        ]),
        stderr: '',
      }
    },
  }
}

function fakeSpawn(spawnCalls, text = 'Hermes Agent test') {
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
      child.stdout.emit('data', jsonl([
        { type: 'system', subtype: 'init', model: '', session_id: '' },
        resultFrame('local-team', text),
      ]))
      child.stderr.emit('data', '')
      child.exitCode = 0
      child.emit('close', 0, null)
    })
    return child
  }
}

function countArg(args, flag) {
  return args.filter((arg) => arg === flag).length
}

test('a managed Hermes launch uses one -p before the verb and a managed env', async () => {
  const sessions = memorySessions()
  const headless = fakeHeadless()
  const bridge = createHermesBridge({
    sessions,
    headless,
    env: { HERMES_HOME: 'C:\\ambient\\hermes', HERMES_PROFILE: 'ambient', KEEP_ME: 'yes' },
    resolveLaunch: () => hermesContext({ baseEnv: { HERMES_HOME: 'C:\\ambient\\hermes', HERMES_PROFILE: 'ambient' } }),
  })

  await bridge.runCommand({
    provider: HERMES_PROVIDER,
    command: { name: 'version' },
    rawInput: '',
    agent: AGENT,
  })

  const call = headless.calls[0]
  assert.equal(countArg(call.args, '-p'), 1, 'exactly one profile flag')
  assert.equal(call.args[0], '-p', 'the profile precedes the verb')
  assert.equal(call.args[1], 'team', 'the selected named profile is used')
  assert.equal(call.args[2], 'chat', 'the profile precedes chat')
  assert.equal(call.env.HERMES_HOME, undefined, 'managed default root clears the ambient home')
  assert.equal(call.env.HERMES_PROFILE, undefined, 'managed launch clears the ambient profile selector')
  assert.equal(call.env.KEEP_ME, 'yes', 'unrelated env survives')

  const ref = sessions.get('dsh-hermes', HERMES_PROVIDER)
  assert.equal(ref.profile, 'team', 'the profile is persisted with the session')
})

test('a managed custom root matches accountPaths and sets HERMES_HOME once', async () => {
  const resolved = accountPaths({
    provider: HERMES_PROVIDER,
    account: hermesRow,
    mode: 'managed',
    route: { home: CUSTOM_HOME },
    env: {},
  })
  assert.equal(resolved.paths.home, CUSTOM_HOME, 'accountPaths resolves the trusted custom root')
  assert.equal(resolved.profile, 'team', 'accountPaths resolves the bound profile')
  assert.equal(
    resolved.paths.configFile,
    join(CUSTOM_HOME, 'profiles', 'team', 'config.yaml'),
    'discovery reads the profile config under that root',
  )

  const headless = fakeHeadless()
  const bridge = createHermesBridge({
    sessions: memorySessions(),
    headless,
    env: {},
    home: CUSTOM_HOME,
    resolveLaunch: () => hermesContext({ route: { home: CUSTOM_HOME } }),
  })
  await bridge.runCommand({
    provider: HERMES_PROVIDER,
    command: { name: 'version' },
    rawInput: '',
    agent: AGENT,
  })

  const call = headless.calls[0]
  assert.equal(countArg(call.args, '-p'), 1, 'the custom root does not duplicate the profile flag')
  assert.equal(call.env.HERMES_HOME, resolved.paths.home, 'launch and discovery use the same root')
})

test('a legacy Hermes launch keeps its inherited HERMES_HOME untouched', async () => {
  const legacyEnv = {
    HERMES_HOME: 'C:\\legacy\\hermes',
    HERMES_PROFILE: 'legacy',
    KEEP_ME: 'yes',
  }
  const legacyContext = resolveLaunchContext({
    provider: HERMES_PROVIDER,
    route: {},
    baseEnv: legacyEnv,
  })
  const headless = fakeHeadless()
  const bridge = createHermesBridge({
    sessions: memorySessions(),
    headless,
    env: legacyEnv,
    resolveLaunch: () => legacyContext,
  })
  await bridge.runCommand({
    provider: HERMES_PROVIDER,
    command: { name: 'version' },
    rawInput: '',
    agent: AGENT,
  })

  const call = headless.calls[0]
  assert.equal(call.env.HERMES_HOME, 'C:\\legacy\\hermes', 'legacy custom root is not cleared')
  assert.equal(call.env.HERMES_PROFILE, 'legacy', 'legacy selectors are preserved')
  assert.equal(call.env.KEEP_ME, 'yes', 'legacy env is otherwise unchanged')
  assert.equal(countArg(call.args, '-p'), 0, 'a root-only legacy launch gets no implicit profile')
})

test('the bin shim and -p are each emitted exactly once', async () => {
  const spawnCalls = []
  const bridge = createHermesBridge({
    sessions: memorySessions(),
    bin: 'hermes',
    binArgs: ['hermes-shim.mjs'],
    spawn: fakeSpawn(spawnCalls),
    env: {},
    home: CUSTOM_HOME,
    resolveLaunch: () => hermesContext({ route: { home: CUSTOM_HOME } }),
  })
  await bridge.runCommand({
    provider: HERMES_PROVIDER,
    command: { name: 'version' },
    rawInput: '',
    agent: AGENT,
  })

  const call = spawnCalls[0]
  assert.equal(call.args.filter((arg) => arg === 'hermes-shim.mjs').length, 1, 'the shim prefix is emitted once')
  assert.equal(call.args[0], 'hermes-shim.mjs', 'the shim precedes the CLI')
  assert.equal(countArg(call.args, '-p'), 1, 'the profile flag is emitted once')
  assert.equal(call.args[1], '-p', 'the profile follows the shim')
  assert.equal(call.args[2], 'team', 'the selected profile is used')
  assert.equal(call.args[3], 'chat', 'the verb follows the prefix')
  assert.equal(call.options.env.HERMES_HOME, CUSTOM_HOME, 'the custom root reaches the child')
})

test('a managed Hermes command persists the account binding', async () => {
  const sessions = memorySessions()
  const headless = fakeHeadless()
  const bridge = createHermesBridge({
    sessions,
    headless,
    env: {},
    resolveLaunch: () => hermesContext(),
  })

  await bridge.runCommand({
    provider: HERMES_PROVIDER,
    command: { name: 'version' },
    rawInput: '',
    agent: AGENT,
  })

  const ref = sessions.get('dsh-hermes', HERMES_PROVIDER)
  assert.equal(ref.profile, 'team', 'the profile is persisted')
  assert.equal(ref.accountBinding?.accountId, 'hermes:team', 'the command-first ref carries its account')
  assert.equal(ref.accountBinding?.proof, 'profile', 'the trusted proof is persisted')

  await bridge.runCommand({
    provider: HERMES_PROVIDER,
    command: { name: 'version' },
    rawInput: '',
    agent: AGENT,
  })
  const again = sessions.get('dsh-hermes', HERMES_PROVIDER)
  assert.equal(again.accountBinding?.accountId, 'hermes:team', 'the second command keeps the identity')
  assert.equal(again.cliSessionId, ref.cliSessionId, 'the second command resumes the same CLI session')
})

test('a mapped Hermes session refuses another profile before spawning', async () => {
  const sessions = memorySessions({
    dshSessionId: 'dsh-hermes',
    provider: HERMES_PROVIDER,
    cliSessionId: 'local-team',
    profile: 'team',
    cwd: ROOT,
    replayThroughSeq: -1,
    updatedAt: 1,
  })
  const headless = fakeHeadless()
  const bridge = createHermesBridge({
    sessions,
    headless,
    env: {},
    resolveLaunch: () => resolveLaunchContext({
      provider: HERMES_PROVIDER,
      account: {
        ...hermesRow,
        id: 'hermes:personal',
        binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '123456', profile: 'personal' },
      },
      baseEnv: {},
    }),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: HERMES_PROVIDER,
      command: { name: 'version' },
      rawInput: '',
      agent: AGENT,
    }),
    /belongs to profile "team"/,
  )
  assert.equal(headless.calls.length, 0, 'a mismatched profile never spawns Hermes')
})

test('a managed launch refuses a profile-less legacy ref instead of rebranding it', async () => {
  const sessions = memorySessions({
    dshSessionId: 'dsh-hermes',
    provider: HERMES_PROVIDER,
    cliSessionId: 'legacy-local',
    cwd: ROOT,
    replayThroughSeq: -1,
    updatedAt: 1,
  })
  const headless = fakeHeadless()
  const bridge = createHermesBridge({
    sessions,
    headless,
    env: {},
    resolveLaunch: () => hermesContext(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: HERMES_PROVIDER,
      command: { name: 'version' },
      rawInput: '',
      agent: AGENT,
    }),
    /has no profile|start a new conversation/,
  )
  assert.equal(headless.calls.length, 0, 'no managed process resumed the legacy session')
  const kept = sessions.get('dsh-hermes', HERMES_PROVIDER)
  assert.equal(kept.cliSessionId, 'legacy-local', 'the legacy session id is preserved')
  assert.equal(kept.profile, undefined, 'the legacy ref is never rebound to the managed profile')
})

test('a legacy launch still resumes a profile-less ref', async () => {
  const sessions = memorySessions({
    dshSessionId: 'dsh-hermes',
    provider: HERMES_PROVIDER,
    cliSessionId: 'legacy-local',
    cwd: ROOT,
    replayThroughSeq: -1,
    updatedAt: 1,
  })
  const headless = fakeHeadless()
  const bridge = createHermesBridge({
    sessions,
    headless,
    env: {},
    resolveLaunch: () => resolveLaunchContext({
      provider: HERMES_PROVIDER,
      route: {},
      baseEnv: {},
    }),
  })

  await bridge.runCommand({
    provider: HERMES_PROVIDER,
    command: { name: 'version' },
    rawInput: '',
    agent: AGENT,
  })

  assert.equal(headless.calls.length, 1, 'the legacy path resumes the ref')
  assert.equal(countArg(headless.calls[0].args, '-p'), 0, 'no managed profile flag is added')
})

test('a managed Hermes PTY command is refused before any spawn', async () => {
  const sessions = memorySessions()
  const ptyCalls = []
  const pty = {
    tui: true,
    async run(agent, spec) {
      ptyCalls.push({ agent, spec })
      return { text: 'must not run', needsInput: false, status: 'completed' }
    },
  }
  const headless = fakeHeadless()
  const bridge = createHermesBridge({
    sessions,
    headless,
    pty,
    terminalType: 'bash',
    env: { HERMES_HOME: 'C:\\ambient\\hermes' },
    resolveLaunch: () => hermesContext(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: HERMES_PROVIDER,
      command: { name: 'history' },
      rawInput: '',
      agent: AGENT,
    }),
    (error) => error.code === 'NOT_SUPPORTED'
      && /TUI-aware PTY runner/.test(error.message),
  )
  assert.equal(ptyCalls.length, 0, 'no managed PTY session was spawned')
  assert.equal(headless.calls.length, 0, 'no headless bootstrap ran')
  assert.equal(sessions.get('dsh-hermes', HERMES_PROVIDER), undefined,
    'no session ref was created for the refused command')
})
