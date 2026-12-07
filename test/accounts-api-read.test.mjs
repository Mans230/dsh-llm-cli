/**
 * WP23: accounts read endpoint assembly.
 *
 * These tests exercise the read delegate directly and through the WP21 API
 * seam (`registerAccountsApi({read})`). The manager/pending fakes are local
 * snapshots; no CLI, credential store, network or real account is touched.
 *
 * Covered: the frozen B.3 inventory schema with projected groups only, exact
 * old cache timestamps and revision, partial/degraded last-good honesty, no
 * ETag/token leak, authorized operation lookup/404, auth-before-lookup,
 * remote identity omission, and a real manager integration proving a GET only
 * lists and never logs in or mutates.
 */
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { registerAccountsApi } from '../src/accounts/api.js'
import { createAccountsRead } from '../src/accounts/api-read.js'
import { createAccountsManager } from '../src/accounts/manager.js'
import { createPendingManager } from '../src/accounts/pending.js'

const NOW = 1_700_000_000_000
const OLD = NOW - 3_600_000
const TOKEN = 'tok_abcdefghijklmnopqrstuv'
const OPERATION_ID = '22222222-2222-4222-8222-222222222222'

const INVENTORY_KEYS = [
  'version',
  'revision',
  'generatedAt',
  'remote',
  'canManage',
  'canEnterSecrets',
  'actionToken',
  'registry',
  'providers',
].sort()

const PROVIDER_KEYS = [
  'id',
  'installed',
  'status',
  'checkedAt',
  'stale',
  'capabilities',
  'accounts',
  'notes',
  'errors',
  'pending',
].sort()

const ACCOUNT_REQUIRED_KEYS = [
  'id',
  'provider',
  'label',
  'linkIds',
  'authType',
  'status',
  'bindingKind',
  'activeScope',
  'selected',
  'activeKnown',
  'nextUp',
  'inUseBySessions',
  'checkedAt',
  'stale',
  'actions',
].sort()

function localPrincipal(overrides = {}) {
  return {
    kind: 'local',
    subject: 'local',
    remote: false,
    canManage: true,
    canEnterSecrets: true,
    canDeleteData: true,
    canResetRegistry: true,
    origin: { value: null, source: 'absent' },
    signal: new AbortController().signal,
    ...overrides,
  }
}

function ownerPrincipal(overrides = {}) {
  return {
    kind: 'owner',
    subject: 'owner:alice',
    remote: true,
    canManage: true,
    canEnterSecrets: false,
    canDeleteData: false,
    canResetRegistry: false,
    origin: { value: 'https://dash.example.test', source: 'configured-remote' },
    signal: new AbortController().signal,
    ...overrides,
  }
}

function abortedPrincipal() {
  const controller = new AbortController()
  controller.abort()
  return localPrincipal({ signal: controller.signal })
}

function operation(overrides = {}) {
  return {
    id: OPERATION_ID,
    provider: 'codex',
    action: 'reauth',
    state: 'pending',
    expiresAt: NOW + 600_000,
    instruction: { url: 'https://example.test/device', code: 'ABCD-1234' },
    ...overrides,
  }
}

function account(overrides = {}) {
  return {
    id: 'codex:acct1',
    provider: 'codex',
    label: 'Work account',
    linkIds: ['openai-codex'],
    authType: 'oauth',
    status: 'signed-in',
    bindingKind: 'codexHome',
    activeScope: 'spawn',
    selected: true,
    inUseBySessions: 2,
    checkedAt: NOW,
    stale: false,
    identity: { email: 'worker@example.test', planType: 'plus' },
    quota: {
      checkedAt: NOW,
      stale: false,
      limits: [{ id: 'weekly', label: 'Weekly', usedPercent: 12 }],
    },
    // A hostile extra field that the projection must never copy.
    binding: { kind: 'codexHome', codexHome: 'C:\\Users\\me\\.codex-work', token: 'sk-hidden' },
    ...overrides,
  }
}

function provider(overrides = {}) {
  return {
    id: 'codex',
    installed: true,
    status: 'ok',
    checkedAt: NOW,
    stale: false,
    capabilities: {
      list: true,
      add: ['device'],
      use: 'home',
      remove: true,
      reAuth: true,
      deleteData: true,
    },
    accounts: [account()],
    notes: [],
    errors: [],
    pending: [operation()],
    ...overrides,
  }
}

function snapshot(overrides = {}) {
  return {
    version: 1,
    revision: 'rev-2026-12-07',
    generatedAt: NOW,
    registry: { degraded: false },
    providers: [provider()],
    partial: false,
    degraded: false,
    // Raw internal groups must never be copied into the B.3 payload.
    groups: [{ provider: 'codex', accounts: [{ id: 'codex:acct1', token: 'sk-hidden' }] }],
    ...overrides,
  }
}

function fakeManager(snapshotValue, calls = []) {
  return {
    idSalt: 'read-test-salt',
    calls,
    async list(input = {}) {
      calls.push({ op: 'list', input })
      return typeof snapshotValue === 'function' ? snapshotValue(input) : snapshotValue
    },
  }
}

function fakePending(value, calls = []) {
  return {
    calls,
    get(operationId) {
      calls.push({ op: 'get', operationId })
      return typeof value === 'function' ? value(operationId) : value
    },
  }
}

function request(path = '/llm-cli/accounts.json', method = 'GET') {
  return {
    url: path,
    method,
    headers: { host: '127.0.0.1:3000' },
    socket: { remoteAddress: '127.0.0.1' },
  }
}

async function decode(response) {
  if (response && typeof response.text === 'function') {
    const text = await response.text()
    const headers = {}
    response.headers.forEach((value, name) => {
      headers[String(name).toLowerCase()] = value
    })
    return { status: response.status, headers, body: text === '' ? undefined : JSON.parse(text) }
  }
  const text = String(response?.body ?? '')
  return {
    status: response?.status,
    headers: Object.fromEntries(
      Object.entries(response?.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
    ),
    body: text === '' ? undefined : JSON.parse(text),
  }
}

function assertCommonHeaders(headers, label) {
  assertEqual(headers['cache-control'], 'no-store, private', `${label}: no-store is mandatory`)
  assertEqual(headers['content-type'], 'application/json; charset=utf-8', `${label}: JSON content type`)
  assertEqual(headers['x-content-type-options'], 'nosniff', `${label}: nosniff is mandatory`)
  assertMatch(headers.vary ?? '', /Cookie/i, `${label}: Vary keeps Cookie`)
  assertMatch(headers.vary ?? '', /Origin/i, `${label}: Vary keeps Origin`)
  assert(!Object.hasOwn(headers, 'etag'), `${label}: no ETag is emitted`)
  assert(!Object.hasOwn(headers, 'last-modified'), `${label}: no Last-Modified is emitted`)
  assert(!Object.keys(headers).some((name) => name.startsWith('access-control-')), `${label}: no CORS grant`)
  assertEqual(headers['x-frame-options'], undefined, `${label}: no unexpected security header`)
}

function assertNoRawLeak(value, label) {
  const text = JSON.stringify(value)
  assert(!text.includes('sk-hidden'), `${label}: a raw binding secret never leaks`)
  assert(!text.includes('\\.codex-work'), `${label}: no home path leaks`)
  assert(!text.includes('"groups"'), `${label}: no internal groups leak`)
  assert(!text.includes('"binding"'), `${label}: no binding object leaks`)
}

function assertNoToken(value, label) {
  assert(!JSON.stringify(value).includes(TOKEN), `${label}: the action token never leaks`)
}

// ---------------------------------------------------------------------------
// 1. Inventory schema: B.3 keys, projected providers/accounts, one token
// ---------------------------------------------------------------------------
{
  const manager = fakeManager(snapshot())
  const pending = fakePending(undefined)
  const read = createAccountsRead({ manager, pending, now: () => NOW })
  const result = await decode(await read.inventory(request(), localPrincipal(), { actionToken: TOKEN }))

  assertEqual(result.status, 200, 'inventory is 200')
  assertCommonHeaders(result.headers, 'inventory')
  assertEqual(Object.keys(result.body).sort(), INVENTORY_KEYS, 'inventory has exactly the frozen top-level keys')
  assertEqual(result.body.version, 1, 'inventory version is 1')
  assertEqual(result.body.revision, 'rev-2026-12-07', 'the manager revision is preserved')
  assertEqual(result.body.generatedAt, NOW, 'the snapshot generatedAt is preserved')
  assertEqual(result.body.remote, false, 'a local inventory is not remote')
  assertEqual(result.body.canManage, true, 'local can manage')
  assertEqual(result.body.canEnterSecrets, true, 'local can enter secrets')
  assertEqual(result.body.actionToken, TOKEN, 'the owner receives the dedicated action token')
  assertEqual(result.body.registry, { degraded: false }, 'the registry flag is projected')

  assertEqual(result.body.providers.length, 1, 'only the snapshot providers are projected')
  const codex = result.body.providers[0]
  assertEqual(Object.keys(codex).sort(), PROVIDER_KEYS, 'provider has exactly the frozen keys')
  assertEqual(codex.id, 'codex', 'provider id is preserved')
  assertEqual(codex.checkedAt, NOW, 'provider checkedAt is preserved')
  assertEqual(codex.stale, false, 'fresh state is preserved')
  assertEqual(codex.accounts.length, 1, 'the account is projected')
  assertEqual(codex.pending.length, 1, 'the pending operation is projected')
  assertEqual(codex.pending[0].id, OPERATION_ID, 'the pending operation id is projected')
  assertEqual(codex.pending[0].actionToken, undefined, 'a nested pending token does not exist')

  const row = codex.accounts[0]
  for (const key of ACCOUNT_REQUIRED_KEYS) {
    assert(Object.hasOwn(row, key), `account keeps required key ${key}`)
  }
  assertEqual(row.id, 'codex:acct1', 'opaque account id is preserved')
  assertEqual(row.label, 'Work account', 'the trusted alias is preserved')
  assertEqual(row.linkIds, ['openai-codex'], 'known link ids are preserved')
  assertEqual(row.selected, true, 'selection is projected')
  assertEqual(row.inUseBySessions, 2, 'active process count is projected')
  assertEqual(row.checkedAt, NOW, 'account checkedAt is preserved')
  assertEqual(row.identity, { email: 'worker@example.test', planType: 'plus' }, 'local identity is projected')
  assertEqual(row.quota.limits[0].id, 'weekly', 'quota is projected')
  assertNoRawLeak(result.body, 'inventory')

  assertEqual(manager.calls.length, 1, 'one inventory is one manager list')
  assertEqual(Object.keys(manager.calls[0].input).sort(), ['force', 'provider', 'signal'].sort(), 'the read uses only the manager list seam')
  assertEqual(manager.calls[0].input.provider, undefined, 'all providers are listed by default')
  assertEqual(manager.calls[0].input.force, false, 'an ordinary GET is not forced')
  assertEqual(pending.calls, [], 'an inventory never looks up an operation')
}

// ---------------------------------------------------------------------------
// 1b. Direct query fallback: provider/force are honored, unknown keys refused
// ---------------------------------------------------------------------------
{
  const manager = fakeManager(snapshot())
  const read = createAccountsRead({ manager, now: () => NOW })
  const forced = await decode(await read.inventory(
    request('/llm-cli/accounts.json?provider=codex&force=1'),
    localPrincipal(),
    { actionToken: TOKEN },
  ))
  assertEqual(forced.status, 200, 'a direct forced provider read is 200')
  assertEqual(manager.calls[0].input.provider, 'codex', 'the provider query reaches the manager')
  assertEqual(manager.calls[0].input.force, true, 'force=1 reaches the manager')

  const rejectedManager = fakeManager(snapshot())
  const rejected = await decode(await createAccountsRead({ manager: rejectedManager }).inventory(
    request('/llm-cli/accounts.json?token=secret'),
    localPrincipal(),
  ))
  assertEqual(rejected.status, 400, 'an unknown query parameter is refused')
  assertEqual(rejected.body.code, 'INVALID_INPUT', 'the query error is a typed 400')
  assertEqual(rejectedManager.calls, [], 'an invalid query never probes the manager')
}

// ---------------------------------------------------------------------------
// 2. Old cache timestamps stay old; no ETag/304/revision substitution
// ---------------------------------------------------------------------------
{
  const old = snapshot({
    revision: 'rev-old-cache',
    generatedAt: NOW,
    providers: [
      provider({
        checkedAt: OLD,
        stale: true,
        notes: [{ code: 'PARTIAL', message: 'showing the cached snapshot' }],
        accounts: [account({ checkedAt: OLD, stale: true })],
      }),
    ],
  })
  const read = createAccountsRead({ manager: fakeManager(old), now: () => NOW })
  const result = await decode(await read.inventory(request(), localPrincipal(), { actionToken: TOKEN }))

  assertEqual(result.status, 200, 'a stale inventory is still 200')
  assertCommonHeaders(result.headers, 'stale inventory')
  assertEqual(result.body.revision, 'rev-old-cache', 'the cached revision is not regenerated')
  assertEqual(result.body.providers[0].checkedAt, OLD, 'the provider cache timestamp is not refreshed')
  assertEqual(result.body.providers[0].stale, true, 'provider staleness is honest')
  assertEqual(result.body.providers[0].accounts[0].checkedAt, OLD, 'the row cache timestamp is not refreshed')
  assertEqual(result.body.providers[0].accounts[0].stale, true, 'row staleness is honest')
  assert(!Object.hasOwn(result.headers, 'etag'), 'a revision is not turned into an ETag')
  assert(!Object.hasOwn(result.headers, 'last-modified'), 'a cache timestamp is not a Last-Modified')
}

// ---------------------------------------------------------------------------
// 3. Partial 12s snapshot: timed-out first load and last-good stay honest
// ---------------------------------------------------------------------------
{
  const partial = snapshot({
    registry: { degraded: true, code: 'REGISTRY_DEGRADED' },
    providers: [
      provider({
        id: 'codex',
        checkedAt: OLD,
        stale: true,
        notes: [{ code: 'TIMEOUT', message: 'showing the last known state after the snapshot deadline' }],
        accounts: [account({ checkedAt: OLD, stale: true })],
        pending: [],
      }),
      {
        id: 'omp',
        installed: true,
        status: 'error',
        checkedAt: null,
        stale: true,
        capabilities: { list: true, add: false, use: false, remove: false, reAuth: false, deleteData: false },
        accounts: [
          {
            id: 'omp:acct2',
            provider: 'omp',
            label: 'OMP account',
            authType: 'oauth',
            status: 'unknown',
            bindingKind: 'ompCredential',
            activeScope: 'none',
            selected: false,
            inUseBySessions: 0,
            checkedAt: null,
            stale: true,
          },
        ],
        notes: [],
        errors: [{ code: 'TIMEOUT', message: 'account listing did not finish before the snapshot deadline' }],
        pending: [],
      },
    ],
    partial: true,
    degraded: true,
  })
  const read = createAccountsRead({ manager: fakeManager(partial), now: () => NOW })
  const result = await decode(await read.inventory(request(), localPrincipal(), { actionToken: TOKEN }))

  assertEqual(result.status, 200, 'a partial inventory remains 200')
  assertCommonHeaders(result.headers, 'partial inventory')
  assertEqual(result.body.registry, { degraded: true, code: 'REGISTRY_DEGRADED' }, 'degradation is reported')
  const [codex, omp] = result.body.providers
  assertEqual(codex.stale, true, 'the last-good provider is marked stale')
  assertEqual(codex.checkedAt, OLD, 'the last-good timestamp is preserved, not refreshed')
  assert(codex.notes.some((note) => note.code === 'TIMEOUT'), 'the last-good grace is visible')
  assertEqual(codex.accounts[0].stale, true, 'last-good rows stay stale')
  assertEqual(omp.checkedAt, null, 'an unresolved first load has checkedAt null')
  assertEqual(omp.stale, true, 'an unresolved first load is stale')
  assertEqual(omp.status, 'error', 'an unresolved first load is not reported as empty success')
  assertEqual(omp.errors[0].code, 'TIMEOUT', 'the provider timeout is surfaced')
  assertEqual(omp.accounts[0].checkedAt, null, 'a provisional row has no invented timestamp')
  assertEqual(omp.accounts[0].stale, true, 'a provisional row is stale')
  assertEqual(omp.accounts[0].status, 'unknown', 'a provisional row is unknown, not empty')
  assertEqual(result.body.partial, undefined, 'the internal partial flag is not copied outside B.3')
}

// ---------------------------------------------------------------------------
// 4. Operation polling: exact shape, 404, no token, auth before lookup
// ---------------------------------------------------------------------------
{
  const pending = fakePending((id) => (id === OPERATION_ID ? operation({ actionToken: TOKEN, token: TOKEN }) : undefined))
  const operationManager = fakeManager(snapshot())
  const read = createAccountsRead({ manager: operationManager, pending, now: () => NOW })
  const result = await decode(await read.operation(request(), localPrincipal(), OPERATION_ID))

  assertEqual(result.status, 200, 'a known operation is 200')
  assertCommonHeaders(result.headers, 'operation')
  assertEqual(Object.keys(result.body).sort(), ['operation', 'version'], 'operation polling has the frozen top-level shape')
  assertEqual(result.body.version, 1, 'operation polling version is 1')
  assertEqual(Object.keys(result.body.operation).sort(), ['action', 'expiresAt', 'id', 'instruction', 'provider', 'state'].sort(), 'only PublicOperation fields are copied')
  assertEqual(result.body.operation.id, OPERATION_ID, 'the operation id is preserved')
  assertEqual(result.body.operation.instruction.url, 'https://example.test/device', 'a safe pending URL is projected')
  assertEqual(result.body.operation.actionToken, undefined, 'no action token is copied into polling')
  assertNoRawLeak(result.body, 'operation')
  assertNoToken(result.body, 'operation')
  assertEqual(operationManager.calls, [], 'operation polling never relists or probes a CLI')
  assertEqual(pending.calls.length, 1, 'one operation GET is one pending lookup')

  const unknown = await decode(await read.operation(request(), localPrincipal(), '33333333-3333-4333-8333-333333333333'))
  assertEqual(unknown.status, 404, 'an authorized unknown operation is 404')
  assertEqual(unknown.body.code, 'NOT_FOUND', 'the 404 is a typed transport error')
  assertEqual(unknown.body.error.code, 'NOT_FOUND', 'the error body carries the safe code')
  assertCommonHeaders(unknown.headers, 'operation 404')
  assertNoRawLeak(unknown.body, 'operation 404')
  assertNoToken(unknown.body, 'operation 404')

  const beforeLookup = fakePending(operation())
  const guarded = createAccountsRead({ manager: fakeManager(snapshot()), pending: beforeLookup, now: () => NOW })
  const denied = await decode(await guarded.operation(request(), abortedPrincipal(), OPERATION_ID))
  assertEqual(denied.status, 403, 'a revoked principal is refused')
  assertEqual(denied.body.code, 'FORBIDDEN', 'the revocation error is typed')
  assertCommonHeaders(denied.headers, 'operation 403')
  assertEqual(beforeLookup.calls, [], 'auth-before-lookup: no pending lookup happens for a refused caller')

  const noPrincipal = fakePending(operation())
  const manager = fakeManager(snapshot())
  const refused = createAccountsRead({ manager, pending: noPrincipal, now: () => NOW })
  const absent = await decode(await refused.inventory(request(), undefined, { actionToken: TOKEN }))
  assertEqual(absent.status, 403, 'an absent principal is refused')
  assertEqual(manager.calls, [], 'auth-before-probe: no manager list happens for a refused inventory')
  assertEqual(noPrincipal.calls, [], 'auth-before-lookup: no pending lookup happens for a refused inventory')

  const tokenSnapshot = snapshot({ actionToken: TOKEN })
  const untrustedToken = await decode(await createAccountsRead({ manager: fakeManager(tokenSnapshot) }).inventory(
    request(),
    localPrincipal(),
  ))
  assertEqual(untrustedToken.body.actionToken, '', 'only the WP21 gate can supply an action token')
  assertNoToken(untrustedToken.body, 'inventory without a gate token')
}

// ---------------------------------------------------------------------------
// 5. Remote owner: identity omitted, no local secret entry
// ---------------------------------------------------------------------------
{
  const read = createAccountsRead({ manager: fakeManager(snapshot()), now: () => NOW })
  const remote = await decode(await read.inventory(request(), ownerPrincipal(), { actionToken: TOKEN }))
  assertEqual(remote.status, 200, 'a remote owner can read the inventory')
  assertCommonHeaders(remote.headers, 'remote inventory')
  assertEqual(remote.body.remote, true, 'the payload says it is remote')
  assertEqual(remote.body.canManage, true, 'a remote owner can manage allowed actions')
  assertEqual(remote.body.canEnterSecrets, false, 'a remote owner can never enter secrets')
  assertEqual(remote.body.actionToken, TOKEN, 'the remote owner receives the POST action token')
  assertEqual(remote.body.providers[0].accounts[0].identity, undefined, 'remote identity is omitted')
  assertNoRawLeak(remote.body, 'remote inventory')

  const local = await decode(await read.inventory(request(), localPrincipal(), { actionToken: TOKEN }))
  assertEqual(local.body.providers[0].accounts[0].identity.email, 'worker@example.test', 'local identity remains available')
}

// ---------------------------------------------------------------------------
// 6. Error mapping is sanitized and never turns a failure into an empty 200
// ---------------------------------------------------------------------------
{
  const failing = {
    idSalt: 'read-test-salt',
    async list() {
      const error = new Error('C:\\Users\\me\\.codex-work contains sk-hidden')
      error.code = 'TIMEOUT'
      throw error
    },
  }
  const read = createAccountsRead({ manager: failing, now: () => NOW })
  const result = await decode(await read.inventory(request(), localPrincipal(), { actionToken: TOKEN }))
  assertEqual(result.status, 504, 'a manager timeout maps to 504')
  assertEqual(result.body.ok, false, 'a read failure is ok:false')
  assertEqual(result.body.code, 'TIMEOUT', 'the typed code is preserved')
  assert(!JSON.stringify(result.body).includes('sk-hidden'), 'the error text is not echoed')
  assert(!JSON.stringify(result.body).includes('.codex-work'), 'the path is not echoed')
  assertCommonHeaders(result.headers, 'read failure')

  const untyped = {
    async list() {
      throw new Error('C:\\Users\\me\\.codex-work')
    },
  }
  const unavailable = await decode(await createAccountsRead({ manager: untyped }).inventory(request(), localPrincipal()))
  assertEqual(unavailable.status, 503, 'an untyped manager failure is a sanitized 503')
  assertEqual(unavailable.body.code, 'UNAVAILABLE', 'an untyped failure is not reported as success')
  assert(!JSON.stringify(unavailable.body).includes('codex-work'), 'an untyped failure leaks no path')
}

// ---------------------------------------------------------------------------
// 7. WP21 seam: route registration, gate auth before lookup, token injection
// ---------------------------------------------------------------------------
function fakeWebServer() {
  const routes = []
  return {
    routes,
    register(route) {
      routes.push(route)
      return () => {
        route.disposed = true
      }
    },
  }
}

function fakeResponse() {
  return {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
      this.headersSent = true
    },
    setHeader(name, value) {
      this.headers[name] = value
    },
    end(body) {
      this.body = String(body ?? '')
      this.writableEnded = true
    },
  }
}

function gateRequest({ path = '/llm-cli/accounts.json', address = '127.0.0.1', host = '127.0.0.1:3000' } = {}) {
  return {
    url: path,
    method: 'GET',
    headers: { host },
    socket: { remoteAddress: address },
  }
}

{
  const webServer = fakeWebServer()
  const pending = fakePending(undefined)
  const manager = fakeManager(snapshot())
  const read = createAccountsRead({ manager, pending, now: () => NOW })
  const disposers = registerAccountsApi({
    webServer,
    manager,
    read,
    action: { async post() { return { status: 200, body: '{}' } } },
    logger: { warn() {} },
  })
  const jsonRoute = webServer.routes.find((route) => route.path === '/llm-cli/accounts.json')
  assert(jsonRoute, 'the WP21 gate exposes the canonical read route')

  const deniedResponse = fakeResponse()
  await jsonRoute.handler(
    gateRequest({ address: '203.0.113.9', host: '203.0.113.9:3000' }),
    deniedResponse,
    undefined,
  )
  assertEqual(deniedResponse.status, 403, 'the gate refuses a non-owner before the read delegate')
  assertEqual(pending.calls, [], 'the gate never reaches the operation lookup for a refused caller')
  assertEqual(manager.calls, [], 'the gate never reaches the inventory for a refused caller')

  const authorizedResponse = fakeResponse()
  await jsonRoute.handler(
    gateRequest({ path: `/llm-cli/accounts.json?operationId=${OPERATION_ID}` }),
    authorizedResponse,
    undefined,
  )
  assertEqual(authorizedResponse.status, 404, 'an authorized unknown operation crosses the seam as 404')
  assertEqual(pending.calls.length, 1, 'the authorized operation lookup reaches pending.get once')
  assertEqual(pending.calls[0].operationId, OPERATION_ID, 'the validated operation id is passed through')
  assertEqual(authorizedResponse.headers['cache-control'], 'no-store, private', 'gate 404 keeps no-store')

  const inventoryResponse = fakeResponse()
  await jsonRoute.handler(gateRequest(), inventoryResponse, undefined)
  assertEqual(inventoryResponse.status, 200, 'the gate serves a local inventory')
  const body = JSON.parse(inventoryResponse.body)
  assertEqual(body.actionToken, disposers.api.actionToken, 'the gate owns the token in the inventory body')
  assertMatch(body.actionToken, /^[A-Za-z0-9._~+/=-]{16,512}$/, 'the token is a safe bounded string')
  assert(body.providers.length === 1, 'the read delegate returned the projected provider')
  assertEqual(inventoryResponse.headers['cache-control'], 'no-store, private', 'gate inventory keeps no-store')
  assert(!Object.hasOwn(inventoryResponse.headers, 'etag'), 'gate inventory has no ETag')
  assertNoRawLeak(body, 'gate inventory')
  await disposers.dispose()
}

// ---------------------------------------------------------------------------
// 8. Real manager integration: a GET only lists, never logs in or mutates
// ---------------------------------------------------------------------------
function scopedPaths() {
  function scope(provider, account) {
    return {
      provider,
      id: account?.id ?? `${provider}:default`,
      accountId: account?.id ?? null,
      isDefault: !account,
      visible: true,
      bindingKind: account?.binding?.kind ?? 'default',
      mode: account ? 'managed' : 'legacy',
      profile: null,
      source: 'test',
      sources: {},
      overrideLabels: [],
      paths: {},
      scopeRoots: {},
      scopeKey: `scope:${provider}:${account?.id ?? 'default'}`,
      defaultRow: {
        id: `${provider}:default`,
        provider,
        label: 'Host default',
        authType: 'unknown',
        binding: { kind: 'default' },
        source: 'host-default',
        visible: true,
      },
      warnings: [],
    }
  }
  return {
    accountPaths(input) {
      return scope(input.provider, input.account)
    },
    effectiveDefaultPaths(provider) {
      return scope(provider, null)
    },
  }
}

{
  const registryCalls = []
  const registry = {
    get degraded() {
      return false
    },
    list(provider) {
      registryCalls.push({ op: 'list', provider })
      return []
    },
    selection(provider) {
      registryCalls.push({ op: 'selection', provider })
      return undefined
    },
    async upsert() {
      registryCalls.push({ op: 'upsert' })
      throw new Error('GET must not upsert')
    },
    async remove() {
      registryCalls.push({ op: 'remove' })
      throw new Error('GET must not remove')
    },
    async select() {
      registryCalls.push({ op: 'select' })
      throw new Error('GET must not select')
    },
    async reset() {
      registryCalls.push({ op: 'reset' })
      throw new Error('GET must not reset')
    },
  }

  const adapterCalls = []
  const adapter = {
    provider: 'codex',
    capabilities: { list: true, add: false, use: false, remove: false, reAuth: false, deleteData: false },
    async listAccounts() {
      adapterCalls.push('list')
      return {
        provider: 'codex',
        status: 'ok',
        accounts: [
          {
            id: 'codex:acct1',
            provider: 'codex',
            label: 'Work account',
            authType: 'oauth',
            status: 'signed-in',
            bindingKind: 'codexHome',
            activeScope: 'spawn',
            selected: false,
            inUseBySessions: 0,
            checkedAt: NOW,
            stale: false,
          },
        ],
        warnings: [],
        errors: [],
        checkedAt: NOW,
      }
    },
    async statusAccount() {
      adapterCalls.push('status')
      throw new Error('GET must not probe status')
    },
    async addAccount() {
      adapterCalls.push('add')
      throw new Error('GET must not add')
    },
    async useAccount() {
      adapterCalls.push('use')
      throw new Error('GET must not use')
    },
    async removeAccount() {
      adapterCalls.push('remove')
      throw new Error('GET must not remove')
    },
    async reAuthAccount() {
      adapterCalls.push('reauth')
      throw new Error('GET must not reauthenticate')
    },
    async deleteAccountData() {
      adapterCalls.push('delete')
      throw new Error('GET must not delete')
    },
  }

  const pending = createPendingManager({ now: () => NOW })
  const manager = createAccountsManager({
    registry,
    adapters: { codex: adapter },
    paths: scopedPaths(),
    env: {},
    idSalt: 'read-test-salt',
    now: () => NOW,
    deadlineMs: 2_000,
  })
  const read = createAccountsRead({ manager, pending, now: () => NOW })
  const result = await decode(await read.inventory(
    request('/llm-cli/accounts.json?provider=codex'),
    localPrincipal(),
    { actionToken: TOKEN, query: { kind: 'inventory', provider: 'codex', force: false } },
  ))

  assertEqual(result.status, 200, 'the real manager backs a 200 inventory')
  assertEqual(result.body.providers.length, 1, 'the provider filter limits the inventory')
  assertEqual(result.body.providers[0].id, 'codex', 'the requested provider is returned')
  assertEqual(result.body.providers[0].accounts.length, 2, 'the adapter account and host default are projected')
  const workRows = result.body.providers[0].accounts.filter((row) => row.label === 'Work account')
  assertEqual(workRows.length, 1, 'the adapter account is projected once')
  assertEqual(workRows[0].binding, undefined, 'the native binding is not exposed')

  assertEqual(adapterCalls, ['list'], 'a GET only lists: no login, status probe or mutation runs')
  assertEqual(
    registryCalls.filter((call) => ['upsert', 'remove', 'select', 'reset'].includes(call.op)),
    [],
    'a GET never mutates the registry',
  )
  assertEqual(pending.counts(), { pending: 0, total: 0 }, 'a GET starts no pending login')
  assertNoRawLeak(result.body, 'real manager inventory')

  await manager.dispose()
  await pending.dispose()
}

console.log('accounts api read PASS')
