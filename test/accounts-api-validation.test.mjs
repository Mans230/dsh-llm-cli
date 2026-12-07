/**
 * WP22: strict accounts request schema, streamed body limit, rate buckets,
 * cancellation caps and error mapping.
 *
 * The API gate (WP21) has its own suite. This suite exercises the validation
 * module directly and then proves `api.js` delegates parsing/limits to it.
 * No CLI, credential store, network or real account is touched.
 */
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import {
  ACCOUNT_ACTION_NAMES,
  ACTION_SCHEMAS,
  DEFAULT_LIMITS,
  AccountsValidationError,
  assertAllowedKeys,
  checkPendingCaps,
  createRateLimiter,
  mapErrorToHttp,
  normalizeActionBody,
  parseAccountsAction,
  parseAccountsQuery,
  parseAccountsRequest,
  retryAfterSeconds,
} from '../src/accounts/api-validation.js'
import { ACCOUNTS_ACTION_HEADER, createAccountsApi } from '../src/accounts/api.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const UUID = '11111111-1111-4111-8111-111111111111'
const OPERATION = '22222222-2222-4222-8222-222222222222'
const LOCAL = Object.freeze({
  kind: 'local',
  subject: 'local',
  remote: false,
  canManage: true,
  canEnterSecrets: true,
  canDeleteData: true,
  canResetRegistry: true,
})
const REMOTE = Object.freeze({
  kind: 'owner',
  subject: 'owner:alice',
  remote: true,
  canManage: true,
  canEnterSecrets: false,
  canDeleteData: false,
  canResetRegistry: false,
})
const SECRET_SENTINEL = 'sk-wp22-sentinel-never-echo'

function envelope(overrides = {}) {
  return {
    action: 'use',
    provider: 'codex',
    accountId: 'codex:work',
    requestId: UUID,
    ...overrides,
  }
}

function actionRequest(body, { headers = {}, stream = false } = {}) {
  const request = {
    method: 'POST',
    url: '/llm-cli/accounts.json',
    headers: { host: '127.0.0.1:3000', 'content-type': 'application/json', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  }
  if (stream) {
    request.body = body
    return request
  }
  request.body = typeof body === 'string' ? body : JSON.stringify(body)
  return request
}

async function parse(body, options = {}, requestOptions = {}) {
  return parseAccountsAction(
    actionRequest(body, requestOptions),
    { principal: LOCAL, ...options },
  )
}

function assertInvalid(result, label) {
  assert(result.ok === false, `${label} is refused`)
  assertEqual(result.code, 'INVALID_INPUT', `${label} is typed INVALID_INPUT`)
  assertEqual(result.status, 400, `${label} is HTTP 400`)
  assert(result.error && result.error.code === 'INVALID_INPUT', `${label} carries a safe error object`)
  return result
}

function assertForbidden(result, label) {
  assert(result.ok === false, `${label} is refused`)
  assertEqual(result.code, 'FORBIDDEN', `${label} is FORBIDDEN`)
  assertEqual(result.status, 403, `${label} is HTTP 403`)
}

// --- 1. The action union is closed.
assertEqual([...ACCOUNT_ACTION_NAMES], [
  'add', 'use', 'remove', 'reauth', 'rename', 'cancel', 'complete', 'deleteData', 'resetRegistry',
], 'the nine contract actions are the closed union')
for (const [action, schema] of Object.entries(ACTION_SCHEMAS)) {
  assert(ACCOUNT_ACTION_NAMES.includes(action), `${action} is a declared action`)
  assert(Array.isArray(schema.top) && schema.top.includes('action'), `${action} allows its own action key`)
  assert(Array.isArray(schema.input), `${action} declares input keys`)
  assert(Array.isArray(schema.confirmation), `${action} declares confirmation keys`)
}
assert(Object.isFrozen(ACTION_SCHEMAS), 'the schema table is frozen')

// --- 2. Every action has a valid and an invalid envelope.
const validEnvelopes = [
  ['add', { action: 'add', provider: 'codex', link: 'codex', requestId: UUID, input: { label: 'Work', method: 'device' } }],
  ['add singleton replacement', { action: 'add', provider: 'hermes', accountId: 'hermes:nous', requestId: UUID, input: { label: 'Nous' }, confirmation: { accountId: 'hermes:nous', acknowledgeEffects: true } }],
  ['use', envelope()],
  ['remove', envelope({ action: 'remove', confirmation: { accountId: 'codex:work', label: 'Work', acknowledgeEffects: true } })],
  ['reauth', envelope({ action: 'reauth', input: { method: 'device' }, confirmation: { accountId: 'codex:work', label: 'Work', acknowledgeEffects: true } })],
  ['rename', envelope({ action: 'rename', input: { label: 'Renamed' } })],
  ['cancel', { action: 'cancel', operationId: OPERATION, requestId: UUID }],
  ['cancel with provider', { action: 'cancel', provider: 'opencode', operationId: OPERATION, requestId: UUID }],
  ['complete', { action: 'complete', operationId: OPERATION, requestId: UUID, input: { code: 'abcd-1234' } }],
  ['deleteData', { action: 'deleteData', provider: 'codex', accountId: 'codex:work', requestId: UUID, confirmation: { accountId: 'codex:work', label: 'Work', acknowledgeEffects: true, typed: 'DELETE Work' } }],
  ['resetRegistry', { action: 'resetRegistry', requestId: UUID, confirmation: { acknowledgeEffects: true, typed: 'RESET ACCOUNTS' } }],
]
for (const [label, body] of validEnvelopes) {
  const result = await parse(body)
  assert(result.ok === true, `${label} is accepted: ${result.message ?? ''}`)
  assertEqual(result.value.action, body.action, `${label} preserves the action`)
  assertEqual(result.value.body.action, body.action, `${label} keeps the normalized body`)
  if (body.input?.apiKey) assert(false, 'no valid envelope here stores a key')
}
for (const [label, body] of [
  ['unknown action', envelope({ action: 'deleteEverything' })],
  ['missing action', { provider: 'codex', accountId: 'codex:work', requestId: UUID }],
  ['non-string action', envelope({ action: ['use'] })],
  ['missing requestId', { action: 'use', provider: 'codex', accountId: 'codex:work' }],
  ['bad requestId', envelope({ requestId: 'not-a-uuid' })],
  ['v9 requestId', envelope({ requestId: '11111111-1111-9111-8111-111111111111' })],
  ['unknown provider', envelope({ provider: 'gemini' })],
  ['missing provider use', { action: 'use', accountId: 'codex:work', requestId: UUID }],
  ['missing accountId use', { action: 'use', provider: 'codex', requestId: UUID }],
  ['bad accountId', envelope({ accountId: '../escape' })],
  ['oversize accountId', envelope({ accountId: `codex:${'a'.repeat(200)}` })],
  ['add missing label', { action: 'add', provider: 'codex', requestId: UUID }],
  ['add unknown link', { action: 'add', provider: 'codex', link: '../owned', requestId: UUID, input: { label: 'Work' } }],
  ['use with input', envelope({ input: { label: 'Work' } })],
  ['use with confirmation', envelope({ confirmation: { acknowledgeEffects: true } })],
  ['remove without confirmation', envelope({ action: 'remove' })],
  ['remove mismatch', envelope({ action: 'remove', confirmation: { accountId: 'codex:other', label: 'Work', acknowledgeEffects: true } })],
  ['remove missing label', envelope({ action: 'remove', confirmation: { accountId: 'codex:work', acknowledgeEffects: true } })],
  ['remove without ack', envelope({ action: 'remove', confirmation: { accountId: 'codex:work', label: 'Work' } })],
  ['reauth missing method', envelope({ action: 'reauth', confirmation: { accountId: 'codex:work', label: 'Work', acknowledgeEffects: true } })],
  ['reauth without confirmation', envelope({ action: 'reauth', input: { method: 'device' } })],
  ['rename missing label', envelope({ action: 'rename', input: {} })],
  ['cancel missing operation', { action: 'cancel', requestId: UUID }],
  ['cancel bad operation', { action: 'cancel', operationId: 'op-1', requestId: UUID }],
  ['complete missing operation', { action: 'complete', requestId: UUID, input: { code: 'x' } }],
  ['complete missing code', { action: 'complete', operationId: OPERATION, requestId: UUID }],
  ['complete with provider', { action: 'complete', provider: 'opencode', operationId: OPERATION, requestId: UUID, input: { code: 'x' } }],
  ['reset with provider', { action: 'resetRegistry', provider: 'codex', requestId: UUID, confirmation: { acknowledgeEffects: true, typed: 'RESET ACCOUNTS' } }],
  ['reset without typed', { action: 'resetRegistry', requestId: UUID, confirmation: { acknowledgeEffects: true } }],
  ['reset wrong typed', { action: 'resetRegistry', requestId: UUID, confirmation: { acknowledgeEffects: true, typed: 'reset accounts' } }],
  ['deleteData wrong typed', { action: 'deleteData', provider: 'codex', accountId: 'codex:work', requestId: UUID, confirmation: { accountId: 'codex:work', label: 'Work', acknowledgeEffects: true, typed: 'DELETE Other' } }],
  ['label blank', { action: 'rename', provider: 'codex', accountId: 'codex:work', requestId: UUID, input: { label: '   ' } }],
  ['label control', { action: 'rename', provider: 'codex', accountId: 'codex:work', requestId: UUID, input: { label: 'bad\u0000label' } }],
  ['label too long', { action: 'rename', provider: 'codex', accountId: 'codex:work', requestId: UUID, input: { label: 'a'.repeat(201) } }],
  ['method looks like argv', envelope({ action: 'reauth', input: { method: '--force' }, confirmation: { accountId: 'codex:work', label: 'Work', acknowledgeEffects: true } })],
  ['method with a shell', envelope({ action: 'reauth', input: { method: 'login;rm' }, confirmation: { accountId: 'codex:work', label: 'Work', acknowledgeEffects: true } })],
  ['apiKey too large', { action: 'add', provider: 'codex', requestId: UUID, input: { label: 'Work', apiKey: 'k'.repeat(4097) } }],
  ['code too large', { action: 'complete', operationId: OPERATION, requestId: UUID, input: { code: 'c'.repeat(4097) } }],
  ['null body shape', null],
  ['array body shape', []],
]) {
  const result = await parse(body)
  assertInvalid(result, label)
}

// --- 3. Permission-gated nested input.
const remoteKey = await parse(
  { action: 'add', provider: 'codex', requestId: UUID, input: { label: 'Work', apiKey: SECRET_SENTINEL } },
  { principal: REMOTE },
)
assertForbidden(remoteKey, 'a remote apiKey add')
assert(!JSON.stringify(remoteKey).includes(SECRET_SENTINEL), 'a forbidden key is never echoed')
const remoteDelete = await parse(
  { action: 'deleteData', provider: 'codex', accountId: 'codex:work', requestId: UUID, confirmation: { accountId: 'codex:work', label: 'Work', acknowledgeEffects: true, typed: 'DELETE Work' } },
  { principal: REMOTE },
)
assertForbidden(remoteDelete, 'remote data deletion')
const remoteReset = await parse(
  { action: 'resetRegistry', requestId: UUID, confirmation: { acknowledgeEffects: true, typed: 'RESET ACCOUNTS' } },
  { principal: REMOTE },
)
assertForbidden(remoteReset, 'remote registry reset')

// --- 4. Unknown keys and prototype pollution are rejected at every level.
for (const key of ['home', 'env', 'bin', 'args', 'binding', 'profile', 'path', 'scope', 'token', 'apiKey', 'sessionId']) {
  const result = await parse(envelope({ [key]: 'hostile-value' }))
  assertInvalid(result, `top-level ${key} is unknown`)
  assert(!result.message.includes('hostile-value'), `the ${key} value is not echoed`)
}
assertInvalid(await parse({
  action: 'rename',
  provider: 'codex',
  accountId: 'codex:work',
  requestId: UUID,
  input: { label: 'Work', home: '/tmp/secret' },
}), 'unknown nested input key')
assertInvalid(await parse({
  action: 'remove',
  provider: 'codex',
  accountId: 'codex:work',
  requestId: UUID,
  confirmation: { accountId: 'codex:work', label: 'Work', acknowledgeEffects: true, env: {} },
}), 'unknown nested confirmation key')

async function parseObject(body, options = {}) {
  const request = actionRequest(envelope())
  request.body = body
  return parseAccountsAction(request, { principal: LOCAL, ...options })
}

/**
 * An event-emitter-only request host: `on`/`off` but deliberately no
 * `Symbol.asyncIterator`, `arrayBuffer`, `getReader` or pre-read `body`.
 */
function emitterRequest(body, { headers = {}, token } = {}) {
  const request = new EventEmitter()
  Object.assign(request, {
    method: 'POST',
    url: '/llm-cli/accounts.json',
    headers: {
      host: '127.0.0.1:3000',
      'content-type': 'application/json',
      ...(token === undefined ? {} : { [ACCOUNTS_ACTION_HEADER]: token }),
      ...headers,
    },
    socket: { remoteAddress: '127.0.0.1' },
    pause() {},
    resume() {},
  })
  setImmediate(() => {
    if (body !== undefined) request.emit('data', Buffer.from(body))
    request.emit('end')
  })
  return request
}

const pollutedJson = `{"action":"use","provider":"codex","accountId":"codex:work","requestId":"${UUID}","__proto__":{"polluted":true}}`
const polluted = await parse(pollutedJson)
assertInvalid(polluted, 'a __proto__ key is refused')
assertEqual(Object.prototype.polluted, undefined, 'the object prototype was not polluted')
const constructorKey = await parse(`{"action":"use","provider":"codex","accountId":"codex:work","requestId":"${UUID}","constructor":{"prototype":{"polluted":true}}}`)
assertInvalid(constructorKey, 'a constructor key is refused')
const literalProto = envelope()
Object.setPrototypeOf(literalProto, { polluted: true })
assertInvalid(await parseObject(literalProto), 'a non-plain prototype is refused')
const getterBody = envelope()
Object.defineProperty(getterBody, 'accountId', { enumerable: true, get() { return 'codex:work' } })
assertInvalid(await parseObject(getterBody), 'an accessor property is refused')
const hidden = envelope()
Object.defineProperty(hidden, 'home', { enumerable: false, value: '/tmp/x' })
assertInvalid(await parseObject(hidden), 'a hidden key is refused')
let threw = false
try {
  assertAllowedKeys(envelope(), ['action'], 'body')
} catch (error) {
  threw = error instanceof AccountsValidationError
}
assert(threw, 'assertAllowedKeys throws the typed validation error for unknown keys')

// --- 5. Body size is counted from bytes, never Content-Length.
const tooLarge = await parse(`{"action":"use","provider":"codex","accountId":"codex:work","requestId":"${UUID}","padding":"${'x'.repeat(9000)}"}`)
assertEqual(tooLarge.code, 'PAYLOAD_TOO_LARGE', 'a large pre-read body is 413')
assertEqual(tooLarge.status, 413, 'a large pre-read body maps to HTTP 413')
const streamedLarge = await parse(
  Readable.from([Buffer.alloc(5000, 0x20), Buffer.alloc(4000, 0x20)]),
  {},
  { stream: true, headers: { 'content-length': '10' } },
)
assertEqual(streamedLarge.code, 'PAYLOAD_TOO_LARGE', 'a lying small Content-Length cannot hide a large stream')
const lyingLargeHeader = await parse(envelope(), {}, { headers: { 'content-length': '999999' } })
assert(lyingLargeHeader.ok === true, 'a large Content-Length alone is not trusted')
const multibyteLarge = await parse({
  action: 'add',
  provider: 'codex',
  requestId: UUID,
  input: { label: 'Work', apiKey: 'é'.repeat(5000) },
})
assertEqual(multibyteLarge.code, 'PAYLOAD_TOO_LARGE', 'the limit counts UTF-8 bytes, not characters')
const invalidUtf8 = await parseAccountsAction(
  actionRequest(Buffer.from([0xff, 0xfe, 0xfd]), { stream: true }),
  { principal: LOCAL },
)
assertEqual(invalidUtf8.code, 'INVALID_INPUT', 'invalid UTF-8 is rejected')
const badJson = await parse('{not json')
assertEqual(badJson.code, 'INVALID_INPUT', 'malformed JSON is rejected')
assert(!badJson.message.includes('not json'), 'the malformed body is not echoed')

// A host that only exposes EventEmitter-style body events (no asyncIterator)
// must still return the resolved body; the old path silently returned undefined.
const emitterParsed = await parseAccountsAction(
  emitterRequest(JSON.stringify(envelope())),
  { principal: LOCAL },
)
assert(emitterParsed.ok === true, 'an event-emitter-only request parses successfully')
assertEqual(emitterParsed.value.action, 'use', 'the event-emitter-only body reached the action schema')
assertEqual(emitterParsed.value.body.accountId, 'codex:work', 'the event-emitter-only body is normalized')
assert(typeof emitterParsed.value.body.requestId === 'string', 'the event-emitter-only body keeps its UUID')

// --- 6. Content type is exact.
for (const value of ['application/json', 'application/json; charset=utf-8', 'Application/JSON; Charset=UTF-8']) {
  const result = await parse(envelope(), {}, { headers: { 'content-type': value } })
  assert(result.ok === true, `${value} is accepted`)
}
for (const value of [undefined, 'text/plain', 'application/json; charset=latin1', 'application/json; foo=bar', 'application/json, text/plain']) {
  const headers = value === undefined ? { 'content-type': '' } : { 'content-type': value }
  const request = actionRequest(envelope(), { headers })
  if (value === undefined) delete request.headers['content-type']
  const result = await parseAccountsAction(request, { principal: LOCAL })
  assertEqual(result.code, 'UNSUPPORTED_MEDIA_TYPE', `${String(value)} is 415`)
  assertEqual(result.status, 415, `${String(value)} maps to HTTP 415`)
}

// --- 7. GET query schema.
for (const [label, url, check] of [
  ['bare', '/llm-cli/accounts.json', (value) => value.kind === 'inventory' && value.force === false],
  ['provider', '/llm-cli/accounts.json?provider=codex', (value) => value.provider === 'codex'],
  ['force', '/llm-cli/accounts.json?force=1', (value) => value.force === true],
  ['operation', `/llm-cli/accounts.json?operationId=${OPERATION}`, (value) => value.kind === 'operation' && value.operationId === OPERATION],
]) {
  const result = parseAccountsQuery({ url })
  assert(result.ok === true, `${label} query is accepted`)
  assert(check(result.value), `${label} query is normalized`)
}
for (const [label, url] of [
  ['token', `/llm-cli/accounts.json?token=${UUID}`],
  ['home', '/llm-cli/accounts.json?home=/tmp/x'],
  ['sessionId', '/llm-cli/accounts.json?sessionId=1'],
  ['env', '/llm-cli/accounts.json?env=OPENAI_API_KEY'],
  ['path', '/llm-cli/accounts.json?path=/tmp/x'],
  ['unknown', '/llm-cli/accounts.json?debug=1'],
  ['duplicate provider', '/llm-cli/accounts.json?provider=codex&provider=grok'],
  ['bad provider', '/llm-cli/accounts.json?provider=gemini'],
  ['force zero', '/llm-cli/accounts.json?force=0'],
  ['force true', '/llm-cli/accounts.json?force=true'],
  ['force duplicate', '/llm-cli/accounts.json?force=1&force=1'],
  ['empty operation', '/llm-cli/accounts.json?operationId='],
  ['bad operation', '/llm-cli/accounts.json?operationId=op-1'],
  ['force plus operation', `/llm-cli/accounts.json?force=1&operationId=${OPERATION}`],
]) {
  const result = parseAccountsQuery({ url })
  assertInvalid(result, `${label} query`)
  assert(!result.message.includes('/tmp'), `${label} query value is not echoed`)
}
assertEqual(parseAccountsRequest({ method: 'PUT', url: '/llm-cli/accounts.json' }).status, 405, 'parseAccountsRequest rejects other methods')
const dispatched = parseAccountsRequest({ method: 'GET', url: '/llm-cli/accounts.json?provider=grok' })
assert(dispatched.ok && dispatched.value.provider === 'grok', 'parseAccountsRequest dispatches GET')
const dispatchedPost = await parseAccountsRequest(actionRequest(envelope()), { principal: LOCAL })
assert(dispatchedPost.ok && dispatchedPost.value.action === 'use', 'parseAccountsRequest dispatches POST')

// --- 8. Rate buckets, cancellation budget and pending caps.
let clock = 0
const limiter = createRateLimiter({ now: () => clock })
for (let index = 0; index < 10; index += 1) {
  assert(limiter.take('read', 'local').ok, `read ${index + 1} is inside the burst`)
}
const readLimited = limiter.take('read', 'local')
assertEqual(readLimited.code, 'RATE_LIMITED', 'read burst 10 then 429')
assertEqual(readLimited.status, 429, 'the read refusal is HTTP 429')
assert(readLimited.retryAfterMs > 0, 'the read refusal carries a retry hint')
clock += 1000
assert(limiter.take('read', 'local').ok, 'one second refills one read token')

clock = 0
const forceLimiter = createRateLimiter({ now: () => clock })
assert(forceLimiter.take('force', 'local').ok, 'force burst 1')
assert(forceLimiter.take('force', 'local').ok, 'force burst 2')
assertEqual(forceLimiter.take('force', 'local').code, 'RATE_LIMITED', 'force burst 2 then 429')
clock += 10_000
assert(forceLimiter.take('force', 'local').ok, '10s refills one forced refresh token')

clock = 0
const mutationLimiter = createRateLimiter({ now: () => clock })
for (let index = 0; index < 3; index += 1) {
  assert(mutationLimiter.take('mutation', 'local').ok, `mutation ${index + 1} is inside the burst`)
}
assertEqual(mutationLimiter.take('mutation', 'local').code, 'RATE_LIMITED', 'mutation burst 3 then 429')
const cancelLimiter = createRateLimiter({ now: () => clock })
for (let index = 0; index < 60; index += 1) {
  assert(cancelLimiter.take('cancel', 'local').ok, `cancel ${index + 1} is inside the cancel cap`)
}
assertEqual(cancelLimiter.take('cancel', 'local').code, 'RATE_LIMITED', 'cancel cap is 60/minute')
assert(cancelLimiter.take('mutation', 'local').ok, 'cancels never consume the mutation start budget')

const pollLimiter = createRateLimiter({ now: () => clock })
for (let index = 0; index < 30; index += 1) {
  assert(pollLimiter.take('poll', 'local|op-a').ok, `poll ${index + 1} is inside the per-operation cap`)
}
assertEqual(pollLimiter.take('poll', 'local|op-a').code, 'RATE_LIMITED', 'poll 30/minute/operation')
assert(pollLimiter.take('poll', 'local|op-b').ok, 'each operation has its own poll bucket')

assert(checkPendingCaps({ pending: 4, storePending: 0 }).ok, 'four pending operations are allowed')
assertEqual(checkPendingCaps({ pending: 5, storePending: 0 }).code, 'RATE_LIMITED', 'five pending operations is the cap')
assertEqual(checkPendingCaps({ pending: 0, storePending: 1 }).code, 'RATE_LIMITED', 'one credential-changing operation per store is the cap')
assertEqual(retryAfterSeconds(1), '1', 'Retry-After is at least one second')
assertEqual(retryAfterSeconds(1001), '2', 'Retry-After rounds up whole seconds')

// --- 9. Inherited and transport-only error mapping.
for (const [code, status] of [
  ['OK', 200], ['EMPTY', 200], ['INVALID_INPUT', 400], ['CANCELLED', 400],
  ['CLI_MISSING', 409], ['CONFLICT', 409], ['REGISTRY_DEGRADED', 409],
  ['SPAWN_FAILED', 502], ['TIMEOUT', 504],
  ['NOT_SUPPORTED', 200], ['AUTH_FAILED', 200], ['POLICY_BLOCKED', 200], ['PARSE_CHANGED', 200], ['PARTIAL', 200],
  ['FORBIDDEN', 403], ['NOT_FOUND', 404], ['METHOD_NOT_ALLOWED', 405], ['PAYLOAD_TOO_LARGE', 413],
  ['UNSUPPORTED_MEDIA_TYPE', 415], ['RATE_LIMITED', 429], ['INTERNAL', 500], ['UNAVAILABLE', 503],
]) {
  assertEqual(mapErrorToHttp(code), status, `${code} maps to ${status}`)
}
assertEqual(mapErrorToHttp({ code: 'TIMEOUT' }), 504, 'an error object maps by code')
assertEqual(mapErrorToHttp('NOT_A_CODE'), 500, 'an unknown code is an internal error')
assertEqual(mapErrorToHttp('NOT_SUPPORTED', { inherited: false }), 500, 'inherited mapping can be disabled')
assertEqual(mapErrorToHttp('TIMEOUT', { inherited: { TIMEOUT: 418 } }), 418, 'an explicit inherited table wins')

// --- 10. api.js delegates parsing and limits; refusals do no action work.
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
    setHeader(name, value) { this.headers[name] = value },
    end(body) {
      this.body = String(body ?? '')
      this.writableEnded = true
    },
  }
}

function apiRequest(body, { method = 'POST', url = '/llm-cli/accounts.json', headers = {} } = {}) {
  const request = {
    method,
    url,
    headers: {
      host: '127.0.0.1:3000',
      'content-type': 'application/json',
      [ACCOUNTS_ACTION_HEADER]: API_TOKEN,
      ...headers,
    },
    socket: { remoteAddress: '127.0.0.1' },
  }
  if (body !== undefined) request.body = typeof body === 'string' ? body : JSON.stringify(body)
  return request
}

async function callApi(api, request) {
  const response = fakeResponse()
  await api.handle(request, response, undefined, 'json')
  return response
}

let seenAction
const api = createAccountsApi({
  local: true,
  read: {
    async inventory(_request, _principal, context) {
      return { status: 200, body: JSON.stringify({ version: 1, sawQuery: context.query }) }
    },
    async operation(_request, _principal, id) {
      return { status: 200, body: JSON.stringify({ version: 1, operation: { id } }) }
    },
  },
  action: {
    async post(_request, _principal, parsed) {
      seenAction = parsed
      return { status: 200, body: JSON.stringify({ ok: true, status: 'ok', code: 'OK' }) }
    },
  },
})
const API_TOKEN = api.actionToken

let response = await callApi(api, apiRequest(envelope()))
assertEqual(response.status, 200, 'a valid POST reaches the action delegate')
assertEqual(seenAction.action, 'use', 'the delegate receives the parsed action')
assertEqual(seenAction.body.accountId, 'codex:work', 'the delegate receives the normalized body')

// The same valid POST through an event-emitter-only host request must succeed;
// the pre-fix bare return made this path an INTERNAL 500.
response = await callApi(api, emitterRequest(JSON.stringify(envelope()), { token: API_TOKEN }))
assertEqual(response.status, 200, 'an event-emitter-only POST succeeds through api.js')
assertEqual(seenAction.action, 'use', 'the gate passed the event-emitter parsed action to the delegate')
assertEqual(seenAction.body.accountId, 'codex:work', 'the gate passed the event-emitter normalized body')

response = await callApi(api, apiRequest(envelope({ home: '/tmp/secret' })))
assertEqual(response.status, 400, 'api.js returns 400 for an unknown key')
assert(!response.body.includes('/tmp/secret'), 'the refusal does not echo the submitted path')

response = await callApi(api, apiRequest(`{"action":"use","padding":"${'x'.repeat(9000)}"}`))
assertEqual(response.status, 413, 'api.js returns 413 for an oversized body')

response = await callApi(api, apiRequest(envelope(), { headers: { 'content-type': 'text/plain' } }))
assertEqual(response.status, 415, 'api.js returns 415 for the wrong content type')

response = await callApi(api, apiRequest(undefined, { url: '/llm-cli/accounts.json?token=secret' }))
assertEqual(response.status, 400, 'api.js refuses unknown GET query parameters')
response = await callApi(api, apiRequest(undefined, { url: '/llm-cli/accounts.json?home=%2Ftmp%2Fx' }))
assertEqual(response.status, 400, 'api.js refuses a path query parameter')
assert(!response.body.includes('/tmp'), 'a query path is not echoed')

response = await callApi(api, apiRequest(undefined, { method: 'GET' }))
assertEqual(response.status, 200, 'a valid GET still reaches inventory')

// Mutation burst: the third action of a 3-token bucket is allowed, the fourth is
// 429 with Retry-After. Use a fresh API so earlier posts do not consume tokens.
let postCount = 0
const limitedApi = createAccountsApi({
  local: true,
  limits: { rate: { mutation: { perMinute: 10, burst: 2 } } },
  action: {
    async post() {
      postCount += 1
      return { status: 200, body: JSON.stringify({ ok: true, status: 'ok', code: 'OK' }) }
    },
  },
})
const limitedToken = limitedApi.actionToken
function limitedRequest(body) {
  return {
    method: 'POST',
    url: '/llm-cli/accounts.json',
    headers: {
      host: '127.0.0.1:3000',
      'content-type': 'application/json',
      [ACCOUNTS_ACTION_HEADER]: limitedToken,
    },
    socket: { remoteAddress: '127.0.0.1' },
    body: JSON.stringify(body),
  }
}
assertEqual((await callApi(limitedApi, limitedRequest(envelope()))).status, 200, 'mutation token 1')
assertEqual((await callApi(limitedApi, limitedRequest(envelope()))).status, 200, 'mutation token 2')
response = await callApi(limitedApi, limitedRequest(envelope()))
assertEqual(response.status, 429, 'the third mutation is rate-limited')
assertMatch(response.headers['retry-after'], /^[1-9][0-9]*$/, '429 carries a whole-second Retry-After')
assertEqual(postCount, 2, 'a 429 never reaches the action delegate')

// Cancel uses its own bucket and bypasses the exhausted start budget.
response = await callApi(limitedApi, limitedRequest({ action: 'cancel', requestId: UUID, operationId: OPERATION }))
assertEqual(response.status, 200, 'cancel bypasses the exhausted mutation start budget')
assertEqual(postCount, 3, 'the cancel reached the action delegate')

// Poll bucket is per operation and enforced by api.js.
let operationCalls = 0
const pollApi = createAccountsApi({
  local: true,
  limits: { rate: { poll: { perMinute: 30, burst: 2 } } },
  read: {
    async operation() {
      operationCalls += 1
      return { status: 200, body: JSON.stringify({ version: 1, operation: { state: 'pending' } }) }
    },
  },
  action: { async post() { return { status: 200, body: '{}' } } },
})
const pollToken = pollApi.actionToken
void pollToken
const pollUrl = `/llm-cli/accounts.json?operationId=${OPERATION}`
for (let index = 0; index < 2; index += 1) {
  const poll = await callApi(pollApi, {
    method: 'GET',
    url: pollUrl,
    headers: { host: '127.0.0.1:3000' },
    socket: { remoteAddress: '127.0.0.1' },
  })
  assertEqual(poll.status, 200, `poll ${index + 1} is served`)
}
const pollLimited = await callApi(pollApi, {
  method: 'GET',
  url: pollUrl,
  headers: { host: '127.0.0.1:3000' },
  socket: { remoteAddress: '127.0.0.1' },
})
assertEqual(pollLimited.status, 429, 'the third poll is rate-limited')
assertMatch(pollLimited.headers['retry-after'], /^[1-9][0-9]*$/, 'poll 429 carries Retry-After')
assertEqual(operationCalls, 2, 'a poll 429 never reaches the operation delegate')

// Remote callers cannot submit secrets through the API, and the refusal does
// not echo the sentinel.
const liveOwner = { principal: { kind: 'owner', subject: 'alice' }, signal: new AbortController().signal }
let remotePosts = 0
const remoteApi = createAccountsApi({
  local: false,
  owner: () => liveOwner,
  read: { async inventory() { return { status: 200, body: '{"version":1}' } } },
  action: { async post() { remotePosts += 1; return { status: 200, body: '{}' } } },
})
const remoteToken = remoteApi.actionToken
response = await callApi(remoteApi, {
  method: 'POST',
  url: '/llm-cli/accounts.json',
  headers: {
    host: 'dash.example.test',
    'content-type': 'application/json',
    [ACCOUNTS_ACTION_HEADER]: remoteToken,
  },
  socket: { remoteAddress: '192.0.2.10' },
  body: JSON.stringify({
    action: 'add',
    provider: 'codex',
    requestId: UUID,
    input: { label: 'Work', apiKey: SECRET_SENTINEL },
  }),
})
assertEqual(response.status, 403, 'remote secret entry is forbidden')
assert(!response.body.includes(SECRET_SENTINEL), 'the remote refusal never echoes the API key')
assertEqual(remotePosts, 0, 'a forbidden remote action never reaches the manager')

// --- 11. Direct normalize/assert exports are usable by WP50.
const normalized = normalizeActionBody(envelope(), { limits: DEFAULT_LIMITS })
assertEqual(normalized.action, 'use', 'normalizeActionBody returns the detached body')
assert(Object.isFrozen(ACTION_SCHEMAS.use.top), 'arrays in the schema table are frozen')
assert(Object.isFrozen(ACTION_SCHEMAS.use), 'the per-action schema is frozen')

console.log('ok  accounts-api-validation.test')
