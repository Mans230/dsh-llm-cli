/**
 * WP17 — Grok account identity transport.
 *
 * The suite pins the integration seam the dashboard depends on:
 *
 *   - the host-default row must use the *effective* legacy/managed home, so a
 *     status probe agrees with the home an actual turn would inherit;
 *   - `grok models` is parsed from its first non-empty line only, and the exit
 *     code is irrelevant because the CLI exits 0 in every documented state;
 *   - the probe environment clears API-key/home selectors case-insensitively
 *     on Windows and never mutates the caller's environment;
 *   - the `auth.json` metadata read is bounded in bytes and time, and missing /
 *     unreadable / oversized metadata stay distinct from "signed out";
 *   - multiple credential scopes make the identity ambiguous instead of
 *     silently labelling the row with whichever scope was read first;
 *   - getter-bearing (hostile) metadata objects cannot make the adapter read or
 *     throw through a secret field;
 *   - explicit API-key profiles short-circuit before any probe or file read.
 *
 * Everything runs against temporary homes and a fake `grok models` runner. No
 * login, logout, turn or real credential store is touched.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { createGrokAccounts } from '../src/accounts/grok-accounts.js'

const SIGNED_IN = 'You are logged in with grok.com.\n\nDefault model: grok-4.7\n'
const SIGNED_IN_XAI = 'You are logged in with xai.\n'
const API_KEY = 'You are using XAI_API_KEY.\n\nDefault model: grok-4.6\n'
const NOT_AUTHENTICATED = 'You are not authenticated.\n\nDefault model: grok-4.6\n'
const PARSE_CHANGED = 'Welcome back! A new status format.\n'

const FIXED_NOW = Date.parse('2026-12-06T12:00:00Z')
const FUTURE = '2026-12-07T12:00:00Z'

const root = mkdtempSync(join(tmpdir(), 'dsh-grok-integration-'))

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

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
      email: 'alice@example.com',
      principal_type: 'User',
      team_id: 'team-123',
      expires_at: FUTURE,
      auth_mode: 'oidc',
      ...overrides,
    },
  }
}

function homeKey(home, platform = process.platform) {
  const text = typeof home === 'string' && home !== '' ? home : '__default__'
  return platform === 'win32' ? text.toLowerCase() : text
}

function makeRunner(responses, calls = [], platform = process.platform) {
  return async (route, args, options) => {
    calls.push({ route, args, options: { ...options, env: { ...options.env } } })
    const key = homeKey(options.env.GROK_HOME, platform)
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

function rowById(result, id) {
  return result.accounts.find((row) => row.id === id)
}

try {
  const defaultFixture = makeHome(join(root, 'fixture-default'))

  // 1. Effective legacy home -------------------------------------------------
  // With no explicit test override, an ambient GROK_HOME is the home an actual
  // legacy turn inherits, so the host-default row must probe and read it.
  {
    const ambientHome = makeHome(join(root, 'ambient-legacy'))
    const workHome = makeHome(join(root, 'ambient-work'))
    writeAuth(ambientHome, authDocument({ email: 'ambient@example.com' }))
    writeAuth(workHome, authDocument({ email: 'work@example.com' }))

    const calls = []
    const reads = []
    const baseEnv = { PATH: 'C:\\bin', USERPROFILE: root, GROK_HOME: ambientHome, KEEP_ME: 'kept' }
    const envBefore = JSON.stringify(baseEnv)
    const adapter = createGrokAccounts({
      runCapture: makeRunner(
        { [homeKey(ambientHome)]: SIGNED_IN, [homeKey(workHome)]: SIGNED_IN },
        calls,
      ),
      readFile: (file) => {
        reads.push(file)
        return readFileSync(file, 'utf8')
      },
      env: baseEnv,
      platform: process.platform,
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })

    const result = await adapter.listAccounts({
      route: { id: 'grok' },
      accounts: [account('grok:work', workHome, 'Work')],
    })
    assertEqual(result.accounts.map((row) => row.id), ['grok:default', 'grok:work'], 'default then profile')

    const host = rowById(result, 'grok:default')
    assertEqual(host.bindingKind, 'default', 'the default row keeps its default binding')
    assertEqual(host.identity.email, 'ambient@example.com', 'the default reads metadata from the ambient home')
    assertEqual(host.status, 'signed-in', 'the effective default is signed in')

    const work = rowById(result, 'grok:work')
    assertEqual(work.label, 'Work', 'an explicit profile keeps its label')
    assertEqual(work.bindingKind, 'grokHome', 'an explicit profile keeps its home binding')
    assertEqual(work.identity.email, 'work@example.com', 'the explicit profile reads its own metadata')

    const defaultCall = calls.find((call) => homeKey(call.options.env.GROK_HOME) === homeKey(ambientHome))
    assert(defaultCall, 'the default probe runs with the effective ambient GROK_HOME, not an unrelated home')
    assert(reads.some((file) => file === join(ambientHome, 'auth.json')), 'the default metadata read uses the ambient home')
    assert(reads.some((file) => file === join(workHome, 'auth.json')), 'the profile metadata read uses its own home')
    assertEqual(JSON.stringify(baseEnv), envBefore, 'the caller environment is never mutated')

    const restat = await adapter.statusAccount({
      route: { id: 'grok' },
      account: host,
    })
    assertEqual(restat.status, 'signed-in', 'statusAccount reuses the effective default')
    assertEqual(restat.identity.email, 'ambient@example.com', 'statusAccount reads the effective default identity')
    const restatCall = calls[calls.length - 1]
    assert(
      homeKey(restatCall.options.env.GROK_HOME) === homeKey(ambientHome),
      'statusAccount probes the effective default home',
    )
  }

  // 2. First non-empty line only, regardless of exit code --------------------
  // The CLI exits 0 in every documented state, so the adapter must not treat a
  // non-zero code as signed out or a later line as the marker.
  {
    const signedFirst = makeHome(join(root, 'first-signed'))
    const laterNotAuth = makeHome(join(root, 'first-later-not-auth'))
    const notAuthFirst = makeHome(join(root, 'first-not-auth'))
    const garbageFirst = makeHome(join(root, 'first-garbage'))
    for (const home of [signedFirst, laterNotAuth, notAuthFirst, garbageFirst]) writeAuth(home, {})

    const adapter = createGrokAccounts({
      runCapture: makeRunner({
        [homeKey(signedFirst)]: { code: 7, stdout: `${SIGNED_IN}${NOT_AUTHENTICATED}` },
        [homeKey(laterNotAuth)]: { code: 0, stdout: `\n  \n${SIGNED_IN_XAI}${NOT_AUTHENTICATED}` },
        [homeKey(notAuthFirst)]: { code: 42, stdout: `${NOT_AUTHENTICATED}${SIGNED_IN}` },
        [homeKey(garbageFirst)]: { code: 0, stdout: `${PARSE_CHANGED}${SIGNED_IN}` },
      }),
      env: { PATH: 'C:\\bin', USERPROFILE: root },
      platform: process.platform,
      defaultHome: defaultFixture,
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })

    const result = await adapter.listAccounts({
      route: { id: 'grok' },
      accounts: [
        account('grok:signed-first', signedFirst, 'Signed first'),
        account('grok:later-not-auth', laterNotAuth, 'Later not auth'),
        account('grok:not-auth-first', notAuthFirst, 'Not auth first'),
        account('grok:garbage-first', garbageFirst, 'Garbage first'),
      ],
    })

    const signed = rowById(result, 'grok:signed-first')
    assertEqual(signed.status, 'signed-in', 'a non-zero exit does not override a signed-in first line')
    assertEqual(signed.errorCode, undefined, 'a recognized first line has no error code')
    assertMatch(signed.statusDetail, /grok\.com/, 'the method comes from the first line')

    const later = rowById(result, 'grok:later-not-auth')
    assertEqual(later.status, 'signed-in', 'a later not-authenticated line is ignored')
    assertMatch(later.statusDetail, /xai/, 'the first non-empty line supplies the method')

    const notAuth = rowById(result, 'grok:not-auth-first')
    assertEqual(notAuth.status, 'signed-out', 'the first line wins over a later signed-in line')

    const garbage = rowById(result, 'grok:garbage-first')
    assertEqual(garbage.status, 'unknown', 'an unrecognized first line fails closed')
    assertEqual(garbage.errorCode, 'PARSE_CHANGED', 'an unrecognized first line is a parse change')
    assert(!JSON.stringify(result).includes('Welcome back'), 'raw unknown output is not returned')
  }

  // 3. Case-insensitive key clearing on Windows ------------------------------
  // Windows environment variable names are case-insensitive: lower-case key
  // and home spellings must not leak into the clean probe.
  {
    const calls = []
    const reads = []
    const baseEnv = {
      PATH: 'C:\\bin',
      USERPROFILE: 'C:\\Users\\tester',
      grok_home: 'C:\\profiles\\lower-case',
      xai_api_key: 'lower-key-secret',
      grok_code_xai_api_key: 'lower-code-secret',
      grok_auth: 'lower-auth-secret',
      grok_deployment_key: 'lower-deployment-secret',
      keep_me: 'kept',
    }
    const adapter = createGrokAccounts({
      runCapture: makeRunner({ [homeKey('C:\\profiles\\lower-case', 'win32')]: SIGNED_IN }, calls, 'win32'),
      readFile: (file) => {
        reads.push(file)
        return JSON.stringify(authDocument({ email: 'lower@example.com' }))
      },
      env: baseEnv,
      platform: 'win32',
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })

    const result = await adapter.listAccounts({ route: { id: 'grok' } })
    assertEqual(result.accounts[0].identity.email, 'lower@example.com', 'the lower-case home was used')
    assertEqual(calls.length, 1, 'exactly one probe runs')
    const env = calls[0].options.env
    assertEqual(env.GROK_HOME, 'C:\\profiles\\lower-case', 'the effective home is set with the canonical key')
    assertEqual(env.keep_me, 'kept', 'unrelated variables survive')
    const lower = new Set(Object.keys(env).map((name) => name.toLowerCase()))
    for (const name of ['xai_api_key', 'grok_code_xai_api_key', 'grok_auth', 'grok_deployment_key']) {
      assert(!lower.has(name), `the probe clears ${name} case-insensitively`)
      assert(!Object.hasOwn(env, name), `the original lower-case ${name} key is gone`)
    }
    assertEqual(reads[0], 'C:\\profiles\\lower-case\\auth.json', 'the metadata read uses the effective home')
  }

  // 4. Missing / unreadable / oversized metadata are honest states ----------
  {
    const missingHome = makeHome(join(root, 'metadata-missing'))
    const badHome = makeHome(join(root, 'metadata-bad'))
    const emptyHome = makeHome(join(root, 'metadata-empty'))
    const oversizeHome = makeHome(join(root, 'metadata-oversize'))
    writeAuth(badHome, '{ this is not json')
    writeAuth(emptyHome, {})
    writeAuth(oversizeHome, JSON.stringify(authDocument({ padding: 'x'.repeat(300 * 1024) })))

    const adapter = createGrokAccounts({
      runCapture: makeRunner({
        [homeKey(missingHome)]: SIGNED_IN,
        [homeKey(badHome)]: SIGNED_IN,
        [homeKey(emptyHome)]: NOT_AUTHENTICATED,
        [homeKey(oversizeHome)]: SIGNED_IN,
      }),
      env: { PATH: 'C:\\bin', USERPROFILE: root },
      platform: process.platform,
      defaultHome: defaultFixture,
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })

    const result = await adapter.listAccounts({
      route: { id: 'grok' },
      accounts: [
        account('grok:missing', missingHome, 'Missing'),
        account('grok:bad', badHome, 'Bad'),
        account('grok:empty', emptyHome, 'Empty'),
        account('grok:oversize', oversizeHome, 'Oversize'),
      ],
    })

    const missing = rowById(result, 'grok:missing')
    assertEqual(missing.status, 'unreadable', 'missing metadata is unreadable, not signed out')
    assertEqual(missing.statusDetail, 'Grok credential metadata is missing', 'missing metadata is named')
    assertEqual(missing.identity, undefined, 'missing metadata invents no identity')

    const bad = rowById(result, 'grok:bad')
    assertEqual(bad.status, 'unreadable', 'unreadable metadata is unreadable')
    assertEqual(bad.statusDetail, 'Grok credential metadata is unreadable', 'unreadable metadata is named')
    assertEqual(bad.identity, undefined, 'unreadable metadata invents no identity')

    const empty = rowById(result, 'grok:empty')
    assertEqual(empty.status, 'signed-out', 'readable metadata with no session is signed out')
    assertEqual(empty.identity, undefined, 'signed out has no identity')

    const oversize = rowById(result, 'grok:oversize')
    assertEqual(oversize.status, 'unreadable', 'oversized metadata is not parsed')
    assertMatch(oversize.statusDetail, /too large/i, 'oversized metadata is named')
    assertEqual(oversize.identity, undefined, 'oversized metadata invents no identity')
  }

  // 5. Multiple credential scopes are ambiguous, not silently collapsed -----
  {
    const ambiguousHome = makeHome(join(root, 'metadata-ambiguous'))
    const singleHome = makeHome(join(root, 'metadata-single'))
    writeAuth(ambiguousHome, {
      'https://auth.x.ai::first': { email: 'first@example.com', principal_type: 'User' },
      'https://auth.x.ai::second': { email: 'second@example.com', principal_type: 'User' },
    })
    writeAuth(singleHome, {
      'https://auth.x.ai::only': { email: 'only@example.com', principal_type: 'User' },
    })

    const adapter = createGrokAccounts({
      runCapture: makeRunner({
        [homeKey(ambiguousHome)]: SIGNED_IN,
        [homeKey(singleHome)]: SIGNED_IN,
      }),
      env: { PATH: 'C:\\bin', USERPROFILE: root },
      platform: process.platform,
      defaultHome: defaultFixture,
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })

    const result = await adapter.listAccounts({
      route: { id: 'grok' },
      accounts: [
        account('grok:ambiguous', ambiguousHome, 'Ambiguous'),
        account('grok:single', singleHome, 'Single'),
      ],
    })

    const ambiguous = rowById(result, 'grok:ambiguous')
    assertEqual(ambiguous.status, 'signed-in', 'the probe still confirms a session')
    assertEqual(ambiguous.scopeAmbiguous, true, 'multiple scopes are flagged')
    assertEqual(ambiguous.scopeCount, 2, 'the scope count is non-secret evidence')
    assertEqual(ambiguous.identity, undefined, 'no single identity is claimed for an ambiguous store')
    assertMatch(ambiguous.statusDetail, /multiple credential scopes/i, 'the ambiguity is explained')
    const serialized = JSON.stringify(result)
    assert(!serialized.includes('first@example.com'), 'the first scope email is not surfaced')
    assert(!serialized.includes('second@example.com'), 'the second scope email is not surfaced')

    const single = rowById(result, 'grok:single')
    assertEqual(single.identity.email, 'only@example.com', 'a single scope keeps its identity')
    assertEqual(single.scopeAmbiguous, undefined, 'a single scope is not flagged ambiguous')
  }

  // 6. Timeout and cancellation, including the metadata read -----------------
  {
    const hangingProbe = createGrokAccounts({
      runCapture: makeRunner({ __default__: { hang: true } }),
      env: { PATH: 'C:\\bin', USERPROFILE: root },
      platform: process.platform,
      defaultHome: defaultFixture,
      timeoutMs: 25,
      now: () => FIXED_NOW,
    })
    const started = Date.now()
    const timedOut = await hangingProbe.listAccounts({ route: { id: 'grok' } })
    assert(Date.now() - started < 1000, 'a hung status probe is bounded')
    assertEqual(timedOut.accounts[0].errorCode, 'TIMEOUT', 'a hung probe is a timeout')
    assertEqual(timedOut.accounts[0].status, 'unknown', 'a timeout is unknown')

    const calls = []
    const hangingRead = createGrokAccounts({
      runCapture: makeRunner({ __default__: SIGNED_IN }, calls),
      readFile: () => new Promise(() => {}),
      env: { PATH: 'C:\\bin', USERPROFILE: root },
      platform: process.platform,
      defaultHome: defaultFixture,
      timeoutMs: 25,
      now: () => FIXED_NOW,
    })
    const readStarted = Date.now()
    const readTimedOut = await hangingRead.listAccounts({ route: { id: 'grok' } })
    assert(Date.now() - readStarted < 1000, 'a hung metadata read is bounded by the probe budget')
    assertEqual(readTimedOut.accounts[0].status, 'unknown', 'a metadata timeout is unknown')
    assertEqual(readTimedOut.accounts[0].errorCode, 'TIMEOUT', 'a metadata timeout is classified')

    const abortIgnoring = createGrokAccounts({
      runCapture: async () => await new Promise(() => {}),
      env: { PATH: 'C:\\bin', USERPROFILE: root },
      platform: process.platform,
      defaultHome: defaultFixture,
      timeoutMs: 1000,
      now: () => FIXED_NOW,
    })
    const controller = new AbortController()
    const pending = abortIgnoring.listAccounts({ route: { id: 'grok' }, signal: controller.signal })
    await delay(5)
    const abortedAt = Date.now()
    controller.abort()
    const cancelled = await pending
    assert(Date.now() - abortedAt < 400, 'an abort does not wait for the timeout')
    assertEqual(cancelled.accounts[0].errorCode, 'CANCELLED', 'an abort-ignoring runner is cancelled')

    const preCalls = []
    const preAborted = createGrokAccounts({
      runCapture: makeRunner({ __default__: SIGNED_IN }, preCalls),
      env: { PATH: 'C:\\bin', USERPROFILE: root },
      platform: process.platform,
      defaultHome: defaultFixture,
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })
    const preController = new AbortController()
    preController.abort()
    const preResult = await preAborted.listAccounts({
      route: { id: 'grok' },
      signal: preController.signal,
    })
    assertEqual(preCalls.length, 0, 'an already-aborted caller never spawns')
    assertEqual(preResult.accounts[0].errorCode, 'CANCELLED', 'a pre-abort is cancelled')
  }

  // 7. Secret getter traps ---------------------------------------------------
  // Only the metadata allowlist may be read. Accessor properties for secret
  // fields must not run, and an outer hostile key must not escape the read.
  {
    const trapHome = makeHome(join(root, 'metadata-getters'))
    const touched = []
    const credential = {
      email: 'trap@example.com',
      principal_type: 'User',
      team_id: 'team-trap',
      expires_at: FUTURE,
      auth_mode: 'oidc',
    }
    for (const secret of ['key', 'refresh_token']) {
      Object.defineProperty(credential, secret, {
        enumerable: true,
        get() {
          touched.push(secret)
          throw new Error(`secret getter touched: ${secret}`)
        },
      })
    }
    const document = { 'https://auth.x.ai::trap': credential }
    Object.defineProperty(document, 'key', {
      enumerable: true,
      get() {
        touched.push('outer-key')
        throw new Error('outer secret getter touched')
      },
    })

    const adapter = createGrokAccounts({
      runCapture: makeRunner({ [homeKey(trapHome)]: SIGNED_IN }),
      readFile: () => document,
      env: { PATH: 'C:\\bin', USERPROFILE: root },
      platform: process.platform,
      defaultHome: defaultFixture,
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })

    const result = await adapter.listAccounts({
      route: { id: 'grok' },
      accounts: [account('grok:trap', trapHome, 'Trap')],
    })
    const row = rowById(result, 'grok:trap')
    assertEqual(row.status, 'signed-in', 'a hostile metadata object does not break the read')
    assertEqual(row.identity.email, 'trap@example.com', 'the allowlisted identity is read')
    assertEqual(touched, [], 'no secret or hostile outer getter is touched')
    const serialized = JSON.stringify(result)
    assert(!serialized.includes('secret getter'), 'getter error text never escapes')
  }

  // 8. Explicit API-key profiles are preserved ------------------------------
  {
    const explicitHome = makeHome(join(root, 'explicit-key'))
    const authTypeHome = makeHome(join(root, 'auth-type-key'))
    const calls = []
    const reads = []
    const adapter = createGrokAccounts({
      runCapture: makeRunner({ __default__: SIGNED_IN }, calls),
      readFile: (file) => {
        reads.push(file)
        return readFileSync(file, 'utf8')
      },
      env: { PATH: 'C:\\bin', USERPROFILE: root, XAI_API_KEY: 'ambient-key-not-echoed' },
      platform: process.platform,
      defaultHome: defaultFixture,
      timeoutMs: 500,
      now: () => FIXED_NOW,
    })
    const explicit = account('grok:explicit', explicitHome, 'Explicit key')
    explicit.binding.apiKey = true
    explicit.authType = 'api_key'
    const authTypeOnly = account('grok:auth-type', authTypeHome, 'Auth type key')
    authTypeOnly.authType = 'api_key'

    const result = await adapter.listAccounts({
      route: { id: 'grok' },
      accounts: [explicit, authTypeOnly],
    })
    for (const id of ['grok:explicit', 'grok:auth-type']) {
      const row = rowById(result, id)
      assertEqual(row.status, 'api-key', `${id} is reported as an API-key profile`)
      assertEqual(row.authType, 'api_key', `${id} is typed api_key`)
      assertEqual(row.identity, undefined, `${id} invents no identity`)
      assertEqual(row.errorCode, undefined, `${id} is not an error`)
      assertEqual(row.statusDetail, 'API key profile; key supplied at spawn', `${id} has a safe detail`)
    }
    assertEqual(calls.length, 1, 'only the host default is probed')
    assertEqual(reads.length, 1, 'only the host default metadata is read')
    assert(!JSON.stringify(result).includes('ambient-key-not-echoed'), 'no API key is echoed')

    const restat = await adapter.statusAccount({ route: { id: 'grok' }, account: rowById(result, 'grok:explicit') })
    assertEqual(restat.status, 'api-key', 'statusAccount preserves an explicit API-key row')
    assertEqual(calls.length, 1, 'statusAccount does not probe an explicit API-key row')
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log('accounts grok integration PASS')
