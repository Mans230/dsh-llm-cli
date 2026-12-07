/**
 * OpenCode command execution (P3).
 *
 * These tests use a real local HTTP server (so URL, method, body and Basic
 * auth are exercised), a fake ACP client and a fake PTY runner. They never
 * launch the real OpenCode CLI or a private server.
 */
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createOpencodeBridge,
  loadCatalog,
} from '../src/command-bridge/providers/opencode.js'
import { createCommandHandler } from '../src/command-bridge/handler.js'

const CWD = process.cwd()
const SESSION = 'ses_test000000000000000'
const DSH = 'dsh_session_1'
const PASSWORD = 'server-password-9f3a'

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function basicAuth(password) {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

function empty(res, status = 204) {
  res.writeHead(status)
  res.end()
}

/**
 * Local HTTP server with request capture and Basic-auth enforcement.
 * `handler({ req, res, url, body, requests })` must end the response.
 */
async function startFakeServer(handler, { password = PASSWORD } = {}) {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body
    try {
      body = raw.length > 0 ? JSON.parse(raw) : undefined
    } catch {
      body = raw
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    const request = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
    }
    requests.push(request)

    if (password !== null && req.headers.authorization !== basicAuth(password)) {
      json(res, 401, { error: 'unauthorized' })
      return
    }

    try {
      await handler({ req, res, url, body, requests })
    } catch (error) {
      if (!res.headersSent) json(res, 500, { error: String(error) })
      else res.end()
    }
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    password,
    requests,
    close() {
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

function createMemorySessions(initial = []) {
  const store = new Map()
  const writes = []
  const key = (dshSessionId, provider) => `${dshSessionId}\u0000${provider}`
  const sessions = {
    writes,
    get(dshSessionId, provider) {
      const found = store.get(key(dshSessionId, provider))
      return found === undefined ? undefined : { ...found }
    },
    set(ref) {
      store.set(key(ref.dshSessionId, ref.provider), { ...ref })
      writes.push({ ...ref })
    },
    removeForSession() {},
    resetWatermark() {},
    values() {
      return [...store.values()].map((ref) => ({ ...ref }))
    },
  }
  for (const ref of initial) sessions.set(ref)
  // Seeding is not an operation; only report later writes.
  writes.length = 0
  return sessions
}

function sessionRef(overrides = {}) {
  return {
    dshSessionId: DSH,
    provider: 'opencode',
    cliSessionId: SESSION,
    cwd: CWD,
    replayThroughSeq: -1,
    updatedAt: 1,
    ...overrides,
  }
}

function agentFor(dshSessionId = DSH, cwd = CWD) {
  return { sessionId: dshSessionId, session: { header: { cwd } } }
}

async function makeCatalog({ extra = [], tui } = {}) {
  return loadCatalog('opencode', undefined, {
    sessionId: DSH,
    cliSessionId: SESSION,
    version: '2.4.2',
    ...(tui === undefined ? {} : { tui }),
    update: {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'init', description: 'guided AGENTS.md setup' },
        { name: 'review', description: 'review changes [commit|branch|pr], defaults to uncommitted' },
        { name: 'goal', description: 'keep working until an objective is met [pause|resume|clear]' },
        { name: 'automation', description: 'manage automations' },
        { name: 'compact', description: 'Compact the session' },
        ...extra,
      ],
    },
  })
}

function serverHandle(server, version = '2.4.2') {
  return {
    baseUrl: server.baseUrl,
    password: server.password,
    version,
    close: () => {
      throw new Error('the provider must not close an injected server')
    },
  }
}

function commandsFrom(requests) {
  return requests.map((request) => `${request.method} ${request.path}`)
}

test('an advertised protocol command posts, waits, fetches and returns the text', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    const method = req.method
    const path = url.pathname
    if (method === 'POST' && path === `/api/session/${SESSION}/command`) return empty(res)
    if (method === 'POST' && path === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (method === 'GET' && path === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        { role: 'idle', time: { created: Date.now() + 1_000 } },
        { role: 'assistant', content: { type: 'text', text: 'review done' }, time: { created: Date.now() } },
        { role: 'user', content: '/review commit', time: { created: Date.now() - 1_000 } },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const catalog = await makeCatalog()
  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog,
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'review' },
    rawInput: 'commit',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'review done')
  assert.equal(result.status, 'completed')

  const command = server.requests.find((request) => request.path.endsWith('/command'))
  assert.ok(command, 'the command route was called')
  assert.deepEqual(command.body, { name: 'review', text: 'commit' })
  assert.equal(command.headers.authorization, basicAuth(PASSWORD))

  assert.deepEqual(commandsFrom(server.requests), [
    `POST /api/session/${SESSION}/command`,
    `POST /api/experimental/session/${SESSION}/wait`,
    `GET /api/session/${SESSION}/message`,
  ])
  assert.equal(server.requests[2].query.limit, '20')
})

test('configured server headers reach session and command requests', async (t) => {
  const configuredHeaders = { 'x-opencode-tenant': 'tenant-a', 'x-trace': 'configured' }
  const server = await startFakeServer(({ req, res, url }) => {
    const method = req.method
    const path = url.pathname
    if (method === 'POST' && path === '/api/session') return json(res, 201, { id: SESSION })
    if (method === 'POST' && path === `/api/session/${SESSION}/command`) return empty(res)
    if (method === 'POST' && path === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (method === 'GET' && path === `/api/session/${SESSION}/message`) return json(res, 200, [])
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions(),
    server: { ...serverHandle(server), headers: configuredHeaders },
    catalog: await makeCatalog(),
  })
  await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'review' },
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  const sessionRequest = server.requests.find((request) => request.method === 'POST' && request.path === '/api/session')
  const commandRequest = server.requests.find((request) => request.path.endsWith('/command'))
  assert.ok(sessionRequest, 'session creation reached the server')
  assert.ok(commandRequest, 'command dispatch reached the server')
  for (const request of [sessionRequest, commandRequest]) {
    assert.equal(request.headers['x-opencode-tenant'], 'tenant-a')
    assert.equal(request.headers['x-trace'], 'configured')
  }
})

test('stale assistant output is never returned as a new command result', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/command`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        { role: 'assistant', content: { type: 'text', text: 'fresh output' }, time: { created: Date.now() } },
        {
          role: 'assistant',
          content: { type: 'text', text: 'old output from another turn' },
          time: { created: Date.now() - 60_000 },
        },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'review' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'fresh output')
})

test('an unadvertised name is rejected before any HTTP call', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 500, { error: 'should not be called' }))
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions(),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'definitely-not-advertised' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /not advertised|not in the advertised protocol set/i,
  )
  assert.equal(server.requests.length, 0, 'a rejected name never reaches the server')
})

test('an alias dispatches the canonical command name', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    const method = req.method
    const path = url.pathname
    if (method === 'POST' && path === `/api/session/${SESSION}/command`) return empty(res)
    if (method === 'POST' && path === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (method === 'GET' && path === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        { role: 'assistant', content: { type: 'text', text: 'deployed' }, time: { created: Date.now() } },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const catalog = await makeCatalog({
    extra: [{ name: 'deploy', description: 'Deploy the app', aliases: ['ship'] }],
  })
  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog,
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'ship' },
    rawInput: 'production',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'deployed')
  const command = server.requests.find((request) => request.path.endsWith('/command'))
  assert.deepEqual(command.body, { name: 'deploy', text: 'production' })
})

test('compact uses its dedicated route instead of the command route', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    const method = req.method
    const path = url.pathname
    if (method === 'POST' && path === `/api/session/${SESSION}/compact`) return empty(res)
    if (method === 'POST' && path === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (method === 'GET' && path === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        { role: 'assistant', content: { type: 'text', text: 'context compacted' }, time: { created: Date.now() } },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'opencode:compact' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'context compacted')
  assert.ok(server.requests.some((request) => request.path === `/api/session/${SESSION}/compact`))
  assert.ok(!server.requests.some((request) => request.path.endsWith('/command')))
})

test('compact with only an old message reports completion, not stale text', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/compact`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        {
          role: 'assistant',
          content: { type: 'text', text: 'old compacted text' },
          time: { created: Date.now() - 60_000 },
        },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'compact' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'Compact completed.')
})

test('compact reports a successful fresh assistant part verbatim', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/compact`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        {
          role: 'assistant',
          parts: [{ type: 'text', text: 'Compaction completed successfully' }],
          time: { created: Date.now() },
        },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'compact' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'Compaction completed successfully')
})

test('compact throws an explicit failure from a fresh assistant part', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/compact`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        {
          role: 'assistant',
          parts: [{ type: 'text', text: 'Compaction failed: context could not be summarized' }],
          time: { created: Date.now() },
        },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'compact' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    (error) => {
      assert.equal(error.message, 'Compaction failed: context could not be summarized')
      return true
    },
  )

  // The handler boundary turns the thrown provider error into an error result,
  // never a completed compaction.
  const handler = createCommandHandler({ providers: { opencode: bridge }, confirm: async () => true })
  const handled = await handler.run({
    provider: 'opencode',
    command: { name: 'compact' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })
  assert.equal(handled.kind, 'error')
  assert.match(handled.text, /Compaction failed: context could not be summarized/)
})

test('compact reads an explicit failure from the response body before fetching messages', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/compact`) {
      return json(res, 200, {
        status: 'error',
        message: 'Compaction failed: context could not be summarized',
      })
    }
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'compact' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    (error) => {
      assert.equal(error.message, 'Compaction failed: context could not be summarized')
      return true
    },
  )

  // The body was authoritative: no wait/message request was needed.
  assert.deepEqual(commandsFrom(server.requests), [`POST /api/session/${SESSION}/compact`])
})

test('compact with an empty response and no messages reports completion', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/compact`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'compact' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'Compact completed.')
})

test('compact does not treat a stale failure message as this dispatch', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/compact`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        {
          role: 'assistant',
          content: { type: 'text', text: 'Compaction failed: old unrelated attempt' },
          time: { created: Date.now() - 60_000 },
        },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'compact' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'Compact completed.')
})

test('compact rejects the live v2.4.2 compaction failure message shape', async (t) => {
  const wrappers = [
    ['array', (messages) => messages],
    ['data envelope', (messages) => ({ data: messages })],
  ]
  for (const [label, wrap] of wrappers) {
    const server = await startFakeServer(({ req, res, url }) => {
      if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/compact`) return empty(res)
      if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
      if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
        return json(res, 200, wrap([
          { id: 'msg_idle', type: 'idle', time: { created: Date.now() + 20 }, outcome: 'succeeded' },
          {
            id: 'msg_compaction',
            type: 'compaction',
            time: { created: Date.now() },
            status: 'failed',
            error: {
              type: 'compaction.unavailable',
              message: 'Nothing to compact yet',
            },
          },
        ]))
      }
      return json(res, 404, { error: 'not found' })
    })
    t.after(() => server.close())

    const bridge = createOpencodeBridge({
      sessions: createMemorySessions([sessionRef()]),
      server: serverHandle(server),
      catalog: await makeCatalog(),
    })

    await assert.rejects(
      () => bridge.runCommand({
        provider: 'opencode',
        command: { name: 'compact' },
        rawInput: '',
        agent: agentFor(),
        signal: new AbortController().signal,
      }),
      (error) => {
        assert.equal(error.message, 'Nothing to compact yet', `${label} shape`)
        return true
      },
      `${label} shape`,
    )
  }
})

test('compact reads a message-level info.error failure', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/compact`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        {
          info: {
            role: 'assistant',
            error: { message: 'Compaction failed: info error' },
          },
          parts: [],
          time: { created: Date.now() },
        },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'compact' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    (error) => {
      assert.equal(error.message, 'Compaction failed: info error')
      return true
    },
  )
})

test('compact success with an unrelated failed tool part stays success', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/compact`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        {
          role: 'assistant',
          parts: [
            { type: 'text', text: 'Compaction completed successfully' },
            {
              type: 'tool',
              tool: 'bash',
              state: { status: 'error', error: 'command failed' },
            },
          ],
          time: { created: Date.now() },
        },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'compact' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.status, 'completed')
  assert.equal(result.text, 'Compaction completed successfully')
})

test('compact ignores empty error values', async (t) => {
  for (const emptyError of ['', {}, 0]) {
    const server = await startFakeServer(({ req, res, url }) => {
      if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/compact`) return empty(res)
      if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
      if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
        return json(res, 200, [
          {
            role: 'assistant',
            error: emptyError,
            content: { type: 'text', text: 'Compaction completed successfully' },
            time: { created: Date.now() },
          },
        ])
      }
      return json(res, 404, { error: 'not found' })
    })
    t.after(() => server.close())

    const bridge = createOpencodeBridge({
      sessions: createMemorySessions([sessionRef()]),
      server: serverHandle(server),
      catalog: await makeCatalog(),
    })

    const result = await bridge.runCommand({
      provider: 'opencode',
      command: { name: 'compact' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    })

    assert.equal(result.status, 'completed')
    assert.equal(result.text, 'Compaction completed successfully')
  }
})

test('compact fails clearly when the dedicated route is absent', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 404, { error: 'not found' }))
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'compact' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /compact route.*(unavailable|not exposed)|dedicated compact/i,
  )
  assert.ok(!server.requests.some((request) => request.path.endsWith('/command')))
})

test('a missing command route falls back to ACP instead of sending a prompt', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 404, { error: 'not found' }))
  t.after(() => server.close())

  const acp = {
    prompts: [],
    async prompt(input) {
      this.prompts.push(input)
      return { stopReason: 'end_turn', text: 'acp review output' }
    },
  }
  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    acp,
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'review' },
    rawInput: 'commit',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'acp review output')
  assert.equal(acp.prompts.length, 1)
  assert.equal(acp.prompts[0].sessionId, SESSION)
  assert.equal(acp.prompts[0].params.sessionId, SESSION)
  assert.equal(acp.prompts[0].cwd, CWD)
  assert.equal(acp.prompts[0].text, '/review commit')
  assert.deepEqual(acp.prompts[0].params.prompt, [{ type: 'text', text: '/review commit' }])
  assert.ok(!server.requests.some((request) => request.path.endsWith('/wait')))
})

test('a missing route and no ACP fails clearly', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 404, { error: 'not found' }))
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'review' },
      rawInput: 'commit',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /command route.*(unavailable|not exposed)|no ACP|fallback unavailable/i,
  )
})

test('a wait route 500 is a failure, not "output unavailable"', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/command`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) {
      return json(res, 500, { error: 'wait exploded' })
    }
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        { role: 'assistant', content: { type: 'text', text: 'must not be used' }, time: { created: Date.now() } },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'review' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /wait.*HTTP 500|HTTP 500.*wait/i,
  )
  assert.ok(!server.requests.some((request) => request.path === `/api/session/${SESSION}/message`))
})

test('a wait route 404 softly reports executed output unavailable', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/command`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) {
      return json(res, 404, { error: 'not found' })
    }
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 500, { error: 'must not be fetched without a successful wait' })
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'review' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.match(result.text, /executed, output unavailable/i)
  assert.ok(!server.requests.some((request) => request.path === `/api/session/${SESSION}/message`))
})

test('a message route 500 is a failure, not "output unavailable"', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/command`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 500, { error: 'message exploded' })
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'review' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /message.*HTTP 500|HTTP 500.*message/i,
  )
})

test('a PTY-only command uses the PTY runner in the session cwd, not HTTP', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 500, { error: 'should not be called' }))
  t.after(() => server.close())

  const pty = {
    tui: true,
    calls: [],
    async run(agent, spec) {
      this.calls.push({ agent, spec })
      return { text: 'help screen', needsInput: false, status: 'completed' }
    },
  }
  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    pty,
    terminalType: 'shell',
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'help' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'help screen')
  assert.equal(pty.calls.length, 1)
  assert.equal(pty.calls[0].spec.cwd, CWD)
  assert.equal(pty.calls[0].spec.type, 'shell')
  assert.equal(pty.calls[0].spec.text, '/help')
  assert.equal(pty.calls[0].spec.launch, `opencode --session ${SESSION}`)
  assert.equal(pty.calls[0].spec.submit, true)
  assert.equal(server.requests.length, 0)
})

test('a PTY command without a TUI-aware runner fails instead of typing into a shell', async () => {
  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'help' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /TUI-aware PTY runner|pty\.tui|refusing to type/i,
  )
})

test('a generic PTY runner is accepted at construction and refused per command', async () => {
  const sessions = createMemorySessions([sessionRef()])
  const pty = {
    calls: 0,
    async run() {
      pty.calls += 1
      return { text: 'must not run', needsInput: false, status: 'completed' }
    },
  }
  // No terminal type is supplied: construction must still succeed so the
  // catalog/menu can be registered while a TUI command is refused at dispatch.
  const bridge = createOpencodeBridge({ sessions, pty, catalog: await makeCatalog() })
  assert.equal(typeof bridge.preflightCommand, 'function')

  await assert.rejects(
    () => bridge.preflightCommand({
      provider: 'opencode',
      command: { name: 'help' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /TUI-aware PTY runner/i,
    'preflight refuses the affected command with an actionable error',
  )
  assert.equal(pty.calls, 0, 'the generic runner is never invoked')
  assert.equal(sessions.writes.length, 0, 'preflight writes no session mapping')

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'help' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /TUI-aware PTY runner/i,
    'direct dispatch refuses the same command',
  )
  assert.equal(pty.calls, 0, 'direct refusal never invokes the runner')
  assert.equal(sessions.writes.length, 0, 'direct refusal writes no session mapping')

  // A TUI-aware runner without a terminal type is also constructible; the
  // missing terminal type is a per-command error.
  const noType = createOpencodeBridge({
    sessions: createMemorySessions(),
    pty: { tui: true, async run() {} },
    catalog: await makeCatalog(),
  })
  await assert.rejects(
    () => noType.preflightCommand({
      provider: 'opencode',
      command: { name: 'help' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /terminalType/i,
    'the missing terminal type is refused before a session exists',
  )

  // Blocked commands keep their own "Open in CLI" policy and do not require the
  // TUI runner at preflight time.
  await bridge.preflightCommand({
    provider: 'opencode',
    command: { name: 'clear' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })
  const blocked = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'clear' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })
  assert.equal(blocked.needsInput, true, 'a blocked command still asks for the user')
  assert.match(blocked.text, /Open in CLI/i, 'a blocked command still points at the CLI')
  assert.equal(pty.calls, 0, 'a blocked command never uses the runner')
})

test('the handler refuses a TUI command before ensureSession writes', async () => {
  const sessions = createMemorySessions([sessionRef()])
  const pty = {
    calls: 0,
    async run() {
      pty.calls += 1
      return { text: 'must not run', needsInput: false, status: 'completed' }
    },
  }
  const bridge = createOpencodeBridge({ sessions, pty, catalog: await makeCatalog() })
  const calls = { ensure: 0, run: 0 }
  const provider = {
    ...bridge,
    async ensureSession(input) {
      calls.ensure += 1
      return bridge.ensureSession(input)
    },
    async runCommand(input) {
      calls.run += 1
      return bridge.runCommand(input)
    },
  }
  const handler = createCommandHandler({ providers: { opencode: provider }, confirm: async () => true })

  const result = await handler.run({
    provider: 'opencode',
    command: { name: 'help' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.kind, 'error')
  assert.match(result.text, /TUI-aware PTY runner/i)
  assert.equal(calls.ensure, 0, 'ensureSession is not called before preflight refuses')
  assert.equal(calls.run, 0, 'runCommand is not called before preflight refuses')
  assert.equal(sessions.writes.length, 0, 'the refusal writes no session mapping')
  assert.equal(pty.calls, 0, 'the generic runner is never invoked')

  // The same bridge still serves an unaffected interactive command.
  const editor = await handler.run({
    provider: 'opencode',
    command: { name: 'editor' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })
  assert.equal(editor.kind, 'success')
  assert.match(editor.text, /Open in CLI/i)
})

test('server-configured OpenCode refuses a TUI command before creating a session', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'GET' && url.pathname === '/api/command') {
      return json(res, 200, {
        data: [
          { name: 'init', description: 'guided AGENTS.md setup' },
          { name: 'help', description: 'show help' },
        ],
      })
    }
    return json(res, 500, { error: 'unexpected request' })
  })
  t.after(() => server.close())

  const sessions = createMemorySessions()
  const pty = {
    calls: 0,
    async run() {
      pty.calls += 1
      return { text: 'must not run', needsInput: false, status: 'completed' }
    },
  }
  const bridge = createOpencodeBridge({
    sessions,
    server: serverHandle(server),
    pty,
  })

  // This is what the host menu load does on agent attach. It must populate the
  // in-memory catalog used by preflight without creating a session.
  const handle = serverHandle(server)
  await bridge.loadCatalog('opencode', undefined, {
    agent: agentFor(),
    sessionId: DSH,
    cwd: CWD,
    server: handle,
    baseUrl: handle.baseUrl,
    password: handle.password,
  })
  assert.equal(
    server.requests.filter((request) => request.method === 'POST').length,
    0,
    'the menu load itself creates no session',
  )

  const handler = createCommandHandler({
    providers: { opencode: bridge },
    confirm: async () => true,
  })
  const result = await handler.run({
    provider: 'opencode',
    command: { name: 'status' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.kind, 'error')
  assert.match(result.text, /TUI-aware PTY runner/i)
  assert.equal(
    server.requests.filter((request) => request.method === 'POST').length,
    0,
    'preflight refuses before the server session-creation POST',
  )
  assert.equal(sessions.writes.length, 0, 'preflight refuses before any session-map write')
  assert.equal(pty.calls, 0, 'the generic runner is never invoked')
})

test('PTY output is scrubbed of the server password', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 500, { error: 'should not be called' }))
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    pty: {
      tui: true,
      async run() {
        return { text: `screen contains ${PASSWORD}`, needsInput: false, status: 'completed' }
      },
    },
    terminalType: 'shell',
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'help' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.doesNotMatch(result.text, new RegExp(PASSWORD))
  assert.match(result.text, /<redacted>/)
})

test('an interactive command returns the Open in CLI result', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 500, { error: 'should not be called' }))
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'models' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.needsInput, true)
  assert.match(result.text, /open in CLI/i)
  assert.match(result.text, /\/models/)
  assert.equal(server.requests.length, 0)
})

test('a cwd mismatch fails with -32602 and does not dispatch', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 500, { error: 'should not be called' }))
  t.after(() => server.close())

  const sessions = createMemorySessions([sessionRef({ cwd: 'C:\\work\\project-a' })])
  const bridge = createOpencodeBridge({ sessions, server: serverHandle(server) })

  await assert.rejects(
    () => bridge.ensureSession({
      provider: 'opencode',
      agent: agentFor(DSH, 'C:\\work\\project-b'),
      cwd: 'C:\\work\\project-b',
      signal: new AbortController().signal,
    }),
    (error) => {
      assert.equal(error.code, -32602)
      assert.match(error.message, /does not belong to cwd/i)
      return true
    },
  )
  assert.equal(server.requests.length, 0)
})

test('a cliSessionId mismatch fails with -32602 when the id is supplied', async () => {
  const sessions = createMemorySessions([sessionRef()])
  const bridge = createOpencodeBridge({ sessions })

  await assert.rejects(
    () => bridge.ensureSession({
      provider: 'opencode',
      cliSessionId: 'ses_other9999999999999',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    (error) => {
      assert.equal(error.code, -32602)
      assert.match(error.message, /cliSessionId|session/i)
      return true
    },
  )
})

test('an unavailable native cwd fails instead of falling back to process.cwd()', async () => {
  const bridge = createOpencodeBridge({ sessions: createMemorySessions() })

  await assert.rejects(
    () => bridge.ensureSession({
      provider: 'opencode',
      agent: { sessionId: 'dsh_no_cwd' },
      signal: new AbortController().signal,
    }),
    (error) => {
      assert.equal(error.code, -32602)
      assert.match(error.message, /native cwd is unavailable/i)
      return true
    },
  )
})

test('the C3 sessions map is required unless tests opt into memory', () => {
  assert.throws(
    () => createOpencodeBridge({}),
    /C3 sessions map|options\.sessions|allowMemorySessions/i,
  )
  const bridge = createOpencodeBridge({ allowMemorySessions: true })
  assert.equal(typeof bridge.ensureSession, 'function')
})

test('the server password never appears in results or logs', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    const method = req.method
    const path = url.pathname
    if (method === 'POST' && path === `/api/session/${SESSION}/command`) return empty(res)
    if (method === 'POST' && path === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (method === 'GET' && path === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        { role: 'assistant', content: { type: 'text', text: 'safe output' }, time: { created: Date.now() } },
      ])
    }
    return json(res, 500, { error: 'safe failure' })
  })
  t.after(() => server.close())

  const logged = []
  const originals = {}
  for (const level of ['log', 'error', 'warn', 'info', 'debug']) {
    originals[level] = console[level]
    console[level] = (...args) => logged.push(args.map(String).join(' '))
  }

  try {
    const bridge = createOpencodeBridge({
      sessions: createMemorySessions([sessionRef()]),
      server: serverHandle(server),
      catalog: await makeCatalog(),
    })

    const result = await bridge.runCommand({
      provider: 'opencode',
      command: { name: 'review' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    })

    assert.equal(result.text, 'safe output')
    assert.ok(!JSON.stringify(result).includes(PASSWORD))
    assert.ok(!logged.join('\n').includes(PASSWORD))
  } finally {
    for (const [level, fn] of Object.entries(originals)) console[level] = fn
  }

  const failing = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef({ cliSessionId: 'ses_fail' })]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })
  await assert.rejects(
    () => failing.runCommand({
      provider: 'opencode',
      command: { name: 'review' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    (error) => {
      assert.doesNotMatch(error.message, new RegExp(PASSWORD))
      return true
    },
  )
})

test('two commands for one session serialize', async (t) => {
  let active = 0
  let maxActive = 0
  const server = await startFakeServer(async ({ req, res, url }) => {
    const method = req.method
    const path = url.pathname
    if (method === 'POST' && path === `/api/session/${SESSION}/command`) {
      active += 1
      maxActive = Math.max(maxActive, active)
      return empty(res)
    }
    if (method === 'POST' && path === `/api/experimental/session/${SESSION}/wait`) {
      await delay(25)
      return empty(res)
    }
    if (method === 'GET' && path === `/api/session/${SESSION}/message`) {
      active = Math.max(0, active - 1)
      return json(res, 200, [
        { role: 'assistant', content: { type: 'text', text: 'serialized' }, time: { created: Date.now() } },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog(),
  })

  const [first, second] = await Promise.all([
    bridge.runCommand({
      provider: 'opencode',
      command: { name: 'review' },
      rawInput: 'one',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    bridge.runCommand({
      provider: 'opencode',
      command: { name: 'review' },
      rawInput: 'two',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
  ])

  assert.equal(first.text, 'serialized')
  assert.equal(second.text, 'serialized')
  assert.equal(maxActive, 1, 'only one command writer may be active per session')
})

test('ensureSession registers the project location and persists the mapping', async (t) => {
  const server = await startFakeServer(({ req, res, url, body }) => {
    if (req.method === 'POST' && url.pathname === '/api/session') {
      return json(res, 200, { id: 'ses_created000000000001' })
    }
    json(res, 404, { error: `unexpected ${req.method} ${url.pathname}`, body })
  })
  t.after(() => server.close())

  const sessions = createMemorySessions()
  const bridge = createOpencodeBridge({ sessions, server: serverHandle(server) })

  const ref = await bridge.ensureSession({
    provider: 'opencode',
    agent: agentFor('dsh_created', 'C:\\work\\created'),
    cwd: 'C:\\work\\created',
    signal: new AbortController().signal,
  })

  assert.equal(ref.cliSessionId, 'ses_created000000000001')
  assert.equal(ref.cwd, 'C:\\work\\created')
  assert.equal(ref.provider, 'opencode')

  const created = server.requests.find((request) => request.method === 'POST' && request.path === '/api/session')
  assert.equal(created.body.location.directory, 'C:\\work\\created')

  const stored = sessions.get('dsh_created', 'opencode')
  assert.equal(stored.cliSessionId, 'ses_created000000000001')
  assert.equal(stored.cwd, 'C:\\work\\created')
  assert.ok(stored.updatedAt >= 1)
})

test('a new session is registered before the catalog and command are used', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === '/api/session') {
      return json(res, 200, { id: SESSION })
    }
    if (req.method === 'GET' && url.pathname === '/api/command') {
      return json(res, 200, {
        location: { directory: CWD },
        data: [
          { name: 'init', description: 'guided AGENTS.md setup' },
          { name: 'review', description: 'review changes' },
          { name: 'goal', description: 'keep working' },
          { name: 'automation', description: 'automations' },
        ],
      })
    }
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/command`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        { role: 'assistant', content: { type: 'text', text: 'lazy catalog ok' }, time: { created: Date.now() } },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const sessions = createMemorySessions()
  const bridge = createOpencodeBridge({ sessions, server: serverHandle(server) })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'review' },
    rawInput: 'commit',
    agent: agentFor('dsh_lazy', CWD),
    cwd: CWD,
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'lazy catalog ok')
  assert.deepEqual(commandsFrom(server.requests), [
    'POST /api/session',
    'GET /api/command',
    `POST /api/session/${SESSION}/command`,
    `POST /api/experimental/session/${SESSION}/wait`,
    `GET /api/session/${SESSION}/message`,
  ])
  const catalogRequest = server.requests.find((request) => request.path === '/api/command')
  assert.equal(catalogRequest.query['location[directory]'], CWD)
  assert.equal(sessions.get('dsh_lazy', 'opencode').cliSessionId, SESSION)
})

test('without a server, ACP creates the session and executes the command', async () => {
  const acp = {
    created: [],
    prompts: [],
    async createSession(input) {
      this.created.push(input)
      return {
        sessionId: 'ses_acp0000000000000001',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'init', description: 'guided AGENTS.md setup' },
            { name: 'review', description: 'review changes' },
            { name: 'goal', description: 'keep working' },
            { name: 'automation', description: 'automations' },
            { name: 'compact', description: 'Compact the session' },
          ],
        },
      }
    },
    async prompt(input) {
      this.prompts.push(input)
      return { stopReason: 'end_turn', text: 'acp-only output' }
    },
  }
  const sessions = createMemorySessions()
  const bridge = createOpencodeBridge({ sessions, acp })

  const ref = await bridge.ensureSession({
    provider: 'opencode',
    agent: agentFor('dsh_acp', CWD),
    cwd: CWD,
    signal: new AbortController().signal,
  })
  assert.equal(ref.cliSessionId, 'ses_acp0000000000000001')
  assert.equal(acp.created[0].cwd, CWD)
  assert.equal(acp.created[0].agent.sessionId, 'dsh_acp')

  const connection = { id: 'acp-shared-connection' }
  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'review' },
    rawInput: '',
    agent: agentFor('dsh_acp', CWD),
    connection,
    context: { requestId: 'ctx-1' },
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'acp-only output')
  assert.equal(acp.prompts.length, 1)
  assert.equal(acp.prompts[0].sessionId, 'ses_acp0000000000000001')
  assert.equal(acp.prompts[0].agent.sessionId, 'dsh_acp')
  assert.equal(acp.prompts[0].connection, connection)
  assert.deepEqual(acp.prompts[0].context, { requestId: 'ctx-1' })
})

test('a server older than the probed version falls back to ACP', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 500, { error: 'should not be called' }))
  t.after(() => server.close())

  const acp = {
    prompts: [],
    async prompt(input) {
      this.prompts.push(input)
      return { stopReason: 'end_turn', text: 'old-server fallback' }
    },
  }
  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server, '2.4.1'),
    acp,
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'review' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'old-server fallback')
  assert.equal(acp.prompts.length, 1)
  assert.equal(server.requests.length, 0, 'the experimental route is not used before 2.4.2')
})

test('the configured version gates experimental routes when the server has none', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 500, { error: 'should not be called' }))
  t.after(() => server.close())

  const acp = {
    prompts: [],
    async prompt(input) {
      this.prompts.push(input)
      return { stopReason: 'end_turn', text: 'configured-version fallback' }
    },
  }
  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: {
      baseUrl: server.baseUrl,
      password: server.password,
      close: () => {
        throw new Error('the provider must not close an injected server')
      },
    },
    version: '2.4.1',
    acp,
    catalog: await makeCatalog(),
  })

  const result = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'review' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })

  assert.equal(result.text, 'configured-version fallback')
  assert.equal(acp.prompts.length, 1)
  assert.equal(server.requests.length, 0)
})

test('an old server without ACP fails clearly before dispatch', async (t) => {
  const server = await startFakeServer(({ res }) => json(res, 500, { error: 'should not be called' }))
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server, '2.4.1'),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'review' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /2\.4\.2|experimental.*(unsupported|requires)|ACP fallback/i,
  )
  assert.equal(server.requests.length, 0)
})

test('without a server or ACP the provider fails instead of starting one', async () => {
  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    catalog: await makeCatalog(),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'review' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /injected server|unmanaged server|no ACP|ACP connection/i,
  )
})

test('catalog loading validates the CLI session id, never the DSH id', async () => {
  const update = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'ses_A',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'init', description: 'guided AGENTS.md setup' }],
      },
    },
  }

  const catalog = await loadCatalog('opencode', undefined, {
    sessionId: 'dsh_A',
    cliSessionId: 'ses_A',
    update,
    tui: [],
  })
  assert.equal(catalog.sessionId, 'ses_A')

  await assert.rejects(
    () => loadCatalog('opencode', undefined, {
      sessionId: 'dsh_A',
      cliSessionId: 'ses_B',
      update,
      tui: [],
    }),
    /ses_A.*ses_B|ses_B.*ses_A/i,
  )

  const dshOnly = await loadCatalog('opencode', undefined, {
    sessionId: 'dsh_A',
    update,
    tui: [],
  })
  assert.equal(dshOnly.sessionId, 'ses_A', 'a DSH id is never compared with a ses_ id')
})

test('a catalog with no CLI or payload session has no ACP scope', async () => {
  const catalog = await loadCatalog('opencode', undefined, {
    sessionId: 'dsh_only',
    update: {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'init', description: 'guided AGENTS.md setup' }],
    },
    tui: [],
  })

  assert.equal(catalog.sessionId, undefined, 'a DSH id never becomes the OpenCode scope')
})

test('refreshCatalog replaces the live allowlist instead of keeping stale names', async (t) => {
  const server = await startFakeServer(({ req, res, url }) => {
    if (req.method === 'POST' && url.pathname === `/api/session/${SESSION}/command`) return empty(res)
    if (req.method === 'POST' && url.pathname === `/api/experimental/session/${SESSION}/wait`) return empty(res)
    if (req.method === 'GET' && url.pathname === `/api/session/${SESSION}/message`) {
      return json(res, 200, [
        { role: 'assistant', content: { type: 'text', text: 'refreshed output' }, time: { created: Date.now() } },
      ])
    }
    return json(res, 404, { error: 'not found' })
  })
  t.after(() => server.close())

  const bridge = createOpencodeBridge({
    sessions: createMemorySessions([sessionRef()]),
    server: serverHandle(server),
    catalog: await makeCatalog({ extra: [{ name: 'first', description: 'First command' }] }),
  })

  const first = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'first' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })
  assert.equal(first.text, 'refreshed output')

  const refreshed = bridge.refreshCatalog({
    dshSessionId: DSH,
    update: {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'init', description: 'guided AGENTS.md setup' },
        { name: 'review', description: 'review changes' },
        { name: 'goal', description: 'keep working' },
        { name: 'automation', description: 'automations' },
        { name: 'compact', description: 'Compact the session' },
        { name: 'second', description: 'Second command' },
      ],
    },
  })
  assert.ok(refreshed.commands.some((command) => command.name === 'second'))

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'first' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    /not advertised/i,
  )

  const second = await bridge.runCommand({
    provider: 'opencode',
    command: { name: 'second' },
    rawInput: '',
    agent: agentFor(),
    signal: new AbortController().signal,
  })
  assert.equal(second.text, 'refreshed output')
})

test('a managed OpenCode command fails closed before any session or PTY work', async () => {
  const sessions = createMemorySessions()
  const ptyCalls = []
  const pty = {
    tui: true,
    async run(agent, spec) {
      ptyCalls.push({ agent, spec })
      return { text: 'must not run', needsInput: false, status: 'completed' }
    },
  }
  const bridge = createOpencodeBridge({
    sessions,
    pty,
    terminalType: 'bash',
    catalog: await makeCatalog(),
    // The host resolver reports a managed selection; the server-root/scope
    // transport is WP44 work, so this build must refuse instead of running in
    // the ambient store.
    resolveLaunch: () => ({
      context: {
        mode: 'managed',
        provider: 'opencode',
        accountId: 'opencode:work',
        bindingKey: 'binding-work',
        proof: 'global',
      },
      resolved: {
        kind: 'selection',
        accountId: 'opencode:work',
        bindingKey: 'binding-work',
        generation: 0,
        proof: 'global',
      },
    }),
  })

  await assert.rejects(
    () => bridge.runCommand({
      provider: 'opencode',
      command: { name: 'compact' },
      rawInput: '',
      agent: agentFor(),
      signal: new AbortController().signal,
    }),
    (error) => error.code === 'NOT_SUPPORTED'
      && /managed/i.test(error.message),
  )
  assert.equal(ptyCalls.length, 0, 'no managed PTY session was spawned')
  assert.equal(sessions.writes.length, 0, 'no session was created for the refused command')
})
