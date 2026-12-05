/**
 * omp session accounting: cost presence, auxiliary model calls, model ids and
 * duplicate session ids in a window. All fixtures are local; no CLI or network
 * is used.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computePlans, readOmpCliUsage, windowCliUsage } from '../index.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-omp-accounting-${process.pid}`)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

const now = Date.now()
const line = JSON.stringify
const session = (id, at = now - 3600000) => ({ type: 'session', id, timestamp: new Date(at).toISOString() })
const message = (id, at, provider, model, usage) => ({
  type: 'message',
  id,
  timestamp: new Date(at).toISOString(),
  message: { role: 'assistant', provider, model, timestamp: at, usage },
})
// `cost` is omitted entirely when undefined, which is the distinction this
// suite is about: absent is unknown, zero is a reported price.
const usage = (input, output, cost, cacheRead = 0) => ({
  input,
  output,
  cacheRead,
  cacheWrite: 0,
  totalTokens: input + output + cacheRead,
  ...(cost === undefined ? {} : { cost: { total: cost } }),
})
const writeSession = (dir, name, entries) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.jsonl`), entries.map(line).join('\n'), 'utf8')
}

// --- 1. An absent cost is unknown; an explicit zero cost is known.
const zeroDir = join(root, 'zero', '-project')
writeSession(zeroDir, 'session', [
  session('zero'),
  message('e1', now - 60000, 'nous', 'm1', usage(10, 1, 0)),
])
const zero = readOmpCliUsage(join(root, 'zero'))
assertEqual(zero.available, true, 'the explicit-zero session is read')
assertEqual(zero.capabilities.cost, true, 'an explicit $0 cost is advertised as known')
assertEqual(zero.costUsd, 0, 'an explicit $0 cost stays zero')
assertEqual(zero.sessions[0].costKnown, true, 'the session with a $0 request is cost-known')
assertEqual(zero.timeline[0].costKnown, true, 'the $0 request is cost-known')
const zeroPlans = await computePlans({ omp: { monthlyBudgetUsd: 10 } }, { omp: zero }, {}, now)
assertEqual(zeroPlans.omp?.metric, 'cost', 'a known $0 cost still supports a cost plan')
assertEqual(zeroPlans.omp?.usedUsd, 0, 'the cost plan shows the reported zero')

const absentDir = join(root, 'absent', '-project')
writeSession(absentDir, 'session', [
  session('absent'),
  message('e1', now - 60000, 'nous', 'm1', usage(10, 1, undefined)),
])
const absent = readOmpCliUsage(join(root, 'absent'))
assertEqual(absent.available, true, 'the costless session is read')
assertEqual(absent.capabilities.cost, false, 'a missing cost is not advertised as known')
assertMatch(absent.capabilities.costReason ?? '', /cost/i, 'the missing cost carries a reason')
assertEqual(absent.sessions[0].costKnown, false, 'the costless session is unknown')
assertEqual(absent.timeline[0].costKnown, false, 'the costless request is unknown')
assertEqual(absent.timeline[0].costUsd, undefined, 'a missing cost is not stored as $0')
const absentPlans = await computePlans({ omp: { monthlyBudgetUsd: 10 } }, { omp: absent }, {}, now)
assertEqual(absentPlans.omp, undefined, 'a cost plan is withheld while cost is unknown')

// --- 2. model_usage is one model call but not a turn.
const turnsDir = join(root, 'turns', '-project')
writeSession(turnsDir, 'session', [
  session('turns'),
  message('a1', now - 120000, 'nous', 'm1', usage(10, 1, 0)),
  {
    type: 'model_usage',
    id: 'mu1',
    timestamp: new Date(now - 60000).toISOString(),
    provider: 'nous',
    model: 'm1',
    usage: usage(5, 1, 0),
  },
])
const calls = readOmpCliUsage(join(root, 'turns'))
const auxiliary = calls.timeline.find((row) => row.turns === 0)
assert(auxiliary, 'the model_usage request is reported as a zero-turn event')
assertEqual(auxiliary.modelCalls, 1, 'the model_usage request is still one model call')
assertEqual(auxiliary.totalTokens, 6, 'the model_usage tokens are counted')
assertEqual(calls.turns, 1, 'only the assistant message counts as a session turn')
assertEqual(calls.modelCalls, 2, 'both requests count as model calls')
assertEqual(calls.models.find((model) => model.id === 'nous/m1')?.turns, 1, 'the model row counts one turn')
assertEqual(calls.models.find((model) => model.id === 'nous/m1')?.modelCalls, 2, 'the model row counts both calls')
assertEqual(calls.sessions[0].turns, 1, 'the session row counts one turn')

// --- 3. Model ids are qualified once, never doubled or dropped.
const idsDir = join(root, 'ids', '-project')
writeSession(idsDir, 'session', [
  session('ids'),
  message('i1', now - 60000, 'nous', 'm1', usage(1, 1, 0)),
  message('i2', now - 50000, 'openai-codex', 'openai/openai-codex/gpt-5', usage(2, 1, 0)),
  message('i3', now - 40000, 'openai-codex', 'gpt-5', usage(3, 1, 0)),
  message('i4', now - 30000, '', '', usage(4, 1, 0)),
  message('i5', now - 20000, 'nous', '', usage(5, 1, 0)),
])
const ids = new Set(readOmpCliUsage(join(root, 'ids')).models.map((model) => model.id))
for (const expected of ['nous/m1', 'openai/openai-codex/gpt-5', 'openai-codex/gpt-5', 'omp', 'nous']) {
  assert(ids.has(expected), `model id ${expected} is reported`)
}
assert(![...ids].some((id) => id.startsWith('openai-codex/openai/')), 'a provider-qualified model is not prefixed twice')

// --- 4. Duplicate session ids keep windowed rows equal to the headline.
const duplicateDir = join(root, 'duplicate', '-project')
writeSession(duplicateDir, 'first', [
  session('dup'),
  message('d1', now - 600000, 'nous', 'm1', usage(10, 1, 0)),
])
writeSession(duplicateDir, 'second', [
  session('dup'),
  message('d2', now - 1200000, 'nous', 'm1', usage(20, 2, 0)),
])
const duplicate = readOmpCliUsage(join(root, 'duplicate'))
assertEqual(duplicate.totalTokens, 33, 'both files with the same session id are counted once each')
const duplicateWindow = windowCliUsage(duplicate, now - 3600000, 'omp', 0.0416667)
assertEqual(duplicateWindow.totalTokens, 33, 'the window keeps both duplicate-id requests')
assertEqual(
  duplicateWindow.sessions.reduce((sum, row) => sum + row.totalTokens, 0),
  duplicateWindow.totalTokens,
  'windowed duplicate-id rows sum to the headline instead of doubling it',
)

rmSync(root, { recursive: true, force: true })
console.log('ok  omp-accounting.test')
