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

const root = join(tmpdir(), `dsh-llm-cli-omp-session-${process.pid}`)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

const STUB_SOURCE = `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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
  const resumeIndex = argv.indexOf('--resume')
  let id
  if (resumeIndex >= 0) {
    id = argv[resumeIndex + 1]
  } else {
    const counterFile = join(dir, '_counter')
    const next = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) + 1 : 1
    writeFileSync(counterFile, String(next))
    id = 'cli-' + next
  }
  appendFileSync(join(dir, '_probe.jsonl'), JSON.stringify({ argv, input }) + '\\n')
  console.log(JSON.stringify({ type: 'session', version: 3, id }))
  writeFileSync(join(dir, '2026-01-01T00-00-00-000Z_' + id + '.jsonl'), JSON.stringify({ type: 'message', message: { role: 'user', content: input } }) + '\\n')
  console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'OMP-OK' } }))
  console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 1, output: 1 } } }))
  console.log(JSON.stringify({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop' } }))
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

function readMap(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

const message = (role, text) => ({ role, content: text })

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

test('a watermark ahead of the transcript forces a full replay', async () => {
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
  assertMatch(probe.input, /FIRST-TURN-MARKER/, 'a full replay includes the earlier message')
  assertMatch(probe.input, /REPLAY-MARKER/, 'a full replay includes the current message')

  const ref = readMap(h.mapFile).sessions.find((entry) => entry.dshSessionId === 'dsh-watermark')
  assertEqual(ref.replayThroughSeq, 2, 'the watermark is restored to the transcript length')
})

test('a reset watermark (-1) forces a full replay into the mapped session', async () => {
  const h = mountOmp('reset')
  const dir = sessionDirFor(h, 'dsh-reset')
  const seed = [message('user', 'FIRST-TURN-MARKER')]
  assertEqual((await drain(h.adapter, turn('dsh-reset', seed))).error, null, 'seed turn succeeds')

  const stored = readMap(h.mapFile)
  stored.sessions[0].replayThroughSeq = -1
  writeFileSync(h.mapFile, JSON.stringify(stored, null, 2))

  const result = await drain(h.adapter, turn('dsh-reset', [message('user', 'FIRST-TURN-MARKER'), message('user', 'RESET-MARKER')]))
  assertEqual(result.error, null, 'the reset turn succeeds')
  const probe = lastProbe(dir)
  assert(probe.argv.includes('--resume'), 'the reset keeps the mapped session')
  assertMatch(probe.input, /FIRST-TURN-MARKER/, 'a reset replays the full transcript')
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

test('the OMP turn route no longer passes --no-session', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert(!source.includes("'--mode', 'json', '--no-session'"), 'the turn adapter creates or resumes a shared session instead')
  assert(source.includes('execution.ompSession?.sessionDir'), 'the turn route passes the shared session directory')
  assert(source.includes('execution.ompSession?.resumeId'), 'the turn route can resume the mapped session')
})

after(() => rmSync(root, { recursive: true, force: true }))
