/**
 * Verified accounting defects in the OMP continuation dedupe and the Grok
 * usage reader: identity-based continuation dedupe, missing `updatedAt`
 * fallback, windowed daily agreement and the dashboard model table's
 * cost-known rule. Every fixture is local and built in a temp directory.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computePlans, readGrokCliUsage, readOmpCliUsage, renderUsageHtml, windowGrokUsage } from '../index.js'
import { assert, assertEqual } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-omp-grok-accounting-${process.pid}`)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

const tests = []
const test = (name, body) => tests.push([name, body])
const line = (value) => JSON.stringify(value)

// OMP transcript rows. One token per row keeps the expected sums obvious. The
// standard row carries a numeric message.timestamp plus a top-level ISO stamp;
// `isoOnlyRows` mirror real transcripts that stamp only inside the message.
const T = Date.parse('2026-12-01T00:00:00Z')
const at10 = T + 10 * 3600000
const at12 = T + 12 * 3600000
const at13 = T + 13 * 3600000
const at14 = T + 14 * 3600000
const ompUsage = (total) => ({ input: total, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } })
const ompEvent = (id, at, total = 10) => ({
  type: 'message',
  id,
  timestamp: new Date(at).toISOString(),
  message: { role: 'assistant', provider: 'nous', model: 'm1', timestamp: at, usage: ompUsage(total) },
})
const ompEventIsoOnly = (id, at, total = 10) => ({
  type: 'message',
  id,
  message: { role: 'assistant', provider: 'nous', model: 'm1', timestamp: new Date(at).toISOString(), usage: ompUsage(total) },
})
const ompSession = (id, extra = {}) => ({ type: 'session', id, timestamp: new Date(T).toISOString(), ...extra })

// Grok usage.json pieces. Turn usage mirrors the session block the way the CLI
// persists it, so per-turn sums and session totals agree.
const grokUsage = (input, output) => ({ inputTokens: input, outputTokens: output })
const writeGrokSession = (grokRoot, name, body) => {
  const dir = join(grokRoot, 'workspace', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'usage.json'), JSON.stringify(body), 'utf8')
}

test('omp continuation dedupe survives clock skew (identity, not time)', () => {
  const dir = join(root, 'omp', 'skew')
  mkdirSync(dir, { recursive: true })
  // The parent's last row (13:00) is newer than the fork stamp (12:00), so a
  // pure timestamp rule resurrects the copy; identity must remove it.
  writeFileSync(join(dir, 'parent.jsonl'), [
    ompSession('skew-parent'),
    ompEvent('cp1', at10),
    ompEvent('cp2', at13),
  ].map(line).join('\n'), 'utf8')
  writeFileSync(join(dir, 'continuation.jsonl'), [
    ompSession('skew-cont', { timestamp: new Date(at12).toISOString(), continuationOf: 'skew-parent' }),
    ompEvent('cp1', at10),
    ompEvent('cp2', at13),
    ompEvent('own1', at14),
  ].map(line).join('\n'), 'utf8')
  const view = readOmpCliUsage(dir)
  assertEqual(view.totalTokens, 30, 'the 13:00 copy is deduped by identity even though it is newer than the fork stamp')
  assertEqual(view.sessionCount, 2, 'both the parent and the continuation are listed')
})

test('omp continuation dedupe survives a missing header timestamp', () => {
  const dir = join(root, 'omp', 'stampless-header')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'parent.jsonl'), [
    ompSession('stampless-parent'),
    ompEvent('cp1', at10),
    ompEvent('cp2', at13),
  ].map(line).join('\n'), 'utf8')
  writeFileSync(join(dir, 'continuation.jsonl'), [
    { type: 'session', id: 'stampless-cont', continuationOf: 'stampless-parent' },
    ompEvent('cp1', at10),
    ompEvent('cp2', at13),
    ompEvent('own2', at14),
  ].map(line).join('\n'), 'utf8')
  const view = readOmpCliUsage(dir)
  assertEqual(view.totalTokens, 30, 'identification comes from the parent transcript, not the header stamp')
})

test('omp continuation dedupe matches rows stamped with ISO strings only', () => {
  const dir = join(root, 'omp', 'iso-stamps')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'parent.jsonl'), [
    ompSession('iso-parent'),
    ompEventIsoOnly('ip1', at10),
  ].map(line).join('\n'), 'utf8')
  writeFileSync(join(dir, 'continuation.jsonl'), [
    ompSession('iso-cont', { timestamp: new Date(at12).toISOString(), continuationOf: 'iso-parent' }),
    ompEventIsoOnly('ip1', at10),
    ompEvent('own3', at14),
  ].map(line).join('\n'), 'utf8')
  const view = readOmpCliUsage(dir)
  assertEqual(view.totalTokens, 20, 'the ISO-stamped copy is matched by id, not by an unparseable timestamp')
  assert(view.timeline.every((event) => event.at > 0), 'ISO message timestamps parse for remaining time comparisons')
})

test('omp keeps an own request stamped exactly at the fork time', () => {
  const dir = join(root, 'omp', 'equal-stamp')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'parent.jsonl'), [
    ompSession('fork-parent'),
    ompEvent('cp1', at10),
  ].map(line).join('\n'), 'utf8')
  writeFileSync(join(dir, 'continuation.jsonl'), [
    ompSession('fork-cont', { timestamp: new Date(at12).toISOString(), continuationOf: 'fork-parent' }),
    ompEvent('cp1', at10),
    ompEvent('own4', at12),
  ].map(line).join('\n'), 'utf8')
  const view = readOmpCliUsage(dir)
  assertEqual(view.totalTokens, 20, 'identity dedupes the copy while the timestamp-equal own request still counts')
})

test('omp timestamp fallback rules are defined for equal, missing and out-of-order stamps', () => {
  const dir = join(root, 'omp', 'fallback')
  mkdirSync(dir, { recursive: true })
  // No parent file exists, so only the fork timestamp can dedupe. Defined
  // fallback behaviour: stamps strictly older than the fork are skipped (also
  // when they arrive as ISO strings), equal stamps are skipped too, and newer
  // or missing stamps count because there is nothing safer to compare against.
  writeFileSync(join(dir, 'continuation.jsonl'), [
    ompSession('fallback-cont', { timestamp: new Date(at12).toISOString(), continuationOf: 'ghost-parent' }),
    ompEventIsoOnly('g1', at10),
    ompEvent('g2', at12),
    ompEventIsoOnly('g3', at13),
    { type: 'message', id: 'g4', message: { role: 'assistant', provider: 'nous', model: 'm1', usage: ompUsage(10) } },
    ompEvent('g5', at14),
  ].map(line).join('\n'), 'utf8')
  const view = readOmpCliUsage(dir)
  assertEqual(view.totalTokens, 30, 'older-and-equal copies fall back to the fork stamp; newer, stampless and own rows count')
})

test('grok sessions without a top-level updatedAt stay in windows and budgets', async () => {
  const grokRoot = join(root, 'grok-windowless')
  writeGrokSession(grokRoot, 'stampless', {
    // No `updatedAt` at this level; only the session block carries an end.
    session: { endedAt: '2026-10-17T09:00:00Z', ...grokUsage(10, 2), costUsdTicks: 1000000000 },
    turns: [],
  })
  const full = readGrokCliUsage(grokRoot)
  assertEqual(full.sessions[0]?.endedAt, Date.parse('2026-10-17T09:00:00Z'),
    'the session end falls back to the session block instead of 0')
  const sinceMs = Date.parse('2026-10-17T00:00:00Z')
  assertEqual(windowGrokUsage(full, sinceMs, 7).sessionCount, 1, 'the session survives a window cutoff')
  const plans = await computePlans({ grok: { monthlyBudgetUsd: 10 } }, { grok: full }, {}, Date.parse('2026-10-18T00:00:00Z'))
  assertEqual(plans.grok?.periodTokens, 12, 'the session is measured into the billing period')
})

test('grok windowed daily sums equal the window total at a mid-day cutoff', () => {
  const grokRoot = join(root, 'grok-window-daily')
  writeGrokSession(grokRoot, 'early', {
    updatedAt: '2026-10-17T08:00:00Z',
    session: { endedAt: '2026-10-17T08:00:00Z', ...grokUsage(10, 1) },
    turns: [{ turnNumber: 1, endedAt: '2026-10-17T08:00:00Z', ...grokUsage(10, 1) }],
  })
  writeGrokSession(grokRoot, 'late', {
    updatedAt: '2026-10-17T14:00:00Z',
    session: { endedAt: '2026-10-17T14:00:00Z', ...grokUsage(30, 3) },
    turns: [
      { turnNumber: 1, endedAt: '2026-10-16T22:00:00Z', ...grokUsage(20, 2) },
      { turnNumber: 2, endedAt: '2026-10-17T14:00:00Z', ...grokUsage(10, 1) },
    ],
  })
  const full = readGrokCliUsage(grokRoot)
  assertEqual(full.daily.map((day) => [day.date, day.totalTokens]), [['2026-10-16', 22], ['2026-10-17', 22]],
    'the full view still buckets every turn onto its own day')
  const windowed = windowGrokUsage(full, Date.parse('2026-10-17T12:00:00Z'), 7)
  assertEqual(windowed.totalTokens, 33, 'the window counts the whole post-cutoff session')
  const dailySum = windowed.daily.reduce((sum, day) => sum + day.totalTokens, 0)
  assertEqual(dailySum, windowed.totalTokens, 'the chart and the window total measure the same sessions')
  assertEqual(windowed.daily.map((day) => [day.date, day.totalTokens]), [['2026-10-16', 22], ['2026-10-17', 11]],
    'pre-cutoff sessions stop leaking into the chart and turn days survive the window')
})

test('grok model table dashes unknown cost like the cost card', () => {
  const grokRoot = join(root, 'grok-model-cost')
  writeGrokSession(grokRoot, 'uncosted', {
    updatedAt: '2026-10-17T12:00:00Z',
    session: { endedAt: '2026-10-17T12:00:00Z', ...grokUsage(10, 2), modelUsage: { 'grok-4.7': grokUsage(10, 2) } },
    turns: [],
  })
  const summary = { providers: [], models: [], turns: 0, recent: [], ledgerFile: 'x' }
  const tableSection = (html) => {
    const start = html.indexOf('Grok usage by model')
    const end = html.indexOf('<h2>', start)
    return html.slice(start, end)
  }
  const unknown = renderUsageHtml(summary, T, [], '', { grok: readGrokCliUsage(grokRoot) }, {})
  assert(unknown.includes('<h2>Grok usage by model</h2>'), 'the model table renders')
  assert(!tableSection(unknown).includes('$0.0000'), 'an unknown cost is never printed as $0.0000')
  assert(unknown.includes('Grok CLI cost</div><div class="v">—</div>'), 'the card still dashes')
  rmSync(grokRoot, { recursive: true, force: true })
  writeGrokSession(grokRoot, 'priced', {
    updatedAt: '2026-10-17T12:00:00Z',
    session: { endedAt: '2026-10-17T12:00:00Z', ...grokUsage(10, 2), costUsdTicks: 1234000000, modelUsage: { 'grok-4.7': { ...grokUsage(10, 2), costUsdTicks: 1234000000 } } },
    turns: [],
  })
  const known = renderUsageHtml(summary, T, [], '', { grok: readGrokCliUsage(grokRoot) }, {})
  assert(tableSection(known).includes('$0.1234'), 'a known cost still prints in the model table')
})

let failed = 0
for (const [name, body] of tests) {
  try {
    await body()
    console.log(`ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}\n  ${error?.message ?? error}`)
  }
}
rmSync(root, { recursive: true, force: true })
if (failed > 0) process.exitCode = 1
else console.log('ok  omp-grok-accounting.test')
