/**
 * Per-link provider quota: normalizers for each CLI shape, the secret-safe
 * OpenCode Go key path, and the route-facts integration. No real CLI, network
 * or account is used; a stub owns the fake usage store.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CliAdapter, providerLinks } from '../index.js'
import {
  extractOpencodeKey,
  normalizeCodexLimits,
  normalizeGrokBudget,
  normalizeHermesUsage,
  normalizeOmpUsage,
  normalizeOpencodeGoUsage,
  probeOpencodeGoUsage,
} from '../src/provider-quota.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const stub = join(here, 'stubs', 'quota-stub.mjs')
const dir = mkdtempSync(join(tmpdir(), 'dsh-provider-quota-'))

function stateFile(name) {
  return join(dir, `${name}-state.json`)
}

function logFile(name) {
  return join(dir, `${name}-calls.jsonl`)
}

function writeState(file, state) {
  writeFileSync(file, JSON.stringify(state, null, 2))
}

function readCalls(file) {
  try {
    return readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

function response(status, body) {
  return {
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }
}

function adapterFor(provider, route, { plan = {}, quotaFetch, quotaEnv = {} } = {}) {
  const config = {
    cwd: here,
    plan,
    providers: { [provider]: { displayName: provider, models: ['m'], ...route } },
    ...(quotaFetch ? { quotaFetch } : {}),
    quotaEnv,
  }
  const signIn = {
    statuses: async (id) => providerLinks(id).map((link) => ({ link: link.id, signedIn: true, error: '' })),
  }
  const ledger = { summary: () => ({ providers: [] }) }
  return new CliAdapter({}, config, signIn, ledger)
}

const OMP_PAYLOAD = {
  reports: [
    {
      provider: 'openai-codex',
      metadata: { planType: 'pro', accountId: 'acct-SECRET', email: 'me@example.com', orgId: 'org-SECRET' },
      limits: [{
        id: 'codex-primary',
        label: '5h',
        status: 'ok',
        scope: { provider: 'openai-codex', tier: 'pro', windowId: 'w1', shared: false },
        window: { durationMs: 18000000, resetsAt: 1765000000000 },
        amount: { usedFraction: 0.42 },
        notes: 'contact me@example.com from C:\\Users\\Secret',
      }],
    },
    {
      provider: 'openai-codex',
      metadata: { planType: 'pro' },
      limits: [{
        id: 'codex-primary',
        label: '5h',
        status: 'rate-limited',
        window: { durationMs: 18000000, resetsAt: 1765000000000 },
        amount: { usedFraction: 0.91 },
        notes: 'contact me@example.com from C:\\Users\\Secret',
      }],
    },
    {
      provider: 'anthropic',
      metadata: { subscriptionPlan: 'Max' },
      limits: [{
        id: 'claude-5h',
        label: 'Claude 5h',
        window: { durationMs: 18000000 },
        amount: { remainingFraction: 0.5 },
      }],
    },
    {
      provider: 'xai-oauth',
      limits: [{
        id: 'grok-weekly',
        label: 'Weekly',
        window: { durationMs: 604800000 },
        amount: { usedFraction: 0.2 },
      }],
    },
    {
      provider: 'opencode-go',
      limits: [{
        id: 'go-weekly',
        label: 'Weekly',
        window: { durationMs: 604800000, resetsAt: 1765600000000 },
        amount: { usedFraction: 0.83 },
      }],
    },
  ],
}

const OPENCODE_USAGE = {
  usage: {
    rolling: { usedPercent: 25, resetsAt: 1765000000 },
    weekly: { used_fraction: 0.82, resets_at: 1765600000000 },
    monthly: { used: 10, limit: 10 },
  },
}

const namedCases = []
const namedCase = (name, body) => namedCases.push({ name, body })

namedCase('opencode-go maps rolling/weekly/monthly without claiming a tier', () => {
  const quota = normalizeOpencodeGoUsage(OPENCODE_USAGE)
  assertEqual(quota.limits.map((limit) => [limit.id, limit.windowMinutes, limit.status]), [
    ['5h', 300, 'ok'],
    ['7d', 10080, 'warning'],
    ['monthly', undefined, 'exhausted'],
  ], 'the three meters map to their documented windows and statuses')
  assertEqual(quota.limits[0].resetsAt, 1765000000000, 'seconds become epoch milliseconds')
  assertEqual(quota.limits[1].resetsAt, 1765600000000, 'already-millisecond resets stay milliseconds')
  assert(!JSON.stringify(quota).includes('Plus'), 'the quota never claims Go Plus')
})

namedCase('opencode-go HTTP answers 200/401/403/404 fallback/429', async () => {
  const ok = await probeOpencodeGoUsage({
    key: 'sk-test-secret',
    fetchImpl: async () => response(200, OPENCODE_USAGE),
  })
  assertEqual(ok.limits.length, 3, 'a 200 response becomes a quota')
  assert(!JSON.stringify(ok).includes('sk-test-secret'), 'the key never appears in the quota result')

  const unauthorized = await probeOpencodeGoUsage({
    key: 'sk-test-secret',
    fetchImpl: async () => response(401, { error: 'bad key' }),
  })
  assertEqual(unauthorized.limits, [], 'a 401 yields no fake windows')
  assertMatch(unauthorized.error, /401/, 'a 401 reports an invalid key')
  assert(!JSON.stringify(unauthorized).includes('sk-test-secret'), 'a rejected key is not echoed')

  const forbidden = await probeOpencodeGoUsage({
    key: 'sk-test-secret',
    fetchImpl: async () => response(403, { error: 'no subscription' }),
  })
  assertEqual(forbidden.note, 'No active OpenCode Go subscription for this key', 'a 403 explains the missing subscription')
  assertEqual(forbidden.limits, [], 'a 403 yields no windows')

  const urls = []
  const fallback = await probeOpencodeGoUsage({
    key: 'sk-test-secret',
    fetchImpl: async (url) => {
      urls.push(url)
      return url.includes('/inference/go/') ? response(404, '') : response(200, OPENCODE_USAGE)
    },
  })
  assertEqual(urls, [
    'https://opencode.ai/inference/go/v1/usage',
    'https://opencode.ai/zen/go/v1/usage',
  ], 'a 404 retries the /zen spelling once')
  assert(fallback.limits.length > 0, 'the fallback response is used')

  let rejected = false
  try {
    await probeOpencodeGoUsage({
      key: 'sk-test-secret',
      fetchImpl: async () => response(429, 'slow down'),
    })
  } catch (error) {
    rejected = true
    assertMatch(error.message, /429/, 'a 429 can be retried by the caller')
  }
  assert(rejected, 'a 429 throws instead of blanking the link')
})

namedCase('opencode key extraction uses auth list + export and keeps the secret in memory', async () => {
  const secret = 'sk-live-SECRET-123456789'
  const calls = []
  const run = async (args) => {
    calls.push(args)
    if (args[0] === 'auth' && args[1] === 'list') {
      return {
        code: 0,
        stdout: JSON.stringify([{
          id: 'opencode-go',
          name: 'OpenCode Go',
          connections: [{ type: 'credential', id: 'cred_go', label: 'Go', method: 'key' }],
        }]),
      }
    }
    if (args[0] === 'auth' && args[1] === 'export') {
      return {
        code: 0,
        stdout: JSON.stringify([{
          id: 'cred_go',
          integrationID: 'opencode-go',
          label: 'Go',
          active: true,
          value: { type: 'key', key: secret },
        }]),
      }
    }
    return { code: 1, stdout: '' }
  }
  const resolved = await extractOpencodeKey({ env: {}, run })
  assertEqual(resolved.key, secret, 'the active key connection is selected')
  assertEqual(Object.keys(resolved), ['key'], 'only the key leaves the extractor')
  assert(!JSON.stringify(calls).includes(secret), 'the key is never written to the call log')
  assertEqual(calls, [
    ['auth', 'list', '--format', 'json'],
    ['auth', 'export', 'cred_go'],
  ], 'the list and export verbs are the documented ones')

  const oauthOnly = await extractOpencodeKey({
    env: {},
    run: async () => ({
      code: 0,
      stdout: JSON.stringify([{
        id: 'opencode',
        name: 'OpenCode',
        connections: [{ type: 'credential', id: 'cred_oauth', method: 'oauth' }],
      }]),
    }),
  })
  assertEqual(oauthOnly.note, 'Quota needs an OpenCode API key', 'OAuth alone explains the missing key')

  const ambient = await extractOpencodeKey({ env: { OPENCODE_API_KEY: 'sk-env-key' }, run: async () => { throw new Error('must not spawn') } })
  assertEqual(ambient.key, 'sk-env-key', 'an environment key is used locally without spawning the CLI')
})

namedCase('OMP usage filters by provider, picks the most-used account and hides identity', () => {
  const codex = normalizeOmpUsage(OMP_PAYLOAD, 'openai-codex')
  assertEqual(codex.plan, 'pro', 'the plan comes from report metadata')
  assertEqual(codex.note, '2 accounts', 'two accounts are named without exposing either')
  assertEqual(codex.limits[0].usedPercent, 91, 'the most-consumed account wins')
  assertEqual(codex.limits[0].status, 'exhausted', 'an explicit rate-limit status wins over the percent')
  assertEqual(codex.limits[0].windowMinutes, 300, 'the duration is converted to minutes')
  assertEqual(codex.limits[0].resetsAt, 1765000000000, 'OMP resetsAt stays epoch milliseconds')
  const serialized = JSON.stringify(codex)
  assert(!serialized.includes('me@example.com'), 'the account email is not copied')
  assert(!serialized.includes('acct-SECRET'), 'the account id is not copied')
  assert(!serialized.includes('org-SECRET'), 'the org id is not copied')
  assertMatch(serialized, /<account>/, 'a note that quoted an email is sanitized')

  assertEqual(normalizeOmpUsage(OMP_PAYLOAD, 'anthropic').limits[0].usedPercent, 50, 'remainingFraction becomes used percent')
  assertEqual(normalizeOmpUsage(OMP_PAYLOAD, 'anthropic').plan, 'Max', 'subscriptionPlan is the plan fallback')
  assertEqual(normalizeOmpUsage(OMP_PAYLOAD, 'xai-oauth').limits[0].windowMinutes, 10080, 'the SuperGrok weekly window is read')
  assertEqual(normalizeOmpUsage(OMP_PAYLOAD, 'opencode-go').limits[0].status, 'warning', '83 percent is a warning')

  const missing = normalizeOmpUsage({
    reports: [],
    accountsWithoutUsage: [{ provider: 'nous', label: 'me@example.com' }],
  }, 'nous')
  assertEqual(missing.limits, [], 'an account without usage reports no windows')
  assertMatch(missing.note, /nous/, 'the missing-account note names the provider, not a fake zero')

  const disabled = normalizeOmpUsage({ reports: [], disabledCredentials: [{ provider: 'anthropic' }] }, 'anthropic')
  assertMatch(disabled.note, /anthropic/, 'a disabled credential is explained')
})

namedCase('Hermes usage maps windows, credits details and unavailability reasons', () => {
  const anthropic = normalizeHermesUsage({
    provider: 'anthropic',
    source: 'usage_api',
    title: 'Claude',
    plan: 'Max',
    account: 'me@example.com',
    fetched_at: '2026-12-06T00:00:00Z',
    windows: [
      { label: '5h', used_percent: 42, resets_at: '2026-12-06T05:00:00Z', detail: 'ok' },
      { label: '7d', used_percent: 88, resets_at: 1765600000 },
    ],
  }, 'anthropic')
  assertEqual(anthropic.plan, 'Max', 'the Hermes plan is surfaced')
  assertEqual(anthropic.limits.map((limit) => [limit.label, limit.usedPercent, limit.status]), [
    ['5h', 42, 'ok'],
    ['7d', 88, 'warning'],
  ], 'used_percent and labels map directly')
  assertEqual(anthropic.limits[0].resetsAt, Date.parse('2026-12-06T05:00:00Z'), 'ISO reset times parse')
  assertEqual(anthropic.limits[1].resetsAt, 1765600000000, 'numeric seconds normalize to milliseconds')
  assert(!JSON.stringify(anthropic).includes('me@example.com'), 'the Hermes account is not copied')

  const openrouter = normalizeHermesUsage({
    provider: 'openrouter',
    windows: [],
    details: { credits: 12.5 },
  }, 'openrouter')
  assertEqual(openrouter.limits, [], 'credits do not become fake percent windows')
  assertMatch(openrouter.note, /Credits remaining: 12\.5/, 'the credit balance is surfaced as a note')

  const nous = normalizeHermesUsage({
    provider: 'nous',
    windows: [],
    unavailable_reason: 'Nous Portal exposes no usage endpoint.',
  }, 'nous')
  assertEqual(nous.limits, [], 'an unavailable provider reports no windows')
  assertEqual(nous.note, 'Nous Portal exposes no usage endpoint.', 'the CLI reason is kept')

  const mismatch = normalizeHermesUsage({ provider: 'anthropic', windows: [] }, 'openrouter')
  assertMatch(mismatch.note, /anthropic/, 'a mismatched provider is named instead of shown as empty')
})

namedCase('Codex rate limits normalize primary/secondary and a signed-out -32600 is a note', async () => {
  const normalized = normalizeCodexLimits({
    primary: { usedPercent: 12, resetsAt: 1765000000, windowDurationMins: 300 },
    secondary: { usedPercent: 85, resetsAt: 1765600000, windowDurationMins: 10080 },
  })
  assertEqual(normalized.limits.map((limit) => [limit.id, limit.label, limit.windowMinutes, limit.status]), [
    ['5h', '5-hour window', 300, 'ok'],
    ['7d', '7-day window', 10080, 'warning'],
  ], 'the two Codex windows keep their documented lengths')
  assertEqual(normalized.limits[0].resetsAt, 1765000000000, 'Codex seconds become milliseconds')

  const signedOut = normalizeCodexLimits({ signedOut: true, note: 'ChatGPT sign-in required for Codex quota' })
  assertEqual(signedOut.limits, [], 'a signed-out home reports no windows')
  assertEqual(signedOut.note, 'ChatGPT sign-in required for Codex quota', 'the sign-in note survives')

  const file = stateFile('codex-rpc')
  const log = logFile('codex-rpc')
  writeState(file, { codexError: { code: -32600, message: 'not logged in' } })
  const adapter = adapterFor('codex', { bin: process.execPath, binArgs: [stub, file, log] })
  const quota = await adapter.linkQuota('codex', providerLinks('codex')[0])
  assertEqual(quota.limits, [], 'the real RPC path turns -32600 into no windows')
  assertEqual(quota.note, 'ChatGPT sign-in required for Codex quota', 'the real RPC path explains the missing sign-in')
})

namedCase('Grok falls back to the configured weekly budget', () => {
  const configured = normalizeGrokBudget({
    weeklyPremium: undefined,
    usedPercent: 42,
    resetsAt: '2026-12-10T00:00:00Z',
    windowMinutes: 10080,
  })
  assertEqual(configured.source, 'grok-budget', 'the fallback source is labelled')
  assertEqual(configured.limits[0].usedPercent, 42, 'the configured percent is shown')
  assertEqual(configured.limits[0].windowMinutes, 10080, 'the weekly window defaults to a week')
  assertMatch(configured.note, /configured/, 'the note says the number is configured')

  assertMatch(normalizeGrokBudget(undefined).note, /not configured/, 'no budget is explained, not faked')
  assertMatch(normalizeGrokBudget(false).note, /disabled/, 'a disabled budget is explained')
})

namedCase('route facts populate every link quota, cache one OMP probe, and keep last good on failure', async () => {
  const file = stateFile('omp')
  const log = logFile('omp')
  const state = { ompUsage: OMP_PAYLOAD }
  writeState(file, state)
  const adapter = adapterFor('omp', { bin: process.execPath, binArgs: [stub, file, log] })

  const facts = await adapter.routeFacts()
  const route = facts.find((entry) => entry.id === 'omp')
  assert(route, 'the OMP route is present')
  assertEqual(route.links.map((link) => link.quota?.source), ['omp', 'omp', 'omp', 'omp'], 'every OMP link carries live quota')
  assert(route.links.every((link) => Array.isArray(link.quota.limits)), 'every quota has a limits array')
  assertEqual(route.links[1].quota.plan, 'Max', 'the Anthropic link gets its own plan')
  assert(!JSON.stringify(route.links.map((link) => link.quota)).includes('me@example.com'), 'route facts carry no email')
  assert(!JSON.stringify(route.links.map((link) => link.quota)).includes('acct-SECRET'), 'route facts carry no account id')

  assertEqual(readCalls(log).filter((entry) => entry.argv?.[0] === 'usage').length, 1, 'one OMP usage probe answers every link')

  // Route facts use an allowlist: no CLI argv or future secret may be exported.
  for (const link of route.links) {
    assert(!Object.hasOwn(link, 'loginArgs'), `${link.id} route fact has no loginArgs`)
    assert(!Object.hasOwn(link, 'statusArgs'), `${link.id} route fact has no statusArgs`)
  }

  const claude = providerLinks('omp').find((link) => link.id === 'claude-plan')
  const again = await adapter.linkQuota('omp', claude)
  assertEqual(readCalls(log).filter((entry) => entry.argv?.[0] === 'usage').length, 1, 'a warm raw report and link cache add no spawn')
  assertEqual(again.limits[0].usedPercent, 50, 'the cached answer is the same quota')
  const lastGoodCheckedAt = again.checkedAt
  assert(typeof lastGoodCheckedAt === 'number', 'a good quota records when it was observed')

  // Expire the per-link TTL, drop the raw report and make the CLI fail. The
  // last good windows must survive with an error note and their original time.
  adapter.linkQuotaCache.get('omp:claude-plan').at = Date.now() - 120000
  adapter.linkQuotaSources.delete('omp')
  state.failUsage = true
  writeState(file, state)
  const failed = await adapter.linkQuota('omp', claude)
  assertEqual(failed.limits[0].usedPercent, 50, 'a failed probe keeps the last good windows')
  assertMatch(failed.error, /exit 1/, 'the failure is reported beside the last good answer')
  assertEqual(failed.checkedAt, lastGoodCheckedAt, 'a fallback never overwrites the last successful checkedAt')

  adapter.invalidateCaches()
  assertEqual(adapter.linkQuotaCache.size, 0, 'a cache invalidation drops every link quota')
  assertEqual(adapter.linkQuotaSources.size, 0, 'a cache invalidation drops the shared raw report')
  assertEqual(adapter.routeFactsCache, undefined, 'a cache invalidation forces fresh route facts')

  const noLastGood = await adapter.linkQuota('omp', claude)
  assertEqual(noLastGood.limits, [], 'a first-probe failure has no windows to invent')
  assertMatch(noLastGood.error, /exit 1/, 'a first-probe failure is an error object, not a null link')
  assertEqual(noLastGood.unavailableReason, noLastGood.error, 'an unavailable quota emits the reason the UI reads')
})

namedCase('OpenCode route facts never expose the Go API key or export rows', async () => {
  const goSecret = 'sk-live-GO-SECRET-987654321'
  const consoleSecret = 'sk-live-CONSOLE-SECRET-123456789'
  const file = stateFile('opencode')
  const log = logFile('opencode')
  writeState(file, {
    openCodeList: [{
      id: 'opencode-go',
      name: 'OpenCode Go',
      connections: [{ type: 'credential', id: 'cred_go', label: 'Go', method: 'key' }],
    }, {
      id: 'opencode',
      name: 'OpenCode',
      connections: [{ type: 'credential', id: 'cred_console', label: 'Console', method: 'key' }],
    }],
    openCodeExport: {
      cred_go: [{
        id: 'cred_go',
        integrationID: 'opencode-go',
        label: 'Go',
        active: true,
        value: { type: 'key', key: goSecret },
      }],
      cred_console: [{
        id: 'cred_console',
        integrationID: 'opencode',
        label: 'Console',
        active: true,
        value: { type: 'key', key: consoleSecret },
      }],
    },
  })
  const requests = []
  const adapter = adapterFor('opencode', {
    bin: process.execPath,
    binArgs: [stub, file, log],
    modelInfoArgs: false,
  }, {
    quotaFetch: async (url, options = {}) => {
      requests.push({ url, auth: options.headers?.authorization })
      return response(200, OPENCODE_USAGE)
    },
  })

  const facts = await adapter.routeFacts()
  const route = facts.find((entry) => entry.id === 'opencode')
  const byId = Object.fromEntries(route.links.map((link) => [link.id, link]))
  assertEqual(byId['opencode-go'].quota.limits.length, 3, 'the Go link gets live meters')
  assertEqual(byId['opencode-console'].quota.limits.length, 3, 'the Console link gets its own live meters')
  assertEqual(byId['codex-plan'].quota.note, 'Quota unavailable for the OpenCode ChatGPT link', 'the Codex link is honest')
  assertEqual(byId['claude-api'].quota.note, 'Quota unavailable for an Anthropic API key', 'the Claude API key is honest')
  assert(!JSON.stringify(route.links).includes(goSecret), 'the Go API key never reaches route facts')
  assert(!JSON.stringify(route.links).includes(consoleSecret), 'the Console API key never reaches route facts')
  assert(!JSON.stringify(route.links).includes('Bearer '), 'an authorization header never reaches route facts')
  assert(!JSON.stringify(readCalls(log)).includes(goSecret), 'the Go export key never reaches the call log')
  assertEqual(requests.length, 2, 'each OpenCode link probes its own quota')
  assert(requests.every((entry) => entry.url === 'https://opencode.ai/inference/go/v1/usage'), 'the documented endpoint is used')
  assert(requests.some((entry) => entry.auth === `Bearer ${goSecret}`), 'the Go link uses the Go key')
  assert(requests.some((entry) => entry.auth === `Bearer ${consoleSecret}`), 'the Console link uses the Console key')
  assert(!requests.some((entry) => entry.auth === `Bearer ${goSecret}` && entry.url !== 'https://opencode.ai/inference/go/v1/usage'), 'no key leaks to another endpoint')
  assertEqual(adapter.linkQuotaSources.get('opencode-key:opencode-go').value.key, goSecret, 'the Go key cache is per link')
  assertEqual(adapter.linkQuotaSources.get('opencode-key:opencode').value.key, consoleSecret, 'the Console key cache is separate')
})

namedCase('H1: OpenCode Go never borrows the Console credential or quota', async () => {
  const consoleSecret = 'sk-console-only-SECRET-111111'
  const file = stateFile('opencode-console-only')
  const log = logFile('opencode-console-only')
  writeState(file, {
    openCodeList: [{
      id: 'opencode',
      name: 'OpenCode',
      connections: [{ type: 'credential', id: 'cred_console', label: 'Console', method: 'key' }],
    }],
    openCodeExport: {
      cred_console: [{
        id: 'cred_console',
        integrationID: 'opencode',
        label: 'Console',
        active: true,
        value: { type: 'key', key: consoleSecret },
      }],
    },
  })
  const requests = []
  const adapter = adapterFor('opencode', {
    bin: process.execPath,
    binArgs: [stub, file, log],
    modelInfoArgs: false,
  }, {
    quotaFetch: async (_url, options = {}) => {
      requests.push(options.headers?.authorization)
      return response(200, OPENCODE_USAGE)
    },
  })

  const facts = await adapter.routeFacts()
  const route = facts.find((entry) => entry.id === 'opencode')
  const byId = Object.fromEntries(route.links.map((link) => [link.id, link]))
  assertEqual(byId['opencode-console'].quota.limits.length, 3, 'the Console link reads its own key')
  assertEqual(byId['opencode-go'].quota.limits, [], 'Go does not show the Console quota')
  assertMatch(byId['opencode-go'].quota.unavailableReason, /manage it from OpenCode/, 'Go explains where to manage its credential')
  assertEqual(requests, [`Bearer ${consoleSecret}`], 'only the Console key was sent')
  assert(!JSON.stringify(route.links).includes(consoleSecret), 'the Console key never reaches route facts')
  assert(adapter.linkQuotaSources.has('opencode-key:opencode-go'), 'the missing Go key is cached per link')
  assert(adapter.linkQuotaSources.has('opencode-key:opencode'), 'the Console key is cached separately')
})

namedCase('M1: unavailable quota emits unavailableReason consistently', () => {
  const nous = normalizeHermesUsage({
    provider: 'nous',
    windows: [],
    unavailable_reason: 'Nous Portal exposes no usage endpoint.',
  }, 'nous')
  assertEqual(nous.unavailableReason, nous.note, 'the UI reason is the human note')
  const codex = normalizeCodexLimits({ signedOut: true, note: 'ChatGPT sign-in required for Codex quota' })
  assertEqual(codex.unavailableReason, codex.note, 'a signed-out Codex quota carries the same reason')
  const unconfigured = normalizeGrokBudget(undefined)
  assertEqual(unconfigured.unavailableReason, unconfigured.note, 'an unconfigured Grok budget explains itself')
  const available = normalizeCodexLimits({ primary: { usedPercent: 12 } })
  assertEqual(available.unavailableReason, undefined, 'an available quota has no unavailable reason')
})

namedCase('M3: route-facts cache refreshes quota on the 60s quota TTL', async () => {
  const file = stateFile('omp-ttl')
  const log = logFile('omp-ttl')
  writeState(file, { ompUsage: OMP_PAYLOAD })
  const adapter = adapterFor('omp', { bin: process.execPath, binArgs: [stub, file, log] })
  await adapter.routeFacts()
  const usageCalls = () => readCalls(log).filter((entry) => entry.argv?.[0] === 'usage').length
  const before = usageCalls()

  // The route-facts cache is still warm, but every link quota is older than
  // its own 60 s TTL.
  const cached = adapter.routeFactsCache.entries.find((entry) => entry.id === 'omp')
  for (const link of cached.links) link.quota.checkedAt = Date.now() - 120000
  for (const value of adapter.linkQuotaCache.values()) value.at = Date.now() - 120000
  adapter.linkQuotaSources.clear()

  const refreshed = await adapter.routeFacts()
  assertEqual(usageCalls(), before + 1, 'the warm route-facts cache re-probes expired quota once')
  const route = refreshed.find((entry) => entry.id === 'omp')
  assert(route.links.every((link) => Date.now() - link.quota.checkedAt < 60000), 'the refreshed quota is fresh')
})

namedCase('M4: credential invalidation discards an in-flight quota probe', async () => {
  let markStarted
  let release
  const started = new Promise((resolve) => { markStarted = resolve })
  const gate = new Promise((resolve) => { release = resolve })
  const adapter = adapterFor('opencode', { modelInfoArgs: false }, {
    quotaEnv: { OPENCODE_API_KEY: 'sk-go-delayed' },
    quotaFetch: async () => {
      markStarted()
      await gate
      return response(200, OPENCODE_USAGE)
    },
  })
  const go = providerLinks('opencode').find((link) => link.id === 'opencode-go')
  const pending = adapter.linkQuota('opencode', go)
  await started
  adapter.invalidateLinkQuotas()
  release()
  const value = await pending
  assertEqual(value.limits.length, 3, 'the caller still receives the probe it started')
  assertEqual(adapter.linkQuotaCache.size, 0, 'the old account is not written back to the link cache')
  assertEqual(adapter.linkQuotaSources.size, 0, 'the old account key is not written back to the source cache')
})

namedCase('M9: Grok derived budget waits for cliUsage lastPlans', async () => {
  const adapter = adapterFor('grok', {
    links: [{
      id: 'grok-plan',
      label: 'Grok plan',
      provider: 'xai-oauth',
      kind: 'oauth',
      quota: 'grok',
      default: true,
    }],
  })
  adapter.cliUsage = async () => {
    await new Promise((resolve) => setTimeout(resolve, 15))
    adapter.lastPlans = {
      grokWeekly: { enabled: true, usedPercent: 37, resetsAt: 1765600000000, windowMinutes: 10080 },
    }
    return { plans: adapter.lastPlans }
  }
  const usage = adapter.cliUsage(0)
  const facts = await adapter.routeFacts({ plansReady: usage })
  const route = facts.find((entry) => entry.id === 'grok')
  assertEqual(route.links[0].quota.limits[0].usedPercent, 37, 'the derived budget is ready before the quota is cached')
})

namedCase('M10: Hermes requires a matching provider id', () => {
  const providerless = normalizeHermesUsage({ windows: [{ label: '5h', used_percent: 10 }] }, 'anthropic')
  assertEqual(providerless.limits, [], 'a provider-less payload is not attributed to the link')
  assertMatch(providerless.note, /no provider id/, 'the missing provider id is explained')
  assertMatch(providerless.unavailableReason, /no provider id/, 'the UI reason matches the note')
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
rmSync(dir, { recursive: true, force: true })
if (failed > 0) {
  console.error(`${failed}/${namedCases.length} provider-quota cases failed`)
  process.exit(1)
}
console.log('ok  provider-quota.test')
