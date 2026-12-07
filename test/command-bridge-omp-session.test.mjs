/**
 * OMP shared session and turn adapter.
 *
 * A local stub stands in for `omp`: it records its argv and the prompt it read
 * on stdin, emits the leading `session` event, and writes the session-file
 * shape the probe observed (`<iso>_<id>.jsonl` directly in `--session-dir`).
 * No account, network or real CLI is used.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { mount, drain, textOf } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { ompSessionDirectory } from '../src/command-bridge/providers/omp-session.js'

const root = join(tmpdir(), `dsh-llm-cli-omp-session-${process.pid}`)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

const STUB_SOURCE = `import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const startedAt = Date.now()
const argv = process.argv.slice(2)
if (argv[0] === 'models') {
  console.log(JSON.stringify({ models: [{ selector: 'nous/deepseek/x' }] }))
  process.exit(0)
}
let input = ''
let done = false
const finish = () => {
  if (done) return
  done = true
  const dir = argv[argv.indexOf('--session-dir') + 1]
  mkdirSync(dir, { recursive: true })
  const probeFile = join(dir, '_probe.jsonl')
  const record = () => appendFileSync(probeFile, JSON.stringify({ argv, input, startedAt, finishedAt: Date.now() }) + '\\n')
  const resumeIndex = argv.indexOf('--resume')
  const mismatched = resumeIndex >= 0 && existsSync(join(dir, '_mismatch'))
  let id
  if (mismatched) {
    id = 'cli-mismatch'
  } else if (resumeIndex >= 0) {
    id = argv[resumeIndex + 1]
  } else {
    const counterFile = join(dir, '_counter')
    const next = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) + 1 : 1
    writeFileSync(counterFile, String(next))
    id = 'cli-' + next
  }
  console.log(JSON.stringify({ type: 'session', version: 3, id }))
  writeFileSync(join(dir, '2026-01-01T00-00-00-000Z_' + id + '.jsonl'), JSON.stringify({ type: 'message', message: { role: 'user', content: input } }) + '\\n')
  if (mismatched) {
    record()
    return
  }
  if (existsSync(join(dir, '_fail'))) {
    rmSync(join(dir, '_fail'), { force: true })
    record()
    console.log(JSON.stringify({ type: 'error', message: 'stub turn failed after writing the user message' }))
    process.exitCode = 1
    return
  }
  const emit = () => {
    record()
    console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'OMP-OK' } }))
    console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 1, output: 1 } } }))
    console.log(JSON.stringify({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop' } }))
  }
  if (existsSync(join(dir, '_slow'))) setTimeout(emit, 500)
  else emit()
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', finish)
process.stdin.on('close', finish)
setTimeout(finish, 400).unref?.()
`

function wrapperFor(stubName) {
  if (process.platform !== 'win32') {
    const file = join(root, `${stubName.replace(/\.mjs$/, '')}.sh`)
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${join(root, stubName)}" "$@"\n`, 'utf8')
    chmodSync(file, 0o755)
    return file
  }
  const file = join(root, `${stubName.replace(/\.mjs$/, '')}.cmd`)
  writeFileSync(file, `@echo off\r\n"${process.execPath}" "%~dp0${stubName}" %*\r\n`, 'utf8')
  return file
}

function mountOmp(label) {
  const stubName = `${label}-stub.mjs`
  const stub = join(root, stubName)
  writeFileSync(stub, STUB_SOURCE, 'utf8')
  const sessionRoot = join(root, label, 'sessions')
  const mapFile = join(root, label, 'sessions.json')
  mkdirSync(join(root, label), { recursive: true })
  const sessions = {
    get: () => ({ header: { cwd: root } }),
  }
  const mounted = mount({
    sessionDir: sessionRoot,
    sessionMapFile: mapFile,
    providers: {
      grok: false,
      codex: false,
      opencode: false,
      hermes: false,
      omp: {
        bin: wrapperFor(stubName),
        modelInfoArgs: [stub, 'models'],
      },
    },
  }, { sessions })
  return { ...mounted, sessionRoot, mapFile }
}

const sessionDirFor = (h, dshSessionId) => join(h.sessionRoot, 'omp', dshSessionId)

function probes(dir) {
  const file = join(dir, '_probe.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
}

const lastProbe = (dir) => {
  const all = probes(dir)
  return all[all.length - 1]
}

/** Probe files are written by the stub child; allow a bounded flush window. */
async function waitForProbes(dir, count, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  let all = probes(dir)
  while (all.length < count && Date.now() < deadline) {
    await delay(10)
    all = probes(dir)
  }
  return all
}

function readMap(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

const message = (role, text) => ({ role, content: text })
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const mapRef = (file, dshSessionId) => {
  const map = readMap(file)
  return (map.sessions ?? []).find((entry) => entry.dshSessionId === dshSessionId && entry.provider === 'omp')
}

const turn = (sessionId, messages) => ({
  provider: 'omp',
  model: 'nous/deepseek/x',
  sessionId,
  messages,
})

test('first turn creates a session dir, captures the CLI id and persists the map', async () => {
  const h = mountOmp('first')
  const dir = sessionDirFor(h, 'dsh-first')
  const result = await drain(h.adapter, turn('dsh-first', [message('user', 'FIRST-TURN-MARKER')]))
  assertEqual(result.error, null, 'the first turn succeeds')
  assertEqual(textOf(result), 'OMP-OK', 'the stub answer is streamed')

  const probe = lastProbe(dir)
  assert(probe, 'the stub recorded its argv')
  assert(probe.argv.includes('--session-dir'), 'the turn passes --session-dir')
  assertEqual(probe.argv[probe.argv.indexOf('--session-dir') + 1], dir, 'the session dir is per DSH session')
  assert(!probe.argv.includes('--resume'), 'a new session is not resumed')
  assertMatch(probe.input, /FIRST-TURN-MARKER/, 'a new session receives the full transcript')

  const ref = readMap(h.mapFile).sessions.find((entry) => entry.dshSessionId === 'dsh-first' && entry.provider === 'omp')
  assert(ref, 'the mapping is persisted')
  assertEqual(ref.cliSessionId, 'cli-1', 'the session event id is captured')
  assertEqual(ref.replayThroughSeq, 1, 'the watermark advances to the sent transcript length')
})

test('second turn resumes the session and sends only the new message', async () => {
  const h = mountOmp('resume')
  const dir = sessionDirFor(h, 'dsh-resume')
  const first = [message('user', 'FIRST-TURN-MARKER')]
  assertEqual((await drain(h.adapter, turn('dsh-resume', first))).error, null, 'seed turn succeeds')

  const second = [message('user', 'FIRST-TURN-MARKER'), message('assistant', 'OLD-ANSWER'), message('user', 'SECOND-TURN-MARKER')]
  const result = await drain(h.adapter, turn('dsh-resume', second))
  assertEqual(result.error, null, 'the resumed turn succeeds')

  const probe = lastProbe(dir)
  assert(probe.argv.includes('--resume'), 'the turn resumes the mapped session')
  assertEqual(probe.argv[probe.argv.indexOf('--resume') + 1], 'cli-1', 'the persisted id is resumed')
  assertMatch(probe.input, /SECOND-TURN-MARKER/, 'the new user message is sent')
  assert(!probe.input.includes('FIRST-TURN-MARKER'), 'the replayed user message is not sent again')
  assert(!probe.input.includes('OLD-ANSWER'), 'the assistant reply the CLI already recorded is not sent again')

  const ref = readMap(h.mapFile).sessions.find((entry) => entry.dshSessionId === 'dsh-resume')
  assertEqual(ref.replayThroughSeq, 3, 'the watermark advances after a successful turn')
})

test('a watermark ahead of the transcript starts a new CLI session', async () => {
  const h = mountOmp('watermark')
  const dir = sessionDirFor(h, 'dsh-watermark')
  const seed = [message('user', 'FIRST-TURN-MARKER')]
  assertEqual((await drain(h.adapter, turn('dsh-watermark', seed))).error, null, 'seed turn succeeds')

  const stored = readMap(h.mapFile)
  stored.sessions[0].replayThroughSeq = 99
  writeFileSync(h.mapFile, JSON.stringify(stored, null, 2))

  const result = await drain(h.adapter, turn('dsh-watermark', [message('user', 'FIRST-TURN-MARKER'), message('user', 'REPLAY-MARKER')]))
  assertEqual(result.error, null, 'the full replay succeeds')
  const probe = lastProbe(dir)
  assert(!probe.argv.includes('--resume'), 'a rewound watermark does not resume the old session')
  assertMatch(probe.input, /FIRST-TURN-MARKER/, 'a full replay includes the earlier message')
  assertMatch(probe.input, /REPLAY-MARKER/, 'a full replay includes the current message')

  const ref = readMap(h.mapFile).sessions.find((entry) => entry.dshSessionId === 'dsh-watermark')
  assertEqual(ref.cliSessionId, 'cli-2', 'the replay uses a new CLI session')
  assertEqual(ref.replayThroughSeq, 2, 'the watermark is restored to the transcript length')
})

test('a compaction/branch reset forces a full replay into a new CLI session', async () => {
  const h = mountOmp('reset')
  const dir = sessionDirFor(h, 'dsh-reset')
  const seed = [message('user', 'FIRST-TURN-MARKER')]
  assertEqual((await drain(h.adapter, turn('dsh-reset', seed))).error, null, 'seed turn succeeds')

  h.adapter.ompSessions.reset('dsh-reset')

  const result = await drain(h.adapter, turn('dsh-reset', [message('user', 'FIRST-TURN-MARKER'), message('user', 'RESET-MARKER')]))
  assertEqual(result.error, null, 'the reset turn succeeds')
  const probe = lastProbe(dir)
  assert(!probe.argv.includes('--resume'), 'a reset does not resume the old session')
  assertMatch(probe.input, /FIRST-TURN-MARKER/, 'a reset replays the full transcript')
  const ref = readMap(h.mapFile).sessions.find((entry) => entry.dshSessionId === 'dsh-reset')
  assertEqual(ref.cliSessionId, 'cli-2', 'the reset opens a new CLI session')
})

test('rewritten history with the same length starts a new CLI session', async () => {
  const h = mountOmp('identity')
  const dir = sessionDirFor(h, 'dsh-identity')
  assertEqual((await drain(h.adapter, turn('dsh-identity', [message('user', 'ORIGINAL-MARKER')]))).error, null, 'seed turn succeeds')

  const result = await drain(h.adapter, turn('dsh-identity', [
    message('user', 'REWRITTEN-MARKER'),
    message('user', 'IDENTITY-SECOND-MARKER'),
  ]))
  assertEqual(result.error, null, 'the rewritten history turn succeeds')
  const probe = lastProbe(dir)
  assert(!probe.argv.includes('--resume'), 'rewritten history does not resume the old session')
  assertMatch(probe.input, /REWRITTEN-MARKER/, 'the replay uses the compacted transcript')
  assert(!probe.input.includes('ORIGINAL-MARKER'), 'the old content is not appended to the CLI history')
  assertEqual(mapRef(h.mapFile, 'dsh-identity').cliSessionId, 'cli-2', 'a new CLI session is recorded')
})

test('a session without a usable mapped id starts a new session and full replay', async () => {
  const h = mountOmp('expired')
  // An entry left by an old/expired session carries no resumable id.
  writeFileSync(h.mapFile, JSON.stringify({
    version: 1,
    sessions: [{
      dshSessionId: 'dsh-expired',
      provider: 'omp',
      cliSessionId: '',
      replayThroughSeq: 1,
      updatedAt: 1,
    }],
  }, null, 2))

  const dir = sessionDirFor(h, 'dsh-expired')
  const result = await drain(h.adapter, turn('dsh-expired', [
    message('user', 'FIRST-TURN-MARKER'),
    message('user', 'EXPIRED-MARKER'),
  ]))
  assertEqual(result.error, null, 'an expired session is replaced rather than failing')
  const probe = lastProbe(dir)
  assert(!probe.argv.includes('--resume'), 'an unusable mapped id is not resumed')
  assertMatch(probe.input, /FIRST-TURN-MARKER/, 'the replacement session gets the full transcript')
  assertMatch(probe.input, /EXPIRED-MARKER/, 'the replacement session gets the current message')

  const ref = readMap(h.mapFile).sessions.find((entry) => entry.dshSessionId === 'dsh-expired')
  assertEqual(ref.cliSessionId, 'cli-1', 'the replacement session id is captured')
  assertEqual(ref.replayThroughSeq, 2, 'the replacement watermark matches the transcript')
})

test('an empty delta is refused instead of spawning a redundant turn', async () => {
  const h = mountOmp('empty')
  const dir = sessionDirFor(h, 'dsh-empty')
  const messages = [message('user', 'ONLY-TURN-MARKER')]
  assertEqual((await drain(h.adapter, turn('dsh-empty', messages))).error, null, 'seed turn succeeds')
  const before = probes(dir).length

  const again = await drain(h.adapter, turn('dsh-empty', messages))
  assertMatch(again.error ?? '', /no new conversation messages/i, 'an empty delta reports a clear failure')
  assertEqual(probes(dir).length, before, 'no second OMP spawn happens')
})

test('the first session event is persisted before the turn commits', async () => {
  const h = mountOmp('early')
  const dir = sessionDirFor(h, 'dsh-early')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '_slow'), '')
  const controller = new AbortController()
  const run = drain(h.adapter, {
    ...turn('dsh-early', [message('user', 'EARLY-MARKER')]),
    signal: controller.signal,
  })
  let ref
  for (let attempt = 0; attempt < 60 && !ref; attempt += 1) {
    await delay(20)
    try {
      ref = mapRef(h.mapFile, 'dsh-early')
    } catch {
      ref = undefined
    }
  }
  assert(ref, 'the session event is persisted while the turn is still running')
  assertEqual(ref.cliSessionId, 'cli-1', 'the first session event names the CLI session')
  assertEqual(ref.replayThroughSeq, -1, 'commit has not advanced the watermark yet')
  controller.abort()
  await run
})

test('a resumed id that OMP changes is retried once as a new session', async () => {
  const h = mountOmp('mismatch')
  const dir = sessionDirFor(h, 'dsh-mismatch')
  const seed = [message('user', 'FIRST-TURN-MARKER')]
  assertEqual((await drain(h.adapter, turn('dsh-mismatch', seed))).error, null, 'seed turn succeeds')
  writeFileSync(join(dir, '_mismatch'), '')

  const result = await drain(h.adapter, turn('dsh-mismatch', [
    message('user', 'FIRST-TURN-MARKER'),
    message('user', 'MISMATCH-SECOND-MARKER'),
  ]))
  assertEqual(result.error, null, 'the mismatch is retried instead of failing the turn')
  const all = await waitForProbes(dir, 3, 5_000)
  if (all.length >= 3) {
    const retried = all[all.length - 1]
    assert(!retried.argv.includes('--resume'), 'the retry does not pass --resume')
    assertMatch(retried.input, /FIRST-TURN-MARKER/, 'the retry replays the full transcript')
    assertMatch(retried.input, /MISMATCH-SECOND-MARKER/, 'the retry includes the current message')
  }
  // The retry transcript is the durable proof, independent of probe-file flush
  // timing on slow runners.
  const transcript = readFileSync(join(dir, '2026-01-01T00-00-00-000Z_cli-2.jsonl'), 'utf8')
  assertMatch(transcript, /FIRST-TURN-MARKER/, 'the retry transcript replays the full conversation')
  assertMatch(transcript, /MISMATCH-SECOND-MARKER/, 'the retry transcript includes the current message')

  const ref = mapRef(h.mapFile, 'dsh-mismatch')
  assertEqual(ref.cliSessionId, 'cli-2', 'the retry records the new session id')
  assertEqual(ref.replayThroughSeq, 2, 'the retry commits the full transcript watermark')
})

test('a deleted transcript clears the mapping and starts a new session', async () => {
  const h = mountOmp('deleted')
  const dir = sessionDirFor(h, 'dsh-deleted')
  const seed = [message('user', 'FIRST-TURN-MARKER')]
  assertEqual((await drain(h.adapter, turn('dsh-deleted', seed))).error, null, 'seed turn succeeds')
  rmSync(join(dir, '2026-01-01T00-00-00-000Z_cli-1.jsonl'), { force: true })

  const result = await drain(h.adapter, turn('dsh-deleted', [
    message('user', 'FIRST-TURN-MARKER'),
    message('user', 'DELETED-SECOND-MARKER'),
  ]))
  assertEqual(result.error, null, 'a deleted transcript does not break the DSH session')
  const probe = lastProbe(dir)
  assert(!probe.argv.includes('--resume'), 'the deleted session is not resumed')
  assertMatch(probe.input, /FIRST-TURN-MARKER/, 'the replacement session replays the transcript')
  assertMatch(probe.input, /DELETED-SECOND-MARKER/, 'the replacement session gets the new message')
  assertEqual(mapRef(h.mapFile, 'dsh-deleted').cliSessionId, 'cli-2', 'a new session id is recorded')
})

test('a failed turn drops the partial session so a retry does not duplicate it', async () => {
  const h = mountOmp('failed')
  const dir = sessionDirFor(h, 'dsh-failed')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '_fail'), '')
  const messages = [message('user', 'FAILED-TURN-MARKER')]

  const failed = await drain(h.adapter, turn('dsh-failed', messages))
  assert(failed.error, 'the first attempt reports the failure')
  assertEqual(mapRef(h.mapFile, 'dsh-failed'), undefined, 'the failed session mapping is dropped')

  const retry = await drain(h.adapter, turn('dsh-failed', messages))
  assertEqual(retry.error, null, 'the retry succeeds')
  const probe = lastProbe(dir)
  assert(!probe.argv.includes('--resume'), 'the retry starts a new CLI session')
  assertMatch(probe.input, /FAILED-TURN-MARKER/, 'the retry replays the failed user turn')
  const ref = mapRef(h.mapFile, 'dsh-failed')
  assertEqual(ref.cliSessionId, 'cli-2', 'the retry records a fresh session id')
  assertEqual(ref.replayThroughSeq, 1, 'the retry commits its transcript')
})

test('two turns for one DSH session do not interleave', async () => {
  const h = mountOmp('mutex')
  const dir = sessionDirFor(h, 'dsh-mutex')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '_slow'), '')

  const first = drain(h.adapter, turn('dsh-mutex', [message('user', 'MUTEX-FIRST-MARKER')]))
  const second = drain(h.adapter, turn('dsh-mutex', [
    message('user', 'MUTEX-FIRST-MARKER'),
    message('user', 'MUTEX-SECOND-MARKER'),
  ]))
  const [one, two] = await Promise.all([first, second])
  assertEqual(one.error, null, 'the first concurrent turn succeeds')
  assertEqual(two.error, null, 'the second concurrent turn succeeds')

  const ordered = probes(dir).sort((a, b) => a.startedAt - b.startedAt)
  assertEqual(ordered.length, 2, 'both turns reached the stub')
  assert(
    ordered[1].startedAt >= ordered[0].finishedAt,
    'the second CLI process starts only after the first turn finishes',
  )
  assertMatch(ordered[0].input, /MUTEX-FIRST-MARKER/, 'the first turn sends the first message')
  assertMatch(ordered[1].input, /MUTEX-SECOND-MARKER/, 'the second turn sends only its new message')
  assert(!ordered[1].input.includes('MUTEX-FIRST-MARKER'), 'the second turn resumes instead of replaying')
})

test('session ids reject Windows devices, ADS streams and trailing dots', () => {
  for (const id of ['CON', 'nul', 'COM1.txt', 'print:stream', 'name.', 'name ', 'a/b', '..']) {
    let threw = false
    try {
      ompSessionDirectory(root, id)
    } catch {
      threw = true
    }
    assert(threw, `session id ${JSON.stringify(id)} is rejected`)
  }
  assertEqual(ompSessionDirectory(root, 'dsh-safe'), join(root, 'omp', 'dsh-safe'), 'a normal id resolves under the session root')
})

test('the OMP turn route no longer passes --no-session', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert(!source.includes("'--mode', 'json', '--no-session'"), 'the turn adapter creates or resumes a shared session instead')
  assert(source.includes('execution.ompSession?.sessionDir'), 'the turn route passes the shared session directory')
  assert(source.includes('execution.ompSession?.resumeId'), 'the turn route can resume the mapped session')
})

after(() => rmSync(root, { recursive: true, force: true }))
