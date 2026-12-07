/**
 * Read-only Grok account adapter. The suite uses temporary homes and a fake
 * `grok models` runner; it never signs in, starts a turn or touches the real
 * Grok credential store.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, assertEqual } from './_assert.mjs'
import { projectAccountView } from '../src/accounts/adapter.js'
import { createGrokAccounts } from '../src/accounts/grok-accounts.js'

const SIGNED_IN = 'You are logged in with grok.com.\n\nDefault model: grok-4.7\n'
const API_KEY = 'You are using XAI_API_KEY.\n\nDefault model: grok-4.6\n'
const NOT_AUTHENTICATED = 'You are not authenticated.\n\nDefault model: grok-4.6\n'
const PARSE_CHANGED = 'Welcome back! A new status format.\n'

const FIXED_NOW = Date.parse('2026-12-06T12:00:00Z')
const FUTURE = '2026-12-07T12:00:00Z'
const PAST = '2026-12-05T12:00:00Z'

const root = mkdtempSync(join(tmpdir(), 'dsh-grok-accounts-'))
const defaultHome = join(root, 'default')
const workHome = join(root, 'work')
const keyHome = join(root, 'key')
const notAuthHome = join(root, 'not-auth')
const parseHome = join(root, 'parse')
const missingHome = join(root, 'missing')
const badHome = join(root, 'bad')
const expiredHome = join(root, 'expired')
const explicitKeyHome = join(root, 'explicit-key')
const authTypeKeyHome = join(root, 'auth-type-key')

function makeHome(path) {
  mkdirSync(path, { recursive: true })
  return path
}

function writeAuth(home, value) {
  makeHome(home)
  writeFileSync(join(home, 'auth.json'), typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
}

function authDocument(overrides = {}) {
  return {
    'https://auth.x.ai::principal': {
      key: 'sk-access-secret-never-return',
      refresh_token: 'refresh-secret-never-return',
      department: 'not-on-the-allowlist',
      email: 'alice@example.com',
      principal_type: 'User',
      team_id: 'team-123',
      expires_at: FUTURE,
      auth_mode: 'oidc',
      ...overrides,
    },
  }
}

function makeRunner(responses, calls = []) {
  return async (route, args, options) => {
    calls.push({
      route,
      args,
      options: { ...options, env: { ...options.env } },
    })
    const key = options.env.GROK_HOME ?? '__default__'
    const response = responses[key] ?? responses.__default__
    if (response instanceof Error) throw response
    if (typeof response === 'function') return response()
    if (response && response.hang) return new Promise(() => {})
    if (response && typeof response === 'object') {
      return { code: response.code ?? 0, stdout: response.stdout ?? '', stderr: '' }
    }
    return { code: 0, stdout: response ?? '', stderr: '' }
  }
}

function account(id, home, label) {
  return {
    id,
    provider: 'grok',
    label,
    binding: { kind: 'grokHome', grokHome: home },
    authType: 'oauth',
  }
}

try {
  makeHome(defaultHome)
  makeHome(workHome)
  writeAuth(defaultHome, authDocument({ email: 'host@example.com' }))
  writeAuth(workHome, authDocument({ email: 'work@example.com' }))
  writeAuth(badHome, '{ this is not json')
  writeAuth(expiredHome, authDocument({ email: 'old@example.com', expires_at: PAST }))
  writeAuth(notAuthHome, {})
  writeAuth(parseHome, authDocument({ email: 'parse@example.com' }))
  makeHome(keyHome)
  makeHome(missingHome)
  makeHome(explicitKeyHome)
  makeHome(authTypeKeyHome)

  const baseEnv = {
    PATH: 'C:\\bin',
    USERPROFILE: root,
    XAI_API_KEY: 'ambient-xai-secret',
    GROK_CODE_XAI_API_KEY: 'ambient-grok-code-secret',
    GROK_AUTH: 'ambient-grok-auth-secret',
    GROK_DEPLOYMENT_KEY: 'ambient-deployment-secret',
    GROK_HOME: 'C:\\ambient-grok-home',
    KEEP_ME: 'kept',
  }
  const envBefore = JSON.stringify(baseEnv)

  // Signed-in host default plus one profile: both status lines, both auth
  // metadata allowlists, and per-profile GROK_HOME in a cleaned environment.
  {
    const calls = []
    const adapter = createGrokAccounts({
      runCapture: makeRunner({ __default__: SIGNED_IN, [workHome]: SIGNED_IN }, calls),
      env: baseEnv,
      platform: process.platform,
      defaultHome,
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })
    const result = await adapter.listAccounts({
      route: { id: 'grok' },
      accounts: [account('grok:work', workHome, 'Work')],
    })

    assertEqual(result.status, 'ok', 'a default plus a profile lists successfully')
    assertEqual(result.accounts.length, 2, 'the default and every registry grokHome are listed')
    assertEqual(result.accounts.map((row) => row.id), ['grok:default', 'grok:work'], 'default comes first')

    const host = result.accounts[0]
    assertEqual(host.status, 'signed-in', 'the host default is signed in')
    assertEqual(host.bindingKind, 'default', 'the default binding is preserved')
    assertEqual(host.label, 'Host default', 'the default row has a stable label')
    assertEqual(host.identity, { email: 'host@example.com', principalType: 'User' }, 'email and principal type survive')
    assertEqual(host.metadata, { teamId: 'team-123', expiresAt: FUTURE, authMode: 'oidc' }, 'only non-secret metadata is carried')

    const work = result.accounts[1]
    assertEqual(work.status, 'signed-in', 'the registry profile is signed in')
    assertEqual(work.bindingKind, 'grokHome', 'a profile binding is preserved')
    assertEqual(work.label, 'Work', 'the user label is not replaced by an email')
    assertEqual(work.identity.email, 'work@example.com', 'the profile email comes from its own auth.json')

    assertEqual(calls.length, 2, 'one status probe per row')
    const hostCall = calls.find((call) => call.options.env.GROK_HOME === undefined)
    const workCall = calls.find((call) => call.options.env.GROK_HOME === workHome)
    assert(hostCall, 'the default probe does not set GROK_HOME')
    assert(workCall, 'the profile probe sets GROK_HOME')
    assertEqual(hostCall.args, ['models'], 'the only probe command is grok models')
    assertEqual(hostCall.options.env.PATH, 'C:\\bin', 'the base PATH is kept')
    assertEqual(hostCall.options.env.KEEP_ME, 'kept', 'unrelated inherited variables are kept')
    for (const call of calls) {
      for (const name of ['XAI_API_KEY', 'GROK_CODE_XAI_API_KEY', 'GROK_AUTH', 'GROK_DEPLOYMENT_KEY']) {
        assert(!(name in call.options.env), `the probe clears ${name}`)
      }
      assert(call.options.timeoutMs > 0, 'the probe receives a bounded timeout')
      assert(call.options.signal instanceof AbortSignal, 'the probe receives a cancellation signal')
    }
    assertEqual(JSON.stringify(baseEnv), envBefore, 'the adapter never mutates the caller environment')

    const serialized = JSON.stringify(result)
    for (const marker of ['sk-access-secret-never-return', 'refresh-secret-never-return', 'not-on-the-allowlist']) {
      assert(!serialized.includes(marker), `the result never contains ${marker}`)
    }

    const fromView = await adapter.statusAccount({
      route: { id: 'grok' },
      account: work,
    })
    assertEqual(fromView.status, 'signed-in', 'statusAccount probes a row previously returned by listAccounts')
    assertEqual(fromView.identity.email, 'work@example.com', 'statusAccount keeps the profile identity')
    assertEqual(fromView.detail, fromView.statusDetail, 'statusAccount exposes a detail alias')

    const fromRegistry = await adapter.statusAccount({
      route: { id: 'grok' },
      account: account('grok:work', workHome, 'Work'),
    })
    assertEqual(fromRegistry.status, 'signed-in', 'statusAccount probes a registry row')
  }

  // M1: explicit API-key profiles short-circuit before `grok models` and
  // before auth.json. No key is read, echoed or turned into "unreadable".
  {
    const calls = []
    const reads = []
    const adapter = createGrokAccounts({
      runCapture: makeRunner(
        {
          __default__: SIGNED_IN,
          [explicitKeyHome]: NOT_AUTHENTICATED,
          [authTypeKeyHome]: NOT_AUTHENTICATED,
        },
        calls,
      ),
      readFile: (file) => {
        reads.push(file)
        return readFileSync(file, 'utf8')
      },
      env: { PATH: 'C:\\bin', USERPROFILE: root, XAI_API_KEY: 'explicit-key-must-not-echo' },
      platform: process.platform,
      defaultHome,
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })
    const explicit = account('grok:explicit', explicitKeyHome, 'Explicit key')
    explicit.binding.apiKey = true
    explicit.authType = 'api_key'
    const authTypeOnly = account('grok:auth-key', authTypeKeyHome, 'Auth type key')
    authTypeOnly.authType = 'api_key'

    const result = await adapter.listAccounts({
      route: { id: 'grok' },
      accounts: [explicit, authTypeOnly],
    })
    const byId = Object.fromEntries(result.accounts.map((row) => [row.id, row]))
    for (const id of ['grok:explicit', 'grok:auth-key']) {
      assertEqual(byId[id].status, 'api-key', `${id} is an API-key profile`)
      assertEqual(byId[id].authType, 'api_key', `${id} is typed api_key`)
      assertEqual(
        byId[id].statusDetail,
        'API key profile; key supplied at spawn',
        `${id} has a non-secret API-key detail`,
      )
      assertEqual(byId[id].identity, undefined, `${id} invents no identity`)
      assertEqual(byId[id].errorCode, undefined, `${id} is not an error`)
      assertEqual(projectAccountView(byId[id]).status, 'api-key', `${id} projects to api-key`)
    }

    assertEqual(calls.length, 1, 'only the host default is probed')
    assertEqual(calls[0].options.env.GROK_HOME, undefined, 'the host default probe has no GROK_HOME')
    assertEqual(reads.length, 1, 'only the host default auth.json is read')
    assert(reads[0] === join(defaultHome, 'auth.json'), 'the explicit API-key home auth.json is never read')
    assert(!JSON.stringify(result).includes('explicit-key-must-not-echo'), 'no API key is echoed')

    const restat = await adapter.statusAccount({
      route: { id: 'grok' },
      account: byId['grok:explicit'],
    })
    assertEqual(restat.status, 'api-key', 'statusAccount short-circuits an explicit API-key view')
    assertEqual(calls.length, 1, 'statusAccount does not probe an explicit API-key view')
  }

  // API-key, not-authenticated, parse change, expired, missing and unreadable
  // are distinct states. The not-authenticated fixture has a readable empty
  // auth.json, so it is not conflated with a missing credential file.
  {
    const calls = []
    const adapter = createGrokAccounts({
      runCapture: makeRunner(
        {
          __default__: SIGNED_IN,
          [keyHome]: API_KEY,
          [notAuthHome]: NOT_AUTHENTICATED,
          [parseHome]: PARSE_CHANGED,
          [expiredHome]: SIGNED_IN,
          [missingHome]: SIGNED_IN,
          [badHome]: SIGNED_IN,
        },
        calls,
      ),
      env: { PATH: 'C:\\bin', USERPROFILE: root },
      platform: process.platform,
      defaultHome,
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })
    const result = await adapter.listAccounts({
      route: { id: 'grok' },
      accounts: [
        account('grok:key', keyHome, 'Key'),
        account('grok:not-auth', notAuthHome, 'Laptop'),
        account('grok:parse', parseHome, 'Parse'),
        account('grok:expired', expiredHome, 'Old'),
        account('grok:missing', missingHome, 'Missing'),
        account('grok:bad', badHome, 'Bad'),
      ],
    })
    const byId = Object.fromEntries(result.accounts.map((row) => [row.id, row]))

    assertEqual(byId['grok:key'].status, 'api-key', 'the XAI_API_KEY line is api-key')
    assertEqual(byId['grok:key'].authType, 'api_key', 'an API-key row is typed api_key')
    assertEqual(byId['grok:key'].identity, undefined, 'an API-key row has no invented identity')

    assertEqual(byId['grok:not-auth'].status, 'signed-out', 'a readable empty auth.json plus the not-authenticated line is signed-out')
    assertEqual(byId['grok:not-auth'].identity, undefined, 'signed-out has no identity')
    assertEqual(
      projectAccountView(byId['grok:not-auth']).status,
      'signed-out',
      'projectAccountView keeps signed-out instead of coercing it to unknown',
    )

    assertEqual(byId['grok:parse'].status, 'unknown', 'a parse change fails closed to unknown')
    assertEqual(byId['grok:parse'].errorCode, 'PARSE_CHANGED', 'a parse change is classified')
    assert(!JSON.stringify(byId['grok:parse']).includes('Welcome back'), 'raw parse-change output is not returned')

    assertEqual(byId['grok:expired'].status, 'expired', 'a past expires_at is expired, not removed')
    assertEqual(byId['grok:expired'].identity.email, 'old@example.com', 'an expired row keeps its identity')

    assertEqual(byId['grok:missing'].status, 'unreadable', 'missing auth.json is distinct from signed-out')
    assertEqual(byId['grok:missing'].statusDetail, 'Grok credential metadata is missing', 'missing is explained')
    assertEqual(byId['grok:bad'].status, 'unreadable', 'unreadable auth.json is unreadable')
    assertEqual(byId['grok:bad'].statusDetail, 'Grok credential metadata is unreadable', 'unreadable is explained')
  }

  // Read-only capabilities: flags are false and every mutation returns
  // NOT_SUPPORTED rather than spawning a login/logout or mutating the registry.
  {
    const adapter = createGrokAccounts({ defaultHome })
    assertEqual(adapter.id, 'grok', 'the adapter id is grok')
    assertEqual(adapter.capabilities.list, true, 'list is supported')
    assertEqual(adapter.capabilities.status, true, 'status is supported')
    for (const name of ['add', 'use', 'remove', 'reAuth', 'deleteData']) {
      assertEqual(adapter.capabilities[name], false, `${name} is not supported in this slice`)
      assertEqual(adapter.capabilities.unsupported[name], 'NOT_SUPPORTED', `${name} reports NOT_SUPPORTED`)
    }
    for (const method of ['addAccount', 'useAccount', 'removeAccount', 'reAuthAccount', 'deleteData']) {
      const outcome = await adapter[method]({})
      assertEqual(outcome.status, 'error', `${method} fails`)
      assertEqual(outcome.ok, false, `${method} is not ok`)
      assertEqual(outcome.code, 'NOT_SUPPORTED', `${method} returns the NOT_SUPPORTED code`)
      assertEqual(outcome.error.code, 'NOT_SUPPORTED', `${method} returns a classified error`)
    }
  }

  // Bounded timeout and cancellation: neither a hung runner nor an aborted
  // caller may leave a probe pending or spawn after cancellation.
  {
    const timeoutAdapter = createGrokAccounts({
      runCapture: makeRunner({ __default__: { hang: true } }),
      defaultHome,
      timeoutMs: 25,
    })
    const started = Date.now()
    const timedOut = await timeoutAdapter.listAccounts({ route: { id: 'grok' } })
    assert(Date.now() - started < 1000, 'a hung probe is bounded by the timeout')
    assertEqual(timedOut.accounts[0].status, 'unknown', 'a timeout is unknown, not signed in')
    assertEqual(timedOut.accounts[0].errorCode, 'TIMEOUT', 'a timeout is classified')

    const calls = []
    const cancelledAdapter = createGrokAccounts({
      runCapture: makeRunner({ __default__: SIGNED_IN }, calls),
      defaultHome,
      timeoutMs: 500,
    })
    const controller = new AbortController()
    controller.abort()
    const cancelled = await cancelledAdapter.listAccounts({
      route: { id: 'grok' },
      signal: controller.signal,
    })
    assertEqual(calls.length, 0, 'an already-aborted caller does not spawn a probe')
    assertEqual(cancelled.accounts[0].status, 'unknown', 'cancellation is unknown, not signed in')
    assertEqual(cancelled.accounts[0].errorCode, 'CANCELLED', 'cancellation is classified')
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log('accounts grok adapter PASS')
