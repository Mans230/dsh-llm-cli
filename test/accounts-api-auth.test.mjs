/**
 * WP21: accounts API owner/local/CSRF gate.
 *
 * The gate is deliberately the only thing this suite exercises: route
 * descriptors, method handling, live-owner/local authentication, the dedicated
 * action token, Origin/Sec-Fetch-Site rules and `no-store` response headers.
 * The read/action delegates are fakes, so a refused request can be asserted to
 * have done no inventory, lookup, probe or spawn work.
 *
 * No CLI, credential store, network or real account is touched.
 */
import {
  ACCOUNTS_ACTION_HEADER,
  createAccountsApi,
  registerAccountsApi,
} from '../src/accounts/api.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const CONFIGURED_ORIGIN = 'https://dash.example.test'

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

function request({
  path = '/llm-cli/accounts.json',
  method = 'GET',
  address = '127.0.0.1',
  host = '127.0.0.1:3000',
  headers = {},
  body,
} = {}) {
  const req = {
    url: path,
    method,
    headers: { host, ...headers },
    socket: { remoteAddress: address },
  }
  // WP22 enforces the closed POST envelope in the gate; these auth-focused
  // requests still need a syntactically valid action body to reach the fake.
  if (method === 'POST') {
    req.body = body ?? JSON.stringify({
      action: 'cancel',
      requestId: '11111111-1111-4111-8111-111111111111',
      operationId: '22222222-2222-4222-8222-222222222222',
    })
  } else if (body !== undefined) {
    req.body = body
  }
  return req
}

function liveOwner(subject = 'alice') {
  return {
    principal: { kind: 'owner', subject },
    signal: new AbortController().signal,
  }
}

function abortedOwner() {
  const controller = new AbortController()
  controller.abort()
  return { principal: { kind: 'owner', subject: 'alice' }, signal: controller.signal }
}

function mount(overrides = {}) {
  const webServer = fakeWebServer()
  const calls = { inventory: 0, operation: 0, post: 0, managerList: 0 }
  const principals = { inventory: [], operation: [], post: [] }
  const contexts = { inventory: [] }
  const manager = {
    list() {
      calls.managerList += 1
      throw new Error('the API gate must not call the manager before auth')
    },
  }
  const read = {
    async inventory(_request, principal, context) {
      calls.inventory += 1
      principals.inventory.push(principal)
      contexts.inventory.push(context)
      assert(typeof context?.actionToken === 'string' && context.actionToken.length >= 32, 'read receives the dedicated token for the response')
      return {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'max-age=60' },
        body: JSON.stringify({ version: 1, remote: principal.remote, providers: [] }),
      }
    },
    async operation(_request, principal, operationId) {
      calls.operation += 1
      principals.operation.push(principal)
      return new Response(
        JSON.stringify({ version: 1, operation: { id: operationId } }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'max-age=60',
            etag: '"should-be-stripped"',
          },
        },
      )
    },
  }
  const action = {
    async post(_request, principal) {
      calls.post += 1
      principals.post.push(principal)
      return {
        status: 200,
        body: JSON.stringify({ ok: true, status: 'ok', code: 'OK', remote: principal.remote }),
      }
    },
  }
  const disposers = registerAccountsApi({
    webServer,
    manager,
    actions: {},
    read,
    action,
    trustedOrigin: CONFIGURED_ORIGIN,
    logger: { warn() {} },
    ...overrides,
  })
  const jsonRoute = webServer.routes.find((route) => route.path === '/llm-cli/accounts.json')
  const aliasRoute = webServer.routes.find((route) => route.path === '/llm-cli/accounts')
  assert(jsonRoute && aliasRoute, 'both canonical and alias routes are registered')
  return { webServer, calls, principals, contexts, manager, read, action, jsonRoute, aliasRoute, disposers }
}

async function call(route, req, peer) {
  const response = fakeResponse()
  const returned = await route.handler(req, response, peer)
  return response.status === 0 ? returned : response
}

function tokenFrom(response) {
  const body = JSON.parse(response.body)
  assert(typeof body.actionToken === 'string' && body.actionToken.length >= 32, 'GET returns a strong action token')
  return body.actionToken
}

function actionHeaders(token, extra = {}) {
  return {
    'content-type': 'application/json',
    [ACCOUNTS_ACTION_HEADER]: token,
    ...extra,
  }
}

function assertCommonHeaders(response, label) {
  assertEqual(response.headers['cache-control'], 'no-store, private', `${label} is no-store`)
  assertEqual(response.headers['content-type'], 'application/json; charset=utf-8', `${label} is JSON UTF-8`)
  assertEqual(response.headers['x-content-type-options'], 'nosniff', `${label} is nosniff`)
  assertMatch(response.headers.vary, /Cookie/, `${label} varies by Cookie`)
  assertMatch(response.headers.vary, /Origin/, `${label} varies by Origin`)
  assert(!response.headers.etag, `${label} has no ETag`)
  assert(!response.headers['last-modified'], `${label} has no Last-Modified`)
  assert(!response.headers['access-control-allow-origin'], `${label} grants no CORS`)
}

// --- 1. Descriptors and the local owner GET.
const api = mount()
assertEqual(api.jsonRoute.auth, 'required', 'the canonical route asks the host for auth')
assertEqual(api.aliasRoute.auth, 'required', 'the alias route asks the host for auth')
assertEqual(api.jsonRoute.allow, 'GET, POST', 'the canonical route advertises its methods')
assertEqual(api.aliasRoute.allow, 'POST', 'the alias advertises POST only')

const localGet = await call(api.jsonRoute, request())
assertEqual(localGet.status, 200, 'a loopback GET is served')
const API_TOKEN = tokenFrom(localGet)
assert(api.contexts.inventory.every((context) => context.actionToken === API_TOKEN), 'the read delegate receives the issued token')
assertCommonHeaders(localGet, 'local GET')
assertEqual(JSON.parse(localGet.body).remote, false, 'local inventory is marked local')
const localPrincipal = api.principals.inventory.at(-1)
assertEqual(localPrincipal.kind, 'local', 'local principal kind')
assertEqual(localPrincipal.subject, 'local', 'local principal subject')
assertEqual(localPrincipal.remote, false, 'local principal is not remote')
assertEqual(localPrincipal.canManage, true, 'local can manage')
assertEqual(localPrincipal.canEnterSecrets, true, 'local can enter secrets')
assertEqual(localPrincipal.canDeleteData, true, 'local can delete data')
assertEqual(localPrincipal.canResetRegistry, true, 'local can reset the registry')
assertEqual(localPrincipal.origin, { value: null, source: 'absent' }, 'missing Origin is recorded')
assert(Object.isFrozen(localPrincipal), 'the principal is frozen')
assert(Object.isFrozen(localPrincipal.origin), 'the principal origin is frozen')

// --- 2. Local POST needs the dedicated header, not setup/update/dashboard tokens.
let before = api.calls.post
let response = await call(
  api.jsonRoute,
  request({
    method: 'POST',
    headers: actionHeaders(API_TOKEN, { origin: 'http://127.0.0.1:3000' }),
  }),
)
assertEqual(response.status, 200, 'a same-origin local POST with the action token is accepted')
assertEqual(api.calls.post, before + 1, 'the action delegate ran once')
assertCommonHeaders(response, 'local POST')

before = api.calls.post
response = await call(
  api.jsonRoute,
  request({ method: 'POST', headers: actionHeaders(API_TOKEN) }),
)
assertEqual(response.status, 200, 'a non-browser local POST without Origin is accepted')
assertEqual(api.calls.post, before + 1, 'the missing-Origin local POST ran the action')

for (const header of ['x-llm-cli-setup', 'x-llm-cli-update', 'x-llm-cli-token']) {
  before = api.calls.post
  response = await call(
    api.jsonRoute,
    request({ method: 'POST', headers: { 'content-type': 'application/json', [header]: API_TOKEN } }),
  )
  assertEqual(response.status, 403, `${header} is not the accounts action token`)
  assertEqual(api.calls.post, before, `${header} cannot start an action`)
  assertCommonHeaders(response, `${header} refusal`)
  assert(!response.body.includes(API_TOKEN), 'a refusal never echoes the action token')
}

// --- 3. Token transport is header-only.
for (const [label, path, headers, body] of [
  ['query', `/llm-cli/accounts.json?token=${API_TOKEN}`, { 'content-type': 'application/json' }, undefined],
  ['body', '/llm-cli/accounts.json', { 'content-type': 'application/json' }, JSON.stringify({ token: API_TOKEN })],
  ['cookie', '/llm-cli/accounts.json', { 'content-type': 'application/json', cookie: `x-llm-cli-accounts=${API_TOKEN}` }, undefined],
]) {
  before = api.calls.post
  const tokenRequest = request({ path, method: 'POST', headers })
  if (body !== undefined) tokenRequest.body = body
  response = await call(api.jsonRoute, tokenRequest)
  assertEqual(response.status, 403, `a token in the ${label} is refused`)
  assertEqual(api.calls.post, before, `a token in the ${label} cannot start an action`)
}

// --- 4. Local browser Origin fallback and contradictions.
before = api.calls.post
response = await call(
  api.jsonRoute,
  request({
    method: 'POST',
    host: 'localhost:3000',
    headers: actionHeaders(API_TOKEN, { origin: 'http://localhost:3000' }),
  }),
)
assertEqual(response.status, 200, 'the validated loopback Host origin is accepted locally')
assertEqual(api.calls.post, before + 1, 'the validated local origin ran the action')

for (const [label, origin] of [
  ['cross-origin', 'http://evil.example'],
  ['configured remote', CONFIGURED_ORIGIN],
  ['wrong scheme', 'https://127.0.0.1:3000'],
  ['null', 'null'],
  ['invalid', 'not-a-url'],
  ['pathful', 'http://127.0.0.1:3000/elsewhere'],
  ['credentials', 'http://user:pass@127.0.0.1:3000'],
]) {
  before = api.calls.post
  response = await call(
    api.jsonRoute,
    request({ method: 'POST', headers: actionHeaders(API_TOKEN, { origin }) }),
  )
  assertEqual(response.status, 403, `a local POST with a ${label} Origin is refused`)
  assertEqual(api.calls.post, before, `a ${label} Origin cannot start an action`)
  assertCommonHeaders(response, `${label} Origin refusal`)
}

// A bound server origin is the second permitted local fallback.
const bound = mount({ boundOrigin: 'http://localhost:4111' })
let boundToken = tokenFrom(await call(bound.jsonRoute, request({ host: '127.0.0.1:3000' })))
response = await call(
  bound.jsonRoute,
  request({
    method: 'POST',
    host: '127.0.0.1:3000',
    headers: actionHeaders(boundToken, { origin: 'http://localhost:4111' }),
  }),
)
assertEqual(response.status, 200, 'the local bound server origin is accepted')
response = await call(
  bound.jsonRoute,
  request({
    method: 'POST',
    host: '127.0.0.1:3000',
    headers: actionHeaders(boundToken, { origin: 'http://localhost:4112' }),
  }),
)
assertEqual(response.status, 403, 'an unrelated local origin is refused')

// --- 5. Cross-site refusal happens before work.
before = api.calls.post
response = await call(
  api.jsonRoute,
  request({
    method: 'POST',
    headers: actionHeaders(API_TOKEN, { origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'cross-site' }),
  }),
)
assertEqual(response.status, 403, 'a cross-site POST is refused even with a valid token')
assertEqual(api.calls.post, before, 'a cross-site POST starts no action')

before = api.calls.inventory
response = await call(
  api.jsonRoute,
  request({ path: '/llm-cli/accounts.json?force=1', headers: { 'sec-fetch-site': 'cross-site' } }),
)
assertEqual(response.status, 403, 'a cross-site forced GET is refused')
assertEqual(api.calls.inventory, before, 'a cross-site forced GET reads nothing')
assertCommonHeaders(response, 'cross-site refusal')

// --- 6. Remote authentication: local owner, live owner, token-only, proxy, revoked.
response = await call(
  api.jsonRoute,
  request({ address: '192.0.2.10', host: 'dash.example.test' }),
)
assertEqual(response.status, 403, 'a remote reader without an owner is refused')
assertCommonHeaders(response, 'remote refusal')
assert(!response.body.includes(API_TOKEN), 'a remote refusal leaks no token')

response = await call(
  api.jsonRoute,
  request({ address: '192.0.2.10', host: 'dash.example.test' }),
  { principal: { kind: 'guest' }, signal: new AbortController().signal },
)
assertEqual(response.status, 403, 'a non-owner peer is refused')

// A forwarded loopback socket is not local; the action token alone is not auth.
before = api.calls.post
response = await call(
  api.jsonRoute,
  request({
    method: 'POST',
    address: '127.0.0.1',
    headers: actionHeaders(API_TOKEN, {
      origin: CONFIGURED_ORIGIN,
      'x-forwarded-for': '203.0.113.7',
      'x-forwarded-host': 'dash.example.test',
    }),
  }),
)
assertEqual(response.status, 403, 'proxy headers make a loopback socket remote and token-only')
assertEqual(api.calls.post, before, 'token-only proxy POST starts no action')

before = api.calls.inventory
response = await call(
  api.jsonRoute,
  request({
    address: '192.0.2.10',
    host: 'dash.example.test',
    headers: { origin: CONFIGURED_ORIGIN },
  }),
  abortedOwner(),
)
assertEqual(response.status, 403, 'an aborted owner peer is refused')
assertEqual(api.calls.inventory, before, 'a revoked owner reads nothing')

// A proxy cannot borrow local permissions even with a live owner.
response = await call(
  api.jsonRoute,
  request({
    address: '192.0.2.10',
    host: 'dash.example.test',
    headers: { origin: CONFIGURED_ORIGIN, 'x-forwarded-for': '203.0.113.7' },
  }),
  liveOwner(),
)
assertEqual(response.status, 200, 'a live remote owner is served')
const remotePrincipal = api.principals.inventory.at(-1)
assertEqual(remotePrincipal.kind, 'owner', 'remote principal kind')
assertMatch(remotePrincipal.subject, /^owner:/, 'remote subject names the opaque owner')
assertEqual(remotePrincipal.remote, true, 'remote principal is remote')
assertEqual(remotePrincipal.canManage, true, 'remote can manage')
assertEqual(remotePrincipal.canEnterSecrets, false, 'remote cannot enter secrets')
assertEqual(remotePrincipal.canDeleteData, false, 'remote cannot delete data')
assertEqual(remotePrincipal.canResetRegistry, false, 'remote cannot reset the registry')
assertEqual(remotePrincipal.origin, { value: CONFIGURED_ORIGIN, source: 'configured-remote' }, 'remote origin is configured')
assertCommonHeaders(response, 'remote owner GET')

response = await call(
  api.jsonRoute,
  request({ address: '192.0.2.10', host: 'dash.example.test', headers: { origin: 'https://evil.example' } }),
  liveOwner(),
)
assertEqual(response.status, 403, 'a remote owner with a cross-origin Origin is refused')
response = await call(
  api.jsonRoute,
  request({ address: '192.0.2.10', host: 'evil.example', headers: { origin: CONFIGURED_ORIGIN } }),
  liveOwner(),
)
assertEqual(response.status, 403, 'a remote Host that contradicts the configured origin is refused')
response = await call(
  api.jsonRoute,
  request({ address: '192.0.2.10', host: 'dash.example.test', headers: { origin: 'null' } }),
  liveOwner(),
)
assertEqual(response.status, 403, 'a remote owner with Origin:null is refused')
response = await call(
  api.jsonRoute,
  request({ address: '192.0.2.10', host: 'dash.example.test' }),
  liveOwner(),
)
assertEqual(response.status, 200, 'a remote non-browser owner GET without Origin is accepted')

// Remote POST: owner + token is required; missing Origin is allowed for a
// non-browser caller, but the configured Origin must match when present.
before = api.calls.post
response = await call(
  api.jsonRoute,
  request({
    method: 'POST',
    address: '192.0.2.10',
    host: 'dash.example.test',
    headers: actionHeaders(API_TOKEN, { origin: CONFIGURED_ORIGIN }),
  }),
  liveOwner(),
)
assertEqual(response.status, 200, 'a remote owner with Origin, token and JSON is accepted')
assertEqual(api.calls.post, before + 1, 'the remote owner action ran')
response = await call(
  api.jsonRoute,
  request({
    method: 'POST',
    address: '192.0.2.10',
    host: 'dash.example.test',
    headers: actionHeaders(API_TOKEN),
  }),
  liveOwner(),
)
assertEqual(response.status, 200, 'a remote non-browser owner POST without Origin is accepted')
response = await call(
  api.jsonRoute,
  request({
    method: 'POST',
    address: '192.0.2.10',
    host: 'dash.example.test',
    headers: actionHeaders(API_TOKEN, { origin: 'https://evil.example' }),
  }),
  liveOwner(),
)
assertEqual(response.status, 403, 'a remote owner POST with a wrong Origin is refused')

// --- 7. Content type and method matrix.
before = api.calls.post
response = await call(
  api.jsonRoute,
  request({
    method: 'POST',
    headers: {
      'content-type': 'text/plain',
      [ACCOUNTS_ACTION_HEADER]: API_TOKEN,
      origin: 'http://127.0.0.1:3000',
    },
  }),
)
assertEqual(response.status, 415, 'POST requires application/json')
assertEqual(api.calls.post, before, 'a wrong content type starts no action')
assertCommonHeaders(response, '415')

for (const method of ['PUT', 'DELETE', 'PATCH']) {
  before = api.calls.inventory + api.calls.post
  response = await call(api.jsonRoute, request({ method }))
  assertEqual(response.status, 405, `${method} on the canonical route is 405`)
  assertEqual(response.headers.allow, 'GET, POST', `${method} advertises GET, POST`)
  assertEqual(api.calls.inventory + api.calls.post, before, `${method} does no work`)
  assertCommonHeaders(response, `${method} 405`)
}
for (const method of ['GET', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
  before = api.calls.post
  response = await call(api.aliasRoute, request({ method, path: '/llm-cli/accounts' }))
  assertEqual(response.status, 405, `${method} on the alias is 405`)
  assertEqual(response.headers.allow, 'POST', `${method} alias advertises POST only`)
  assertEqual(api.calls.post, before, `${method} alias does no work`)
}
response = await call(api.jsonRoute, request({ method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:3000' } }))
assertEqual(response.status, 405, 'OPTIONS gets no CORS preflight')
assert(!response.headers['access-control-allow-origin'], 'OPTIONS grants no CORS')

// --- 8. Alias parity.
const canonical = await call(
  api.jsonRoute,
  request({ method: 'POST', headers: actionHeaders(API_TOKEN, { origin: 'http://127.0.0.1:3000' }) }),
)
const alias = await call(
  api.aliasRoute,
  request({
    path: '/llm-cli/accounts',
    method: 'POST',
    headers: actionHeaders(API_TOKEN, { origin: 'http://127.0.0.1:3000' }),
  }),
)
assertEqual(alias.status, canonical.status, 'the alias has the canonical status')
assertEqual(alias.body, canonical.body, 'the alias returns the canonical body')
assertCommonHeaders(alias, 'alias POST')

// --- 9. Operation polling only needs owner/local auth, not the action token.
before = api.calls.operation
response = await call(
  api.jsonRoute,
  request({ path: '/llm-cli/accounts.json?operationId=11111111-1111-4111-8111-111111111111' }),
)
assertEqual(response.status, 200, 'operation polling is served locally without an action token')
assertEqual(api.calls.operation, before + 1, 'operation polling delegated once')
assertEqual(JSON.parse(response.body).operation.id, '11111111-1111-4111-8111-111111111111', 'the operation id is delegated')
assertCommonHeaders(response, 'operation response')
assert(!response.headers.etag, 'an upstream ETag is stripped')
assert(!JSON.parse(response.body).actionToken, 'operation polling does not invent an action token')

// --- 10. No inventory/action/manager work before authentication.
const fresh = mount()
for (const [label, req, peer] of [
  ['remote GET', request({ address: '192.0.2.10', host: 'dash.example.test' }), undefined],
  ['guest peer', request({ address: '192.0.2.10', host: 'dash.example.test' }), { principal: { kind: 'guest' }, signal: new AbortController().signal }],
  ['aborted owner', request({ address: '192.0.2.10', host: 'dash.example.test' }), abortedOwner()],
  ['cross-site GET', request({ path: '/llm-cli/accounts.json?force=1', headers: { 'sec-fetch-site': 'cross-site' } }), undefined],
  ['wrong method', request({ method: 'PUT' }), undefined],
]) {
  await call(fresh.jsonRoute, req, peer)
}
assertEqual(fresh.calls.inventory, 0, 'no inventory delegate ran before auth')
assertEqual(fresh.calls.operation, 0, 'no operation delegate ran before auth')
assertEqual(fresh.calls.post, 0, 'no action delegate ran before auth')
assertEqual(fresh.calls.managerList, 0, 'the manager was never probed before auth')

// --- 11. Dedicated token is per API instance and random.
const second = mount()
const secondToken = tokenFrom(await call(second.jsonRoute, request()))
assert(secondToken !== API_TOKEN, 'each plugin lifetime gets a different action token')
assert(!API_TOKEN.includes('setup') && !API_TOKEN.includes('dashboard'), 'the accounts token is dedicated')

// --- 12. The disposed API stops routing.
for (const dispose of api.disposers) dispose()
assert(api.jsonRoute.disposed && api.aliasRoute.disposed, 'dispose releases both route registrations')

// --- 13. createAccountsApi is the lazy factory used by wiring.
const lazyServer = fakeWebServer()
const lazy = createAccountsApi({
  webServer: lazyServer,
  manager: api.manager,
  read: api.read,
  action: api.action,
  trustedOrigin: CONFIGURED_ORIGIN,
})
assert(typeof lazy.register === 'function', 'the wiring factory exposes register')
assert(typeof lazy.dispose === 'function', 'the wiring factory exposes dispose')
await lazy.dispose()

console.log('ok  accounts-api-auth.test')
