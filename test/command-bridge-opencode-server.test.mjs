/**
 * OpenCode private-server lifecycle and managed fallback.
 *
 * The manager tests use fake children and an injected fetch, so no real CLI or
 * network server starts. The host tests use a fake catalog loader and fake
 * manager where the behavior under test is fallback/disposal, not HTTP.
 */
import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createOpencodeServerManager,
} from '../src/command-bridge/opencode-server.js'
import {
  createManagedOpencodeBridge,
} from '../src/command-bridge/opencode-host.js'
import { createCommandBridge } from '../src/command-bridge/bridge.js'

const ROUTE = { bin: 'opencode', binArgs: [] }
const CWD = 'C:\\work\\project'
const PASSWORD = 'secret-server-password-123'

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function basicAuth(password) {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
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

function fetchFor({ password = PASSWORD, payload = { availableCommands: [{ name: 'status' }] }, status } = {}) {
  const calls = []
  const fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    if (status !== undefined) return okResponse(undefined, status)
    if (options.headers?.authorization !== basicAuth(password)) {
      return okResponse(undefined, 401)
    }
    return okResponse(payload)
  }
  return { fetch, calls }
}

async function writeChunks(child, chunks, stream = 'stdout') {
  for (const chunk of chunks) {
    child[stream].write(chunk)
    await delay(2)
  }
}

function scriptedSpawn(script) {
  const spawns = []
  const spawnProcess = (route, args, options) => {
    const child = new FakeChild(1000 + spawns.length)
    spawns.push({ route, args, options, child })
    setTimeout(() => { void script(child, spawns.length - 1) }, 0)
    return child
  }
  return { spawnProcess, spawns }
}

function readyScript({ password = PASSWORD, port = 32123, order = 'url-first', chunks } = {}) {
  const urlLine = `server listening on http://127.0.0.1:${port}\n`
  const passwordLine = `server password ${password}\n`
  const lines = order === 'password-first'
    ? [passwordLine, urlLine]
    : [urlLine, passwordLine]
  return async (child) => {
    if (Array.isArray(chunks)) {
      await writeChunks(child, chunks)
      return
    }
    // Split inside both tokens so the parser must buffer chunks, not lines.
    const text = lines.join('')
    const middle = Math.floor(text.length / 2)
    await writeChunks(child, [text.slice(0, middle), text.slice(middle)])
  }
}

function managerFor(script, overrides = {}) {
  const allocated = []
  let nextPort = 32123
  return createOpencodeServerManager({
    route: ROUTE,
    env: {},
    startupTimeoutMs: 500,
    maxAttempts: 3,
    allocatePort: async () => {
      const port = overrides.ports?.[allocated.length] ?? nextPort++
      allocated.push(port)
      return port
    },
    ...(overrides.fetch === undefined ? fetchFor() : { fetch: overrides.fetch }),
    ...script,
    ...overrides.extra,
  })
}

/* -------------------------------------------------------------------------- *
 * Startup grammar and credentials
 * -------------------------------------------------------------------------- */

for (const order of ['url-first', 'password-first']) {
  test(`startup lines split across chunks in ${order} order become ready`, async () => {
    const { fetch, calls } = fetchFor()
    const { spawnProcess, spawns } = scriptedSpawn(readyScript({ order, port: 32123 }))
    const manager = managerFor({ spawnProcess }, { fetch })
    try {
      const lease = await manager.acquire({ profileKey: 'profile-a', cwd: CWD })
      assert.equal(lease.baseUrl, 'http://127.0.0.1:32123')
      assert.equal(lease.port, 32123)
      assert.equal(lease.password, PASSWORD)
      assert.equal(lease.owned, true, 'a manager-created server is owned')
      assert.equal(spawns.length, 1)
      assert.deepEqual(spawns[0].args, ['serve', '--hostname', '127.0.0.1', '--port', '32123'])
      assert.equal(spawns[0].options.cwd, CWD)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].options.headers.authorization, basicAuth(PASSWORD))
      assert.match(calls[0].url, /\/api\/command\?location%5Bdirectory%5D=/)
      assert.match(decodeURIComponent(calls[0].url), /location\[directory\]=C:\\work\\project/)
      await lease.release()
      assert.equal(spawns[0].child.killed, true, 'the last lease closes the owned server')
    } finally {
      await manager.dispose()
    }
  })
}

test('an empty command list bootstraps a DSH-scoped session before readiness', async () => {
  const calls = []
  let gets = 0
  const fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    if (options.method === 'POST') return okResponse({ id: 'ses_boot' })
    gets += 1
    return okResponse(gets === 1
      ? { availableCommands: [] }
      : { availableCommands: [{ name: 'status' }] })
  }
  const { spawnProcess } = scriptedSpawn(readyScript({ port: 32125 }))
  const manager = managerFor({ spawnProcess }, { fetch })
  try {
    const lease = await manager.acquire({
      profileKey: 'bootstrap',
      cwd: CWD,
      dshSessionId: 'dsh-session-bootstrap',
    })
    assert.equal(lease.owned, true)
    const bootstrap = calls.find((call) => call.options.method === 'POST')
    assert(bootstrap !== undefined, 'an empty catalog bootstraps a session')
    assert.equal(bootstrap.url, 'http://127.0.0.1:32125/api/session')
    const body = JSON.parse(bootstrap.options.body)
    assert.match(body.title, /dsh-session-bootstrap/, 'the bootstrap session is scoped to the DSH session')
    assert.equal(body.location.directory, CWD)
    assert.equal(gets, 2, 'the command list is read again after bootstrap')
    await lease.release()
  } finally {
    await manager.dispose()
  }
})

test('same-key concurrent acquires single-flight and share one child', async () => {
  const { fetch } = fetchFor()
  const { spawnProcess, spawns } = scriptedSpawn(async (child) => {
    await delay(20)
    await readyScript({ port: 32124 })(child)
  })
  const manager = managerFor({ spawnProcess }, { fetch })
  try {
    const [left, right] = await Promise.all([
      manager.acquire({ profileKey: 'same', cwd: CWD }),
      manager.acquire({ profileKey: 'same', cwd: CWD }),
    ])
    assert.equal(spawns.length, 1, 'one startup serves concurrent same-key callers')
    assert.equal(left.baseUrl, right.baseUrl)
    assert.equal(left.port, right.port)
    await Promise.all([left.release(), right.release()])
    assert.equal(spawns[0].child.killed, true)
  } finally {
    await manager.dispose()
  }
})

test('different cwd or profile keys never share a server', async () => {
  let port = 32130
  const { fetch } = fetchFor()
  const { spawnProcess, spawns } = scriptedSpawn(async (child) => {
    port += 1
    await readyScript({ port })(child)
  })
  const manager = managerFor({ spawnProcess }, { fetch })
  try {
    const [a, b, c] = await Promise.all([
      manager.acquire({ profileKey: 'profile-a', cwd: 'C:\\work\\one' }),
      manager.acquire({ profileKey: 'profile-a', cwd: 'C:\\work\\two' }),
      manager.acquire({ profileKey: 'profile-b', cwd: 'C:\\work\\one' }),
    ])
    assert.equal(spawns.length, 3, 'each identity starts its own server')
    assert.equal(new Set([a.baseUrl, b.baseUrl, c.baseUrl]).size, 3)
    await Promise.all([a.release(), b.release(), c.release()])
  } finally {
    await manager.dispose()
  }
})

/* -------------------------------------------------------------------------- *
 * Configured handle ownership
 * -------------------------------------------------------------------------- */

test('a borrowed configured handle is reused and never closed', async () => {
  let closed = 0
  const handle = {
    baseUrl: 'http://127.0.0.1:32200',
    password: 'borrowed',
    async close() { closed += 1 },
  }
  let spawns = 0
  const manager = managerFor({
    spawnProcess: () => {
      spawns += 1
      throw new Error('must not spawn')
    },
  })
  try {
    const [left, right] = await Promise.all([
      manager.acquire({ server: handle }),
      manager.acquire({ server: handle }),
    ])
    assert.equal(spawns, 0, 'a configured handle needs no managed child')
    assert.equal(left.owned, false)
    assert.equal(left.baseUrl, handle.baseUrl)
    await Promise.all([left.release(), right.release()])
    await manager.dispose()
    assert.equal(closed, 0, 'borrowed handles stay caller-owned')
  } finally {
    await manager.dispose()
  }
})

test('explicit ownership transfer closes the configured handle after the last lease', async () => {
  let closed = 0
  const handle = {
    baseUrl: 'http://127.0.0.1:32201',
    async close() { closed += 1 },
  }
  const manager = managerFor({
    spawnProcess: () => { throw new Error('must not spawn') },
  })
  try {
    const left = await manager.acquire({ server: handle, owned: true })
    const right = await manager.acquire({ server: handle, owned: true })
    assert.equal(left.owned, true)
    await left.release()
    assert.equal(closed, 0, 'another active lease keeps the handle open')
    await right.release()
    assert.equal(closed, 1, 'the last lease closes an owned handle')
    await right.release()
    assert.equal(closed, 1, 'release is idempotent')
  } finally {
    await manager.dispose()
  }
})

/* -------------------------------------------------------------------------- *
 * Bind conflicts and failure fallbacks
 * -------------------------------------------------------------------------- */

test('a bind conflict kills the attempted child and retries a fresh port', async () => {
  const { fetch } = fetchFor()
  const { spawnProcess, spawns } = scriptedSpawn(async (child, index) => {
    if (index === 0) {
      child.stderr.write('listen EADDRINUSE: address already in use 127.0.0.1:32210\n')
      await delay(2)
      child.finish(1)
      return
    }
    await readyScript({ port: 32211 })(child)
  })
  let kills = 0
  const manager = managerFor(
    { spawnProcess },
    {
      fetch,
      ports: [32210, 32211],
      extra: { killTree: async (child) => { kills += 1; child.kill() } },
    },
  )
  try {
    const lease = await manager.acquire({ profileKey: 'conflict', cwd: CWD })
    assert.equal(spawns.length, 2, 'the conflict retried once')
    assert.equal(spawns[1].args[4], '32211', 'the retry uses a fresh port')
    assert.equal(kills >= 1, true, 'the failed child was killed and awaited')
    await lease.release()
  } finally {
    await manager.dispose()
  }
})

test('startup failures are sanitized and never leak a password', async () => {
  const cases = [
    {
      name: 'absent password',
      startupTimeoutMs: 60,
      script: async (child) => {
        child.stdout.write('server listening on http://127.0.0.1:32300\n')
      },
      pattern: /password/i,
    },
    {
      name: 'non-loopback URL',
      script: async (child) => {
        child.stdout.write('server listening on http://192.0.2.10:32301\n')
        child.stdout.write(`server password ${PASSWORD}\n`)
      },
      pattern: /non-loopback/i,
    },
    {
      name: 'authentication failure',
      fetch: fetchFor({ status: 401 }).fetch,
      pattern: /credential/i,
    },
    {
      name: 'early exit',
      script: async (child) => { child.finish(2) },
      pattern: /exited before/i,
    },
    {
      name: 'readiness timeout',
      startupTimeoutMs: 80,
      fetch: async () => { throw new Error(`connection refused ${PASSWORD}`) },
      pattern: /deadline|ready/i,
    },
  ]

  for (const entry of cases) {
    const script = entry.script === undefined
      ? readyScript({ port: 32302 })
      : entry.script
    const { spawnProcess } = scriptedSpawn(script)
    const manager = createOpencodeServerManager({
      route: ROUTE,
      env: {},
      startupTimeoutMs: entry.startupTimeoutMs ?? 500,
      maxAttempts: 2,
      allocatePort: async () => 32300,
      fetch: entry.fetch ?? fetchFor().fetch,
      spawnProcess,
    })
    try {
      let error
      try {
        await manager.acquire({ profileKey: entry.name, cwd: CWD })
      } catch (caught) {
        error = caught
      }
      assert(error !== undefined, `${entry.name}: acquire rejects`)
      assert.match(error.message, entry.pattern, `${entry.name}: actionable sanitized reason`)
      assert.equal(error.message.includes(PASSWORD), false, `${entry.name}: password is never surfaced`)
    } finally {
      await manager.dispose()
    }
  }
})

/* -------------------------------------------------------------------------- *
 * Disposal during startup
 * -------------------------------------------------------------------------- */

test('disposal during startup kills the late child and rejects the waiter', async () => {
  const { spawnProcess, spawns } = scriptedSpawn(async () => {})
  const manager = managerFor({ spawnProcess })
  const pending = manager.acquire({ profileKey: 'dispose', cwd: CWD }).then(
    () => undefined,
    (error) => error,
  )
  await delay(10)
  await manager.dispose()
  const error = await pending
  assert(error instanceof Error, 'the acquire observed disposal')
  assert.match(error.message, /cancelled|shutting down/i)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].child.killed, true, 'the child spawned before disposal is killed')
})

/* -------------------------------------------------------------------------- *
 * Managed host fallback and provider removal
 * -------------------------------------------------------------------------- */

function memorySessions() {
  const entries = new Map()
  return {
    get(dshSessionId, provider) { return entries.get(`${dshSessionId}|${provider}`) },
    set(ref) { entries.set(`${ref.dshSessionId}|${ref.provider}`, { ...ref }) },
    remove(dshSessionId, provider) { entries.delete(`${dshSessionId}|${provider}`) },
  }
}

const AGENT = {
  id: 'agent-opencode',
  session: { id: 'dsh-opencode', header: { cwd: CWD } },
  model: { current() { return { provider: 'opencode', model: 'm' } } },
}

function liveCatalog() {
  return {
    provider: 'opencode',
    commands: [{ name: 'status', execution: 'protocol' }],
    version: '2.4.2',
  }
}

test('catalog failure keeps the shipped menu and reports a sanitized catalog-only reason', async () => {
  const logs = []
  const manager = {
    acquired: 0,
    disposed: 0,
    async acquire() {
      this.acquired += 1
      throw new Error(`startup failed: server password ${PASSWORD}`)
    },
    async dispose() { this.disposed += 1 },
  }
  const bridge = createManagedOpencodeBridge({
    manager,
    sessions: memorySessions(),
    cwd: CWD,
    version: '2.4.2',
    logger: { warn(message) { logs.push(message) } },
    loadCatalog: async () => liveCatalog(),
  })
  try {
    const catalog = await bridge.loadCatalog('opencode', undefined, {
      agent: AGENT,
      sessionId: AGENT.session.id,
      cwd: CWD,
    })
    assert(Array.isArray(catalog.commands) && catalog.commands.length > 0, 'the static menu is returned')
    assert.equal(catalog.commands.some((command) => command.name === 'status'), true)
    await assert.rejects(
      bridge.runCommand({ provider: 'opencode', command: { name: 'status' }, agent: AGENT }),
      /OpenCode server unavailable; catalog-only:/,
    )
    assert.equal(manager.acquired, 1, 'a failed catalog marks the key catalog-only instead of retrying every command')
    for (const line of logs) assert.equal(line.includes(PASSWORD), false, 'logs never contain the password')
    for (const line of logs) assert.equal(line.includes('secret-server-password'), false)
  } finally {
    await bridge.dispose()
  }
  assert.equal(manager.disposed, 1)
})

test('provider removal disposes the managed host and closes its owned server', async () => {
  const { fetch } = fetchFor()
  const { spawnProcess, spawns } = scriptedSpawn(readyScript({ port: 32400 }))
  const manager = managerFor({ spawnProcess }, { fetch })
  const host = createManagedOpencodeBridge({
    manager,
    sessions: memorySessions(),
    cwd: CWD,
    version: '2.4.2',
    loadCatalog: async () => liveCatalog(),
  })
  const listeners = new Map()
  const ctx = {
    logger: { warn() {} },
    get(name) {
      if (name === 'agents') return { list() { return [] }, get() { return undefined } }
      if (name === 'terminals') return { async kill() { return true } }
      if (name === 'userQuestions') return { async ask() { return { answers: [] } } }
      return undefined
    },
    on(name, callback) {
      const set = listeners.get(name) ?? new Set()
      set.add(callback)
      listeners.set(name, set)
      return () => set.delete(callback)
    },
  }
  const bridge = createCommandBridge({ ctx, logger: ctx.logger })
  try {
    const remove = bridge.registerProvider('opencode', host)
    await host.loadCatalog('opencode', undefined, { agent: AGENT, cwd: CWD })
    assert.equal(spawns.length, 1)
    remove()
    await bridge.whenSettled()
    assert.equal(spawns[0].child.killed, true, 'provider removal closes the owned server')
    assert.equal(Object.prototype.hasOwnProperty.call(bridge.providers, 'opencode'), false)
  } finally {
    await bridge.dispose()
  }
})

test('a broken server leaves the provider registered and other providers usable', async () => {
  const manager = {
    async acquire() { throw new Error('simulated startup failure') },
    async dispose() {},
  }
  const host = createManagedOpencodeBridge({
    manager,
    sessions: memorySessions(),
    cwd: CWD,
    version: '2.4.2',
    loadCatalog: async () => liveCatalog(),
  })
  const listeners = new Map()
  const ctx = {
    logger: { warn() {} },
    get(name) {
      if (name === 'agents') return { list() { return [] }, get() { return undefined } }
      if (name === 'terminals') return { async kill() { return true } }
      if (name === 'userQuestions') return { async ask() { return { answers: [] } } }
      return undefined
    },
    on(name, callback) {
      const set = listeners.get(name) ?? new Set()
      set.add(callback)
      listeners.set(name, set)
      return () => set.delete(callback)
    },
  }
  const other = () => ({
    async loadCatalog() { return { provider: 'other', commands: [] } },
    async ensureSession() { return {} },
    async runCommand() { return { text: 'ok', status: 'completed' } },
  })
  const bridge = createCommandBridge({ ctx, logger: ctx.logger })
  try {
    bridge.registerProvider('opencode', host)
    bridge.registerProvider('hermes', other())
    bridge.registerProvider('codex', other())
    assert.equal(Object.keys(bridge.providers).sort().join(','), 'codex,hermes,opencode')
    const catalog = await bridge.providers.opencode.loadCatalog('opencode', undefined, {
      agent: AGENT,
      cwd: CWD,
    })
    assert(catalog.commands.length > 0, 'the OpenCode menu is still available')
    await assert.rejects(
      bridge.providers.opencode.runCommand({ provider: 'opencode', command: { name: 'status' }, agent: AGENT }),
      /catalog-only/,
    )
    assert.equal((await bridge.providers.hermes.runCommand({ command: { name: 'history' }, agent: AGENT })).text, 'ok')
    assert.equal((await bridge.providers.codex.runCommand({ command: { name: 'status' }, agent: AGENT })).text, 'ok')
  } finally {
    await bridge.dispose()
  }
})
