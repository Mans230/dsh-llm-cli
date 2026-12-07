/**
 * WP38: OMP bridge/session launch binding.
 *
 * A managed OMP account contributes exactly one `--profile <name>` before the
 * CLI verb, a profile-scoped session directory/resume target, and the managed
 * environment (ambient `OMP_PROFILE` cleared). The profile is persisted with
 * the watermark so a process restart resumes the same store. A different
 * profile for the same logical session fails closed instead of reusing another
 * store's transcript. OMP's observed native account never becomes a credential
 * pin: no `--account` and no credential id ever reaches argv or the ref.
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveLaunchContext } from '../src/accounts/launch.js'
import {
  createOmpBridge,
  createOmpCatalogLoader,
} from '../src/command-bridge/providers/omp.js'
import {
  createOmpSessions,
  ompSessionDirectory,
} from '../src/command-bridge/providers/omp-session.js'

const ROOT = mkdtempSync(join(tmpdir(), 'wp38-omp-'))
after(() => rmSync(ROOT, { recursive: true, force: true }))

const BASE_ENV = Object.freeze({
  OMP_PROFILE: 'ambient-should-clear',
  KEEP_ME: 'yes',
})

const CATALOG = [
  { name: 'session', description: 'Show or configure the current session', source: 'builtin', execution: 'protocol' },
  { name: 'compact', description: 'Compact the conversation', source: 'builtin', execution: 'protocol' },
]

function ompAccount(profile, credentialId = 7) {
  return {
    id: `omp:${profile}`,
    provider: 'omp',
    label: `OMP ${profile}`,
    authType: 'oauth',
    binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId, profile },
  }
}

function ompContext(profile, { baseEnv = BASE_ENV, credentialId = 7 } = {}) {
  return resolveLaunchContext({
    provider: 'omp',
    account: ompAccount(profile, credentialId),
    baseEnv,
  })
}

function memoryMap(seed) {
  const refs = new Map()
  if (seed) refs.set(`${seed.dshSessionId}:omp`, { ...seed })
  return {
    get(dshSessionId, provider) {
      return refs.get(`${dshSessionId}:${provider}`)
    },
    set(ref) {
      refs.set(`${ref.dshSessionId}:${ref.provider}`, { ...ref })
    },
    load() {},
  }
}

function fakeChild() {
  const child = new EventEmitter()
  const writes = []
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdout.setEncoding = () => {}
  child.stderr.setEncoding = () => {}
  child.stdin = new EventEmitter()
  child.stdin.write = (line) => {
    writes.push(line)
    return true
  }
  child.stdin.end = () => {}
  child.pid = 4242
  child.exitCode = null
  child.kill = () => {}
  return { child, writes }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await tick()
  }
  throw new Error(`timed out waiting for ${label}`)
}

function message(entry, payload) {
  entry.child.stdout.emit('data', `${JSON.stringify(payload)}\n`)
}

function withDeadline(promise, ms = 2_000) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`did not settle in ${ms}ms`)), ms)
      timer.unref?.()
    }),
  ])
}

function createHarness({ profile, context, ref } = {}) {
  const children = []
  const bridge = createOmpBridge({
    catalog: CATALOG,
    spawn: (bin, args, spawnOptions) => {
      const fake = fakeChild()
      const entry = { ...fake, bin, args, spawnOptions }
      children.push(entry)
      return fake.child
    },
    killTree: () => {},
    sessionMap: memoryMap(ref),
    sessionDir: ROOT,
    env: BASE_ENV,
    timeoutMs: 500,
    turnTimeoutMs: 100,
    ...(profile ? { profile } : {}),
    ...(context
      ? { resolveLaunch: () => context }
      : {}),
  })
  return { bridge, children }
}

function argCount(args, flag) {
  return args.filter((arg) => arg === flag).length
}

test('a managed OMP launch emits --profile once before the verb and clears the ambient selector', async () => {
  const { bridge, children } = createHarness({ context: ompContext('work') })
  const pending = bridge.runCommand({
    provider: 'omp',
    command: { name: 'session' },
    rawInput: 'info',
    agent: { session: { id: 'dsh-a' } },
  })
  await waitFor(() => children.length === 1, 'the RPC child')

  const entry = children[0]
  assert.equal(argCount(entry.args, '--profile'), 1, 'the profile flag appears exactly once')
  assert.equal(argCount(entry.args, '-p'), 0, 'OMP never receives the Hermes short flag')
  assert.equal(entry.args[0], '--profile', 'the profile precedes every verb')
  assert.equal(entry.args[1], 'work', 'the selected profile is used')
  assert.equal(entry.args[2], '--mode', 'the profile precedes --mode')
  assert.equal(entry.args.includes('--account'), false, 'OMP is never pinned by an --account flag')
  assert.equal(entry.args.includes('7'), false, 'the credential id never becomes argv')
  assert.equal(entry.spawnOptions.env.OMP_PROFILE, undefined, 'the ambient profile selector is cleared')
  assert.equal(entry.spawnOptions.env.KEEP_ME, 'yes', 'unrelated env survives')

  const directory = entry.args[entry.args.indexOf('--session-dir') + 1]
  assert.ok(directory.endsWith(join('omp', 'work', 'dsh-a')), `profile-scoped session dir: ${directory}`)
  assert.equal(entry.args.includes('--resume'), false, 'a fresh session does not resume another store')

  message(entry, {
    type: 'response',
    id: 'run',
    command: 'get_session_stats',
    success: true,
    data: { sessionId: 'cli-work', userMessages: 1, assistantMessages: 1, totalMessages: 2 },
  })
  const result = await withDeadline(pending)
  assert.match(result.text, /Messages: user 1, assistant 1, total 2/)
})

test('a bound OMP session resumes in its profile directory and never leaks a credential pin', async () => {
  const { bridge, children } = createHarness({
    context: ompContext('work'),
    ref: {
      dshSessionId: 'dsh-bound',
      provider: 'omp',
      cliSessionId: 'cli-work',
      replayThroughSeq: -1,
      profile: 'work',
      updatedAt: 1,
    },
  })
  const pending = bridge.runCommand({
    provider: 'omp',
    command: { name: 'compact' },
    rawInput: '',
    agent: { session: { id: 'dsh-bound' } },
  })
  await waitFor(() => children.length === 1, 'the RPC child')
  const entry = children[0]
  assert.equal(entry.args[entry.args.indexOf('--resume') + 1], 'cli-work', 'the mapped id is resumed')
  assert.ok(
    entry.args[entry.args.indexOf('--session-dir') + 1].endsWith(join('omp', 'work', 'dsh-bound')),
    'the resume target is profile-scoped',
  )
  assert.equal(entry.args.includes('--account'), false, 'no account pin is passed')
  assert.equal(entry.args.some((arg) => arg === '7' || /credential/i.test(arg)), false, 'no native credential locator appears')

  message(entry, { type: 'response', id: 'run', command: 'compact', success: true, data: {} })
  await withDeadline(pending)
})

test('a different profile for the same OMP logical session fails closed before spawn', async () => {
  const { bridge, children } = createHarness({
    context: ompContext('personal'),
    ref: {
      dshSessionId: 'dsh-bound',
      provider: 'omp',
      cliSessionId: 'cli-work',
      replayThroughSeq: 3,
      profile: 'work',
      updatedAt: 1,
    },
  })
  await assert.rejects(
    () => bridge.runCommand({
      provider: 'omp',
      command: { name: 'compact' },
      rawInput: '',
      agent: { session: { id: 'dsh-bound' } },
    }),
    /belongs to profile "work"/,
  )
  assert.equal(children.length, 0, 'another profile is never silently resumed')
})

test('the OMP catalog loader takes the profile once and omits --account', async () => {
  const spawned = []
  const loader = createOmpCatalogLoader({
    bin: 'omp',
    profile: 'beta',
    spawn: (bin, args) => {
      spawned.push({ bin, args })
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.stdout.setEncoding = () => {}
      child.stderr.setEncoding = () => {}
      child.stdin = new EventEmitter()
      child.stdin.write = () => true
      child.stdin.end = () => {}
      child.pid = 11
      child.exitCode = null
      child.kill = () => {}
      setImmediate(() => {
        child.stdout.emit('data', `${JSON.stringify({ type: 'ready' })}\n`)
        child.stdout.emit('data', `${JSON.stringify({
          type: 'available_commands_update',
          data: { commands: CATALOG },
        })}\n`)
      })
      return child
    },
    killTree: () => {},
  })
  const catalog = await loader(new AbortController().signal)
  assert.equal(catalog.commands.length, 2, 'the catalog is parsed')
  assert.deepEqual(
    spawned[0].args,
    ['--profile', 'beta', '--mode', 'rpc', '--no-session'],
    'the profile precedes --mode exactly once and no session is opened',
  )
  assert.equal(spawned[0].args.includes('--account'), false, 'the catalog is never account-pinned')
})

test('session directories, resume ids and the watermark survive a restart and stay profile-scoped', () => {
  const file = join(ROOT, 'session-map.json')
  const sessionRoot = join(ROOT, 'sessions')
  const messages = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'answer' },
  ]

  const transport = createOmpSessions({ file, sessionRoot })
  const first = transport.plan('dsh-restart', messages, { profile: 'work' })
  assert.equal(first.newSession, true, 'a fresh profile starts a CLI session')
  assert.equal(first.resumeId, undefined, 'a fresh profile does not resume')
  assert.equal(first.sessionDir, ompSessionDirectory(sessionRoot, 'dsh-restart', 'work'), 'the directory is profile-scoped')
  mkdirSync(first.sessionDir, { recursive: true })
  writeFileSync(join(first.sessionDir, '2026_cli-work.jsonl'), '{"type":"session"}\n', 'utf8')

  transport.recordSession('dsh-restart', 'cli-work', 0, messages, { profile: 'work' })
  transport.commit('dsh-restart', 'cli-work', messages.length, messages, { profile: 'work' })

  // A new process instance reads the same durable map and transcript.
  const restarted = createOmpSessions({ file, sessionRoot })
  const resumed = restarted.plan('dsh-restart', messages, { profile: 'work' })
  assert.equal(resumed.newSession, false, 'the existing profile session is resumed')
  assert.equal(resumed.resumeId, 'cli-work', 'the mapped CLI id is restored after restart')
  assert.equal(resumed.skip, true, 'the watermark says nothing new must be sent')
  assert.equal(resumed.replayThroughSeq, messages.length, 'the watermark is persisted')

  const delta = restarted.plan(
    'dsh-restart',
    [...messages, { role: 'user', content: 'third' }],
    { profile: 'work', bindingKey: 'binding-work' },
  )
  assert.equal(delta.resumeId, 'cli-work', 'later turns still resume the same profile session')
  assert.equal(delta.replayThroughSeq, messages.length, 'the watermark bounds the replay')
  assert.deepEqual(delta.messages, [{ role: 'user', content: 'third' }], 'only the delta is sent')

  assert.throws(
    () => restarted.plan('dsh-restart', messages, { profile: 'personal' }),
    /belongs to profile "work"/,
    'the same logical session cannot switch stores',
  )

  const persisted = JSON.parse(readFileSync(file, 'utf8'))
  const ref = persisted.sessions.find((entry) => entry.dshSessionId === 'dsh-restart')
  assert.equal(ref.profile, 'work', 'only the profile binding is persisted')
  assert.equal(Object.hasOwn(ref, 'credentialId'), false, 'an observed native credential is not a pin')
  assert.equal(Object.hasOwn(ref, 'accountBinding'), false, 'no unleased account binding is written')
})
