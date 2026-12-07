/**
 * WP31a: host mount of the read-only accounts endpoint.
 *
 * The mount registers `GET /llm-cli/accounts.json` on the existing webServer
 * seam, resolves the WP05 lazy accounts API only on the first request, applies
 * the live WP21 local/owner principal, and adds frame-ancestors protection
 * without weakening `no-store` or authentication.
 *
 * Covered: the exact route descriptor, lazy/no-probe mounting, 503 when the
 * API/read delegate is absent, local and owner authorization before any read,
 * operation polling, empty inventories, frame headers on 200/403/503, and
 * route disposal. No CLI, credential store, network or real account is used.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, mountAccountsRead } from '../index.js'
import { createAccountsApi } from '../src/accounts/api.js'
import { createAccountsRead } from '../src/accounts/api-read.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const profileRoot = process.env.USERPROFILE ?? process.env.HOME
const scratch = join(profileRoot, `.dsh-wp31a-host-${process.pid}`)
const accountsFile = join(scratch, 'accounts.json')
const NOW = 1_700_000_000_000
const OPERATION_ID = '33333333-3333-4333-8333-333333333333'
const CANONICAL = '/llm-cli/accounts.json'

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
    accounts: [],
    notes: [],
    errors: [],
    pending: [],
    ...overrides,
  }
}

function snapshot(overrides = {}) {
  return {
    version: 1,
    revision: 'rev-wp31a',
    generatedAt: NOW,
    registry: { degraded: false },
    providers: [provider()],
    ...overrides,
  }
}

function operation(overrides = {}) {
  return {
    id: OPERATION_ID,
    provider: 'codex',
    action: 'reauth',
    state: 'pending',
    expiresAt: NOW + 60_000,
    ...overrides,
  }
}

function fakeManager(value = snapshot()) {
  return {
    idSalt: 'host-mount-salt',
    calls: [],
    async list(input = {}) {
      this.calls.push(input)
      return typeof value === 'function' ? value(input) : value
    },
  }
}

function fakePending(value) {
  return {
    calls: [],
    get(operationId) {
      this.calls.push(operationId)
      return typeof value === 'function' ? value(operationId) : value
    },
  }
}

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
      this.headers = { ...this.headers, ...(headers ?? {}) }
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

function request(path = CANONICAL, options = {}) {
  const address = options.address ?? '127.0.0.1'
  const host = options.host ?? `${address}:3000`
  return {
    url: path,
    method: options.method ?? 'GET',
    headers: { host },
    socket: { remoteAddress: address },
  }
}

function decode(response) {
  return {
    status: response.status,
    headers: response.headers,
    body: response.body === '' ? undefined : JSON.parse(response.body),
  }
}

function assertFrameHeaders(headers, label) {
  assertEqual(
    headers['content-security-policy'],
    "frame-ancestors 'none'",
    `${label}: frame-ancestors is enforced at the mount`,
  )
  assertEqual(headers['x-frame-options'], 'DENY', `${label}: X-Frame-Options is a second layer`)
}

function assertNoStore(headers, label) {
  assertMatch(headers['cache-control'] ?? '', /no-store/, `${label}: no-store is not weakened`)
}

function localRead(manager = fakeManager(), pending = fakePending(undefined)) {
  const read = createAccountsRead({ manager, pending, now: () => NOW })
  return {
    manager,
    pending,
    read,
    api: createAccountsApi({ manager, read }),
  }
}

// ---------------------------------------------------------------------------
// 1. Route registration, lazy API resolution and disposal
// ---------------------------------------------------------------------------
{
  const webServer = fakeWebServer()
  const { manager, api } = localRead()
  let resolutions = 0
  const mount = mountAccountsRead(webServer, () => {
    resolutions += 1
    return api
  })

  assertEqual(webServer.routes.length, 1, 'the mount registers exactly one route')
  const route = webServer.routes[0]
  assertEqual(route.kind, 'exact', 'the accounts route is exact')
  assertEqual(route.path, CANONICAL, 'the canonical accounts path is mounted')
  assertEqual(route.auth, 'required', 'the host auth seam still guards the route')
  assertEqual(typeof route.handler, 'function', 'the route has a handler')
  assertEqual(resolutions, 0, 'mounting does not resolve or construct the accounts API')

  const response = fakeResponse()
  await route.handler(request(), response)
  assertEqual(resolutions, 1, 'the first request resolves the lazy API')
  assertEqual(response.status, 200, 'a local read is served')
  assertEqual(manager.calls.length, 1, 'the read delegate reaches the manager once')
  assertNoStore(response.headers, 'mounted 200')
  assertFrameHeaders(response.headers, 'mounted 200')

  mount.dispose()
  assertEqual(route.disposed, true, 'disposal unregisters the route')

  const afterDispose = fakeResponse()
  await route.handler(request(), afterDispose)
  assertEqual(afterDispose.status, 503, 'a disposed mount answers 503 instead of reading')
  assertEqual(resolutions, 1, 'a disposed mount does not reconstruct the API')
  assertNoStore(afterDispose.headers, 'disposed 503')
  assertFrameHeaders(afterDispose.headers, 'disposed 503')
  assertEqual(manager.calls.length, 1, 'a disposed mount performs no read')
}

// ---------------------------------------------------------------------------
// 2. Missing dependencies: absent API, construction failure, absent read
// ---------------------------------------------------------------------------
{
  for (const [label, resolve] of [
    ['absent API', () => undefined],
    ['failed API construction', () => { throw new Error('module missing') }],
  ]) {
    const webServer = fakeWebServer()
    const mount = mountAccountsRead(webServer, resolve)
    const response = fakeResponse()
    await webServer.routes[0].handler(request(), response)
    const result = decode(response)
    assertEqual(result.status, 503, `${label}: the mount answers 503`)
    assertEqual(result.body.code, 'UNAVAILABLE', `${label}: the failure is typed`)
    assertEqual(result.body.ok, false, `${label}: no success body is invented`)
    assertNoStore(result.headers, label)
    assertFrameHeaders(result.headers, label)
    mount.dispose()
  }

  const webServer = fakeWebServer()
  const emptyApi = createAccountsApi({})
  const mount = mountAccountsRead(webServer, () => emptyApi)
  const response = fakeResponse()
  await webServer.routes[0].handler(request(), response)
  assertEqual(response.status, 503, 'an API without a read delegate is a 503')
  assertNoStore(response.headers, 'missing read delegate')
  assertFrameHeaders(response.headers, 'missing read delegate')
  mount.dispose()
}

// ---------------------------------------------------------------------------
// 3. Authorization and the live principal are applied before the read
// ---------------------------------------------------------------------------
{
  const webServer = fakeWebServer()
  const { manager, pending, api } = localRead()
  const mount = mountAccountsRead(webServer, () => api)
  const route = webServer.routes[0]

  const denied = fakeResponse()
  await route.handler(request(CANONICAL, { address: '203.0.113.9' }), denied)
  assertEqual(denied.status, 403, 'a remote non-owner is refused by the gate')
  assertEqual(manager.calls, [], 'a refused caller never reaches the inventory')
  assertEqual(pending.calls, [], 'a refused caller never reaches operation lookup')
  assertNoStore(denied.headers, 'mounted 403')
  assertFrameHeaders(denied.headers, 'mounted 403')

  const revokedController = new AbortController()
  revokedController.abort()
  const revoked = fakeResponse()
  await route.handler(
    request(CANONICAL, { address: '203.0.113.9' }),
    revoked,
    { principal: { kind: 'owner', subject: 'alice' }, signal: revokedController.signal },
  )
  assertEqual(revoked.status, 403, 'an aborted owner is refused')
  assertEqual(manager.calls, [], 'a revoked owner never reaches the inventory')

  const owner = new AbortController()
  const ownerResponse = fakeResponse()
  await route.handler(
    request(CANONICAL, { address: '203.0.113.9' }),
    ownerResponse,
    { principal: { kind: 'owner', subject: 'alice' }, signal: owner.signal },
  )
  const ownerResult = decode(ownerResponse)
  assertEqual(ownerResult.status, 200, 'a live owner peer is served')
  assertEqual(ownerResult.body.remote, true, 'the read delegate sees the remote principal')
  assertEqual(ownerResult.body.canEnterSecrets, false, 'remote secrets stay disabled')
  assertEqual(manager.calls.length, 1, 'the owner request reaches the inventory once')
  assertFrameHeaders(ownerResult.headers, 'owner 200')
  mount.dispose()
}

// ---------------------------------------------------------------------------
// 4. Operation GET and an empty inventory stay on the same mounted route
// ---------------------------------------------------------------------------
{
  const webServer = fakeWebServer()
  const { manager, pending, api } = localRead(fakeManager(), fakePending(operation()))
  const mount = mountAccountsRead(webServer, () => api)
  const route = webServer.routes[0]

  const polled = fakeResponse()
  await route.handler(request(`${CANONICAL}?operationId=${OPERATION_ID}`), polled)
  const polledBody = decode(polled)
  assertEqual(polledBody.status, 200, 'an authorized operation GET is 200')
  assertEqual(polledBody.body.version, 1, 'polling uses the versioned shape')
  assertEqual(polledBody.body.operation.id, OPERATION_ID, 'the operation is projected')
  assertEqual(polledBody.body.actionToken, undefined, 'polling never invents a token')
  assertEqual(pending.calls.length, 1, 'one operation GET is one pending lookup')
  assertEqual(manager.calls, [], 'polling does not relist the inventory')
  assertNoStore(polledBody.headers, 'operation 200')
  assertFrameHeaders(polledBody.headers, 'operation 200')

  const emptyManager = fakeManager(snapshot({ providers: [] }))
  const emptyRead = createAccountsRead({ manager: emptyManager, pending: fakePending(undefined) })
  const emptyWebServer = fakeWebServer()
  const emptyMount = mountAccountsRead(emptyWebServer, () =>
    createAccountsApi({ manager: emptyManager, read: emptyRead }))
  const empty = fakeResponse()
  await emptyWebServer.routes[0].handler(request(), empty)
  const emptyBody = decode(empty)
  assertEqual(emptyBody.status, 200, 'an empty registry is a truthful 200')
  assertEqual(emptyBody.body.providers, [], 'the empty inventory has no providers')
  assertNoStore(emptyBody.headers, 'empty 200')
  assertFrameHeaders(emptyBody.headers, 'empty 200')

  mount.dispose()
  emptyMount.dispose()
}

// ---------------------------------------------------------------------------
// 5. apply() mounts the route but constructs/probes no accounts work
// ---------------------------------------------------------------------------
{
  const webServer = fakeWebServer()
  const effects = []
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect(execute) {
      const disposer = execute()
      if (typeof disposer === 'function') effects.push(disposer)
      return () => {}
    },
    inject(services, callback) {
      if (!services.includes('webServer')) return
      callback({
        webServer,
        effect(execute) {
          const disposer = execute()
          if (typeof disposer === 'function') effects.push(disposer)
        },
      })
    },
    llm: { registerAdapter() { return () => {} } },
  }
  apply(ctx, {
    cwd: scratch,
    usageFile: join(scratch, 'usage.json'),
    accountsFile,
    providers: {
      opencode: { bin: process.execPath },
      grok: false,
      codex: false,
      omp: false,
      hermes: false,
    },
    commandBridge: false,
    subagents: false,
  })
  const route = webServer.routes.find((entry) => entry.path === CANONICAL)
  assert(route, 'apply registers the accounts read route')
  assertEqual(route.auth, 'required', 'apply keeps the auth seam')
  assertEqual(existsSync(accountsFile), false, 'apply does not create or read the registry')

  const disposers = effects.splice(0)
  for (const dispose of disposers.reverse()) await dispose()
  assertEqual(route.disposed, true, 'context disposal unregisters the accounts route')
}

console.log('accounts host mount PASS')
