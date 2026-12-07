/**
 * Cross-provider envelope normalization: one internal list/status result for all
 * five adapter shapes, trusted alias/selection merge, inherited safe errors and
 * warnings, epoch-ms `checkedAt`, the closed status enum (including `limited`),
 * cancellation, throws and concrete (never aspirational) capabilities.
 */
import { assert, assertEqual } from './_assert.mjs'
import { normalizeList, normalizeStatus } from '../src/accounts/normalize.js'
import { AccountError, ACCOUNT_STATUS, PROVIDERS } from '../src/accounts/types.js'

const NO_CAPABILITIES = Object.freeze({
  list: true,
  add: false,
  use: false,
  remove: false,
  reAuth: false,
  deleteData: false,
})

function baseContext(overrides = {}) {
  return { scopeKey: 'scope:test', capabilities: NO_CAPABILITIES, ...overrides }
}

function actionsOf(row) {
  return { ...row.actions }
}

function allActionsFalse(actions) {
  return Object.values(actions).every((value) => value === false)
}

// ---------------------------------------------------------------------------
// Codex list: warnings are strings, errors are per-row `{id, code}`, and the
// adapter row is a projected view with a status that may be `limited`.
// ---------------------------------------------------------------------------

{
  const trusted = [
    {
      id: 'codex:work',
      provider: 'codex',
      label: 'Work alias',
      binding: { kind: 'codexHome', codexHome: 'C:\\managed\\codex' },
    },
  ]
  const raw = {
    provider: 'codex',
    status: 'ok',
    accounts: [
      {
        id: 'codex:default',
        provider: 'codex',
        label: 'Host default',
        authType: 'oauth',
        status: 'signed-in',
        statusDetail: 'Signed in with ChatGPT',
        bindingKind: 'default',
        activeScope: 'spawn',
        selected: true,
        inUseBySessions: 0,
        readOnlyReason: 'read-only adapter',
        identity: { email: 'a@example.com', planType: 'plus', userId: 'must-drop' },
        quota: { limits: [{ id: 'weekly', usedPercent: 20 }], token: 'must-drop' },
        checkedAt: 101,
      },
      {
        id: 'codex:work',
        provider: 'codex',
        label: 'Native label',
        authType: 'oauth',
        status: 'limited',
        statusDetail: 'Rate limited until reset',
        bindingKind: 'codexHome',
        activeScope: 'spawn',
        selected: false,
        inUseBySessions: 2,
        checkedAt: 102,
      },
    ],
    warnings: [
      'REGISTRY_DEGRADED: registry account rows could not be read',
      'note without a code',
    ],
    errors: [{ id: 'codex:work', code: 'PARSE_CHANGED' }],
    checkedAt: 100,
  }

  const result = normalizeList('codex', raw, baseContext({ accounts: trusted }))
  assertEqual(result.provider, 'codex', 'codex list keeps the provider')
  assertEqual(result.status, 'ok', 'a list with rows is ok')
  assertEqual(result.checkedAt, 100, 'checkedAt comes from the adapter completion timestamp')
  assertEqual(result.code, 'PARTIAL', 'row errors are surfaced without inventing a raw code')
  assertEqual(result.accounts.length, 2, 'both rows are preserved')

  const [defaultRow, workRow] = result.accounts
  assertEqual(defaultRow.id, 'codex:default', 'the default row id is unchanged')
  assertEqual(defaultRow.checkedAt, 101, 'a row timestamp overrides the envelope timestamp')
  assertEqual(defaultRow.selected, true, 'an absent selection context preserves the adapter selection')
  assertEqual(workRow.label, 'Work alias', 'a trusted registry alias replaces the adapter label')
  assertEqual(workRow.checkedAt, 102, 'row checkedAt is preserved')
  assertEqual(workRow.status, 'limited', 'limited is a first-class status, never an error')
  assertEqual(workRow.binding.kind, 'codexHome', 'a trusted registry binding is attached')
  assertEqual(workRow.binding.codexHome, 'C:\\managed\\codex', 'the trusted locator is preserved internally')
  assertEqual(workRow.error, { code: 'PARSE_CHANGED', message: 'PARSE_CHANGED' }, 'a row error is attached')

  assertEqual(defaultRow.identity, { email: 'a@example.com', planType: 'plus' }, 'identity is allowlisted')
  assertEqual(defaultRow.quota.limits, [{ id: 'weekly', usedPercent: 20 }], 'quota is bounded and secret-free')
  assert(!Object.hasOwn(defaultRow.quota, 'token'), 'a secret-shaped quota key is dropped')

  assertEqual(result.warnings.length, 2, 'both inherited warning strings become safe entries')
  assertEqual(result.warnings[0].code, 'REGISTRY_DEGRADED', 'a coded warning keeps its code')
  assertEqual(result.warnings[1].code, 'PARTIAL', 'an uncoded warning is classified PARTIAL')
  assertEqual(result.errors.length, 1, 'the inherited row error is kept')
  assertEqual(result.errors[0].code, 'PARSE_CHANGED', 'the inherited error code is kept')
  assert(allActionsFalse(actionsOf(defaultRow)), 'a read-only factory disables every row action')
  assertEqual(result.capabilities.list, true, 'list is enabled by the runtime factory')
  assertEqual(result.capabilities.add, false, 'the aspirational Codex add capability is never enabled')
  assertEqual(result.capabilities.use, false, 'the aspirational Codex use capability is never enabled')

  const selected = normalizeList('codex', raw, baseContext({
    accounts: trusted,
    selection: 'codex:work',
  }))
  assertEqual(selected.accounts[0].selected, false, 'an explicit trusted selection clears other rows')
  assertEqual(selected.accounts[1].selected, true, 'the selected id wins over the adapter hint')

  const cleared = normalizeList('codex', raw, baseContext({
    accounts: trusted,
    selection: null,
  }))
  assertEqual(cleared.accounts.every((row) => row.selected === false), true, 'selection null means no row is selected')
}

// ---------------------------------------------------------------------------
// Grok list: `status` says empty even though `code` says OK; EMPTY must win.
// A limited row must survive.
// ---------------------------------------------------------------------------

{
  const empty = normalizeList('grok', {
    status: 'empty',
    accounts: [],
    warnings: [],
    checkedAt: 201,
    code: 'OK',
  }, baseContext())
  assertEqual(empty.status, 'empty', 'no rows is empty, not ok')
  assertEqual(empty.code, 'EMPTY', 'EMPTY is the normalized code for an empty list')
  assertEqual(empty.checkedAt, 201, 'the empty envelope timestamp is kept')

  const okButNoRows = normalizeList('grok', {
    status: 'ok',
    accounts: [],
    warnings: [],
    checkedAt: 202,
    code: 'OK',
  }, baseContext())
  assertEqual(okButNoRows.status, 'empty', 'an ok envelope with no rows is still empty')
  assertEqual(okButNoRows.code, 'EMPTY', 'OK is not trusted for an empty row set')

  const raw = {
    status: 'ok',
    accounts: [
      {
        id: 'grok:default',
        provider: 'grok',
        label: 'Host default',
        authType: 'oauth',
        status: 'signed-in',
        selected: true,
        bindingKind: 'default',
        activeScope: 'spawn',
        inUseBySessions: 0,
        checkedAt: 203,
      },
      {
        id: 'grok:work',
        provider: 'grok',
        label: 'Work',
        authType: 'oauth',
        status: 'limited',
        statusDetail: 'Rate limited',
        selected: false,
        bindingKind: 'grokHome',
        activeScope: 'spawn',
        inUseBySessions: 0,
        errorCode: 'AUTH_FAILED',
        checkedAt: 204,
      },
    ],
    warnings: ['grok: skipped an account without a usable Grok home'],
    errors: [{ id: 'grok:work', code: 'AUTH_FAILED' }],
    checkedAt: 203,
    code: 'OK',
  }
  const result = normalizeList('grok', raw, baseContext())
  assertEqual(result.status, 'ok', 'rows make the list ok')
  assertEqual(result.accounts[1].status, 'limited', 'Grok limited is preserved')
  assertEqual(result.accounts[1].error.code, 'AUTH_FAILED', 'Grok errorCode becomes a safe row error')
  assertEqual(result.warnings[0].code, 'PARTIAL', 'an uncoded provider warning is PARTIAL')
  assertEqual(result.errors[0].id, undefined, 'safe errors never expose a native row id')
  assertEqual(result.code, 'PARTIAL', 'inherited row errors mark the list partial')
}

// ---------------------------------------------------------------------------
// OpenCode list: fatal error envelope, groups and warnings; then a normal list
// with a projected row and an active flag.
// ---------------------------------------------------------------------------

{
  const cancelled = normalizeList('opencode', {
    provider: 'opencode',
    status: 'error',
    accounts: [],
    groups: [],
    warnings: ['CANCELLED: OpenCode account listing was cancelled'],
    errors: [{ code: 'CANCELLED' }],
    checkedAt: 301,
    code: 'CANCELLED',
    error: { code: 'CANCELLED', message: 'OpenCode account listing was cancelled' },
  }, baseContext())
  assertEqual(cancelled.status, 'error', 'a CANCELLED envelope is an error result')
  assertEqual(cancelled.code, 'CANCELLED', 'cancellation keeps its typed code')
  assertEqual(cancelled.accounts.length, 0, 'a fatal cancellation has no rows')
  assertEqual(cancelled.checkedAt, 301, 'the cancellation timestamp is preserved')

  const raw = {
    provider: 'opencode',
    status: 'ok',
    accounts: [
      {
        id: 'opencode:cred_1',
        provider: 'opencode',
        label: 'Personal',
        authType: 'oauth',
        status: 'signed-in',
        bindingKind: 'opencodeCredential',
        activeScope: 'profile-global',
        selected: true,
        active: true,
        inUseBySessions: 1,
        checkedAt: 302,
        binding: {
          kind: 'opencodeCredential',
          integrationId: 'openai',
          credentialId: 'cred_1',
        },
      },
    ],
    groups: [{ integrationId: 'openai', name: 'OpenAI', accounts: [] }],
    integrations: [{ integrationId: 'openai', name: 'OpenAI', accounts: [] }],
    warnings: ['SPAWN_FAILED: the active OpenCode credential could not be read'],
    errors: [],
    checkedAt: 302,
    code: 'OK',
  }
  const result = normalizeList('opencode', raw, baseContext())
  assertEqual(result.status, 'ok', 'an OpenCode list with rows is ok')
  assertEqual(result.accounts[0].active, true, 'the active flag is preserved')
  assertEqual(result.accounts[0].activeKnown, true, 'an observed active flag is known')
  assertEqual(result.accounts[0].binding.kind, 'opencodeCredential', 'a validated native locator is kept internally')
  assertEqual(result.warnings[0].code, 'SPAWN_FAILED', 'the inherited warning code is kept')
  assertEqual(result.code, 'OK', 'a non-fatal warning does not make status partial without an error')
}

// ---------------------------------------------------------------------------
// OMP list: provider notes, native rows with bindings, and OMP's display-only
// first-row `selected` hint that must not become a trusted selection.
// ---------------------------------------------------------------------------

{
  const trusted = [
    {
      id: 'omp:openai-codex:7',
      provider: 'omp',
      label: 'OMP work alias',
      binding: {
        kind: 'ompCredential',
        providerId: 'openai-codex',
        credentialId: 7,
        profile: null,
      },
    },
  ]
  const raw = {
    provider: 'omp',
    status: 'ok',
    accounts: [
      {
        id: 'omp:openai-codex:7',
        provider: 'omp',
        label: 'user@example.com',
        authType: 'oauth',
        status: 'signed-in',
        bindingKind: 'ompCredential',
        activeScope: 'session-sticky',
        selected: true,
        activeKnown: true,
        active: true,
        inUseBySessions: 0,
        readOnly: true,
        checkedAt: 401,
        binding: {
          kind: 'ompCredential',
          providerId: 'openai-codex',
          credentialId: 7,
          profile: null,
        },
      },
    ],
    groups: [],
    notes: [
      {
        provider: 'omp',
        providerId: 'opencode-zen',
        readOnly: true,
        detail: 'Authenticated provider with no stored credential rows',
      },
    ],
    warnings: [],
    errors: [],
    checkedAt: 400,
    code: 'OK',
  }
  const result = normalizeList('omp', raw, baseContext({ accounts: trusted, selection: null }))
  assertEqual(result.accounts[0].label, 'OMP work alias', 'the registry alias wins over the native label')
  assertEqual(result.accounts[0].selected, false, "OMP's first-row display hint is not a trusted selection")
  assertEqual(result.accounts[0].active, true, 'the session-relative active flag is preserved')
  assertEqual(result.accounts[0].binding.credentialId, 7, 'the trusted binding wins over the row copy')
  assertEqual(result.notes.length, 1, 'an OMP provider note is preserved')
  assertEqual(result.notes[0].code, 'NOT_SUPPORTED', 'a read-only provider note is a NOT_SUPPORTED note')
  assertEqual(result.notes[0].message, 'Authenticated provider with no stored credential rows', 'the note text is retained')
  assertEqual(result.checkedAt, 400, 'the envelope timestamp is kept')
  assertEqual(result.code, 'OK', 'an empty note is not an inherited error')
}

// ---------------------------------------------------------------------------
// Hermes list: pooled rows with nextUp, groups and an empty code.
// ---------------------------------------------------------------------------

{
  const raw = {
    provider: 'hermes',
    status: 'ok',
    accounts: [
      {
        id: 'hermes:anthropic:abcdef',
        provider: 'hermes',
        label: 'Pool entry',
        authType: 'oauth',
        status: 'signed-in',
        bindingKind: 'hermesCredential',
        activeScope: 'pool-next-up',
        selected: false,
        nextUp: true,
        inUseBySessions: 0,
        checkedAt: 501,
        binding: {
          kind: 'hermesCredential',
          providerId: 'anthropic',
          entryId: 'abcdef',
          profile: 'work',
        },
      },
    ],
    groups: [],
    warnings: [],
    errors: [],
    checkedAt: 500,
    code: 'OK',
  }
  const result = normalizeList('hermes', raw, baseContext({ selection: 'hermes:anthropic:abcdef' }))
  assertEqual(result.status, 'ok', 'a Hermes row makes the list ok')
  assertEqual(result.accounts[0].nextUp, true, 'the Hermes next-up marker is preserved')
  assertEqual(result.accounts[0].selected, true, 'an explicit Hermes selection is preserved')
  assertEqual(result.accounts[0].binding.entryId, 'abcdef', 'the pooled entry locator is kept internally')
  assertEqual(result.accounts[0].checkedAt, 501, 'the row timestamp is kept')
}

// ---------------------------------------------------------------------------
// Status envelopes for all five providers.
// ---------------------------------------------------------------------------

{
  const codex = normalizeStatus('codex', {
    status: 'signed-in',
    detail: 'Signed in with ChatGPT',
    checkedAt: 601,
    account: {
      id: 'codex:work',
      provider: 'codex',
      label: 'Native Codex',
      authType: 'oauth',
      status: 'signed-in',
      bindingKind: 'codexHome',
      activeScope: 'spawn',
      selected: false,
      inUseBySessions: 0,
      checkedAt: 601,
    },
  }, baseContext({
    account: {
      id: 'codex:work',
      provider: 'codex',
      label: 'Codex alias',
      binding: { kind: 'codexHome', codexHome: 'C:\\managed\\codex' },
    },
  }))
  assertEqual(codex.provider, 'codex', 'codex status keeps the provider')
  assertEqual(codex.status, 'ok', 'a projected account is an ok status result')
  assertEqual(codex.account.label, 'Codex alias', 'the status row gets the trusted alias')
  assertEqual(codex.account.binding.kind, 'codexHome', 'the status row gets the trusted binding')
  assertEqual(codex.account.checkedAt, 601, 'the status row timestamp is kept')
  assertEqual(codex.code, 'OK', 'a successful status is OK')

  const grok = normalizeStatus('grok', {
    id: 'grok:work',
    provider: 'grok',
    label: 'Grok native',
    authType: 'oauth',
    status: 'limited',
    statusDetail: 'Rate limited',
    bindingKind: 'grokHome',
    activeScope: 'spawn',
    selected: true,
    inUseBySessions: 0,
    checkedAt: 602,
    detail: 'Rate limited',
  }, baseContext())
  assertEqual(grok.status, 'ok', 'Grok spreads its row at the top level and is still normalized')
  assertEqual(grok.account.status, 'limited', 'Grok limited survives status normalization')
  assertEqual(grok.checkedAt, 602, 'Grok status checkedAt comes from the spread row')

  const opencode = normalizeStatus('opencode', {
    provider: 'opencode',
    status: 'signed-in',
    detail: 'Signed in',
    accountId: 'opencode:cred_1',
    checkedAt: 603,
    account: {
      id: 'opencode:cred_1',
      provider: 'opencode',
      label: 'Personal',
      authType: 'oauth',
      status: 'signed-in',
      bindingKind: 'opencodeCredential',
      activeScope: 'profile-global',
      selected: true,
      inUseBySessions: 0,
      checkedAt: 603,
    },
  }, baseContext())
  assertEqual(opencode.status, 'ok', 'OpenCode status is normalized')
  assertEqual(opencode.account.id, 'opencode:cred_1', 'the OpenCode row is preserved')

  const omp = normalizeStatus('omp', {
    provider: 'omp',
    status: 'api-key',
    detail: '',
    accountId: 'omp:openai:7',
    checkedAt: 604,
    account: {
      id: 'omp:openai:7',
      provider: 'omp',
      label: 'OMP',
      authType: 'api_key',
      status: 'api-key',
      bindingKind: 'ompCredential',
      activeScope: 'session-sticky',
      selected: true,
      inUseBySessions: 0,
      checkedAt: 604,
      binding: { kind: 'ompCredential', providerId: 'openai', credentialId: 7, profile: null },
    },
  }, baseContext())
  assertEqual(omp.status, 'ok', 'OMP status is normalized')
  assertEqual(omp.account.status, 'api-key', 'api-key is a status, not a validation claim')

  const hermes = normalizeStatus('hermes', {
    provider: 'hermes',
    status: 'signed-in',
    statusDetail: 'Ready',
    detail: 'Ready',
    accountId: 'hermes:anthropic:abcdef',
    checkedAt: 605,
    account: {
      id: 'hermes:anthropic:abcdef',
      provider: 'hermes',
      label: 'Pool',
      authType: 'oauth',
      status: 'signed-in',
      bindingKind: 'hermesCredential',
      activeScope: 'pool-next-up',
      selected: false,
      inUseBySessions: 0,
      checkedAt: 605,
      binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: 'abcdef', profile: null },
    },
  }, baseContext())
  assertEqual(hermes.status, 'ok', 'Hermes status is normalized')
  assertEqual(hermes.account.binding.entryId, 'abcdef', 'the Hermes locator is kept internally')
}

// ---------------------------------------------------------------------------
// Status errors, empty status, cancellation and malformed envelopes.
// ---------------------------------------------------------------------------

{
  const failure = normalizeStatus('opencode', {
    provider: 'opencode',
    status: 'unknown',
    detail: 'OpenCode credential status is unknown',
    accountId: 'opencode:cred_1',
    checkedAt: 701,
    code: 'PARSE_CHANGED',
    error: { code: 'PARSE_CHANGED', message: 'OpenCode credential status is unknown' },
  }, baseContext())
  assertEqual(failure.status, 'error', 'a status failure without a projected row is an error result')
  assertEqual(failure.account, null, 'a status failure has no account')
  assertEqual(failure.code, 'PARSE_CHANGED', 'the status failure keeps its typed code')
  assertEqual(failure.warnings[0].code, 'PARSE_CHANGED', 'the status failure message is inherited safely')

  const cancelled = normalizeStatus('grok', {
    id: 'grok:work',
    provider: 'grok',
    label: 'Grok',
    authType: 'unknown',
    status: 'unknown',
    statusDetail: 'Grok status probe was cancelled',
    bindingKind: 'grokHome',
    activeScope: 'spawn',
    selected: false,
    inUseBySessions: 0,
    checkedAt: 702,
    errorCode: 'CANCELLED',
  }, baseContext())
  assertEqual(cancelled.status, 'error', 'a cancelled status probe is an error result')
  assertEqual(cancelled.code, 'CANCELLED', 'status cancellation keeps CANCELLED')
  assertEqual(cancelled.account, null, 'status cancellation does not fabricate a row')

  const empty = normalizeStatus('codex', { status: 'empty', checkedAt: 703 }, baseContext())
  assertEqual(empty.status, 'empty', 'an explicit empty status is empty')
  assertEqual(empty.code, 'EMPTY', 'an empty status uses EMPTY')
  assertEqual(empty.account, null, 'an empty status has no account')

  const malformed = normalizeStatus('hermes', { nonsense: true }, baseContext({ checkedAt: 704 }))
  assertEqual(malformed.status, 'error', 'a malformed status envelope is an error, not empty success')
  assertEqual(malformed.code, 'PARSE_CHANGED', 'a malformed status envelope is PARSE_CHANGED')
  assertEqual(malformed.checkedAt, 704, 'a malformed envelope falls back to the trusted completion time')
}

// ---------------------------------------------------------------------------
// Throws, cancellation and malformed list envelopes.
// ---------------------------------------------------------------------------

{
  const thrown = normalizeList(
    'codex',
    new AccountError('CANCELLED', 'Codex status check was cancelled'),
    baseContext({ checkedAt: 801 }),
  )
  assertEqual(thrown.status, 'error', 'a thrown AccountError is an error result')
  assertEqual(thrown.code, 'CANCELLED', 'a thrown AccountError keeps its code')
  assertEqual(thrown.checkedAt, 801, 'a thrown result uses the trusted completion timestamp')

  const generic = normalizeList('grok', new Error('boom'), baseContext({ checkedAt: 802 }))
  assertEqual(generic.status, 'error', 'a generic throw is an error result')
  assertEqual(generic.code, 'PARSE_CHANGED', 'a generic throw fails closed as PARSE_CHANGED')

  const malformed = normalizeList('opencode', { provider: 'opencode' }, baseContext({ checkedAt: 803 }))
  assertEqual(malformed.status, 'error', 'a malformed list envelope is an error')
  assertEqual(malformed.code, 'PARSE_CHANGED', 'a malformed list envelope is PARSE_CHANGED')
  assertEqual(malformed.checkedAt, 803, 'the trusted fallback timestamp is used')

  const wrongProvider = normalizeList('hermes', {
    provider: 'hermes',
    status: 'ok',
    accounts: [{ id: 'grok:work', provider: 'grok', label: 'Wrong', authType: 'oauth', status: 'signed-in' }],
    warnings: [],
    errors: [],
    checkedAt: 804,
    code: 'OK',
  }, baseContext())
  assertEqual(wrongProvider.status, 'error', 'a row that does not match the provider context is dropped')
  assertEqual(wrongProvider.code, 'PARSE_CHANGED', 'an all-invalid row set fails closed')
}

// ---------------------------------------------------------------------------
// Capability narrowing: factory ∩ envelope ∩ row, false wins, add arrays
// intersect, mismatched use modes disable Use, and the aspirational table is
// never consulted.
// ---------------------------------------------------------------------------

{
  const raw = {
    provider: 'codex',
    status: 'ok',
    capabilities: {
      add: ['key', 'pty'],
      use: 'home',
      remove: false,
      deleteData: true,
    },
    accounts: [
      {
        id: 'codex:work',
        provider: 'codex',
        label: 'Work',
        authType: 'oauth',
        status: 'signed-in',
        bindingKind: 'codexHome',
        activeScope: 'spawn',
        selected: false,
        inUseBySessions: 0,
        checkedAt: 901,
        capabilities: {
          add: ['key'],
          use: 'activate',
          remove: true,
          deleteData: true,
        },
      },
    ],
    warnings: [],
    errors: [],
    checkedAt: 900,
    code: 'OK',
  }
  const result = normalizeList('codex', raw, baseContext({
    capabilities: {
      list: true,
      add: ['device', 'key'],
      use: 'home',
      remove: true,
      reAuth: false,
      deleteData: true,
      rename: true,
    },
  }))
  assertEqual(result.capabilities.add, ['key'], 'add method arrays intersect across all restrictions')
  assertEqual(result.capabilities.use, 'home', 'the provider keeps the factory/envelope use mode')
  assertEqual(result.capabilities.remove, false, 'envelope false wins over factory true')
  assertEqual(result.capabilities.reAuth, false, 'a missing reAuth factory capability stays false')
  assertEqual(result.capabilities.deleteData, true, 'an unrestricted enabled capability survives')
  assertEqual(result.accounts[0].actions.add, true, 'an intersecting add method enables the row action')
  assertEqual(result.accounts[0].actions.use, false, 'the row use mismatch disables the row action')
  assertEqual(result.accounts[0].actions.remove, false, 'row remove is disabled by the envelope')
  assertEqual(result.accounts[0].actions.deleteData, true, 'row deleteData survives the intersection')
  assertEqual(result.accounts[0].actions.rename, true, 'a provided factory rename capability survives')

  const emptyIntersection = normalizeList('codex', {
    ...raw,
    capabilities: { add: ['pty'] },
    accounts: [{ ...raw.accounts[0], capabilities: { add: ['key'] } }],
  }, baseContext({
    capabilities: { ...NO_CAPABILITIES, add: ['device', 'key'] },
  }))
  assertEqual(emptyIntersection.capabilities.add, false, 'an empty add intersection becomes false')
  assertEqual(emptyIntersection.accounts[0].actions.add, false, 'an empty row add intersection is false')

  const missingFactory = normalizeList('codex', { ...raw, capabilities: undefined }, baseContext({
    capabilities: { list: true },
  }))
  assertEqual(missingFactory.capabilities.add, false, 'missing factory capabilities are false')
  assertEqual(missingFactory.capabilities.use, false, 'missing factory use is false')
  assert(allActionsFalse(actionsOf(missingFactory.accounts[0])), 'missing factory capabilities disable every row action')

  const noRename = normalizeList('codex', {
    ...raw,
    capabilities: { rename: false },
  }, baseContext({
    capabilities: { ...NO_CAPABILITIES, rename: true },
  }))
  assertEqual(noRename.accounts[0].actions.rename, false, 'an envelope rename restriction disables rename')
}

// ---------------------------------------------------------------------------
// Status enum and checkedAt edge cases.
// ---------------------------------------------------------------------------

{
  for (const status of ACCOUNT_STATUS) {
    const row = {
      id: 'grok:work',
      provider: 'grok',
      label: 'Grok',
      authType: 'unknown',
      status,
      bindingKind: 'grokHome',
      activeScope: PROVIDERS.grok.activeScope,
      selected: false,
      inUseBySessions: 0,
      checkedAt: 1000,
    }
    const result = normalizeStatus('grok', row, baseContext())
    assertEqual(result.account.status, status, `the closed status ${status} is accepted`)
  }

  const unknown = normalizeStatus('grok', {
    id: 'grok:work',
    provider: 'grok',
    label: 'Grok',
    authType: 'unknown',
    status: 'definitely-not-a-status',
    bindingKind: 'grokHome',
    activeScope: 'spawn',
    selected: false,
    inUseBySessions: 0,
    checkedAt: 1001,
  }, baseContext())
  assertEqual(unknown.status, 'ok', 'an unknown row status still yields a projected row')
  assertEqual(unknown.account.status, 'unknown', 'an invalid status fails closed to unknown')
  assertEqual(unknown.code, 'PARSE_CHANGED', 'an invalid status is reported as PARSE_CHANGED')

  const invalidTimestamp = normalizeList('grok', {
    status: 'ok',
    accounts: [{
      id: 'grok:work',
      provider: 'grok',
      label: 'Grok',
      authType: 'oauth',
      status: 'signed-in',
      selected: false,
      bindingKind: 'grokHome',
      activeScope: 'spawn',
      inUseBySessions: 0,
      checkedAt: 'not-a-number',
    }],
    warnings: [],
    errors: [],
    checkedAt: 'not-a-number',
    code: 'OK',
  }, baseContext({ checkedAt: 1100 }))
  assertEqual(invalidTimestamp.checkedAt, 1100, 'an invalid envelope timestamp falls back to the trusted time')
  assertEqual(invalidTimestamp.accounts[0].checkedAt, 1100, 'an invalid row timestamp falls back to the result time')

  const noTimestamp = normalizeList('grok', {
    status: 'ok',
    accounts: [{
      id: 'grok:work',
      provider: 'grok',
      label: 'Grok',
      authType: 'oauth',
      status: 'signed-in',
      selected: false,
      bindingKind: 'grokHome',
      activeScope: 'spawn',
      inUseBySessions: 0,
    }],
    warnings: [],
    errors: [],
    code: 'OK',
  }, baseContext({ capabilities: NO_CAPABILITIES }))
  assert(Number.isSafeInteger(noTimestamp.checkedAt) && noTimestamp.checkedAt > 0, 'a missing timestamp becomes epoch-ms now')
  assert(Number.isSafeInteger(noTimestamp.accounts[0].checkedAt), 'a row always has an integer epoch-ms timestamp')

  const secretWarning = normalizeList('grok', {
    status: 'ok',
    accounts: [{
      id: 'grok:work',
      provider: 'grok',
      label: 'Grok',
      authType: 'oauth',
      status: 'signed-in',
      selected: false,
      bindingKind: 'grokHome',
      activeScope: 'spawn',
      inUseBySessions: 0,
      checkedAt: 1200,
    }],
    warnings: ['AUTH_FAILED: token=sk-live-123456789 leaked'],
    errors: [{ code: 'AUTH_FAILED', message: 'Bearer abc.def.ghi failed' }],
    checkedAt: 1200,
    code: 'OK',
  }, baseContext())
  const json = JSON.stringify(secretWarning)
  assert(!json.includes('sk-live-123456789'), 'a secret-shaped token never enters the normalized result')
  assert(!json.includes('abc.def.ghi'), 'a bearer value never enters the normalized result')
}

console.log('accounts normalize PASS')
