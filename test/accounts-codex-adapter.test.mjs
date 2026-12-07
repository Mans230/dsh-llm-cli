/**
 * Read-only Codex account adapter: status parsing, per-home environment,
 * optional identity projection, bounded timeout/cancel and secret-free output.
 * The fake runner mirrors the host `runCapture` signature.
 */
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { AccountError } from '../src/accounts/types.js'
import { createCodexAccounts } from '../src/accounts/codex-accounts.js'

const PROFILE_HOME = 'C:\\Users\\me'
const AMBIENT_CODEX_HOME = 'C:\\Users\\me\\.codex'
const WORK_HOME = 'C:\\Users\\me\\.codex-work'

function codexAccount(overrides = {}) {
  return {
    id: 'codex:work',
    provider: 'codex',
    label: 'Work',
    binding: { kind: 'codexHome', codexHome: WORK_HOME },
    authType: 'unknown',
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    source: 'manual',
    ...overrides,
  }
}

/**
 * Fake runner keyed by the child's CODEX_HOME. Every call is recorded so the
 * tests can assert both the environment and the child signal.
 */
function fakeRunner(table, calls = []) {
  const run = async (route, args, options = {}) => {
    const key = options.env?.CODEX_HOME ?? 'default'
    calls.push({
      route,
      args: [...args],
      env: { ...(options.env ?? {}) },
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    })
    const entry = table[key] ?? table.default
    if (entry === 'hang') {
      return await new Promise((_, reject) => {
        options.signal?.addEventListener(
          'abort',
          () => reject(new Error('child killed by injected runner')),
          { once: true },
        )
      })
    }
    if (entry instanceof Error) throw entry
    return { ...entry }
  }
  return { run, calls }
}

function jsonIncludes(value, needle) {
  return JSON.stringify(value).includes(needle)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function assertNoSecrets(value, message) {
  for (const needle of ['sk-', 'SECRET', 'accessToken', 'refreshToken', 'userId', 'auth.json', WORK_HOME, AMBIENT_CODEX_HOME]) {
    assert(!jsonIncludes(value, needle), `${message}: ${needle} must not cross the boundary`)
  }
}

// Capabilities are deliberately read-only; every mutation returns NOT_SUPPORTED.
{
  const { run } = fakeRunner({ default: { code: 0, stdout: 'Logged in using ChatGPT' } })
  const adapter = createCodexAccounts({ runCapture: run, env: {}, platform: 'win32', home: PROFILE_HOME })
  assertEqual(adapter.provider, 'codex', 'the adapter serves the codex route')
  assertEqual(adapter.capabilities.list, true, 'list is supported')
  assertEqual(adapter.capabilities.status, true, 'status is supported')
  for (const operation of ['add', 'use', 'remove', 'reAuth', 'deleteData']) {
    assertEqual(adapter.capabilities[operation], false, `${operation} is not supported`)
  }
  for (const [name, call] of [
    ['addAccount', () => adapter.addAccount({})],
    ['useAccount', () => adapter.useAccount({})],
    ['removeAccount', () => adapter.removeAccount({})],
    ['reAuthAccount', () => adapter.reAuthAccount({})],
    ['deleteAccountData', () => adapter.deleteAccountData({})],
  ]) {
    const result = await call()
    assertEqual(result.status, 'error', `${name} fails closed`)
    assertEqual(result.error.code, 'NOT_SUPPORTED', `${name} reports NOT_SUPPORTED`)
  }
}

// ChatGPT sign-in, default vs home environment, selection and projection.
{
  const signedIn = { code: 0, stdout: 'Welcome to Codex\nLogged in using ChatGPT\n', stderr: '' }
  const { run, calls } = fakeRunner({ default: signedIn, [WORK_HOME]: signedIn })
  const readFileCalls = []
  const baseEnv = { PATH: 'C:\\Windows', CODEX_HOME: AMBIENT_CODEX_HOME, codex_home: 'C:\\lower' }
  const adapter = createCodexAccounts({
    runCapture: run,
    readFile: (...args) => {
      readFileCalls.push(args)
      throw new Error('auth-store reads are forbidden')
    },
    env: baseEnv,
    platform: 'win32',
    home: PROFILE_HOME,
    timeoutMs: 500,
  })

  const result = await adapter.listAccounts({
    route: { bin: 'codex' },
    accounts: [codexAccount()],
    selection: 'codex:work',
  })
  assertEqual(result.status, 'ok', 'a successful list is ok')
  assertEqual(result.accounts.length, 2, 'one registry row plus the synthesized default')
  const work = result.accounts.find((row) => row.id === 'codex:work')
  const host = result.accounts.find((row) => row.id === 'codex:default')
  assert(work && host, 'both rows are present')
  assertEqual(work.status, 'signed-in', 'ChatGPT status parses')
  assertEqual(work.authType, 'oauth', 'ChatGPT is an OAuth credential')
  assertEqual(work.bindingKind, 'codexHome', 'the home binding is named, not exposed')
  assertEqual(work.selected, true, 'the selected row is marked')
  assertEqual(host.status, 'signed-in', 'the default row is probed too')
  assertEqual(host.bindingKind, 'default', 'the default binding stays default')
  assertEqual(host.selected, false, 'only one row is selected')
  assertEqual(work.statusDetail, 'Signed in with ChatGPT', 'the status detail is a fixed safe phrase')

  // WP15: the default row probes the actual inherited ambient home, not a
  // cleared default, so its status cannot disagree with a legacy launch.
  const defaultCall = calls.find((call) => call.env.CODEX_HOME === AMBIENT_CODEX_HOME)
  const homeCall = calls.find((call) => call.env.CODEX_HOME === WORK_HOME)
  assert(defaultCall && homeCall, 'each row got its own probe')
  assertEqual(calls.length, 2, 'each row is probed exactly once')
  assertEqual(
    Object.keys(defaultCall.env).filter((key) => key.toUpperCase() === 'CODEX_HOME'),
    ['CODEX_HOME'],
    'the default probe inherits the ambient home once and drops case variants',
  )
  assertEqual(homeCall.args, ['login', 'status'], 'the probe is exactly codex login status')
  assertEqual(
    Object.keys(homeCall.env).filter((key) => key.toUpperCase() === 'CODEX_HOME'),
    ['CODEX_HOME'],
    'a home binding replaces case variants instead of inheriting two values',
  )
  assertEqual(baseEnv.CODEX_HOME, AMBIENT_CODEX_HOME, 'the base environment is never mutated')
  assertEqual(readFileCalls.length, 0, 'auth.json is never read')

  assertNoSecrets(result, 'a ChatGPT list')
  assert(!jsonIncludes(result, 'Logged in using ChatGPT'), 'raw CLI output does not cross')
}

// API-key status: the masked key in real output must never reach the row, and
// there is no identity to read for this credential type.
{
  const apiKeyLine = 'API key configured - sk-abcdefSECRET123'
  const { run } = fakeRunner({ default: { code: 0, stdout: apiKeyLine } })
  const accountReadCalls = []
  const adapter = createCodexAccounts({
    runCapture: run,
    accountRead: async () => {
      accountReadCalls.push('called')
      return { email: 'should-not@example.com' }
    },
    env: {},
    platform: 'win32',
    home: PROFILE_HOME,
  })
  const result = await adapter.listAccounts({ route: { bin: 'codex' }, accounts: [] })
  const row = result.accounts[0]
  assertEqual(row.status, 'api-key', 'API key status parses')
  assertEqual(row.authType, 'api_key', 'API key is recorded as an API-key account')
  assertEqual(row.statusDetail, 'API key configured', 'the masked key is not copied into the detail')
  assertEqual(accountReadCalls.length, 0, 'an API-key row skips the identity app-server read')
  assertEqual(row.identity, undefined, 'an API-key row has no identity')
  assertNoSecrets(result, 'an API-key list')
  assert(!jsonIncludes(result, 'abcdef'), 'the masked key value does not cross')
}

// Signed-out: exit 1 is authoritative, including when stdout is empty.
{
  const { run } = fakeRunner({ default: { code: 1, stdout: 'Not logged in', stderr: '' } })
  const adapter = createCodexAccounts({ runCapture: run, env: {}, platform: 'win32', home: PROFILE_HOME })
  const result = await adapter.statusAccount({ route: { bin: 'codex' }, account: codexAccount() })
  assertEqual(result.status, 'signed-out', 'exit 1 reports signed-out')
  assertEqual(result.account.status, 'signed-out', 'the projected row carries the status')
  assertEqual(result.code, undefined, 'a documented signed-out result is not a parse error')

  const empty = fakeRunner({ default: { code: 1, stdout: '', stderr: '' } })
  const emptyAdapter = createCodexAccounts({ runCapture: empty.run, env: {}, platform: 'win32', home: PROFILE_HOME })
  const emptyResult = await emptyAdapter.statusAccount({ route: { bin: 'codex' }, account: codexAccount() })
  assertEqual(emptyResult.status, 'signed-out', 'exit 1 alone is not-signed-in')

  // Exit 1 and the documented "Not logged in" line outrank any speculative
  // free-text meaning; they are not a policy or expiry heuristic.
  const policyText = fakeRunner({
    default: { code: 1, stdout: 'Not logged in. forced login method policy blocked', stderr: '' },
  })
  const policyAdapter = createCodexAccounts({
    runCapture: policyText.run,
    env: {},
    platform: 'win32',
    home: PROFILE_HOME,
  })
  const policyResult = await policyAdapter.statusAccount({ route: { bin: 'codex' }, account: codexAccount() })
  assertEqual(policyResult.status, 'signed-out', 'exit 1 wins over speculative policy text')
  assertEqual(policyResult.code, undefined, 'exit 1 is not reported as a parse or policy failure')

  const expiredText = fakeRunner({ default: { code: 0, stdout: 'credential expired', stderr: '' } })
  const expiredAdapter = createCodexAccounts({
    runCapture: expiredText.run,
    env: {},
    platform: 'win32',
    home: PROFILE_HOME,
  })
  const expiredResult = await expiredAdapter.statusAccount({ route: { bin: 'codex' }, account: codexAccount() })
  assertEqual(expiredResult.status, 'unreadable', 'undocumented expiry text is not guessed')
  assertEqual(expiredResult.code, 'PARSE_CHANGED', 'undocumented expiry text fails closed')
}

// Parse change fails closed: never guess signed-out from unknown text.
{
  const { run } = fakeRunner({ default: { code: 0, stdout: 'Everything is fine', stderr: '' } })
  const adapter = createCodexAccounts({ runCapture: run, env: {}, platform: 'win32', home: PROFILE_HOME })
  const status = await adapter.statusAccount({ route: { bin: 'codex' }, account: codexAccount() })
  assertEqual(status.status, 'unreadable', 'unknown output is unreadable')
  assertEqual(status.code, 'PARSE_CHANGED', 'unknown output reports PARSE_CHANGED')
  assert(!jsonIncludes(status, 'Everything is fine'), 'unknown raw output is not echoed')

  const list = await adapter.listAccounts({ route: { bin: 'codex' }, accounts: [] })
  assertEqual(list.accounts[0].status, 'unreadable', 'a list row fails closed too')
  assertEqual(list.accounts[0].statusDetail, 'Codex status output was not recognized', 'the detail is fixed')
  assertEqual(list.errors[0].code, 'PARSE_CHANGED', 'the list exposes the error code')
  assertMatch(list.warnings[0], /PARSE_CHANGED/, 'the warning names the code without raw text')
}

// Identity is projected to display-only fields, and secrets/user ids are dropped.
{
  const { run } = fakeRunner({ default: { code: 0, stdout: 'Logged in using ChatGPT' } })
  const accountReadCalls = []
  const adapter = createCodexAccounts({
    runCapture: run,
    accountRead: async (home, options) => {
      accountReadCalls.push({ home, hasSignal: Boolean(options?.signal), timeoutMs: options?.timeoutMs })
      return {
        email: 'owner@example.com',
        planType: 'team',
        workspaceName: 'Example Workspace',
        userId: 'user-SECRET',
        accessToken: 'access-SECRET',
        tokens: { refresh_token: 'refresh-SECRET' },
      }
    },
    env: {},
    platform: 'win32',
    home: PROFILE_HOME,
  })
  const result = await adapter.listAccounts({ route: { bin: 'codex' }, accounts: [codexAccount()] })
  const work = result.accounts.find((row) => row.id === 'codex:work')
  const host = result.accounts.find((row) => row.id === 'codex:default')
  assertEqual(
    work.identity,
    { email: 'owner@example.com', planType: 'team', workspaceName: 'Example Workspace' },
    'identity keeps only the display fields',
  )
  assertEqual(host.identity.email, 'owner@example.com', 'the default identity comes from its own home')
  assert(accountReadCalls.some((call) => call.home === WORK_HOME), 'the home binding identity uses its home')
  assert(accountReadCalls.some((call) => call.home === 'C:\\Users\\me\\.codex'), 'the default identity uses ~/.codex')
  assert(accountReadCalls.every((call) => call.hasSignal), 'identity reads are cancellable')
  assertNoSecrets(result, 'an identity-bearing list')
}

// A timeout aborts the child signal and reports TIMEOUT without hanging.
{
  const { run, calls } = fakeRunner({ default: 'hang' })
  const adapter = createCodexAccounts({
    runCapture: run,
    env: {},
    platform: 'win32',
    home: PROFILE_HOME,
    timeoutMs: 25,
  })
  const started = Date.now()
  const result = await adapter.statusAccount({ route: { bin: 'codex' }, account: codexAccount() })
  assert(Date.now() - started < 1000, 'the probe is bounded')
  assertEqual(result.status, 'unreadable', 'a timeout is not a guessed status')
  assertEqual(result.code, 'TIMEOUT', 'a timeout reports TIMEOUT')
  assertEqual(calls.length, 1, 'the runner was called once')
  assertEqual(calls[0].signal.aborted, true, 'the injected runner child signal is aborted')
}

// Caller cancellation rejects with CANCELLED and aborts the child signal.
{
  const { run, calls } = fakeRunner({ default: 'hang' })
  const adapter = createCodexAccounts({ runCapture: run, env: {}, platform: 'win32', home: PROFILE_HOME })
  const controller = new AbortController()
  const pending = adapter.statusAccount({
    route: { bin: 'codex' },
    account: codexAccount(),
    signal: controller.signal,
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  controller.abort()
  let failure
  try {
    await pending
  } catch (error) {
    failure = error
  }
  assert(failure instanceof AccountError, 'cancellation rejects with a typed account error')
  assertEqual(failure.code, 'CANCELLED', 'cancellation reports CANCELLED')
  assertEqual(calls.length, 1, 'the child was started once')
  assertEqual(calls[0].signal.aborted, true, 'cancellation kills the child via the runner signal')
}

// Pre-aborted work never spawns.
{
  const { run, calls } = fakeRunner({ default: { code: 0, stdout: 'Logged in using ChatGPT' } })
  const adapter = createCodexAccounts({ runCapture: run, env: {}, platform: 'win32', home: PROFILE_HOME })
  const controller = new AbortController()
  controller.abort()
  let failure
  try {
    await adapter.listAccounts({ route: { bin: 'codex' }, accounts: [], signal: controller.signal })
  } catch (error) {
    failure = error
  }
  assertEqual(failure?.code, 'CANCELLED', 'a pre-aborted list rejects with CANCELLED')
  assertEqual(calls.length, 0, 'no child is spawned after cancellation')
}

// A registry-like object is accepted, and one broken home does not hide others.
{
  const good = { code: 0, stdout: 'Logged in using ChatGPT' }
  const { run } = fakeRunner({ default: good, [WORK_HOME]: { code: 0, stdout: 'mystery output' } })
  const adapter = createCodexAccounts({ runCapture: run, env: {}, platform: 'win32', home: PROFILE_HOME })
  const registry = {
    list: (provider) => (provider === 'codex' ? [codexAccount()] : []),
    selection: () => 'codex:default',
  }
  const result = await adapter.listAccounts({ route: { bin: 'codex' }, accounts: registry })
  assertEqual(result.accounts.length, 2, 'registry rows plus default are listed')
  assertEqual(result.accounts.find((row) => row.id === 'codex:work').status, 'unreadable', 'the broken home fails closed')
  assertEqual(result.accounts.find((row) => row.id === 'codex:default').status, 'signed-in', 'the healthy home still lists')
  assertEqual(result.accounts.find((row) => row.id === 'codex:default').selected, true, 'registry selection is honored')
  assertEqual(result.status, 'ok', 'a partial failure still returns rows')
}

// Duplicate homes collapse to the first registry row, and only one probe runs.
{
  const { run, calls } = fakeRunner({ default: { code: 0, stdout: 'Logged in using ChatGPT' } })
  const adapter = createCodexAccounts({ runCapture: run, env: {}, platform: 'win32', home: PROFILE_HOME })
  const first = codexAccount({ id: 'codex:first', label: 'First' })
  const second = codexAccount({
    id: 'codex:second',
    label: 'Second',
    binding: { kind: 'codexHome', codexHome: 'C:\\Users\\me\\.CODEX-WORK' },
  })
  const result = await adapter.listAccounts({ route: { bin: 'codex' }, accounts: [first, second] })
  assertEqual(result.accounts.length, 2, 'the duplicate home plus the default are listed')
  assertEqual(result.accounts.map((row) => row.id), ['codex:default', 'codex:first'], 'the first duplicate wins')
  assertEqual(
    calls.filter((call) => call.env.CODEX_HOME === WORK_HOME).length,
    1,
    'the duplicate home is probed once',
  )
  assert(!jsonIncludes(result, WORK_HOME), 'the home path still never crosses')
}

// A throwing registry read is surfaced as degraded, not silently hidden.
{
  const { run } = fakeRunner({ default: { code: 0, stdout: 'Logged in using ChatGPT' } })
  const adapter = createCodexAccounts({ runCapture: run, env: {}, platform: 'win32', home: PROFILE_HOME })
  const brokenRegistry = {
    list: () => {
      throw new Error(`registry exploded at ${WORK_HOME}`)
    },
    selection: () => {
      throw new Error('selection exploded')
    },
  }
  const result = await adapter.listAccounts({ route: { bin: 'codex' }, accounts: brokenRegistry })
  assertEqual(result.degraded, true, 'a registry failure is marked degraded')
  assertEqual(result.accounts.length, 1, 'the default row is still returned')
  assertEqual(result.accounts[0].id, 'codex:default', 'the default row is the remaining row')
  assertEqual(result.errors[0].code, 'REGISTRY_DEGRADED', 'the result carries REGISTRY_DEGRADED')
  assertMatch(result.warnings[0], /REGISTRY_DEGRADED/, 'the warning names the code')
  assertNoSecrets(result, 'a degraded registry result')
  assert(!jsonIncludes(result, 'registry exploded'), 'the raw registry error is not echoed')
}

// H2: a row returned by listAccounts can be passed straight to statusAccount,
// and its selection flag survives.
{
  const signedIn = { code: 0, stdout: 'Logged in using ChatGPT', stderr: '' }
  const { run } = fakeRunner({ default: signedIn, [WORK_HOME]: signedIn })
  const adapter = createCodexAccounts({
    runCapture: run,
    env: {},
    platform: 'win32',
    home: PROFILE_HOME,
    timeoutMs: 500,
    now: () => 1733490000000,
  })
  const listed = await adapter.listAccounts({
    route: { bin: 'codex' },
    accounts: [codexAccount()],
    selection: 'codex:work',
  })
  const work = listed.accounts.find((row) => row.id === 'codex:work')
  const host = listed.accounts.find((row) => row.id === 'codex:default')
  assertEqual(work.selected, true, 'the selected row is marked by the list')

  const workStatus = await adapter.statusAccount({ route: { bin: 'codex' }, account: work })
  assertEqual(workStatus.status, 'signed-in', 'statusAccount accepts a row returned by listAccounts')
  assertEqual(workStatus.code, undefined, 'a listed row is not INVALID_INPUT')
  assertEqual(workStatus.account.selected, true, 'the listed row keeps its selection')

  const direct = await adapter.statusAccount(work)
  assertEqual(direct.status, 'signed-in', 'statusAccount accepts the bare listed row too')
  assertEqual(direct.account.selected, true, 'a bare listed row keeps its selection')

  const hostStatus = await adapter.statusAccount({ route: { bin: 'codex' }, account: host })
  assertEqual(hostStatus.status, 'signed-in', 'the listed default row is re-probed too')
  assertEqual(hostStatus.account.selected, false, 'the unselected listed row stays unselected')

  assertEqual(typeof workStatus.checkedAt, 'number', 'checkedAt is an epoch-millisecond number')
  assertEqual(listed.checkedAt, 1733490000000, 'checkedAt comes from the injected clock')

  const overridden = await adapter.statusAccount({
    route: { bin: 'codex' },
    account: host,
    selected: true,
  })
  assertEqual(overridden.account.selected, true, 'an explicit selected argument overrides the row')
}

// M3: a runner that ignores the child signal must still be cancelled promptly,
// and cancellation wins over the timeout.
{
  const ignoreAbort = async () => await new Promise(() => {})
  const adapter = createCodexAccounts({
    runCapture: ignoreAbort,
    env: {},
    platform: 'win32',
    home: PROFILE_HOME,
    timeoutMs: 1000,
  })
  const controller = new AbortController()
  const pending = adapter.statusAccount({
    route: { bin: 'codex' },
    account: codexAccount(),
    signal: controller.signal,
  })
  await delay(5)
  const abortedAt = Date.now()
  controller.abort()
  let failure
  try {
    await pending
  } catch (error) {
    failure = error
  }
  assertEqual(failure?.code, 'CANCELLED', 'an abort-ignoring runner reports CANCELLED, not TIMEOUT')
  assert(Date.now() - abortedAt < 400, 'statusAccount does not wait for the 1000 ms timeout')

  const listController = new AbortController()
  const listPending = adapter.listAccounts({
    route: { bin: 'codex' },
    accounts: [],
    signal: listController.signal,
  })
  await delay(5)
  const listAbortedAt = Date.now()
  listController.abort()
  let listFailure
  try {
    await listPending
  } catch (error) {
    listFailure = error
  }
  assertEqual(listFailure?.code, 'CANCELLED', 'an abort-ignoring list rejects with CANCELLED')
  assert(Date.now() - listAbortedAt < 400, 'listAccounts does not wait for the 1000 ms timeout')
}

// L6: a caller-supplied `.CODEX` home is recognised case-insensitively on win32.
{
  const { run } = fakeRunner({ default: { code: 0, stdout: 'Logged in using ChatGPT' } })
  const homes = []
  const adapter = createCodexAccounts({
    runCapture: run,
    accountRead: async (home) => {
      homes.push(home)
      return { email: 'owner@example.com' }
    },
    env: {},
    platform: 'win32',
    home: 'C:\\Users\\me\\.CODEX',
  })
  await adapter.listAccounts({ route: { bin: 'codex' }, accounts: [] })
  assert(homes.includes('C:\\Users\\me\\.CODEX'), 'a .CODEX profile root is used as the home')
  assert(!homes.includes('C:\\Users\\me\\.CODEX\\.codex'), 'a .CODEX home is not joined with .codex again')
}

console.log('accounts codex adapter PASS')
