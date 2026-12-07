/**
 * Codex durable continuation under the selected account home (WP32).
 *
 * The durable Codex thread must never be resumed in a different credential
 * home than the one that created it. These tests drive the pure thread adapter
 * with a real on-disk C3 session map, a fake thread creator and no Codex
 * process:
 *
 * - `ensureThread` persists exactly the four-field binding with the thread and
 *   survives a restart over the same map;
 * - `plan`/`commit`/`recordSession` accept the same identity and fail closed on
 *   a mismatch instead of resuming another home's thread;
 * - an old conversation with no binding is not silently attached to a managed
 *   selection, while the untouched legacy path keeps its watermark behavior;
 * - a command-created thread is resumed by the next turn (no wasted thread);
 * - `taint` removes only the ref that belongs to the caller's identity.
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createCodexSessions } from '../src/command-bridge/providers/codex-session.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const root = mkdtempSync(join(tmpdir(), 'dsh-accounts-codex-continuation-'))
const model = 'gpt-6.1-sol'
let fileCounter = 0

const nextFile = (name) => join(root, `${name}-${++fileCounter}.json`)
const message = (role, content) => ({ role, content })

const binding = (overrides = {}) => ({
  accountId: 'codex:alpha',
  bindingKey: 'sha256-alpha',
  generation: 3,
  proof: 'home',
  ...overrides,
})

const other = binding({
  accountId: 'codex:beta',
  bindingKey: 'sha256-beta',
})

function readMap(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function mapRef(file, dshSessionId) {
  return (readMap(file).sessions ?? [])
    .find((entry) => entry.dshSessionId === dshSessionId && entry.provider === 'codex')
}

function writeMap(file, refs) {
  writeFileSync(file, `${JSON.stringify({ version: 1, sessions: refs }, null, 2)}\n`)
}

function threadCreator(threadId = 'thr-a') {
  const calls = []
  const startThread = async ({ model: pinned, cwd, signal, binding: requested } = {}) => {
    calls.push({ model: pinned, cwd, signal, binding: requested })
    return { threadId, cwd, model: pinned ?? model }
  }
  startThread.calls = calls
  return startThread
}

async function rejects(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('assertion failed: expected the promise to reject')
}

test('ensureThread persists the binding with the thread and survives restart', async () => {
  const file = nextFile('restart')
  const first = createCodexSessions({ file, startThread: threadCreator('thr-a') })

  const created = await first.ensureThread({
    provider: 'codex',
    dshSessionId: 'dsh-restart',
    cwd: root,
    binding: binding(),
    signal: new AbortController().signal,
  })
  assertEqual(created.threadId, 'thr-a', 'the creator thread id is returned')

  const persisted = mapRef(file, 'dsh-restart')
  assert(persisted, 'the thread ref is persisted')
  assertEqual(persisted.accountBinding, binding(), 'the four-field binding is persisted')
  assertEqual(persisted.replayThroughSeq, -1, 'a command-created thread keeps its legacy watermark')
  assertEqual(persisted.commandCreated, true, 'the command-created thread is marked resumable')

  // A new adapter over the same file (host restart) must reuse the thread only
  // for the same identity.
  const restart = createCodexSessions({
    file,
    startThread: async () => {
      throw new Error('restart must not create another thread')
    },
  })
  const reused = await restart.ensureThread({
    provider: 'codex',
    dshSessionId: 'dsh-restart',
    cwd: root,
    binding: binding(),
    signal: new AbortController().signal,
  })
  assertEqual(reused.threadId, 'thr-a', 'the persisted thread survives a restart')

  const error = await rejects(restart.ensureThread({
    provider: 'codex',
    dshSessionId: 'dsh-restart',
    cwd: root,
    binding: other,
    signal: new AbortController().signal,
  }))
  assertMatch(error.message, /different account|another account/i,
    'a different binding cannot resume the thread')
  assertEqual(mapRef(file, 'dsh-restart').cliSessionId, 'thr-a', 'the refused resume keeps the mapping')
})

test('plan resumes the same home, replays a command-created thread, and refuses a mismatch', async () => {
  const file = nextFile('plan')
  const sessions = createCodexSessions({ file, startThread: threadCreator('thr-a') })
  await sessions.ensureThread({
    provider: 'codex',
    dshSessionId: 'dsh-plan',
    cwd: root,
    binding: binding(),
    signal: new AbortController().signal,
  })

  const messages = [message('user', 'COMMAND-FIRST-MARKER')]
  const planned = sessions.plan('dsh-plan', messages, root, model, binding())
  assertEqual(planned.resumeId, 'thr-a', 'the command-created thread is resumed')
  assertEqual(planned.newThread, false, 'the command-created thread is not replaced')
  assertEqual(planned.fullReplay, true, 'the new turn replays the whole DSH transcript')
  assertEqual(planned.messages, messages, 'the whole transcript travels in the prompt')
  assertEqual(planned.skip, false, 'a real new turn is not skipped')

  const error = await rejects(Promise.resolve().then(() =>
    sessions.plan('dsh-plan', messages, root, model, other)))
  assertMatch(error.message, /different account|another account/i,
    'a new selection cannot resume another home thread')
  assertEqual(mapRef(file, 'dsh-plan').cliSessionId, 'thr-a', 'the refused plan leaves the ref intact')
})

test('an old unbound conversation refuses a managed selection but stays legacy without one', async () => {
  const file = nextFile('legacy')
  writeMap(file, [{
    dshSessionId: 'dsh-legacy',
    provider: 'codex',
    cliSessionId: 'thr-legacy',
    cwd: root,
    model,
    replayThroughSeq: 1,
    updatedAt: 1,
  }])
  const sessions = createCodexSessions({ file, startThread: threadCreator('thr-new') })

  const error = await rejects(Promise.resolve().then(() =>
    sessions.plan('dsh-legacy', [message('user', 'ONE')], root, model, binding())))
  assertMatch(error.message, /start a new conversation/i,
    'an old conversation is not attached to a managed home')

  // The untouched legacy path keeps resuming and keeps its watermark.
  const messages = [message('user', 'ONE'), message('user', 'TWO')]
  const planned = sessions.plan('dsh-legacy', messages, root, model)
  assertEqual(planned.resumeId, 'thr-legacy', 'legacy still resumes its own thread')
  assertEqual(planned.replayThroughSeq, 1, 'legacy keeps the existing watermark')
  assertEqual(planned.fullReplay, false, 'legacy keeps delta replay')
  assertEqual(mapRef(file, 'dsh-legacy').accountBinding, undefined,
    'planning does not invent a binding')

  await sessions.commit('dsh-legacy', 'thr-legacy', 2, messages, root, model)
  const committed = mapRef(file, 'dsh-legacy')
  assertEqual(committed.replayThroughSeq, 2, 'the legacy watermark advances as before')
  assertEqual(committed.accountBinding, undefined, 'a legacy commit never writes a binding')
})

test('commit and recordSession refuse to cross a home boundary', async () => {
  const file = nextFile('commit')
  const sessions = createCodexSessions({ file, startThread: threadCreator('thr-a') })
  await sessions.ensureThread({
    provider: 'codex',
    dshSessionId: 'dsh-commit',
    cwd: root,
    binding: binding(),
    signal: new AbortController().signal,
  })

  const messages = [message('user', 'COMMIT-MARKER')]
  const error = await rejects(Promise.resolve().then(() => sessions.commit(
    'dsh-commit', 'thr-a', 1, messages, root, model, other,
  )))
  assertMatch(error.message, /different account|another account/i,
    'commit cannot overwrite a different binding')
  assertEqual(mapRef(file, 'dsh-commit').replayThroughSeq, -1,
    'the refused commit does not advance the watermark')

  await sessions.commit('dsh-commit', 'thr-a', 1, messages, root, model, binding())
  const committed = mapRef(file, 'dsh-commit')
  assertEqual(committed.replayThroughSeq, 1, 'the matching commit advances the watermark')
  assertEqual(committed.accountBinding, binding(), 'the binding survives the commit')

  const recordError = await rejects(Promise.resolve().then(() => sessions.recordSession(
    'dsh-commit', 'thr-a', 2, messages, root, model, other,
  )))
  assertMatch(recordError.message, /different account|another account/i,
    'recordSession cannot cross a home boundary')
})

test('skip only applies inside the bound home', async () => {
  const file = nextFile('skip')
  const sessions = createCodexSessions({ file, startThread: threadCreator('thr-a') })
  await sessions.ensureThread({
    provider: 'codex',
    dshSessionId: 'dsh-skip',
    cwd: root,
    binding: binding(),
    signal: new AbortController().signal,
  })
  const messages = [message('user', 'SKIP-MARKER')]
  await sessions.commit('dsh-skip', 'thr-a', 1, messages, root, model, binding())

  const skipped = sessions.plan('dsh-skip', messages, root, model, binding())
  assertEqual(skipped.skip, true, 'a fully-owned transcript is skipped')
  assertEqual(skipped.messages, [], 'nothing is sent again')

  const error = await rejects(Promise.resolve().then(() =>
    sessions.plan('dsh-skip', messages, root, model, other)))
  assertMatch(error.message, /different account|another account/i,
    'a mismatch is refused before a skip can be claimed')
})

test('a failed thread creation drops its binding-only ref', async () => {
  const file = nextFile('failed-ensure')
  const sessions = createCodexSessions({
    file,
    startThread: async () => {
      throw new Error('thread creator failed')
    },
  })
  // The plan-point commit can leave a binding-only ref before a thread exists.
  await sessions.map.commit({
    dshSessionId: 'dsh-failed-ensure',
    provider: 'codex',
    accountBinding: binding(),
  }, { accountBinding: binding() })
  assert(mapRef(file, 'dsh-failed-ensure'), 'the binding-only ref exists before the spawn')

  const error = await rejects(sessions.ensureThread({
    provider: 'codex',
    dshSessionId: 'dsh-failed-ensure',
    cwd: root,
    binding: binding(),
    signal: new AbortController().signal,
  }))
  assertMatch(error.message, /thread creator failed/i, 'the creation failure is surfaced')
  assertEqual(mapRef(file, 'dsh-failed-ensure'), undefined,
    'a failed spawn does not leave a binding-only ref behind')
})

test('taint removes only the matching ref', async () => {
  const file = nextFile('taint')
  const sessions = createCodexSessions({ file, startThread: threadCreator('thr-a') })
  await sessions.ensureThread({
    provider: 'codex',
    dshSessionId: 'dsh-taint',
    cwd: root,
    binding: binding(),
    signal: new AbortController().signal,
  })

  sessions.taint('dsh-taint', { cliSessionId: 'thr-other', binding: binding() })
  assert(mapRef(file, 'dsh-taint'), 'a different thread id does not taint the ref')

  sessions.taint('dsh-taint', { binding: other })
  assert(mapRef(file, 'dsh-taint'), 'a different binding does not taint the ref')

  sessions.taint('dsh-taint', { cliSessionId: 'thr-a', binding: binding() })
  assertEqual(mapRef(file, 'dsh-taint'), undefined, 'the matching ref is tainted')
})

after(() => {
  if (existsSync(root)) rmSync(root, { recursive: true, force: true })
})
