/**
 * Read-only OMP account adapter. Covers the safe RPC surface
 * (`get_login_providers` + `get_logout_accounts`), multi-provider rows,
 * OAuth/API-key types, duplicate labels with distinct credential ids, the
 * session-relative active marker, auth-only provider notes, selection,
 * status projection, parse-change failure, bounded timeout/cancellation and
 * secret non-leakage.
 */
import { join, resolve } from 'node:path'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import {
  OMP_AUTH_ONLY_NOTE,
  OMP_READ_ONLY_REASON,
  createOmpAccounts,
} from '../src/accounts/omp-accounts.js'

const FIXED_NOW = Date.parse('2026-12-06T12:00:00Z')

const CATALOG = [
  {
    id: 'openai-codex',
    name: 'ChatGPT Plus/Pro (Codex Subscription)',
    available: true,
    authenticated: true,
  },
  {
    id: 'anthropic',
    name: 'Anthropic (Claude Pro/Max)',
    available: true,
    authenticated: true,
  },
  {
    id: 'opencode-zen',
    name: 'OpenCode Console',
    available: true,
    authenticated: true,
  },
  { id: 'ollama', name: 'Ollama', available: true, authenticated: false },
]

const ACCOUNTS = {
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
    },
  ],
}

function response(method, data) {
  return { type: 'response', command: method, success: true, data }
}

/**
 * Fake JSON-lines RPC. `handler` can return a response frame, bare data, a
 * promise that never settles (`hang`), or throw. Every call is recorded so
 * tests can assert the adapter never asks for a mutation or credential value.
 */
function fakeRpc(handler, calls = []) {
  const rpc = async (method, params, options = {}) => {
    calls.push({ method, params: { ...(params ?? {}) }, options })
    return handler(method, params, options)
  }
  return { rpc, calls }
}

function defaultHandler(catalog = CATALOG, rows = ACCOUNTS) {
  return (method, params, options = {}) => {
    if (method === 'get_login_providers') return response(method, { providers: catalog })
    if (method === 'get_session_stats') {
      return response(method, {
        sessionId: options.resume,
        sessionFile: join(options.sessionDir, `${options.resume}.jsonl`),
      })
    }
    if (method === 'get_logout_accounts') {
      return response(method, { accounts: rows[params.providerId] ?? [] })
    }
    throw new Error(`unexpected RPC method: ${method}`)
  }
}

function makeAdapter(handler = defaultHandler(), calls = [], options = {}) {
  const fake = fakeRpc(handler, calls)
  return createOmpAccounts({ rpc: fake.rpc, now: () => FIXED_NOW, ...options })
}

function jsonIncludes(value, needle) {
  return JSON.stringify(value).includes(needle)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function rowById(result, id) {
  return result.accounts.find((row) => row.id === id)
}

function assertNoSecrets(value, message) {
  for (const needle of ['sk-live', 'SECRET', 'accessToken', 'refreshToken', 'credentialValue']) {
    assert(!jsonIncludes(value, needle), `${message}: ${needle} must not cross the boundary`)
  }
}

// Read-only capabilities; every mutation reports NOT_SUPPORTED without RPC.
{
  const calls = []
  const adapter = makeAdapter(defaultHandler(), calls)
  assertEqual(adapter.provider, 'omp', 'the adapter serves the OMP route')
  assertEqual(adapter.capabilities.list, true, 'list is supported')
  assertEqual(adapter.capabilities.status, true, 'status is supported')
  for (const operation of ['add', 'use', 'remove', 'reAuth', 'deleteData']) {
    assertEqual(adapter.capabilities[operation], false, `${operation} is not supported`)
  }
  assertEqual(adapter.capabilities.activeScope, 'session-sticky', 'OMP active scope is session-sticky')
  assertEqual(adapter.capabilities.binding, 'credential', 'OMP rows are credential bindings')
  assertEqual(adapter.capabilities.readOnly, true, 'the adapter is read-only')
  for (const [name, call] of [
    ['addAccount', () => adapter.addAccount({})],
    ['useAccount', () => adapter.useAccount({})],
    ['removeAccount', () => adapter.removeAccount({})],
    ['reAuthAccount', () => adapter.reAuthAccount({})],
    ['deleteAccountData', () => adapter.deleteAccountData({})],
    ['deleteData', () => adapter.deleteData({})],
    ['add', () => adapter.add({})],
    ['use', () => adapter.use({})],
    ['remove', () => adapter.remove({})],
    ['reAuth', () => adapter.reAuth({})],
  ]) {
    const result = await call()
    assertEqual(result.status, 'error', `${name} fails closed`)
    assertEqual(result.error.code, 'NOT_SUPPORTED', `${name} reports NOT_SUPPORTED`)
  }
  assertEqual(calls.length, 0, 'mutations never open the OMP RPC')
}

// Multiple providers and credentials, grouping, labels, status and detail.
{
  const calls = []
  const adapter = makeAdapter(defaultHandler(), calls)
  const result = await adapter.listAccounts({ route: {}, accounts: [], selection: undefined })

  assertEqual(result.provider, 'omp', 'the result names OMP')
  assertEqual(result.status, 'ok', 'a populated list is ok')
  assertEqual(result.code, 'OK', 'a populated list is OK')
  assertEqual(result.checkedAt, FIXED_NOW, 'the injected clock is used')
  assertEqual(result.accounts.length, 4, 'one row per credential across providers')
  assertEqual(result.groups.length, 3, 'rows are grouped by provider with rows')
  assertEqual(result.notes.length, 0, 'a stored-account list has no provider-only notes')

  const codex = rowById(result, 'omp:openai-codex:7')
  const second = rowById(result, 'omp:openai-codex:8')
  const anthropic = rowById(result, 'omp:anthropic:11')
  const zen = rowById(result, 'omp:opencode-zen:3')
  assert(codex && second && anthropic && zen, 'every credential has a stable id')

  assertEqual(codex.provider, 'omp', 'rows use the OMP provider id')
  assertEqual(codex.providerId, 'openai-codex', 'the sub-provider is kept for grouping')
  assertEqual(codex.providerName, 'ChatGPT Plus/Pro (Codex Subscription)', 'the catalog name is used')
  assertEqual(codex.label, 'user@example.com', 'the RPC label is the primary label')
  assertEqual(codex.authType, 'oauth', 'OAuth credentials map to the oauth auth type')
  assertEqual(codex.type, 'oauth', 'the raw RPC type is preserved')
  assertEqual(codex.typeLabel, 'OAuth', 'the display type is OAuth')
  assertEqual(codex.status, 'signed-in', 'a stored OAuth credential is signed-in')
  assertEqual(codex.bindingKind, 'ompCredential', 'the credential binding kind is named')
  assertEqual(codex.activeScope, 'session-sticky', 'the active scope is session-sticky')
  assertEqual(codex.credentialId, 7, 'the stable credential id is kept for actions')
  assertEqual(codex.connection.disconnectLabel, 'Disconnect', 'the connection action is projected')
  assertEqual(codex.connection.manage.label, 'Manage access', 'the manage label is projected')
  assertEqual(codex.readOnlyReason, OMP_READ_ONLY_REASON, 'every row explains why it is read-only')
  assertEqual(codex.readOnly, true, 'every row is marked read-only')
  assert(!Object.hasOwn(codex, 'binding'), 'the account view never exposes a binding object')
  assert(!jsonIncludes(codex, 'openai-codex off · user@example.com'), 'the unredacted RPC detail is not copied')
  assert(jsonIncludes(codex.statusDetail, '<email>'), 'the email in the secondary detail is redacted')

  assertEqual(second.label, 'second@example.com (Example Org)', 'a second OAuth row keeps its label')
  assertEqual(second.id, 'omp:openai-codex:8', 'the second row has a distinct stable id')
  assertEqual(second.status, 'signed-in', 'the second OAuth row is signed-in')
  assertEqual(second.connection, undefined, 'a row without a connection has no connection field')

  assertEqual(zen.label, 'API key #3', 'the API-key label is not replaced by an ordinal')
  assertEqual(zen.authType, 'api_key', 'API keys map to api_key')
  assertEqual(zen.type, 'api_key', 'the raw API-key type is preserved')
  assertEqual(zen.typeLabel, 'API key', 'the display type is API key')
  assertEqual(zen.status, 'api-key', 'the API key maps to the api-key status')
  assertEqual(zen.statusDetail, 'stored API key #3', 'the API-key detail is safe')
  assertEqual(zen.detail, 'stored API key #3', 'the detail alias matches statusDetail')

  assertEqual(result.accounts.filter((row) => row.selected).length, 0, 'no default row is invented without a registry selection')
  assertEqual(result.accounts[0].selected, false, 'the first row is not a fake selected pin')

  assertEqual(calls[0].method, 'get_login_providers', 'the catalog is read first')
  assertEqual(calls[0].params, {}, 'the catalog request has no parameters')
  const accountCalls = calls.filter((call) => call.method === 'get_logout_accounts')
  assertEqual(accountCalls.length, 3, 'only authenticated providers are queried for rows')
  assertEqual(
    accountCalls.map((call) => call.params.providerId).sort(),
    ['anthropic', 'openai-codex', 'opencode-zen'],
    'unauthenticated catalog providers are not fanned out',
  )
  assert(
    accountCalls.every((call) => Object.keys(call.params).length === 1),
    'an account request carries only providerId',
  )
  assert(
    calls.every((call) => call.options.timeoutMs > 0),
    'each RPC call receives a bounded timeout',
  )
  assert(
    calls.every((call) => call.options.signal instanceof AbortSignal),
    'each RPC call receives a cancellation signal',
  )
  assertNoSecrets(result, 'a normal multi-provider list')
}

// `active` is session-relative and requires a proved resume + session dir.
{
  const adapter = makeAdapter()
  const noSession = await adapter.listAccounts({ route: {}, accounts: [] })
  for (const row of noSession.accounts) {
    assert(!Object.hasOwn(row, 'active'), `${row.id} must not claim an active flag without a session`)
    assert(!Object.hasOwn(row, 'activeLabel'), `${row.id} must not label active without a session`)
    assertEqual(row.activeKnown, false, `${row.id} marks active as unknown`)
  }

  const notSessions = [
    ['empty string', ''],
    ['whitespace string', '   '],
    ['zero', 0],
    ['empty object', {}],
    ['object with empty id', { id: '' }],
    ['object with only sessionId', { sessionId: '   ' }],
    ['true', true],
    ['empty array', []],
  ]
  for (const [label, session] of notSessions) {
    const result = await adapter.listAccounts({ route: {}, accounts: [], session })
    assertEqual(result.accounts.length, 4, `${label} still lists rows`)
    for (const row of result.accounts) {
      assert(!Object.hasOwn(row, 'active'), `${label} must not enable an active flag`)
      assert(!Object.hasOwn(row, 'activeLabel'), `${label} must not enable an active label`)
      assertEqual(row.activeKnown, false, `${label} leaves active unknown`)
    }
  }

  const scope = { id: 'sess-1', sessionDir: resolve(process.cwd(), 'wp18-session') }
  const session = await adapter.listAccounts({ route: {}, accounts: [], session: scope })
  const codex = rowById(session, 'omp:openai-codex:7')
  const second = rowById(session, 'omp:openai-codex:8')
  const zen = rowById(session, 'omp:opencode-zen:3')
  assertEqual(codex.active, true, 'a proved session exposes the reported active row')
  assertEqual(codex.activeLabel, 'Active in this session', 'active is labelled as session-relative')
  assertEqual(codex.activeKnown, true, 'a proved session has a known active flag')
  assertEqual(second.active, false, 'a non-active row is explicitly false when session-scoped')
  assertEqual(second.activeLabel, 'Not active in this session', 'the inactive label is explicit')
  assertEqual(zen.active, true, 'an API-key row can be active in a session')
  assert(!jsonIncludes(session, 'last used'), 'the adapter never claims proof of use')

  const stringSession = await adapter.listAccounts({ route: {}, accounts: [], session: 'sess-string' })
  assert(!Object.hasOwn(rowById(stringSession, 'omp:openai-codex:7'), 'active'), 'a bare string id is a label, not proof')
  assertEqual(rowById(stringSession, 'omp:openai-codex:7').activeKnown, false, 'a bare string id leaves active unknown')

  const sessionIdObject = await adapter.listAccounts({
    route: {},
    accounts: [],
    session: { sessionId: 'sess-object' },
  })
  assertEqual(rowById(sessionIdObject, 'omp:openai-codex:7').activeKnown, false, 'an id without a dir is not proof')

  const mixedSession = await adapter.listAccounts({
    route: {},
    accounts: [],
    session: { id: '   ', sessionId: 'sess-mixed' },
  })
  assertEqual(rowById(mixedSession, 'omp:openai-codex:7').activeKnown, false, 'a sessionId without a dir is not proof')

  const routeSession = await adapter.listAccounts({
    route: { session: scope },
    accounts: [],
  })
  assertEqual(
    rowById(routeSession, 'omp:openai-codex:7').active,
    true,
    'route.session with a proved scope enables the active label',
  )
  assertEqual(
    routeSession.accounts.every((row) => row.activeKnown === true),
    true,
    'route.session marks every row as active-known',
  )

  const routeEmpty = await adapter.listAccounts({ route: { session: '' }, accounts: [] })
  assertEqual(
    routeEmpty.accounts.every((row) => !Object.hasOwn(row, 'active')),
    true,
    'an empty route.session does not enable active labels',
  )

  const statusSession = await adapter.statusAccount({
    route: { session: scope },
    accountId: 'omp:openai-codex:7',
  })
  assertEqual(statusSession.activeKnown, true, 'route.session scopes statusAccount too')
  assertEqual(statusSession.active, true, 'statusAccount reports the session active flag')
}

// An authenticated provider with no rows is a provider-level note, not a row.
{
  const catalog = [
    { id: 'opencode-zen', name: 'OpenCode Console', available: true, authenticated: true },
    { id: 'ollama', name: 'Ollama', available: true, authenticated: false },
  ]
  const adapter = makeAdapter(defaultHandler(catalog, {}))
  const result = await adapter.listAccounts({ route: {}, accounts: [] })
  assertEqual(result.status, 'empty', 'an auth-only catalog is empty, not an error')
  assertEqual(result.code, 'EMPTY', 'an auth-only catalog uses EMPTY')
  assertEqual(result.accounts.length, 0, 'no fake account row is synthesized')
  assertEqual(result.groups.length, 1, 'the authenticated provider still has a group')
  assertEqual(result.groups[0].providerId, 'opencode-zen', 'the group names the provider')
  assertEqual(result.groups[0].accounts.length, 0, 'the group has no rows')
  assertEqual(result.groups[0].authenticated, true, 'the group records provider-level auth')
  assertEqual(result.groups[0].readOnly, true, 'the provider note is read-only')
  assertEqual(result.groups[0].readOnlyReason, OMP_AUTH_ONLY_NOTE, 'the note explains the missing row')
  assertEqual(result.notes.length, 1, 'the provider-level note is surfaced once')
  assertEqual(result.notes[0].detail, OMP_AUTH_ONLY_NOTE, 'the note detail is safe and fixed')
  assertEqual(result.notes[0].providerId, 'opencode-zen', 'the note identifies the provider')
  assert(!jsonIncludes(result.accounts, 'API key'), 'the note is not an account row')
}

// Duplicate labels remain distinct rows because the credential id is the key.
{
  const catalog = [{ id: 'openai-codex', name: 'Codex', available: true, authenticated: true }]
  const rows = {
    'openai-codex': [
      { credentialId: 7, provider: 'openai-codex', label: 'Same Name', detail: 'first', type: 'oauth', active: false },
      { credentialId: 9, provider: 'openai-codex', label: 'Same Name', detail: 'second', type: 'oauth', active: false },
    ],
  }
  const adapter = makeAdapter(defaultHandler(catalog, rows))
  const result = await adapter.listAccounts({ route: {}, accounts: [] })
  assertEqual(result.accounts.length, 2, 'duplicate labels do not collapse accounts')
  assertEqual(result.accounts[0].label, 'Same Name', 'the first duplicate label is preserved')
  assertEqual(result.accounts[1].label, 'Same Name', 'the second duplicate label is preserved')
  assertEqual(result.accounts[0].id, 'omp:openai-codex:7', 'the first row has its credential id')
  assertEqual(result.accounts[1].id, 'omp:openai-codex:9', 'the second row has its credential id')
  assertEqual(new Set(result.accounts.map((row) => row.id)).size, 2, 'the stable ids are unique')
  assert(
    result.accounts.every((row) => !/codex [12]/i.test(row.label)),
    'no invented per-credential ordinal is used',
  )
}

// An empty RPC label gets a neutral primary label, not the internal stable id.
{
  const catalog = [{ id: 'opencode-zen', name: 'OpenCode Console', available: true, authenticated: true }]
  const rows = {
    'opencode-zen': [
      {
        credentialId: 4,
        provider: 'opencode-zen',
        label: '   ',
        detail: 'stored API key #4',
        type: 'api_key',
        active: false,
      },
    ],
  }
  const adapter = makeAdapter(defaultHandler(catalog, rows))
  const result = await adapter.listAccounts({ route: {}, accounts: [] })
  const row = result.accounts[0]
  assertEqual(row.id, 'omp:opencode-zen:4', 'the stable id is still exposed for actions')
  assertEqual(row.label, 'OMP credential', 'an empty RPC label uses the neutral label')
  assert(row.label !== row.id, 'the primary label is not the id-derived credential string')
  assert(!row.label.includes('omp:'), 'the primary label does not contain the internal id')
  assertEqual(row.providerId, 'opencode-zen', 'the provider is kept as secondary context')
  assertEqual(row.providerName, 'OpenCode Console', 'the provider name is kept as secondary context')
  assertEqual(row.statusDetail, 'stored API key #4', 'the detail still carries the secondary context')
}

// Selection: explicit id marks one row; unset marks exactly one default row.
{
  const adapter = makeAdapter()
  const explicit = await adapter.listAccounts({
    route: {},
    accounts: [],
    selection: { omp: 'omp:anthropic:11' },
  })
  assertEqual(rowById(explicit, 'omp:anthropic:11').selected, true, 'the selected id is marked')
  assertEqual(
    explicit.accounts.filter((row) => row.selected).length,
    1,
    'explicit selection marks exactly one row',
  )

  const asString = await adapter.listAccounts({
    route: {},
    accounts: [],
    selection: 'omp:openai-codex:8',
  })
  assertEqual(rowById(asString, 'omp:openai-codex:8').selected, true, 'a string selection is accepted')
  assertEqual(rowById(asString, 'omp:openai-codex:7').selected, false, 'the active row is not also selected')

  const registryLike = {
    selection(provider) {
      assertEqual(provider, 'omp', 'the registry selection is asked for OMP')
      return 'omp:opencode-zen:3'
    },
  }
  const fromRegistry = await adapter.listAccounts({ route: {}, accounts: registryLike })
  assertEqual(rowById(fromRegistry, 'omp:opencode-zen:3').selected, true, 'registry selection is honored')

  const registryAccount = {
    id: 'omp:work',
    provider: 'omp',
    label: 'Work',
    binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 8, profile: null },
    authType: 'oauth',
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    source: 'manual',
  }
  const fromBinding = await adapter.listAccounts({
    route: {},
    accounts: [registryAccount],
    selection: { omp: 'omp:work' },
  })
  assertEqual(
    rowById(fromBinding, 'omp:openai-codex:8').selected,
    true,
    'a registry row id is resolved through its credential binding',
  )

  const dangling = await adapter.listAccounts({
    route: {},
    accounts: [],
    selection: 'omp:missing:99',
  })
  assertEqual(
    dangling.accounts.filter((row) => row.selected).length,
    0,
    'a dangling selection selects no row',
  )
}

// Status projection from a listed row, a registry row and a missing credential.
{
  const calls = []
  const adapter = makeAdapter(defaultHandler(), calls)
  const scope = { id: 'sess-1', sessionDir: resolve(process.cwd(), 'wp18-status-session') }
  const listed = await adapter.listAccounts({ route: {}, accounts: [], session: scope })
  const row = rowById(listed, 'omp:openai-codex:7')

  const status = await adapter.statusAccount({
    route: {},
    account: row,
    session: scope,
    selected: true,
  })
  assertEqual(status.status, 'signed-in', 'status re-probes the stored OAuth credential')
  assertEqual(status.statusDetail, row.statusDetail, 'status carries the safe detail')
  assertEqual(status.accountId, 'omp:openai-codex:7', 'status names the stable row id')
  assertEqual(status.credentialId, 7, 'status keeps the credential id for the caller')
  assertEqual(status.activeKnown, true, 'status exposes active only for a session-scoped probe')
  assertEqual(status.active, true, 'the session active flag is reported')
  assertEqual(status.account.status, 'signed-in', 'the projected account row carries status')
  assertEqual(status.account.selected, true, 'the requested selection is preserved')
  assertEqual(status.account.active, true, 'the projected row keeps the session active flag')
  assertEqual(status.account.activeLabel, 'Active in this session', 'the projected row labels active safely')

  const noSession = await adapter.statusAccount({ route: {}, account: row })
  assert(!Object.hasOwn(noSession, 'active'), 'status without a session does not claim active')
  assertEqual(noSession.activeKnown, false, 'status without a session marks active unknown')

  const registryRow = {
    id: 'omp:work',
    provider: 'omp',
    label: 'Work',
    binding: { kind: 'ompCredential', providerId: 'anthropic', credentialId: 11, profile: null },
    authType: 'oauth',
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    source: 'manual',
  }
  const fromRegistry = await adapter.statusAccount({ route: {}, account: registryRow })
  assertEqual(fromRegistry.status, 'signed-in', 'a registry credential binding is re-probed')
  assertEqual(fromRegistry.credentialId, 11, 'the binding credential id is used')

  const goneRows = { 'openai-codex': [] }
  const goneCatalog = [CATALOG[0]]
  const gone = await makeAdapter(defaultHandler(goneCatalog, goneRows)).statusAccount({
    route: {},
    accountId: 'omp:openai-codex:7',
  })
  assertEqual(gone.status, 'signed-out', 'a credential that is no longer stored is signed-out')
  assertMatch(gone.detail, /no longer stored/, 'the missing-credential detail is explicit')
  assertEqual(gone.account.status, 'signed-out', 'the projected missing row is signed-out')

  const invalid = await adapter.statusAccount({ route: {}, account: {} })
  assertEqual(invalid.status, 'unknown', 'an invalid row is unknown')
  assertEqual(invalid.code, 'INVALID_INPUT', 'an invalid row reports INVALID_INPUT')
  assert(!jsonIncludes(invalid, 'Error:'), 'raw input is not echoed')

  const accountCalls = calls.filter((call) => call.method === 'get_logout_accounts')
  assert(accountCalls.length > 0, 'status uses the safe account RPC')
  assert(
    calls.every((call) => ['get_login_providers', 'get_logout_accounts', 'get_session_stats'].includes(call.method)),
    'status never calls login or logout',
  )
}

// M1: a selected registry alias stays selected in statusAccount and the
// canonical RPC id is what both `accountId` and `account.id` expose.
{
  const adapter = makeAdapter()
  const registryRow = {
    id: 'omp:work',
    provider: 'omp',
    label: 'Work',
    binding: { kind: 'ompCredential', providerId: 'anthropic', credentialId: 11, profile: null },
    authType: 'oauth',
  }
  const status = await adapter.statusAccount({
    route: {},
    account: registryRow,
    accounts: [registryRow],
    selection: { omp: 'omp:work' },
  })
  assertEqual(status.accountId, 'omp:anthropic:11', 'status reports the canonical credential id')
  assertEqual(status.account.id, 'omp:anthropic:11', 'the projected row uses the canonical id')
  assertEqual(status.account.selected, true, 'the registry alias keeps the selected flag')

  const byAlias = await adapter.statusAccount({
    route: {},
    accountId: 'omp:work',
    accounts: [registryRow],
    selection: { omp: 'omp:work' },
  })
  assertEqual(byAlias.accountId, 'omp:anthropic:11', 'an alias accountId resolves to the canonical id')
  assertEqual(byAlias.account.selected, true, 'an alias accountId keeps the selected flag')

  const registrySelection = await adapter.statusAccount({
    route: {},
    account: registryRow,
    accounts: { list: () => [registryRow], selection: () => 'omp:work' },
  })
  assertEqual(
    registrySelection.account.selected,
    true,
    'a registry selection callback resolves the alias in statusAccount',
  )
}

// M2: factory/route profiles are carried in the RPC options and rows record
// the store they were read from.
{
  const calls = []
  const adapter = makeAdapter(defaultHandler(), calls, { profile: 'work' })
  const listed = await adapter.listAccounts({ route: {}, accounts: [] })
  const catalogCall = calls.find((call) => call.method === 'get_login_providers')
  assertEqual(catalogCall.options.profile, 'work', 'the factory profile scopes the catalog probe')
  const accountCalls = calls.filter((call) => call.method === 'get_logout_accounts')
  assert(accountCalls.length > 0, 'a profiled list reads provider accounts')
  assert(
    accountCalls.every((call) => call.options.profile === 'work'),
    'the factory profile scopes every provider probe',
  )
  assertEqual(listed.accounts[0].profile, 'work', 'rows record the store they were read from')

  calls.length = 0
  const status = await adapter.statusAccount({ route: {}, accountId: 'omp:anthropic:11' })
  assertEqual(status.profile, 'work', 'status reports its profile')
  const statusCall = calls.find((call) => call.method === 'get_logout_accounts')
  assertEqual(statusCall.options.profile, 'work', 'status re-probes the factory profile store')

  calls.length = 0
  await adapter.statusAccount({ route: { profile: 'route-work' }, accountId: 'omp:anthropic:11' })
  assertEqual(
    calls.find((call) => call.method === 'get_logout_accounts').options.profile,
    'route-work',
    'a route profile overrides the factory profile',
  )

  // A named factory profile must not probe a root-bound registry row.
  calls.length = 0
  const rootRow = {
    id: 'omp:root',
    provider: 'omp',
    label: 'Root',
    binding: { kind: 'ompCredential', providerId: 'anthropic', credentialId: 11, profile: null },
    authType: 'oauth',
  }
  const mismatch = await adapter.statusAccount({ route: {}, account: rootRow })
  assertEqual(mismatch.code, 'INVALID_INPUT', 'a root binding under a named profile is refused')
  assertEqual(calls.length, 0, 'the profile conflict never opens the RPC')

  const otherRow = {
    id: 'omp:other',
    provider: 'omp',
    label: 'Other',
    binding: { kind: 'ompCredential', providerId: 'anthropic', credentialId: 11, profile: 'other' },
    authType: 'oauth',
  }
  const other = await adapter.statusAccount({ route: {}, account: otherRow })
  assertEqual(other.code, 'INVALID_INPUT', 'a binding from another profile is refused')
}

// M2: without an explicit profile, a registry binding scopes that provider's
// probe; conflicting binding profiles for one provider fail closed.
{
  const calls = []
  const adapter = makeAdapter(defaultHandler(), calls)
  const registryRow = {
    id: 'omp:work',
    provider: 'omp',
    label: 'Work',
    binding: { kind: 'ompCredential', providerId: 'anthropic', credentialId: 11, profile: 'work' },
    authType: 'oauth',
  }
  const listed = await adapter.listAccounts({ route: {}, accounts: [registryRow] })
  const anthropicCall = calls.find(
    (call) => call.method === 'get_logout_accounts' && call.params.providerId === 'anthropic',
  )
  assertEqual(anthropicCall.options.profile, 'work', 'a binding profile scopes that provider probe')
  assertEqual(rowById(listed, 'omp:anthropic:11').profile, 'work', 'the row records the binding profile')

  calls.length = 0
  const status = await adapter.statusAccount({ route: {}, account: registryRow, accounts: [registryRow] })
  assertEqual(status.profile, 'work', 'status uses the binding profile with no factory/route profile')
  assertEqual(calls[0].options.profile, 'work', 'the binding profile is carried in the status RPC options')

  const conflicting = [
    registryRow,
    {
      id: 'omp:root',
      provider: 'omp',
      label: 'Root',
      binding: { kind: 'ompCredential', providerId: 'anthropic', credentialId: 12, profile: null },
      authType: 'oauth',
    },
  ]
  const ambiguous = await makeAdapter().listAccounts({ route: {}, accounts: conflicting })
  assertEqual(ambiguous.code, 'INVALID_INPUT', 'conflicting binding profiles for one provider fail closed')
  assertEqual(ambiguous.accounts.length, 0, 'an ambiguous profile returns no rows')
}

// Low: OMP primary labels and provider names drop credential-shaped text while
// keeping the account email that the UI uses as the label.
{
  const catalog = [
    { id: 'opencode-zen', name: 'sk-live-SECRETNAME Console', available: true, authenticated: true },
  ]
  const rows = {
    'opencode-zen': [
      {
        credentialId: 3,
        provider: 'opencode-zen',
        label: 'sk-live-SECRETLABEL owner@example.com',
        detail: '',
        type: 'api_key',
        active: false,
      },
    ],
  }
  const adapter = makeAdapter(defaultHandler(catalog, rows))
  const result = await adapter.listAccounts({ route: {}, accounts: [] })
  const row = result.accounts[0]
  assert(!jsonIncludes(row, 'SECRETLABEL'), 'a secret-shaped label is redacted')
  assert(row.label.includes('<redacted>'), 'the redacted label keeps the marker')
  assert(row.label.includes('owner@example.com'), 'the account email is kept as the display label')
  assert(!jsonIncludes(result, 'SECRETNAME'), 'a secret-shaped provider name is redacted')
}

// API-key status re-probes through the safe account list without a catalog call.
{
  const calls = []
  const adapter = makeAdapter(defaultHandler(), calls)
  const status = await adapter.statusAccount({
    route: {},
    accountId: 'omp:opencode-zen:3',
  })
  assertEqual(status.status, 'api-key', 'an API-key status maps to api-key')
  assertEqual(status.statusDetail, 'stored API key #3', 'the API-key detail is preserved safely')
  assertEqual(status.credentialId, 3, 'the re-probe reports the credential id')
  assertEqual(status.activeKnown, false, 'status without a session leaves active unknown')
  assert(!Object.hasOwn(status, 'active'), 'API-key status without a session does not claim active')
  assertEqual(status.account.authType, 'api_key', 'the projected API-key row keeps its auth type')
  assertEqual(status.account.status, 'api-key', 'the projected API-key row keeps its status')
  assertEqual(status.account.label, 'API key #3', 'the projected API-key row keeps its label')
  assertEqual(status.account.id, 'omp:opencode-zen:3', 'the projected API-key row keeps its stable id')
  assert(
    calls.every((call) => call.method === 'get_logout_accounts'),
    'status re-probes only the account list, not the provider catalog',
  )
}

// A throwing registry list is a warning, not a reason to lose OMP rows.
{
  const calls = []
  const adapter = makeAdapter(defaultHandler(), calls)
  const brokenRegistry = {
    list() {
      throw new Error('SECRET registry failure')
    },
  }
  const result = await adapter.listAccounts({ route: {}, accounts: brokenRegistry })
  assertEqual(result.status, 'ok', 'a degraded registry still returns the safe RPC rows')
  assertEqual(result.accounts.length, 4, 'the degraded registry does not hide OMP credentials')
  assertEqual(result.degraded, true, 'the result is marked degraded')
  assertEqual(result.errors[0].code, 'REGISTRY_DEGRADED', 'the degraded registry is classified')
  assertMatch(result.warnings[0], /REGISTRY_DEGRADED/, 'the warning names the code')
  assert(!jsonIncludes(result, 'SECRET registry failure'), 'the raw registry error is not echoed')
}

// The catalog call can be skipped when the caller supplies names; the six
// methods are still limited to the two read-only RPCs.
{
  const calls = []
  const adapter = makeAdapter(defaultHandler(), calls)
  const supplied = await adapter.listAccounts({
    route: {},
    accounts: [],
    providers: CATALOG,
  })
  assertEqual(supplied.accounts.length, 4, 'a supplied catalog produces the same rows')
  assertEqual(
    calls.filter((call) => call.method === 'get_login_providers').length,
    0,
    'a supplied catalog avoids the catalog RPC',
  )
  assertEqual(
    calls.filter((call) => call.method === 'get_logout_accounts').length,
    3,
    'a supplied catalog still reads each authenticated provider',
  )

  const namesCalls = []
  const namesAdapter = makeAdapter((method, params) => {
    if (method === 'get_logout_accounts') {
      return response(method, {
        accounts: [{ credentialId: 1, provider: params.providerId, label: 'Only', detail: '', type: 'oauth', active: false }],
      })
    }
    throw new Error('catalog should not be called when provider names are supplied')
  }, namesCalls)
  const named = await namesAdapter.listAccounts({
    route: {},
    accounts: [],
    providerIds: ['custom-omp'],
    providerNames: { 'custom-omp': 'Custom OMP' },
  })
  assertEqual(named.accounts[0].providerName, 'Custom OMP', 'a supplied provider name is used')
  assertEqual(
    namesCalls.filter((call) => call.method === 'get_login_providers').length,
    0,
    'providerNames alone skip the catalog RPC',
  )

  const idCalls = []
  const idAdapter = makeAdapter((method, params) => {
    if (method === 'get_logout_accounts') {
      return response(method, {
        accounts: [{ credentialId: 2, provider: params.providerId, label: 'Only', detail: '', type: 'oauth', active: false }],
      })
    }
    throw new Error('catalog should not be called for an explicit provider scope')
  }, idCalls)
  const byId = await idAdapter.listAccounts({
    route: {},
    accounts: [],
    providerIds: ['custom-omp'],
  })
  assertEqual(byId.accounts[0].providerId, 'custom-omp', 'an explicit provider id is queried')
  assertEqual(byId.accounts[0].providerName, 'custom-omp', 'an unnamed provider falls back to its id')
  assertEqual(
    idCalls.filter((call) => call.method === 'get_login_providers').length,
    0,
    'an explicit provider id skips the catalog RPC',
  )
}

// Parse changes fail closed: no guessed rows, safe code, no raw payload echo.
{
  const cases = [
    ['catalog shape', (method) => (method === 'get_login_providers' ? { providers: 'changed' } : response(method, { accounts: [] }))],
    ['catalog entry', (method) => (method === 'get_login_providers' ? { providers: [{ name: 'No id' }] } : response(method, { accounts: [] }))],
    ['accounts shape', (method) => (method === 'get_login_providers' ? response(method, { providers: CATALOG }) : { accounts: 'changed' })],
    ['missing credential id', (method) => (method === 'get_login_providers'
      ? response(method, { providers: CATALOG })
      : response(method, { accounts: [{ provider: 'openai-codex', label: 'x', type: 'oauth' }] }))],
    ['unknown type', (method) => (method === 'get_login_providers'
      ? response(method, { providers: CATALOG })
      : response(method, { accounts: [{ credentialId: 1, provider: 'openai-codex', label: 'x', type: 'cookie' }] }))],
    ['provider mismatch', (method) => (method === 'get_login_providers'
      ? response(method, { providers: CATALOG })
      : response(method, { accounts: [{ credentialId: 1, provider: 'anthropic', label: 'x', type: 'oauth' }] }))],
    ['wrong command', (method) => ({ type: 'response', command: 'logout', success: true, data: { accounts: [] } })],
    ['event frame', () => ({ type: 'ready', protocolVersion: 1 })],
    ['failed frame', () => ({ type: 'response', success: false, error: 'SECRET failure text' })],
    ['null frame', () => null],
  ]
  for (const [label, handler] of cases) {
    const adapter = makeAdapter(handler)
    const result = await adapter.listAccounts({ route: {}, accounts: [] })
    assertEqual(result.status, 'error', `a changed ${label} fails closed`)
    assert(result.code === 'PARSE_CHANGED' || result.code === 'SPAWN_FAILED', `${label} is classified`)
    assertEqual(result.accounts.length, 0, `${label} never returns guessed rows`)
    assertEqual(result.groups.length, 0, `${label} never returns guessed groups`)
    assert(!jsonIncludes(result, 'SECRET failure text'), `${label} does not echo RPC values`)
  }

  const statusAdapter = makeAdapter((method) => (method === 'get_logout_accounts'
    ? { accounts: [{ provider: 'openai-codex', label: 'x', type: 'oauth' }] }
    : response(method, { providers: CATALOG })))
  const status = await statusAdapter.statusAccount({
    route: {},
    accountId: 'omp:openai-codex:7',
  })
  assertEqual(status.status, 'unknown', 'a status parse change fails closed')
  assertEqual(status.code, 'PARSE_CHANGED', 'a status parse change is classified')
  assert(!jsonIncludes(status, 'SECRET'), 'a status parse change does not echo payload values')
}

// Bounded timeout and cooperative cancellation; cancellation wins over timeout.
{
  const hangAdapter = makeAdapter(() => new Promise(() => {}), [], { timeoutMs: 20 })
  const started = Date.now()
  const timedOut = await hangAdapter.listAccounts({ route: {}, accounts: [] })
  assert(Date.now() - started < 1_000, 'a hung catalog is bounded by the timeout')
  assertEqual(timedOut.status, 'error', 'a timeout fails closed')
  assertEqual(timedOut.code, 'TIMEOUT', 'a timeout reports TIMEOUT')
  assertEqual(timedOut.error.code, 'TIMEOUT', 'the error object carries TIMEOUT')
  assertEqual(timedOut.accounts.length, 0, 'a timeout returns no rows')

  const statusTimeout = await hangAdapter.statusAccount({
    route: {},
    accountId: 'omp:openai-codex:7',
  })
  assertEqual(statusTimeout.status, 'unknown', 'a status timeout is unknown')
  assertEqual(statusTimeout.code, 'TIMEOUT', 'a status timeout reports TIMEOUT')

  const calls = []
  const preAdapter = makeAdapter(defaultHandler(), calls)
  const pre = new AbortController()
  pre.abort()
  const cancelledResult = await preAdapter.listAccounts({ route: {}, accounts: [], signal: pre.signal })
  assertEqual(cancelledResult.code, 'CANCELLED', 'a pre-aborted list reports CANCELLED')
  assertEqual(calls.length, 0, 'a pre-aborted list never opens the RPC')

  const abortCalls = []
  const abortAdapter = makeAdapter(
    () => new Promise(() => {}),
    abortCalls,
    { timeoutMs: 1_000 },
  )
  const controller = new AbortController()
  const pending = abortAdapter.listAccounts({ route: {}, accounts: [], signal: controller.signal })
  await delay(5)
  const abortedAt = Date.now()
  controller.abort()
  const aborted = await pending
  assert(Date.now() - abortedAt < 400, 'an abort does not wait for the 1 s timeout')
  assertEqual(aborted.code, 'CANCELLED', 'an in-flight abort reports CANCELLED')
}

// Secret non-leakage: credential-like RPC fields are never copied; connection
// and detail text are redacted; no token request is ever made.
{
  const secretDetail = 'stored key token=SECRETDETAILVALUE'
  const catalog = [
    { id: 'opencode-zen', name: 'OpenCode Console', available: true, authenticated: true },
  ]
  const rows = {
    'opencode-zen': [
      {
        credentialId: 3,
        provider: 'opencode-zen',
        label: 'API key #3',
        detail: secretDetail,
        type: 'api_key',
        active: true,
        credential: 'sk-live-SECRET123',
        accessToken: 'SECRETACCESS',
        refreshToken: 'SECRETREFRESH',
        value: 'SECRETVALUE',
        connection: {
          disconnectLabel: 'Disconnect token SECRET1DISCONNECT',
          manage: {
            label: 'Manage',
            url: 'https://example.test/manage?token=SECRETURL',
          },
          secret: 'SECRETCONNECTION',
        },
      },
    ],
  }
  const calls = []
  const adapter = makeAdapter(defaultHandler(catalog, rows), calls)
  const result = await adapter.listAccounts({
    route: {},
    accounts: [],
    selection: { omp: 'omp:opencode-zen:3' },
  })
  assertEqual(result.accounts.length, 1, 'the safe row is still listed')
  assertNoSecrets(result, 'an RPC payload with secret-shaped fields')
  assert(!jsonIncludes(result, 'SECRETDETAILVALUE'), 'a token in detail is redacted')
  assert(!jsonIncludes(result, 'SECRET1DISCONNECT'), 'a token in a connection label is redacted')
  assert(!jsonIncludes(result, 'SECRETURL'), 'a token in a manage URL is redacted')
  assert(!jsonIncludes(result, 'SECRETCONNECTION'), 'unknown connection fields are dropped')
  assert(!Object.hasOwn(result.accounts[0], 'credential'), 'unknown account fields are dropped')
  assert(!Object.hasOwn(result.accounts[0], 'accessToken'), 'token fields are dropped')
  assert(
    calls.every((call) => call.method === 'get_login_providers' || call.method === 'get_logout_accounts'),
    'neither login nor logout is ever called',
  )
  assert(
    calls.every((call) => {
      const keys = Object.keys(call.params)
      return keys.length === 0 || (keys.length === 1 && keys[0] === 'providerId')
    }),
    'no request carries a credential id, token or value',
  )
  assertNoSecrets(calls, 'the RPC request log')
}

console.log('accounts omp adapter PASS')
