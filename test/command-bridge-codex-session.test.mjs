/**
 * Codex durable-thread adapter.
 *
 * A local stub stands in for `codex app-server`: it speaks the JSON-RPC
 * handshake the adapter uses, creates durable thread ids, can answer a resume
 * with the same id, a changed id, or a deleted-thread error, and records every
 * request and turn input so a test can assert what actually reached Codex.
 * No account, network or real CLI is used.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { mount, drain, textOf } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-codex-session-${process.pid}`)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

const STUB_SOURCE = `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const logFile = process.argv[2]
const control = process.argv[3]
const startedAt = Date.now()
const record = (entry) => appendFileSync(logFile, JSON.stringify({ at: Date.now(), startedAt, pid: process.pid, ...entry }) + '\\n')
const counterFile = join(control, 'counter')
const nextId = () => {
  const n = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0
  const next = n + 1
  writeFileSync(counterFile, String(next))
  return 'thr-' + next
}
const send = (packet) => console.log(JSON.stringify(packet))

for await (const line of createInterface({ input: process.stdin })) {
  const packet = JSON.parse(line)
  record({ kind: 'request', method: packet.method, id: packet.id, params: packet.params })
  if (packet.method === 'initialize') {
    send({ id: packet.id, result: {} })
    continue
  }
  if (packet.method === 'initialized') continue
  if (packet.method === 'thread/start') {
    const id = nextId()
    send({ id: packet.id, result: { thread: { id, ephemeral: false } } })
    continue
  }
  if (packet.method === 'thread/resume') {
    const requested = packet.params?.threadId
    if (existsSync(join(control, 'deleted-' + requested))) {
      send({ id: packet.id, error: { code: -32600, message: 'thread ' + requested + ' was not found' } })
      continue
    }
    if (existsSync(join(control, 'transient-' + requested))) {
      send({ id: packet.id, error: { code: -32000, message: 'temporarily unavailable: connect ECONNREFUSED' } })
      continue
    }
    if (existsSync(join(control, 'mismatch-' + requested))) {
      send({ id: packet.id, result: { thread: { id: 'thr-other' } } })
      continue
    }
    send({ id: packet.id, result: { thread: { id: requested } } })
    continue
  }
  if (packet.method === 'turn/start') {
    send({ id: packet.id, result: { turn: { id: 'turn-1' } } })
    const inputText = (packet.params?.input ?? []).map((part) => part.text ?? '').join('\\n')
    record({ kind: 'turn', threadId: packet.params?.threadId, inputText })
    const finish = () => {
      send({ method: 'item/agentMessage/delta', params: { itemId: 'a', delta: 'CODEX-OK' } })
      send({ method: 'item/completed', params: { item: { id: 'a', type: 'agentMessage', text: 'CODEX-OK' } } })
      send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } })
      record({ kind: 'finished' })
    }
    if (existsSync(join(control, 'fail'))) {
      rmSync(join(control, 'fail'), { force: true })
      send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'failed', error: { message: 'stub turn failed after writing the user message' } } } })
      record({ kind: 'finished' })
      continue
    }
    if (existsSync(join(control, 'slow'))) setTimeout(finish, 350)
    else finish()
    continue
  }
  if (packet.method && packet.id !== undefined) {
    send({ id: packet.id, error: { code: -32601, message: 'unsupported' } })
  }
}
`

function mountCodex(label, extra = {}) {
  const dir = join(root, label)
  mkdirSync(dir, { recursive: true })
  const stub = join(dir, 'rpc.mjs')
  writeFileSync(stub, STUB_SOURCE, 'utf8')
  const logFile = join(dir, 'probe.jsonl')
  const control = join(dir, 'control')
  mkdirSync(control, { recursive: true })
  const mapFile = join(dir, 'sessions.json')
  const header = { cwd: root }
  const sessions = {
    header,
    get: () => ({ header }),
  }
  const mounted = mount({
    ...extra,
    sessionMapFile: mapFile,
    providers: {
      grok: false,
      opencode: false,
      hermes: false,
      codex: { bin: process.execPath, appServer: true },
    },
  }, { sessions })
  mounted.adapter.config.providers.codex.appServerArgs = [stub, logFile, control]
  return { ...mounted, dir, logFile, control, mapFile, sessions }
}

function probes(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
}

/** Group the probe log into one entry per app-server process. */
function runs(file) {
  const byPid = new Map()
  for (const entry of probes(file)) {
    if (!byPid.has(entry.pid)) byPid.set(entry.pid, { pid: entry.pid, startedAt: entry.startedAt, requests: [], turns: [], finishedAt: 0 })
    const run = byPid.get(entry.pid)
    if (entry.kind === 'request') run.requests.push(entry)
    if (entry.kind === 'turn') run.turns.push(entry)
    if (entry.kind === 'finished') run.finishedAt = entry.at
  }
  return [...byPid.values()].sort((a, b) => a.startedAt - b.startedAt)
}

const methods = (run) => run.requests.map((entry) => entry.method)
const request = (run, method) => run.requests.find((entry) => entry.method === method)
const lastRun = (file) => runs(file).at(-1)

function readMap(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

const mapRef = (file, dshSessionId) => (readMap(file).sessions ?? [])
  .find((entry) => entry.dshSessionId === dshSessionId && entry.provider === 'codex')

const message = (role, text) => ({ role, content: text })
const codexTurn = (sessionId, messages, model = 'gpt-6.1-sol') => ({
  provider: 'codex',
  model,
  sessionId,
  messages,
})

test('first turn is durable, captures the thread id and persists the map', async () => {
  const h = mountCodex('first')
  const result = await drain(h.adapter, codexTurn('dsh-first', [message('user', 'FIRST-TURN-MARKER')]))
  assertEqual(result.error, null, 'the first turn succeeds')
  assertEqual(textOf(result), 'CODEX-OK', 'the stub answer is streamed')

  const run = lastRun(h.logFile)
  const start = request(run, 'thread/start')
  assert(start, 'a new DSH session starts a thread')
  assertEqual(start.params.ephemeral, false, 'the thread is explicitly durable (ephemeral: false)')
  assertEqual(start.params.model, 'gpt-6.1-sol', 'the first turn pins the model on thread/start')
  assertEqual(start.params.cwd, root, 'the thread is created in the session workspace')
  assert(!methods(run).includes('thread/resume'), 'a new DSH session does not resume')
  assertEqual(run.turns[0].threadId, 'thr-1', 'the turn targets the captured thread')
  assertMatch(run.turns[0].inputText, /FIRST-TURN-MARKER/, 'a new thread receives the full transcript')

  const ref = mapRef(h.mapFile, 'dsh-first')
  assert(ref, 'the mapping is persisted')
  assertEqual(ref.cliSessionId, 'thr-1', 'the thread/start id is captured')
  assertEqual(ref.cwd, root, 'the native cwd is persisted')
  assertEqual(ref.model, 'gpt-6.1-sol', 'the pinned model is persisted')
  assertEqual(ref.replayThroughSeq, 1, 'the watermark advances to the sent transcript length')
})

test('second turn resumes the same thread and sends only the delta', async () => {
  const h = mountCodex('resume')
  assertEqual((await drain(h.adapter, codexTurn('dsh-resume', [message('user', 'FIRST-TURN-MARKER')]))).error, null, 'seed turn succeeds')

  const second = [
    message('user', 'FIRST-TURN-MARKER'),
    message('assistant', 'OLD-ANSWER'),
    message('user', 'SECOND-TURN-MARKER'),
  ]
  const result = await drain(h.adapter, codexTurn('dsh-resume', second))
  assertEqual(result.error, null, 'the resumed turn succeeds')

  const run = lastRun(h.logFile)
  assert(methods(run).includes('thread/resume'), 'the turn resumes the mapped thread')
  assert(!methods(run).includes('thread/start'), 'a successful resume does not start a new thread')
  const resume = request(run, 'thread/resume')
  assertEqual(resume.params.threadId, 'thr-1', 'the persisted id is resumed')
  assertEqual(resume.params.cwd, root, 'the thread is resumed in its native cwd')
  assertEqual(run.turns[0].threadId, 'thr-1', 'the turn targets the resumed thread')
  assertMatch(run.turns[0].inputText, /SECOND-TURN-MARKER/, 'the new user message is sent')
  assert(!run.turns[0].inputText.includes('FIRST-TURN-MARKER'), 'the old user message is not sent again')
  assert(!run.turns[0].inputText.includes('OLD-ANSWER'), 'the assistant reply the thread already owns is not sent again')

  const ref = mapRef(h.mapFile, 'dsh-resume')
  assertEqual(ref.replayThroughSeq, 3, 'the watermark advances after a successful turn')
})

test('a model change starts a new thread instead of resuming the pinned model', async () => {
  const h = mountCodex('model')
  assertEqual((await drain(h.adapter, codexTurn('dsh-model', [message('user', 'FIRST-TURN-MARKER')], 'gpt-6.1-sol'))).error, null, 'seed turn succeeds')

  const result = await drain(h.adapter, codexTurn('dsh-model', [
    message('user', 'FIRST-TURN-MARKER'),
    message('user', 'MODEL-SWITCH-MARKER'),
  ], 'gpt-6.1-pro'))
  assertEqual(result.error, null, 'the model-switch turn succeeds')

  const run = lastRun(h.logFile)
  assert(!methods(run).includes('thread/resume'), 'a model switch does not resume the old pinned thread')
  assert(methods(run).includes('thread/start'), 'a model switch starts a new thread')
  const start = request(run, 'thread/start')
  assertEqual(start.params.model, 'gpt-6.1-pro', 'the new thread is pinned to the selected model')
  assertMatch(run.turns[0].inputText, /FIRST-TURN-MARKER/, 'the new thread replays the full transcript')
  assertMatch(run.turns[0].inputText, /MODEL-SWITCH-MARKER/, 'the new thread includes the current message')

  const ref = mapRef(h.mapFile, 'dsh-model')
  assertEqual(ref.cliSessionId, 'thr-2', 'the new thread id is recorded')
  assertEqual(ref.model, 'gpt-6.1-pro', 'the new model is persisted')
})

test('a legacy ref without a model starts a new thread instead of resuming', async () => {
  const h = mountCodex('legacy')
  writeFileSync(h.mapFile, JSON.stringify({
    version: 1,
    sessions: [{
      dshSessionId: 'dsh-legacy',
      provider: 'codex',
      cliSessionId: 'thr-legacy',
      cwd: root,
      replayThroughSeq: 1,
      updatedAt: 1,
    }],
  }, null, 2))

  const result = await drain(h.adapter, codexTurn('dsh-legacy', [message('user', 'LEGACY-MARKER')], 'gpt-6.1-sol'))
  assertEqual(result.error, null, 'the legacy turn succeeds')

  const run = lastRun(h.logFile)
  assert(!methods(run).includes('thread/resume'), 'an unpinned legacy thread is not resumed')
  assert(methods(run).includes('thread/start'), 'the legacy thread is replaced')
  const ref = mapRef(h.mapFile, 'dsh-legacy')
  assertEqual(ref.cliSessionId, 'thr-1', 'a new pinned thread is recorded')
  assertEqual(ref.model, 'gpt-6.1-sol', 'the new thread records the model')
})

test('a transient resume error keeps the mapping and does not churn the thread', async () => {
  const h = mountCodex('transient')
  assertEqual((await drain(h.adapter, codexTurn('dsh-transient', [message('user', 'FIRST-TURN-MARKER')]))).error, null, 'seed turn succeeds')
  writeFileSync(join(h.control, 'transient-thr-1'), '')

  const failed = await drain(h.adapter, codexTurn('dsh-transient', [
    message('user', 'FIRST-TURN-MARKER'),
    message('user', 'TRANSIENT-SECOND-MARKER'),
  ]))
  assertMatch(failed.error ?? '', /temporarily unavailable/i, 'a non-deletion resume error is surfaced')
  assertEqual(runs(h.logFile).length, 2, 'a transient error is not retried with a new thread')
  assertEqual(mapRef(h.mapFile, 'dsh-transient').cliSessionId, 'thr-1', 'the mapping survives a transient failure')

  rmSync(join(h.control, 'transient-thr-1'), { force: true })
  const recovered = await drain(h.adapter, codexTurn('dsh-transient', [
    message('user', 'FIRST-TURN-MARKER'),
    message('user', 'TRANSIENT-SECOND-MARKER'),
    message('user', 'RECOVERED-MARKER'),
  ]))
  assertEqual(recovered.error, null, 'the same thread resumes after the transient error clears')
  const run = lastRun(h.logFile)
  assertEqual(request(run, 'thread/resume').params.threadId, 'thr-1', 'the original thread is resumed again')
  assertMatch(run.turns[0].inputText, /RECOVERED-MARKER/, 'the recovered turn sends only the new message')
})

test('a resumed turn uses the thread cwd even when the DSH workspace moves', async () => {
  const h = mountCodex('cwd')
  assertEqual((await drain(h.adapter, codexTurn('dsh-cwd', [message('user', 'FIRST-TURN-MARKER')]))).error, null, 'seed turn succeeds')
  const moved = join(root, 'moved-workspace')
  mkdirSync(moved, { recursive: true })
  h.sessions.header.cwd = moved

  const result = await drain(h.adapter, codexTurn('dsh-cwd', [
    message('user', 'FIRST-TURN-MARKER'),
    message('user', 'CWD-MOVE-MARKER'),
  ]))
  assertEqual(result.error, null, 'the turn succeeds after the DSH workspace moves')
  const run = lastRun(h.logFile)
  assertEqual(request(run, 'thread/resume').params.cwd, root, 'resume keeps the thread native cwd, not the moved workspace')
  assertEqual(run.turns[0].threadId, 'thr-1', 'the resumed thread is unchanged')
  assertMatch(run.turns[0].inputText, /CWD-MOVE-MARKER/, 'the moved turn still sends its delta')
  assertEqual(mapRef(h.mapFile, 'dsh-cwd').cwd, root, 'the mapping keeps the native cwd')
})

test('a failed turn taints the thread so the retry replays into a new one', async () => {
  const h = mountCodex('failed')
  writeFileSync(join(h.control, 'fail'), '')

  const failed = await drain(h.adapter, codexTurn('dsh-failed', [message('user', 'FAILED-TURN-MARKER')]))
  assert(failed.error, 'the first attempt reports the failure')
  assertEqual(mapRef(h.mapFile, 'dsh-failed'), undefined, 'the failed turn mapping is dropped')

  const retry = await drain(h.adapter, codexTurn('dsh-failed', [message('user', 'FAILED-TURN-MARKER')]))
  assertEqual(retry.error, null, 'the retry succeeds')
  const run = lastRun(h.logFile)
  assert(!methods(run).includes('thread/resume'), 'the retry starts a new thread')
  assertEqual(request(run, 'thread/start').params.ephemeral, false, 'the retry thread is durable')
  assertMatch(run.turns[0].inputText, /FAILED-TURN-MARKER/, 'the retry replays the failed user turn')
  const ref = mapRef(h.mapFile, 'dsh-failed')
  assertEqual(ref.cliSessionId, 'thr-2', 'the retry records a fresh thread id')
  assertEqual(ref.replayThroughSeq, 1, 'the retry commits its transcript')
})

test('ensureThread accepts X3 input and creates/persists through startThread', async () => {
  const calls = []
  const h = mountCodex('x3seam', {
    codexStartThread: async ({ model, cwd, signal }) => {
      assert(signal, 'the caller signal reaches startThread')
      calls.push({ model, cwd })
      return { threadId: 'thr-x3', cwd, model: model ?? 'gpt-6.1-sol' }
    },
  })
  const signal = new AbortController().signal
  const input = {
    provider: 'codex',
    agent: { session: { id: 'dsh-x3' } },
    dshSessionId: 'dsh-x3',
    cwd: root,
    signal,
  }
  const created = await h.adapter.codexSessions.ensureThread(input)
  assertEqual(created.threadId, 'thr-x3', 'X3 receives a non-empty thread id')
  assertEqual(created.cwd, root, 'X3 receives the thread cwd')
  assertEqual(created.model, 'gpt-6.1-sol', 'X3 receives the pinned model')
  assertEqual(calls.length, 1, 'startThread is called once')
  assertEqual(calls[0].cwd, root, 'startThread gets the requested cwd')

  const ref = mapRef(h.mapFile, 'dsh-x3')
  assert(ref, 'the created thread is persisted')
  assertEqual(ref.cliSessionId, 'thr-x3', 'the persisted id is the created thread')
  assertEqual(ref.cwd, root, 'the persisted cwd matches')
  assertEqual(ref.model, 'gpt-6.1-sol', 'the persisted model matches')
  assertEqual(ref.replayThroughSeq, -1, 'a command-created thread has no replay watermark yet')

  const again = await h.adapter.codexSessions.ensureThread(input)
  assertEqual(again.threadId, 'thr-x3', 'the mapped thread is reused')
  assertEqual(calls.length, 1, 'a mapped thread does not call startThread again')
})

test('ensureThread uses the default app-server creator when none is configured', async () => {
  const h = mountCodex('nocreator')
  const created = await h.adapter.codexSessions.ensureThread({
    provider: 'codex',
    agent: { session: { id: 'dsh-default' } },
    dshSessionId: 'dsh-default',
    cwd: root,
    signal: new AbortController().signal,
  })
  assertMatch(created.threadId, /^thr-/, 'the default creator returns a durable thread id')
  const run = lastRun(h.logFile)
  assert(methods(run).includes('thread/start'), 'the default creator opened a thread through app-server')
  const persisted = mapRef(h.mapFile, 'dsh-default')
  assert(persisted, 'the default-created thread is persisted')
  assertEqual(persisted.cliSessionId, created.threadId, 'the persisted id matches the created thread')
})

test('ensureThread exposes the same map instance a turn writes', async () => {
  const h = mountCodex('seam')
  assertEqual((await drain(h.adapter, codexTurn('dsh-seam', [message('user', 'SEAM-MARKER')]))).error, null, 'seed turn succeeds')

  const sessions = h.adapter.codexSessions
  assertEqual(sessions, h.adapter.codexSessions, 'the adapter exposes one Codex session store')
  const thread = await sessions.ensureThread({
    provider: 'codex',
    agent: { session: { id: 'dsh-seam' } },
    dshSessionId: 'dsh-seam',
    cwd: root,
    signal: new AbortController().signal,
  })
  assertEqual(thread.threadId, 'thr-1', 'ensureThread returns the thread a turn created')
  assertEqual(thread.model, 'gpt-6.1-sol', 'ensureThread carries the pinned model')

  // X3 must receive this exact map object, not a second map opened on the file.
  sessions.map.set({
    dshSessionId: 'dsh-manual',
    provider: 'codex',
    cliSessionId: 'thr-manual',
    cwd: root,
    model: 'gpt-6.1-sol',
    replayThroughSeq: 1,
  })
  assertEqual((await sessions.ensureThread({ dshSessionId: 'dsh-manual' })).threadId, 'thr-manual', 'a command-side write is immediately visible')
})

test('a resume returning a different id retries once without resume and replays', async () => {
  const h = mountCodex('mismatch')
  assertEqual((await drain(h.adapter, codexTurn('dsh-mismatch', [message('user', 'FIRST-TURN-MARKER')]))).error, null, 'seed turn succeeds')
  writeFileSync(join(h.control, 'mismatch-thr-1'), '')

  const result = await drain(h.adapter, codexTurn('dsh-mismatch', [
    message('user', 'FIRST-TURN-MARKER'),
    message('user', 'MISMATCH-SECOND-MARKER'),
  ]))
  assertEqual(result.error, null, 'the mismatch is retried instead of failing the turn')

  const all = runs(h.logFile)
  assertEqual(all.length, 3, 'seed, mismatched resume and retry each reached the stub')
  assertEqual(methods(all[1]).includes('thread/resume'), true, 'the second run attempted a resume')
  assertEqual(all[1].turns.length, 0, 'a changed id does not run a turn on the wrong thread')
  assert(!methods(all[2]).includes('thread/resume'), 'the retry does not resume')
  assert(methods(all[2]).includes('thread/start'), 'the retry starts a new thread')
  assertMatch(all[2].turns[0].inputText, /FIRST-TURN-MARKER/, 'the retry replays the full transcript')
  assertMatch(all[2].turns[0].inputText, /MISMATCH-SECOND-MARKER/, 'the retry includes the current message')

  const ref = mapRef(h.mapFile, 'dsh-mismatch')
  assertEqual(ref.cliSessionId, 'thr-2', 'the retry records the new thread id')
  assertEqual(ref.replayThroughSeq, 2, 'the retry commits the full transcript watermark')
})

test('a deleted thread clears the mapping and starts a new one', async () => {
  const h = mountCodex('deleted')
  assertEqual((await drain(h.adapter, codexTurn('dsh-deleted', [message('user', 'FIRST-TURN-MARKER')]))).error, null, 'seed turn succeeds')
  writeFileSync(join(h.control, 'deleted-thr-1'), '')

  const result = await drain(h.adapter, codexTurn('dsh-deleted', [
    message('user', 'FIRST-TURN-MARKER'),
    message('user', 'DELETED-SECOND-MARKER'),
  ]))
  assertEqual(result.error, null, 'a deleted thread does not break the DSH session')

  const all = runs(h.logFile)
  assertEqual(methods(all[1]).includes('thread/resume'), true, 'the second run attempted the mapped thread')
  assert(!methods(all[2]).includes('thread/resume'), 'the retry starts without a resume')
  assert(methods(all[2]).includes('thread/start'), 'the retry creates a new thread')
  assertMatch(all[2].turns[0].inputText, /FIRST-TURN-MARKER/, 'the replacement thread replays the transcript')
  assertMatch(all[2].turns[0].inputText, /DELETED-SECOND-MARKER/, 'the replacement thread gets the new message')

  const ref = mapRef(h.mapFile, 'dsh-deleted')
  assertEqual(ref.cliSessionId, 'thr-2', 'a new thread id is recorded')
  assertEqual(ref.replayThroughSeq, 2, 'the replacement watermark matches the transcript')
})

test('a compaction/branch reset replays into a new thread', async () => {
  const h = mountCodex('reset')
  assertEqual((await drain(h.adapter, codexTurn('dsh-reset', [message('user', 'FIRST-TURN-MARKER')]))).error, null, 'seed turn succeeds')

  h.adapter.codexSessions.reset('dsh-reset')

  const result = await drain(h.adapter, codexTurn('dsh-reset', [
    message('user', 'FIRST-TURN-MARKER'),
    message('user', 'RESET-MARKER'),
  ]))
  assertEqual(result.error, null, 'the reset turn succeeds')
  const run = lastRun(h.logFile)
  assert(!methods(run).includes('thread/resume'), 'a reset does not append to the old thread')
  assert(methods(run).includes('thread/start'), 'a reset starts a new thread')
  assertMatch(run.turns[0].inputText, /FIRST-TURN-MARKER/, 'a reset replays the full transcript')
  assertMatch(run.turns[0].inputText, /RESET-MARKER/, 'a reset includes the current message')
  const ref = mapRef(h.mapFile, 'dsh-reset')
  assertEqual(ref.cliSessionId, 'thr-2', 'the reset opens a new thread')
})

test('two turns for one DSH session serialize', async () => {
  const h = mountCodex('mutex')
  writeFileSync(join(h.control, 'slow'), '')

  const first = drain(h.adapter, codexTurn('dsh-mutex', [message('user', 'MUTEX-FIRST-MARKER')]))
  const second = drain(h.adapter, codexTurn('dsh-mutex', [
    message('user', 'MUTEX-FIRST-MARKER'),
    message('user', 'MUTEX-SECOND-MARKER'),
  ]))
  const [one, two] = await Promise.all([first, second])
  assertEqual(one.error, null, 'the first concurrent turn succeeds')
  assertEqual(two.error, null, 'the second concurrent turn succeeds')

  const ordered = runs(h.logFile)
  assertEqual(ordered.length, 2, 'both turns reached the stub')
  assert(ordered[1].startedAt >= ordered[0].finishedAt, 'the second app-server starts only after the first turn finishes')
  assertMatch(ordered[0].turns[0].inputText, /MUTEX-FIRST-MARKER/, 'the first turn sends the first message')
  assertMatch(ordered[1].turns[0].inputText, /MUTEX-SECOND-MARKER/, 'the second turn sends only its new message')
  assert(!ordered[1].turns[0].inputText.includes('MUTEX-FIRST-MARKER'), 'the second turn resumes instead of replaying')
})

after(() => rmSync(root, { recursive: true, force: true }))
