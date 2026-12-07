/**
 * WP16 OpenCode read transport.
 *
 * Pins the read-only adapter to the real transport boundary:
 *   - the CLI `auth list` JSON rows remain the base of every response;
 *   - only an authenticated lease proven to serve the same config+data store
 *     may supply the `active` flag;
 *   - the secret-bearing `GET /api/credential` body is projected immediately,
 *     bounded by a 1 MiB cap and the same deadline/abort as the request;
 *   - an abort-only-ignoring capture still stops at the caller's abort, not at
 *     the wall-clock deadline;
 *   - a failed/mis-scoped server never removes or mislabels CLI rows.
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { createOpencodeAccounts } from '../src/accounts/opencode-accounts.js'
import { accountPaths } from '../src/accounts/paths.js'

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
const CAP = 1024 * 1024

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function noSecrets(value, message) {
  const text = JSON.stringify(value)
  for (const marker of SECRET_MARKERS) {
    assert(!text.includes(marker), `${message}: ${marker} must not cross the adapter boundary`)
  }
}

function fakeRunner(source, calls = []) {
  const run = async (route, args, options = {}) => {
    calls.push({ route, args: [...args], options })
    if (source === 'hang') {
      return await new Promise((_, reject) => {
        const abort = () => reject(Object.assign(new Error('child killed'), { name: 'AbortError' }))
        if (options.signal?.aborted) abort()
        else options.signal?.addEventListener('abort', abort, { once: true })
      })
    }
    if (source instanceof Error) throw source
    if (typeof source === 'function') return source(route, args, options)
    if (typeof source === 'object' && source !== null) return source
    return { code: 0, stdout: String(source), stderr: '' }
  }
  return { run, calls }
}

function byCredentialId(result, credentialId) {
  return result.accounts.find((row) => row.credentialId === credentialId)
}

function activeRows(result) {
  return result.accounts.filter((row) => row.active === true)
}

const homeDir = resolve(process.cwd(), 'wp16-fixtures-home')
function storeScope(roots) {
  return accountPaths({
    provider: 'opencode',
    mode: 'legacy',
    env: {},
    platform: process.platform,
    homeDir,
    paths: roots,
  })
}

const rootA = {
  configRoot: resolve(process.cwd(), 'wp16-store-a-config'),
  dataRoot: resolve(process.cwd(), 'wp16-store-a-data'),
}
const rootB = {
  // Same config root, different data root: the data root is part of the store.
  configRoot: rootA.configRoot,
  dataRoot: resolve(process.cwd(), 'wp16-store-b-data'),
}
const storeA = storeScope(rootA)
const storeB = storeScope(rootB)
assert(storeA.scopeKey !== storeB.scopeKey, 'differing data roots produce differing store keys')

function jsonResponse(payload, { status = 200, ok = status < 400 } = {}) {
  return {
    ok,
    status,
    headers: { get: () => null },
    json: async () => payload,
  }
}

/** A body that yields encoded chunks and can be cancelled/released. */
function streamResponse(chunks, { headers } = {}) {
  let index = 0
  const encoder = new TextEncoder()
  let cancelled = false
  const reader = {
    read() {
      if (cancelled || index >= chunks.length) return Promise.resolve({ done: true })
      const value = encoder.encode(chunks[index])
      index += 1
      return Promise.resolve({ done: false, value })
    },
    releaseLock() {},
    cancel() {
      cancelled = true
      return Promise.resolve()
    },
  }
  return {
    ok: true,
    status: 200,
    headers: headers ?? { get: () => null },
    body: { getReader: () => reader },
  }
}

function stalledResponse() {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: () => new Promise(() => {}),
        releaseLock() {},
        cancel() {
          return Promise.resolve()
        },
      }),
    },
  }
}

// 1. Getter traps: only `id`/`active` are read; the secret body never escapes.
{
  const tuple = clone(credentialsActive)
  const touched = []
  for (const entry of tuple.data) {
    for (const field of ['value', 'refresh', 'access', 'key', 'token', 'metadata']) {
      if (!Object.hasOwn(entry, field)) continue
      Object.defineProperty(entry, field, {
        enumerable: true,
        configurable: true,
        get() {
          touched.push(`${entry.id}:${field}`)
          throw new Error('a secret-bearing field was read')
        },
      })
    }
  }
  const calls = []
  const fetchCalls = []
  const adapter = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson, calls).run,
    fetch: async (url, options) => {
      fetchCalls.push({ url, options })
      return jsonResponse(tuple)
    },
    route: ROUTE,
    env: {},
    server: { baseUrl: 'http://127.0.0.1:4601', password: 'server-password' },
    scopeKey: storeA.scopeKey,
  })

  const result = await adapter.listAccounts({ route: ROUTE, scopeKey: storeA.scopeKey })
  assertEqual(result.status, 'ok', 'the CLI rows still list')
  assertEqual(result.accounts.length, 6, 'the CLI rows are the base')
  assertEqual(calls.length, 1, 'one auth list capture serves the list')
  assertEqual(fetchCalls.length, 1, 'one authenticated credential read fills active flags')
  assertEqual(
    fetchCalls[0].url,
    'http://127.0.0.1:4601/api/credential',
    'the fixed credential route is used',
  )
  assertEqual(fetchCalls[0].options.method, 'GET', 'the active read is a GET')
  assertEqual(fetchCalls[0].options.redirect, 'error', 'redirects are refused')
  assertEqual(fetchCalls[0].options.credentials, 'omit', 'ambient credentials are not sent')
  assertEqual(fetchCalls[0].options.cache, 'no-store', 'the secret body is not cached by fetch')
  assertEqual(
    fetchCalls[0].options.headers.authorization,
    `Basic ${Buffer.from('opencode:server-password').toString('base64')}`,
    'the private server is authenticated in memory',
  )
  assertEqual(touched.length, 0, 'no value/refresh/access/key/token/metadata getter is read')
  noSecrets(result, 'the projected integration result')

  // Duplicate labels are matched by credential id, never by label.
  const firstWork = byCredentialId(result, 'cred_openai_4')
  const secondWork = byCredentialId(result, 'cred_openai_3')
  assertEqual(firstWork.label, 'Work', 'the first duplicate label survives')
  assertEqual(secondWork.label, 'Work', 'the second duplicate label survives')
  assertEqual(firstWork.active, false, 'the inactive duplicate stays inactive')
  assertEqual(secondWork.active, true, 'the active duplicate is matched by id')
  assertEqual(firstWork.selected, false, 'an inactive duplicate is not selected')
  assertEqual(secondWork.selected, true, 'the active duplicate is selected')
  assertEqual(byCredentialId(result, 'cred_zai_1').active, true, 'active flags cross integrations')
  const envRow = result.accounts.find((row) => row.authType === 'env')
  assert(!Object.hasOwn(envRow, 'active'), 'an environment connection has no credential active flag')
}

// 2. The credential body is hard-capped at 1 MiB, with or without Content-Length.
{
  const oversized = 'x'.repeat(CAP + 1)

  const lengthAdapter = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(oversized.length) : null) },
      text: async () => oversized,
    }),
    route: ROUTE,
    env: {},
    server: { baseUrl: 'http://127.0.0.1:4602', password: 'pw' },
  })
  const byLength = await lengthAdapter.listAccounts({ route: ROUTE })
  assertEqual(byLength.status, 'ok', 'a capped body keeps the CLI rows')
  assertEqual(byLength.warnings.length, 1, 'the cap is a warning')
  assertMatch(byLength.warnings[0], /PAYLOAD_TOO_LARGE/, 'a declared oversized body is refused')
  assertEqual(activeRows(byLength).length, 0, 'no active flag is guessed from an oversized body')

  let textCalls = 0
  const textAdapter = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => {
        textCalls += 1
        return oversized
      },
    }),
    route: ROUTE,
    env: {},
    server: { baseUrl: 'http://127.0.0.1:4603', password: 'pw' },
  })
  const byText = await textAdapter.listAccounts({ route: ROUTE })
  assertEqual(textCalls, 1, 'the fallback text read runs once')
  assertEqual(byText.status, 'ok', 'the text cap keeps the CLI rows')
  assertMatch(byText.warnings[0], /PAYLOAD_TOO_LARGE/, 'an oversized text body is refused')
  assertEqual(activeRows(byText).length, 0, 'no active flag comes from an oversized text body')

  const streamAdapter = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => streamResponse(['a'.repeat(CAP / 2), 'b'.repeat(CAP / 2), 'c'.repeat(2)]),
    route: ROUTE,
    env: {},
    server: { baseUrl: 'http://127.0.0.1:4604', password: 'pw' },
  })
  const startedAt = Date.now()
  const byStream = await streamAdapter.listAccounts({ route: ROUTE })
  assertEqual(byStream.status, 'ok', 'a capped stream keeps the CLI rows')
  assertMatch(byStream.warnings[0], /PAYLOAD_TOO_LARGE/, 'a stream over the cap is refused')
  assertEqual(activeRows(byStream).length, 0, 'no active flag comes from an oversized stream')
  assert(Date.now() - startedAt < 1_000, 'the stream cap does not hang')
}

// 3. A server that sends headers then stalls the body stays bounded by timeout
// and by caller abort.
{
  const timeoutAdapter = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => stalledResponse(),
    route: ROUTE,
    env: {},
    timeoutMs: 25,
    server: { baseUrl: 'http://127.0.0.1:4605', password: 'pw' },
  })
  const startedAt = Date.now()
  const timedOut = await timeoutAdapter.listAccounts({ route: ROUTE })
  assertEqual(timedOut.status, 'ok', 'a stalled body keeps the CLI rows')
  assertMatch(timedOut.warnings[0], /TIMEOUT/, 'a stalled body reports TIMEOUT')
  assertEqual(activeRows(timedOut).length, 0, 'a stalled body leaves active unknown')
  assert(Date.now() - startedAt < 1_000, 'a stalled body does not hang the list')

  const controller = new AbortController()
  const abortAdapter = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => stalledResponse(),
    route: ROUTE,
    env: {},
    timeoutMs: 5_000,
    server: { baseUrl: 'http://127.0.0.1:4606', password: 'pw' },
  })
  const pending = abortAdapter.listAccounts({ route: ROUTE, signal: controller.signal })
  await delay(5)
  controller.abort()
  const abortedAt = Date.now()
  const aborted = await pending
  assertEqual(aborted.code, 'CANCELLED', 'an abort during a stalled body is CANCELLED')
  assert(Date.now() - abortedAt < 500, 'an abort does not wait for the 5 s deadline')
}

// 4. Store scope: matching config+data roots may fill active; a mismatch (even
// when only the data root differs) must not mark anything active.
{
  let calls = 0
  const matching = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => {
      calls += 1
      return jsonResponse(clone(credentialsActive))
    },
    route: ROUTE,
    env: {},
    server: {
      baseUrl: 'http://127.0.0.1:4607',
      password: 'pw',
      scope: { configRoot: storeA.paths.configRoot, dataRoot: storeA.paths.dataRoot },
    },
  })
  const matched = await matching.listAccounts({ route: ROUTE, scopeKey: storeA.scopeKey })
  assertEqual(calls, 1, 'a same-store lease is read')
  assertEqual(byCredentialId(matched, 'cred_openai_3').active, true, 'a matching store fills active')

  let mismatchedCalls = 0
  const mismatched = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => {
      mismatchedCalls += 1
      return jsonResponse(clone(credentialsActive))
    },
    route: ROUTE,
    env: {},
    server: {
      baseUrl: 'http://127.0.0.1:4608',
      password: 'pw',
      scope: { configRoot: storeB.paths.configRoot, dataRoot: storeB.paths.dataRoot },
    },
  })
  const mismatch = await mismatched.listAccounts({ route: ROUTE, scopeKey: storeA.scopeKey })
  assertEqual(mismatchedCalls, 0, 'a mismatched lease is never dialled')
  assertEqual(mismatch.status, 'ok', 'a scope mismatch keeps the CLI rows')
  assertEqual(mismatch.accounts.length, 6, 'all CLI rows survive a scope mismatch')
  assertMatch(mismatch.warnings[0], /CONFLICT/, 'a wrong-profile lease is reported as CONFLICT')
  assertEqual(activeRows(mismatch).length, 0, 'no wrong-profile row is marked active')
  for (const row of mismatch.accounts) {
    assert(!Object.hasOwn(row, 'active'), 'a scope mismatch leaves active unknown')
  }

  // A bare scopeKey from the lease is enough proof and is compared exactly.
  const byKey = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => jsonResponse(clone(credentialsActive)),
    route: ROUTE,
    env: {},
    server: { baseUrl: 'http://127.0.0.1:4609', password: 'pw', scopeKey: storeA.scopeKey },
  })
  const keyed = await byKey.listAccounts({ route: ROUTE, scopeKey: storeA.scopeKey })
  assertEqual(byCredentialId(keyed, 'cred_openai_3').active, true, 'an exact scopeKey match fills active')

  const otherKey = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => {
      throw new Error('a mismatched scopeKey must not be dialled')
    },
    route: ROUTE,
    env: {},
    server: { baseUrl: 'http://127.0.0.1:4610', password: 'pw', scopeKey: storeB.scopeKey },
  })
  const keyMismatch = await otherKey.listAccounts({ route: ROUTE, scopeKey: storeA.scopeKey })
  assertMatch(keyMismatch.warnings[0], /CONFLICT/, 'a different scopeKey is a store mismatch')
  assertEqual(activeRows(keyMismatch).length, 0, 'a different scopeKey never marks a row active')
}

// 5. The projected active map is cached per physical store, not globally.
{
  let calls = 0
  const adapter = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => {
      calls += 1
      return jsonResponse(clone(credentialsActive))
    },
    route: ROUTE,
    env: {},
    server: { baseUrl: 'http://127.0.0.1:4611', password: 'pw' },
  })
  await adapter.listAccounts({ route: ROUTE, scopeKey: 'store-a' })
  assertEqual(calls, 1, 'the first store reads the active map once')
  await adapter.listAccounts({ route: ROUTE, scopeKey: 'store-a' })
  assertEqual(calls, 1, 'the same store reuses the projected map')
  await adapter.listAccounts({ route: ROUTE, scopeKey: 'store-b' })
  assertEqual(calls, 2, 'a different store cannot reuse another store map')
}

// 6. Authentication, 401/403 and endpoint hygiene: rows are never discarded.
{
  for (const status of [401, 403]) {
    let calls = 0
    const adapter = createOpencodeAccounts({
      runCapture: fakeRunner(authListJson).run,
      fetch: async () => {
        calls += 1
        return jsonResponse({ error: 'no' }, { status, ok: false })
      },
      route: ROUTE,
      env: {},
      server: { baseUrl: `http://127.0.0.1:${4612 + status}`, password: 'pw' },
    })
    const result = await adapter.listAccounts({ route: ROUTE })
    assertEqual(calls, 1, `HTTP ${status} is a real authenticated read`)
    assertEqual(result.status, 'ok', `HTTP ${status} keeps the CLI rows`)
    assertEqual(result.accounts.length, 6, `HTTP ${status} returns every CLI row`)
    assertMatch(result.warnings[0], /AUTH_FAILED/, `HTTP ${status} is AUTH_FAILED`)
    assertEqual(activeRows(result).length, 0, `HTTP ${status} cannot mark a row active`)
  }

  let unauthenticatedCalls = 0
  const bare = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => {
      unauthenticatedCalls += 1
      return jsonResponse(clone(credentialsActive))
    },
    route: ROUTE,
    env: {},
    server: { baseUrl: 'http://127.0.0.1:4615' },
  })
  const bareResult = await bare.listAccounts({ route: ROUTE })
  assertEqual(unauthenticatedCalls, 0, 'an unauthenticated lease is never dialled')
  assertMatch(bareResult.warnings[0], /AUTH_FAILED/, 'a missing lease credential is AUTH_FAILED')
  assertEqual(activeRows(bareResult).length, 0, 'an unauthenticated lease cannot mark active')

  let remoteCalls = 0
  const remote = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    fetch: async () => {
      remoteCalls += 1
      return jsonResponse(clone(credentialsActive))
    },
    route: ROUTE,
    env: {},
    server: { baseUrl: 'http://example.com:4444', password: 'pw' },
  })
  const remoteResult = await remote.listAccounts({ route: ROUTE })
  assertEqual(remoteCalls, 0, 'a non-loopback server URL is never dialled')
  assertMatch(remoteResult.warnings[0], /INVALID_INPUT/, 'a non-loopback server URL is refused')
  assertEqual(remoteResult.accounts.length, 6, 'the CLI rows survive an unusable server URL')
}

// 7. Without a server the CLI rows have no active flag and no invented selection.
{
  const adapter = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson).run,
    route: ROUTE,
    env: {},
  })
  const result = await adapter.listAccounts({ route: ROUTE })
  assertEqual(result.status, 'ok', 'the CLI-only list succeeds')
  for (const row of result.accounts) {
    assert(!Object.hasOwn(row, 'active'), 'no server means no active flag')
    assertEqual(row.selected, false, 'no server means no invented selection')
  }
}

// 8. A capture that ignores its child signal still stops at caller abort.
{
  const controller = new AbortController()
  const adapter = createOpencodeAccounts({
    runCapture: async () => await new Promise(() => {}),
    route: ROUTE,
    env: {},
    timeoutMs: 5_000,
  })
  const startedAt = Date.now()
  const pending = adapter.listAccounts({ route: ROUTE, signal: controller.signal })
  await delay(5)
  controller.abort()
  const result = await pending
  const elapsed = Date.now() - startedAt
  assertEqual(result.code, 'CANCELLED', 'an abort-ignoring capture is CANCELLED')
  assert(elapsed < 500, 'an abort-ignoring capture does not wait for the 5 s deadline')

  const preAborted = new AbortController()
  preAborted.abort()
  const calls = []
  const noSpawn = createOpencodeAccounts({
    runCapture: fakeRunner(authListJson, calls).run,
    route: ROUTE,
    env: {},
  })
  const pre = await noSpawn.listAccounts({ route: ROUTE, signal: preAborted.signal })
  assertEqual(pre.code, 'CANCELLED', 'a pre-aborted list is CANCELLED')
  assertEqual(calls.length, 0, 'a pre-aborted list never spawns the CLI')
}

console.log('accounts opencode integration PASS')
