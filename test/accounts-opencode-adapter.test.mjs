/**
 * Read-only OpenCode account adapter.
 *
 * Covers the safe CLI JSON source, duplicate labels with distinct credential
 * ids, API-key vs OAuth vs environment methods, the optional active-flag
 * projection from `GET /api/credential`, parse-change failure, bounded timeout,
 * cancellation and the NOT_SUPPORTED read-only capabilities.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { projectAccountView } from '../src/accounts/adapter.js'
import { createOpencodeAccounts } from '../src/accounts/opencode-accounts.js'

const here = dirname(fileURLToPath(import.meta.url))
const authListJson = readFileSync(join(here, 'fixtures', 'accounts', 'opencode', 'auth-list.json'), 'utf8')
const credentialsActive = JSON.parse(
  readFileSync(join(here, 'fixtures', 'accounts', 'opencode', 'credentials-active.json'), 'utf8'),
)

const ROUTE = { bin: 'opencode', binArgs: [] }
const SECRET_MARKERS = [
  'cli-access-secret',
  'cli-refresh-secret',
  'cli-token-secret',
  'server-refresh-secret',
  'server-access-secret',
  'server-api-key-secret',
  'server-zai-token',
  'server-zai-access',
  'account-secret',
  'sk-',
]

/**
 * Fake capture with the host's `(route, args, { env, signal, timeoutMs })`
 * signature. `hang` waits for the adapter's abort signal, so a timeout test
 * does not leave a live timer behind.
 */
function fakeRunner(source, calls = []) {
  const run = async (route, args, options = {}) => {
    calls.push({
      route,
      args: [...args],
      env: options.env,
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
    if (typeof source === 'object' && source !== null) return source
    return { code: 0, stdout: String(source), stderr: '' }
  }
  return { run, calls }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function noSecrets(value, message) {
  const text = JSON.stringify(value)
  for (const marker of SECRET_MARKERS) {
    assert(!text.includes(marker), `${message}: ${marker} must not cross the adapter boundary`)
  }
}

function byCredentialId(result, credentialId) {
  return result.accounts.find((row) => row.credentialId === credentialId)
}

// Capabilities are read-only, and no unsupported action reaches the runner.
{
  const { run, calls } = fakeRunner(authListJson)
  const adapter = createOpencodeAccounts({ runCapture: run, route: ROUTE, env: {} })
  assertEqual(adapter.id, 'opencode', 'the adapter id is the provider route')
  assertEqual(adapter.provider, 'opencode', 'the adapter serves the opencode route')
  assertEqual(adapter.capabilities.list, true, 'list is supported')
  assertEqual(adapter.capabilities.status, true, 'status is supported')
  for (const operation of ['add', 'use', 'remove', 'reAuth', 'deleteData']) {
    assertEqual(adapter.capabilities[operation], false, `${operation} is not supported`)
    assertEqual(
      adapter.capabilities.unsupported[operation],
      'NOT_SUPPORTED',
      `${operation} documents NOT_SUPPORTED`,
    )
  }
  assertEqual(adapter.capabilities.readOnly, true, 'the slice is marked read-only')
  assertEqual(adapter.capabilities.binding, 'credential', 'OpenCode uses credential bindings')
  assertEqual(adapter.capabilities.activeScope, 'profile-global', 'active state is profile-global')

  for (const [name, call] of [
    ['addAccount', () => adapter.addAccount({})],
    ['useAccount', () => adapter.useAccount({})],
    ['removeAccount', () => adapter.removeAccount({})],
    ['reAuthAccount', () => adapter.reAuthAccount({})],
    ['deleteAccountData', () => adapter.deleteAccountData({})],
    ['deleteData', () => adapter.deleteData({})],
  ]) {
    const result = await call()
    assertEqual(result.status, 'error', `${name} fails closed`)
    assertEqual(result.code, 'NOT_SUPPORTED', `${name} reports a top-level code`)
    assertEqual(result.error.code, 'NOT_SUPPORTED', `${name} returns a NOT_SUPPORTED error`)
  }
  assertEqual(calls.length, 0, 'unsupported actions never spawn the CLI')
}

// CLI JSON: multiple integrations, duplicate labels, method mapping and env row.
{
  const { run, calls } = fakeRunner(authListJson)
  const adapter = createOpencodeAccounts({ runCapture: run, route: ROUTE, env: {} })
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.status, 'ok', 'a populated list is ok')
  assertEqual(result.code, 'OK', 'successful list reports OK')
  assertEqual(result.accounts.length, 6, 'every connection becomes one row')
  assertEqual(result.groups.length, 3, 'rows are grouped by integration')
  assertEqual(
    result.groups.map((group) => group.name),
    ['OpenAI', 'Anthropic', 'Z.AI'],
    'groups carry the integration display name',
  )
  assertEqual(result.integrations, result.groups, 'the integration alias points at the same groups')

  const openai = result.groups.find((group) => group.integrationId === 'openai')
  assertEqual(openai.accounts.length, 3, 'all OpenAI credentials stay under OpenAI')

  // Labels collide deliberately in the fixture; ids are the only key.
  const workRows = openai.accounts.filter((row) => row.label === 'Work')
  assertEqual(workRows.length, 2, 'duplicate labels are both preserved')
  assertEqual(new Set(workRows.map((row) => row.id)).size, 2, 'duplicate labels get distinct ids')
  assertEqual(new Set(workRows.map((row) => row.credentialId)).size, 2, 'credential ids are distinct')
  for (const row of workRows) {
    assertMatch(row.id, /^opencode:cred_/, 'the registry id is provider-prefixed and stable')
    assertMatch(row.credentialId, /^cred_/, 'the credential id is the stable cred_... id')
    assertEqual(row.binding.kind, 'opencodeCredential', 'credential rows carry the S0 binding')
    assertEqual(row.binding.integrationId, 'openai', 'the binding carries the integration id')
    assertEqual(row.binding.credentialId, row.credentialId, 'the binding carries the credential id')
  }

  const oauth = byCredentialId(result, 'cred_openai_4')
  const key = byCredentialId(result, 'cred_openai_key')
  const env = result.accounts.find((row) => row.authType === 'env')
  assertEqual(oauth.method, 'OAuth', 'an oauth connection is labelled OAuth')
  assertEqual(oauth.authType, 'oauth', 'an oauth connection has oauth authType')
  assertEqual(oauth.status, 'signed-in', 'a stored OAuth credential maps to signed-in')
  assertEqual(key.method, 'API key', 'a key connection is labelled API key')
  assertEqual(key.authType, 'api_key', 'a key connection has api_key authType')
  assertEqual(key.status, 'api-key', 'a stored API key maps to api-key')
  assertEqual(env.method, 'Environment', 'an env connection is labelled Environment')
  assertEqual(env.authType, 'env', 'an env connection has env authType')
  assertEqual(env.status, 'signed-in', 'a stored environment row maps to signed-in')
  assertEqual(env.bindingKind, 'unknown', 'an env connection is not a stored credential binding')
  assertMatch(env.readOnlyReason, /ANTHROPIC_API_KEY/, 'an env row names its variable without its value')

  const external = byCredentialId(result, 'cred_zai_1')
  assertEqual(external.method, 'External', 'an external connection is labelled External')
  assertEqual(external.status, 'signed-in', 'a stored external credential maps to signed-in')
  const needs = byCredentialId(result, 'cred_zai_2')
  assertEqual(needs.status, 'signed-out', 'an explicit needs_auth status maps to signed-out')
  assertEqual(needs.statusDetail, 'Needs sign-in', 'the signed-out detail stays user-facing')
  const accountStatusValues = [
    'signed-in', 'signed-out', 'expired', 'api-key', 'unreadable', 'policy-blocked', 'unknown',
  ]
  for (const row of result.accounts) {
    assert(accountStatusValues.includes(row.status), `row status ${row.status} is in the S0 enum`)
  }

  for (const row of result.accounts) {
    assert(!Object.hasOwn(row, 'active'), 'without a server, active is omitted rather than guessed')
    assertEqual(row.selected, false, 'no selection is invented without a server or registry hint')
    assertEqual(row.activeScope, 'profile-global', 'every row carries the profile-global scope')
    assertEqual(row.inUseBySessions, 0, 'the read-only list claims no sessions')
  }
  assertEqual(calls.length, 1, 'one CLI list command serves the whole account list')
  assertEqual(calls[0].args, ['auth', 'list', '--format', 'json'], 'the machine-readable list is preferred')
  assertEqual(calls[0].route, ROUTE, 'the supplied route is forwarded to the runner')
  assertEqual(calls[0].timeoutMs, 30_000, 'the default bounded list timeout is forwarded')
  noSecrets(result, 'the CLI list result')
}

// A genuinely empty list uses EMPTY, not OK.
{
  const { run } = fakeRunner('[]')
  const adapter = createOpencodeAccounts({ runCapture: run, route: ROUTE, env: {} })
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.status, 'empty', 'an empty credential store is empty')
  assertEqual(result.code, 'EMPTY', 'an empty list reports EMPTY')
  assertEqual(result.accounts.length, 0, 'an empty list returns no rows')
}

// Env ids are order-independent; duplicate names collapse before hashing.
{
  const envJson = (names) => JSON.stringify([
    {
      id: 'anthropic',
      name: 'Anthropic',
      connections: [{ type: 'env', names }],
    },
  ])
  const first = createOpencodeAccounts({
    runCapture: fakeRunner(envJson(['ZHIPU_API_KEY', 'ANTHROPIC_API_KEY'])).run,
    route: ROUTE,
    env: {},
  })
  const second = createOpencodeAccounts({
    runCapture: fakeRunner(envJson(['ANTHROPIC_API_KEY', 'ZHIPU_API_KEY', 'ANTHROPIC_API_KEY'])).run,
    route: ROUTE,
    env: {},
  })
  const a = await first.listAccounts({ route: ROUTE })
  const b = await second.listAccounts({ route: ROUTE })
  assertEqual(a.accounts[0].credentialId, b.accounts[0].credentialId, 'reversed/duplicate env names keep one id')
  assertEqual(
    b.accounts[0].readOnlyReason,
    'From ANTHROPIC_API_KEY, ZHIPU_API_KEY; managed by the environment',
    'env names are sorted and deduplicated in the row detail',
  )
}

// A registry selection hint marks a row without using its label as a key.
{
  const { run } = fakeRunner(authListJson)
  const adapter = createOpencodeAccounts({ runCapture: run, route: ROUTE, env: {} })
  const result = await adapter.listAccounts({
    route: ROUTE,
    accounts: [{ id: 'opencode:cred_openai_key', selected: true }],
  })
  const selected = byCredentialId(result, 'cred_openai_key')
  assertEqual(selected.selected, true, 'a registry-selected credential is selected')
  assert(!Object.hasOwn(selected, 'active'), 'a registry hint does not fabricate an active flag')
}

// Private-server active flag: only id/active survive; value/tokens are never read.
{
  const tuple = credentialsActive
  const touched = []
  for (const entry of tuple.data) {
    for (const secretField of ['value', 'token', 'key', 'refresh', 'access']) {
      if (!Object.hasOwn(entry, secretField)) continue
      Object.defineProperty(entry, secretField, {
        enumerable: true,
        configurable: true,
        get() {
          touched.push(`${entry.id}:${secretField}`)
          throw new Error('secret-bearing field was read')
        },
      })
    }
  }

  const fetchCalls = []
  const fetchImpl = async (url, options) => {
    fetchCalls.push({ url, options })
    return { ok: true, status: 200, json: async () => tuple }
  }
  const { run } = fakeRunner(authListJson)
  const adapter = createOpencodeAccounts({
    runCapture: run,
    fetch: fetchImpl,
    route: ROUTE,
    env: { OPENCODE_PASSWORD: 'env-password' },
    server: { baseUrl: 'http://127.0.0.1:4555', password: 'server-password' },
  })

  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.status, 'ok', 'a server active-flag read keeps the CLI rows')
  assertEqual(fetchCalls.length, 1, 'exactly one credential fetch is made')
  assertEqual(fetchCalls[0].url, 'http://127.0.0.1:4555/api/credential', 'the credential route is used')
  assertEqual(fetchCalls[0].options.method, 'GET', 'the active read is a GET')
  assertEqual(
    fetchCalls[0].options.headers.authorization,
    `Basic ${Buffer.from('opencode:server-password').toString('base64')}`,
    'the private server is authenticated with the in-memory password',
  )
  assertEqual(touched.length, 0, 'no value/token/key field is ever read')

  const firstWork = byCredentialId(result, 'cred_openai_4')
  const secondWork = byCredentialId(result, 'cred_openai_3')
  assertEqual(firstWork.label, 'Work', 'the first duplicate label survives')
  assertEqual(secondWork.label, 'Work', 'the second duplicate label survives')
  assertEqual(firstWork.active, false, 'the inactive duplicate is matched by id, not label')
  assertEqual(secondWork.active, true, 'the active duplicate is matched by id, not label')
  assertEqual(firstWork.selected, false, 'an inactive credential is not selected')
  assertEqual(secondWork.selected, true, 'the active credential is selected')
  assertEqual(byCredentialId(result, 'cred_openai_key').active, false, 'an inactive API key is known inactive')
  assertEqual(byCredentialId(result, 'cred_zai_1').active, true, 'active state also works across integrations')
  const envRow = result.accounts.find((row) => row.authType === 'env')
  assert(!Object.hasOwn(envRow, 'active'), 'an environment row has no server credential active flag')
  noSecrets(result, 'the projected server list')

  // The S0 projection must keep the mapped status and the active/selected flag.
  const activeView = projectAccountView(secondWork, {
    selected: secondWork.selected,
    activeScope: secondWork.activeScope,
  })
  assert(activeView, 'a listed row projects through the S0 AccountView allowlist')
  assertEqual(activeView.status, 'signed-in', 'the projected row keeps its non-unknown S0 status')
  assertEqual(activeView.selected, true, 'the projected row keeps the active/selected marker')
  const keyView = projectAccountView(byCredentialId(result, 'cred_openai_key'), {
    selected: byCredentialId(result, 'cred_openai_key').selected,
  })
  assertEqual(keyView.status, 'api-key', 'an API-key view keeps the api-key status')
}

// Server active flags must be booleans; missing is unknown, malformed is a parse change.
{
  const listWithServer = async (activeValue, { missing = false } = {}) => {
    const entry = { id: 'cred_openai_3', integrationID: 'openai', label: 'Work' }
    if (!missing) entry.active = activeValue
    const { run } = fakeRunner(authListJson)
    const adapter = createOpencodeAccounts({
      runCapture: run,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: [entry] }) }),
      route: ROUTE,
      env: {},
      server: { baseUrl: 'http://127.0.0.1:4557', password: 'pw' },
    })
    return await adapter.listAccounts({ route: ROUTE })
  }

  for (const malformed of ['true', 1, null, {}]) {
    const result = await listWithServer(malformed)
    assertEqual(result.status, 'ok', 'a malformed active flag does not discard the CLI rows')
    assertEqual(result.warnings.length, 1, 'a malformed active flag is a warning')
    assertMatch(result.warnings[0], /PARSE_CHANGED/, 'a non-boolean active is a parse change')
    assert(!Object.hasOwn(byCredentialId(result, 'cred_openai_3'), 'active'), 'malformed active is not coerced to false')
  }

  const missing = await listWithServer(undefined, { missing: true })
  assertEqual(missing.status, 'ok', 'a missing active flag still lists rows')
  assertEqual(missing.warnings.length, 0, 'a missing active flag is not an error')
  assert(!Object.hasOwn(byCredentialId(missing, 'cred_openai_3'), 'active'), 'a missing active stays unknown')
}

// A server that sends headers and then stalls the body must stay bounded.
{
  const { run } = fakeRunner(authListJson)
  const stalled = isAbortable => async (url, options = {}) => ({
    ok: true,
    status: 200,
    json: async () => {
      if (isAbortable) {
        return await new Promise((_, reject) => {
          const abort = () => reject(Object.assign(new Error('body aborted'), { name: 'AbortError' }))
          if (options.signal?.aborted) abort()
          else options.signal?.addEventListener('abort', abort, { once: true })
        })
      }
      return await new Promise(() => {})
    },
  })

  const timeoutAdapter = createOpencodeAccounts({
    runCapture: run,
    fetch: stalled(false),
    route: ROUTE,
    env: {},
    timeoutMs: 25,
    server: { baseUrl: 'http://127.0.0.1:4559', password: 'pw' },
  })
  const startedAt = Date.now()
  const timedOut = await timeoutAdapter.listAccounts({ route: ROUTE })
  const elapsed = Date.now() - startedAt
  assertEqual(timedOut.status, 'ok', 'a stalled body keeps the safe CLI rows')
  assertEqual(timedOut.warnings.length, 1, 'a stalled body is reported as a warning')
  assertMatch(timedOut.warnings[0], /TIMEOUT/, 'a stalled body times out')
  assert(elapsed < 1_000, 'a stalled body does not hang listAccounts')

  const controller = new AbortController()
  const abortAdapter = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: stalled(true),
    route: ROUTE,
    env: {},
    timeoutMs: 500,
    server: { baseUrl: 'http://127.0.0.1:4560', password: 'pw' },
  })
  const pending = abortAdapter.listAccounts({ route: ROUTE, signal: controller.signal })
  await delay(5)
  controller.abort()
  const abortStartedAt = Date.now()
  const abortedBody = await pending
  assertEqual(abortedBody.code, 'CANCELLED', 'an abort during a stalled body reports CANCELLED')
  assert(Date.now() - abortStartedAt < 400, 'an abort does not wait for the 500 ms timeout')
}

// A failed optional server read leaves the safe CLI list intact.
{
  const { run } = fakeRunner(authListJson)
  const adapter = createOpencodeAccounts({
    runCapture: run,
    fetch: async () => {
      throw Object.assign(new Error('token=sk-server-secret'), { code: 'EPIPE' })
    },
    route: ROUTE,
    env: {},
    server: { baseUrl: 'http://127.0.0.1:4556', token: 'server-token' },
  })
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.status, 'ok', 'account rows still list when the optional active read fails')
  assertEqual(result.warnings.length, 1, 'the active-read failure is reported as a warning')
  assertEqual(result.errors.length, 0, 'an optional active-read failure is not a row error')
  noSecrets(result, 'a failed server read')
}

// M2: a malformed configured base URL degrades to a warning instead of
// rejecting the whole listing.
{
  const { run } = fakeRunner(authListJson)
  const adapter = createOpencodeAccounts({
    runCapture: run,
    fetch: async () => {
      throw new Error('a malformed URL must never be dialled')
    },
    route: ROUTE,
    env: {},
    server: { baseUrl: 'not a url', password: 'p' },
  })
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.status, 'ok', 'a malformed base URL keeps the safe CLI rows')
  assert(result.accounts.length > 0, 'the CLI rows are returned')
  assertEqual(result.warnings.length, 1, 'a malformed base URL is reported as a warning')
  assertMatch(result.warnings[0], /INVALID_INPUT/, 'a malformed base URL is classified')
  assert(!JSON.stringify(result).includes('not a url'), 'the malformed URL is not echoed')
}

// Parse changes fail closed: no rows, PARSE_CHANGED, no raw output.
{
  const cases = [
    'not json at all',
    '{"data":[]}',
    '[{"id":"openai","name":"OpenAI"}]',
    '[{"id":"openai","name":"OpenAI","connections":[{"type":"credential","id":"cred_x","label":"x","method":"invite"}]}]',
    '[{"id":"openai","name":"OpenAI","connections":[{"type":"credential","label":"x","method":"oauth"}]}]',
  ]
  for (const source of cases) {
    const { run } = fakeRunner(source)
    const adapter = createOpencodeAccounts({ runCapture: run, route: ROUTE, env: {} })
    const result = await adapter.listAccounts({ route: ROUTE })
    assertEqual(result.status, 'error', `a changed shape fails closed: ${source.slice(0, 24)}`)
    assertEqual(result.code, 'PARSE_CHANGED', 'a changed shape reports PARSE_CHANGED')
    assertEqual(result.error.code, 'PARSE_CHANGED', 'the error carries PARSE_CHANGED')
    assertEqual(result.accounts.length, 0, 'a changed shape never returns guessed rows')
    assertEqual(result.groups.length, 0, 'a changed shape returns no groups')
  }
}

// Bounded timeout, cancellation and spawn classification.
{
  const { run: hang } = fakeRunner('hang')
  const adapter = createOpencodeAccounts({ runCapture: hang, route: ROUTE, env: {}, timeoutMs: 25 })
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.status, 'error', 'a timeout fails closed')
  assertEqual(result.code, 'TIMEOUT', 'a timeout reports TIMEOUT')
  assertEqual(result.error.code, 'TIMEOUT', 'the error carries TIMEOUT')
  assertEqual(result.accounts.length, 0, 'a timed-out list returns no rows')

  const controller = new AbortController()
  controller.abort()
  const { run, calls } = fakeRunner(authListJson)
  const cancelledAdapter = createOpencodeAccounts({ runCapture: run, route: ROUTE, env: {} })
  const cancelled = await cancelledAdapter.listAccounts({ route: ROUTE, signal: controller.signal })
  assertEqual(cancelled.code, 'CANCELLED', 'a pre-aborted signal reports CANCELLED')
  assertEqual(calls.length, 0, 'a pre-aborted signal never spawns the CLI')

  const mid = new AbortController()
  const midAdapter = createOpencodeAccounts({ runCapture: fakeRunner('hang').run, route: ROUTE, env: {} })
  const pending = midAdapter.listAccounts({ route: ROUTE, signal: mid.signal })
  mid.abort()
  const aborted = await pending
  assertEqual(aborted.code, 'CANCELLED', 'an in-flight abort reports CANCELLED')

  // A runner that ignores the child signal must still lose to cancellation
  // even when the wall-clock timeout fires afterwards.
  const ignoring = new AbortController()
  const ignoreAdapter = createOpencodeAccounts({
    runCapture: async () => await new Promise(() => {}),
    route: ROUTE,
    env: {},
    timeoutMs: 25,
  })
  const ignorePending = ignoreAdapter.listAccounts({ route: ROUTE, signal: ignoring.signal })
  await delay(5)
  ignoring.abort()
  const ignored = await ignorePending
  assertEqual(ignored.code, 'CANCELLED', 'cancellation wins over a later timeout')

  const serverAbort = new AbortController()
  const serverAbortAdapter = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => await new Promise(() => {}),
    route: ROUTE,
    env: {},
    timeoutMs: 25,
    server: { baseUrl: 'http://127.0.0.1:4558', password: 'pw' },
  })
  const serverPending = serverAbortAdapter.listAccounts({ route: ROUTE, signal: serverAbort.signal })
  await delay(5)
  serverAbort.abort()
  const serverCancelled = await serverPending
  assertEqual(serverCancelled.code, 'CANCELLED', 'a cancellation during the active read wins over its timeout')

  const missing = createOpencodeAccounts({
    runCapture: async () => {
      throw Object.assign(new Error('spawn opencode ENOENT'), { code: 'ENOENT' })
    },
    route: ROUTE,
    env: {},
  })
  assertEqual((await missing.listAccounts({ route: ROUTE })).code, 'CLI_MISSING', 'ENOENT maps to CLI_MISSING')

  const failed = createOpencodeAccounts({
    runCapture: async () => ({ code: 1, stdout: '', stderr: 'token=sk-child-secret' }),
    route: ROUTE,
    env: {},
  })
  const failedResult = await failed.listAccounts({ route: ROUTE })
  assertEqual(failedResult.code, 'SPAWN_FAILED', 'a non-zero exit maps to SPAWN_FAILED')
  noSecrets(failedResult, 'a failed child capture')
}

// statusAccount uses ACCOUNT_STATUS values, by row or id, never by label.
{
  const { run, calls } = fakeRunner(authListJson)
  const adapter = createOpencodeAccounts({ runCapture: run, route: ROUTE, env: {} })
  const listed = await adapter.listAccounts({ route: ROUTE })
  const keyRow = byCredentialId(listed, 'cred_openai_key')
  const oauthRow = byCredentialId(listed, 'cred_openai_3')
  const needsRow = byCredentialId(listed, 'cred_zai_2')

  const key = await adapter.statusAccount({ account: keyRow })
  assertEqual(key.status, 'api-key', 'a stored API-key row reports api-key')
  assertEqual(key.accountId, keyRow.id, 'the status result names the row id')

  const oauth = await adapter.statusAccount({ account: oauthRow })
  assertEqual(oauth.status, 'signed-in', 'a stored OAuth row reports signed-in')

  const needs = await adapter.statusAccount({ account: needsRow })
  assertEqual(needs.status, 'signed-out', 'a needs_auth row reports signed-out')
  assertEqual(needs.detail, 'Needs sign-in', 'the detail stays display-only')

  const byId = await adapter.statusAccount({ accountId: 'cred_openai_3', accounts: listed.accounts })
  assertEqual(byId.status, 'signed-in', 'a credential id resolves without using the label')
  assertEqual(byId.credentialId, 'cred_openai_3', 'the stable credential id is returned')

  const callsBeforeUnknown = calls.length
  const unknown = await adapter.statusAccount({ accountId: 'cred_missing', accounts: listed.accounts })
  assertEqual(unknown.status, 'unknown', 'an unknown credential id reports unknown')
  assertEqual(unknown.code, 'INVALID_INPUT', 'the missing row is an input error')
  assert(calls.length > callsBeforeUnknown, 'an unresolved id is checked against a fresh safe list')

  const noRunner = createOpencodeAccounts({ route: ROUTE, env: {} })
  const withoutCli = await noRunner.statusAccount({ accountId: 'cred_missing' })
  assertEqual(withoutCli.status, 'unknown', 'a missing CLI leaves the status unknown')
  assertEqual(withoutCli.code, 'CLI_MISSING', 'a missing CLI is classified')

  const rowOnly = await noRunner.statusAccount({ account: keyRow })
  assertEqual(rowOnly.status, 'api-key', 'a supplied row can answer status without a CLI probe')
  noSecrets({ key, oauth, needs, byId, unknown, withoutCli, rowOnly }, 'status results')

  // A caller-supplied row may carry secret fields and a secret-bearing detail;
  // statusAccount returns only the redacted AccountView allowlist.
  const leakyRow = {
    id: 'opencode:cred_leaky',
    provider: 'opencode',
    label: 'Leaky',
    authType: 'oauth',
    status: 'signed-in',
    statusDetail: 'refresh_token: sk-leaky-secret',
    selected: true,
    binding: {
      kind: 'opencodeCredential',
      integrationId: 'openai',
      credentialId: 'cred_leaky',
      value: 'sk-leaky-secret',
      token: 'sk-leaky-secret',
    },
    token: 'sk-leaky-secret',
    value: 'sk-leaky-secret',
    extra: 'sk-leaky-secret',
  }
  const leaky = await noRunner.statusAccount({ account: leakyRow })
  assertEqual(leaky.status, 'signed-in', 'a caller row still reports the S0 status')
  assertEqual(leaky.account.selected, true, 'the projected account keeps its selected flag')
  assert(!JSON.stringify(leaky).includes('sk-leaky-secret'), 'statusAccount never echoes caller secrets')
  assertEqual(leaky.account.bindingKind, 'opencodeCredential', 'the projected account keeps only the binding kind')
  assert(!JSON.stringify(leaky.account).includes('"binding"'), 'the raw binding object does not cross')
  assert(!JSON.stringify(leaky.account).includes('"token"'), 'the caller token is not part of the view')
}

console.log('accounts opencode adapter PASS')
