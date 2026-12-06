/**
 * Efficiency regression suite for the dashboard usage hot path.
 *
 * These tests are about work, not wall-clock luck: a warm Codex or omp read
 * must merge the per-file aggregates cached at parse time instead of folding
 * every event again, concurrent callers must share one in-flight read, and the
 * parse caches must obey a byte budget. All fixtures are synthetic.
 */
import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, assertEqual } from './_assert.mjs'

// Keep the cache budget small enough to exercise eviction without allocating a
// real 64 MiB fixture. The module reads this once at import time.
process.env.DSH_LLM_CLI_USAGE_CACHE_MAX_BYTES = String(64 * 1024)
const {
  readCodexCliUsage,
  readGrokCliUsage,
  readOmpCliUsage,
  summarizeCodexEvents,
  usageCacheStats,
  usageSourceKey,
  windowCliUsage,
} = await import('../index.js')

const root = join(tmpdir(), `dsh-llm-cli-efficiency-${process.pid}`)
rmSync(root, { recursive: true, force: true })
const line = (value) => JSON.stringify(value)
const canonical = (value) => JSON.stringify(value, (key, entry) =>
  key === 'costUsd' && typeof entry === 'number' ? Math.round(entry * 1e6) / 1e6 : entry)

function usageFields(row) {
  return {
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    reasoningTokens: row.reasoningTokens,
    totalTokens: row.totalTokens,
    modelCalls: row.modelCalls,
    costUsd: Math.round((row.costUsd ?? 0) * 1e6) / 1e6,
    turns: row.turns,
    costKnown: row.costKnown,
  }
}

function assertSummaryMatches(label, actual, timeline, { daily = true } = {}) {
  const expected = summarizeCodexEvents(timeline)
  assertEqual(canonical(usageFields(actual)), canonical(expected.totals), `${label}: totals come from the cached aggregates`)
  assertEqual(canonical(actual.models), canonical(expected.models), `${label}: model rows come from the cached aggregates`)
  if (daily) assertEqual(canonical(actual.daily), canonical(expected.daily), `${label}: daily rows come from the cached aggregates`)
}

// --- Codex: rollouts with exact histories and one aggregate-only rollout ----
const codexRoot = join(root, 'codex')
const day = (date) => join(codexRoot, ...date.split('-'))
const at = (dayString, hour) => Date.parse(`${dayString}T${String(hour).padStart(2, '0')}:00:00Z`)

function writeRollout({ id, model, day: dayString, hour, steps, endModel }) {
  const dir = day(dayString)
  mkdirSync(dir, { recursive: true })
  const rows = [
    line({ timestamp: new Date(at(dayString, hour)).toISOString(), type: 'session_meta', payload: { id, model } }),
  ]
  let input = 0
  let cached = 0
  let output = 0
  for (let step = 0; step < steps; step++) {
    input += 100 + step
    cached += 60
    output += 10
    rows.push(line({
      timestamp: new Date(at(dayString, hour) + step * 60000).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: output,
          reasoning_output_tokens: step,
          total_tokens: input + output,
        } },
      },
    }))
  }
  if (endModel) rows.push(line({ timestamp: new Date(at(dayString, hour) + steps * 60000).toISOString(), type: 'turn_context', payload: { model: endModel } }))
  writeFileSync(join(dir, `rollout-${id}.jsonl`), rows.join('\n') + '\n', 'utf8')
}

writeRollout({ id: 'a', model: 'gpt-5', day: '2026-10-01', hour: 1, steps: 9 })
writeRollout({ id: 'b', model: 'gpt-5-codex', day: '2026-10-02', hour: 2, steps: 7 })
writeRollout({ id: 'c', model: 'o3', day: '2026-10-03', hour: 3, steps: 5, endModel: 'o3-mini' })
// A rollout whose token event has no timestamp: its totals exist, but no exact
// event history, so the reader must keep the single aggregate event.
const aggregateDir = day('2026-10-04')
mkdirSync(aggregateDir, { recursive: true })
writeFileSync(join(aggregateDir, 'rollout-d.jsonl'), [
  line({ timestamp: at('2026-10-04', 4), type: 'session_meta', payload: { id: 'd', model: 'gpt-5' } }),
  line({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 700, output_tokens: 70, total_tokens: 770 } } } }),
].join('\n') + '\n', 'utf8')

const codex = readCodexCliUsage(codexRoot)
assertEqual(codex.sessionCount, 4, 'codex fixture sessions are read')
assertSummaryMatches('codex', codex, codex.timeline)
for (const session of codex.sessions) {
  assertSummaryMatches(`codex session ${session.id}`, session, codex.timeline.filter((event) => event.sessionId === session.id), { daily: false })
}
assertEqual(codex.timelinePrecision, 'mixed', 'the aggregate-only rollout makes the history mixed')
assert(codex.daily.length >= 3, 'the fixture spans several days')

const codexBefore = usageCacheStats().summarizeCalls
const codexWarm = readCodexCliUsage(codexRoot)
assertEqual(usageCacheStats().summarizeCalls, codexBefore, 'a warm codex read folds no events')
assertEqual(canonical(usageFields(codexWarm)), canonical(usageFields(codex)), 'a warm codex read returns the same totals')

// --- omp: exact per-request histories across models and days ---------------
const ompRoot = join(root, 'omp', '-project')
mkdirSync(ompRoot, { recursive: true })
function writeOmpSession(id, base, count, modelCycle) {
  const rows = [line({ type: 'session', id, timestamp: new Date(base).toISOString() })]
  for (let step = 0; step < count; step++) {
    const provider = modelCycle[step % modelCycle.length]
    rows.push(line({
      type: 'message',
      id: `${id}-${step}`,
      timestamp: new Date(base + step * 3600000).toISOString(),
      message: {
        role: 'assistant',
        provider,
        model: step % 2 === 0 ? 'm1' : 'm2',
        timestamp: base + step * 3600000,
        usage: { input: 200 + step, output: 30, cacheRead: 80, cacheWrite: 4, reasoningTokens: 2, cost: { total: 0.0025 * (step + 1) } },
      },
    }))
  }
  writeFileSync(join(ompRoot, `${id}.jsonl`), rows.join('\n') + '\n', 'utf8')
}
writeOmpSession('o1', Date.parse('2026-10-01T00:00:00Z'), 8, ['nous'])
writeOmpSession('o2', Date.parse('2026-10-05T00:00:00Z'), 6, ['openai-codex', 'nous'])

const omp = readOmpCliUsage(join(root, 'omp'))
assertEqual(omp.sessionCount, 2, 'omp fixture sessions are read')
assertSummaryMatches('omp', omp, omp.timeline)
for (const session of omp.sessions) {
  assertSummaryMatches(`omp session ${session.id}`, session, omp.timeline.filter((event) => event.sessionId === session.id), { daily: false })
}

const ompBefore = usageCacheStats().summarizeCalls
const ompWarm = readOmpCliUsage(join(root, 'omp'))
assertEqual(usageCacheStats().summarizeCalls, ompBefore, 'a warm omp read folds no events')
assertEqual(canonical(usageFields(ompWarm)), canonical(usageFields(omp)), 'a warm omp read returns the same totals')

// The window path must keep agreeing with a direct fold of the retained events.
const codexWindow = windowCliUsage(codex, Date.parse('2026-10-03T00:00:00Z'), 'codex', 2)
assertSummaryMatches('codex window', codexWindow, codexWindow.timeline)
const windowBefore = usageCacheStats().summarizeCalls
const wholeWindow = windowCliUsage(codex, Date.parse('2026-09-01T00:00:00Z'), 'codex', 7)
assertEqual(usageCacheStats().summarizeCalls, windowBefore, 'a window covering whole sessions folds no events')
assertSummaryMatches('codex whole window', wholeWindow, wholeWindow.timeline)

// --- Single-flight: concurrent requests share one disk walk and one spawn ---
const { mount } = await import('./_harness.mjs')
const spawnLog = join(root, 'opencode-spawns.log')
const statsStub = join(root, 'stats-stub.mjs')
writeFileSync(statsStub, `
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(spawnLog)}, 'spawn\\n')
await new Promise((resolve) => setTimeout(resolve, 40))
console.log(JSON.stringify({ tokens: { input: 100, output: 10 }, models: [], activity: [], sessions: 1, steps: 1, cost: 0.01 }))
`, 'utf8')
const { readFileSync: readSync, existsSync: exists } = await import('node:fs')
const cliMount = mount({
  providers: {
    grok: false, codex: false, omp: false, hermes: false,
    opencode: { bin: process.execPath, statsArgs: [statsStub] },
  },
})
const [first, second, third] = await Promise.all([
  cliMount.adapter.cliUsage(7),
  cliMount.adapter.cliUsage(7),
  cliMount.adapter.cliUsage(7),
])
assert(first === second && second === third, 'concurrent cliUsage callers receive the same result object')
assertEqual(readSync(spawnLog, 'utf8').trim().split(/\r?\n/).length, 1, 'three concurrent cliUsage calls spawn the CLI once')
assertEqual(first.opencode.totalTokens, 110, 'the shared result is the real measurement')
await cliMount.adapter.cliUsage(7)
assertEqual(readSync(spawnLog, 'utf8').trim().split(/\r?\n/).length, 1, 'a cached call after the shared read spawns nothing')
await cliMount.adapter.cliUsage(0)
assertEqual(readSync(spawnLog, 'utf8').trim().split(/\r?\n/).length, 2, 'a different window is a different cache key')

// routeFacts: one sign-in probe for concurrent dashboard requests, and a
// failed shared probe must not leave a rejected promise in the cache.
const factsMount = mount({
  providers: { grok: false, opencode: false, omp: false, hermes: false, codex: {} },
})
let statusCalls = 0
factsMount.adapter.signIn = {
  async status() {
    statusCalls += 1
    await new Promise((resolve) => setTimeout(resolve, 30))
    return { signedIn: true }
  },
}
const [factsA, factsB] = await Promise.all([factsMount.adapter.routeFacts(), factsMount.adapter.routeFacts()])
assertEqual(statusCalls, 1, 'concurrent routeFacts calls share one sign-in probe')
assert(factsA === factsB, 'concurrent routeFacts callers receive the same entries')

const listModels = factsMount.adapter.listModels.bind(factsMount.adapter)
let refuse = true
factsMount.adapter.listModels = async (provider) => {
  if (refuse) throw new Error('catalog probe exploded')
  return listModels(provider)
}
factsMount.adapter.routeFactsCache = undefined
const rejected = await Promise.allSettled([factsMount.adapter.routeFacts(), factsMount.adapter.routeFacts()])
assertEqual(rejected.map((result) => result.status), ['rejected', 'rejected'], 'both concurrent callers see the failure')
refuse = false
const recovered = await factsMount.adapter.routeFacts()
assert(Array.isArray(recovered) && recovered.length === 1, 'a failed shared probe does not poison routeFacts')
assert(exists(spawnLog), 'the spawn counter fixture exists')

// --- Byte-bounded parse caches --------------------------------------------
cliMount.adapter.invalidateCaches({ parse: true })
assertEqual(usageCacheStats().codex.count, 0, 'invalidation clears the codex cache counters')

const boundedRoot = join(root, 'bounded-codex')
const boundedDay = join(boundedRoot, '2026', '11', '01')
mkdirSync(boundedDay, { recursive: true })
const padding = 'x'.repeat(15000)
for (let index = 0; index < 6; index++) {
  const rows = [
    line({ timestamp: '2026-11-01T00:00:00Z', type: 'session_meta', payload: { id: `b${index}`, model: 'gpt-5', padding } }),
  ]
  let input = 0
  for (let step = 0; step < 40; step++) {
    input += 100
    rows.push(line({
      timestamp: new Date(Date.parse('2026-11-01T00:00:00Z') + step * 60000).toISOString(),
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 10, total_tokens: input + 10 } } },
    }))
  }
  writeFileSync(join(boundedDay, `rollout-b${index}.jsonl`), rows.join('\n') + '\n', 'utf8')
}
const bounded = readCodexCliUsage(boundedRoot)
const boundedStats = usageCacheStats().codex
assert(boundedStats.bytes <= boundedStats.maxBytes, 'the codex cache stays inside its byte budget')
assert(boundedStats.count < 6, 'the codex cache evicts entries instead of only capping file count')
assert(boundedStats.count > 0, 'some codex entries remain cached')
assertEqual(bounded.totalTokens, 6 * 4010, 'eviction does not change the codex result')
const boundedAgain = readCodexCliUsage(boundedRoot)
assertEqual(boundedAgain.totalTokens, bounded.totalTokens, 'a second codex read agrees after eviction')

const oversizedRoot = join(root, 'oversized-codex')
mkdirSync(oversizedRoot, { recursive: true })
writeFileSync(join(oversizedRoot, 'rollout-huge.jsonl'), [
  line({ timestamp: '2026-11-02T00:00:00Z', type: 'session_meta', payload: { id: 'huge', model: 'gpt-5', padding: 'x'.repeat(80000) } }),
  line({ timestamp: '2026-11-02T00:00:01Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } } }),
].join('\n'), 'utf8')
cliMount.adapter.invalidateCaches({ parse: true })
const oversized = readCodexCliUsage(oversizedRoot)
assertEqual(oversized.totalTokens, 6, 'an entry larger than the budget is still read correctly')
assertEqual(usageCacheStats().codex.count, 0, 'an entry larger than the budget is not retained')

const boundedOmpRoot = join(root, 'bounded-omp')
const boundedOmpDir = join(boundedOmpRoot, '-project')
mkdirSync(boundedOmpDir, { recursive: true })
for (let index = 0; index < 6; index++) {
  const rows = [line({ type: 'session', id: `ob${index}`, timestamp: '2026-11-01T00:00:00Z', padding })]
  for (let step = 0; step < 40; step++) {
    rows.push(line({
      type: 'message', id: `ob${index}-${step}`,
      timestamp: new Date(Date.parse('2026-11-01T00:00:00Z') + step * 60000).toISOString(),
      message: { role: 'assistant', provider: 'nous', model: 'm1', timestamp: Date.parse('2026-11-01T00:00:00Z') + step * 60000, usage: { input: 100, output: 10, cacheRead: 5, cacheWrite: 1, cost: { total: 0.01 } } },
    }))
  }
  writeFileSync(join(boundedOmpDir, `ob${index}.jsonl`), rows.join('\n') + '\n', 'utf8')
}
cliMount.adapter.invalidateCaches({ parse: true })
const boundedOmp = readOmpCliUsage(boundedOmpRoot)
const ompStats = usageCacheStats().omp
assert(ompStats.bytes <= ompStats.maxBytes, 'the omp cache stays inside its byte budget')
assert(ompStats.count < 6, 'the omp cache evicts entries instead of only capping file count')
assertEqual(boundedOmp.totalTokens, 6 * 40 * 116, 'eviction does not change the omp result')

const oversizedOmpRoot = join(root, 'oversized-omp')
mkdirSync(oversizedOmpRoot, { recursive: true })
writeFileSync(join(oversizedOmpRoot, 'huge.jsonl'), [
  line({ type: 'session', id: 'huge', timestamp: '2026-11-02T00:00:00Z', padding: 'x'.repeat(80000) }),
  line({ type: 'message', id: 'h', timestamp: '2026-11-02T00:00:01Z', message: { role: 'assistant', provider: 'nous', model: 'm1', timestamp: Date.parse('2026-11-02T00:00:01Z'), usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } } }),
].join('\n'), 'utf8')
cliMount.adapter.invalidateCaches({ parse: true })
assertEqual(readOmpCliUsage(oversizedOmpRoot).totalTokens, 6, 'an oversized omp entry is still read correctly')
assertEqual(usageCacheStats().omp.count, 0, 'an oversized omp entry is not retained')

const grokRoot = join(root, 'grok')
const grokSession = join(grokRoot, 'workspace', 'session')
mkdirSync(grokSession, { recursive: true })
writeFileSync(join(grokSession, 'usage.json'), JSON.stringify({
  session: { primaryModelId: 'grok-4.7', inputTokens: 10, outputTokens: 2, cachedReadTokens: 3, modelCalls: 1, padding: 'x'.repeat(80000) },
  updatedAt: '2026-11-01T00:00:00Z',
  turns: [],
}), 'utf8')
cliMount.adapter.invalidateCaches({ parse: true })
const grokRead = readGrokCliUsage(grokRoot)
assertEqual(grokRead.totalTokens, 12, 'an oversized grok entry is still read correctly')
assertEqual(usageCacheStats().grok.count, 0, 'an oversized grok entry is not retained')

// --- Same-size rewrites are not served stale -------------------------------
// The key carries nanosecond mtime, so a rewrite that keeps the file size (and
// may keep the same millisecond) is still parsed again.
const mtimeCodexRoot = join(root, 'mtime-codex')
mkdirSync(mtimeCodexRoot, { recursive: true })
const mtimeCodexFile = join(mtimeCodexRoot, 'rollout-mtime.jsonl')
const writeMtimeCodex = (input) => {
  writeFileSync(mtimeCodexFile, [
    line({ timestamp: '2026-10-17T11:00:00Z', type: 'session_meta', payload: { id: 'mtime', model: 'gpt-5' } }),
    line({ timestamp: '2026-10-17T11:00:01Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 5, total_tokens: input + 5 } } } }),
  ].join('\n'), 'utf8')
}
writeMtimeCodex(100)
const codexStat = statSync(mtimeCodexFile, { bigint: true })
assertEqual(usageSourceKey(mtimeCodexFile), `${codexStat.mtimeNs}:${codexStat.size}`, 'the codex cache key keeps nanosecond mtime precision')
assertEqual(readCodexCliUsage(mtimeCodexRoot).totalTokens, 105, 'the first read caches the original rollout')
writeMtimeCodex(900)
assertEqual(readCodexCliUsage(mtimeCodexRoot).totalTokens, 905, 'a same-size rewrite is re-read')

const mtimeOmpRoot = join(root, 'mtime-omp')
mkdirSync(mtimeOmpRoot, { recursive: true })
const mtimeOmpFile = join(mtimeOmpRoot, 'mtime.jsonl')
const writeMtimeOmp = (input) => {
  writeFileSync(mtimeOmpFile, [
    line({ type: 'session', id: 'mtime', timestamp: '2026-10-17T11:00:00Z' }),
    line({ type: 'message', id: 'm', timestamp: '2026-10-17T11:00:01Z', message: { role: 'assistant', provider: 'nous', model: 'm1', timestamp: Date.parse('2026-10-17T11:00:01Z'), usage: { input, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } } }),
  ].join('\n'), 'utf8')
}
writeMtimeOmp(100)
const ompStat = statSync(mtimeOmpFile, { bigint: true })
assertEqual(usageSourceKey(mtimeOmpFile), `${ompStat.mtimeNs}:${ompStat.size}`, 'the omp cache key keeps nanosecond mtime precision')
assertEqual(readOmpCliUsage(mtimeOmpRoot).totalTokens, 105, 'the first read caches the original omp session')
writeMtimeOmp(900)
assertEqual(readOmpCliUsage(mtimeOmpRoot).totalTokens, 905, 'a same-size omp rewrite is re-read')

// --- Force refresh reuses unchanged parse results --------------------------
const forceRoot = join(root, 'force-codex')
mkdirSync(forceRoot, { recursive: true })
const forceFile = join(forceRoot, 'rollout-force.jsonl')
writeFileSync(forceFile, [
  line({ timestamp: '2026-10-20T00:00:00Z', type: 'session_meta', payload: { id: 'force', model: 'gpt-5' } }),
  line({ timestamp: '2026-10-20T00:00:01Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 400, output_tokens: 2, total_tokens: 402 } } } }),
].join('\n'), 'utf8')
const archived = new Date('2026-10-20T00:00:01Z')
utimesSync(forceFile, archived, archived)
const forceMount = mount({
  codexUsageDir: forceRoot,
  providers: {
    grok: false, opencode: false, omp: false, hermes: false,
    codex: { bin: process.execPath, liveQuota: false },
  },
})
const firstForced = await forceMount.adapter.cliUsage(0)
const readsBeforeForce = usageCacheStats().sourceReads
const forced = await forceMount.adapter.cliUsage(0, { force: true })
assertEqual(usageCacheStats().sourceReads, readsBeforeForce, 'a force refresh does not re-read unchanged files')
assertEqual(forced.codex.totalTokens, firstForced.codex.totalTokens, 'a force refresh returns the same totals')

// --- Deep subagent transcripts are collected --------------------------------
const deepRoot = join(root, 'deep-codex')
for (const level of [6, 7, 8]) {
  let dir = deepRoot
  for (let step = 0; step < level; step++) dir = join(dir, `level-${step}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `rollout-deep-${level}.jsonl`), [
    line({ timestamp: '2026-10-20T00:00:00Z', type: 'session_meta', payload: { id: `deep-${level}`, model: 'gpt-5' } }),
    line({ timestamp: '2026-10-20T00:00:01Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: level * 100, output_tokens: 1, total_tokens: level * 100 + 1 } } } }),
  ].join('\n'), 'utf8')
}
assertEqual(readCodexCliUsage(deepRoot).sessionCount, 3, 'rollouts nested 6-8 directories deep are collected')

// --- LRU keeps the most recently read entries ------------------------------
forceMount.adapter.invalidateCaches({ parse: true })
const lruRoot = join(root, 'lru')
const lruPadding = 'x'.repeat(24000)
const writeLru = (name, input) => {
  const dir = join(lruRoot, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `rollout-${name}.jsonl`), [
    line({ timestamp: '2026-10-21T00:00:00Z', type: 'session_meta', payload: { id: name, model: 'gpt-5', padding: lruPadding } }),
    line({ timestamp: '2026-10-21T00:00:01Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: 1, total_tokens: input + 1 } } } }),
  ].join('\n'), 'utf8')
  const written = join(dir, `rollout-${name}.jsonl`)
  utimesSync(written, archived, archived)
}
writeLru('a', 1)
writeLru('b', 2)
writeLru('c', 3)
const lruDir = (name) => join(lruRoot, name)
readCodexCliUsage(lruDir('a'))
readCodexCliUsage(lruDir('b'))
const readsBeforeTouch = usageCacheStats().sourceReads
readCodexCliUsage(lruDir('a'))
assertEqual(usageCacheStats().sourceReads, readsBeforeTouch, 're-reading a cached entry does not touch the disk')
readCodexCliUsage(lruDir('c'))
const readsAfterEviction = usageCacheStats().sourceReads
readCodexCliUsage(lruDir('a'))
assertEqual(usageCacheStats().sourceReads, readsAfterEviction, 'the most recently read entry survives the byte-budget eviction')
readCodexCliUsage(lruDir('b'))
assertEqual(usageCacheStats().sourceReads, readsAfterEviction + 1, 'the least recently read entry is the one evicted')

rmSync(root, { recursive: true, force: true })
console.log('ok  efficiency-usage.test')
