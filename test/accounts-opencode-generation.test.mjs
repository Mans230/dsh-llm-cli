/**
 * WP34 OpenCode server/store generation.
 *
 * A private-server lease must prove the exact config+data store it serves. The
 * proof travels on `server.scope` into the read adapter. A bound session whose
 * store generation is stale must be refused, a switch is denied while a store
 * is in use, a borrowed handle with no proof is read-only, and the secret body
 * is read from the raw Response so the 1 MiB cap applies.
 */
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { accountPaths } from '../src/accounts/paths.js'
import { createManagedOpencodeBridge } from '../src/command-bridge/opencode-host.js'
import { createOpencodeServerManager } from '../src/command-bridge/opencode-server.js'
import { createOpencodeAccounts } from '../src/accounts/opencode-accounts.js'

const here = dirname(fileURLToPath(import.meta.url))
const authListJson = readFileSync(join(here, 'fixtures', 'accounts', 'opencode', 'auth-list.json'), 'utf8')
const credentialsActive = JSON.parse(
  readFileSync(join(here, 'fixtures', 'accounts', 'opencode', 'credentials-active.json'), 'utf8'),
)

const ROUTE = { bin: 'opencode', binArgs: [] }
const CWD = 'C:\\work\\project'
const PASSWORD = 'wp34-server-password'
const AGENT = { id: 'wp34-dsh-agent', session: { id: 'wp34-dsh-agent', header: { cwd: CWD } } }
const root = mkdtempSync(join(tmpdir(), 'dsh-wp34-'))
const configRoot = resolve(root, 'config')
const dataA = resolve(root, 'data-a')
const dataB = resolve(root, 'data-b')
const scopeA = { configRoot, dataRoot: dataA }
const scopeB = { configRoot, dataRoot: dataB }

function storeFor(roots) {
  return accountPaths({
    provider: 'opencode',
    mode: 'legacy',
    env: {},
    platform: process.platform,
    homeDir: root,
    paths: roots,
  })
}

const storeA = storeFor(scopeA)
const storeB = storeFor(scopeB)
assert(storeA.scopeKey !== storeB.scopeKey, 'the data root is part of the store key')

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

async function assertRejects(fn, pattern) {
  let error
  try {
    await fn()
  } catch (caught) {
    error = caught
  }
  assert(error !== undefined, 'call rejects')
  if (pattern !== undefined) assertMatch(error.message, pattern, 'the rejection explains why')
  return error
}

class FakeChild extends EventEmitter {
  constructor(pid = 1000) {
    super()
    this.pid = pid
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.exitCode = null
    this.killed = false
  }

  kill() {
    this.killed = true
    this.finish(0)
  }

  finish(code = 0) {
    if (this.exitCode !== null) return
    this.exitCode = code
    this.emit('exit', code, null)
    this.emit('close', code, null)
  }
}

function okResponse(payload, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() { return payload },
  }
}

function fetchFor(payload = { availableCommands: [{ name: 'status' }] }) {
  const calls = []
  return {
    calls,
    async fetch(url, options = {}) {
      calls.push({ url: String(url), options })
      return okResponse(payload)
    },
  }
}

function scriptedSpawn() {
  const spawns = []
  const spawnProcess = (route, args, options) => {
    const child = new FakeChild(1000 + spawns.length)
    spawns.push({ route, args, options, child })
    const port = 33211 + spawns.length - 1
    setTimeout(() => {
      child.stdout.write(`server listening on http://127.0.0.1:${port}\n`)
      child.stdout.write(`server password ${PASSWORD}\n`)
    }, 0)
    return child
  }
  return { spawnProcess, spawns }
}

function managerFor({ scope, fetch: fetchImpl } = {}) {
  const { spawnProcess, spawns } = scriptedSpawn()
  let nextPort = 33211
  const manager = createOpencodeServerManager({
    route: ROUTE,
    env: {},
    platform: process.platform,
    homeDir: root,
    scope,
    startupTimeoutMs: 500,
    maxAttempts: 1,
    allocatePort: async () => nextPort++,
    fetch: fetchImpl ?? fetchFor().fetch,
    spawnProcess,
  })
  return { manager, spawns }
}

function memorySessions() {
  const refs = new Map()
  return {
    get(dshSessionId, provider) { return refs.get(`${dshSessionId}\0${provider}`) },
    set(ref) { refs.set(`${ref.dshSessionId}\0${ref.provider}`, ref) },
  }
}

function liveCatalog() {
  return {
    provider: 'opencode',
    commands: [{ name: 'status', execution: 'protocol' }],
    version: '2.4.2',
  }
}

function streamResponse(chunks, headers) {
  let index = 0
  const encoder = new TextEncoder()
  let cancelled = false
  return {
    ok: true,
    status: 200,
    headers: headers ?? { get: () => null },
    body: {
      getReader: () => ({
        read() {
          if (cancelled || index >= chunks.length) return Promise.resolve({ done: true })
          const value = encoder.encode(chunks[index])
          index += 1
          return Promise.resolve({ done: false, value })
        },
        releaseLock() {},
        cancel() { cancelled = true; return Promise.resolve() },
      }),
    },
  }
}

function activeRows(result) {
  return result.accounts.filter((row) => row.active === true)
}

const OPTS = {
  runCapture: async () => ({ code: 0, stdout: authListJson, stderr: '' }),
  route: ROUTE,
  env: {},
  timeoutMs: 200,
}

// 1. Manager leases carry the verified roots and derive a scope key over both
// roots. The same cwd with a different data root is a different server.
{
  const { manager, spawns } = managerFor({ scope: scopeA })
  try {
    const first = await manager.acquire({ profileKey: 'profile-a', cwd: CWD })
    assertEqual(first.scope.configRoot, scopeA.configRoot, 'the lease exposes the config root')
    assertEqual(first.scope.dataRoot, scopeA.dataRoot, 'the lease exposes the data root')
    assertEqual(first.scopeKey, storeA.scopeKey, 'the lease key is the WP08 config+data digest')
    assertEqual(first.scopeVerified, true, 'a manager lease is verified')

    const second = await manager.acquire({
      profileKey: 'profile-a',
      cwd: CWD,
      scope: scopeB,
    })
    assertEqual(second.scope.dataRoot, scopeB.dataRoot, 'a second scope uses its own data root')
    assertEqual(second.scopeKey, storeB.scopeKey, 'the second lease has a different scope key')
    assert(first.baseUrl !== second.baseUrl || first.port !== second.port, 'different stores never share one server')
    assertEqual(spawns.length, 2, 'the same cwd on another data root starts a second server')

    await first.release()
    await second.release()
  } finally {
    await manager.dispose()
  }
}

// 2. The host forwards the scope and a bound generation into the manager, and
// the verified roots reach the catalog loader as `server.scope`.
{
  const { manager } = managerFor({ scope: scopeA })
  let captured
  const host = createManagedOpencodeBridge({
    manager,
    sessions: memorySessions(),
    cwd: CWD,
    version: '2.4.2',
    loadCatalog: async (provider, signal, context) => {
      captured = context
      return liveCatalog()
    },
  })
  try {
    await host.loadCatalog('opencode', undefined, { agent: AGENT, cwd: CWD })
    assertEqual(captured.server.scope.configRoot, scopeA.configRoot, 'server.scope carries the config root')
    assertEqual(captured.server.scope.dataRoot, scopeA.dataRoot, 'server.scope carries the data root')
    assertEqual(captured.server.scopeKey, storeA.scopeKey, 'server.scope carries the digest')
    assertEqual(captured.server.scopeVerified, true, 'the host marks a proven lease verified')
  } finally {
    await host.dispose()
  }
}

// 3. A bound generation is passed per operation; a fake manager sees the exact
// value, and the host invalidates through the same scope.
{
  const acquired = []
  const invalidated = []
  const fake = {
    async acquire(input) {
      acquired.push(input)
      return {
        baseUrl: 'http://127.0.0.1:33212',
        port: 33212,
        password: PASSWORD,
        owned: false,
        scope: { ...scopeA, scopeKey: storeA.scopeKey },
        scopeKey: storeA.scopeKey,
        scopeVerified: true,
        async release() {},
      }
    },
    async invalidate(scope) {
      invalidated.push(scope)
      return { generation: 2 }
    },
    async dispose() {},
  }
  const host = createManagedOpencodeBridge({
    manager: fake,
    scope: scopeA,
    sessions: memorySessions(),
    cwd: CWD,
    version: '2.4.2',
    loadCatalog: async () => liveCatalog(),
  })
  try {
    await host.loadCatalog('opencode', undefined, {
      agent: AGENT,
      cwd: CWD,
      binding: { generation: 3 },
    })
    assertEqual(acquired.length, 1, 'one lease was acquired')
    assertEqual(acquired[0].generation, 3, 'the bound generation reaches the manager')
    assertEqual(acquired[0].scope.dataRoot, scopeA.dataRoot, 'the host resolved the same scope')
    await host.invalidate(scopeA)
    assertEqual(invalidated.length, 1, 'the host delegates invalidation')
  } finally {
    await host.dispose()
  }
}

// 4. A borrowed handle with no scope proof is read-only: the adapter never
// dials the secret endpoint. Explicit borrowed roots are verified and usable.
{
  let captured
  const borrowed = { baseUrl: 'http://127.0.0.1:33213', password: PASSWORD }
  const host = createManagedOpencodeBridge({
    manager: undefined,
    server: borrowed,
    sessions: memorySessions(),
    cwd: CWD,
    version: '2.4.2',
    loadCatalog: async (provider, signal, context) => {
      captured = context
      return liveCatalog()
    },
  })
  try {
    await host.loadCatalog('opencode', undefined, { agent: AGENT, cwd: CWD })
    assertEqual(captured.server.scopeVerified, false, 'an unknown borrowed scope is not verified')
    assert(!Object.hasOwn(captured.server, 'scope'), 'a borrowed handle gets no invented scope')

    let fetches = 0
    const adapter = createOpencodeAccounts({
      ...OPTS,
      fetch: async () => {
        fetches += 1
        return okResponse(clone(credentialsActive))
      },
      server: captured.server,
    })
    const result = await adapter.listAccounts({ route: ROUTE, scopeKey: storeA.scopeKey })
    assertEqual(fetches, 0, 'an unproven borrowed handle is never dialled')
    assertEqual(result.status, 'ok', 'the CLI rows still list')
    assertEqual(activeRows(result).length, 0, 'read-only means no active flags')
  } finally {
    await host.dispose()
  }

  let capturedVerified
  const provenBorrowed = {
    baseUrl: 'http://127.0.0.1:33214',
    password: PASSWORD,
    scope: { ...scopeA, scopeKey: storeA.scopeKey },
  }
  const verifiedHost = createManagedOpencodeBridge({
    manager: undefined,
    server: provenBorrowed,
    sessions: memorySessions(),
    cwd: CWD,
    version: '2.4.2',
    loadCatalog: async (provider, signal, context) => {
      capturedVerified = context
      return liveCatalog()
    },
  })
  try {
    await verifiedHost.loadCatalog('opencode', undefined, { agent: AGENT, cwd: CWD })
    assertEqual(capturedVerified.server.scopeVerified, true, 'an explicit borrowed scope is verified')
    let fetches = 0
    const adapter = createOpencodeAccounts({
      ...OPTS,
      fetch: async () => {
        fetches += 1
        return okResponse(clone(credentialsActive))
      },
      server: capturedVerified.server,
    })
    const result = await adapter.listAccounts({ route: ROUTE, scopeKey: storeA.scopeKey })
    assertEqual(fetches, 1, 'a proven borrowed handle is read')
    assertEqual(activeRows(result).length, 2, 'the active flags are filled from the same store')
  } finally {
    await verifiedHost.dispose()
  }
}

// 5. A server lease for another data root never marks this store active.
{
  let fetches = 0
  const adapter = createOpencodeAccounts({
    ...OPTS,
    fetch: async () => {
      fetches += 1
      return okResponse(clone(credentialsActive))
    },
    server: {
      baseUrl: 'http://127.0.0.1:33215',
      password: PASSWORD,
      scope: { ...scopeB, scopeKey: storeB.scopeKey },
    },
  })
  const result = await adapter.listAccounts({ route: ROUTE, scopeKey: storeA.scopeKey })
  assertEqual(fetches, 0, 'a mismatched external store is never dialled')
  assertEqual(activeRows(result).length, 0, 'no row from another store is active')
  assertMatch(result.warnings[0], /CONFLICT/, 'the mismatch is reported as a conflict')
}

// 6. The secret body is capped from the raw Response, not a pre-parsed object.
{
  const oversized = 'x'.repeat(1024 * 1024 + 1)
  const adapter = createOpencodeAccounts({
    ...OPTS,
    fetch: async () => streamResponse([oversized]),
    server: {
      baseUrl: 'http://127.0.0.1:33216',
      password: PASSWORD,
      scope: { ...scopeA, scopeKey: storeA.scopeKey },
    },
  })
  const result = await adapter.listAccounts({ route: ROUTE, scopeKey: storeA.scopeKey })
  assertEqual(result.status, 'ok', 'a capped body keeps the CLI rows')
  assertMatch(result.warnings[0], /PAYLOAD_TOO_LARGE/, 'the raw body over 1 MiB is refused')
  assertEqual(activeRows(result).length, 0, 'no active flag survives an oversized body')
}

// 7. Switching is denied while a store use is live; after release the
// generation advances and a stale bound generation is refused on resume.
{
  const { manager } = managerFor({ scope: scopeA })
  try {
    const lease = await manager.acquire({
      profileKey: 'profile-a',
      cwd: CWD,
      generation: 0,
    })
    const denied = await assertRejects(
      () => manager.invalidate(scopeA),
      /in use|in-flight|active/i,
    )
    assertEqual(denied.code, 'CONFLICT', 'an in-flight switch is a conflict')

    await lease.release()
    const switched = await manager.invalidate(scopeA)
    assertEqual(switched.generation, 1, 'the store generation advances after the switch')
    assertEqual(manager.generationOf(scopeA), 1, 'the manager reports the new generation')

    const stale = await assertRejects(
      () => manager.acquire({ profileKey: 'profile-a', cwd: CWD, generation: 0 }),
      /generation|stale/i,
    )
    assertEqual(stale.code, 'CONFLICT', 'a stale bound generation is refused')

    const fresh = await manager.acquire({
      profileKey: 'profile-a',
      cwd: CWD,
      generation: 1,
    })
    assertEqual(fresh.generation, 1, 'a current bound generation resumes')
    await fresh.release()
  } finally {
    await manager.dispose()
  }
}

// 8. The existing owner lifecycle is untouched: two leases on the same proven
// store share one server, and the last release closes it.
{
  const { manager, spawns } = managerFor({ scope: scopeA })
  try {
    const first = await manager.acquire({ profileKey: 'profile-a', cwd: CWD })
    const second = await manager.acquire({ profileKey: 'profile-a', cwd: CWD })
    assertEqual(spawns.length, 1, 'the same proven store shares one server')
    await first.release()
    assertEqual(spawns[0].child.killed, false, 'one live lease keeps the server open')
    await second.release()
    assertEqual(spawns[0].child.killed, true, 'the last release closes the owned server')
  } finally {
    await manager.dispose()
  }
}

console.log('accounts opencode generation PASS')
