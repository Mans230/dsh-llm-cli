/**
 * WP07 launch env/argv core: the D2 table, legacy passthrough, Windows/POSIX
 * case folding, apply-once profile prefixes and caller-env immutability.
 *
 * No filesystem access, no credential store and no logging: the resolver and
 * the applier are pure data transforms over a trusted route, account row and
 * base environment.
 */
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import {
  GROK_API_KEY_ENV,
  HERMES_PROFILE_ENV,
  OMP_PROFILE_ENV,
} from '../src/accounts/adapter.js'
import { AccountError } from '../src/accounts/types.js'
import {
  applyAccountLaunch,
  bindingKeyOf,
  resolveLaunchContext,
  scopeKeyOf,
} from '../src/accounts/launch.js'

const HEX64 = /^[a-f0-9]{64}$/

function sorted(values) {
  return [...values].sort()
}

function assertThrowsCode(fn, code, message) {
  let caught
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert(caught instanceof AccountError, `${message}: expected an AccountError`)
  assertEqual(caught.code, code, `${message}: error code`)
  return caught
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

const grokAccount = {
  id: 'grok:work',
  provider: 'grok',
  label: 'Work alice@example.com',
  authType: 'oauth',
  binding: { kind: 'grokHome', grokHome: 'C:\\Users\\me\\.grok-work' },
}

const codexAccount = {
  id: 'codex:work',
  provider: 'codex',
  label: 'Work',
  authType: 'oauth',
  binding: { kind: 'codexHome', codexHome: 'C:\\Users\\me\\.codex-work' },
}

const ompAccount = {
  id: 'omp:codex-7',
  provider: 'omp',
  label: 'Codex 7',
  authType: 'oauth',
  binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 7, profile: 'work' },
}

const hermesAccount = {
  id: 'hermes:codex-8f03ee',
  provider: 'hermes',
  label: 'Codex 8f03ee',
  authType: 'oauth',
  binding: { kind: 'hermesCredential', providerId: 'openai-codex', entryId: '8f03ee', profile: 'work' },
}

const opencodeAccount = {
  id: 'opencode:cred_1',
  provider: 'opencode',
  label: 'OpenAI',
  authType: 'oauth',
  binding: { kind: 'opencodeCredential', integrationId: 'openai', credentialId: 'cred_1' },
}

// ---------------------------------------------------------------------------
// Explicit legacy passthrough: no account means byte-identical launch data.
// ---------------------------------------------------------------------------
{
  const route = Object.freeze({
    bin: 'grok',
    binArgs: Object.freeze(['node', 'grok.js']),
    profile: 'work',
    launchError: null,
  })
  const args = Object.freeze(['models', '--json'])
  const baseEnv = Object.freeze({
    PATH: '/usr/bin',
    GROK_HOME: '/home/me/.grok',
    OMP_PROFILE: 'ambient',
    SECRET_TOKEN: 'sk-live-legacy-secret',
  })
  const options = Object.freeze({ env: baseEnv, cwd: '/tmp/work', windowsHide: true })
  const context = resolveLaunchContext({ provider: 'grok', route, baseEnv, platform: 'linux' })

  assertEqual(
    Object.keys(context).sort(),
    [
      'accountId',
      'argsPrefix',
      'bindingKey',
      'effectiveProfile',
      'envDelta',
      'mode',
      'paths',
      'proof',
      'provider',
      'scopeKey',
    ],
    'a LaunchContext exposes exactly the frozen public shape',
  )
  assertEqual(context.provider, 'grok', 'legacy keeps the provider')
  assertEqual(context.accountId, null, 'legacy has no account id')
  assertEqual(context.bindingKey, 'legacy:grok', 'legacy binding key is the operational legacy key')
  assertEqual(context.mode, 'legacy', 'no account selects legacy mode')
  assertEqual(Object.keys(context.envDelta).sort(), ['clear', 'env'], 'legacy has an empty env delta shape')
  assertEqual(context.envDelta.env, {}, 'legacy adds no environment variable')
  assertEqual(context.envDelta.clear, [], 'legacy clears no environment variable')
  assertEqual(context.argsPrefix, [], 'legacy adds no argv prefix')
  assertEqual(context.effectiveProfile, 'work', 'legacy reports the route profile it inherits')
  assertEqual(context.paths, {}, 'legacy invents no paths')
  assertEqual(context.proof, 'legacy', 'legacy proof is explicit')
  assertMatch(context.scopeKey, HEX64, 'legacy scope key is an opaque digest')

  const applied = applyAccountLaunch(route, args, options, context)
  assert(applied.route === route, 'legacy returns the original route object')
  assert(applied.args === args, 'legacy returns the original args array')
  assert(applied.options === options, 'legacy returns the original options object')

  assertEqual(JSON.parse(JSON.stringify(baseEnv)), JSON.parse(JSON.stringify(options.env)), 'legacy never rewrites the base env')
  assertEqual([...args], ['models', '--json'], 'legacy never rewrites argv')

  // An explicit legacy mode wins even when a managed row is supplied.
  const forced = resolveLaunchContext({
    provider: 'grok',
    route,
    account: grokAccount,
    mode: 'legacy',
    baseEnv,
    platform: 'linux',
  })
  assertEqual(forced.mode, 'legacy', 'an explicit legacy mode is a no-op')
  assertEqual(forced.envDelta.clear, [], 'forced legacy clears nothing')
  assertEqual(forced.accountId, null, 'forced legacy carries no account')
}

// A selected `<provider>:default` row restores the unchanged legacy launch; it
// is a display-row selection, not an operational managed binding.
{
  const defaultRow = {
    id: 'grok:default',
    provider: 'grok',
    label: 'Host default',
    authType: 'unknown',
    binding: { kind: 'default' },
  }
  const context = resolveLaunchContext({
    provider: 'grok',
    account: defaultRow,
    mode: 'managed',
    platform: 'win32',
  })
  assertEqual(context.mode, 'legacy', 'selecting <provider>:default is legacy execution')
  assertEqual(context.bindingKey, 'legacy:grok', 'the default row never becomes a managed binding key')
  assertEqual(context.envDelta.clear, [], 'the default row does not clear ambient selectors')
  assertEqual(context.envDelta.env, {}, 'the default row adds no env')
}

// Every provider has a stable legacy context with no env/argv contribution.
for (const provider of ['codex', 'grok', 'opencode', 'omp', 'hermes']) {
  const context = resolveLaunchContext({ provider, platform: 'linux' })
  assertEqual(context.mode, 'legacy', `${provider} defaults to legacy`)
  assertEqual(context.bindingKey, `legacy:${provider}`, `${provider} legacy binding key`)
  assertEqual(context.proof, 'legacy', `${provider} legacy proof`)
  assertEqual(context.argsPrefix, [], `${provider} legacy adds no args`)
  assertEqual(context.envDelta.env, {}, `${provider} legacy adds no env`)
  assertEqual(context.envDelta.clear, [], `${provider} legacy clears nothing`)
}

// ---------------------------------------------------------------------------
// D2 table: managed providers set/clear only the documented names.
// ---------------------------------------------------------------------------
{
  const cases = [
    {
      provider: 'grok',
      account: grokAccount,
      env: { GROK_HOME: grokAccount.binding.grokHome },
      clear: GROK_API_KEY_ENV,
      args: [],
      proof: 'home',
    },
    {
      provider: 'codex',
      account: codexAccount,
      env: { CODEX_HOME: codexAccount.binding.codexHome },
      clear: [],
      args: [],
      proof: 'home',
    },
    {
      provider: 'omp',
      account: ompAccount,
      env: {},
      clear: [OMP_PROFILE_ENV],
      args: ['--profile', 'work'],
      proof: 'provider-managed',
    },
    {
      provider: 'hermes',
      account: hermesAccount,
      env: {},
      clear: HERMES_PROFILE_ENV,
      args: ['-p', 'work'],
      proof: 'profile',
    },
    {
      provider: 'opencode',
      account: opencodeAccount,
      env: {},
      clear: [],
      args: [],
      proof: 'global',
    },
  ]
  for (const entry of cases) {
    const context = resolveLaunchContext({
      provider: entry.provider,
      account: entry.account,
      platform: 'win32',
    })
    assertEqual(context.mode, 'managed', `${entry.provider} managed mode`)
    assertEqual(context.accountId, entry.account.id, `${entry.provider} account id`)
    assertEqual(context.envDelta.env, entry.env, `${entry.provider} managed env`)
    assertEqual(sorted(context.envDelta.clear), sorted(entry.clear), `${entry.provider} managed clear list`)
    assertEqual(context.argsPrefix, entry.args, `${entry.provider} managed argv prefix`)
    assertEqual(context.proof, entry.proof, `${entry.provider} managed proof`)
    assertMatch(context.bindingKey, HEX64, `${entry.provider} binding key is an opaque digest`)
    assertMatch(context.scopeKey, HEX64, `${entry.provider} scope key is an opaque digest`)
  }
}

// ---------------------------------------------------------------------------
// Managed Grok: set GROK_HOME, clear ambient key precedence (D2).
// ---------------------------------------------------------------------------
{
  const route = {
    bin: 'C:\\bin\\grok.cmd',
    binArgs: ['node', 'C:\\bin\\grok.js'],
    // A legacy route profile is Hermes-shaped `-p`; managed mode must drop it.
    profile: 'stale-route-profile',
  }
  const baseEnv = {
    PATH: 'C:\\Windows',
    GROK_HOME: 'C:\\Users\\me\\.grok',
    grok_home: 'C:\\Users\\me\\.grok-lower',
    XAI_API_KEY: 'sk-live-secret-value',
    xai_api_key: 'sk-lower-secret-value',
    GROK_CODE_XAI_API_KEY: 'grok-code-secret',
    GROK_AUTH: 'auth-secret',
    GROK_DEPLOYMENT_KEY: 'deployment-secret',
    KEEP_ME: 'yes',
  }
  const baseSnapshot = clone(baseEnv)
  const processSnapshot = clone(process.env)
  const args = ['models', '--json']
  const options = { env: baseEnv, cwd: 'C:\\work', windowsHide: true }
  const context = resolveLaunchContext({
    provider: 'grok',
    route,
    account: grokAccount,
    baseEnv,
    platform: 'win32',
  })

  assertEqual(context.mode, 'managed', 'grok home is managed')
  assertEqual(context.envDelta.env, { GROK_HOME: 'C:\\Users\\me\\.grok-work' }, 'grok managed sets GROK_HOME')
  assertEqual(sorted(context.envDelta.clear), sorted(GROK_API_KEY_ENV), 'grok managed clears every ambient key variable')
  assertEqual(context.argsPrefix, [], 'a grok home contributes no argv prefix')
  assertEqual(context.effectiveProfile, null, 'a grok home is not a profile binding')
  assertEqual(context.paths, { home: 'C:\\Users\\me\\.grok-work' }, 'the managed home is available internally')
  assertEqual(context.proof, 'home', 'grok home proof is home')

  const applied = applyAccountLaunch(route, args, options, context)
  assert(applied.route !== route, 'managed mode returns a copied route')
  assertEqual(applied.route.profile, undefined, 'managed mode strips the route profile copy')
  assertEqual(applied.route.bin, route.bin, 'the executable is preserved')
  assertEqual(applied.route.binArgs, route.binArgs, 'the executable prefix is preserved')
  assertEqual(applied.args, ['models', '--json'], 'a home binding adds no argv')
  assert(applied.args !== args, 'managed mode returns a copied argv')
  assertEqual(applied.options.env.GROK_HOME, 'C:\\Users\\me\\.grok-work', 'GROK_HOME is set once')
  assertEqual(applied.options.env.KEEP_ME, 'yes', 'unrelated env survives')
  assertEqual(applied.options.env.PATH, 'C:\\Windows', 'the base environment is preserved')
  for (const name of [...GROK_API_KEY_ENV, 'xai_api_key', 'grok_home']) {
    assert(!(name in applied.options.env), `win32 case fold removes ${name}`)
  }
  assertEqual(Object.keys(applied.options.env).filter((key) => key.toLowerCase() === 'grok_home'), ['GROK_HOME'], 'the canonical name is set exactly once')
  assertEqual(applied.options.cwd, 'C:\\work', 'other spawn options survive')
  assert(applied.options !== options, 'managed mode returns copied options')
  assert(applied.options.env !== baseEnv, 'managed mode copies, never aliases, the base env')

  assertEqual(baseEnv, baseSnapshot, 'apply never mutates the caller env')
  assertEqual(route.profile, 'stale-route-profile', 'apply never mutates the caller route')
  assertEqual(args, ['models', '--json'], 'apply never mutates the caller argv')
  assertEqual(clone(process.env), processSnapshot, 'apply never mutates process.env')
}

// An explicit API-key source keeps its key variables while still using its home.
{
  const apiKeyAccount = { ...grokAccount, authType: 'api_key' }
  const context = resolveLaunchContext({
    provider: 'grok',
    account: apiKeyAccount,
    platform: 'win32',
  })
  assertEqual(context.envDelta.clear, [], 'an explicit API-key grok account clears no key variable')
  assertEqual(context.envDelta.env.GROK_HOME, grokAccount.binding.grokHome, 'the API-key home is still selected')

  const flagAccount = { ...grokAccount, binding: { ...grokAccount.binding, apiKey: true } }
  assertEqual(
    resolveLaunchContext({ provider: 'grok', account: flagAccount, platform: 'win32' }).envDelta.clear,
    [],
    'a binding-level apiKey marker also keeps its key variables',
  )
}

// POSIX is case-sensitive: only the canonical clear names disappear.
{
  const route = { bin: 'grok', binArgs: [] }
  const baseEnv = {
    PATH: '/usr/bin',
    GROK_HOME: '/home/me/.grok',
    XAI_API_KEY: 'secret-upper',
    xai_api_key: 'secret-lower',
    GROK_AUTH: 'secret-auth',
  }
  const context = resolveLaunchContext({
    provider: 'grok',
    account: { ...grokAccount, binding: { kind: 'grokHome', grokHome: '/home/me/.grok-work' } },
    baseEnv,
    platform: 'linux',
  })
  const applied = applyAccountLaunch(route, ['models'], { env: baseEnv }, context)
  assertEqual(applied.options.env.GROK_HOME, '/home/me/.grok-work', 'POSIX grok sets the home')
  assert(!('XAI_API_KEY' in applied.options.env), 'POSIX removes the canonical key name')
  assert(!('GROK_AUTH' in applied.options.env), 'POSIX removes the canonical auth name')
  assertEqual(applied.options.env.xai_api_key, 'secret-lower', 'POSIX keeps a distinct lowercase variable')
  assertEqual(baseEnv.XAI_API_KEY, 'secret-upper', 'the caller env is untouched on POSIX too')
}

// ---------------------------------------------------------------------------
// Managed Codex: set CODEX_HOME only; do not invent credential overrides.
// ---------------------------------------------------------------------------
{
  const baseEnv = { CODEX_HOME: 'C:\\Users\\me\\.codex', OPENAI_API_KEY: 'sk-existing', PATH: 'C:\\Windows' }
  const route = { bin: 'codex', binArgs: [], profile: 'hermes-shaped' }
  const context = resolveLaunchContext({
    provider: 'codex',
    route,
    account: codexAccount,
    baseEnv,
    platform: 'win32',
  })
  assertEqual(context.envDelta.env, { CODEX_HOME: 'C:\\Users\\me\\.codex-work' }, 'codex managed sets CODEX_HOME')
  assertEqual(context.envDelta.clear, [], 'codex invents no credential-override clearing')
  assertEqual(context.argsPrefix, [], 'codex invents no --account/--profile flag')
  assertEqual(context.proof, 'home', 'codex home proof is home')

  const applied = applyAccountLaunch(route, ['exec', '--json'], { env: baseEnv }, context)
  assertEqual(applied.options.env.CODEX_HOME, 'C:\\Users\\me\\.codex-work', 'CODEX_HOME points at the managed home')
  assertEqual(applied.options.env.OPENAI_API_KEY, 'sk-existing', 'a documented ambient key is not silently dropped')
  assertEqual(applied.args, ['exec', '--json'], 'codex argv is unchanged')
  assertEqual(applied.route.profile, undefined, 'the stale route profile is dropped')
}

// ---------------------------------------------------------------------------
// Managed OMP: `--profile <name>` exactly once, ambient OMP_PROFILE cleared.
// ---------------------------------------------------------------------------
{
  const route = {
    bin: 'C:\\bin\\omp.cmd',
    binArgs: ['node', 'C:\\bin\\omp.js'],
    profile: 'route-hermes-profile',
  }
  const baseEnv = { PATH: 'C:\\Windows', OMP_PROFILE: 'ambient', omp_profile: 'ambient-lower', KEEP: '1' }
  const context = resolveLaunchContext({
    provider: 'omp',
    route,
    account: ompAccount,
    baseEnv,
    platform: 'win32',
  })
  assertEqual(context.envDelta.env, {}, 'OMP writes no env selector')
  assertEqual(context.envDelta.clear, [OMP_PROFILE_ENV], 'OMP clears the ambient profile selector')
  assertEqual(context.argsPrefix, ['--profile', 'work'], 'OMP uses the documented --profile prefix')
  assertEqual(context.effectiveProfile, 'work', 'the effective profile is recorded')
  assertEqual(context.proof, 'provider-managed', 'OMP cannot pin a credential id')
  assert(!JSON.stringify(context.envDelta).includes('work'), 'the profile name does not leak into env')

  const applied = applyAccountLaunch(route, ['--mode', 'rpc', '--no-session'], { env: baseEnv }, context)
  assertEqual(
    applied.args,
    ['--profile', 'work', '--mode', 'rpc', '--no-session'],
    'the prefix is inserted before the CLI verbs',
  )
  assertEqual(applied.args.filter((arg) => arg === '--profile').length, 1, 'the profile prefix appears exactly once')
  assertEqual(applied.route.profile, undefined, 'the route profile copy cannot add a second -p')
  assertEqual(applied.route.binArgs, route.binArgs, 'the shim prefix is preserved')
  assertEqual(
    [...applied.route.binArgs, ...applied.args].filter((arg) => arg === '--profile').length,
    1,
    'the executable/shim prefix plus args contains one profile flag',
  )
  assert(!('OMP_PROFILE' in applied.options.env), 'OMP_PROFILE is cleared')
  assert(!('omp_profile' in applied.options.env), 'the lowercase selector is cleared on Windows')
  assertEqual(applied.options.env.KEEP, '1', 'unrelated env survives')

  const rootContext = resolveLaunchContext({
    provider: 'omp',
    account: { ...ompAccount, binding: { ...ompAccount.binding, profile: null } },
    platform: 'win32',
  })
  assertEqual(rootContext.argsPrefix, [], 'an OMP root profile adds no argv')
  assertEqual(rootContext.envDelta.clear, [OMP_PROFILE_ENV], 'a root profile still clears the ambient selector')
  assertEqual(rootContext.effectiveProfile, null, 'the root profile is null, not an empty string')
}

// ---------------------------------------------------------------------------
// Managed Hermes: exactly one `-p <name>` and the helper selector list cleared.
// ---------------------------------------------------------------------------
{
  const route = { bin: 'hermes', binArgs: ['node', 'hermes.js'], profile: 'work' }
  const baseEnv = {
    PATH: '/usr/bin',
    HERMES_HOME: '/home/me/.hermes-custom',
    hermes_home: '/home/me/.hermes-lower',
    HERMES_PROFILE: 'ambient',
    KEEP: '1',
  }
  const context = resolveLaunchContext({
    provider: 'hermes',
    route,
    account: hermesAccount,
    baseEnv,
    platform: 'win32',
  })
  assertEqual(context.envDelta.env, {}, 'Hermes writes no env selector')
  assertEqual(sorted(context.envDelta.clear), sorted(HERMES_PROFILE_ENV), 'Hermes clears every helper selector')
  assertEqual(context.argsPrefix, ['-p', 'work'], 'Hermes uses the documented -p prefix')
  assertEqual(context.effectiveProfile, 'work', 'the Hermes profile is recorded')
  assertEqual(context.proof, 'profile', 'a named Hermes profile is a profile proof')

  const applied = applyAccountLaunch(route, ['chat', '--json'], { env: baseEnv }, context)
  assertEqual(applied.args, ['-p', 'work', 'chat', '--json'], 'the Hermes prefix comes before the CLI verb')
  assertEqual(applied.args.filter((arg) => arg === '-p').length, 1, 'the Hermes prefix appears exactly once')
  assertEqual(applied.route.profile, undefined, 'the duplicate route profile is stripped')
  assert(!('HERMES_HOME' in applied.options.env), 'the custom Hermes home selector is cleared for managed launch')
  assert(!('hermes_home' in applied.options.env), 'the lowercase selector is cleared on Windows')
  assert(!('HERMES_PROFILE' in applied.options.env), 'the ambient profile is cleared')

  const rootContext = resolveLaunchContext({
    provider: 'hermes',
    account: { ...hermesAccount, binding: { ...hermesAccount.binding, profile: null } },
    platform: 'win32',
  })
  assertEqual(rootContext.argsPrefix, [], 'a Hermes root profile adds no argv')
  assertEqual(sorted(rootContext.envDelta.clear), sorted(HERMES_PROFILE_ENV), 'a root profile still clears the selectors')
  assertEqual(rootContext.proof, 'provider-managed', 'a root profile cannot prove a named profile')

  // Legacy custom HERMES_HOME must never be cleared: legacy is a byte copy.
  const legacyRoute = { bin: 'hermes', binArgs: [], profile: null }
  const legacyOptions = { env: baseEnv }
  const legacyContext = resolveLaunchContext({ provider: 'hermes', route: legacyRoute, baseEnv, platform: 'win32' })
  const legacyApplied = applyAccountLaunch(legacyRoute, ['chat'], legacyOptions, legacyContext)
  assert(legacyApplied.options === legacyOptions, 'legacy Hermes keeps the caller options object')
  assertEqual(legacyApplied.options.env.HERMES_HOME, '/home/me/.hermes-custom', 'legacy keeps the custom Hermes home')
  assertEqual(legacyApplied.args, ['chat'], 'legacy adds no -p')
}

// ---------------------------------------------------------------------------
// Managed OpenCode: no env selector and no argv prefix (API/global activation).
// ---------------------------------------------------------------------------
{
  const route = { bin: 'opencode', binArgs: ['node', 'opencode.js'], profile: 'stale' }
  const baseEnv = { PATH: '/usr/bin', OPENCODE_API_KEY: 'sk-opencode', KEEP: '1' }
  const context = resolveLaunchContext({
    provider: 'opencode',
    route,
    account: opencodeAccount,
    baseEnv,
    platform: 'linux',
  })
  assertEqual(context.envDelta, { env: {}, clear: [] }, 'OpenCode adds no env selector and clears nothing')
  assertEqual(context.argsPrefix, [], 'OpenCode adds no argv prefix')
  assertEqual(context.effectiveProfile, null, 'OpenCode is not a profile binding')
  assertEqual(context.proof, 'global', 'OpenCode activation is profile-global')
  assertEqual(context.paths, {}, 'OpenCode roots are supplied by WP08, not invented here')

  const applied = applyAccountLaunch(route, ['run', '--json'], { env: baseEnv }, context)
  assertEqual(applied.args, ['run', '--json'], 'OpenCode argv is unchanged')
  assertEqual(applied.route.profile, undefined, 'the stale route profile is dropped')
  assertEqual(applied.options.env, baseEnv, 'OpenCode copies the env with no delta')
  assert(applied.options.env !== baseEnv, 'the returned env is a copy')
  assertEqual(baseEnv.OPENCODE_API_KEY, 'sk-opencode', 'OpenCode touches no ambient credential')
}

// ---------------------------------------------------------------------------
// Opaque keys: stable, case-folded, and free of labels/emails/paths/secrets.
// ---------------------------------------------------------------------------
{
  const account = {
    id: 'grok:work',
    provider: 'grok',
    label: 'Work alice@example.com',
    authType: 'oauth',
    binding: { kind: 'grokHome', grokHome: 'C:\\Users\\me\\.grok-work' },
    token: 'sk-account-token',
    identity: { email: 'alice@example.com' },
  }
  const key = bindingKeyOf(account, { provider: 'grok', platform: 'win32' })
  assertMatch(key, HEX64, 'bindingKeyOf returns a lowercase sha-256 digest')
  assertEqual(key, bindingKeyOf(account, { provider: 'grok', platform: 'win32' }), 'bindingKeyOf is deterministic')
  assert(
    key !== bindingKeyOf({ ...account, binding: { kind: 'grokHome', grokHome: 'C:\\Users\\me\\.other' } }, { provider: 'grok', platform: 'win32' }),
    'a different home changes the binding key',
  )
  assertEqual(key, bindingKeyOf(account, { provider: 'grok', platform: 'win32' }), 'the label and identity never participate')
  for (const marker of ['grok-work', 'alice', 'example.com', 'sk-account-token', 'Work']) {
    assert(!key.includes(marker), `the binding key never contains ${marker}`)
  }
  assertEqual(bindingKeyOf(null, { provider: 'grok' }), 'legacy:grok', 'legacy binding keys stay literal')
  assertEqual(bindingKeyOf({ ...account, id: 'grok:default', binding: { kind: 'default' } }, { provider: 'grok' }), 'legacy:grok', 'the default row uses the legacy key')

  // Windows paths are case- and separator-insensitive for identity purposes.
  const lower = bindingKeyOf(
    { ...account, binding: { kind: 'grokHome', grokHome: 'c:/users/me/.GROK-WORK/' } },
    { provider: 'grok', platform: 'win32' },
  )
  assertEqual(lower, key, 'win32 folds case and separators for the binding key')
  const posixUpper = bindingKeyOf(
    { ...account, binding: { kind: 'grokHome', grokHome: '/home/me/.GROK-WORK' } },
    { provider: 'grok', platform: 'linux' },
  )
  const posixLower = bindingKeyOf(
    { ...account, binding: { kind: 'grokHome', grokHome: '/home/me/.grok-work' } },
    { provider: 'grok', platform: 'linux' },
  )
  assert(posixUpper !== posixLower, 'POSIX keeps case-sensitive paths distinct')
  assertEqual(
    bindingKeyOf({ ...account, binding: { kind: 'grokHome', grokHome: '/home/me/./.grok-work' } }, { provider: 'grok', platform: 'linux' }),
    posixLower,
    'POSIX normalizes a redundant segment',
  )

  // scopeKey is the physical store: legacy ambient access and managed access to
  // the same home must share it, so locks and caches agree.
  const managedScope = scopeKeyOf(account, { provider: 'grok', platform: 'win32' })
  const legacyScope = scopeKeyOf(null, {
    provider: 'grok',
    platform: 'win32',
    baseEnv: { GROK_HOME: 'c:/users/me/.Grok-Work/' },
  })
  assertMatch(managedScope, HEX64, 'scopeKeyOf returns an opaque digest')
  assertEqual(managedScope, legacyScope, 'the same physical home shares one scope across legacy/managed access')
  assert(managedScope !== scopeKeyOf({ ...account, binding: { kind: 'grokHome', grokHome: 'C:\\Users\\me\\.other' } }, { provider: 'grok', platform: 'win32' }), 'a different home is a different scope')

  const ompScope = scopeKeyOf(ompAccount, { provider: 'omp', platform: 'win32' })
  const ompLegacyScope = scopeKeyOf(null, { provider: 'omp', platform: 'win32', baseEnv: { OMP_PROFILE: 'work' } })
  assertEqual(ompScope, ompLegacyScope, 'the OMP profile scope is shared with ambient legacy access')
  assert(
    ompScope !== scopeKeyOf({ ...ompAccount, binding: { ...ompAccount.binding, profile: 'personal' } }, { provider: 'omp', platform: 'win32' }),
    'a different OMP profile is a different scope',
  )
  assertEqual(
    scopeKeyOf(ompAccount, { provider: 'omp', platform: 'win32' }),
    scopeKeyOf({ ...ompAccount, binding: { ...ompAccount.binding, credentialId: 8 } }, { provider: 'omp', platform: 'win32' }),
    'the OMP scope is the profile, not the rotating credential id',
  )
}

// ---------------------------------------------------------------------------
// Unsupported inputs and provider/binding mismatches fail closed with a code.
// ---------------------------------------------------------------------------
{
  assertThrowsCode(
    () => resolveLaunchContext({ provider: 'nope' }),
    'INVALID_INPUT',
    'an unknown provider is rejected',
  )
  assertThrowsCode(
    () => resolveLaunchContext({ provider: 'codex', mode: 'managed' }),
    'INVALID_INPUT',
    'managed mode requires an account',
  )
  assertThrowsCode(
    () => resolveLaunchContext({ provider: 'codex', mode: 'sometimes' }),
    'INVALID_INPUT',
    'an unknown mode is rejected',
  )
  assertThrowsCode(
    () => resolveLaunchContext({ provider: 'codex', account: grokAccount, mode: 'managed' }),
    'CONFLICT',
    'an account from another provider is refused',
  )
  assertThrowsCode(
    () => resolveLaunchContext({
      provider: 'omp',
      account: { ...ompAccount, binding: { ...ompAccount.binding, kind: 'hermesCredential', entryId: '8f03ee' } },
      mode: 'managed',
    }),
    'INVALID_INPUT',
    'a binding kind unsupported by the provider is refused',
  )
  assertThrowsCode(
    () => resolveLaunchContext({
      provider: 'codex',
      account: { ...codexAccount, binding: { kind: 'mystery' } },
      mode: 'managed',
    }),
    'INVALID_INPUT',
    'an unknown binding kind is refused',
  )
  assertThrowsCode(
    () => resolveLaunchContext({
      provider: 'codex',
      account: { ...codexAccount, binding: { kind: 'codexHome', codexHome: 'relative/home' } },
      mode: 'managed',
      platform: 'linux',
    }),
    'INVALID_INPUT',
    'a relative managed home is refused',
  )
  assertThrowsCode(
    () => bindingKeyOf(codexAccount, { provider: 'nope' }),
    'INVALID_INPUT',
    'bindingKeyOf rejects an unknown provider',
  )
  assertThrowsCode(
    () => scopeKeyOf(grokAccount, { provider: 'codex' }),
    'INVALID_INPUT',
    'scopeKeyOf rejects an account from another provider',
  )
  assertThrowsCode(
    () => applyAccountLaunch({ bin: 'x' }, ['go'], {}, { mode: 'bogus' }),
    'INVALID_INPUT',
    'apply rejects an invalid context',
  )
}

// ---------------------------------------------------------------------------
// Secrets never enter the keys or the warning surface.
// ---------------------------------------------------------------------------
{
  const secretAccount = {
    ...grokAccount,
    label: 'sk-live-label-secret',
    token: 'sk-live-token-secret',
    binding: { kind: 'grokHome', grokHome: 'C:\\Users\\me\\.grok-work', apiKeyValue: 'sk-live-binding-secret' },
  }
  const context = resolveLaunchContext({ provider: 'grok', account: secretAccount, platform: 'win32' })
  const keyText = `${context.bindingKey} ${context.scopeKey} ${JSON.stringify(context.warning ?? null)}`
  for (const marker of ['sk-live-label-secret', 'sk-live-token-secret', 'sk-live-binding-secret', 'grok-work', 'alice@example.com']) {
    assert(!keyText.includes(marker), `the launch context never exposes ${marker}`)
  }
  assertEqual(context.warning, undefined, 'a valid managed launch needs no warning')
}

console.log('accounts launch PASS')
