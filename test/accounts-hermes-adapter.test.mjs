/**
 * Read-only Hermes account adapter.
 *
 * Covers the `hermes auth list` block grammar (spaces in labels, multiple
 * providers, env/manual sources, priorities, the transient next-up marker), all
 * four documented status forms, empty homes, parse changes, profile scoping,
 * selection, bounded timeout/cancellation and secret non-leakage.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { bindingEnv, projectAccountView } from '../src/accounts/adapter.js'
import { ACCOUNT_STATUS } from '../src/accounts/types.js'
import { createHermesAccounts } from '../src/accounts/hermes-accounts.js'

const here = dirname(fileURLToPath(import.meta.url))
const FIXTURE = readFileSync(join(here, 'fixtures', 'accounts', 'hermes', 'auth-list.txt'), 'utf8')
const ROUTE = { bin: 'hermes', binArgs: [] }
const CHECKED_AT = 1733490000000
const STATUS_SET = new Set(ACCOUNT_STATUS)

/**
 * Fake capture with the host's `(route, args, { env, signal, timeoutMs })`
 * signature. `hang` waits for the adapter's child signal so a timeout or a
 * caller abort does not leave a live timer behind.
 */
function fakeRunner(source, calls = []) {
  const run = async (route, args, options = {}) => {
    calls.push({
      route,
      args: [...args],
      env: { ...(options.env ?? {}) },
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    })
    if (source === 'hang') {
      return await new Promise((_, reject) => {
        const abort = () => reject(Object.assign(new Error('child killed'), { name: 'AbortError' }))
        if (options.signal?.aborted) {
          abort()
          return
        }
        options.signal?.addEventListener('abort', abort, { once: true })
      })
    }
    if (source instanceof Error) throw source
    if (typeof source === 'function') return source(route, args, options)
    if (Buffer.isBuffer(source) || source instanceof Uint8Array) {
      return { code: 0, stdout: source, stderr: '' }
    }
    if (typeof source === 'object' && source !== null) return { ...source }
    return { code: 0, stdout: String(source), stderr: '' }
  }
  return { run, calls }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function byId(result, id) {
  return result.accounts.find((row) => row.id === id)
}

function assertNoSecrets(value, message) {
  const text = JSON.stringify(value)
  for (const marker of ['sk-ant-api03', 'manual-fake', 'fixture-secret', 'refresh_token', 'access_token', 'Bearer ']) {
    assert(!text.includes(marker), `${message}: ${marker} must not cross the adapter boundary`)
  }
}

function adapterFor(source, options = {}) {
  const { run, calls } = fakeRunner(source)
  return {
    adapter: createHermesAccounts({
      runCapture: run,
      env: {},
      now: () => CHECKED_AT,
      ...options,
    }),
    calls,
  }
}

// Capabilities are deliberately read-only; every mutation returns NOT_SUPPORTED
// and never spawns the CLI.
{
  const { adapter, calls } = adapterFor(FIXTURE)
  assertEqual(adapter.id, 'hermes', 'the adapter id is the provider route')
  assertEqual(adapter.provider, 'hermes', 'the adapter serves the hermes route')
  assertEqual(adapter.capabilities.list, true, 'list is supported')
  assertEqual(adapter.capabilities.status, true, 'status is supported')
  for (const operation of ['add', 'use', 'remove', 'reAuth', 'deleteData']) {
    assertEqual(adapter.capabilities[operation], false, `${operation} is not supported`)
    assertEqual(adapter.capabilities.unsupported[operation], 'NOT_SUPPORTED', `${operation} documents NOT_SUPPORTED`)
  }
  assertEqual(adapter.capabilities.readOnly, true, 'the slice is marked read-only')
  assertEqual(adapter.capabilities.binding, 'credential', 'Hermes uses credential bindings')
  assertEqual(adapter.capabilities.activeScope, 'pool-next-up', 'the transient next-up scope is declared')
  assertEqual(adapter.capabilities.identity, false, 'the list carries no structured identity')
  assertEqual(adapter.capabilities.quota, false, 'the list carries no quota')
  assertEqual(typeof adapter.list, 'function', 'the short list alias exists')
  assertEqual(typeof adapter.status, 'function', 'the short status alias exists')

  for (const [name, call] of [
    ['addAccount', () => adapter.addAccount({})],
    ['useAccount', () => adapter.useAccount({})],
    ['removeAccount', () => adapter.removeAccount({})],
    ['reAuthAccount', () => adapter.reAuthAccount({})],
    ['deleteAccountData', () => adapter.deleteAccountData({})],
    ['deleteData', () => adapter.deleteData({})],
    ['add', () => adapter.add({})],
    ['use', () => adapter.use({})],
    ['remove', () => adapter.remove({})],
    ['reAuth', () => adapter.reAuth({})],
  ]) {
    const result = await call()
    assertEqual(result.status, 'error', `${name} fails closed`)
    assertEqual(result.code, 'NOT_SUPPORTED', `${name} reports a top-level code`)
    assertEqual(result.error.code, 'NOT_SUPPORTED', `${name} returns a NOT_SUPPORTED error`)
  }
  assertEqual(calls.length, 0, 'unsupported actions never spawn the CLI')
}

// The full fixture: multiple providers, spaces in labels, env/manual sources,
// priorities, every status form and the transient next-up marker.
{
  const { adapter, calls } = adapterFor(FIXTURE)
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.provider, 'hermes', 'the list names the hermes route')
  assertEqual(result.status, 'ok', 'a populated list is ok')
  assertEqual(result.code, 'OK', 'a populated list reports OK')
  assertEqual(result.checkedAt, CHECKED_AT, 'checkedAt comes from the injected clock')
  assertEqual(result.accounts.length, 7, 'every pooled credential becomes one row')
  assertEqual(result.groups.length, 3, 'rows are grouped by Hermes provider')
  assertEqual(
    result.groups.map((group) => group.providerId),
    ['anthropic', 'openai-codex', 'opencode-go'],
    'groups preserve provider order',
  )
  assertEqual(result.groups[0].accounts.length, 4, 'all anthropic rows stay under anthropic')

  assertEqual(calls.length, 1, 'one CLI list command serves the whole account list')
  assertEqual(calls[0].args, ['auth', 'list'], 'a root profile runs auth list with no -p')
  assertEqual(calls[0].route, ROUTE, 'the supplied route is forwarded to the runner')
  assertEqual(calls[0].timeoutMs, 30_000, 'the default bounded list timeout is forwarded')

  const work = byId(result, 'hermes:anthropic:8f03ee')
  assert(work, 'the manual anthropic row is present')
  assertEqual(work.provider, 'hermes', 'the S0 provider is the hermes route')
  assertEqual(work.providerId, 'anthropic', 'the Hermes provider id is carried separately')
  assertEqual(work.entryId, '8f03ee', 'the stable entry id is carried separately')
  assertEqual(work.label, 'work-seat', 'spaces and punctuation in labels survive')
  assertEqual(work.authType, 'api_key', 'api_key maps to the S0 auth type')
  assertEqual(work.status, 'api-key', 'a healthy API key maps to api-key')
  assertEqual(work.state, 'ready', 'the internal state keeps the parsed form')
  assertEqual(work.priority, 0, 'priority is parsed as a number')
  assertEqual(work.poolSource, 'manual', 'the Hermes pool source is parsed')
  assertEqual(work.sourceKind, 'manual', 'the source class is manual')
  assertEqual(work.registrySource, 'discovered', 'a CLI row is discovered by the DSH registry')
  assert(!Object.hasOwn(work, 'source'), 'the Hermes pool source is not confused with AccountSource')
  assertEqual(work.index, 1, 'the 1-based index is display-only metadata')
  assertEqual(work.nextUp, true, 'the arrow marks the transient next-up row')
  assertEqual(work.selected, false, 'next-up is not a registry selection')
  assertEqual(work.bindingKind, 'hermesCredential', 'the credential binding kind is named')
  assertEqual(work.binding.kind, 'hermesCredential', 'the binding is carried for re-probing')
  assertEqual(work.binding.providerId, 'anthropic', 'the binding carries the provider')
  assertEqual(work.binding.entryId, '8f03ee', 'the binding carries the entry id')
  assertEqual(work.binding.profile, null, 'a root list has a null profile')
  assertEqual(work.activeScope, 'pool-next-up', 'every row carries the next-up scope')
  assertEqual(work.inUseBySessions, 0, 'the read-only list claims no sessions')
  assertMatch(work.readOnlyReason, /read-only/, 'the row explains why it is read-only')

  const env = byId(result, 'hermes:anthropic:4bb9c1')
  assertEqual(env.label, 'ANTHROPIC_API_KEY', 'the env row label is the variable name')
  assertEqual(env.poolSource, 'env:ANTHROPIC_API_KEY', 'the env pool source names the variable, never its value')
  assertEqual(env.sourceKind, 'env', 'the source class is env')
  assertEqual(env.authType, 'api_key', 'an env-seeded key is an API-key credential')
  assertEqual(env.status, 'api-key', 'an env-seeded key is api-key')
  assertEqual(env.priority, 1, 'the second row keeps its priority')
  assertEqual(env.nextUp, false, 'only the marked row is next up')

  const limited = byId(result, 'hermes:anthropic:7a2b1c')
  assertEqual(limited.label, 'Claude Max', 'multi-word labels are not split on whitespace')
  assertEqual(limited.authType, 'oauth', 'oauth maps to the S0 auth type')
  assertEqual(limited.status, 'limited', 'a rate-limited row maps to the S0 limited status')
  assertEqual(limited.state, 'rate-limited', 'the exact rate-limited form is preserved')
  assertEqual(limited.statusDetail, 'Rate limited; 42m 3s left', 'only the documented duration is exposed')
  assertEqual(limited.poolSource, 'device_code', 'the device-code pool source is parsed')
  assertEqual(limited.sourceKind, 'oauth', 'a device-code source is an OAuth source')

  const failed = byId(result, 'hermes:anthropic:9c4d2e')
  assertEqual(failed.status, 'expired', 'an auth-failed row is not reported as healthy')
  assertEqual(failed.state, 'auth-failed', 'the exact auth-failed form is preserved')
  assertEqual(failed.statusDetail, 'Auth failed; re-auth may be required', 'the re-auth detail is fixed')

  const personal = byId(result, 'hermes:openai-codex:a1b2c3')
  assertEqual(personal.label, 'Personal Max', 'a second provider keeps its own labels')
  assertEqual(personal.authType, 'oauth', 'a Codex row is OAuth')
  assertEqual(personal.status, 'signed-in', 'a healthy OAuth row maps to signed-in')
  assertEqual(personal.state, 'ready', 'a healthy OAuth row is ready')
  assertEqual(personal.nextUp, true, 'the Codex next-up marker is parsed')

  const signedOut = byId(result, 'hermes:openai-codex:d4e5f6')
  assertEqual(signedOut.status, 'signed-out', 'a signed-out row maps to signed-out')
  assertEqual(signedOut.state, 'signed-out', 'the signed-out form is preserved')
  assertEqual(signedOut.statusDetail, 'Signed out; sign in again', 'the signed-out detail is fixed')

  const opencodeGo = byId(result, 'hermes:opencode-go:fc87d9')
  assertEqual(opencodeGo.status, 'api-key', 'an env API key maps to api-key')
  assertEqual(opencodeGo.sourceKind, 'env', 'the OpenCode Go source is env')

  for (const row of result.accounts) {
    assert(STATUS_SET.has(row.status), `row status ${row.status} is in the S0 enum`)
    assert(!Object.hasOwn(row, 'active'), 'a row never fabricates an active flag')
    assertEqual(row.selected, false, 'no selection is invented without a registry hint')
  }
  assert(!JSON.stringify(result).includes('Active'), 'the transient marker is never labelled Active')
  assertNoSecrets(result, 'the fixture list')
  assert(!JSON.stringify(result).includes('sk-ant-api03'), 'the note secret is not echoed')
  assert(!JSON.stringify(result).includes('refresh_token'), 'the note refresh token is not echoed')
}

// `limited` is a first-class S0 status and survives the shared projection.
{
  const view = projectAccountView(
    {
      id: 'hermes:anthropic:abcdef',
      provider: 'hermes',
      label: 'limited',
      authType: 'oauth',
      binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: 'abcdef', profile: null },
    },
    { status: 'limited', statusDetail: 'Rate limited; 42m left' },
  )
  assertEqual(view.status, 'limited', 'projectAccountView accepts the limited status')
  assert(ACCOUNT_STATUS.includes('limited'), 'limited is in the shared S0 enum')
}

// UTF-8 bytes are decoded explicitly, so the arrow survives a buffer capture.
{
  const { adapter } = adapterFor(Buffer.from(FIXTURE, 'utf8'))
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.accounts.length, 7, 'a UTF-8 byte capture parses every row')
  assertEqual(byId(result, 'hermes:anthropic:8f03ee').nextUp, true, 'the U+2190 marker survives byte decoding')
}

// An empty home is EMPTY, and registry rows/config cannot synthesize accounts.
{
  const registryRow = {
    id: 'hermes:anthropic:8f03ee',
    provider: 'hermes',
    label: 'registry-only',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: null },
    authType: 'api_key',
  }
  const { adapter, calls } = adapterFor('')
  const result = await adapter.listAccounts({ route: ROUTE, accounts: [registryRow] })
  assertEqual(result.status, 'empty', 'an empty auth list is empty')
  assertEqual(result.code, 'EMPTY', 'an empty list reports EMPTY')
  assertEqual(result.accounts.length, 0, 'no row is synthesized from the registry')
  assertEqual(result.groups.length, 0, 'an empty list has no groups')
  assertEqual(calls.length, 1, 'the empty home still ran exactly one list')
}

// Notice-only output is empty too; it is not a parse failure.
{
  const { adapter } = adapterFor('note: external-login adoption is off\n\n')
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.status, 'empty', 'notice-only output is empty')
  assertEqual(result.code, 'EMPTY', 'notice-only output reports EMPTY')
}

// The literal `ready` form and a status detail that carries a provider error
// body: only the documented duration is exposed.
{
  const { adapter } = adapterFor(
    'anthropic (1 credentials):\n  #1  x  api_key id=abcdef priority=0 manual ready\n',
  )
  const ready = await adapter.listAccounts({ route: ROUTE })
  assertEqual(ready.accounts[0].status, 'api-key', 'a literal ready status is accepted')
  assertEqual(ready.accounts[0].state, 'ready', 'a literal ready status keeps the ready form')
  assertEqual(ready.accounts[0].statusDetail, 'Ready', 'the ready detail is fixed')

  const limited = 'anthropic (1 credentials):\n'
    + '  #1  x  oauth id=abcdef priority=0 device_code rate-limited usage_limit (429) '
    + '(sk-ant-api03-provider-body 42m left)\n'
  const { adapter: limitedAdapter } = adapterFor(limited)
  const result = await limitedAdapter.listAccounts({ route: ROUTE })
  assertEqual(result.accounts[0].statusDetail, 'Rate limited; 42m left', 'only the duration is extracted')
  assert(!JSON.stringify(result).includes('sk-ant-api03'), 'a provider body in the status text is not echoed')
}

// Pool sources keep their exact Hermes origin. PKCE wins over the generic
// manual prefix, and labels are redacted before crossing the adapter boundary.
{
  const text = 'anthropic (1 credentials):\n'
    + '  #1  sk-ant-api03-label-secret  oauth id=abcdef priority=0 manual:hermes_pkce\n'
  const { adapter } = adapterFor(text)
  const result = await adapter.listAccounts({ route: ROUTE })
  const row = result.accounts[0]
  assertEqual(row.poolSource, 'manual:hermes_pkce', 'the raw Hermes pool source is preserved')
  assertEqual(row.sourceKind, 'pkce', 'manual:hermes_pkce is classified as pkce, not manual')
  assertMatch(row.label, /redacted/, 'a secret-shaped label is redacted')
  assert(!JSON.stringify(result).includes('sk-ant-api03'), 'the label secret never crosses')
}

// Parse changes fail closed; unknown status text is never guessed.
{
  const cases = [
    [
      'unknown status',
      'anthropic (1 credentials):\n  #1  x  api_key id=abcdef priority=0 manual cooling down\n',
    ],
    [
      'rate-limited without left',
      'anthropic (1 credentials):\n  #1  x  api_key id=abcdef priority=0 manual rate-limited usage_limit (429)\n',
    ],
    [
      'auth failed without re-auth',
      'anthropic (1 credentials):\n  #1  x  oauth id=abcdef priority=0 device_code auth failed invalid_grant\n',
    ],
    [
      'changed header',
      'anthropic (1 credentials)\n  #1  x  api_key id=abcdef priority=0 manual\n',
    ],
    [
      'count mismatch',
      'anthropic (2 credentials):\n  #1  x  api_key id=abcdef priority=0 manual\n',
    ],
    [
      'bad entry id',
      'anthropic (1 credentials):\n  #1  x  api_key id=xyz priority=0 manual\n',
    ],
    [
      'duplicate entry id',
      'anthropic (2 credentials):\n  #1  x  api_key id=abcdef priority=0 manual\n  #2  y  api_key id=abcdef priority=1 manual\n',
    ],
  ]
  for (const [name, text] of cases) {
    const { adapter } = adapterFor(text)
    const result = await adapter.listAccounts({ route: ROUTE })
    assertEqual(result.status, 'error', `${name} fails the list`)
    assertEqual(result.code, 'PARSE_CHANGED', `${name} reports PARSE_CHANGED`)
    assertEqual(result.accounts.length, 0, `${name} returns no guessed rows`)
    assertEqual(result.errors[0].code, 'PARSE_CHANGED', `${name} exposes the error code`)
    assert(!JSON.stringify(result).includes('cooling down'), `${name} never echoes raw text`)
    assertNoSecrets(result, `${name} parse change`)
  }
}

// statusAccount re-reads the list and fails closed on an unknown form.
{
  const text = 'anthropic (1 credentials):\n  #1  x  api_key id=abcdef priority=0 manual cooling down\n'
  const { adapter, calls } = adapterFor(text)
  const result = await adapter.statusAccount({ accountId: 'hermes:anthropic:abcdef' })
  assertEqual(result.status, 'unknown', 'an unknown status form is not guessed')
  assertEqual(result.code, 'PARSE_CHANGED', 'an unknown status form reports PARSE_CHANGED')
  assertEqual(result.detail, 'Hermes auth list output changed', 'the detail is fixed and secret-free')
  assertEqual(calls.length, 1, 'status re-read the list once')
  assert(!JSON.stringify(result).includes('cooling down'), 'raw status text never crosses')
}

// A timed-out probe is bounded, reports TIMEOUT and aborts the child.
{
  const { adapter, calls } = adapterFor('hang', { timeoutMs: 25 })
  const started = Date.now()
  const listed = await adapter.listAccounts({ route: ROUTE })
  assert(Date.now() - started < 1000, 'the list probe is bounded')
  assertEqual(listed.status, 'error', 'a list timeout is an error')
  assertEqual(listed.code, 'TIMEOUT', 'a list timeout reports TIMEOUT')
  assertEqual(calls.length, 1, 'the runner was called once')
  assertEqual(calls[0].signal.aborted, true, 'the injected runner child signal is aborted')

  const statusStarted = Date.now()
  const status = await adapter.statusAccount({ accountId: 'hermes:anthropic:8f03ee' })
  assert(Date.now() - statusStarted < 1000, 'the status probe is bounded')
  assertEqual(status.status, 'unknown', 'a status timeout is not a guessed status')
  assertEqual(status.code, 'TIMEOUT', 'a status timeout reports TIMEOUT')
  assertEqual(calls.length, 2, 'the status probe used a second bounded call')
  assertEqual(calls[1].signal.aborted, true, 'the second child signal is aborted')
}

// Caller cancellation aborts the child and reports CANCELLED promptly.
{
  const { adapter, calls } = adapterFor('hang')
  const controller = new AbortController()
  const pending = adapter.listAccounts({ route: ROUTE, signal: controller.signal })
  await delay(5)
  const abortedAt = Date.now()
  controller.abort()
  const result = await pending
  assertEqual(result.code, 'CANCELLED', 'a cancelled list reports CANCELLED')
  assert(Date.now() - abortedAt < 400, 'the list does not wait for the default timeout')
  assertEqual(calls.length, 1, 'the child was started once')
  assertEqual(calls[0].signal.aborted, true, 'cancellation kills the child via the runner signal')

  const statusController = new AbortController()
  const statusPending = adapter.statusAccount({
    accountId: 'hermes:anthropic:8f03ee',
    signal: statusController.signal,
  })
  await delay(5)
  const statusAbortedAt = Date.now()
  statusController.abort()
  const status = await statusPending
  assertEqual(status.code, 'CANCELLED', 'a cancelled status probe reports CANCELLED')
  assert(Date.now() - statusAbortedAt < 400, 'statusAccount does not wait for the default timeout')
  assertEqual(calls[1].signal.aborted, true, 'the status child signal is aborted')

  const preAborted = new AbortController()
  preAborted.abort()
  const before = calls.length
  const pre = await adapter.listAccounts({ route: ROUTE, signal: preAborted.signal })
  assertEqual(pre.code, 'CANCELLED', 'a pre-aborted list reports CANCELLED')
  assertEqual(calls.length, before, 'a pre-aborted list never spawns')
}

// A runner that ignores the child signal still cannot hold the call pending.
{
  const { adapter } = adapterFor(() => new Promise(() => {}), { timeoutMs: 1000 })
  const controller = new AbortController()
  const pending = adapter.listAccounts({ route: ROUTE, signal: controller.signal })
  await delay(5)
  const abortedAt = Date.now()
  controller.abort()
  const result = await pending
  assertEqual(result.code, 'CANCELLED', 'an abort-ignoring runner reports CANCELLED, not TIMEOUT')
  assert(Date.now() - abortedAt < 400, 'the call does not wait for the 1000 ms timeout')
}

// A runner-owned abort/timeout is TIMEOUT unless the caller aborted.
{
  const { adapter: runnerAbort } = adapterFor(
    Object.assign(new Error('runner deadline'), { name: 'AbortError' }),
  )
  const listed = await runnerAbort.listAccounts({ route: ROUTE })
  assertEqual(listed.code, 'TIMEOUT', 'a runner-owned AbortError maps to TIMEOUT')
  const status = await runnerAbort.statusAccount({ accountId: 'hermes:anthropic:8f03ee' })
  assertEqual(status.code, 'TIMEOUT', 'a runner-owned AbortError maps to TIMEOUT for status')

  const { adapter: timeoutCode } = adapterFor(
    Object.assign(new Error('runner timeout'), { code: 'TIMEOUT' }),
  )
  assertEqual(
    (await timeoutCode.listAccounts({ route: ROUTE })).code,
    'TIMEOUT',
    'a runner TIMEOUT code maps to TIMEOUT',
  )

  const { adapter: killed } = adapterFor({ code: null, stdout: '', stderr: 'killed by runner deadline' })
  assertEqual((await killed.listAccounts({ route: ROUTE })).code, 'TIMEOUT', 'a null exit code maps to TIMEOUT')
  assertEqual(
    (await killed.statusAccount({ accountId: 'hermes:anthropic:8f03ee' })).code,
    'TIMEOUT',
    'a null exit code maps to TIMEOUT for status',
  )

  // Caller cancellation still wins over a runner-owned AbortError.
  const rejectAbort = () => new Promise((_, reject) => {
    setTimeout(() => reject(Object.assign(new Error('runner abort'), { name: 'AbortError' })), 50)
  })
  const { adapter: callerWins } = adapterFor(rejectAbort)
  const controller = new AbortController()
  const pending = callerWins.listAccounts({ route: ROUTE, signal: controller.signal })
  await delay(5)
  controller.abort()
  const cancelled = await pending
  assertEqual(cancelled.code, 'CANCELLED', 'a caller abort wins over a runner-owned AbortError')
}

// Profile scoping: factory default, route override, a clean env and `-p`.
{
  const { adapter, calls } = adapterFor(FIXTURE, {
    profile: 'factory',
    env: {
      HERMES_HOME: 'C:\\hermes-home',
      HERMES_PROFILE: 'ambient',
      HERMES_CONFIG: 'C:\\hermes-config.yaml',
      HERMES_CONFIG_DIR: 'C:\\hermes-config',
      PATH: 'C:\\Windows',
    },
  })
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.accounts.length, 7, 'a factory profile still lists its rows')
  assertEqual(calls[0].args, ['-p', 'factory', 'auth', 'list'], 'the factory profile becomes -p')
  assertEqual(calls[0].env.HERMES_PROFILE, undefined, 'an ambient profile selector is cleared')
  // WP19: a named legacy profile follows accountPaths. The custom install
  // root is preserved exactly as a launch would leave it; only the profile
  // selector is replaced by the single `-p` argument.
  assertEqual(calls[0].env.HERMES_HOME, 'C:\\hermes-home', 'the ambient install root is preserved')
  assertEqual(calls[0].env.HERMES_CONFIG, 'C:\\hermes-config.yaml', 'the ambient config file is preserved')
  assertEqual(calls[0].env.HERMES_CONFIG_DIR, 'C:\\hermes-config', 'the ambient config dir is preserved')
  assertEqual(calls[0].env.PATH, 'C:\\Windows', 'unrelated environment is preserved')
  assertEqual(calls[0].env.PYTHONIOENCODING, 'utf-8', 'child stdout is requested as UTF-8')
  assertEqual(calls[0].env.PYTHONUTF8, '1', 'Python UTF-8 mode is requested')

  const override = await adapter.listAccounts({ route: { ...ROUTE, profile: 'work' } })
  assertEqual(override.accounts.length, 7, 'a route profile lists rows')
  assertEqual(calls[1].args, ['-p', 'work', 'auth', 'list'], 'the route profile overrides the factory default')
  assertEqual(calls[1].route.profile, undefined, 'the route profile is not doubled by the host runner')
  assertEqual(calls[1].route.bin, 'hermes', 'the rest of the route is preserved')

  const status = await adapter.statusAccount({
    route: { ...ROUTE, profile: 'work' },
    accountId: 'hermes:anthropic:8f03ee',
  })
  assertEqual(status.status, 'api-key', 'status is scoped like the list')
  assertEqual(calls[2].args, ['-p', 'work', 'auth', 'list', 'anthropic'], 'status scopes to the profile and provider')

  // A registry row from another profile is refused before any spawn.
  const before = calls.length
  const conflict = await adapter.statusAccount({
    route: { ...ROUTE, profile: 'work' },
    account: {
      id: 'hermes:anthropic:8f03ee',
      providerId: 'anthropic',
      entryId: '8f03ee',
      binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: 'other' },
    },
  })
  assertEqual(conflict.code, 'INVALID_INPUT', 'a row from another profile is refused')
  assertEqual(calls.length, before, 'the cross-profile refusal never spawns')

  const invalid = await adapter.listAccounts({ route: { ...ROUTE, profile: '--flag' } })
  assertEqual(invalid.code, 'INVALID_INPUT', 'a flag-shaped profile is refused')
  assertEqual(calls.length, before, 'an invalid profile never spawns')

  // With no route/factory profile, the row's own binding profile scopes it.
  const { adapter: rootless, calls: rootlessCalls } = adapterFor(FIXTURE)
  const profiled = await rootless.statusAccount({
    account: {
      providerId: 'anthropic',
      entryId: '8f03ee',
      binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: 'work' },
    },
  })
  assertEqual(profiled.status, 'api-key', 'an explicit binding profile is usable without a route profile')
  assertEqual(rootlessCalls[0].args, ['-p', 'work', 'auth', 'list', 'anthropic'], 'the binding profile becomes -p')
}

// A valid ambient HERMES_PROFILE is the last profile fallback; an invalid one
// is ignored and still removed from the child environment.
{
  const { adapter, calls } = adapterFor(FIXTURE, { env: { HERMES_PROFILE: 'ambient' } })
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.accounts.length, 7, 'an ambient profile still lists its rows')
  assertEqual(calls[0].args, ['-p', 'ambient', 'auth', 'list'], 'a valid ambient HERMES_PROFILE becomes -p')
  assertEqual(calls[0].env.HERMES_PROFILE, undefined, 'the ambient selector is cleared from the child env')

  await adapter.statusAccount({ accountId: 'hermes:anthropic:8f03ee' })
  assertEqual(
    calls[1].args,
    ['-p', 'ambient', 'auth', 'list', 'anthropic'],
    'status uses the ambient fallback too',
  )

  const { adapter: invalid, calls: invalidCalls } = adapterFor(FIXTURE, {
    env: { HERMES_PROFILE: '--flag' },
  })
  await invalid.listAccounts({ route: ROUTE })
  assertEqual(invalidCalls[0].args, ['auth', 'list'], 'an invalid ambient profile is ignored')
  assertEqual(invalidCalls[0].env.HERMES_PROFILE, undefined, 'the invalid ambient selector is still cleared')
}

// A named profile never mixes a root list into its rows.
{
  const { adapter, calls } = adapterFor('', { profile: 'work' })
  const result = await adapter.listAccounts({
    route: ROUTE,
    accounts: [
      {
        id: 'hermes:anthropic:8f03ee',
        provider: 'hermes',
        label: 'root row',
        binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: null },
        authType: 'api_key',
      },
    ],
  })
  assertEqual(result.accounts.length, 0, 'no root/registry row is added to a named profile')
  assertEqual(calls.length, 1, 'only the profile-scoped list runs')
  assertEqual(calls[0].args, ['-p', 'work', 'auth', 'list'], 'the named profile is passed exactly once')
}

// Selection comes from the registry/host selection, never from next-up.
{
  const { adapter } = adapterFor(FIXTURE)
  const selected = await adapter.listAccounts({
    route: ROUTE,
    selection: { hermes: 'hermes:anthropic:8f03ee' },
  })
  assertEqual(byId(selected, 'hermes:anthropic:8f03ee').selected, true, 'the selected registry id is marked')
  assertEqual(byId(selected, 'hermes:anthropic:4bb9c1').selected, false, 'only one row is selected')
  assertEqual(byId(selected, 'hermes:anthropic:8f03ee').nextUp, true, 'selection and next-up are independent')

  const selectedByRegistry = await adapter.listAccounts({
    route: ROUTE,
    accounts: { selection: () => 'hermes:openai-codex:a1b2c3' },
  })
  assertEqual(byId(selectedByRegistry, 'hermes:openai-codex:a1b2c3').selected, true, 'a registry selection callback is honored')
  assertEqual(byId(selectedByRegistry, 'hermes:anthropic:8f03ee').selected, false, 'the next-up row is not selected by default')

  const none = await adapter.listAccounts({ route: ROUTE })
  assert(none.accounts.every((row) => row.selected === false), 'no selection leaves every row unselected')

  const listed = await adapter.listAccounts({ route: ROUTE, selection: 'hermes:anthropic:8f03ee' })
  const work = byId(listed, 'hermes:anthropic:8f03ee')
  const status = await adapter.statusAccount({ account: work })
  assertEqual(status.account.selected, true, 'a listed row keeps its selection through statusAccount')
  assertEqual(status.account.id, 'hermes:anthropic:8f03ee', 'the status row is the same stable id')
}

// H1: a registry row id (`hermes:work`) resolves through its credential binding
// in both list and status. The synthesized id remains directly addressable.
{
  const registryRow = {
    id: 'hermes:work',
    provider: 'hermes',
    label: 'Work',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: null },
    authType: 'api_key',
  }
  const { adapter } = adapterFor(FIXTURE)
  const listed = await adapter.listAccounts({
    route: ROUTE,
    accounts: [registryRow],
    selection: { hermes: 'hermes:work' },
  })
  assertEqual(
    byId(listed, 'hermes:anthropic:8f03ee').selected,
    true,
    'a registry alias selects its synthesized row',
  )
  assertEqual(listed.accounts.filter((row) => row.selected).length, 1, 'the alias selects exactly one row')

  const fromRegistry = await adapter.listAccounts({
    route: ROUTE,
    accounts: { list: () => [registryRow], selection: () => 'hermes:work' },
  })
  assertEqual(
    byId(fromRegistry, 'hermes:anthropic:8f03ee').selected,
    true,
    'the registry selection callback resolves the alias',
  )

  const status = await adapter.statusAccount({
    route: ROUTE,
    account: registryRow,
    accounts: [registryRow],
    selection: { hermes: 'hermes:work' },
  })
  assertEqual(status.status, 'api-key', 'the aliased row is re-probed')
  assertEqual(status.accountId, 'hermes:anthropic:8f03ee', 'status reports the synthesized row id')
  assertEqual(status.account.id, 'hermes:anthropic:8f03ee', 'the projected account uses the same id')
  assertEqual(status.account.selected, true, 'the registry alias keeps the selected flag')

  const byAlias = await adapter.statusAccount({
    route: ROUTE,
    accountId: 'hermes:work',
    accounts: [registryRow],
    selection: { hermes: 'hermes:work' },
  })
  assertEqual(byAlias.accountId, 'hermes:anthropic:8f03ee', 'an alias accountId resolves to the synthesized id')
  assertEqual(byAlias.account.selected, true, 'an alias accountId keeps the selected flag')

  const direct = await adapter.listAccounts({
    route: ROUTE,
    selection: 'hermes:openai-codex:a1b2c3',
  })
  assertEqual(byId(direct, 'hermes:openai-codex:a1b2c3').selected, true, 'a direct stable id still selects')

  // A root binding under a named profile is refused before any spawn (M2).
  const { adapter: profiled, calls: profiledCalls } = adapterFor(FIXTURE, { profile: 'work' })
  const rootStatus = await profiled.statusAccount({
    route: ROUTE,
    account: registryRow,
    accounts: [registryRow],
    selection: { hermes: 'hermes:work' },
  })
  assertEqual(rootStatus.code, 'INVALID_INPUT', 'a root binding under a named profile is refused')
  assertEqual(profiledCalls.length, 0, 'the cross-profile refusal never spawns the CLI')
}

// M2: an explicit `profile:null` binding is the root store, while an
// unspecified profile follows the route/factory scope.
{
  const { adapter, calls } = adapterFor(FIXTURE)
  const rootRow = {
    providerId: 'anthropic',
    entryId: '8f03ee',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: null },
  }
  const root = await adapter.statusAccount({ route: ROUTE, account: rootRow })
  assertEqual(root.status, 'api-key', 'an explicit root binding probes the root store')
  assertEqual(calls[0].args, ['auth', 'list', 'anthropic'], 'a root binding adds no -p')

  const { adapter: factoryAdapter, calls: factoryCalls } = adapterFor(FIXTURE, { profile: 'work' })
  const unspecified = await factoryAdapter.statusAccount({
    route: ROUTE,
    account: { providerId: 'anthropic', entryId: '8f03ee' },
  })
  assertEqual(unspecified.status, 'api-key', 'an unspecified profile follows the factory scope')
  assertEqual(
    factoryCalls[0].args,
    ['-p', 'work', 'auth', 'list', 'anthropic'],
    'the factory profile becomes -p for an unspecified binding',
  )

  const named = await factoryAdapter.statusAccount({
    route: ROUTE,
    account: {
      binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: 'work' },
    },
  })
  assertEqual(named.status, 'api-key', 'a matching binding profile is accepted under the factory scope')
}

// M3/WP19: a managed credential probe uses the very same env delta as its
// spawn binding. `bindingEnv` clears the Hermes selector table, so the probe
// clears the same names and both read the default install root.
{
  const binding = { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: 'work' }
  const spawn = bindingEnv(binding, { provider: 'hermes' })
  const { adapter, calls } = adapterFor(FIXTURE, {
    env: {
      HERMES_HOME: 'C:\\custom-home',
      HERMES_PROFILE: 'ambient',
      HERMES_CONFIG: 'C:\\custom.yaml',
      HERMES_CONFIG_DIR: 'C:\\custom',
      PATH: 'C:\\Windows',
    },
  })
  await adapter.statusAccount({
    route: ROUTE,
    account: {
      providerId: 'anthropic',
      entryId: '8f03ee',
      binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: 'work' },
    },
  })
  for (const name of spawn.clear) {
    assertEqual(
      calls[0].env[name],
      undefined,
      `${name} is cleared by both the probe and the spawn binding`,
    )
  }
  assertEqual(calls[0].args, ['-p', 'work', 'auth', 'list', 'anthropic'], 'the binding profile is one -p')
  assertEqual(calls[0].env.PATH, 'C:\\Windows', 'the parity scrub leaves the rest of the env intact')
}

// A label that legitimately ends in the next-up glyph is not the marker.
{
  const text = 'anthropic (1 credentials):\n  #1  Work \u2190  api_key id=abcdef priority=0 manual\n'
  const { adapter } = adapterFor(text)
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.accounts[0].label, 'Work \u2190', 'an arrow inside the label is preserved')
  assertEqual(result.accounts[0].nextUp, false, 'a label arrow is not treated as next-up')

  const both = 'anthropic (1 credentials):\n  #1  Work \u2190  api_key id=abcdef priority=0 manual \u2190\n'
  const { adapter: bothAdapter } = adapterFor(both)
  const bothResult = await bothAdapter.listAccounts({ route: ROUTE })
  assertEqual(bothResult.accounts[0].label, 'Work \u2190', 'the marker only strips the actual trailing peek')
  assertEqual(bothResult.accounts[0].nextUp, true, 'the genuine trailing marker is still next-up')
}

// statusAccount re-reads by entry id, never by index or label, and maps every
// documented form to the S0 status vocabulary.
{
  const { adapter, calls } = adapterFor(FIXTURE)
  const cases = [
    ['hermes:anthropic:8f03ee', 'api-key', 'ready', 'anthropic'],
    ['hermes:anthropic:7a2b1c', 'limited', 'rate-limited', 'anthropic'],
    ['hermes:anthropic:9c4d2e', 'expired', 'auth-failed', 'anthropic'],
    ['hermes:openai-codex:d4e5f6', 'signed-out', 'signed-out', 'openai-codex'],
  ]
  for (const [accountId, status, state, providerId] of cases) {
    const result = await adapter.statusAccount({ route: ROUTE, accountId })
    assertEqual(result.status, status, `${accountId} maps to ${status}`)
    assertEqual(result.state, state, `${accountId} keeps the ${state} form`)
    assertEqual(result.accountId, accountId, `${accountId} is echoed as the stable row id`)
    assertEqual(result.providerId, providerId, `${accountId} carries its Hermes provider`)
    assertEqual(result.entryId, accountId.split(':')[2], `${accountId} is addressed by entry id`)
    assertEqual(result.account.id, accountId, `${accountId} projects the same row id`)
    assert(STATUS_SET.has(result.status), `${accountId} status is in the S0 enum`)
  }
  assertEqual(
    calls.slice(0, 4).map((call) => call.args),
    [
      ['auth', 'list', 'anthropic'],
      ['auth', 'list', 'anthropic'],
      ['auth', 'list', 'anthropic'],
      ['auth', 'list', 'openai-codex'],
    ],
    'status scopes each probe to the row provider',
  )

  const byObject = await adapter.statusAccount({
    route: ROUTE,
    account: { providerId: 'anthropic', entryId: '8f03ee' },
  })
  assertEqual(byObject.status, 'api-key', 'a providerId + entryId object is a valid address')

  const byBareId = await adapter.statusAccount({ route: ROUTE, accountId: '8f03ee' })
  assertEqual(byBareId.status, 'api-key', 'a unique bare entry id is a valid address')
  assertEqual(byBareId.account.id, 'hermes:anthropic:8f03ee', 'the bare id resolves to its row')

  const before = calls.length
  for (const [name, address] of [
    ['index', '1'],
    ['label', 'work-seat'],
    ['missing object id', { label: 'work-seat' }],
  ]) {
    const invalid = await adapter.statusAccount({ route: ROUTE, accountId: address })
    assertEqual(invalid.code, 'INVALID_INPUT', `a ${name} is not a valid address`)
  }
  const invalidObject = await adapter.statusAccount({
    route: ROUTE,
    account: { label: 'work-seat' },
  })
  assertEqual(invalidObject.code, 'INVALID_INPUT', 'a label-only row is not a valid address')
  assertEqual(calls.length, before, 'invalid addresses never spawn the CLI')

  const missing = await adapter.statusAccount({ route: ROUTE, accountId: 'hermes:anthropic:ffffff' })
  assertEqual(missing.status, 'unknown', 'a missing entry is not guessed')
  assertEqual(missing.code, 'INVALID_INPUT', 'a missing entry reports INVALID_INPUT')
  assertEqual(missing.detail, 'No matching Hermes credential was found', 'the missing-entry detail is fixed')
}

// A bare entry id shared by two providers is ambiguous, not silently resolved.
{
  const text = [
    'anthropic (1 credentials):',
    '  #1  x  api_key id=abcdef priority=0 manual',
    '',
    'openai-codex (1 credentials):',
    '  #1  y  oauth id=abcdef priority=0 device_code',
    '',
  ].join('\n')
  const { adapter } = adapterFor(text)
  const result = await adapter.statusAccount({ accountId: 'abcdef' })
  assertEqual(result.code, 'INVALID_INPUT', 'an ambiguous bare entry id is refused')
  assertMatch(result.detail, /ambiguous/i, 'the ambiguity is explained')
}

// CLI missing, spawn failure and a non-zero exit are classified, never parsed.
{
  const missing = createHermesAccounts({ env: {}, now: () => CHECKED_AT })
  const missingList = await missing.listAccounts({ route: ROUTE })
  assertEqual(missingList.code, 'CLI_MISSING', 'a missing runner reports CLI_MISSING')
  const missingStatus = await missing.statusAccount({ accountId: 'hermes:anthropic:8f03ee' })
  assertEqual(missingStatus.code, 'CLI_MISSING', 'a missing runner reports CLI_MISSING for status')

  const { adapter: enoent } = adapterFor(Object.assign(new Error('missing'), { code: 'ENOENT' }))
  assertEqual((await enoent.listAccounts({ route: ROUTE })).code, 'CLI_MISSING', 'ENOENT maps to CLI_MISSING')

  const { adapter: failed } = adapterFor(new Error('exploded with sk-ant-api03-secret'))
  const failedResult = await failed.listAccounts({ route: ROUTE })
  assertEqual(failedResult.code, 'SPAWN_FAILED', 'an unknown spawn error maps to SPAWN_FAILED')
  assertNoSecrets(failedResult, 'a spawn failure')

  const { adapter: nonZero } = adapterFor({ code: 1, stdout: FIXTURE, stderr: 'sk-ant-api03-secret' })
  const nonZeroResult = await nonZero.listAccounts({ route: ROUTE })
  assertEqual(nonZeroResult.code, 'SPAWN_FAILED', 'a non-zero exit is never trusted as a list')
  assertEqual(nonZeroResult.accounts.length, 0, 'a non-zero exit returns no parsed rows')
  assertNoSecrets(nonZeroResult, 'a non-zero exit')

  const { adapter: repair } = adapterFor({
    code: 1,
    stdout: '',
    stderr: 'Run hermes auth add anthropic --type oauth to repair',
  })
  const repairList = await repair.listAccounts({ route: ROUTE })
  assertEqual(repairList.code, 'SPAWN_FAILED', 'a repair-bearing non-zero exit is still SPAWN_FAILED')
  assertMatch(repairList.warnings[0], /Run hermes auth add anthropic/, 'the list warning carries the repair line')
  assertMatch(repairList.error.message, /repair/, 'the list error carries the repair line')
  const repairStatus = await repair.statusAccount({ accountId: 'hermes:anthropic:8f03ee' })
  assertEqual(repairStatus.code, 'SPAWN_FAILED', 'status reports the same non-zero exit')
  assertMatch(repairStatus.detail, /Run hermes auth add anthropic/, 'the status detail carries the repair line')
  assertNoSecrets(repairList, 'a repair-bearing list')
  assertNoSecrets(repairStatus, 'a repair-bearing status')

  const { adapter: longRepair } = adapterFor({ code: 1, stderr: `repair ${'x'.repeat(1000)}` })
  const longResult = await longRepair.listAccounts({ route: ROUTE })
  assert(longResult.warnings[0].length <= 400, 'the repair line is bounded')
}

// A caller-supplied row can carry secrets, but statusAccount only reads its id
// and re-reads the CLI row; the caller's label/status/binding never crosses.
{
  const { adapter } = adapterFor(FIXTURE)
  const callerRow = {
    id: 'hermes:anthropic:8f03ee',
    provider: 'hermes',
    label: 'sk-ant-api03-caller-label',
    authType: 'oauth',
    status: 'signed-out',
    statusDetail: 'refresh_token=caller-secret',
    selected: true,
    binding: {
      kind: 'hermesCredential',
      providerId: 'anthropic',
      entryId: '8f03ee',
      profile: null,
      accessToken: 'access_token=caller-secret',
    },
  }
  const result = await adapter.statusAccount({ route: ROUTE, account: callerRow })
  assertEqual(result.status, 'api-key', 'the CLI status wins over a caller-supplied status')
  assertEqual(result.account.label, 'work-seat', 'the CLI label wins over a caller label')
  assertEqual(result.account.selected, true, 'the caller selection flag is preserved')
  assertNoSecrets(result, 'a caller row with secrets')
  assert(!JSON.stringify(result).includes('caller-secret'), 'caller secret fields never cross')
  assert(!JSON.stringify(result).includes('caller-label'), 'the caller label is not trusted')
}

console.log('accounts hermes adapter PASS')
