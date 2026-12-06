/**
 * Hermes route: stream-json text and usage, the configured default model,
 * `hermes insights` accounting, `hermes usage --json` windows, and sign-in.
 * Every fixture is local; no account, network or installed Hermes is used.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SignInManager, apply, parseHermesInsights } from '../index.js'
import { selectUsage } from '../src/usage-data.js'
import { drain, mount, textOf, turn } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-hermes-${process.pid}`)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
const stub = join(root, 'hermes-stub.mjs')
writeFileSync(
  stub,
  `import { readFileSync } from 'node:fs'
const command = process.argv[2]
const argument = (flag) => { const index = process.argv.indexOf(flag); return index >= 0 ? process.argv[index + 1] : undefined }
const say = (value) => console.log(JSON.stringify(value))
if (command === 'chat') {
  const promptFile = argument('--query-file')
  const prompt = promptFile ? readFileSync(promptFile, 'utf8') : argument('-q') || ''
  say({ type: 'text', text: prompt.includes('PROMPT-CHECK') ? 'PROMPT-OK' : 'PROMPT-MISSING' })
  say({ type: 'result', exit_code: 0, text: 'PROMPT-OK', tokens: { input: 1, output: 1, total: 2 } })
} else if (command === 'config-fail') {
  console.log('Error: model.default is not set')
  process.exitCode = 1
} else if (command === 'config') {
  say('anthropic/claude-sonnet-4.6')
} else if (command === 'events') {
  say({ type: 'system', subtype: 'init', model: 'anthropic/claude-sonnet-4.6', session_id: 'session-1' })
  say({ type: 'text', text: 'HERMES-' })
  say({ type: 'text', text: 'OK' })
  say({ type: 'tool_use', name: 'read_file', input: { path: 'README.md' } })
  say({ type: 'tool_result', name: 'read_file', output: 'contents', duration_ms: 2, is_error: false })
  say({ type: 'result', session_id: 'session-1', exit_code: 0, text: 'HERMES-OK', tokens: { input: 10, output: 2, total: 18, cache_read: 5, cache_write: 1 }, duration_ms: 20 })
} else if (command === 'partial') {
  say({ type: 'text', text: 'PARTIAL' })
} else if (command === 'replay') {
  say({ type: 'text', text: 'HERMES-' })
  say({ type: 'result', session_id: 'session-replay', exit_code: 0, text: 'HERMES-OK', replay_gap: true, tokens: { input: 2, output: 2, total: 4 } })
} else if (command === 'final') {
  say({ type: 'result', session_id: 'session-2', exit_code: 0, text: 'FINAL-ONLY', tokens: { input: 1, output: 1, total: 2, cache_read: 0, cache_write: 0 } })
} else if (command === 'quota-fail') {
  say({ type: 'result', session_id: 'session-3', exit_code: 1, text: 'PARTIAL', tokens: { input: 1, output: 1, total: 2 }, error: 'quota exhausted' })
} else if (command === 'insights') {
  console.log('  \\u001b[36m📊 Hermes Insights\\u001b[0m')
  console.log('  Sessions:          3            Messages:        12')
  console.log('  Input tokens:      1,200        Output tokens:   300')
  console.log('  Total tokens:      1,700')
  console.log('  Estimated:          $0.0450')
} else if (command === 'insights-free') {
  console.log('  Sessions:          1            Messages:        2')
  console.log('  Input tokens:      10           Output tokens:   5')
  console.log('  Total tokens:      15')
  console.log('  Included:           1 session(s) (subscription — no provider invoice)')
} else if (command === 'usage') {
  say({ provider: 'openai-codex', source: 'usage_api', plan: 'Plus', windows: [
    { label: 'Session', used_percent: 37, resets_at: '2026-12-01T21:00:00+00:00', detail: null },
    { label: 'Weekly', used_percent: 12.5, resets_at: null, detail: 'resets weekly' },
    { label: 'Unknown', used_percent: null, resets_at: null, detail: null },
  ] })
} else if (command === 'status') {
  console.log('  OpenAI Codex  \\u001b[32m✓\\u001b[0m logged in')
} else if (command === 'status-expired') {
  console.log('  OpenAI Codex  ✓ expired')
} else if (command === 'status-key') {
  console.log('  OpenRouter  \u001b[32m✓\u001b[0m sk-or-v1...7890')
} else if (command === 'status-out') {
  console.log('  OpenAI Codex  ✗ not logged in (run: hermes model)')
} else if (command === 'auth') {
  console.log('Open https://example.test/device and confirm code ABCD-1234')
} else {
  console.log('unknown command')
  process.exitCode = 2
}
`,
  'utf8',
)

let defaultRoutes
apply(
  {
    logger: { info() {}, warn() {} },
    llm: { registerAdapter: (names) => { defaultRoutes = names } },
    inject() {},
    effect() {},
  },
  { cwd: root, usageFile: join(root, 'default-ledger.json'), providers: { grok: false, codex: false, opencode: false, omp: false } },
)
assertEqual(defaultRoutes, ['hermes'], 'hermes is an enabled default route')

const { adapter } = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: false,
    omp: false,
    hermes: {
      bin: process.execPath,
      listArgs: [stub, 'config'],
      insightsArgs: [stub, 'insights'],
      quotaArgs: [stub, 'usage'],
      statusArgs: [stub, 'status'],
      loginArgs: [stub, 'auth'],
    },
  },
})

const models = await adapter.listModels('hermes')
assertEqual(models, [{ provider: 'hermes', id: 'anthropic/claude-sonnet-4.6', name: 'anthropic/claude-sonnet-4.6' }], 'the configured default model fills the picker')

const resolved = await adapter.resolveModel('hermes', 'anthropic/claude-sonnet-4.6')
assertEqual(resolved.name, 'anthropic/claude-sonnet-4.6', 'resolved metadata keeps the model id')
assertEqual(resolved.context.contextWindow, 200000, 'with no published limit the harness default is used')
assertEqual(resolved.reasoning.efforts.map((effort) => effort.id), ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'the documented reasoning levels are offered')
assertEqual(adapter.limitsFor('hermes', 'anthropic/claude-sonnet-4.6').source, 'harness default: Hermes CLI publishes no per-model limits', 'the limit source is explicit')

const args = adapter.config.providers.hermes.buildArgs('anthropic/claude-sonnet-4.6', 'prompt', '/tmp/prompt.txt', {
  images: ['/tmp/image.png'],
  provider: 'anthropic',
  effort: 'high',
  yolo: true,
  source: 'tool',
})
for (const expected of ['chat', '--query-file', '/tmp/prompt.txt', '--format', 'stream-json', '--oneshot', '--source', 'tool', '-m', 'anthropic/claude-sonnet-4.6', '--provider', 'anthropic', '--reasoning', 'high', '--yolo', '--image', '/tmp/image.png']) {
  assert(args.includes(expected), `the Hermes launch includes ${expected}`)
}

adapter.config.providers.hermes.binArgs = [stub]
const launched = await drain(adapter, turn('hermes', 'anthropic/claude-sonnet-4.6', 'PROMPT-CHECK'))
adapter.config.providers.hermes.binArgs = []
assertEqual(launched.error, null, 'the default launch starts successfully')
assertEqual(textOf(launched), 'PROMPT-OK', 'the default launch writes the prompt file and Hermes reads it')

adapter.config.providers.hermes.buildArgs = () => [stub, 'events']
const streamed = await drain(adapter, turn('hermes', 'anthropic/claude-sonnet-4.6'))
assertEqual(streamed.error, null, 'the Hermes turn succeeds')
assertEqual(textOf(streamed), 'HERMES-OK', 'text deltas stream once; the result envelope does not duplicate them')
assertEqual(
  streamed.chunks.find((chunk) => chunk.type === 'usage')?.usage,
  { inputTokens: 10, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 1, reasoningTokens: 0, totalTokens: 18 },
  'stream-json token counters map onto the harness vocabulary',
)
assertEqual(streamed.chunks.at(-1)?.reason.kind, 'stop', 'a normal Hermes turn finishes as stop')

adapter.config.providers.hermes.buildArgs = () => [stub, 'partial']
const partialExit = await drain(adapter, turn('hermes', 'anthropic/claude-sonnet-4.6'))
assertMatch(partialExit.error ?? '', /terminal result/, 'an exit after partial deltas without a result is a failed turn')

adapter.config.providers.hermes.buildArgs = () => [stub, 'replay']
const replayed = await drain(adapter, turn('hermes', 'anthropic/claude-sonnet-4.6'))
assertEqual(textOf(replayed), 'HERMES-OK', 'a replay gap appends the missing suffix from the result')
assertEqual(replayed.error, null, 'a replayed completion is still successful')

adapter.config.providers.hermes.buildArgs = () => [stub, 'final']
const finalOnly = await drain(adapter, turn('hermes', 'anthropic/claude-sonnet-4.6'))
assertEqual(textOf(finalOnly), 'FINAL-ONLY', 'the result text recovers a reply when no deltas arrive')
assertEqual(finalOnly.error, null, 'a completed result with no deltas is still a finished turn')

adapter.config.providers.hermes.buildArgs = () => [stub, 'quota-fail']
const failed = await drain(adapter, turn('hermes', 'anthropic/claude-sonnet-4.6'))
assertMatch(failed.error ?? '', /quota exhausted/, 'a failed result surfaces the CLI error')

const insights = parseHermesInsights(
  [
    '  Sessions:          3            Messages:        12',
    '  Input tokens:      1,200        Output tokens:   300',
    '  Total tokens:      1,700',
    '  Estimated:          $0.0450',
  ].join('\n'),
  7,
)
assertEqual(insights.available, true, 'insights makes Hermes accounting available')
assertEqual([insights.sessionCount, insights.inputTokens, insights.outputTokens, insights.totalTokens, insights.costUsd], [3, 1200, 300, 1700, 0.045], 'insights totals and estimated cost are read')
assertEqual(insights.capabilities.cost, true, 'a reported estimate marks cost as available')

const freeInsights = parseHermesInsights(
  ['  Sessions:          1            Messages:        2', '  Input tokens:      10           Output tokens:   5', '  Total tokens:      15', '  Included:           1 session(s) (subscription — no provider invoice)'].join('\n'),
  7,
)
assertEqual(freeInsights.capabilities.cost, false, 'a subscription-only window reports no fabricated cost')
assertMatch(freeInsights.capabilities.costReason, /no estimated cost/, 'the missing cost explains itself')

const subCent = parseHermesInsights(
  ['Sessions: 1', 'Input tokens: 10', 'Output tokens: 1', 'Total tokens: 11', 'Estimated: ~$<0.0001'].join('\n'),
  7,
)
assertEqual(subCent.capabilities.cost, true, 'a sub-cent estimate is still a reported cost')
assertEqual(subCent.costUpperBoundUsd, 0.0001, 'the sub-cent bound is kept as an upper bound')
assertEqual(subCent.costUsd, undefined, 'a bound never poses as a measured cost')
assertEqual(subCent.costApprox, true, 'the estimate is marked approximate')
assertMatch(parseHermesInsights('No sessions found', 36500).note, /this range/, 'all-time empty usage does not say 36500 days')

const cli = await adapter.cliUsage(0)
assertEqual(cli.hermes.available, true, 'cli usage carries Hermes insights')
assertEqual(cli.hermes.totalTokens, 1700, 'cli usage carries the whole-day token total')
assertEqual(cli.hermes.quotas[0].provider, 'openai-codex', 'the upstream provider is named')
assertEqual(cli.hermes.quotas[0].plan, 'Plus', 'the plan is kept')
assertEqual(cli.hermes.quotas[0].limits[0].usedPercent, 37, 'a used percentage is reported')
assertEqual(cli.hermes.quotas[0].limits[0].resetsAt, Date.parse('2026-12-01T21:00:00+00:00'), 'an ISO reset becomes a timestamp')
assertEqual(cli.hermes.quotas[0].limits[1].usedPercent, 12.5, 'a remaining-only window keeps its percentage')
assertEqual(cli.hermes.quotas[0].limits[2].usedPercent, undefined, 'an unreported window stays unknown')
assertEqual(cli.hermes.quotas[0].limits[1].status, 'resets weekly', 'a free-text detail is kept')
const hermesView = selectUsage({ generatedAt: Date.now(), cliUsage: { hermes: cli.hermes } }, { provider: 'hermes', days: 7 })
assertEqual(hermesView.cacheAvailable, true, 'the reconciled cache slice counts as reported cache instead of a claimed-unavailable counter')
assertEqual(hermesView.totals.totalTokens, 1700, 'the whole-day token total survives the view projection')

const hermesHome = join(root, 'custom-hermes')
mkdirSync(join(hermesHome, 'bin'), { recursive: true })
const homeLauncher = join(hermesHome, 'bin', process.platform === 'win32' ? 'hermes.exe' : 'hermes')
writeFileSync(homeLauncher, '', 'utf8')
process.env.HERMES_HOME = hermesHome
const homeMounted = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: false,
    omp: false,
    hermes: {},
  },
})
delete process.env.HERMES_HOME
assertEqual(homeMounted.adapter.config.providers.hermes.bin, homeLauncher, 'HERMES_HOME/bin is discovered before the default install path')

const failedConfig = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: false,
    omp: false,
    hermes: { bin: process.execPath, listArgs: [stub, 'config-fail'] },
  },
})
assertEqual(await failedConfig.adapter.listModels('hermes'), [], 'a failed config probe never becomes a model id')

const missing = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: false,
    omp: false,
    hermes: { bin: join(root, 'definitely-missing-hermes.exe') },
  },
})
const fallback = await Promise.race([
  missing.adapter.listModels('hermes'),
  new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
])
assert(Array.isArray(fallback), 'a missing Hermes binary does not leave model discovery hanging')
assertEqual(fallback.length, 0, 'a missing binary and no pinned models leaves the picker empty instead of spawning interactive Hermes')

const defaultStatus = new SignInManager({ cwd: root, providers: { hermes: { bin: process.execPath } } })
assertEqual(defaultStatus.routeFor('hermes').statusArgs, ['status', '--full'], 'the default status probe reads provider rows')

const clampedImages = mount({
  providers: {
    grok: false,
    codex: false,
    opencode: false,
    omp: false,
    hermes: { bin: process.execPath, imageLimit: 3 },
  },
})
assertEqual(clampedImages.adapter.config.providers.hermes.imageLimit, 1, 'Hermes is clamped to its one-image transport')

const signedIn = new SignInManager({
  cwd: root,
  providers: { hermes: { bin: process.execPath, statusArgs: [stub, 'status'] } },
})
assertEqual((await signedIn.status('hermes')).signedIn, true, 'a logged-in provider in status counts as signed in')
assertEqual(signedIn.routeFor('hermes').loginArgs, ['auth', 'add', 'openai-codex', '--type', 'oauth', '--no-browser'], 'Hermes defaults to the headless Codex device flow')
const signedOut = new SignInManager({
  cwd: root,
  providers: { hermes: { bin: process.execPath, statusArgs: [stub, 'status-out'] } },
})
assertEqual((await signedOut.status('hermes')).signedIn, false, 'a signed-out status does not count as signed in')
const keyed = new SignInManager({
  cwd: root,
  providers: { hermes: { bin: process.execPath, statusArgs: [stub, 'status-key'] } },
})
assertEqual((await keyed.status('hermes')).signedIn, true, 'an API-key provider row counts as signed in')
const expired = new SignInManager({
  cwd: root,
  providers: { hermes: { bin: process.execPath, statusArgs: [stub, 'status-expired'] } },
})
assertEqual((await expired.status('hermes')).signedIn, false, 'an expired credential row does not count as signed in')

rmSync(root, { recursive: true, force: true })
console.log('ok  hermes.test')
