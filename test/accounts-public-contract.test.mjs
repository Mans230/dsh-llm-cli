/**
 * WP24: public UI contract.
 *
 * `src/accounts-ui/types.ts` is the browser-side type surface for the frozen
 * B.3 payloads in `src/accounts/public-view.js`. It must not import Node or the
 * server account modules. The JSON fixtures are exact B.3 examples used by the
 * read-only UI suites (WP25/WP26) and are validated here for closed enums,
 * capability shapes, read-only/limited/unknown/pending states and the absence
 * of bindings, home paths, native credential ids and secrets.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'
import { assert, assertEqual } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const typeFile = join(here, '..', 'src', 'accounts-ui', 'types.ts')
const fixtureDir = join(here, 'fixtures', 'accounts', 'public')

const typeSource = readFileSync(typeFile, 'utf8')
const { code } = transformSync(typeSource, { loader: 'ts', format: 'esm', target: 'es2022' })
const types = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

// ---------------------------------------------------------------------------
// Browser boundary: no runtime Node/server imports, no React dependency.
// ---------------------------------------------------------------------------
assert(!/^\s*import\s/m.test(typeSource), 'types.ts has no import statements')
assert(!/\brequire\s*\(/.test(typeSource), 'types.ts never uses require()')
assert(!/from\s+['"]node:/.test(typeSource), 'types.ts imports no node: built-in')
assert(!/from\s+['"]react['"]/.test(typeSource), 'types.ts is independent of React')
assert(!/from\s+['"][^'"]*accounts\/[^'"]*['"]/.test(typeSource), 'types.ts never imports the server account modules')
assert(!/\bprocess\s*\./.test(typeSource), 'types.ts never reads process state')

// ---------------------------------------------------------------------------
// Closed enums: runtime tuples are the single source of truth for the unions.
// ---------------------------------------------------------------------------
const ENUMS = {
  PROVIDER_IDS: ['codex', 'grok', 'opencode', 'omp', 'hermes'],
  PROVIDER_STATUSES: ['ok', 'empty', 'error'],
  ACCOUNT_STATUSES: [
    'signed-in',
    'limited',
    'signed-out',
    'expired',
    'api-key',
    'unreadable',
    'policy-blocked',
    'unknown',
  ],
  AUTH_TYPES: ['oauth', 'api_key', 'env', 'unknown'],
  BINDING_KINDS: [
    'default',
    'grokHome',
    'codexHome',
    'ompCredential',
    'opencodeCredential',
    'hermesCredential',
  ],
  ACTIVE_SCOPES: ['spawn', 'profile-global', 'session-sticky', 'pool-next-up', 'none'],
  ACCOUNT_ACTION_NAMES: ['add', 'use', 'remove', 'reAuth', 'deleteData', 'rename'],
  USE_MODES: ['home', 'activate', 'priority'],
  OPERATION_ACTIONS: [
    'add',
    'use',
    'remove',
    'reauth',
    'rename',
    'cancel',
    'complete',
    'deleteData',
    'resetRegistry',
  ],
  OPERATION_STATES: [
    'starting',
    'pending',
    'verifying',
    'succeeded',
    'failed',
    'cancelled',
    'expired',
  ],
}
for (const [name, expected] of Object.entries(ENUMS)) {
  assertEqual(types[name], expected, `types.ts exports the closed ${name} tuple`)
  assert(Object.isFrozen(types[name]), `${name} is frozen`)
}
assert(ENUMS.ACCOUNT_STATUSES.includes('limited'), 'limited is a first-class account status')
assert(ENUMS.OPERATION_STATES.includes('pending'), 'pending is a first-class operation state')

// ---------------------------------------------------------------------------
// Exact interface field sets. Nested shapes are named interfaces so the UI can
// refer to them without guessing or widening the server contract.
// ---------------------------------------------------------------------------
function interfaceFields(name) {
  const match = typeSource.match(new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`))
  assert(match, `types.ts declares the ${name} interface`)
  const fields = []
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^\s*(?:readonly\s+)?([A-Za-z][A-Za-z0-9_]*)(\?)?:\s*\S/)
    if (field) fields.push(`${field[1]}${field[2] ?? ''}`)
  }
  return fields.sort()
}

const TYPE_FIELDS = {
  AccountsInventory: [
    'version',
    'revision',
    'generatedAt',
    'remote',
    'canManage',
    'canEnterSecrets',
    'actionToken',
    'registry',
    'providers',
  ],
  AccountsRegistryState: ['degraded', 'code?'],
  AccountsProvider: [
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
  ],
  PublicCapabilities: ['list', 'add', 'use', 'remove', 'reAuth', 'deleteData'],
  PublicAccount: [
    'id',
    'provider',
    'label',
    'linkIds',
    'authType',
    'status',
    'statusDetail?',
    'bindingKind',
    'activeScope',
    'selected',
    'activeKnown',
    'active?',
    'nextUp',
    'inUseBySessions',
    'checkedAt',
    'stale',
    'readOnlyReason?',
    'actions',
    'identity?',
    'quota?',
  ],
  PublicAccountActions: ['add', 'use', 'remove', 'reAuth', 'deleteData', 'rename'],
  PublicAccountIdentity: ['email?', 'planType?', 'workspaceName?', 'principalType?'],
  PublicAccountQuota: ['checkedAt', 'stale', 'limits', 'note?', 'error?'],
  PublicQuotaLimit: ['id', 'label', 'usedPercent?', 'resetsAt?', 'windowMinutes?'],
  PublicNote: ['code', 'message'],
  PublicError: ['code', 'message'],
  PublicOperation: [
    'id',
    'provider',
    'accountId?',
    'action',
    'state',
    'expiresAt',
    'instruction?',
    'error?',
  ],
  PublicOperationInstruction: ['url?', 'code?', 'note?'],
  AccountsOperationResponse: ['version', 'operation'],
}
for (const [name, expected] of Object.entries(TYPE_FIELDS)) {
  assertEqual(interfaceFields(name), [...expected].sort(), `${name} has exactly the frozen fields`)
}
assert(/readOnlyReason\?: string/.test(typeSource), 'a read-only row is typed by its optional reason')
assert(/readonly active\?: boolean/.test(typeSource), 'active is optional, never a required null')

// ---------------------------------------------------------------------------
// Fixture validation helpers.
// ---------------------------------------------------------------------------
const PROVIDERS = new Set(ENUMS.PROVIDER_IDS)
const PROVIDER_STATUS = new Set(ENUMS.PROVIDER_STATUSES)
const ACCOUNT_STATUS = new Set(ENUMS.ACCOUNT_STATUSES)
const AUTH_TYPE = new Set(ENUMS.AUTH_TYPES)
const BINDING_KIND = new Set([...ENUMS.BINDING_KINDS, 'unknown'])
const ACTIVE_SCOPE = new Set(ENUMS.ACTIVE_SCOPES)
const ACTION_NAME = new Set(ENUMS.ACCOUNT_ACTION_NAMES)
const USE_MODE = new Set(ENUMS.USE_MODES)
const OPERATION_ACTION = new Set(ENUMS.OPERATION_ACTIONS)
const OPERATION_STATE = new Set(ENUMS.OPERATION_STATES)

const ACCOUNT_KEYS = ['id', 'provider', 'label', 'linkIds', 'authType', 'status', 'bindingKind', 'activeScope', 'selected', 'activeKnown', 'nextUp', 'inUseBySessions', 'checkedAt', 'stale', 'actions'].sort()
const ACCOUNT_OPTIONAL_KEYS = ['statusDetail', 'active', 'readOnlyReason', 'identity', 'quota'].sort()
const PROVIDER_KEYS = ['id', 'installed', 'status', 'checkedAt', 'stale', 'capabilities', 'accounts', 'notes', 'errors', 'pending'].sort()
const CAPABILITY_KEYS = ['list', 'add', 'use', 'remove', 'reAuth', 'deleteData'].sort()
const ACTION_KEYS = ['add', 'use', 'remove', 'reAuth', 'deleteData', 'rename'].sort()
const IDENTITY_KEYS = ['email', 'planType', 'workspaceName', 'principalType'].sort()
const QUOTA_KEYS = ['checkedAt', 'stale', 'limits'].sort()
const QUOTA_OPTIONAL_KEYS = ['note', 'error'].sort()
const QUOTA_LIMIT_KEYS = ['id', 'label'].sort()
const QUOTA_LIMIT_OPTIONAL_KEYS = ['usedPercent', 'resetsAt', 'windowMinutes'].sort()
const NOTE_KEYS = ['code', 'message'].sort()
const OPERATION_KEYS = ['id', 'provider', 'action', 'state', 'expiresAt'].sort()
const OPERATION_OPTIONAL_KEYS = ['accountId', 'instruction', 'error'].sort()
const INSTRUCTION_KEYS = ['url', 'code', 'note'].sort()
const SAFE_ID = /^(?:codex|grok|opencode|omp|hermes):[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/
const SAFE_OPAQUE = /^[A-Za-z0-9][A-Za-z0-9._~:-]{0,199}$/
const SAFE_LINK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SAFE_METHOD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SAFE_QUOTA_ID = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/
const SAFE_NOTE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertObject(value, label) {
  assert(isObject(value), `${label} is a JSON object`)
}

function assertExactKeys(value, required, optional, label) {
  assertObject(value, label)
  const actual = Object.keys(value).sort()
  const allowed = [...required, ...optional].sort()
  assertEqual(
    actual.filter((key) => !allowed.includes(key)),
    [],
    `${label} has no fields outside the B.3 schema`,
  )
  for (const key of required) assert(Object.hasOwn(value, key), `${label} carries ${key}`)
  assert(
    actual.every((key) => required.includes(key) || optional.includes(key)),
    `${label} uses only schema keys`,
  )
}

function assertBoolean(value, label) {
  assertEqual(typeof value, 'boolean', `${label} is a boolean`)
}

function assertFiniteNonNegative(value, label) {
  assert(Number.isFinite(value) && value >= 0, `${label} is a finite non-negative number`)
}

function assertIntegerNonNegative(value, label) {
  assert(Number.isSafeInteger(value) && value >= 0, `${label} is a non-negative integer`)
}

function assertOptionalString(value, label, maxLength) {
  if (value === undefined) return
  assertEqual(typeof value, 'string', `${label} is a string when present`)
  assert(value.length <= maxLength, `${label} is bounded to ${maxLength} characters`)
}

function assertNote(value, label) {
  assertExactKeys(value, NOTE_KEYS, [], label)
  assert(SAFE_NOTE_CODE.test(value.code), `${label}.code is a closed uppercase code`)
  assertEqual(typeof value.message, 'string', `${label}.message is a string`)
  assert(value.message.length > 0 && value.message.length <= 300, `${label}.message is bounded`)
}

function assertActions(value, label) {
  assertExactKeys(value, ACTION_KEYS, [], label)
  for (const key of ACTION_KEYS) assertBoolean(value[key], `${label}.${key}`)
}

function assertIdentity(value, label) {
  assertExactKeys(value, [], IDENTITY_KEYS, label)
  for (const key of Object.keys(value)) assertOptionalString(value[key], `${label}.${key}`, 200)
}

function assertQuota(value, label) {
  assertExactKeys(value, QUOTA_KEYS, QUOTA_OPTIONAL_KEYS, label)
  assert(value.checkedAt === null || Number.isFinite(value.checkedAt), `${label}.checkedAt is nullable epoch-ms`)
  if (value.checkedAt === null) assertEqual(value.stale, true, `${label} is stale when never checked`)
  assertBoolean(value.stale, `${label}.stale`)
  assert(Array.isArray(value.limits), `${label}.limits is an array`)
  for (const [index, limit] of value.limits.entries()) {
    const limitLabel = `${label}.limits[${index}]`
    assertExactKeys(limit, QUOTA_LIMIT_KEYS, QUOTA_LIMIT_OPTIONAL_KEYS, limitLabel)
    assert(SAFE_QUOTA_ID.test(limit.id), `${limitLabel}.id is a safe quota id`)
    assertEqual(typeof limit.label, 'string', `${limitLabel}.label is a string`)
    assert(limit.label.length > 0 && limit.label.length <= 120, `${limitLabel}.label is bounded`)
    if (limit.usedPercent !== undefined) {
      assertFiniteNonNegative(limit.usedPercent, `${limitLabel}.usedPercent`)
      assert(limit.usedPercent <= 100, `${limitLabel}.usedPercent is a percentage`)
    }
    if (limit.resetsAt !== undefined) assertFiniteNonNegative(limit.resetsAt, `${limitLabel}.resetsAt`)
    if (limit.windowMinutes !== undefined) {
      assertFiniteNonNegative(limit.windowMinutes, `${limitLabel}.windowMinutes`)
      assert(limit.windowMinutes > 0, `${limitLabel}.windowMinutes is positive`)
    }
  }
  assertOptionalString(value.note, `${label}.note`, 200)
  if (value.error !== undefined) assertNote(value.error, `${label}.error`)
}

function assertInstruction(value, label) {
  assertExactKeys(value, [], INSTRUCTION_KEYS, label)
  assert(Object.keys(value).length > 0, `${label} carries at least one safe field`)
  if (value.url !== undefined) {
    assertEqual(typeof value.url, 'string', `${label}.url is a string`)
    const url = new URL(value.url)
    assertEqual(url.protocol, 'https:', `${label}.url is HTTPS`)
    assertEqual(url.username, '', `${label}.url carries no user info`)
    assertEqual(url.password, '', `${label}.url carries no password`)
    assert(!/^(?:localhost|127\.|\[?::1\]?$)/i.test(url.hostname), `${label}.url is not loopback`)
  }
  if (value.code !== undefined) {
    assertEqual(typeof value.code, 'string', `${label}.code is a string`)
    assert(value.code.length > 0 && value.code.length <= 512, `${label}.code is bounded`)
  }
  assertOptionalString(value.note, `${label}.note`, 300)
}

function assertOperation(value, label) {
  assertExactKeys(value, OPERATION_KEYS, OPERATION_OPTIONAL_KEYS, label)
  assert(SAFE_OPAQUE.test(value.id), `${label}.id is opaque operation text`)
  assert(PROVIDERS.has(value.provider), `${label}.provider is a known CLI`)
  assert(OPERATION_ACTION.has(value.action), `${label}.action is a closed action`)
  assert(OPERATION_STATE.has(value.state), `${label}.state is a closed operation state`)
  assertFiniteNonNegative(value.expiresAt, `${label}.expiresAt`)
  if (value.accountId !== undefined) {
    assert(SAFE_ID.test(value.accountId), `${label}.accountId is an opaque server id`)
    assert(value.accountId.startsWith(`${value.provider}:`), `${label}.accountId is provider-scoped`)
  }
  const pending = value.state === 'starting' || value.state === 'pending'
  if (pending) {
    if (value.instruction !== undefined) assertInstruction(value.instruction, `${label}.instruction`)
  } else {
    assert(!Object.hasOwn(value, 'instruction'), `${label} has no instruction after starting/pending`)
  }
  if (value.error !== undefined) {
    assert(value.state === 'failed' || value.state === 'expired', `${label} only fails with state failed/expired`)
    assertNote(value.error, `${label}.error`)
  }
}

function assertAccount(value, providerId, label, options) {
  assertExactKeys(value, ACCOUNT_KEYS, ACCOUNT_OPTIONAL_KEYS, label)
  assert(SAFE_ID.test(value.id), `${label}.id is an opaque server id`)
  assertEqual(value.provider, providerId, `${label}.provider matches its group`)
  assertEqual(typeof value.label, 'string', `${label}.label is a string`)
  assert(value.label.length > 0 && value.label.length <= 200, `${label}.label is bounded`)
  assert(Array.isArray(value.linkIds), `${label}.linkIds is an array`)
  for (const linkId of value.linkIds) {
    assert(SAFE_LINK.test(linkId), `${label}.linkIds contains a safe curated link id`)
  }
  assert(AUTH_TYPE.has(value.authType), `${label}.authType is a closed auth type`)
  assert(ACCOUNT_STATUS.has(value.status), `${label}.status is a closed account status`)
  assert(BINDING_KIND.has(value.bindingKind), `${label}.bindingKind is a public enum`)
  assert(ACTIVE_SCOPE.has(value.activeScope), `${label}.activeScope is a closed scope`)
  assertBoolean(value.selected, `${label}.selected`)
  assertBoolean(value.activeKnown, `${label}.activeKnown`)
  assertBoolean(value.nextUp, `${label}.nextUp`)
  if (value.active !== undefined) assertBoolean(value.active, `${label}.active`)
  assertIntegerNonNegative(value.inUseBySessions, `${label}.inUseBySessions`)
  assert(value.checkedAt === null || Number.isFinite(value.checkedAt), `${label}.checkedAt is nullable epoch-ms`)
  assertBoolean(value.stale, `${label}.stale`)
  if (value.checkedAt === null) assertEqual(value.stale, true, `${label} is stale when never checked`)
  assertOptionalString(value.statusDetail, `${label}.statusDetail`, 300)
  assertOptionalString(value.readOnlyReason, `${label}.readOnlyReason`, 200)
  assertActions(value.actions, `${label}.actions`)
  if (value.readOnlyReason !== undefined) {
    for (const key of ACTION_KEYS) assertEqual(value.actions[key], false, `${label} read-only action ${key} is false`)
  }
  if (value.provider !== 'hermes') assertEqual(value.nextUp, false, `${label}.nextUp is Hermes-only`)
  if (value.identity !== undefined) {
    assert(options.local, `${label}.identity is local-only`)
    assertIdentity(value.identity, `${label}.identity`)
  }
  if (value.quota !== undefined) assertQuota(value.quota, `${label}.quota`)
}

function assertProvider(value, label, options) {
  assertExactKeys(value, PROVIDER_KEYS, [], label)
  assert(PROVIDERS.has(value.id), `${label}.id is a known CLI`)
  assertBoolean(value.installed, `${label}.installed`)
  assert(PROVIDER_STATUS.has(value.status), `${label}.status is a closed provider status`)
  assert(value.checkedAt === null || Number.isFinite(value.checkedAt), `${label}.checkedAt is nullable epoch-ms`)
  assertBoolean(value.stale, `${label}.stale`)
  if (value.checkedAt === null) assertEqual(value.stale, true, `${label} is stale when never probed`)

  assertExactKeys(value.capabilities, CAPABILITY_KEYS, [], `${label}.capabilities`)
  assertEqual(value.capabilities.list, true, `${label}.capabilities.list is the literal true`)
  if (value.capabilities.add !== false) {
    assert(Array.isArray(value.capabilities.add), `${label}.capabilities.add is false or a method array`)
    assert(value.capabilities.add.length > 0, `${label}.capabilities.add is non-empty when supported`)
    for (const method of value.capabilities.add) assert(SAFE_METHOD.test(method), `${label}.capabilities.add uses safe method ids`)
  }
  assert(value.capabilities.use === false || USE_MODE.has(value.capabilities.use), `${label}.capabilities.use is false or a known mode`)
  for (const key of ['remove', 'reAuth', 'deleteData']) {
    assertBoolean(value.capabilities[key], `${label}.capabilities.${key}`)
  }

  assert(Array.isArray(value.accounts), `${label}.accounts is an array`)
  for (const [index, account] of value.accounts.entries()) {
    assertAccount(account, value.id, `${label}.accounts[${index}]`, options)
  }
  for (const key of ['notes', 'errors']) {
    assert(Array.isArray(value[key]), `${label}.${key} is an array`)
    for (const [index, note] of value[key].entries()) assertNote(note, `${label}.${key}[${index}]`)
  }
  assert(Array.isArray(value.pending), `${label}.pending is an array`)
  for (const [index, operation] of value.pending.entries()) {
    assertOperation(operation, `${label}.pending[${index}]`)
    assertEqual(operation.provider, value.id, `${label}.pending[${index}] belongs to its group`)
  }
}

function assertInventory(value, label) {
  assertExactKeys(
    value,
    ['version', 'revision', 'generatedAt', 'remote', 'canManage', 'canEnterSecrets', 'actionToken', 'registry', 'providers'],
    [],
    label,
  )
  assertEqual(value.version, 1, `${label}.version is pinned to 1`)
  assertEqual(typeof value.revision, 'string', `${label}.revision is opaque text`)
  assert(value.revision.length <= 200, `${label}.revision is bounded`)
  assertFiniteNonNegative(value.generatedAt, `${label}.generatedAt`)
  assertBoolean(value.remote, `${label}.remote`)
  assertBoolean(value.canManage, `${label}.canManage`)
  assertBoolean(value.canEnterSecrets, `${label}.canEnterSecrets`)
  if (value.remote) assertEqual(value.canEnterSecrets, false, `${label} remote never enters secrets`)
  assertEqual(value.actionToken, '', `${label} committed fixture carries no action token`)

  assertObject(value.registry, `${label}.registry`)
  const registryKeys = Object.keys(value.registry).sort()
  assert(registryKeys.every((key) => key === 'degraded' || key === 'code'), `${label}.registry has only B.3 keys`)
  assertBoolean(value.registry.degraded, `${label}.registry.degraded`)
  if (value.registry.code !== undefined) {
    assertEqual(value.registry.degraded, true, `${label}.registry code appears only when degraded`)
    assertEqual(value.registry.code, 'REGISTRY_DEGRADED', `${label}.registry.code is closed`)
  }

  assert(Array.isArray(value.providers), `${label}.providers is an array`)
  const ids = value.providers.map((provider) => provider.id)
  assertEqual(ids, [...new Set(ids)], `${label}.providers has no duplicate provider groups`)
  const order = ENUMS.PROVIDER_IDS.filter((id) => ids.includes(id))
  assertEqual(ids, order, `${label}.providers uses canonical product order`)
  for (const [index, provider] of value.providers.entries()) {
    assertProvider(provider, `${label}.providers[${index}]`, { local: !value.remote })
  }
}

// ---------------------------------------------------------------------------
// No bindings, private locators, native ids or tokens can be committed.
// ---------------------------------------------------------------------------
const FORBIDDEN_KEYS = new Set([
  'accountBinding',
  'actionHeader',
  'apiKey',
  'apiKeyValue',
  'args',
  'argv',
  'authJson',
  'bin',
  'binding',
  'bindingEnv',
  'bindingKey',
  'bindings',
  'clientSecret',
  'codeVerifier',
  'credential',
  'credentialId',
  'credentialIds',
  'cwd',
  'deviceCode',
  'dir',
  'directory',
  'endpoint',
  'env',
  'envDelta',
  'entryId',
  'file',
  'files',
  'group',
  'groups',
  'home',
  'homeDir',
  'homedir',
  'homes',
  'integrationId',
  'nativeId',
  'nativeIds',
  'oauth',
  'passwd',
  'password',
  'path',
  'paths',
  'privateKey',
  'profile',
  'profiles',
  'providerId',
  'raw',
  'rawRows',
  'refreshToken',
  'scopeKey',
  'secret',
  'secrets',
  'sessionId',
  'token',
  'userCode',
])
const FORBIDDEN_VALUES = [
  [/\bsk-[A-Za-z0-9_-]{6,}/, 'an sk- secret'],
  [/\b(?:cred|env)_[A-Za-z0-9_-]{4,}/, 'a native credential id'],
  [/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\./, 'a JWT'],
  [/\bBearer\s+/i, 'a bearer token'],
  [/\bBasic\s+/i, 'a basic credential'],
  [/(^|[\s("'=])[A-Za-z]:[\\/]/, 'a Windows path'],
  [/\\\\/, 'a UNC path'],
  [/(^|[\s("'=:])\/(?:home|Users|root|var|tmp|etc|opt|mnt|private)\//, 'a POSIX home path'],
  [/(^|[\s("'=])~[\\/]/, 'a home shorthand'],
  [/\b(?:omp|hermes|opencode):[A-Za-z0-9._~-]+(?::[A-Za-z0-9._~-]+)+/, 'a composite native id'],
  [/\b(?:auth\.json|llm-cli-accounts\.json)\b/, 'a credential/registry file'],
  [/\b(?:access[_-]?token|refresh[_-]?token|client[_-]?secret|api[_-]?key)\s*[:=]/i, 'a secret assignment'],
]

function scanFixture(value, path) {
  if (typeof value === 'string') {
    for (const [pattern, name] of FORBIDDEN_VALUES) {
      assert(!pattern.test(value), `${path} never carries ${name}`)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) scanFixture(entry, `${path}[${index}]`)
    return
  }
  if (!isObject(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'actionToken') {
      assertEqual(path, '$', `actionToken is only the single top-level owner token`)
      assertEqual(entry, '', 'the committed fixture action token is empty')
      continue
    }
    assert(!FORBIDDEN_KEYS.has(key), `${path} has no private field '${key}'`)
    scanFixture(entry, `${path}.${key}`)
  }
}

// ---------------------------------------------------------------------------
// Fixture inventory.
// ---------------------------------------------------------------------------
const files = readdirSync(fixtureDir).filter((file) => file.endsWith('.json')).sort()
for (const required of [
  'inventory-degraded.json',
  'inventory-empty.json',
  'inventory-local.json',
  'inventory-remote.json',
  'operation-failed.json',
  'operation-pending.json',
]) {
  assert(files.includes(required), `fixture ${required} exists`)
}

const seenAccountStatuses = new Set()
const seenProviderStatuses = new Set()
const seenOperationStates = new Set()
let readOnlySeen = false
let limitedSeen = false
let unknownSeen = false
let emptySeen = false
let pendingSeen = false

for (const file of files) {
  const path = join(fixtureDir, file)
  const text = readFileSync(path, 'utf8')
  let fixture
  try {
    fixture = JSON.parse(text)
  } catch {
    throw new Error(`assertion failed: fixture ${file} is valid JSON`)
  }
  scanFixture(fixture, '$')

  if (file.startsWith('inventory-')) {
    assertInventory(fixture, file)
    for (const provider of fixture.providers) {
      seenProviderStatuses.add(provider.status)
      if (provider.status === 'empty') emptySeen = true
      if (provider.installed === false) assertEqual(provider.accounts.length, 0, `${file}: a missing CLI has no account rows`)
      for (const account of provider.accounts) {
        seenAccountStatuses.add(account.status)
        if (account.status === 'limited') limitedSeen = true
        if (account.status === 'unknown') unknownSeen = true
        if (account.readOnlyReason !== undefined) readOnlySeen = true
      }
      for (const operation of provider.pending) {
        seenOperationStates.add(operation.state)
        if (operation.state === 'pending') pendingSeen = true
      }
    }
  } else if (file.startsWith('operation-')) {
    assertExactKeys(fixture, ['version', 'operation'], [], file)
    assertEqual(fixture.version, 1, `${file}.version is pinned to 1`)
    assertOperation(fixture.operation, `${file}.operation`)
    seenOperationStates.add(fixture.operation.state)
    if (fixture.operation.state === 'pending') pendingSeen = true
    if (fixture.operation.state === 'failed') assert(fixture.operation.error, `${file} carries a safe error`)
  } else {
    throw new Error(`assertion failed: fixture ${file} is an inventory or operation payload`)
  }
}

// The fixture set must actually exercise the states the read-only UI renders.
assert(limitedSeen, 'a fixture covers the limited status')
assert(unknownSeen, 'a fixture covers the unknown status')
assert(readOnlySeen, 'a fixture covers a read-only row')
assert(emptySeen, 'a fixture covers an empty provider')
assert(pendingSeen, 'a fixture covers a pending operation')
assert(seenProviderStatuses.has('ok'), 'a fixture covers a healthy provider')
assert(seenProviderStatuses.has('empty'), 'a fixture covers the empty provider status')
assert(seenOperationStates.has('pending'), 'a fixture covers the pending operation state')
assert(seenOperationStates.has('failed'), 'a fixture covers a failed terminal operation')

// Remote fixtures never carry local identity, and local fixtures keep it only
// on the account rows that opt in.
const remote = JSON.parse(readFileSync(join(fixtureDir, 'inventory-remote.json'), 'utf8'))
assertEqual(remote.remote, true, 'the remote fixture is remote')
assertEqual(remote.canEnterSecrets, false, 'the remote fixture refuses secret entry')
for (const provider of remote.providers) {
  for (const account of provider.accounts) {
    assert(!Object.hasOwn(account, 'identity'), 'remote fixture rows carry no identity')
  }
}

const local = JSON.parse(readFileSync(join(fixtureDir, 'inventory-local.json'), 'utf8'))
assertEqual(local.remote, false, 'the local fixture is local')
assertEqual(local.canManage, true, 'the local fixture can manage')
assert(local.providers.some((provider) => provider.accounts.some((account) => account.identity)), 'the local fixture exercises identity')

const degraded = JSON.parse(readFileSync(join(fixtureDir, 'inventory-degraded.json'), 'utf8'))
assertEqual(degraded.registry, { degraded: true, code: 'REGISTRY_DEGRADED' }, 'the degraded fixture has the exact registry shape')
assert(degraded.providers.some((provider) => provider.errors.length > 0), 'the degraded fixture preserves a provider error')

const empty = JSON.parse(readFileSync(join(fixtureDir, 'inventory-empty.json'), 'utf8'))
assertEqual(empty.providers, [], 'the empty fixture has no provider groups')
assertEqual(empty.canManage, true, 'the empty fixture still allows owner management')

console.log('accounts public contract PASS')
