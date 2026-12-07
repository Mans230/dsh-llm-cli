/**
 * Shared account adapter plumbing: the spawn-binding env table, the redaction
 * boundary and the `AccountView` allowlist projection. No provider logic and no
 * filesystem access.
 */
import { assert, assertEqual } from './_assert.mjs'
import {
  AMBIENT_PROFILE_ENV,
  GROK_API_KEY_ENV,
  HERMES_PROFILE_ENV,
  OMP_PROFILE_ENV,
  bindingEnv,
  projectAccountView,
  redactAccountText,
} from '../src/accounts/adapter.js'

function assertEqualSet(actual, expected, message) {
  assertEqual([...actual].sort(), [...expected].sort(), message)
}

// The binding env table from the design: only home bindings touch env, and a
// Grok home clears ambient API-key variables unless it is an API-key account.
{
  assertEqual(bindingEnv(undefined), { env: {}, clear: [], args: [] }, 'a missing binding is a no-op')
  assertEqual(
    bindingEnv({ kind: 'default' }),
    { env: {}, clear: [...AMBIENT_PROFILE_ENV], args: [] },
    'the default binding clears ambient profile selectors and adds nothing',
  )

  const grok = bindingEnv(
    { kind: 'grokHome', grokHome: 'C:\\Users\\me\\.grok-work' },
    { platform: 'win32' },
  )
  assertEqual(grok.env, { GROK_HOME: 'C:\\Users\\me\\.grok-work' }, 'grokHome sets GROK_HOME')
  assertEqualSet(grok.clear, GROK_API_KEY_ENV, 'grokHome clears every ambient API-key variable')

  const grokPosix = bindingEnv(
    { kind: 'grokHome', grokHome: '/home/me/.grok-work' },
    { platform: 'linux' },
  )
  assertEqual(grokPosix.env, { GROK_HOME: '/home/me/.grok-work' }, 'the platform option picks the path flavour')
  assertEqualSet(grokPosix.clear, GROK_API_KEY_ENV, 'POSIX grokHome clears the same variables')

  const grokKey = bindingEnv(
    { kind: 'grokHome', grokHome: 'C:\\Users\\me\\.grok-key' },
    { platform: 'win32', authType: 'api_key' },
  )
  assertEqual(grokKey.env, { GROK_HOME: 'C:\\Users\\me\\.grok-key' }, 'an API-key grok home still sets GROK_HOME')
  assertEqual(grokKey.clear, [], 'an explicit API-key account keeps its key variables')

  assertEqual(
    bindingEnv({ kind: 'grokHome', grokHome: 'C:\\Users\\me\\.grok-key', apiKey: true }, { platform: 'win32' }).clear,
    [],
    'a binding-level apiKey flag is honored too',
  )

  assertEqual(
    bindingEnv({ kind: 'codexHome', codexHome: 'C:\\Users\\me\\.codex-work' }, { platform: 'win32' }),
    { env: { CODEX_HOME: 'C:\\Users\\me\\.codex-work' }, clear: [], args: [] },
    'codexHome sets CODEX_HOME only',
  )

  // Credential bindings must not inherit another account's profile selector;
  // the profile travels as an explicit argv prefix, not a guessed env name.
  const ompProfile = bindingEnv(
    { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 7, profile: 'work' },
    { provider: 'omp' },
  )
  assertEqual(ompProfile.env, {}, 'an OMP profile is not written into env')
  assertEqual(ompProfile.clear, [OMP_PROFILE_ENV], 'an OMP binding clears ambient OMP_PROFILE')
  assertEqual(ompProfile.args, ['--profile', 'work'], 'an OMP profile is an explicit argv prefix')
  assert(!JSON.stringify(ompProfile.env).includes('work'), 'the profile name never leaks into env')

  const ompRoot = bindingEnv(
    { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 7, profile: null },
    { provider: 'omp' },
  )
  assertEqual(ompRoot.args, [], 'a root OMP profile adds no args')
  assertEqual(ompRoot.clear, [OMP_PROFILE_ENV], 'a root OMP profile still clears the ambient selector')

  const hermesProfile = bindingEnv(
    { kind: 'hermesCredential', providerId: 'openai-codex', entryId: '8f03ee', profile: 'work' },
    { provider: 'hermes' },
  )
  assertEqual(hermesProfile.env, {}, 'a Hermes profile is not written into env')
  assertEqualSet(hermesProfile.clear, HERMES_PROFILE_ENV, 'a Hermes binding clears ambient profile selectors')
  assertEqual(hermesProfile.args, ['-p', 'work'], 'a Hermes profile is an explicit -p prefix')

  assertEqual(
    bindingEnv({ kind: 'opencodeCredential', integrationId: 'openai', credentialId: 'cred_1' }),
    { env: {}, clear: [], args: [] },
    'an OpenCode credential is a spawn no-op',
  )
  assertEqual(bindingEnv({ kind: 'unknown-kind' }), { env: {}, clear: [], args: [] }, 'an unknown binding is a safe no-op')

  let threw = false
  try {
    bindingEnv({ kind: 'codexHome', codexHome: 'relative/home' }, { platform: 'linux' })
  } catch (error) {
    threw = error instanceof TypeError
  }
  assert(threw, 'bindingEnv refuses a non-absolute path defensively')

  const envBefore = JSON.stringify(process.env)
  bindingEnv({ kind: 'grokHome', grokHome: '/home/me/.grok-work' }, { platform: 'linux' })
  assertEqual(JSON.stringify(process.env), envBefore, 'bindingEnv never mutates process.env')

  // A provider/kind mismatch is a caller bug: refuse it instead of silently
  // clearing or setting another provider's variables.
  let mismatchThrew = false
  try {
    bindingEnv(
      { kind: 'grokHome', grokHome: 'C:\\Users\\me\\.grok-work' },
      { provider: 'codex', platform: 'win32' },
    )
  } catch (error) {
    mismatchThrew = error instanceof TypeError && /does not match/.test(error.message)
  }
  assert(mismatchThrew, 'bindingEnv rejects a provider/kind mismatch')
  let unknownProviderThrew = false
  try {
    bindingEnv({ kind: 'default' }, { provider: 'nope', platform: 'win32' })
  } catch (error) {
    unknownProviderThrew = error instanceof TypeError
  }
  assert(unknownProviderThrew, 'bindingEnv rejects an unknown provider')
  assertEqual(
    bindingEnv(
      { kind: 'grokHome', grokHome: 'C:\\Users\\me\\.grok-work' },
      { provider: 'grok', platform: 'win32' },
    ).env,
    { GROK_HOME: 'C:\\Users\\me\\.grok-work' },
    'a matching provider is accepted',
  )
}

// Redaction: headers, known token prefixes, JWT triples, KEY=value pairs,
// space-form values, JSON/single-quoted secret fields, device codes and email
// PII all disappear from one line.
{
  const raw = [
    '\u001b[31mAuthorization: Bearer sk-live-abcdef123456\u001b[0m',
    'XAI_API_KEY=zzz-secret-value',
    'token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'api_key = "sk-ant-api03-secret-value"',
    'server password hunter2',
    'contact alice@example.com',
    '{"refresh_token":"json-secret-value","ok":1}',
    'bare sk-bare-abcdef123456 token',
    'bare eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJiYXJlIn0.QUJDREVGR0hJSktMTU5PUA',
    'bare Bearer bare-bearer-token-123',
    '{"clientSecret":"camel-client-secret"}',
    '{"client_secret":"snake-client-secret"}',
    "{'api_key': 'single-quoted-secret'}",
    '{"api_key":"ab\\"escaped-tail"}',
    'device token ABCDEF123456 shown',
    'password hunter3',
    'device code ABCD-EFGH',
  ].join('\n')
  const out = redactAccountText(raw)
  for (const marker of [
    'sk-live-abcdef123456',
    'zzz-secret-value',
    'eyJhbGciOiJIUzI1NiJ9',
    'sk-ant-api03-secret-value',
    'hunter2',
    'alice@example.com',
    'json-secret-value',
    'sk-bare-abcdef123456',
    'QUJDREVGR0hJSktMTU5PUA',
    'bare-bearer-token-123',
    'camel-client-secret',
    'snake-client-secret',
    'single-quoted-secret',
    'escaped-tail',
    'ABCDEF123456',
    'hunter3',
    'ABCD-EFGH',
  ]) {
    assert(!out.includes(marker), `redaction removes ${marker}`)
  }
  assert(out.includes('"ok":1'), 'redaction keeps non-secret JSON fields')
  assert(!out.includes('\u001b'), 'redaction removes ANSI escapes')
  assert(!/[\r\n\t]/.test(out), 'redaction collapses newlines and tabs')
  assert(out.length <= 300, 'redaction caps the line length')

  // Space-form token values are now scrubbed, not preserved.
  const detail = redactAccountText('Active in this session (token abc123)')
  assert(!detail.includes('abc123'), 'a space-form token value is redacted')
  assert(detail.includes('Active in this session'), 'the surrounding status copy survives')

  assertEqual(redactAccountText(undefined), '', 'undefined becomes an empty line')
  assertEqual(redactAccountText(null), '', 'null becomes an empty line')
  assertEqual(redactAccountText('  plain   status  '), 'plain status', 'plain text is normalized, not mangled')
  assertEqual(redactAccountText('x'.repeat(400)).length, 300, 'the default cap is 300 characters')
  assertEqual(redactAccountText('x'.repeat(400), { maxLength: 10 }), 'xxxxxxxxxx', 'the cap is configurable')

  // Primary display labels keep the account email but still lose secrets.
  const display = redactAccountText('work-seat owner@example.com sk-live-abcdef123456', {
    keepEmails: true,
  })
  assert(display.includes('owner@example.com'), 'keepEmails preserves the display email')
  assert(!display.includes('sk-live-abcdef123456'), 'keepEmails still scrubs credential-shaped text')
}

// AccountView projection: allowlist only. A home path, credential id, userId
// and secret-shaped quota field must not survive.
{
  const account = {
    id: 'codex:work',
    provider: 'codex',
    label: 'Work\nAccount',
    authType: 'oauth',
    status: 'signed-in',
    binding: {
      kind: 'codexHome',
      codexHome: 'C:\\Users\\me\\.codex-work',
      credentialId: 'cred_should_not_survive',
      token: 'sk-account-secret',
    },
    identity: {
      email: 'alice@example.com',
      planType: 'pro',
      userId: 'user-should-not-survive',
      token: 'sk-identity-secret',
    },
    quota: {
      value: 'sk-quota-secret',
      access: 'secret-access',
      used: 10,
      limit: 100,
      inputTokens: 5,
      outputTokens: 6,
      tokensUsed: 11,
      accessTier: 'pro',
      refreshedAt: 123,
      nested: { key: 'drop-me', ok: true, inputTokens: 2 },
    },
    extra: 'drop me',
  }
  const view = projectAccountView(account, { selected: true, inUseBySessions: 2 })
  assertEqual(
    Object.keys(view).sort(),
    [
      'activeScope',
      'authType',
      'bindingKind',
      'id',
      'identity',
      'inUseBySessions',
      'label',
      'provider',
      'quota',
      'selected',
      'status',
    ],
    'the view exposes only the AccountView allowlist',
  )
  assertEqual(view.label, 'Work Account', 'label whitespace is normalized')
  assertEqual(view.bindingKind, 'codexHome', 'only the binding kind crosses the boundary')
  assertEqual(view.activeScope, 'spawn', 'active scope comes from the provider table')
  assertEqual(view.selected, true, 'selected is carried')
  assertEqual(view.inUseBySessions, 2, 'in-use count is carried')
  assertEqual(
    view.identity,
    { email: 'alice@example.com', planType: 'pro' },
    'identity drops userId and secret fields',
  )
  assertEqual(
    view.quota,
    {
      used: 10,
      limit: 100,
      inputTokens: 5,
      outputTokens: 6,
      tokensUsed: 11,
      accessTier: 'pro',
      refreshedAt: 123,
      nested: { ok: true, inputTokens: 2 },
    },
    'quota drops only secret-named keys and keeps token/tier/timestamp fields',
  )
  const serialized = JSON.stringify(view)
  for (const marker of ['codex-work', 'cred_should_not_survive', 'sk-account-secret', 'user-should-not-survive', 'sk-quota-secret', 'drop-me']) {
    assert(!serialized.includes(marker), `the view never contains ${marker}`)
  }
}

// Defaults and overrides: synthesized default rows, provider active scope,
// explicit status detail, and safe handling of malformed input.
{
  const view = projectAccountView({
    id: 'grok:default',
    provider: 'grok',
    label: 'Host default',
    binding: { kind: 'default' },
    authType: 'unknown',
  })
  assertEqual(view.bindingKind, 'default', 'a missing/ default binding projects to default')
  assertEqual(view.activeScope, 'spawn', 'grok active scope is spawn')
  assertEqual(view.status, 'unknown', 'status defaults to unknown')
  assertEqual(view.selected, false, 'selected defaults false')
  assertEqual(view.inUseBySessions, 0, 'in-use defaults to zero')
  assertEqual(view.identity, undefined, 'no identity is invented')
  assertEqual(view.quota, undefined, 'no quota is invented')

  const omp = projectAccountView(
    {
      id: 'omp:codex-7',
      provider: 'omp',
      label: 'Codex 7',
      binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 7, profile: null },
      authType: 'oauth',
    },
    {
      status: 'signed-in',
      statusDetail: 'Active in this session (account 7)',
      activeScope: 'session-sticky',
      readOnlyReason: 'OMP picks an account per session',
    },
  )
  assertEqual(omp.bindingKind, 'ompCredential', 'an OMP credential projects its kind only')
  assertEqual(omp.activeScope, 'session-sticky', 'an explicit scope override is honored')
  assertEqual(omp.statusDetail, 'Active in this session (account 7)', 'plain status detail survives')
  assertEqual(omp.readOnlyReason, 'OMP picks an account per session', 'the read-only reason is carried')
  assertEqual(omp.provider, 'omp', 'provider is carried')

  const missingId = projectAccountView({ provider: 'codex', label: 'x', binding: { kind: 'default' } })
  assertEqual(missingId, undefined, 'a row without a valid id is not projected')
  const unknownProvider = projectAccountView({ id: 'bogus:one', provider: 'bogus', label: 'x' })
  assertEqual(unknownProvider, undefined, 'a row with an unknown provider is not projected')
  const foreignId = projectAccountView({ id: 'grok:one', provider: 'codex', label: 'x' })
  assertEqual(foreignId, undefined, 'an id from another provider is not projected')

  const unknownBinding = projectAccountView({
    id: 'codex:odd',
    provider: 'codex',
    label: 'Odd',
    binding: { kind: 'mystery' },
    authType: 'oauth',
  })
  assertEqual(unknownBinding.bindingKind, 'unknown', 'an unknown binding kind is not mislabeled as default')

  const remote = projectAccountView(
    {
      id: 'codex:work',
      provider: 'codex',
      label: 'Work',
      binding: { kind: 'codexHome', codexHome: 'C:\\Users\\me\\.codex-work' },
      authType: 'oauth',
      identity: { email: 'alice@example.com', planType: 'pro' },
    },
    { remote: true },
  )
  assertEqual(remote.identity, undefined, 'a remote projection omits identity PII')
  assert(!JSON.stringify(remote).includes('alice@example.com'), 'a remote view never carries an email')
}

console.log('accounts adapter PASS')
