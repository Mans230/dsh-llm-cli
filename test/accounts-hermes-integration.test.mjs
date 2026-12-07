/**
 * WP19: Hermes account identity transport.
 *
 * The read adapter must probe the same physical root/profile a launch would use
 * (`accountPaths`), keep the four documented status forms (including `limited`),
 * decode UTF-8 strictly, accept BOM/CRLF/next-up grammar without stealing a
 * label arrow, degrade to the last good snapshot on a parse change, and never
 * invent a key argv/stdin fallback for a mutation it cannot perform safely.
 */
import { join } from 'node:path'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { accountPaths } from '../src/accounts/paths.js'
import { normalizeList } from '../src/accounts/normalize.js'
import { createHermesAccounts } from '../src/accounts/hermes-accounts.js'

const ROUTE = { bin: 'hermes', binArgs: [] }
const CUSTOM_HOME = join(process.cwd(), 'hermes-custom-home')

const FOUR_FORMS = [
  'anthropic (4 credentials):',
  '  #1  Ready Seat            api_key id=aaaaaa priority=0 manual \u2190',
  '  #2  Limited Seat          oauth   id=bbbbbb priority=1 device_code rate-limited usage_limit (429) (42m left)',
  '  #3  Failed Seat           oauth   id=cccccc priority=2 device_code auth failed invalid_grant (re-auth may be required)',
  '  #4  Signed Out Seat       oauth   id=dddddd priority=3 device_code signed out invalid_grant (left rotation; sign in again)',
  '',
].join('\n')

function fakeRunner(source, calls = []) {
  return async (route, args, options = {}) => {
    calls.push({
      route,
      args: [...args],
      env: { ...(options.env ?? {}) },
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    })
    if (typeof source === 'function') return source(route, args, options)
    if (Buffer.isBuffer(source) || source instanceof Uint8Array) {
      return { code: 0, stdout: source, stderr: '' }
    }
    if (typeof source === 'object' && source !== null) return { ...source }
    return { code: 0, stdout: String(source), stderr: '' }
  }
}

function adapterFor(source, options = {}) {
  const calls = []
  return {
    adapter: createHermesAccounts({
      runCapture: fakeRunner(source, calls),
      env: {},
      now: () => 1_733_490_000_000,
      ...options,
    }),
    calls,
  }
}

function byId(result, id) {
  return result.accounts.find((row) => row.id === id)
}

// The four documented status forms keep their exact meaning; `limited` is a
// first-class status, not an error or a signed-out row.
{
  const { adapter } = adapterFor(FOUR_FORMS)
  const listed = await adapter.listAccounts({ route: ROUTE })
  assertEqual(listed.status, 'ok', 'the four-form list is ok')
  assertEqual(
    listed.accounts.map((row) => row.status),
    ['api-key', 'limited', 'expired', 'signed-out'],
    'ready/rate-limited/auth failed/signed out map onto the closed enum',
  )
  assertEqual(
    listed.accounts.map((row) => row.state),
    ['ready', 'rate-limited', 'auth-failed', 'signed-out'],
    'the internal forms are preserved',
  )
  assertEqual(byId(listed, 'hermes:anthropic:aaaaaa').nextUp, true, 'the trailing arrow is next-up')
  assertEqual(byId(listed, 'hermes:anthropic:bbbbbb').nextUp, false, 'only the marked row is next-up')
  assertMatch(byId(listed, 'hermes:anthropic:bbbbbb').statusDetail, /42m left/, 'the limited window is kept')

  const normalized = normalizeList('hermes', listed, {
    scopeKey: 'wp19-scope',
    capabilities: adapter.capabilities,
  })
  assertEqual(
    normalized.accounts.find((row) => row.id === 'hermes:anthropic:bbbbbb')?.status,
    'limited',
    'normalizeList preserves the limited status',
  )

  const limitedStatus = await adapter.statusAccount({ accountId: 'hermes:anthropic:bbbbbb' })
  assertEqual(limitedStatus.status, 'limited', 'statusAccount preserves limited')
  assertEqual(limitedStatus.code, undefined, 'limited is not an error code')
}

// UTF-8 is decoded strictly: BOM and CRLF are accepted, a label arrow survives,
// and invalid byte sequences fail closed instead of becoming replacement text.
{
  const bytes = Buffer.from(
    `\uFEFFanthropic (1 credentials):\r\n  #1  Work Seat  oauth  id=abcdef priority=0 device_code \u2190\r\n`,
    'utf8',
  )
  const { adapter } = adapterFor(bytes)
  const listed = await adapter.listAccounts({ route: ROUTE })
  assertEqual(listed.accounts.length, 1, 'a BOM+CRLF UTF-8 capture parses')
  assertEqual(listed.accounts[0].label, 'Work Seat', 'CRLF does not leak into the label')
  assertEqual(listed.accounts[0].nextUp, true, 'the U+2190 marker survives byte decoding')
  assertEqual(listed.accounts[0].status, 'signed-in', 'the row status is parsed')

  const labelArrow = 'anthropic (1 credentials):\n  #1  Work \u2190  api_key id=abcdef priority=0 manual\n'
  const { adapter: arrowAdapter } = adapterFor(labelArrow)
  const arrow = await arrowAdapter.listAccounts({ route: ROUTE })
  assertEqual(arrow.accounts[0].label, 'Work \u2190', 'an arrow inside a label is preserved')
  assertEqual(arrow.accounts[0].nextUp, false, 'a label arrow is not the next-up marker')

  const invalid = Buffer.concat([
    Buffer.from('anthropic (1 credentials):\n  #1  Work ', 'utf8'),
    Buffer.from([0xc3, 0x28]),
    Buffer.from('  api_key id=abcdef priority=0 manual\n', 'utf8'),
  ])
  const calls = []
  const strict = createHermesAccounts({
    runCapture: fakeRunner(invalid, calls),
    env: {},
    now: () => 1_733_490_000_000,
  })
  const bad = await strict.listAccounts({ route: ROUTE })
  assertEqual(bad.status, 'error', 'invalid UTF-8 is a parse failure')
  assertEqual(bad.code, 'PARSE_CHANGED', 'invalid UTF-8 reports PARSE_CHANGED')
  assertEqual(bad.accounts.length, 0, 'invalid UTF-8 never yields guessed rows')
  assertEqual(calls.length, 1, 'the malformed capture was still probed once')
}

// The probe follows accountPaths: a legacy custom HERMES_HOME is preserved,
// a named profile adds exactly one -p, and a managed credential binding clears
// the ambient selectors exactly like bindingEnv/applyAccountLaunch do.
{
  const rootPaths = accountPaths({
    provider: 'hermes',
    route: ROUTE,
    env: { HERMES_HOME: CUSTOM_HOME },
    platform: process.platform,
  })
  assertEqual(rootPaths.paths.home, CUSTOM_HOME, 'accountPaths selects the custom root')
  assertEqual(rootPaths.profile, null, 'a custom root with no profile is the root store')

  const { adapter: rootAdapter, calls: rootCalls } = adapterFor(FOUR_FORMS, {
    env: { HERMES_HOME: CUSTOM_HOME, PATH: 'C:\\Windows' },
  })
  await rootAdapter.listAccounts({ route: ROUTE })
  assertEqual(rootCalls[0].args, ['auth', 'list'], 'a root probe adds no -p')
  assertEqual(rootCalls[0].env.HERMES_HOME, CUSTOM_HOME, 'a legacy custom root is preserved')
  assertEqual(rootCalls[0].env.PATH, 'C:\\Windows', 'unrelated environment survives')

  const { adapter: namedAdapter, calls: namedCalls } = adapterFor(FOUR_FORMS, {
    env: { HERMES_HOME: CUSTOM_HOME, HERMES_PROFILE: 'work' },
  })
  await namedAdapter.listAccounts({ route: ROUTE })
  assertEqual(namedCalls[0].args, ['-p', 'work', 'auth', 'list'], 'the named profile is one -p')
  assertEqual(namedCalls[0].env.HERMES_HOME, CUSTOM_HOME, 'the custom root follows the named profile')
  assertEqual(namedCalls[0].env.HERMES_PROFILE, undefined, 'the selector is not also inherited')

  const { adapter: plainAdapter, calls: plainCalls } = adapterFor(FOUR_FORMS, {
    env: { HERMES_HOME: CUSTOM_HOME, HERMES_PROFILE: 'ambient' },
  })
  await plainAdapter.statusAccount({
    route: ROUTE,
    account: { providerId: 'anthropic', entryId: 'aaaaaa', profile: 'work' },
  })
  assertEqual(plainCalls[0].args, ['-p', 'work', 'auth', 'list', 'anthropic'], 'an address profile scopes the probe')
  assertEqual(plainCalls[0].env.HERMES_HOME, CUSTOM_HOME, 'an address profile keeps a legacy custom root')

  await plainAdapter.statusAccount({
    route: ROUTE,
    account: { providerId: 'anthropic', entryId: 'aaaaaa', profile: null },
  })
  assertEqual(plainCalls[1].args, ['auth', 'list', 'anthropic'], 'an explicit root address ignores the ambient profile')
  assertEqual(plainCalls[1].env.HERMES_PROFILE, undefined, 'the root probe clears the ambient selector')

  const managed = {
    id: 'hermes:anthropic:aaaaaa',
    provider: 'hermes',
    label: 'Work',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: 'aaaaaa', profile: 'work' },
  }
  const managedPaths = accountPaths({
    provider: 'hermes',
    account: managed,
    mode: 'managed',
    env: { HERMES_HOME: CUSTOM_HOME },
    platform: process.platform,
  })
  assertEqual(managedPaths.profile, 'work', 'accountPaths resolves the binding profile')
  assert(managedPaths.paths.home !== CUSTOM_HOME, 'a managed profile uses the default install root')

  const { adapter: managedAdapter, calls: managedCalls } = adapterFor(FOUR_FORMS, {
    env: {
      HERMES_HOME: CUSTOM_HOME,
      HERMES_PROFILE: 'ambient',
      HERMES_CONFIG: join(CUSTOM_HOME, 'config.yaml'),
      HERMES_CONFIG_DIR: CUSTOM_HOME,
    },
  })
  const status = await managedAdapter.statusAccount({ account: managed, route: ROUTE })
  assertEqual(status.status, 'api-key', 'the managed row is probed')
  assertEqual(managedCalls[0].args, ['-p', 'work', 'auth', 'list', 'anthropic'], 'the binding profile is one -p')
  assertEqual(managedCalls[0].env.HERMES_HOME, undefined, 'a managed spawn clears HERMES_HOME')
  assertEqual(managedCalls[0].env.HERMES_PROFILE, undefined, 'a managed spawn clears HERMES_PROFILE')
  assertEqual(managedCalls[0].env.HERMES_CONFIG, undefined, 'a managed spawn clears HERMES_CONFIG')
  assertEqual(managedCalls[0].env.HERMES_CONFIG_DIR, undefined, 'a managed spawn clears HERMES_CONFIG_DIR')

  const rootBinding = {
    providerId: 'anthropic',
    entryId: 'aaaaaa',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: 'aaaaaa', profile: null },
  }
  await managedAdapter.statusAccount({ account: rootBinding, route: ROUTE })
  assertEqual(managedCalls[1].args, ['auth', 'list', 'anthropic'], 'a root binding adds no -p')
  assertEqual(managedCalls[1].env.HERMES_HOME, undefined, 'a root managed probe clears the ambient root')
}

// A route profile is stripped from the runner route and appears in argv once.
{
  const { adapter, calls } = adapterFor(FOUR_FORMS)
  await adapter.listAccounts({ route: { ...ROUTE, profile: 'work' } })
  assertEqual(calls[0].args.filter((arg) => arg === '-p').length, 1, 'the list has one -p')
  assertEqual(calls[0].args, ['-p', 'work', 'auth', 'list'], 'the list profile prefix is exact')
  assertEqual(calls[0].route.profile, undefined, 'the host runner cannot add a second -p')

  const managed = {
    providerId: 'anthropic',
    entryId: 'aaaaaa',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: 'aaaaaa', profile: 'work' },
  }
  await adapter.statusAccount({ route: { ...ROUTE, profile: 'work' }, account: managed })
  assertEqual(calls[1].args.filter((arg) => arg === '-p').length, 1, 'the status has one -p')
  assertEqual(calls[1].args, ['-p', 'work', 'auth', 'list', 'anthropic'], 'the status profile prefix is exact')
  assertEqual(calls[1].route.profile, undefined, 'the status runner route is stripped')
}

// Rows that may be inherited from the root store, or come from an external
// environment/config source, stay visibly read-only.
{
  const { adapter: named } = adapterFor(FOUR_FORMS, { profile: 'work' })
  const inherited = await named.listAccounts({ route: ROUTE })
  const apiKeyRow = byId(inherited, 'hermes:anthropic:aaaaaa')
  assertEqual(apiKeyRow.inherited, true, 'a named-profile API-key row may be inherited')
  assertMatch(apiKeyRow.readOnlyReason, /inherit/i, 'the inherited row explains its read-only state')
  assertEqual(byId(inherited, 'hermes:anthropic:bbbbbb').inherited, false, 'an OAuth row is not a root fallback')

  const { adapter: root } = adapterFor(FOUR_FORMS)
  const rootRows = await root.listAccounts({ route: ROUTE })
  assertEqual(byId(rootRows, 'hermes:anthropic:aaaaaa').inherited, false, 'a root row is local')

  const external = 'anthropic (2 credentials):\n'
    + '  #1  ANTHROPIC_API_KEY  api_key id=111111 priority=0 env:ANTHROPIC_API_KEY\n'
    + '  #2  Borrowed Claude    oauth   id=222222 priority=1 claude_code\n'
  const { adapter: sourced } = adapterFor(external)
  const sourcedRows = await sourced.listAccounts({ route: ROUTE })
  assertMatch(byId(sourcedRows, 'hermes:anthropic:111111').readOnlyReason, /environment|read-only/i, 'env rows are read-only')
  assertMatch(byId(sourcedRows, 'hermes:anthropic:222222').readOnlyReason, /borrowed|read-only/i, 'borrowed rows are read-only')
}

// A parse change keeps the last good snapshot and its original checkedAt; it
// never fabricates a refreshed timestamp or an empty success.
{
  const goodOne = 'anthropic (1 credentials):\n  #1  One  api_key id=aaaaaa priority=0 manual\n'
  const goodTwo = 'anthropic (2 credentials):\n'
    + '  #1  One  api_key id=aaaaaa priority=0 manual\n'
    + '  #2  Two  api_key id=bbbbbb priority=1 manual\n'
  const bad = 'anthropic (1 credentials):\n  #1  One  api_key id=aaaaaa priority=0 manual cooling down\n'
  const responses = [goodOne, bad, goodTwo, bad]
  let tick = 1_000
  const calls = []
  const adapter = createHermesAccounts({
    runCapture: fakeRunner(() => ({ code: 0, stdout: responses.shift(), stderr: '' }), calls),
    env: {},
    now: () => tick,
  })

  tick = 1_000
  const first = await adapter.listAccounts({ route: ROUTE })
  assertEqual(first.accounts.length, 1, 'the first list is parsed')
  assertEqual(first.checkedAt, 1_000, 'the first list records its completion time')

  tick = 2_000
  const degraded = await adapter.listAccounts({ route: ROUTE })
  assertEqual(degraded.status, 'ok', 'the degraded list still returns rows')
  assertEqual(degraded.code, 'PARSE_CHANGED', 'the degraded list names the parse change')
  assertEqual(degraded.accounts.length, 1, 'the last good row is kept')
  assertEqual(degraded.accounts[0].id, 'hermes:anthropic:aaaaaa', 'the last good identity is kept')
  assertEqual(degraded.checkedAt, 1_000, 'the last good checkedAt is not refreshed')
  assertEqual(degraded.stale, true, 'the degraded list is marked stale')
  assertMatch(degraded.warnings[0].code, /PARSE_CHANGED/, 'the degradation is a safe warning')
  const normalizedDegraded = normalizeList('hermes', degraded, {
    scopeKey: 'wp19-last-good',
    capabilities: adapter.capabilities,
  })
  assertEqual(normalizedDegraded.code, 'PARSE_CHANGED', 'normalizeList keeps the parse-change code')
  assertEqual(normalizedDegraded.accounts.length, 1, 'normalizeList keeps the last good rows')
  assertEqual(normalizedDegraded.accounts[0].checkedAt, 1_000, 'normalizeList keeps the last good time')

  tick = 3_000
  const recovered = await adapter.listAccounts({ route: ROUTE })
  assertEqual(recovered.accounts.length, 2, 'a later good parse replaces the snapshot')
  assertEqual(recovered.checkedAt, 3_000, 'the recovered snapshot has a fresh time')

  tick = 4_000
  const degradedAgain = await adapter.listAccounts({ route: ROUTE })
  assertEqual(degradedAgain.accounts.length, 2, 'last-good uses the newest good snapshot')
  assertEqual(degradedAgain.checkedAt, 3_000, 'the newest good time is preserved')

  // A first-ever parse failure still fails closed with no rows.
  const { adapter: neverGood } = adapterFor(bad)
  const none = await neverGood.listAccounts({ route: ROUTE })
  assertEqual(none.status, 'error', 'a first parse failure is an error')
  assertEqual(none.accounts.length, 0, 'a first parse failure has no last-good rows')

  // Status uses its own last-good row and preserves the original time.
  const statusResponses = [goodOne, bad]
  let statusTick = 5_000
  const statusAdapter = createHermesAccounts({
    runCapture: fakeRunner(() => ({ code: 0, stdout: statusResponses.shift(), stderr: '' })),
    env: {},
    now: () => statusTick,
  })
  statusTick = 5_000
  const statusFirst = await statusAdapter.statusAccount({ accountId: 'hermes:anthropic:aaaaaa' })
  assertEqual(statusFirst.status, 'api-key', 'the first status is parsed')
  assertEqual(statusFirst.checkedAt, 5_000, 'the first status records its time')
  statusTick = 6_000
  const statusDegraded = await statusAdapter.statusAccount({ accountId: 'hermes:anthropic:aaaaaa' })
  assertEqual(statusDegraded.status, 'api-key', 'the status keeps the last good form')
  assertEqual(statusDegraded.code, 'PARSE_CHANGED', 'the degraded status names the parse change')
  assertEqual(statusDegraded.checkedAt, 5_000, 'the status keeps the last good time')
  assertEqual(statusDegraded.stale, true, 'the degraded status is stale')
}

// Mutations never acquire a key argv or stdin fallback: every unsupported
// action fails before the runner is called.
{
  const { adapter, calls } = adapterFor(FOUR_FORMS)
  const attempts = [
    () => adapter.addAccount({ provider: 'hermes', account: { authType: 'api_key' }, input: { apiKey: 'sk-ant-api03-never' } }),
    () => adapter.add({ provider: 'hermes', method: 'api-key', apiKey: 'sk-ant-api03-never' }),
    () => adapter.removeAccount({ accountId: 'hermes:anthropic:aaaaaa' }),
    () => adapter.useAccount({ accountId: 'hermes:anthropic:aaaaaa' }),
    () => adapter.reAuthAccount({ accountId: 'hermes:anthropic:aaaaaa' }),
    () => adapter.deleteAccountData({ accountId: 'hermes:anthropic:aaaaaa' }),
  ]
  for (const attempt of attempts) {
    const result = await attempt()
    assertEqual(result.code, 'NOT_SUPPORTED', 'the mutation fails closed')
  }
  assertEqual(calls.length, 0, 'no mutation spawned the CLI')
  const source = adapter.addAccount.toString() + adapter.add.toString()
  assert(!source.includes('--api-key'), 'no argv key fallback exists')
  assert(!source.includes('stdin'), 'no stdin key fallback exists')
}

console.log('accounts hermes integration PASS')
