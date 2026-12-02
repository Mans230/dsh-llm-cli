/**
 * omp route: native JSONL streaming, the published model catalog, session-file
 * accounting and provider quota reports. All fixtures are local; no account or
 * network is used.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SignInManager, apply, computePlans, readOmpCliUsage, windowCliUsage } from '../index.js'
import { drain, mount, textOf, turn } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(tmpdir(), `dsh-llm-cli-omp-${process.pid}`)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
const stub = join(root, 'omp-stub.mjs')
writeFileSync(
  stub,
  `const command = process.argv[2]
const say = (value) => console.log(JSON.stringify(value))
if (command === 'models') {
  say({ models: [
    { provider: 'nous', kind: 'chat', id: 'deepseek/x', selector: 'nous/deepseek/x', name: 'DeepSeek X', contextWindow: 1048576, maxTokens: 393216, thinking: ['low', 'max'], input: ['text', 'image'] },
    { provider: 'nous', kind: 'embedding', id: 'embed', selector: 'nous/embed', contextWindow: 8192, maxTokens: 2048 },
  ] })
} else if (command === 'models2') {
  say({ models: [{ provider: 'nous', kind: 'chat', id: 'deepseek/x', selector: 'nous/deepseek/x', contextWindow: 12345, maxTokens: 678, thinking: [] }] })
} else if (command === 'usage') {
  say({ reports: [
    { provider: 'openai-codex', metadata: { credentialId: 4, planType: 'team', email: 'do-not-leak@example.test' }, limits: [
      { id: 'openai-codex:primary', label: '5 hours', status: 'ok', window: { durationMs: 18000000, resetsAt: 1796155750000 }, amount: { usedFraction: 0.71, remainingFraction: 0.29 } },
      { id: 'openai-codex:secondary', label: '7 days', status: 'ok', window: { durationMs: 604800000 }, amount: { remainingFraction: 0.8 } },
      { id: 'openai-codex:unknown', label: 'unknown window', status: 'ok', amount: {} },
    ] },
  ] })
} else if (command === 'stdin') {
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => { input += chunk })
  process.stdin.on('end', () => {
    say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: input } })
    say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 1, output: 1, totalTokens: 2 } } })
  })
} else if (command === 'retry') {
  say({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'transient provider failure', usage: { input: 0, output: 0, totalTokens: 0 } } })
  say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'RECOVERED' } })
  say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 2, output: 1, totalTokens: 3 } } })
} else if (command === 'snapshot') {
  say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'SNAPSHOT' }], usage: { input: 2, output: 1, totalTokens: 3 } } })
} else if (command === 'snapshot-fail') {
  say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'SNAPSHOT' }], usage: { input: 2, output: 1, totalTokens: 3 } } })
  process.exitCode = 1
} else {
  const max = command === 'max'
  say({ type: 'session', id: 'session-1' })
  say({ type: 'message_start', message: { role: 'assistant', content: [{ type: 'text', text: 'IGNORED-SNAPSHOT' }], usage: { input: 0, output: 0, cacheRead: 0, totalTokens: 0 } } })
  if (max) {
    say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'PARTIAL' } })
  } else {
    say({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'plan' } })
    say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'OMP-' } })
    say({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'OK' } })
  }
  const message = { role: 'assistant', model: 'deepseek/x', provider: 'nous', stopReason: max ? 'length' : 'stop', usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 0, reasoningTokens: 1, totalTokens: 17, cost: { total: 0.01 } } }
  say({ type: 'message_end', message })
  say({ type: 'turn_end', message })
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
  { cwd: root, usageFile: join(root, 'default-ledger.json'), providers: { grok: false, codex: false, opencode: false, hermes: false } },
)
assertEqual(defaultRoutes, ['omp'], 'omp is an enabled default route')

const { adapter } = mount({
  ompUsageDir: join(root, 'sessions'),
  providers: {
    grok: false,
    codex: false,
    opencode: false,
    omp: {
      bin: process.execPath,
      modelInfoArgs: [stub, 'models'],
      quotaArgs: [stub, 'usage'],
      buildArgs: () => [stub, 'events'],
    },
  },
})
adapter.invalidateCaches()

const models = await adapter.listModels('omp')
assertEqual(models, [{ provider: 'omp', id: 'nous/deepseek/x', name: 'DeepSeek X' }], 'omp catalog filters non-chat models and keeps display names')

const resolved = await adapter.resolveModel('omp', 'nous/deepseek/x')
assertEqual(resolved.name, 'DeepSeek X', 'resolved metadata uses the catalog name')
assertEqual(resolved.context.contextWindow, 1048576, 'resolved metadata uses the published context window')
assertEqual(resolved.reasoning.efforts.map((effort) => effort.id), ['low', 'max'], 'published thinking levels become reasoning options')
const limits = adapter.limitsFor('omp', 'nous/deepseek/x')
assertEqual(limits.contextWindow, 1048576, 'limits use the published context')
assertEqual(limits.providerContextWindow, 1048576, 'the provider context is reported separately')
assertEqual(limits.maxOutputTokens, 393216, 'the published output limit is kept')
assertEqual(limits.source, 'omp model catalog', 'the source is identified')

const other = mount({
  providers: {
    grok: false, codex: false, opencode: false,
    omp: { bin: process.execPath, modelInfoArgs: [stub, 'models2'], buildArgs: () => [stub, 'events'] },
  },
})
await other.adapter.listModels('omp')
assertEqual(other.adapter.limitsFor('omp', 'nous/deepseek/x').contextWindow, 12345, 'a second adapter reads its own catalog')
assertEqual(adapter.limitsFor('omp', 'nous/deepseek/x').contextWindow, 1048576, 'catalog metadata does not leak between adapters')

const streamed = await drain(adapter, turn('omp', 'nous/deepseek/x'))
assertEqual(streamed.error, null, 'the omp turn succeeds')
assertEqual(textOf(streamed), 'OMP-OK', 'text deltas are streamed once, without the message-start snapshot')
assertEqual(
  streamed.chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join(''),
  'plan',
  'thinking deltas are forwarded as reasoning',
)
assertEqual(
  streamed.chunks.find((chunk) => chunk.type === 'usage')?.usage,
  { inputTokens: 10, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 0, reasoningTokens: 1 },
  'each assistant message reports disjoint input/cache usage',
)
assertEqual(streamed.chunks.at(-1)?.reason.kind, 'stop', 'a normal omp turn finishes as stop')

adapter.config.providers.omp.buildArgs = () => [stub, 'max']
const capped = await drain(adapter, turn('omp', 'nous/deepseek/x'))
assertEqual(capped.chunks.at(-1)?.reason.kind, 'max-tokens', 'omp max_tokens maps to the harness finish reason')

adapter.config.providers.omp.buildArgs = () => [stub, 'stdin']
const stdin = await drain(adapter, turn('omp', 'nous/deepseek/x', 'STDIN-CHECK'))
assert(textOf(stdin).includes('STDIN-CHECK'), 'the prompt reaches omp on stdin and stdin is closed')
assertEqual(stdin.error, null, 'the stdin transport completes the turn')

adapter.config.providers.omp.buildArgs = () => [stub, 'retry']
const retried = await drain(adapter, turn('omp', 'nous/deepseek/x'))
assertEqual(textOf(retried), 'RECOVERED', 'a retried provider failure does not poison the successful attempt')
assertEqual(retried.error, null, 'the earlier transient error is cleared by the successful message')

adapter.config.providers.omp.buildArgs = () => [stub, 'snapshot']
const snapshot = await drain(adapter, turn('omp', 'nous/deepseek/x'))
assertEqual(textOf(snapshot), 'SNAPSHOT', 'a final message snapshot recovers text when deltas are absent')

adapter.config.providers.omp.buildArgs = () => [stub, 'snapshot-fail']
const failedSnapshot = await drain(adapter, turn('omp', 'nous/deepseek/x'))
assertMatch(failedSnapshot.error ?? '', /produced no reply|failed/, 'a snapshot from a failed process is not accepted as a finished answer')
assertEqual(textOf(failedSnapshot), '', 'a failed process never exposes its partial snapshot as the answer')

const sessions = join(root, 'sessions', '-project')
const now = Date.now()
const usage = (input, output, cacheRead, cost, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: { total: cost } })
const line = (value) => JSON.stringify(value)
const event = (id, at, provider, model, values) => ({ type: 'message', id, timestamp: new Date(at).toISOString(), message: { role: 'assistant', provider, model, timestamp: at, usage: values } })
const session = (id, extra = {}) => ({ type: 'session', id, timestamp: new Date(now - 3 * 3600000).toISOString(), ...extra })
const msg1 = event('p1', now - 2 * 3600000, 'nous', 'm1', usage(100, 10, 50, 0.01))
const msg2 = event('p2', now - 3600000, 'openai-codex', 'm2', usage(200, 20, 100, 0.02))
const modelUsage = { type: 'model_usage', id: 'mu1', timestamp: new Date(now - 80 * 60000).toISOString(), provider: 'openai-codex', model: 'm2', usage: usage(10, 1, 0, 0.001) }
mkdirSync(sessions, { recursive: true })
writeFileSync(
  join(sessions, '2026-12-01T00-00-00-000Z_parent.jsonl'),
  [session('parent'), msg1, msg2, modelUsage].map(line).join('\n'),
  'utf8',
)
mkdirSync(join(sessions, '2026-12-01T00-00-00-000Z_parent'), { recursive: true })
writeFileSync(
  join(sessions, '2026-12-01T00-00-00-000Z_parent', 'Child.jsonl'),
  [
    session('child', { parentSession: 'parent' }),
    event('c1', now - 1800000, 'nous', 'm1', usage(300, 30, 150, 0.03, 20)),
  ].map(line).join('\n'),
  'utf8',
)
// A cost-reset fork copies the parent's requests but marks them inherited;
// only its own request may count.
writeFileSync(
  join(sessions, '2026-12-01T00-00-00-000Z_fork.jsonl'),
  [
    session('fork', { inheritedThroughEntryId: 'p2' }),
    msg1,
    msg2,
    event('f1', now - 10 * 60000, 'nous', 'm1', usage(50, 5, 0, 0.005)),
  ].map(line).join('\n'),
  'utf8',
)
writeFileSync(join(sessions, 'changes.jsonl'), JSON.stringify({ type: 'change', at: now }), 'utf8')

const full = readOmpCliUsage(join(root, 'sessions'))
assertEqual(full.available, true, 'session files make omp usage available')
assertEqual(full.sessionCount, 3, 'the parent, child and fork sessions are counted')
assertEqual(full.totalTokens, 1046, 'assistant, model_usage and own fork requests add up')
assertEqual(full.inputTokens, 980, 'dashboard input includes cache reads and writes')
assertEqual(full.cacheReadTokens, 300, 'cache reads are kept as a separate slice')
assertEqual(full.cacheWriteTokens, 20, 'cache writes are measured')
assertEqual(Math.round(full.costUsd * 1000) / 1000, 0.066, 'reported per-request cost is summed')
assertEqual(full.models.map((model) => [model.id, model.totalTokens]), [['nous/m1', 715], ['openai-codex/m2', 331]], 'models use omp selectors and stay separate')
assertEqual(full.timeline.length, 5, 'every assistant or model_usage request is one exact event')
assertEqual(full.timelineAttribution, 'per-session', 'events retain their session attribution')
assertEqual(full.timeline.find((row) => row.model === 'openai-codex/m2' && row.inputTokens === 10)?.sessionId, 'parent', 'model_usage keeps its session id')
// omp 19.3.0 continuation files copy the parent transcript and mark the header
// with `continuationOf`; those copied requests must not be counted again.
const continuationDir = join(root, 'continuation', '-project')
mkdirSync(continuationDir, { recursive: true })
const continuationForkAt = now - 30 * 60000
writeFileSync(
  join(continuationDir, 'parent.jsonl'),
  [
    session('cont-parent', { timestamp: new Date(now - 2 * 3600000).toISOString() }),
    event('cp1', now - 2 * 3600000, 'nous', 'm1', usage(10, 1, 0, 0.001)),
    event('cp2', now - 3600000, 'nous', 'm1', usage(10, 1, 0, 0.001)),
  ].map(line).join('\n'),
  'utf8',
)
writeFileSync(
  join(continuationDir, 'continuation.jsonl'),
  [
    { type: 'session', id: 'cont', timestamp: new Date(continuationForkAt).toISOString(), continuationOf: 'cont-parent', parentSession: 'cont-parent' },
    event('cp1', now - 2 * 3600000, 'nous', 'm1', usage(10, 1, 0, 0.001)),
    event('cp2', now - 3600000, 'nous', 'm1', usage(10, 1, 0, 0.001)),
    event('cn1', now - 10 * 60000, 'nous', 'm1', usage(10, 1, 0, 0.001)),
  ].map(line).join('\n'),
  'utf8',
)
const continuation = readOmpCliUsage(join(root, 'continuation'))
assertEqual(continuation.sessionCount, 2, 'the continuation is listed as its own session')
assertEqual(continuation.timeline.length, 3, 'copied continuation rows are not counted again')
assertEqual(continuation.totalTokens, 33, 'only the parent and the continuation own request count')

writeFileSync(
  join(continuationDir, 'continuation-with-marker.jsonl'),
  [
    session('cont-with-marker', {
      timestamp: new Date(continuationForkAt).toISOString(),
      continuationOf: 'cont-parent',
      inheritedThroughEntryId: 'cp2',
    }),
    event('cp2', now - 3600000, 'nous', 'm1', usage(10, 1, 0, 0.001)),
    event('cn2', continuationForkAt, 'nous', 'm1', usage(10, 1, 0, 0.001)),
  ].map(line).join('\n'),
  'utf8',
)
assertEqual(readOmpCliUsage(join(root, 'continuation')).totalTokens, 44,
  'a request after an explicit fork marker counts even when its timestamp equals the fork time')

const recent = windowCliUsage(full, now - 45 * 60000, 'omp', 0.03125)
assertEqual(recent.totalTokens, 555, 'a trailing window keeps only events inside it')
assertEqual(recent.sessionCount, 2, 'only sessions with events inside the window remain listed')
assertEqual(recent.sessions.reduce((sum, row) => sum + row.totalTokens, 0), 555, 'windowed session totals agree with the headline')

const billingNow = Date.parse('2026-12-10T12:00:00Z')
const plans = await computePlans(
  { omp: { monthlyBudgetTokens: 1000, resetDay: 1 } },
  {
    omp: {
      timeline: [
        { at: Date.parse('2026-11-20T12:00:00Z'), inputTokens: 900, outputTokens: 90, totalTokens: 990, costUsd: 9, turns: 1 },
        { at: Date.parse('2026-12-02T12:00:00Z'), inputTokens: 100, outputTokens: 10, totalTokens: 110, costUsd: 1, turns: 1 },
      ],
    },
  },
  null,
  billingNow,
)
assertEqual(plans.omp.usedTokens, 110, 'an omp budget charges only requests inside the billing period')
assertEqual(plans.omp.usedUsd, 1, 'an omp budget uses request-level cost, not a cross-period session total')

const signIn = new SignInManager({
  cwd: root,
  providers: { omp: { bin: process.execPath, statusArgs: [stub, 'models'] } },
})
assertEqual((await signIn.status('omp')).signedIn, true, 'a populated omp catalog counts as signed in')
assertEqual(signIn.routeFor('omp').loginArgs, ['login', 'openai-codex-device'], 'omp sign-in defaults to the device flow')
const warningProbe = new SignInManager({
  cwd: root,
  providers: {
    omp: {
      bin: process.execPath,
      statusArgs: ['-e', "console.log(JSON.stringify({ models: [{ selector: 'nous/x' }] }));console.error('config warning {not json}')"],
    },
  },
})
assertEqual((await warningProbe.status('omp')).signedIn, true, 'a stderr warning after the models JSON does not report signed out')

const missing = mount({
  providers: {
    grok: false, codex: false, opencode: false,
    omp: { bin: join(root, 'definitely-missing-omp.exe') },
  },
})
const fallback = await Promise.race([
  missing.adapter.listModels('omp'),
  new Promise(resolve => setTimeout(() => resolve(null), 3000)),
])
assert(Array.isArray(fallback), 'a missing omp binary does not leave model discovery hanging')
assertEqual(fallback.map((model) => model.id), ['openai-codex/gpt-6.1-sol'], 'a failed catalog falls back to the route default without spawning interactive omp')

const cli = await adapter.cliUsage(0)
assertEqual(cli.omp.quotas[0].provider, 'openai-codex', 'the provider quota is surfaced')
assertEqual(cli.omp.quotas[0].limits[0].usedPercent, 71, 'used fraction is reported as a percentage')
assertEqual(Math.round(cli.omp.quotas[0].limits[1].usedPercent), 20, 'a remaining-only limit is converted without claiming zero use')
assertEqual(cli.omp.quotas[0].limits[2].usedPercent, undefined, 'a limit with no percentage stays unknown')
assertEqual(cli.omp.quotas[0].account, 4, 'the credential id distinguishes accounts')
assert(!JSON.stringify(cli.omp.quotas).includes('do-not-leak'), 'account emails never enter the dashboard payload')

rmSync(root, { recursive: true, force: true })
console.log('ok  omp.test')
