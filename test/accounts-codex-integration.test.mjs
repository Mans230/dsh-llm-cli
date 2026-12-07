/**
 * WP15: Codex account identity over the bounded app-server transport.
 *
 * The adapter must resolve the *same* effective `CODEX_HOME` that a legacy or
 * managed launch would use (WP08 `accountPaths`), start one bounded app-server
 * for that home, send the documented `initialize` / `account/read
 * {refreshToken:false}` frames, and project only display-safe identity.
 *
 * The fixture is a real Node child speaking newline-delimited JSON-RPC through
 * the production transport. It records every received frame and the child's
 * `CODEX_HOME`, so the test proves the real process/env seam rather than a
 * mocked RPC object. `auth.json`/keyring access is never required.
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, assertEqual } from './_assert.mjs'
import { AccountError } from '../src/accounts/types.js'
import { createCodexAccounts } from '../src/accounts/codex-accounts.js'

const PROFILE_HOME = 'C:\\Users\\me'
const DEFAULT_HOME = 'C:\\Users\\me\\.codex'
const AMBIENT_HOME = 'C:\\Users\\me\\.codex-ambient'
const WORK_HOME = 'C:\\Users\\me\\.codex-work'
const PERSONAL_HOME = 'C:\\Users\\me\\.codex-personal'
const CLIENT_INFO = { name: 'dsh-llm-cli', version: '9.9.9' }

const SIGNED_IN = { code: 0, stdout: 'Logged in using ChatGPT', stderr: '' }
const SIGNED_OUT = { code: 1, stdout: 'Not logged in', stderr: '' }
const API_KEY = { code: 0, stdout: 'API key configured - sk-abcdefSECRET123', stderr: '' }

/**
 * The fixture is embedded so this package adds exactly one test file. It:
 *   - records its `CODEX_HOME` and every received stdout frame,
 *   - answers `initialize`,
 *   - answers `account/read` from `CODEX_FIXTURE_IDENTITIES` (keyed by home),
 *   - can hang, return a JSON-RPC error, or return a non-object result.
 */
const APP_SERVER_FIXTURE = `
import { appendFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const recordDir = process.env.CODEX_FIXTURE_RECORD_DIR
const home = process.env.CODEX_HOME || 'default'
const fileName = createHash('sha256').update(home).digest('hex').slice(0, 16) + '.jsonl'
const recordFile = join(recordDir, fileName)
const record = (entry) => appendFileSync(recordFile, JSON.stringify(entry) + '\\n')

record({ event: 'start', home, pid: process.pid })

const mode = process.env.CODEX_FIXTURE_MODE || 'normal'
const identities = JSON.parse(process.env.CODEX_FIXTURE_IDENTITIES || '{}')
const fallback = {
  account: {
    type: 'chatgpt',
    email: 'owner@example.com',
    planType: 'team',
    workspaceName: 'Example Workspace',
  },
  userId: 'user-SECRET-USER',
  requiresOpenaiAuth: true,
  workspaceRouting: {
    chatgptAccountId: 'wrk-SECRET-WORKSPACE',
    backendOrigin: 'https://chatgpt.com',
    accountRoutingOverride: 'NO_CONSTRAINT',
  },
  tokens: {
    access_token: 'sk-SECRET-ACCESS',
    refresh_token: 'refresh-SECRET',
  },
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity })
reader.on('line', (line) => {
  record({ event: 'frame', raw: line })
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    return
  }
  if (mode === 'hang') return
  if (frame.id === undefined) return
  if (frame.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { userAgent: 'fixture' } }) + '\\n')
    return
  }
  if (mode === 'hang-after-initialize') return
  if (frame.method === 'account/read') {
    if (mode === 'error') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: frame.id,
        error: { code: -32600, message: 'sk-SECRET-RPC account authentication required' },
      }) + '\\n')
      return
    }
    if (mode === 'bad-result') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: 'not-an-object sk-SECRET-RESULT' }) + '\\n')
      return
    }
    const result = identities[home] || fallback
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }) + '\\n')
  }
})
`

function fixtureContext(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-codex-wp15-'))
  const script = join(dir, 'app-server.mjs')
  const recordDir = join(dir, 'records')
  mkdirSync(recordDir)
  writeFileSync(script, APP_SERVER_FIXTURE, 'utf8')
  return { dir, script, recordDir, mode }
}

async function removeDir(dir) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt === 19) throw error
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
}

async function withFixture(mode, body) {
  const ctx = fixtureContext(mode)
  try {
    await body(ctx)
  } finally {
    await removeDir(ctx.dir)
  }
}

/** Copy the process env without a real ambient Codex home. */
function baseEnv(extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() === 'CODEX_HOME') continue
    if (typeof value === 'string') env[key] = value
  }
  return { ...env, ...extra }
}

function fixtureEnv(ctx, extra = {}) {
  return baseEnv({
    CODEX_FIXTURE_MODE: ctx.mode,
    CODEX_FIXTURE_RECORD_DIR: ctx.recordDir,
    ...extra,
  })
}

function recordFile(ctx, home) {
  const name = createHash('sha256').update(home).digest('hex').slice(0, 16)
  return join(ctx.recordDir, `${name}.jsonl`)
}

function readEvents(ctx, home) {
  const file = recordFile(ctx, home)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function framesFor(ctx, home) {
  return readEvents(ctx, home)
    .filter((event) => event.event === 'frame')
    .map((event) => JSON.parse(event.raw))
}

function startFor(ctx, home) {
  return readEvents(ctx, home).find((event) => event.event === 'start')
}

function recordCount(ctx) {
  try {
    return readdirSync(ctx.recordDir).length
  } catch {
    return 0
  }
}

function fakeRunner(table, calls = []) {
  return async (route, args, options = {}) => {
    const key = options.env?.CODEX_HOME
    calls.push({
      route,
      args: [...args],
      env: { ...(options.env ?? {}) },
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    })
    const entry = table[key] ?? table.default
    if (entry === 'hang') {
      return await new Promise((_, reject) => {
        if (options.signal?.aborted) {
          reject(new Error('cancelled by fake runner'))
          return
        }
        options.signal?.addEventListener(
          'abort',
          () => reject(new Error('cancelled by fake runner')),
          { once: true },
        )
      })
    }
    if (entry instanceof Error) throw entry
    return { ...entry }
  }
}

function makeAdapter(ctx, { runCapture, env, home = PROFILE_HOME, timeoutMs = 1500, accountRead, readFile, config, clientInfo = CLIENT_INFO } = {}) {
  const options = {
    runCapture,
    accountRead,
    readFile,
    config,
    env,
    platform: 'win32',
    home,
    timeoutMs,
    appServerArgs: [ctx.script],
  }
  // `clientInfo: null` exercises the adapter's protocol-valid default.
  if (clientInfo !== null) options.clientInfo = clientInfo
  return createCodexAccounts(options)
}

function codexAccount(overrides = {}) {
  return {
    id: 'codex:work',
    provider: 'codex',
    label: 'Work',
    binding: { kind: 'codexHome', codexHome: WORK_HOME },
    authType: 'unknown',
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    source: 'manual',
    ...overrides,
  }
}

function chatgptIdentity(email, planType, workspaceName) {
  return {
    account: { type: 'chatgpt', email, planType, workspaceName },
    userId: `user-SECRET-${email}`,
    requiresOpenaiAuth: true,
    workspaceRouting: { chatgptAccountId: 'wrk-SECRET-WORKSPACE' },
    tokens: { access_token: 'sk-SECRET-ACCESS', refresh_token: 'refresh-SECRET' },
  }
}

function json(value) {
  return JSON.stringify(value)
}

function assertNoBoundaryLeak(value, message) {
  const text = json(value)
  for (const needle of [
    'sk-',
    'SECRET',
    'access_token',
    'refresh_token',
    'workspaceRouting',
    'auth.json',
    PROFILE_HOME,
    AMBIENT_HOME,
    WORK_HOME,
    PERSONAL_HOME,
  ]) {
    assert(!text.includes(needle), `${message}: ${needle} must not cross the adapter boundary`)
  }
}

async function waitFor(predicate, timeoutMs = 2500) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for the app-server fixture')
}

// ---------------------------------------------------------------------------
// Ambient host default: status and identity must use the inherited home, and
// the two frames must be exactly the documented initialize/account/read pair.
// ---------------------------------------------------------------------------
await withFixture('normal', async (ctx) => {
  const calls = []
  const readFileCalls = []
  const env = fixtureEnv(ctx, { CODEX_HOME: AMBIENT_HOME })
  const adapter = makeAdapter(ctx, {
    runCapture: fakeRunner({ [AMBIENT_HOME]: SIGNED_IN }, calls),
    env,
    readFile: (...args) => {
      readFileCalls.push(args)
      throw new Error('auth-store reads are forbidden')
    },
  })

  const result = await adapter.listAccounts({
    route: { bin: process.execPath },
    accounts: [],
    selection: 'codex:default',
  })
  assertEqual(result.status, 'ok', 'the ambient default list is ok')
  assertEqual(result.accounts.length, 1, 'only the synthesized default row is listed')
  const row = result.accounts[0]
  assertEqual(row.id, 'codex:default', 'the host-default row is synthesized')
  assertEqual(row.status, 'signed-in', 'the inherited home is signed in')
  assertEqual(row.selected, true, 'the default selection survives')
  assertEqual(
    row.identity,
    { email: 'owner@example.com', planType: 'team', workspaceName: 'Example Workspace' },
    'identity keeps only the three display fields',
  )

  assertEqual(calls.length, 1, 'one login-status probe ran')
  assertEqual(calls[0].args, ['login', 'status'], 'status is exactly `codex login status`')
  assertEqual(calls[0].env.CODEX_HOME, AMBIENT_HOME, 'the status probe uses the inherited ambient home')

  const frames = framesFor(ctx, AMBIENT_HOME)
  assertEqual(frames.length, 2, 'only initialize and account/read are sent (no quota call)')
  assertEqual(
    frames[0],
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: CLIENT_INFO } },
    'exact initialize frame',
  )
  assertEqual(
    frames[1],
    { jsonrpc: '2.0', id: 2, method: 'account/read', params: { refreshToken: false } },
    'exact account/read frame with refreshToken:false',
  )
  const start = startFor(ctx, AMBIENT_HOME)
  assertEqual(start.home, AMBIENT_HOME, 'the app-server child inherits the same effective home')

  assertEqual(readFileCalls.length, 0, 'auth.json is never read by the adapter')
  assertNoBoundaryLeak(result, 'an ambient default list')
  assert(!json(result).includes('Logged in using ChatGPT'), 'raw CLI output never crosses')
  assert(!json(result).includes('user-SECRET'), 'userId never crosses')
  assert(!json(result).includes('wrk-SECRET'), 'workspace routing id never crosses')
})

// Codex 0.172.0 requires ClientInfo.version (no serde default), so the
// adapter's own default initialize frame must carry a non-empty version even
// when the host does not supply `clientInfo`.
await withFixture('normal', async (ctx) => {
  const env = fixtureEnv(ctx, { CODEX_HOME: AMBIENT_HOME })
  const adapter = makeAdapter(ctx, {
    runCapture: fakeRunner({ [AMBIENT_HOME]: SIGNED_IN }),
    env,
    clientInfo: null,
  })
  const result = await adapter.listAccounts({ route: { bin: process.execPath }, accounts: [] })
  assertEqual(result.accounts[0].status, 'signed-in', 'the default-client read succeeds')
  const frame = framesFor(ctx, AMBIENT_HOME)[0]
  assertEqual(frame.method, 'initialize', 'the first frame is initialize')
  assertEqual(frame.params.clientInfo.name, 'dsh-llm-cli', 'the default client name is stable')
  assert(
    typeof frame.params.clientInfo.version === 'string' && frame.params.clientInfo.version.length > 0,
    'the default initialize frame includes a non-empty ClientInfo.version',
  )
})

// ---------------------------------------------------------------------------
// Two managed homes: each home gets its own app-server, environment and
// identity; selection and status survive.
// ---------------------------------------------------------------------------
await withFixture('normal', async (ctx) => {
  const identities = {
    [WORK_HOME]: chatgptIdentity('work@example.com', 'team', 'Work Workspace'),
    [PERSONAL_HOME]: chatgptIdentity('personal@example.com', 'plus', 'Personal Workspace'),
  }
  const calls = []
  const env = fixtureEnv(ctx, { CODEX_FIXTURE_IDENTITIES: json(identities) })
  const adapter = makeAdapter(ctx, {
    runCapture: fakeRunner({
      [WORK_HOME]: SIGNED_IN,
      [PERSONAL_HOME]: SIGNED_IN,
      default: SIGNED_OUT,
    }, calls),
    env,
  })

  const result = await adapter.listAccounts({
    route: { bin: process.execPath },
    accounts: [
      codexAccount({ id: 'codex:work', label: 'Work', binding: { kind: 'codexHome', codexHome: WORK_HOME } }),
      codexAccount({
        id: 'codex:personal',
        label: 'Personal',
        binding: { kind: 'codexHome', codexHome: PERSONAL_HOME },
      }),
    ],
    selection: 'codex:personal',
  })

  assertEqual(result.accounts.length, 3, 'two managed rows plus the host default')
  const work = result.accounts.find((row) => row.id === 'codex:work')
  const personal = result.accounts.find((row) => row.id === 'codex:personal')
  const host = result.accounts.find((row) => row.id === 'codex:default')
  assert(work && personal && host, 'all three rows are present')
  assertEqual(work.identity.email, 'work@example.com', 'work identity comes from its own home')
  assertEqual(personal.identity.email, 'personal@example.com', 'personal identity comes from its own home')
  assertEqual(work.identity.email === personal.identity.email, false, 'the two homes never share identity')
  assertEqual(work.selected, false, 'only the selected row is marked')
  assertEqual(personal.selected, true, 'the selected managed row survives')
  assertEqual(host.selected, false, 'the default row is not selected')
  assertEqual(host.status, 'signed-out', 'the signed-out default does not borrow a managed identity')
  assertEqual(host.identity, undefined, 'the signed-out default has no identity')
  assert(
    calls.some((call) => call.env.CODEX_HOME === DEFAULT_HOME),
    'the default probe uses the trusted profile root, not the process USERPROFILE',
  )

  assertEqual(startFor(ctx, WORK_HOME).home, WORK_HOME, 'the work app-server got the work home')
  assertEqual(startFor(ctx, PERSONAL_HOME).home, PERSONAL_HOME, 'the personal app-server got the personal home')
  assertEqual(recordCount(ctx), 2, 'only the two signed-in homes started an app-server')
  assertEqual(framesFor(ctx, WORK_HOME).length, 2, 'each home gets exactly the two frames')
  assertEqual(framesFor(ctx, PERSONAL_HOME).length, 2, 'each home gets exactly the two frames')

  const status = await adapter.statusAccount({
    route: { bin: process.execPath },
    account: personal,
  })
  assertEqual(status.status, 'signed-in', 'statusAccount re-probes the same home')
  assertEqual(status.account.selected, true, 'a listed row keeps its selection')
  assertEqual(status.account.identity.email, 'personal@example.com', 'status identity matches the home')

  assertNoBoundaryLeak(result, 'a two-home list')
})

// ---------------------------------------------------------------------------
// API-key credentials have no identity and no quota, and never start an
// app-server (the only identity source is ChatGPT's account/read).
// ---------------------------------------------------------------------------
await withFixture('normal', async (ctx) => {
  const calls = []
  const readFileCalls = []
  const env = fixtureEnv(ctx, { CODEX_HOME: AMBIENT_HOME })
  const adapter = makeAdapter(ctx, {
    runCapture: fakeRunner({ [AMBIENT_HOME]: API_KEY }, calls),
    env,
    readFile: (...args) => {
      readFileCalls.push(args)
      throw new Error('auth-store reads are forbidden')
    },
  })

  const result = await adapter.listAccounts({ route: { bin: process.execPath }, accounts: [] })
  const row = result.accounts[0]
  assertEqual(row.status, 'api-key', 'the API-key status parses')
  assertEqual(row.authType, 'api_key', 'the row is an API-key credential')
  assertEqual(row.identity, undefined, 'an API-key row has no identity')
  assertEqual(row.quota, undefined, 'an API-key row has no quota')
  assertEqual(adapter.capabilities.quota, false, 'this read adapter does not advertise quota')
  assertEqual(recordCount(ctx), 0, 'no app-server is spawned for an API-key row')
  assertEqual(calls.length, 1, 'only the status probe ran')
  assertEqual(readFileCalls.length, 0, 'auth.json is never read for an API-key row')
  assertNoBoundaryLeak(result, 'an API-key list')
  assert(!json(result).includes('abcdef'), 'the masked key value never crosses')
})

// ---------------------------------------------------------------------------
// Parse changes fail closed: login-status text and a malformed account/read
// result never become a guessed status or a leaked raw value.
// ---------------------------------------------------------------------------
await withFixture('normal', async (ctx) => {
  const env = fixtureEnv(ctx, { CODEX_HOME: AMBIENT_HOME })
  const adapter = makeAdapter(ctx, {
    runCapture: fakeRunner({
      [AMBIENT_HOME]: { code: 0, stdout: 'everything is fine sk-SECRET-OUTPUT', stderr: 'sk-SECRET-ERR' },
    }),
    env,
  })
  const result = await adapter.listAccounts({ route: { bin: process.execPath }, accounts: [] })
  assertEqual(result.accounts[0].status, 'unreadable', 'unknown status text is unreadable')
  assertEqual(result.errors[0].code, 'PARSE_CHANGED', 'unknown status text reports PARSE_CHANGED')
  assertEqual(recordCount(ctx), 0, 'no identity read follows a failed status parse')
  assert(!json(result).includes('sk-'), 'raw status output never crosses')
})

for (const mode of ['bad-result', 'error']) {
  await withFixture(mode, async (ctx) => {
    const env = fixtureEnv(ctx, { CODEX_HOME: AMBIENT_HOME })
    const adapter = makeAdapter(ctx, {
      runCapture: fakeRunner({ [AMBIENT_HOME]: SIGNED_IN }),
      env,
    })
    const result = await adapter.listAccounts({ route: { bin: process.execPath }, accounts: [] })
    const row = result.accounts[0]
    assertEqual(row.status, 'signed-in', `a ${mode} identity read keeps the credential status`)
    assertEqual(row.identity, undefined, `a ${mode} identity read is omitted`)
    assertEqual(result.errors.length, 0, 'an unavailable identity is not a provider failure')
    assertEqual(framesFor(ctx, AMBIENT_HOME)[1].method, 'account/read', 'the read was attempted')
    assert(!json(result).includes('SECRET'), `a ${mode} response never echoes its raw payload`)
  })
}

// ---------------------------------------------------------------------------
// Bounded timeout and cancellation: an app-server that never answers cannot
// hold the list open, and caller cancellation reports CANCELLED.
// ---------------------------------------------------------------------------
await withFixture('hang-after-initialize', async (ctx) => {
  const env = fixtureEnv(ctx, { CODEX_HOME: AMBIENT_HOME })
  const adapter = makeAdapter(ctx, {
    runCapture: fakeRunner({ [AMBIENT_HOME]: SIGNED_IN }),
    env,
    timeoutMs: 1500,
  })
  const started = Date.now()
  const result = await adapter.listAccounts({ route: { bin: process.execPath }, accounts: [] })
  assert(Date.now() - started < 5000, 'an unanswered identity probe is bounded')
  assertEqual(result.accounts[0].status, 'signed-in', 'identity timeout does not change credential status')
  assertEqual(result.accounts[0].identity, undefined, 'a timed-out identity is omitted')
  const frames = framesFor(ctx, AMBIENT_HOME)
  assertEqual(frames.length, 2, 'initialize and account/read were both sent')
  assertEqual(frames[1].method, 'account/read', 'the bounded call waited on account/read')
})

await withFixture('normal', async (ctx) => {
  const env = fixtureEnv(ctx, { CODEX_HOME: AMBIENT_HOME })
  const adapter = makeAdapter(ctx, {
    runCapture: fakeRunner({ [AMBIENT_HOME]: 'hang' }),
    env,
    timeoutMs: 50,
  })
  const started = Date.now()
  const result = await adapter.statusAccount({
    route: { bin: process.execPath },
    account: codexAccount({ id: 'codex:ambient', binding: { kind: 'codexHome', codexHome: AMBIENT_HOME } }),
  })
  assert(Date.now() - started < 2000, 'an unanswered status probe is bounded')
  assertEqual(result.status, 'unreadable', 'a status timeout is not a guessed status')
  assertEqual(result.code, 'TIMEOUT', 'a status timeout reports TIMEOUT')
})

await withFixture('hang-after-initialize', async (ctx) => {
  const env = fixtureEnv(ctx, { CODEX_HOME: AMBIENT_HOME })
  const adapter = makeAdapter(ctx, {
    runCapture: fakeRunner({ [AMBIENT_HOME]: SIGNED_IN }),
    env,
    timeoutMs: 10_000,
  })
  const controller = new AbortController()
  const pending = adapter.listAccounts({
    route: { bin: process.execPath },
    accounts: [],
    signal: controller.signal,
  })
  await waitFor(
    () => framesFor(ctx, AMBIENT_HOME).some((frame) => frame.method === 'account/read'),
    5000,
  )
  controller.abort()
  let failure
  try {
    await pending
  } catch (error) {
    failure = error
  }
  assert(failure instanceof AccountError, 'cancellation rejects with a typed account error')
  assertEqual(failure.code, 'CANCELLED', 'cancellation reports CANCELLED, not TIMEOUT')
})

await withFixture('normal', async (ctx) => {
  const calls = []
  const env = fixtureEnv(ctx, { CODEX_HOME: AMBIENT_HOME })
  const adapter = makeAdapter(ctx, {
    runCapture: fakeRunner({ [AMBIENT_HOME]: SIGNED_IN }, calls),
    env,
  })
  const controller = new AbortController()
  controller.abort()
  let failure
  try {
    await adapter.listAccounts({
      route: { bin: process.execPath },
      accounts: [],
      signal: controller.signal,
    })
  } catch (error) {
    failure = error
  }
  assertEqual(failure?.code, 'CANCELLED', 'a pre-aborted list rejects with CANCELLED')
  assertEqual(calls.length, 0, 'a pre-aborted list spawns no status probe')
  assertEqual(recordCount(ctx), 0, 'a pre-aborted list spawns no app-server')
})

// The adapter must stay free of direct credential-store modules.
{
  const source = readFileSync(new URL('../src/accounts/codex-accounts.js', import.meta.url), 'utf8')
  assert(!/from\s+'node:fs'/.test(source), 'the adapter imports no file-system module')
  assert(!/readFileSync\s*\(/.test(source), 'the adapter never synchronously reads a credential file')
}

console.log('accounts codex integration PASS')
