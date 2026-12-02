/**
 * Catalog and source-cache regressions:
 * - a cold OpenCode catalog answer (`data: []`) must be retried instead of
 *   pinning every model to the harness default for the full TTL;
 * - the catalog replaces the extra `opencode models` process, but an explicit
 *   readModels override still wins;
 * - parsed Grok sessions and the Codex catalog invalidate when the file changes;
 * - a budget plan keeps a profile's custom `opencodeStats.args`.
 */
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computePlans, readGrokCliUsage } from '../index.js'
import { drain, mount } from './_harness.mjs'
import { assert, assertEqual } from './_assert.mjs'

const root = mkdtempSync(join(tmpdir(), 'dsh-llm-cli-catalog-'))
const counter = join(root, 'launches')
writeFileSync(counter, '')
const catalogCli = join(root, 'catalog.mjs')
writeFileSync(
  catalogCli,
  `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const tag = process.argv[2] || 'none'
appendFileSync(${JSON.stringify(counter)}, tag + '\\n')
const seen = readFileSync(${JSON.stringify(counter)}, 'utf8').split('\\n').filter(line => line === 'catalog').length
console.log(JSON.stringify(seen === 1
  ? { data: [] }
  : { data: [{ providerID: 'opencode', id: 'cold-free', name: 'Cold Free', limit: { context: 1048576, output: 131072 } }] }))`,
  'utf8',
)

const catalog = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: { bin: process.execPath, modelInfoArgs: [catalogCli, 'catalog'], listArgs: [catalogCli, 'models'] },
  },
})
const models = await catalog.adapter.listModels('opencode')
assertEqual(models.map((model) => model.id), ['opencode/cold-free'], 'the retried catalog lists the model')
assertEqual(models[0].name, 'Cold Free', 'the catalog display name is retained')
assertEqual(
  catalog.adapter.limitsFor('opencode', 'opencode/cold-free').contextWindow,
  1048576,
  'a cold empty answer is retried instead of losing the published window',
)
const launches = readFileSync(counter, 'utf8').split('\n').filter(Boolean)
assertEqual(launches.filter((line) => line === 'catalog').length, 2, 'the empty catalog is retried once')
assert(!launches.includes('models'), 'the catalog replaces the separate opencode models process')

// A later empty answer keeps the last good catalog instead of degrading every
// model to the harness default.
writeFileSync(catalogCli, `console.log(JSON.stringify({ data: [] }))`, 'utf8')
catalog.adapter.opencodeModelInfo.at = 0
await catalog.adapter.listModels('opencode')
assertEqual(
  catalog.adapter.limitsFor('opencode', 'opencode/cold-free').contextWindow,
  1048576,
  'an empty refresh keeps the last good catalog',
)

// An explicit readModels override is a profile decision, not a fallback. Make
// the catalog nonempty so removing the override guard actually fails this test.
writeFileSync(
  catalogCli,
  `console.log(JSON.stringify({ data: [{ providerID: 'opencode', id: 'catalog-only', name: 'Catalog Only', limit: { context: 64000, output: 8000 } }] }))`,
  'utf8',
)
const override = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: {
      bin: process.execPath,
      modelInfoArgs: [catalogCli, 'catalog'],
      readModels: () => ['opencode/override'],
    },
  },
})
assertEqual(
  (await override.adapter.listModels('opencode')).map((model) => model.id),
  ['opencode/override'],
  'an explicit model reader wins over the catalog',
)

// Rewrites can keep both mtime and size (for example, within a Windows clock tick).
const fixedMtime = new Date('2026-01-01T00:00:00Z')
const rewrite = (file, value) => {
  writeFileSync(file, JSON.stringify(value))
  utimesSync(file, fixedMtime, fixedMtime)
}
const grokDir = join(root, 'grok')
const sessionDir = join(grokDir, 'workspace', 'session')
mkdirSync(sessionDir, { recursive: true })
const usageFile = join(sessionDir, 'usage.json')
const writeUsage = (input) => rewrite(usageFile, {
  updatedAt: fixedMtime.toISOString(),
  session: { inputTokens: input, outputTokens: 2, turnCount: 1, modelUsage: {} },
})
writeUsage(10)
assertEqual(readGrokCliUsage(grokDir).totalTokens, 12, 'the first Grok read is parsed')
writeUsage(20)
assertEqual(readGrokCliUsage(grokDir).totalTokens, 22, 'an edited Grok session is parsed again')

// The Codex catalog is cached but still follows a changed file.
const codexCatalog = join(root, 'models_cache.json')
rewrite(codexCatalog, { models: [{ slug: 'm', visibility: 'list', context_window: 100000 }] })
const codex = mount({ providers: { grok: false, opencode: false, codex: { bin: process.execPath, modelsCacheFile: codexCatalog } } })
assertEqual(codex.adapter.limitsFor('codex', 'm').contextWindow, 100000, 'the Codex catalog is read')
rewrite(codexCatalog, { models: [{ slug: 'm', visibility: 'list', context_window: 200000 }] })
assertEqual(codex.adapter.limitsFor('codex', 'm').contextWindow, 200000, 'a rewritten Codex catalog is read again')

// A budget plan must scope the same stats invocation the dashboard uses,
// including a profile's custom columns/filters.
const statsLog = join(root, 'stats.log')
const statsCli = join(root, 'stats.mjs')
writeFileSync(statsCli, `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(statsLog)}, JSON.stringify(process.argv.slice(2)))
console.log(JSON.stringify({ tokens: { input: 5, output: 1 }, models: [], activity: [] }))`, 'utf8')
const plan = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: { bin: process.execPath, models: ['opencode/x'], statsArgs: [statsCli, '--json', '--models', '--custom', '--all', '--year', '2025'] },
  },
})
const plans = await computePlans({ opencode: { monthlyBudgetTokens: 1000 } }, {}, plan.adapter, Date.now())
const args = JSON.parse(readFileSync(statsLog, 'utf8'))
assert(args.includes('--custom'), 'the plan keeps custom stats arguments')
assert(!args.includes('--all'), 'the plan replaces the lifetime flag with a period')
assert(!args.includes('--year') && !args.includes('2025'), 'the plan replaces a calendar-year scope with a trailing period')
assert(args.includes('--days'), 'the plan scopes stats to its billing period')
assertEqual(plans.opencode.usedTokens, 6, 'the plan reads the scoped stats counters')

// History images beyond the route's limit are trimmed to the most recent
// attachments instead of failing every later turn. Only one message's own
// images can exceed the route limit.
const imageCli = join(root, 'image-cli.mjs')
writeFileSync(imageCli, `console.log(JSON.stringify({ type: 'text', part: { text: 'IMAGE-OK' } }))`, 'utf8')
const readIds = []
const attachments = {
  async readImage(ref) {
    readIds.push(ref.attachmentId)
    return { ref: { mediaType: 'image/png' }, data: new Uint8Array([1, 2, 3]) }
  },
}
let captured
const vision = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: { bin: process.execPath, buildArgs: (_model, prompt, _file, execution) => {
      captured = { images: execution.images, prompt }
      return [imageCli]
    } },
  },
}, { attachments })
const image = (id) => ({ type: 'image', attachment: { attachmentId: id } })
const historyTurn = await drain(vision.adapter, {
  provider: 'opencode',
  model: 'm',
  messages: [
    { role: 'user', content: [image('a')] },
    { role: 'assistant', content: 'seen' },
    { role: 'user', content: [image('b')] },
    { role: 'assistant', content: 'seen' },
    { role: 'user', content: 'and now?' },
  ],
})
assertEqual(historyTurn.error, null, 'older history images do not break a later turn')
assertEqual(captured.images.length, 1, 'OpenCode reattaches only its most recent historical image')
assertEqual(readIds, ['b'], 'only the most recent historical image is read')
assert(
  /\[user\]\n\[image omitted from this request\][\s\S]*\[user\]\n\[image supplied separately with this request\]/.test(captured.prompt),
  'the omitted label stays on the older turn and the supplied label on the current one',
)

const tooMany = await drain(vision.adapter, {
  provider: 'opencode',
  model: 'm',
  messages: [{ role: 'user', content: [image('a'), image('b')] }],
})
assert(/one image/.test(tooMany.error ?? ''), 'a single message over the route limit is still refused')

// OpenCode's `--days N` is calendar-day based, and its token `output` excludes
// reasoning. Cover the trailing window and report every counter.
const ocStatsLog = join(root, 'oc-stats.log')
const ocStatsCli = join(root, 'oc-stats.mjs')
writeFileSync(ocStatsCli, `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(ocStatsLog)}, JSON.stringify(process.argv.slice(2)))
console.log(JSON.stringify({
  tokens: { input: 100, output: 20, reasoning: 10, cache: { read: 50, write: 5 } },
  models: [{ model: { providerID: 'opencode', id: 'm', variant: 'default' }, steps: 2,
    tokens: { input: 100, output: 20, reasoning: 10, cache: { read: 50, write: 5 } }, cost: 0.5 }],
  activity: [], sessions: 1, prompts: 1, steps: 2, cost: 0.5,
}))`, 'utf8')
const oc = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: { bin: process.execPath, models: ['opencode/m'], statsArgs: [ocStatsCli, '--json'] },
  },
})
const ocUsage = await oc.adapter.cliUsage(1)
assertEqual(ocUsage.opencode.outputTokens, 30, 'OpenCode reasoning is counted as output')
assertEqual(ocUsage.opencode.reasoningTokens, 10, 'reasoning remains separately identifiable')
assertEqual(ocUsage.opencode.totalTokens, 185, 'OpenCode totals include reasoning and cache writes')
assertEqual(ocUsage.opencode.models[0].outputTokens, 30, 'per-model output includes reasoning')
assertEqual(ocUsage.opencode.models[0].totalTokens, 185, 'per-model totals include every counter')
const ocArgs = JSON.parse(readFileSync(ocStatsLog, 'utf8'))
assert(ocArgs.includes('--days') && ocArgs[ocArgs.indexOf('--days') + 1] === '2', '24h requests two calendar days')
assertEqual(ocUsage.windowDays, 1, 'the dashboard window stays 24h')
assertEqual(ocUsage.opencode.scopeDays, 2, 'the source scope states the extra day')

const tiny = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: { bin: process.execPath, imageMaxBytes: 1024 * 1024, buildArgs: () => [imageCli] },
  },
}, { attachments: { async readImage() { return { ref: { mediaType: 'image/png' }, data: new Uint8Array(1024 * 1024 + 1) } } } })
const oversized = await drain(tiny.adapter, {
  provider: 'opencode',
  model: 'm',
  messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'big' } }] }],
})
assert(/up to 1 MiB/.test(oversized.error ?? ''), 'the route-specific image byte limit is enforced')

console.log('ok  catalog-cache.test')
