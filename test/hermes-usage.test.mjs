/**
 * Hermes reporting defects, one named case per defect: the real scope of the
 * `hermes insights` window, bounded and partial cost estimates, quota
 * unavailability reasons, sessions posing as turns, the `Models Used` table,
 * and the total-token reconciliation. Every case drives the real readers or
 * the real renderer with synthetic stdout; no account, network or installed
 * Hermes is used.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseHermesInsights, readHermesCliUsage, readHermesQuotas, renderUsageHtml } from '../index.js'
import { assert, assertEqual } from './_assert.mjs'

const root = join(tmpdir(), `dsh-llm-cli-hermes-usage-${process.pid}`)
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })
const stub = join(root, 'hermes-stub.mjs')
writeFileSync(
  stub,
  `const command = process.argv[2]
if (command === 'insights-trailing') {
  console.log('  \\u001b[36m📊 Hermes Insights\\u001b[0m')
  console.log('  Period: Dec 04, 2026 \\u2013 Dec 05, 2026')
  console.log('')
  console.log('  Sessions:          3            Messages:        12')
  console.log('  Input tokens:      1,200        Output tokens:   300')
  console.log('  Total tokens:      1,700')
} else if (command === 'insights-bound') {
  console.log('  Sessions:          1            Messages:        2')
  console.log('  Input tokens:      10           Output tokens:   1')
  console.log('  Total tokens:      11')
  console.log('  Estimated:          ~$<0.0001')
} else if (command === 'insights-partial') {
  console.log('  Sessions:          9            Messages:        40')
  console.log('  Input tokens:      5,000        Output tokens:   1,200')
  console.log('  Total tokens:      7,000')
  console.log('  Estimated:          ~$0.58')
  console.log('  Included:           3 session(s) (subscription - no provider invoice)')
  console.log('  Unknown:            6 session(s) (no pricing data)')
} else if (command === 'insights-models') {
  console.log('  Sessions:          4            Messages:        14')
  console.log('  Input tokens:      1,250        Output tokens:   350')
  console.log('  Total tokens:      1,750')
  console.log('  📊 Models Used')
  console.log('  ────────────────────────────────────────────────────────')
  console.log('  Model                           Sessions       Tokens')
  console.log('  glm-5.3-flash                          3        1,700')
  console.log('  unknown                                1           50')
} else if (command === 'usage-unavailable') {
  console.log(JSON.stringify({
    provider: 'anthropic',
    source: 'usage_api',
    plan: 'Pro',
    windows: [],
    unavailable_reason: 'Anthropic account limits are only available for OAuth-backed Claude accounts.',
  }))
} else {
  console.log('unknown command')
  process.exitCode = 2
}
`,
  'utf8',
)

const INSIGHTS_TEXT = [
  '  Period: Dec 04, 2026 \u2013 Dec 05, 2026',
  '',
  '  Sessions:          3            Messages:        12',
  '  Input tokens:      1,200        Output tokens:   300',
  '  Total tokens:      1,700',
].join('\n')

/** Drive the real HTML renderer with a synthetic snapshot around one hermes usage object. */
function renderWith(hermes, windowDays = 5 / 24) {
  return renderUsageHtml(
    { providers: [], models: [], recent: [], turns: 0, ledgerFile: 'in memory only' },
    Date.parse('2026-12-05T12:00:00Z'),
    [],
    '',
    { grok: null, opencode: null, codex: null, omp: null, hermes, windowDays },
    {},
    { autoRefresh: false },
  )
}

const namedCases = []
const defect = (name, body) => namedCases.push({ name, body })

defect('1 rolling trailing window is labelled with its real scope', async () => {
  const usage = await readHermesCliUsage({ bin: process.execPath, insightsArgs: [stub, 'insights-trailing'] }, root, 5 / 24)
  assertEqual(usage.available, true, 'the trailing-window report parses')
  assertEqual(usage.scopeDays, 1, 'the parsed Period names a 1-day scope, not the 5h request')
  assertEqual(usage.scopeLabel, 'trailing 1\u00d724h window', 'the scope label names the real window')
  assert(Number.isFinite(usage.from) && Number.isFinite(usage.to), 'the Period line becomes from/to timestamps')
  const html = renderWith(usage, 5 / 24)
  assert(html.includes('trailing 1\u00d724h window'), 'the tokens card labels the real scope instead of "whole-day window"')
  assert(!/out \u00b7 whole-day window/.test(html), 'the false "whole-day window" card label is gone')
  assert(html.includes('hermes covers 1d trailing from now, whole days only'), 'the dashboard scope note names the wider hermes scope')
  const weekView = renderWith(parseHermesInsights(INSIGHTS_TEXT, 7), 7)
  assert(!weekView.includes('hermes covers'), 'a matching 7-day scope adds no mismatch note')
})

defect('2 a bounded estimate stays a bound, not a measurement', () => {
  const usage = parseHermesInsights(
    ['  Sessions:          1            Messages:        2', '  Input tokens:      10           Output tokens:   1', '  Total tokens:      11', '  Estimated:          ~$<0.0001'].join('\n'),
    7,
  )
  assertEqual(usage.costUpperBoundUsd, 0.0001, 'the sub-cent estimate is exposed as an upper bound')
  assertEqual(usage.costUsd, undefined, 'no finite cost is claimed for a bound that was never measured')
  assertEqual(usage.capabilities.cost, true, 'a bound is still a reported cost')
  const html = renderWith(usage)
  assert(html.includes('<div class="v">< $0.01</div>'), 'the card renders the bound as < $0.01')
  assert(!html.includes('$0.00</div>'), 'the card never renders a fabricated $0.00')
})

defect('3 quota unavailability surfaces its reason', async () => {
  const quotas = await readHermesQuotas({ bin: process.execPath, quotaArgs: [stub, 'usage-unavailable'] }, root)
  assertEqual(quotas.length, 1, 'an unavailable quota document still reports the account')
  assertEqual(quotas[0].limits.length, 0, 'no windows were reported')
  assertEqual(quotas[0].unavailableReason, 'Anthropic account limits are only available for OAuth-backed Claude accounts.', 'the reason is kept')
  const usage = { ...parseHermesInsights(INSIGHTS_TEXT, 7), quotas }
  const html = renderWith(usage)
  assert(html.includes('Anthropic account limits are only available for OAuth-backed Claude accounts.'), 'the quota area shows why no windows exist')
})

defect('4 sessions never pose as turns', () => {
  const usage = parseHermesInsights(INSIGHTS_TEXT, 7)
  assertEqual(usage.sessionCount, 3, 'the session count is still parsed')
  assertEqual(usage.turns, 0, 'turns stay at zero until real turn counts exist')
})

defect('5 the Models Used section fills the model table', () => {
  const usage = parseHermesInsights(
    ['  Sessions:          4            Messages:        14', '  Input tokens:      1,250        Output tokens:   350', '  Total tokens:      1,750',
      '  \u{1F4CA} Models Used',
      '  \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500',
      '  Model                           Sessions       Tokens',
      '  glm-5.3-flash                          3        1,700',
      '  unknown                                1           50'].join('\n'),
    7,
  )
  assertEqual(usage.models, [
    { id: 'glm-5.3-flash', sessions: 3, totalTokens: 1700 },
    { id: 'unknown', sessions: 1, totalTokens: 50 },
  ], 'the Models Used rows are parsed with id, sessions and total tokens')
  const html = renderWith(usage)
  assert(html.includes('Hermes usage by model'), 'the hermes model table is rendered')
  assert(html.includes('glm-5.3-flash'), 'the parsed model ids reach the table')
})

defect('6 a partially priced estimate is reported as a lower bound', () => {
  const usage = parseHermesInsights(
    ['  Sessions:          9            Messages:        40', '  Input tokens:      5,000        Output tokens:   1,200', '  Total tokens:      7,000',
      '  Estimated:          ~$0.58',
      '  Included:           3 session(s) (subscription - no provider invoice)',
      '  Unknown:            6 session(s) (no pricing data)'].join('\n'),
    7,
  )
  assertEqual(usage.costUsd, 0.58, 'the priced part of the estimate is kept')
  assertEqual(usage.costApprox, true, 'the ~-prefixed estimate is marked approximate')
  assertEqual(usage.costPartial, true, 'unknown-cost sessions make the estimate partial')
  assertEqual(usage.costUnknownSessions, 6, 'the unknown-cost session count is exposed')
  assertEqual(usage.costIncludedSessions, 3, 'the included-session count is exposed')
  const html = renderWith(usage)
  assert(html.includes('\u2265 $0.58 \u00b7 6 unpriced'), 'the card renders the lower bound with the unpriced count')
})

defect('7 the total reconciles into a cache slice that sums to the total', () => {
  const usage = parseHermesInsights(INSIGHTS_TEXT, 7)
  assertEqual(usage.cacheReadTokens, 200, 'total minus input and output becomes the cache slice')
  assertEqual(usage.inputTokens + usage.outputTokens + usage.cacheReadTokens, usage.totalTokens, 'the slices add up to the reported total')
  assertEqual(usage.capabilities.cache, true, 'the reader stops claiming no cache counter exists')
  assertEqual(usage.mix.total, usage.totalTokens, 'the token mix matches the reported total')
  const evenUsage = parseHermesInsights(['  Sessions:          1', '  Input tokens:      10           Output tokens:   5', '  Total tokens:      15'].join('\n'), 7)
  assertEqual(evenUsage.cacheReadTokens, 0, 'a total already split by the CLI reconciles to zero')
  assertEqual(evenUsage.inputTokens + evenUsage.outputTokens + evenUsage.cacheReadTokens, evenUsage.totalTokens, 'the sum invariant also holds without a difference')
})

let failed = 0
for (const { name, body } of namedCases) {
  try {
    await body()
    console.log(`ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(`  ${String(error?.message ?? error).split('\n').join('\n  ')}`)
  }
}
rmSync(root, { recursive: true, force: true })
if (failed > 0) {
  console.error(`${failed}/${namedCases.length} hermes-usage cases failed`)
  process.exit(1)
}
console.log('ok  hermes-usage.test')
