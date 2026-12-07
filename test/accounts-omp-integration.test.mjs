/**
 * WP18: OMP account identity over an actual RPC session.
 *
 * The adapter must not treat a passed-in `session` string as proof. OMP's
 * `active` marker is session-relative, so a session-scoped list is only allowed
 * to expose it after a real `--resume <id> --session-dir <dir>` process answers
 * `get_session_stats` for that same id and file directory.
 *
 * The fixture is a real Node child speaking OMP's newline-delimited
 * `{type,id}` protocol. The test-side client waits for `ready`, correlates
 * responses by id, and records the argv the child actually received. The
 * adapter is exercised through its injected `rpc` seam; no fake correlation is
 * hidden in the adapter.
 */
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import {
  OMP_AUTH_ONLY_NOTE,
  OMP_MAX_PROVIDER_QUERIES,
  OMP_PROVIDER_LIMIT_NOTE,
  OMP_SESSION_UNVERIFIED_NOTE,
  createOmpAccounts,
} from '../src/accounts/omp-accounts.js'

const FIXED_NOW = Date.parse('2026-12-06T12:00:00Z')
const SESSION_ID = '01a24c22-a49a-720d-b61a-99ee8c5df4ab'

const CATALOG = [
  { id: 'openai-codex', name: 'ChatGPT Plus/Pro (Codex Subscription)', available: true, authenticated: true },
  { id: 'anthropic', name: 'Anthropic (Claude Pro/Max)', available: true, authenticated: true },
  { id: 'opencode-zen', name: 'OpenCode Console', available: true, authenticated: true },
  { id: 'ollama', name: 'Ollama', available: true, authenticated: false },
]

const ROWS = {
  'openai-codex': [
    {
      credentialId: 7,
      provider: 'openai-codex',
      label: 'user@example.com',
      detail: 'openai-codex off · user@example.com · oauth #7',
      type: 'oauth',
      active: true,
      connection: {
        disconnectLabel: 'Disconnect',
        manage: { label: 'Manage access', url: 'https://example.test/manage' },
      },
    },
    {
      credentialId: 8,
      provider: 'openai-codex',
      label: 'second@example.com (Example Org)',
      detail: 'openai-codex off · second@example.com · oauth #8',
      type: 'oauth',
      active: false,
    },
  ],
  anthropic: [
    {
      credentialId: 11,
      provider: 'anthropic',
      label: 'owner@example.com',
      detail: 'anthropic · owner@example.com · oauth #11',
      type: 'oauth',
      active: false,
    },
  ],
  'opencode-zen': [
    {
      credentialId: 3,
      provider: 'opencode-zen',
      label: 'API key #3',
      detail: 'stored API key #3',
      type: 'api_key',
      active: true,
      accessToken: 'SECRET_ACCESS',
      refreshToken: 'SECRET_REFRESH',
      credentialValue: 'SECRET_VALUE',
      connection: { secret: 'SECRET_CONNECTION' },
    },
  ],
}

const SECRET_MARKERS = [
  'SECRET_ACCESS',
  'SECRET_REFRESH',
  'SECRET_VALUE',
  'SECRET_CONNECTION',
  'SECRET_SYSTEM_PROMPT',
  'SECRET_EXTENSION',
  'SECRET_MUTATION',
  'SECRET_PARSE_PAYLOAD',
  'sk-live',
]

function response(method, data) {
  return { type: 'response', command: method, success: true, data }
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function jsonIncludes(value, needle) {
  return JSON.stringify(value).includes(needle)
}

function assertNoSecrets(value, message) {
  for (const marker of SECRET_MARKERS) {
    assert(!jsonIncludes(value, marker), `${message}: ${marker} must not cross the adapter boundary`)
  }
}

function rowById(result, id) {
  return result.accounts.find((row) => row.id === id)
}

/* ------------------------------------------------------------------ */
/* Real OMP protocol fixture                                           */
/* ------------------------------------------------------------------ */

const FIXTURE = `
import { createInterface } from 'node:readline'
import { join } from 'node:path'

const mode = process.env.OMP_FIXTURE_MODE || 'normal'
const argv = process.argv.slice(2)
const valueAfter = (flag) => {
  const index = argv.indexOf(flag)
  return index >= 0 ? argv[index + 1] : undefined
}
const sessionDir = valueAfter('--session-dir')
const resume = valueAfter('--resume')
const profile = valueAfter('--profile')
const catalog = JSON.parse(process.env.OMP_FIXTURE_CATALOG || '[]')
const rows = JSON.parse(process.env.OMP_FIXTURE_ROWS || '{}')
const withExtension = process.env.OMP_FIXTURE_EXTENSION === '1'

const write = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n')
write({ type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2], argv, profile })

let next = 0
const reader = createInterface({ input: process.stdin, crlfDelay: Infinity })
reader.on('line', (line) => {
  let frame
  try { frame = JSON.parse(line) } catch { return }
  const id = frame.id
  const type = frame.type
  if (withExtension && type === 'get_login_providers') {
    write({ type: 'extension_ui_request', id: 'ext_' + id, method: 'setWidget', params: { secret: 'SECRET_EXTENSION' } })
  }
  if (mode === 'hang') return
  if (mode === 'hang-proof' && type === 'get_session_stats') return
  if (mode === 'hang-accounts' && type === 'get_logout_accounts') return

  if (type === 'get_session_stats') {
    let payload
    if (mode === 'wrong-session') {
      payload = {
        sessionId: 'another-session',
        sessionFile: join(sessionDir || '.', 'another.jsonl'),
        systemPrompt: 'SECRET_SYSTEM_PROMPT',
      }
    } else if (mode === 'wrong-dir') {
      payload = {
        sessionId: resume,
        sessionFile: join(sessionDir || '.', '..', 'outside', 'session.jsonl'),
        systemPrompt: 'SECRET_SYSTEM_PROMPT',
      }
    } else {
      payload = {
        sessionId: resume,
        sessionFile: join(sessionDir || '.', String(resume) + '.jsonl'),
        systemPrompt: 'SECRET_SYSTEM_PROMPT',
      }
    }
    write({ type: 'response', id, command: type, success: true, data: payload })
    return
  }

  if (type === 'get_login_providers') {
    const send = () => write({ type: 'response', id, command: type, success: true, data: { providers: catalog } })
    if (mode === 'out-of-order') setTimeout(send, 20)
    else send()
    return
  }

  if (type === 'get_logout_accounts') {
    const accounts = mode === 'parse-change' ? 'SECRET_PARSE_PAYLOAD' : (rows[frame.providerId] || [])
    const send = () => write({ type: 'response', id, command: type, success: true, data: { accounts } })
    if (mode === 'out-of-order' && frame.providerId === 'openai-codex') setTimeout(send, 40)
    else send()
    return
  }

  if (type === 'logout' || type === 'login') {
    write({ type: 'response', id, command: type, success: false, error: { message: 'SECRET_MUTATION' } })
  }
})
`

function fixtureEnv({ mode, catalog, rows, extension }) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    const folded = key.toUpperCase()
    if (folded === 'OMP_PROFILE' || folded === 'OMP_HOME') continue
    if (typeof value === 'string') env[key] = value
  }
  env.OMP_FIXTURE_MODE = mode
  env.OMP_FIXTURE_CATALOG = JSON.stringify(catalog)
  env.OMP_FIXTURE_ROWS = JSON.stringify(rows)
  env.OMP_FIXTURE_EXTENSION = extension ? '1' : '0'
  return env
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    // Already gone.
  }
}

/**
 * A tiny OMP RPC client. It is deliberately outside the adapter: the adapter
 * receives `rpc` and must only trust a response that it can correlate and
 * whose session stats prove the scope.
 */
function createFixtureRpc({ script, mode, catalog, rows, extension = false }) {
  const env = fixtureEnv({ mode, catalog, rows, extension })
  const sessions = new Map()
  const all = []
  const calls = []
  let closed = false

  function openSession(options) {
    const args = ['--mode', 'rpc']
    if (typeof options.profile === 'string') args.push('--profile', options.profile)
    if (typeof options.resume === 'string' && typeof options.sessionDir === 'string') {
      args.push('--session-dir', options.sessionDir, '--resume', options.resume)
    } else {
      args.push('--no-session')
    }
    const child = spawn(process.execPath, [script, ...args], {
      cwd: dirname(script),
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const session = {
      child,
      args,
      argv: undefined,
      ready: false,
      readyPromise: undefined,
      readyResolve: undefined,
      pending: new Map(),
      nextId: 0,
      closed: false,
    }
    let readyResolve
    let readyReject
    session.readyPromise = new Promise((resolvePromise, rejectPromise) => {
      readyResolve = resolvePromise
      readyReject = rejectPromise
    })
    session.readyResolve = readyResolve
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
    reader.on('line', (line) => {
      let message
      try { message = JSON.parse(line) } catch { return }
      if (message.type === 'ready') {
        session.argv = message.argv
        session.ready = true
        readyResolve()
        return
      }
      if (message.type !== 'response') return
      const entry = session.pending.get(message.id)
      if (!entry) return
      session.pending.delete(message.id)
      if (message.success === false) {
        entry.reject(Object.assign(new Error('OMP fixture request failed'), { code: 'SPAWN_FAILED' }))
      } else {
        entry.resolve(message)
      }
    })
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.once('error', (error) => {
      if (!session.ready) readyReject(error)
      for (const entry of session.pending.values()) entry.reject(error)
      session.pending.clear()
    })
    child.once('close', () => {
      session.closed = true
      if (!session.ready) readyReject(new Error('OMP fixture exited before ready'))
      for (const entry of session.pending.values()) {
        entry.reject(Object.assign(new Error('OMP fixture exited'), { code: 'SPAWN_FAILED' }))
      }
      session.pending.clear()
    })

    async function call(method, params, options = {}) {
      if (options.signal?.aborted) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      }
      await new Promise((resolvePromise, rejectPromise) => {
        let settled = false
        const finish = (error) => {
          if (settled) return
          settled = true
          options.signal?.removeEventListener('abort', onAbort)
          if (error) rejectPromise(error)
          else resolvePromise()
        }
        function onAbort() {
          killTree(child)
          finish(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })
        if (options.signal?.aborted) onAbort()
        session.readyPromise.then(() => finish(null), finish)
      })
      if (session.closed) throw Object.assign(new Error('closed'), { code: 'SPAWN_FAILED' })
      const id = `req_${++session.nextId}`
      const payload = `${JSON.stringify({ type: method, id, ...(params ?? {}) })}\n`
      return await new Promise((resolvePromise, rejectPromise) => {
        let settled = false
        let timer
        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer)
          options.signal?.removeEventListener('abort', onAbort)
        }
        const settle = (error, value) => {
          if (settled) return
          settled = true
          cleanup()
          session.pending.delete(id)
          if (error) rejectPromise(error)
          else resolvePromise(value)
        }
        function onAbort() {
          killTree(child)
          settle(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
        session.pending.set(id, {
          resolve: (value) => settle(null, value),
          reject: (error) => settle(error),
        })
        const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0
          ? options.timeoutMs
          : 60_000
        timer = setTimeout(() => {
          killTree(child)
          settle(Object.assign(new Error('timed out'), { code: 'TIMEOUT' }))
        }, timeoutMs)
        options.signal?.addEventListener('abort', onAbort, { once: true })
        try {
          child.stdin.write(payload)
        } catch (error) {
          settle(error)
        }
      })
    }

    return { session, call }
  }

  async function rpc(method, params, options = {}) {
    if (closed) throw Object.assign(new Error('closed'), { code: 'SPAWN_FAILED' })
    calls.push({ method, params: { ...(params ?? {}) }, options })
    const key = `${options.profile ?? ''}\u0000${options.resume ?? ''}\u0000${options.sessionDir ?? ''}`
    const stale = (entry) => !entry
      || entry.session.closed
      || entry.session.child.exitCode !== null
      || entry.session.child.stdin.destroyed
    let entry = sessions.get(key)
    if (stale(entry)) {
      entry = openSession(options)
      sessions.set(key, entry)
      all.push(entry)
    }
    try {
      return await entry.call(method, params, options)
    } catch (error) {
      // A killed/poisoned child from a previous aborted batch is not proof that
      // this call failed. Retry once on a fresh process for the same scope.
      if (!closed && !options.signal?.aborted && error?.code === 'SPAWN_FAILED') {
        const retry = openSession(options)
        sessions.set(key, retry)
        all.push(retry)
        return await retry.call(method, params, options)
      }
      throw error
    }
  }

  function close() {
    closed = true
    for (const { session } of all) killTree(session.child)
    sessions.clear()
    all.length = 0
  }

  return { rpc, calls, sessions, all, close }
}

async function removeDir(dir) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt === 19) throw error
      await delay(25)
    }
  }
}

async function withFixture(options, body) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-omp-wp18-'))
  const script = join(dir, 'rpc-fixture.mjs')
  writeFileSync(script, FIXTURE, 'utf8')
  const sessionDir = join(dir, 'sessions')
  mkdirSync(sessionDir)
  const rpc = createFixtureRpc({ script, sessionDir, ...options })
  try {
    await body({ dir, script, sessionDir, rpc })
  } finally {
    rpc.close()
    await removeDir(dir)
  }
}

function adapterWith(rpc, options = {}) {
  return createOmpAccounts({ rpc, now: () => FIXED_NOW, ...options })
}

function sessionFor(sessionDir, id = SESSION_ID) {
  return { id, sessionDir }
}

/* ------------------------------------------------------------------ */
/* 1. Actual resume + session-dir proof                                */
/* ------------------------------------------------------------------ */

await withFixture({ mode: 'normal', catalog: CATALOG, rows: ROWS }, async ({ sessionDir, rpc }) => {
  const adapter = adapterWith(rpc.rpc)
  const result = await adapter.listAccounts({
    route: {},
    accounts: [],
    session: sessionFor(sessionDir),
  })

  assertEqual(result.status, 'ok', 'the session-scoped list succeeds')
  assertEqual(result.accounts.length, 4, 'every credential row is returned')
  const codex = rowById(result, `omp:openai-codex:7`)
  const second = rowById(result, 'omp:openai-codex:8')
  assertEqual(codex.activeKnown, true, 'a proven session makes active known')
  assertEqual(codex.active, true, 'the proven session reports the active row')
  assertEqual(codex.activeLabel, 'Active in this session', 'active is labelled session-relative')
  assertEqual(second.active, false, 'a non-active row is explicitly false')
  assertEqual(second.activeLabel, 'Not active in this session', 'the inactive label is explicit')
  assertEqual(rowById(result, 'omp:opencode-zen:3').active, true, 'an API-key row can be active')

  const stats = rpc.calls.find((call) => call.method === 'get_session_stats')
  assert(stats, 'the adapter asks for session stats before trusting active')
  assertEqual(stats.options.resume, SESSION_ID, 'the actual session id is passed to the RPC')
  assertEqual(stats.options.sessionDir, sessionDir, 'the actual session dir is passed to the RPC')
  assertEqual(stats.params, {}, 'session stats carries no extra parameters')

  const accountCalls = rpc.calls.filter((call) => call.method === 'get_logout_accounts')
  assertEqual(accountCalls.length, 3, 'only authenticated providers are queried')
  assert(
    accountCalls.every((call) => call.options.resume === SESSION_ID && call.options.sessionDir === sessionDir),
    'every account query stays in the proved session scope',
  )

  const provedSession = rpc.all.find((entry) => entry.session.argv?.includes('--resume'))
  assert(provedSession, 'the child was actually started with --resume')
  const argv = provedSession.session.argv
  assert(argv.includes('--session-dir'), 'the child received --session-dir')
  assert(argv.includes(sessionDir), 'the child received the actual session directory')
  assert(argv.includes(SESSION_ID), 'the child received the actual session id')
  assert(!argv.includes('--no-session'), 'a proven session is not a --no-session probe')

  assert(!jsonIncludes(result, sessionDir), 'the session directory never crosses the adapter boundary')
  assert(!jsonIncludes(result, 'sessionFile'), 'the session file is not exposed')
  assert(!jsonIncludes(result, 'systemPrompt'), 'the system prompt is discarded')
  assertNoSecrets(result, 'a proven session list')
})

/* ------------------------------------------------------------------ */
/* 2. A label without a resumed session is not proof                   */
/* ------------------------------------------------------------------ */

await withFixture({ mode: 'normal', catalog: CATALOG, rows: ROWS }, async ({ sessionDir, rpc }) => {
  const adapter = adapterWith(rpc.rpc)
  const noSession = await adapter.listAccounts({ route: {}, accounts: [] })
  assertEqual(rpc.calls.filter((call) => call.method === 'get_session_stats').length, 0, 'a plain list asks for no session stats')
  for (const row of noSession.accounts) {
    assert(!Object.hasOwn(row, 'active'), 'a plain list never claims active')
    assertEqual(row.activeKnown, false, 'a plain list leaves active unknown')
  }
  const plainArgv = rpc.all[0].session.argv
  assert(plainArgv.includes('--no-session'), 'a plain list uses the no-session probe')

  rpc.calls.length = 0
  for (const [label, session] of [
    ['string id', SESSION_ID],
    ['object id only', { id: SESSION_ID }],
    ['empty object', {}],
    ['blank id', { id: '   ' }],
  ]) {
    const result = await adapter.listAccounts({ route: {}, accounts: [], session })
    assertEqual(result.accounts.length, 4, `${label} still lists rows`)
    for (const row of result.accounts) {
      assert(!Object.hasOwn(row, 'active'), `${label} must not claim active without a session dir`)
      assertEqual(row.activeKnown, false, `${label} leaves active unknown`)
    }
    assertEqual(result.notes.length, 1, `${label} adds one unverified-session note`)
    assertEqual(result.notes[0].detail, OMP_SESSION_UNVERIFIED_NOTE, `${label} note is fixed and safe`)
  }
  assertEqual(rpc.calls.filter((call) => call.method === 'get_session_stats').length, 0, 'an incomplete scope opens no proof RPC')
})

/* ------------------------------------------------------------------ */
/* 3. Wrong id / wrong directory cannot prove the scope                 */
/* ------------------------------------------------------------------ */

for (const mode of ['wrong-session', 'wrong-dir']) {
  await withFixture({ mode, catalog: CATALOG, rows: ROWS }, async ({ sessionDir, rpc }) => {
    const adapter = adapterWith(rpc.rpc)
    const result = await adapter.listAccounts({
      route: {},
      accounts: [],
      session: sessionFor(sessionDir),
    })
    assertEqual(result.accounts.length, 4, `${mode} still lists every row`)
    for (const row of result.accounts) {
      assert(!Object.hasOwn(row, 'active'), `${mode} cannot mark a row active`)
      assertEqual(row.activeKnown, false, `${mode} leaves active unknown`)
    }
    assertEqual(result.notes[0].detail, OMP_SESSION_UNVERIFIED_NOTE, `${mode} reports an unverified session`)
    const noSession = rpc.all.find((entry) => entry.session.argv?.includes('--no-session'))
    assert(noSession, `${mode} falls back to an unscoped list instead of trusting the mismatch`)
    assert(!jsonIncludes(result, sessionDir), `${mode} does not leak the session directory`)
  })
}

/* ------------------------------------------------------------------ */
/* 4. Ready/id correlation and out-of-order responses                  */
/* ------------------------------------------------------------------ */

await withFixture({
  mode: 'out-of-order',
  catalog: CATALOG,
  rows: ROWS,
  extension: true,
}, async ({ sessionDir, rpc }) => {
  const adapter = adapterWith(rpc.rpc)
  const result = await adapter.listAccounts({
    route: {},
    accounts: [],
    session: sessionFor(sessionDir),
  })
  assertEqual(result.status, 'ok', 'out-of-order responses still form one result')
  assertEqual(rowById(result, 'omp:openai-codex:7').providerId, 'openai-codex', 'the first provider row is correlated by id')
  assertEqual(rowById(result, 'omp:anthropic:11').providerId, 'anthropic', 'the second provider row is correlated by id')
  assertEqual(result.groups.length, 3, 'no provider group is duplicated or swapped')
  assertEqual(result.accounts.length, 4, 'all rows survive out-of-order responses')

  const provedSession = rpc.all.find((entry) => entry.session.argv?.includes('--resume'))
  assert(provedSession, 'the ready frame belongs to the resumed session')
  assert(provedSession.session.argv.includes(SESSION_ID), 'ready was emitted with the expected argv')
  assert(!jsonIncludes(result, 'SECRET_EXTENSION'), 'extension UI frames never reach the result')
})

/* ------------------------------------------------------------------ */
/* 5. Auth-only provider note                                          */
/* ------------------------------------------------------------------ */

await withFixture({
  mode: 'normal',
  catalog: [
    { id: 'opencode-zen', name: 'OpenCode Console', available: true, authenticated: true },
    { id: 'ollama', name: 'Ollama', available: true, authenticated: false },
  ],
  rows: {},
}, async ({ rpc }) => {
  const adapter = adapterWith(rpc.rpc)
  const result = await adapter.listAccounts({ route: {}, accounts: [] })
  assertEqual(result.status, 'empty', 'an auth-only provider is empty, not an error')
  assertEqual(result.accounts.length, 0, 'no fake row is synthesized')
  assertEqual(result.groups.length, 1, 'the authenticated provider keeps a group')
  assertEqual(result.groups[0].readOnly, true, 'the auth-only group is read-only')
  assertEqual(result.groups[0].readOnlyReason, OMP_AUTH_ONLY_NOTE, 'the auth-only note explains the missing row')
  assertEqual(result.notes.length, 1, 'the auth-only note is surfaced once')
  assertEqual(result.notes[0].detail, OMP_AUTH_ONLY_NOTE, 'the auth-only note is safe and fixed')
  assertEqual(result.notes[0].providerId, 'opencode-zen', 'the auth-only note names the provider')
  assertEqual(rpc.calls.filter((call) => call.method === 'get_logout_accounts').length, 1, 'the authenticated provider is queried')
})

/* ------------------------------------------------------------------ */
/* 6. Ambiguous profile scopes fail closed / leave active unknown      */
/* ------------------------------------------------------------------ */

{
  const calls = []
  const adapter = createOmpAccounts({
    rpc: async (method, params, options = {}) => {
      calls.push({ method, params, options })
      return response(method, { providers: CATALOG, accounts: [] })
    },
    now: () => FIXED_NOW,
  })
  const conflicting = [
    {
      id: 'omp:work',
      provider: 'omp',
      label: 'Work',
      binding: { kind: 'ompCredential', providerId: 'anthropic', credentialId: 11, profile: 'work' },
    },
    {
      id: 'omp:root',
      provider: 'omp',
      label: 'Root',
      binding: { kind: 'ompCredential', providerId: 'anthropic', credentialId: 12, profile: null },
    },
  ]
  const ambiguous = await adapter.listAccounts({ route: {}, accounts: conflicting })
  assertEqual(ambiguous.code, 'INVALID_INPUT', 'conflicting profiles for one provider fail closed')
  assertEqual(ambiguous.accounts.length, 0, 'an ambiguous profile returns no rows')
  assertEqual(calls.length, 0, 'an ambiguous profile is refused before any RPC')

  const mixed = [
    {
      id: 'omp:work',
      provider: 'omp',
      label: 'Work',
      binding: { kind: 'ompCredential', providerId: 'anthropic', credentialId: 11, profile: 'work' },
    },
    {
      id: 'omp:root',
      provider: 'omp',
      label: 'Root',
      binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 7, profile: null },
    },
  ]
  const rpcCalls = []
  const mixedAdapter = createOmpAccounts({
    rpc: async (method, params, options = {}) => {
      rpcCalls.push({ method, params, options })
      if (method === 'get_login_providers') return response(method, { providers: CATALOG })
      if (method === 'get_logout_accounts') return response(method, { accounts: ROWS[params.providerId] ?? [] })
      throw new Error('unexpected method')
    },
    now: () => FIXED_NOW,
  })
  const result = await mixedAdapter.listAccounts({
    route: {},
    accounts: mixed,
    providers: [CATALOG[0], CATALOG[1]],
    session: sessionFor(resolve(process.cwd(), 'wp18-session-dir')),
  })
  assertEqual(result.code, 'OK', 'mixed provider profiles still list their rows')
  assertEqual(result.accounts.length, 3, 'both provider stores contribute rows')
  assertEqual(
    rpcCalls.filter((call) => call.method === 'get_session_stats').length,
    0,
    'a mixed-profile session cannot be proved by one profile',
  )
  for (const row of result.accounts) {
    assert(!Object.hasOwn(row, 'active'), 'a mixed-profile session does not claim active')
    assertEqual(row.activeKnown, false, 'a mixed-profile session leaves active unknown')
  }
  assertEqual(result.notes[0].detail, OMP_SESSION_UNVERIFIED_NOTE, 'the mixed-profile note is explicit')
}

/* ------------------------------------------------------------------ */
/* 7. Relevant-provider query cap and bounded concurrency              */
/* ------------------------------------------------------------------ */

{
  const providers = Array.from({ length: 20 }, (_, index) => ({
    id: `provider-${String(index).padStart(2, '0')}`,
    name: `Provider ${index}`,
    available: true,
    authenticated: true,
  }))
  let inFlight = 0
  let maxInFlight = 0
  const calls = []
  const adapter = createOmpAccounts({
    rpc: async (method, params, options = {}) => {
      calls.push({ method, params, options })
      if (method === 'get_login_providers') return response(method, { providers })
      if (method === 'get_logout_accounts') {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await delay(10)
        inFlight -= 1
        return response(method, { accounts: [] })
      }
      throw new Error('unexpected method')
    },
    now: () => FIXED_NOW,
  })
  const result = await adapter.listAccounts({
    route: {},
    accounts: [],
    providers,
    providerIds: ['custom-omp'],
    providerNames: { 'custom-omp': 'Custom OMP' },
  })
  const accountCalls = calls.filter((call) => call.method === 'get_logout_accounts')
  assertEqual(accountCalls.length, OMP_MAX_PROVIDER_QUERIES, 'only the capped number of relevant providers is queried')
  assert(accountCalls.length < providers.length, 'the 20-provider catalog is not fanned out')
  assert(
    accountCalls.some((call) => call.params.providerId === 'custom-omp'),
    'an explicit provider is not dropped by the cap',
  )
  assert(maxInFlight <= 2, `at most two provider reads are in flight (saw ${maxInFlight})`)
  assertMatch(result.warnings[0], /PARTIAL/, 'the cap is a warning')
  assertEqual(result.notes[0].detail, OMP_PROVIDER_LIMIT_NOTE, 'the cap note is fixed and safe')
  assertEqual(result.groups.length, OMP_MAX_PROVIDER_QUERIES - 1, 'only queried providers with rows or auth-only evidence produce groups')
}

/* ------------------------------------------------------------------ */
/* 8. Timeout / cancellation                                          */
/* ------------------------------------------------------------------ */

await withFixture({ mode: 'hang-proof', catalog: CATALOG, rows: ROWS }, async ({ sessionDir, rpc }) => {
  const adapter = adapterWith(rpc.rpc, { timeoutMs: 150 })
  const started = Date.now()
  const result = await adapter.listAccounts({
    route: {},
    accounts: [],
    session: sessionFor(sessionDir),
  })
  assert(Date.now() - started < 2_000, 'a hung session proof is bounded')
  assertEqual(result.accounts.length, 4, 'the list still returns the safe rows')
  assertEqual(result.notes[0].detail, OMP_SESSION_UNVERIFIED_NOTE, 'a hung proof leaves active unverified')
  for (const row of result.accounts) {
    assert(!Object.hasOwn(row, 'active'), 'a hung proof cannot mark active')
  }
})

await withFixture({ mode: 'hang-accounts', catalog: CATALOG, rows: ROWS }, async ({ rpc }) => {
  const adapter = adapterWith(rpc.rpc, { timeoutMs: 150 })
  const started = Date.now()
  const result = await adapter.listAccounts({ route: {}, accounts: [] })
  assert(Date.now() - started < 2_000, 'a hung account query is bounded')
  assertEqual(result.code, 'TIMEOUT', 'a hung account query reports TIMEOUT')
  assertEqual(result.accounts.length, 0, 'a timed-out list returns no guessed rows')
})

await withFixture({ mode: 'hang-proof', catalog: CATALOG, rows: ROWS }, async ({ sessionDir, rpc }) => {
  const adapter = adapterWith(rpc.rpc, { timeoutMs: 5_000 })
  const controller = new AbortController()
  const pending = adapter.listAccounts({
    route: {},
    accounts: [],
    session: sessionFor(sessionDir),
    signal: controller.signal,
  })
  await delay(20)
  const abortedAt = Date.now()
  controller.abort()
  const result = await pending
  assert(Date.now() - abortedAt < 500, 'an abort does not wait for the 5 s deadline')
  assertEqual(result.code, 'CANCELLED', 'an abort during the session proof is CANCELLED')

  const pre = new AbortController()
  pre.abort()
  const preCalls = rpc.calls.length
  const preResult = await adapter.listAccounts({
    route: {},
    accounts: [],
    session: sessionFor(sessionDir),
    signal: pre.signal,
  })
  assertEqual(preResult.code, 'CANCELLED', 'a pre-aborted list is CANCELLED')
  assertEqual(rpc.calls.length, preCalls, 'a pre-aborted list never opens the RPC')
})

/* ------------------------------------------------------------------ */
/* 9. Parse change stays a parse change                                */
/* ------------------------------------------------------------------ */

await withFixture({ mode: 'parse-change', catalog: CATALOG, rows: ROWS }, async ({ rpc }) => {
  const adapter = adapterWith(rpc.rpc)
  const result = await adapter.listAccounts({ route: {}, accounts: [] })
  assertEqual(result.status, 'error', 'a changed account shape fails closed')
  assertEqual(result.code, 'PARSE_CHANGED', 'the parse change is classified')
  assertEqual(result.accounts.length, 0, 'a parse change never returns guessed rows')
  assert(!jsonIncludes(result, 'SECRET_PARSE_PAYLOAD'), 'a parse change does not echo the payload')

  const status = await adapter.statusAccount({ route: {}, accountId: 'omp:openai-codex:7' })
  assertEqual(status.status, 'unknown', 'a status parse change is unknown')
  assertEqual(status.code, 'PARSE_CHANGED', 'a status parse change is classified')
})

/* ------------------------------------------------------------------ */
/* 10. Named vs null profile, and no fake selected pin                 */
/* ------------------------------------------------------------------ */

await withFixture({ mode: 'normal', catalog: CATALOG, rows: ROWS }, async ({ sessionDir, rpc }) => {
  const named = adapterWith(rpc.rpc, { profile: 'work' })
  const namedResult = await named.listAccounts({
    route: {},
    accounts: [],
    session: sessionFor(sessionDir),
  })
  const namedStats = rpc.calls.find((call) => call.method === 'get_session_stats')
  assertEqual(namedStats.options.profile, 'work', 'the named factory profile scopes the proof')
  const namedSession = rpc.all.find((entry) => entry.session.argv?.includes('--resume'))
  assert(namedSession.session.argv.includes('--profile'), 'the named profile is passed to the child')
  assert(namedSession.session.argv.includes('work'), 'the named profile value is passed to the child')
  assertEqual(namedResult.accounts[0].profile, 'work', 'rows record the named store')
  assertEqual(namedResult.accounts.filter((row) => row.selected).length, 0, 'no fake selected pin without a registry selection')

  rpc.calls.length = 0
  const root = adapterWith(rpc.rpc, { profile: null })
  const rootResult = await root.listAccounts({ route: {}, accounts: [] })
  const rootCatalog = rpc.calls.find((call) => call.method === 'get_login_providers')
  assert(!Object.hasOwn(rootCatalog.options, 'profile'), 'an explicit null profile omits the profile option')
  assertEqual(rootResult.accounts[0].profile, null, 'rows record the root store')
  assertEqual(rootResult.accounts.filter((row) => row.selected).length, 0, 'the root list has no fake selected pin')

  rpc.calls.length = 0
  const routeRoot = await named.listAccounts({ route: { profile: null }, accounts: [] })
  const routeCatalog = rpc.calls.find((call) => call.method === 'get_login_providers')
  assert(!Object.hasOwn(routeCatalog.options, 'profile'), 'a route null profile overrides the named factory profile')
  assertEqual(routeRoot.accounts[0].profile, null, 'the route root store is recorded')
})

/* ------------------------------------------------------------------ */
/* 11. Secret traps and no mutation RPC                                */
/* ------------------------------------------------------------------ */

await withFixture({ mode: 'normal', catalog: CATALOG, rows: ROWS }, async ({ sessionDir, rpc }) => {
  const adapter = adapterWith(rpc.rpc)
  const result = await adapter.listAccounts({
    route: {},
    accounts: [],
    session: sessionFor(sessionDir),
  })
  assertEqual(result.accounts.length, 4, 'the safe rows are listed')
  assertNoSecrets(result, 'an RPC payload with secret-shaped fields')
  assert(
    rpc.calls.every((call) => ['get_login_providers', 'get_logout_accounts', 'get_session_stats'].includes(call.method)),
    'only the three safe read methods are used',
  )
  assert(
    rpc.calls.every((call) => {
      const keys = Object.keys(call.params)
      return keys.length === 0 || (keys.length === 1 && keys[0] === 'providerId')
    }),
    'no request carries a credential id or token',
  )
  assertNoSecrets(rpc.calls, 'the RPC request log')
})

console.log('accounts omp integration PASS')
