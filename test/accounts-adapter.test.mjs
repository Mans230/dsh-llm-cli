/**
 * Shared account adapter plumbing: the spawn-binding env table, the redaction
 * boundary and the `AccountView` allowlist projection. No provider logic and no
 * filesystem access.
 */
import { assert, assertEqual } from './_assert.mjs'
import { GROK_API_KEY_ENV, bindingEnv, projectAccountView, redactAccountText } from '../src/accounts/adapter.js'

function assertEqualSet(actual, expected, message) {
  assertEqual([...actual].sort(), [...expected].sort(), message)
}

// The binding env table from the design: only home bindings touch env, and a
// Grok home clears ambient API-key variables unless it is an API-key account.
{
  assertEqual(bindingEnv(undefined), { env: {}, clear: [] }, 'a missing binding is a no-op')
  assertEqual(bindingEnv({ kind: 'default' }), { env: {}, clear: [] }, 'the default binding adds nothing')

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
    { env: { CODEX_HOME: 'C:\\Users\\me\\.codex-work' }, clear: [] },
    'codexHome sets CODEX_HOME only',
  )

  for (const kind of ['ompCredential', 'opencodeCredential', 'hermesCredential']) {
    assertEqual(bindingEnv({ kind }), { env: {}, clear: [] }, `${kind} is a no-op at spawn`)
  }
  assertEqual(bindingEnv({ kind: 'unknown-kind' }), { env: {}, clear: [] }, 'an unknown binding is a safe no-op')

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
// server passwords and email PII all disappear from one line.
{
  const raw = [
    '\u001b[31mAuthorization: Bearer sk-live-abcdef123456\u001b[0m',
    'XAI_API_KEY=zzz-secret-value',
    'token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'api_key = "sk-ant-api03-secret-value"',
    'server password hunter2',
    'contact alice@example.com',
    '{"refresh_token":"json-secret-value","ok":1}',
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
  ]) {
    assert(!out.includes(marker), `redaction removes ${marker}`)
  }
  assert(out.includes('"ok":1'), 'redaction keeps non-secret JSON fields')
  assert(!out.includes('\u001b'), 'redaction removes ANSI escapes')
  assert(!/[\r\n\t]/.test(out), 'redaction collapses newlines and tabs')
  assert(out.length <= 300, 'redaction caps the line length')

  assertEqual(redactAccountText(undefined), '', 'undefined becomes an empty line')
  assertEqual(redactAccountText(null), '', 'null becomes an empty line')
  assertEqual(redactAccountText('  plain   status  '), 'plain status', 'plain text is normalized, not mangled')
  assertEqual(redactAccountText('x'.repeat(400)).length, 300, 'the default cap is 300 characters')
  assertEqual(redactAccountText('x'.repeat(400), { maxLength: 10 }), 'xxxxxxxxxx', 'the cap is configurable')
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
      nested: { key: 'drop-me', ok: true },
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
    { used: 10, limit: 100, nested: { ok: true } },
    'quota drops value/access/key fields, including nested ones',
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
      statusDetail: 'Active in this session (token abc123)',
      activeScope: 'session-sticky',
      readOnlyReason: 'OMP picks an account per session',
    },
  )
  assertEqual(omp.bindingKind, 'ompCredential', 'an OMP credential projects its kind only')
  assertEqual(omp.activeScope, 'session-sticky', 'an explicit scope override is honored')
  assertEqual(omp.statusDetail, 'Active in this session (token abc123)', 'plain status detail survives')
  assertEqual(omp.readOnlyReason, 'OMP picks an account per session', 'the read-only reason is carried')
  assertEqual(omp.provider, 'omp', 'provider is carried')

  const missingId = projectAccountView({ provider: 'codex', label: 'x', binding: { kind: 'default' } })
  assertEqual(missingId, undefined, 'a row without a valid id is not projected')
  const unknownProvider = projectAccountView({ id: 'bogus:one', provider: 'bogus', label: 'x' })
  assertEqual(unknownProvider, undefined, 'a row with an unknown provider is not projected')
}

console.log('accounts adapter PASS')
