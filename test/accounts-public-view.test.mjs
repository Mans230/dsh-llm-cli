/**
 * Public account projection: the final recursive allowlist from a manager
 * snapshot to the frozen 0.8.8 HTTP schema. No binding object, home path,
 * native credential id, raw adapter row, group copy or remote identity may
 * survive; `limited`/`activeKnown`/`nextUp`/read-only/selected/error state must.
 */
import { assert, assertEqual } from './_assert.mjs'
import {
  derivePublicAccountId,
  projectAccountsPayload,
  projectError,
  projectNote,
  projectPublicAccount,
  projectPublicOperation,
  projectSafeUrl,
} from '../src/accounts/public-view.js'

function keys(value) {
  return Object.keys(value).sort()
}

const INVENTORY_KEYS = [
  'version',
  'revision',
  'generatedAt',
  'remote',
  'canManage',
  'canEnterSecrets',
  'actionToken',
  'registry',
  'providers',
].sort()

const PROVIDER_KEYS = [
  'id',
  'installed',
  'status',
  'checkedAt',
  'stale',
  'capabilities',
  'accounts',
  'notes',
  'errors',
  'pending',
].sort()

const CAPABILITY_KEYS = ['list', 'add', 'use', 'remove', 'reAuth', 'deleteData'].sort()

const ACCOUNT_REQUIRED_KEYS = [
  'id',
  'provider',
  'label',
  'linkIds',
  'authType',
  'status',
  'bindingKind',
  'activeScope',
  'selected',
  'activeKnown',
  'nextUp',
  'inUseBySessions',
  'checkedAt',
  'stale',
  'actions',
].sort()

const ACCOUNT_FULL_KEYS = [
  ...ACCOUNT_REQUIRED_KEYS,
  'statusDetail',
  'active',
  'identity',
  'quota',
].sort()

const ACTION_KEYS = ['add', 'use', 'remove', 'reAuth', 'deleteData', 'rename'].sort()
const IDENTITY_KEYS = ['email', 'planType', 'workspaceName', 'principalType'].sort()
const QUOTA_KEYS = ['checkedAt', 'stale', 'limits', 'note', 'error'].sort()
const QUOTA_LIMIT_KEYS = ['id', 'label', 'usedPercent', 'resetsAt', 'windowMinutes'].sort()
const OPERATION_KEYS = [
  'id',
  'provider',
  'accountId',
  'action',
  'state',
  'expiresAt',
  'instruction',
  'error',
].sort()
const PENDING_OPERATION_KEYS = [
  'id',
  'provider',
  'accountId',
  'action',
  'state',
  'expiresAt',
  'instruction',
].sort()
const NOTE_KEYS = ['code', 'message'].sort()

const NATIVE_BINDING = {
  kind: 'codexHome',
  codexHome: 'C:\\Users\\me\\.codex-work',
  credentialId: 'cred_native_codex',
  entryId: '8f03ee',
  providerId: 'openai-codex',
  profile: 'work-profile',
  token: 'sk-binding-secret',
}

function fullSnapshot() {
  return {
    version: 1,
    revision: 'rev-1',
    generatedAt: 1_700_000_000_000,
    actionToken: 'tok_abcdefghijklmnop',
    token: 'tok_top_level_backdoor',
    identity: { email: 'snapshot@example.com' },
    groups: [{ provider: 'codex', accounts: [{ id: 'codex:group-raw', token: 'sk-group-secret' }] }],
    rawRows: [{ id: 'codex:raw', binding: NATIVE_BINDING }],
    env: { CODEX_HOME: 'C:\\Users\\me\\.codex-work' },
    argv: ['--profile', 'work-profile'],
    paths: { home: 'C:\\Users\\me\\.codex-work' },
    registry: {
      degraded: true,
      code: 'REGISTRY_DEGRADED',
      file: 'C:\\Users\\me\\.dsh\\llm-cli-accounts.json',
      token: 'sk-registry-secret',
    },
    providers: [
      {
        id: 'codex',
        installed: true,
        status: 'ok',
        checkedAt: 1_700_000_000_000,
        stale: false,
        selection: 'codex:work',
        capabilities: {
          list: true,
          add: ['device', 'key'],
          use: 'home',
          remove: true,
          reAuth: true,
          deleteData: true,
          identity: true,
          quota: true,
          nativeId: 'cred_capability_native',
        },
        accounts: [
          {
            id: 'codex:work',
            provider: 'codex',
            label: 'Work Account',
            linkIds: ['codex-plan', 'cred_should_not_survive'],
            authType: 'oauth',
            status: 'limited',
            statusDetail: 'Rate limited until 12:00 at C:\\Users\\me\\.codex-work',
            binding: NATIVE_BINDING,
            selected: true,
            activeKnown: true,
            active: true,
            nextUp: true,
            inUseBySessions: 2,
            checkedAt: 1_700_000_000_000,
            stale: false,
            identity: {
              email: 'alice@example.com',
              planType: 'pro',
              workspaceName: 'Work',
              principalType: 'user',
              userId: 'user-should-not-survive',
              token: 'sk-identity-secret',
            },
            quota: {
              checkedAt: 1_699_999_999_000,
              stale: false,
              limits: [
                {
                  id: 'five-hour',
                  label: '5 hour',
                  usedPercent: 42,
                  resetsAt: 1_700_000_300_000,
                  windowMinutes: 300,
                  secret: 'sk-limit-secret',
                },
                { label: 'missing id', usedPercent: 10 },
              ],
              note: 'Usable but limited',
              error: { code: 'OK', message: 'fine', cause: 'stack-should-not-survive' },
              value: 'sk-quota-secret',
              access: 'secret-access',
              arbitrary: { token: 'sk-nested-quota' },
            },
            actions: {
              add: true,
              use: true,
              remove: true,
              reAuth: true,
              deleteData: true,
              rename: false,
              evilAction: true,
            },
            extra: 'drop-extra',
            env: { CODEX_HOME: 'C:\\Users\\me\\.codex-work' },
            argv: ['--profile', 'work-profile'],
            groups: [{ name: 'raw-group' }],
            rawRows: [{ id: 'codex:raw' }],
            nativeCredentialId: 'cred_native_codex',
            actionToken: 'tok_nested_account_backdoor',
          },
        ],
        notes: [
          'a plain note about C:\\Users\\me\\.codex-work',
          { code: 'LIMITED', message: 'contact alice@example.com sk-live-abcdef123456', extra: 'drop' },
        ],
        errors: [
          { code: 'TIMEOUT', message: 'probe timed out at C:\\Users\\me\\.codex-work', cause: 'stack', stack: 'x' },
          'plain error string',
        ],
        pending: [
          {
            id: 'op_11111111-1111-1111-1111-111111111111',
            provider: 'codex',
            accountId: 'codex:work',
            action: 'reauth',
            state: 'pending',
            expiresAt: 1_700_000_600_000,
            instruction: {
              url: 'https://github.com/login/device',
              code: 'ABCD-EFGH',
              note: 'Enter this code',
              secret: 'sk-instruction-secret',
            },
            extra: 'drop',
          },
          {
            id: 'op_22222222-2222-2222-2222-222222222222',
            provider: 'grok',
            action: 'add',
            state: 'pending',
            expiresAt: 1,
          },
        ],
      },
      {
        id: 'grok',
        installed: false,
        status: 'empty',
        checkedAt: null,
        stale: true,
        capabilities: { list: true, add: false, use: false, remove: false, reAuth: false, deleteData: false },
        accounts: [],
        notes: [],
        errors: [],
        pending: [],
      },
    ],
  }
}

// Exact key sets at every level, local identity, limited status, quota and
// selected/active/nextUp state, all with hostile nested fields present.
{
  const payload = projectAccountsPayload(fullSnapshot(), {
    remote: false,
    canManage: true,
    canEnterSecrets: true,
  })
  assertEqual(keys(payload), INVENTORY_KEYS, 'inventory has exactly the frozen top-level keys')
  assertEqual(payload.version, 1, 'inventory version is pinned to 1')
  assertEqual(payload.revision, 'rev-1', 'revision is carried')
  assertEqual(payload.generatedAt, 1_700_000_000_000, 'generatedAt is carried')
  assertEqual(payload.remote, false, 'local projection is not remote')
  assertEqual(payload.canManage, true, 'canManage is carried for a manager')
  assertEqual(payload.canEnterSecrets, true, 'local manager may enter secrets')
  assertEqual(payload.actionToken, 'tok_abcdefghijklmnop', 'the owner action token is carried')

  assertEqual(keys(payload.registry), ['code', 'degraded'], 'registry exposes only degraded and code')
  assertEqual(payload.registry, { degraded: true, code: 'REGISTRY_DEGRADED' }, 'registry degraded status is honest')

  assertEqual(payload.providers.length, 2, 'only enabled providers present in the snapshot are emitted')
  const codex = payload.providers[0]
  assertEqual(codex.id, 'codex', 'providers use stable canonical ordering')
  assertEqual(keys(codex), PROVIDER_KEYS, 'provider has exactly the frozen keys')
  assertEqual(keys(codex.capabilities), CAPABILITY_KEYS, 'capabilities have exactly the frozen keys')
  assertEqual(codex.capabilities.add, ['device', 'key'], 'supported add methods survive as an array')
  assertEqual(codex.capabilities.use, 'home', 'supported use mode survives')
  assertEqual(codex.capabilities.remove, true, 'remove capability survives')
  assertEqual(codex.installed, true, 'installed is carried')
  assertEqual(codex.status, 'ok', 'provider status is carried')
  assertEqual(codex.checkedAt, 1_700_000_000_000, 'provider checkedAt is epoch ms')
  assertEqual(codex.stale, false, 'provider stale flag is carried')

  const account = codex.accounts[0]
  assertEqual(keys(account), ACCOUNT_FULL_KEYS, 'full account has exactly the frozen PublicAccount keys')
  assertEqual(account.id, 'codex:work', 'a server-issued opaque id is preserved')
  assertEqual(account.provider, 'codex', 'provider is carried')
  assertEqual(account.label, 'Work Account', 'label is carried')
  assertEqual(account.linkIds, ['codex-plan'], 'only safe curated link ids survive')
  assertEqual(account.authType, 'oauth', 'authType is carried')
  assertEqual(account.status, 'limited', 'limited is a first-class status, not signed-out')
  assertEqual(account.bindingKind, 'codexHome', 'only the binding kind crosses the boundary')
  assertEqual(account.activeScope, 'spawn', 'the provider active scope is carried')
  assertEqual(account.selected, true, 'selected is carried')
  assertEqual(account.activeKnown, true, 'activeKnown is carried')
  assertEqual(account.active, true, 'a known active flag is carried')
  assertEqual(account.nextUp, false, 'nextUp is Hermes-only')
  assertEqual(account.inUseBySessions, 2, 'in-use count is carried')
  assertEqual(account.checkedAt, 1_700_000_000_000, 'account checkedAt is carried')
  assertEqual(account.stale, false, 'account stale flag is carried')
  assertEqual(keys(account.actions), ACTION_KEYS, 'actions have exactly the frozen keys')
  assertEqual(account.actions, {
    add: true,
    use: true,
    remove: true,
    reAuth: true,
    deleteData: true,
    rename: false,
  }, 'actions are the intersection of runtime capability and explicit row state')
  assertEqual(keys(account.identity), IDENTITY_KEYS, 'local identity has exactly the frozen keys')
  assertEqual(account.identity, {
    email: 'alice@example.com',
    planType: 'pro',
    workspaceName: 'Work',
    principalType: 'user',
  }, 'local identity keeps the four display fields and drops userId/token')
  assertEqual(keys(account.quota), QUOTA_KEYS, 'quota has exactly the frozen keys')
  assertEqual(account.quota.checkedAt, 1_699_999_999_000, 'quota checkedAt is carried')
  assertEqual(account.quota.stale, false, 'quota stale flag is carried')
  assertEqual(account.quota.limits.length, 1, 'a quota limit without an id is dropped')
  assertEqual(keys(account.quota.limits[0]), ['id', 'label', 'resetsAt', 'usedPercent', 'windowMinutes'].sort(),
    'quota limits have exactly the frozen keys')
  assertEqual(account.quota.note, 'Usable but limited', 'quota note survives')
  assertEqual(account.quota.error, { code: 'OK', message: 'fine' }, 'quota error is code/message only')
  assertEqual(codex.notes.length, 2, 'notes are projected')
  assertEqual(keys(codex.notes[0]), NOTE_KEYS, 'a note has exactly code/message')
  assertEqual(codex.notes[1].code, 'LIMITED', 'a note code is carried')
  assertEqual(codex.errors.length, 2, 'errors are projected')
  assertEqual(keys(codex.errors[0]), NOTE_KEYS, 'an error has exactly code/message')
  assertEqual(codex.errors[0].code, 'TIMEOUT', 'an error code is carried')
  assertEqual(codex.pending.length, 1, 'a pending operation from another provider is not smuggled into this group')
  const operation = codex.pending[0]
  assertEqual(keys(operation), PENDING_OPERATION_KEYS, 'a pending operation exposes the expected keys')
  assertEqual(operation.instruction.url, 'https://github.com/login/device', 'a verified HTTPS instruction URL survives')
  assertEqual(operation.instruction.code, 'ABCD-EFGH', 'a pending device code survives')
  assertEqual(keys(operation.instruction), ['code', 'note', 'url'].sort(), 'instruction has exactly the frozen keys')

  assertEqual(payload.providers[1].id, 'grok', 'group order is stable')
  assertEqual(payload.providers[1].checkedAt, null, 'a never-probed provider is null, not a fabricated timestamp')
  assertEqual(payload.providers[1].stale, true, 'a never-probed provider is stale')

  const serialized = JSON.stringify(payload)
  for (const marker of [
    'C:\\Users\\me',
    '.codex-work',
    'cred_native_codex',
    '8f03ee',
    'openai-codex',
    'work-profile',
    'sk-binding-secret',
    'sk-identity-secret',
    'user-should-not-survive',
    'sk-quota-secret',
    'secret-access',
    'sk-nested-quota',
    'sk-limit-secret',
    'sk-registry-secret',
    'cred_should_not_survive',
    'sk-group-secret',
    'tok_top_level_backdoor',
    'tok_nested_account_backdoor',
    'snapshot@example.com',
    'stack-should-not-survive',
    'drop-extra',
    'evilAction',
    'nativeId',
    'cred_capability_native',
    '--profile',
    'llm-cli-accounts.json',
  ]) {
    assert(!serialized.includes(marker), `the public payload never contains ${marker}`)
  }
  assert(!serialized.includes('groups'), 'internal groups are never copied')
  assert(!serialized.includes('rawRows'), 'raw row collections are never copied')
  assert(!serialized.includes('"binding"'), 'a binding object is never copied')
}

// Minimal account: every mandatory key exists, optional keys are absent (not
// null), and no capability means no action is advertised.
{
  const payload = projectAccountsPayload(
    {
      providers: [{
        id: 'grok',
        installed: true,
        status: 'ok',
        checkedAt: 10,
        accounts: [{
          id: 'grok:default',
          provider: 'grok',
          label: 'Host default',
          binding: { kind: 'default' },
          authType: 'unknown',
        }],
      }],
    },
    { remote: false, canManage: true, canEnterSecrets: true },
  )
  const account = payload.providers[0].accounts[0]
  assertEqual(keys(account), ACCOUNT_REQUIRED_KEYS, 'a minimal account has exactly the mandatory PublicAccount keys')
  assertEqual(account.activeKnown, false, 'no active proof means activeKnown false')
  assert(!Object.hasOwn(account, 'active'), 'active is absent when unknown, not null')
  assert(!Object.hasOwn(account, 'identity'), 'identity is absent when there is none')
  assert(!Object.hasOwn(account, 'quota'), 'quota is absent when there is none')
  assert(!Object.hasOwn(account, 'statusDetail'), 'statusDetail is absent when empty')
  assert(!Object.hasOwn(account, 'readOnlyReason'), 'readOnlyReason is absent when empty')
  assertEqual(account.linkIds, [], 'linkIds is always an array')
  assertEqual(account.status, 'unknown', 'a missing status is unknown')
  assertEqual(account.selected, false, 'selected defaults false')
  assertEqual(account.nextUp, false, 'nextUp defaults false')
  assertEqual(account.inUseBySessions, 0, 'in-use defaults zero')
  assertEqual(account.checkedAt, 10, 'account checkedAt inherits the provider probe time')
  assertEqual(account.stale, false, 'a checked account may be fresh')
  assertEqual(account.actions, {
    add: false,
    use: false,
    remove: false,
    reAuth: false,
    deleteData: false,
    rename: false,
  }, 'missing runtime capability means no action')
}

// Remote projection: identity is gone, secret entry/deletion is refused, while
// the alias, status, link ids and action token survive.
{
  const payload = projectAccountsPayload(fullSnapshot(), {
    remote: true,
    canManage: true,
    canEnterSecrets: true,
  })
  assertEqual(payload.remote, true, 'remote is carried')
  assertEqual(payload.canEnterSecrets, false, 'remote never enters secrets even if the caller says so')
  const account = payload.providers[0].accounts[0]
  assert(!Object.hasOwn(account, 'identity'), 'remote identity is omitted entirely')
  assertEqual(account.label, 'Work Account', 'the alias remains remotely')
  assertEqual(account.status, 'limited', 'status remains remotely')
  assertEqual(account.actions.deleteData, false, 'remote cannot delete local data')
  assertEqual(account.actions.rename, false, 'explicit rename=false still wins remotely')
  const serialized = JSON.stringify(payload)
  assert(!serialized.includes('alice@example.com'), 'remote payload carries no email')
  assert(!serialized.includes('"identity"'), 'remote payload has no identity key')
}

// Secret-shaped and hostile labels are scrubbed, control-stripped and bounded;
// an operator-entered email alias is the documented local residual.
{
  const payload = projectAccountsPayload(
    {
      providers: [{
        id: 'omp',
        installed: true,
        status: 'ok',
        checkedAt: 5,
        accounts: [{
          id: 'omp:one',
          provider: 'omp',
          label: '\u001b[31msk-live-abcdef123456  owner@example.com\u001b[0m\nWork',
          binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 7, profile: null },
          status: 'signed-in',
        }],
      }],
    },
    { remote: false, canManage: true, canEnterSecrets: true },
  )
  const account = payload.providers[0].accounts[0]
  assert(!account.label.includes('sk-live-abcdef123456'), 'a secret-shaped label is scrubbed')
  assert(account.label.includes('owner@example.com'), 'a display email alias is retained locally')
  assert(account.label.includes('Work'), 'ordinary label text survives')
  assert(!account.label.includes('\u001b'), 'ANSI escapes are removed')
  assert(!/[\r\n\t]/.test(account.label), 'label control characters are removed')
  assert(account.label.length <= 200, 'label is bounded to 200 characters')

  const long = projectPublicAccount({
    id: 'codex:long',
    provider: 'codex',
    label: 'x'.repeat(500),
    binding: { kind: 'default' },
  }, { canManage: true })
  assertEqual(long.label.length, 200, 'a long label is capped at 200 characters')
}

// Native identifiers never cross even when an adapter row is handed straight
// to the projector: composite ids are replaced by a stable opaque digest.
{
  const rows = [
    { id: 'omp:openai-codex:7', provider: 'omp', label: 'OMP row', binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 7, profile: null } },
    { id: 'hermes:anthropic:8f03ee', provider: 'hermes', label: 'Hermes row', binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: null } },
    { id: 'opencode:cred_abc123', provider: 'opencode', label: 'OpenCode row', binding: { kind: 'opencodeCredential', integrationId: 'openai', credentialId: 'cred_abc123' } },
    { id: 'codex:C:\\Users\\me\\.codex-work', provider: 'codex', label: 'Path row', binding: NATIVE_BINDING },
  ]
  const projected = rows.map((row) => projectPublicAccount(row, { canManage: true }))
  assert(projected.every(Boolean), 'every row still has a public identity')
  for (const view of projected) {
    assert(/^[a-z]+:[0-9a-f]{32}$/.test(view.id), 'a native-shaped id becomes provider:opaque-digest')
  }
  assertEqual(projected[0].id, derivePublicAccountId('omp', 'omp:openai-codex:7'), 'the digest is deterministic')
  assertEqual(projectPublicAccount(rows[0], { canManage: true }).id, projected[0].id, 'the digest is stable across calls')
  const serialized = JSON.stringify(projected)
  for (const marker of ['openai-codex:7', 'anthropic:8f03ee', 'cred_abc123', 'C:\\Users\\me', '.codex-work', '8f03ee']) {
    assert(!serialized.includes(marker), `native marker ${marker} never leaks`)
  }
  assertEqual(projectPublicAccount({ id: 'codex:default', provider: 'codex', label: 'Host default', binding: { kind: 'default' } }).id,
    'codex:default', 'a server-issued opaque id is not rewritten')
  assertEqual(projectPublicAccount({ id: 'codex:C:\\Users\\me', provider: 'codex', publicId: 'codex:opaque-1', label: 'x', binding: { kind: 'default' } }, { canManage: true }).id,
    'codex:opaque-1', 'a server-issued publicId wins over a native row id')
}

// activeKnown / nextUp / readOnly stay honest and provider-scoped.
{
  const omp = projectPublicAccount({
    id: 'omp:a',
    provider: 'omp',
    label: 'OMP active',
    binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 1, profile: null },
    status: 'signed-in',
    active: true,
    activeKnown: true,
  }, { canManage: true })
  assertEqual(omp.activeKnown, true, 'a verified session probe marks activeKnown true')
  assertEqual(omp.active, true, 'a verified session probe carries active')
  assertEqual(omp.nextUp, false, 'non-Hermes nextUp is dropped')

  const unknown = projectPublicAccount({
    id: 'omp:b',
    provider: 'omp',
    label: 'OMP unknown',
    binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 2, profile: null },
    status: 'signed-in',
    active: true,
    activeKnown: false,
  }, { canManage: true })
  assertEqual(unknown.activeKnown, false, 'activeKnown=false wins over a stray active flag')
  assert(!Object.hasOwn(unknown, 'active'), 'no active claim without proof')

  const hermes = projectPublicAccount({
    id: 'hermes:anthropic:8f03ee',
    provider: 'hermes',
    label: 'Hermes next',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: null },
    status: 'signed-in',
    nextUp: true,
    selected: false,
    active: true,
    activeKnown: true,
  }, { canManage: true })
  assertEqual(hermes.nextUp, true, 'Hermes next-up is preserved')
  assertEqual(hermes.selected, false, 'next-up never becomes selected')
  assertEqual(hermes.activeKnown, false, 'Hermes never claims a known active credential')
  assert(!Object.hasOwn(hermes, 'active'), 'Hermes next-up is not labelled active')

  const readOnly = projectPublicAccount({
    id: 'hermes:anthropic:8f03ee',
    provider: 'hermes',
    label: 'Inherited',
    binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: '8f03ee', profile: null },
    status: 'api-key',
    readOnly: true,
    manageNote: 'Manage this inherited key in Hermes at C:\\Users\\me\\.hermes',
    nextUp: false,
  }, {
    canManage: true,
    capabilities: { add: ['device'], use: 'priority', remove: true, reAuth: true, deleteData: false },
    actions: { rename: true },
  })
  assertEqual(readOnly.readOnlyReason, 'Manage this inherited key in Hermes at <path>', 'manageNote becomes the bounded read-only reason')
  assertEqual(readOnly.actions, {
    add: false,
    use: false,
    remove: false,
    reAuth: false,
    deleteData: false,
    rename: false,
  }, 'a read-only row serializes every action false')
}

// Action gating: requester privilege, runtime capability and row state all
// intersect; nothing is enabled by the aspirational type table alone.
{
  const base = {
    id: 'codex:work',
    provider: 'codex',
    label: 'Work',
    binding: { kind: 'codexHome', codexHome: 'C:\\Users\\me\\.codex-work' },
    status: 'signed-in',
  }
  const caps = { add: ['device', 'key'], use: 'home', remove: true, reAuth: true, deleteData: true }
  const local = projectPublicAccount(base, { canManage: true, capabilities: caps })
  assertEqual(local.actions, {
    add: true,
    use: true,
    remove: true,
    reAuth: true,
    deleteData: true,
    rename: false,
  }, 'a local manager gets the runtime-supported actions')

  const noManage = projectPublicAccount(base, { canManage: false, capabilities: caps })
  assertEqual(noManage.actions, {
    add: false,
    use: false,
    remove: false,
    reAuth: false,
    deleteData: false,
    rename: false,
  }, 'without management privilege no action is advertised')

  const explicitFalse = projectPublicAccount(
    { ...base, actions: { remove: false } },
    { canManage: true, capabilities: caps },
  )
  assertEqual(explicitFalse.actions.remove, false, 'an explicit row restriction wins over capability')

  const noCaps = projectPublicAccount(
    { ...base, actions: { use: true, rename: true } },
    { canManage: true },
  )
  assertEqual(noCaps.actions.use, true, 'a manager-approved action survives when no capability object is supplied')
  assertEqual(noCaps.actions.rename, true, 'rename is an explicit registry-alias action')
  assertEqual(noCaps.actions.remove, false, 'an action not explicitly approved stays false')

  const remoteKeys = projectPublicAccount(base, {
    remote: true,
    canManage: true,
    capabilities: { add: ['key'], use: 'home', remove: true, reAuth: true, deleteData: true },
  })
  assertEqual(remoteKeys.actions.add, false, 'remote cannot add an API key when only key entry is offered')
  assertEqual(remoteKeys.actions.deleteData, false, 'remote cannot delete local data')

  const remoteDevice = projectPublicAccount(base, {
    remote: true,
    canManage: true,
    capabilities: { add: ['device'], use: 'home', remove: true, reAuth: true, deleteData: true },
  })
  assertEqual(remoteDevice.actions.add, true, 'remote may add through an installed CLI device flow')

  const opencode = projectPublicAccount(
    {
      id: 'opencode:cred_abc123',
      provider: 'opencode',
      label: 'Active',
      binding: { kind: 'opencodeCredential', integrationId: 'openai', credentialId: 'cred_abc123' },
      status: 'signed-in',
      activeScope: 'profile-global',
    },
    {
      canManage: true,
      inUseBySessions: 1,
      capabilities: { add: ['oauth'], use: 'activate', remove: true, reAuth: true, deleteData: false },
    },
  )
  assertEqual(opencode.actions.use, false, 'a global OpenCode switch is not advertised while sessions use it')
  assertEqual(opencode.actions.remove, false, 'removal is not advertised while sessions use the profile')
  assertEqual(opencode.actions.reAuth, false, 're-auth is not advertised while sessions use the profile')
  assertEqual(opencode.actions.add, false, 'auto-activating Add is not advertised while sessions use the profile')

  const rowNarrowed = projectPublicAccount(
    {
      ...base,
      capabilities: { remove: false, use: 'activate' },
      actions: { remove: true },
    },
    { canManage: true, capabilities: caps },
  )
  assertEqual(rowNarrowed.actions.remove, false, 'a row capability can narrow (never widen) the factory capability')
  assertEqual(rowNarrowed.actions.use, false, 'a conflicting row use mode disables Use')

  const optionsCannotWiden = projectPublicAccount(
    { ...base, actions: { remove: false } },
    { canManage: true, capabilities: caps, actions: { remove: true } },
  )
  assertEqual(optionsCannotWiden.actions.remove, false, 'a caller action decision cannot override a row restriction')
}

// Secret-shaped ids, links, add methods, quota ids and revisions are dropped
// rather than echoed, and a row claiming a different provider cannot be
// smuggled into another group.
{
  const payload = projectAccountsPayload(
    {
      revision: 'sk-live-abcdef123456',
      providers: [{
        id: 'codex',
        capabilities: { add: ['device', 'sk-live-abcdef123456'], use: 'home', remove: true, reAuth: true, deleteData: true },
        accounts: [
          { id: 'codex:bad-provider', provider: 'bogus', label: 'Bad', binding: { kind: 'default' } },
          {
            id: 'codex:good',
            provider: 'codex',
            label: 'Good',
            binding: { kind: 'default' },
            linkIds: ['codex-plan', 'sk-live-abcdef123456', 'cred_native_link'],
            quota: {
              checkedAt: 1,
              limits: [
                { id: 'sk-live-abcdef123456', label: 'dropped' },
                { id: 'five-hour', label: '5 hour', usedPercent: 1 },
                { id: 'cred_native_quota', label: 'dropped' },
              ],
            },
          },
        ],
      }],
    },
    { canManage: true },
  )
  assertEqual(payload.revision, '', 'a secret-shaped revision is not echoed')
  const provider = payload.providers[0]
  assertEqual(provider.capabilities.add, ['device'], 'a secret-shaped add method is dropped')
  assertEqual(provider.accounts.length, 1, 'a row claiming another provider is dropped')
  const account = provider.accounts[0]
  assertEqual(account.linkIds, ['codex-plan'], 'secret/native-shaped link ids are dropped')
  assertEqual(account.quota.limits.length, 1, 'secret/native-shaped quota limit ids are dropped')
  assertEqual(account.quota.limits[0].id, 'five-hour', 'a normal quota limit id survives')
}

// Provider ordering, duplicate suppression, invalid-provider rejection and
// honest error/null coercion.
{
  const payload = projectAccountsPayload(
    {
      registry: { degraded: false, code: 'REGISTRY_DEGRADED' },
      providers: [
        { id: 'hermes', status: 'bogus', checkedAt: -1, accounts: 'not-an-array', capabilities: 'bad' },
        { id: 'codex', status: 'ok', checkedAt: 1, accounts: [] },
        { id: 'codex', status: 'ok', checkedAt: 2, accounts: [] },
        { id: 'bogus', status: 'ok', accounts: [] },
        { id: 'opencode', status: 'empty', checkedAt: null, accounts: [] },
      ],
    },
    { canManage: true },
  )
  assertEqual(payload.providers.map((provider) => provider.id), ['codex', 'opencode', 'hermes'],
    'provider groups are canonical, stable and de-duplicated')
  assertEqual(keys(payload.registry), ['degraded'], 'a healthy registry exposes only degraded:false')
  assertEqual(payload.registry.degraded, false, 'the healthy flag is not overridden by a stray code')
  const hermes = payload.providers[2]
  assertEqual(hermes.status, 'error', 'an unknown provider status is not reported as ok')
  assertEqual(hermes.checkedAt, null, 'a negative checkedAt is not a timestamp')
  assertEqual(hermes.stale, true, 'an unprobed provider is stale')
  assertEqual(hermes.accounts, [], 'a malformed account collection becomes empty, not a crash')
  assertEqual(hermes.capabilities, {
    list: true,
    add: false,
    use: false,
    remove: false,
    reAuth: false,
    deleteData: false,
  }, 'malformed capabilities become all false')
  assertEqual(payload.providers[0].checkedAt, 1, 'the first duplicate provider wins')

  const fallback = projectAccountsPayload(undefined, {})
  assertEqual(keys(fallback), INVENTORY_KEYS, 'even an empty snapshot emits the exact inventory shape')
  assertEqual(fallback.actionToken, '', 'an absent action token is an empty string, never a nested token')
  assertEqual(fallback.providers, [], 'no providers are invented')
  assertEqual(fallback.canManage, false, 'management privilege defaults closed')
  assertEqual(fallback.canEnterSecrets, false, 'secret entry defaults closed')
}

// Action token: only a top-level server token crosses; short/malformed/nested
// values do not become an empty-looking authorization.
{
  const token = projectAccountsPayload(
    { actionToken: 'short', providers: [] },
    { canManage: true },
  )
  assertEqual(token.actionToken, '', 'a malformed action token is not echoed')
  const nested = projectAccountsPayload(
    {
      providers: [{
        id: 'codex',
        accounts: [{ id: 'codex:a', provider: 'codex', label: 'A', binding: { kind: 'default' }, actionToken: 'tok_abcdefghijklmnop' }],
      }],
    },
    { canManage: true },
  )
  assertEqual(nested.actionToken, '', 'a nested account token cannot become the owner token')
  assert(!JSON.stringify(nested).includes('tok_abcdefghijklmnop'), 'the nested token is dropped entirely')
}

// Operations: exact keys, pending-only instruction, terminal instruction
// erasure, safe errors and opaque account ids.
{
  const pending = {
    id: 'op_33333333-3333-3333-3333-333333333333',
    provider: 'opencode',
    accountId: 'opencode:opaque-1',
    action: 'add',
    state: 'pending',
    expiresAt: 100,
    instruction: {
      url: 'http://evil.example/device',
      code: 'WXYZ-1234',
      note: 'Enter code',
      token: 'sk-instruction',
    },
    extra: 'drop',
  }
  const projected = projectPublicOperation(pending)
  assertEqual(keys(projected), PENDING_OPERATION_KEYS, 'a pending operation has the expected keys')
  assertEqual(projected.accountId, 'opencode:opaque-1', 'an opaque account id is carried')
  assertEqual(projected.instruction, { code: 'WXYZ-1234', note: 'Enter code' },
    'a non-HTTPS instruction URL is dropped')
  assertEqual(keys(projected.instruction), ['code', 'note'], 'instruction keeps exactly the safe fields')

  const terminal = projectPublicOperation({
    id: 'op_44444444-4444-4444-4444-444444444444',
    provider: 'codex',
    accountId: 'omp:openai-codex:7',
    action: 'reauth',
    state: 'succeeded',
    expiresAt: 100,
    instruction: { url: 'https://github.com/login/device', code: 'ABCD-EFGH', note: 'stale' },
    error: { code: 'TIMEOUT', message: 'stale' },
  })
  assert(!Object.hasOwn(terminal, 'instruction'), 'a terminal operation retains no URL/code')
  assert(!Object.hasOwn(terminal, 'error'), 'a success retains no error')
  assert(!Object.hasOwn(terminal, 'accountId'), 'a native-shaped operation account id is omitted')

  const failed = projectPublicOperation({
    id: 'op_55555555-5555-5555-5555-555555555555',
    provider: 'codex',
    action: 'remove',
    state: 'failed',
    expiresAt: 100,
    instruction: { url: 'https://github.com/login/device', code: 'ABCD-EFGH' },
    error: { code: 'CONFLICT', message: 'busy at C:\\Users\\me\\.codex', cause: 'stack', stack: 'raw' },
  })
  assertEqual(failed.error, { code: 'CONFLICT', message: 'busy at <path>' }, 'a failed operation keeps only a safe error')
  assert(!Object.hasOwn(failed, 'instruction'), 'a failed operation retains no instruction')
  assert(!JSON.stringify(failed).includes('stack'), 'a raw cause/stack never crosses')

  assertEqual(projectPublicOperation({ provider: 'bogus', action: 'add', state: 'pending', id: 'x' }), undefined,
    'an unknown provider is not projected')
  assertEqual(projectPublicOperation({ provider: 'codex', action: 'evil', state: 'pending', id: 'x' }), undefined,
    'an unknown action is not projected')
  assertEqual(projectPublicOperation({ provider: 'codex', action: 'add', state: 'evil', id: 'x' }), undefined,
    'an unknown state is not projected')
  assertEqual(projectPublicOperation({ provider: 'codex', action: 'add', state: 'pending', id: 'x', expiresAt: -5 }).expiresAt,
    0, 'an invalid expiry falls back to zero')
  assertEqual(projectPublicOperation({ provider: 'codex', action: 'add', state: 'pending', id: 'x', accountId: 'opencode:cred_abc' }).accountId,
    undefined, 'a cross-provider/native account id is omitted')
}

// Safe text and URL helpers are reusable by the API layer and never invent
// fields for malformed input.
{
  assertEqual(projectSafeUrl('https://github.com/login/device'), 'https://github.com/login/device',
    'a valid HTTPS URL survives unchanged')
  assertEqual(projectSafeUrl(' https://example.com/path?x=1 '), 'https://example.com/path?x=1',
    'surrounding whitespace is trimmed')
  for (const bad of [
    'http://example.com',
    'javascript:alert(1)',
    'data:text/html,x',
    'file:///etc/passwd',
    '/login/device',
    'https://user:pass@example.com/x',
    'https://localhost/x',
    'https://127.0.0.1/x',
    'https://[::1]/x',
    `https://example.com/${'x'.repeat(2100)}`,
    'https://exa mple.com',
  ]) {
    assertEqual(projectSafeUrl(bad), undefined, `projectSafeUrl refuses ${bad.slice(0, 32)}`)
  }

  assertEqual(projectNote('note at C:\\Users\\me\\.codex and sk-live-abcdef123456'), {
    code: 'NOTE',
    message: 'note at <path> and <redacted>',
  }, 'a string note is scrubbed and given the fallback code')
  assertEqual(projectError({ code: 'TIMEOUT', message: 'slow', cause: 'raw', stack: 'raw' }), {
    code: 'TIMEOUT',
    message: 'slow',
  }, 'an error projection ignores cause/stack and keeps a safe code')
  assertEqual(projectNote({ code: 'lower', message: 'mixed' }).code, 'UNKNOWN',
    'a malformed note code is not echoed')
  assertEqual(projectError(undefined), undefined, 'a missing error is absent')
  assertEqual(projectNote({}), undefined, 'an empty note is absent')
}

console.log('accounts public view PASS')
