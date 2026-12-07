/**
 * WP08 effective paths and managed-home allocation.
 *
 * Covers ambient and trusted-config roots, documented precedence, the always
 * visible host-default row, source/override labelling, random managed-home
 * allocation, traversal rejection and Windows/POSIX path handling.
 *
 * The suite uses only temporary directories it creates; it never reads a real
 * registry, credential store or user home.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { AccountError, PROVIDER_IDS } from '../src/accounts/types.js'
import {
  accountPaths,
  allocateHome,
  effectiveDefaultHomes,
  effectiveDefaultPaths,
  managedRootFor,
  validateManagedHome,
} from '../src/accounts/paths.js'

const HEX64 = /^[a-f0-9]{64}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const FIXED_UUID = '11111111-1111-4111-8111-111111111111'
const nix = (...parts) => posix.join(...parts)
const win = (...parts) => win32.join(...parts)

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

function sourceKinds(result) {
  return Object.fromEntries(
    Object.entries(result.sources).map(([field, source]) => [field, source.kind]),
  )
}

const linuxEnv = Object.freeze({ HOME: '/home/me' })

// ---------------------------------------------------------------------------
// Ambient and default roots for every provider.
// ---------------------------------------------------------------------------
{
  const codex = effectiveDefaultPaths('codex', { env: linuxEnv, platform: 'linux' })
  assertEqual(codex.provider, 'codex', 'codex provider')
  assertEqual(codex.id, 'codex:default', 'codex default display id')
  assertEqual(codex.isDefault, true, 'codex default flag')
  assertEqual(codex.visible, true, 'codex default row is visible')
  assertEqual(codex.accountId, null, 'default has no account id')
  assertEqual(codex.mode, 'legacy', 'default is legacy execution')
  assertEqual(codex.bindingKind, 'default', 'default binding kind')
  assertEqual(codex.paths.home, nix('/home/me', '.codex'), 'codex default home')
  assertEqual(codex.paths.sessions, nix('/home/me', '.codex', 'sessions'), 'codex sessions')
  assertEqual(codex.sources.home, { kind: 'default', label: 'default' }, 'codex default source')
  assertEqual(codex.source, 'default', 'codex overall source')
  assertEqual(codex.overrideLabels, [], 'no override labels by default')
  assertMatch(codex.scopeKey, HEX64, 'codex scope key is an opaque digest')
  assertEqual(codex.defaultRow, {
    id: 'codex:default',
    provider: 'codex',
    label: 'Host default',
    authType: 'unknown',
    binding: { kind: 'default' },
    source: 'host-default',
    isDefault: true,
    visible: true,
  }, 'default descriptor is the in-memory host-default row')
  assertEqual(codex.warnings, [], 'clean default has no warnings')

  const ambientCodex = effectiveDefaultPaths('codex', {
    env: { HOME: '/home/me', CODEX_HOME: '/srv/codex' },
    platform: 'linux',
  })
  assertEqual(ambientCodex.paths.home, '/srv/codex', 'ambient CODEX_HOME wins over ~/.codex')
  assertEqual(ambientCodex.sources.home, { kind: 'ambient', label: 'CODEX_HOME' }, 'ambient source labelled')
  assertEqual(ambientCodex.source, 'ambient', 'ambient overall source')
  assertMatch(ambientCodex.scopeKey, HEX64, 'ambient scope key is opaque')

  const ambientGrok = effectiveDefaultPaths('grok', {
    env: { HOME: '/home/me', GROK_HOME: '/srv/grok' },
    platform: 'linux',
  })
  assertEqual(ambientGrok.paths.home, '/srv/grok', 'ambient GROK_HOME wins')
  assertEqual(ambientGrok.paths.sessions, nix('/srv/grok', 'sessions'), 'grok sessions follow home')
  assertEqual(ambientGrok.sources.home.label, 'GROK_HOME', 'grok ambient source labelled')

  const hermes = effectiveDefaultPaths('hermes', {
    env: {
      HOME: '/home/me',
      HERMES_HOME: '/srv/hermes',
      HERMES_PROFILE: 'work',
    },
    platform: 'linux',
  })
  assertEqual(hermes.paths.home, '/srv/hermes', 'ambient HERMES_HOME wins')
  assertEqual(hermes.profile, 'work', 'ambient profile resolved')
  assertEqual(hermes.paths.configFile, nix('/srv/hermes', 'profiles', 'work', 'config.yaml'), 'profile config path')
  assertEqual(hermes.sources.home.label, 'HERMES_HOME', 'Hermes home labelled')
  assertEqual(hermes.sources.profile.label, 'HERMES_PROFILE', 'Hermes profile labelled')

  const hermesConfig = effectiveDefaultPaths('hermes', {
    env: {
      HOME: '/home/me',
      HERMES_HOME: '/srv/hermes',
      HERMES_CONFIG: '/etc/hermes/config.yaml',
    },
    platform: 'linux',
  })
  assertEqual(hermesConfig.paths.configFile, '/etc/hermes/config.yaml', 'HERMES_CONFIG wins over derived config')
  assertEqual(hermesConfig.sources.configFile.label, 'HERMES_CONFIG', 'HERMES_CONFIG labelled')

  const omp = effectiveDefaultPaths('omp', {
    env: { HOME: '/home/me', OMP_PROFILE: 'work' },
    platform: 'linux',
  })
  assertEqual(omp.paths.home, nix('/home/me', '.omp'), 'OMP default home')
  assertEqual(omp.paths.configFile, nix('/home/me', '.omp', 'agent', 'config.yml'), 'OMP config path')
  assertEqual(omp.paths.sessions, nix('/home/me', '.omp', 'agent', 'sessions'), 'OMP sessions path')
  assertEqual(omp.profile, 'work', 'OMP profile resolved')
  assertEqual(omp.sources.profile.label, 'OMP_PROFILE', 'OMP profile labelled')

  const opencode = effectiveDefaultPaths('opencode', {
    env: { HOME: '/home/me', XDG_CONFIG_HOME: '/xdg/config', XDG_DATA_HOME: '/xdg/data' },
    platform: 'linux',
  })
  assertEqual(opencode.paths.configRoot, nix('/xdg/config', 'opencode'), 'OpenCode config root')
  assertEqual(opencode.paths.dataRoot, nix('/xdg/data', 'opencode'), 'OpenCode data root')
  assertEqual(opencode.paths.configFile, nix('/xdg/config', 'opencode', 'opencode.json'), 'OpenCode config file')
  assertEqual(opencode.sources.configRoot.label, 'XDG_CONFIG_HOME', 'OpenCode config ambient labelled')
  assertEqual(opencode.sources.dataRoot.label, 'XDG_DATA_HOME', 'OpenCode data ambient labelled')
  assertEqual(opencode.defaultRow.visible, true, 'OpenCode default row still visible')
}

// ---------------------------------------------------------------------------
// The default row is never suppressed when explicit rows exist.
// ---------------------------------------------------------------------------
{
  const managed = {
    id: 'codex:work',
    provider: 'codex',
    label: 'Work alice@example.com',
    authType: 'oauth',
    binding: { kind: 'codexHome', codexHome: '/srv/codex-work' },
  }
  const result = accountPaths({
    provider: 'codex',
    account: managed,
    route: { codexHome: '/srv/ignored' },
    config: { providers: { codex: { home: '/srv/ignored-too' } } },
    env: linuxEnv,
    platform: 'linux',
  })
  assertEqual(result.defaultRow.id, 'codex:default', 'default descriptor remains available')
  assertEqual(result.defaultRow.visible, true, 'default descriptor stays visible with explicit rows')
  assertEqual(result.paths.home, '/srv/codex-work', 'managed binding home wins over config/env')
  assertEqual(result.sources.home, { kind: 'binding', label: 'registry binding' }, 'managed source labelled')
  assertEqual(result.mode, 'managed', 'managed mode reported')
  assertEqual(result.scopeRoots.home, '/srv/codex-work', 'trusted root returned for scope keys')
  assertEqual(JSON.stringify(result).includes('Work alice@example.com'), false, 'account label never enters paths')
  for (const provider of PROVIDER_IDS) {
    const defaults = effectiveDefaultHomes(provider, { env: linuxEnv, platform: 'linux' })
    assertEqual(defaults.defaultRow.visible, true, `${provider} default row stays visible`)
    assertEqual(defaults.defaultRow.id, `${provider}:default`, `${provider} default id`)
  }
}

// ---------------------------------------------------------------------------
// Documented precedence: overrides > route > trusted config > ambient > default.
// ---------------------------------------------------------------------------
{
  const env = { HOME: '/home/me', CODEX_HOME: '/srv/ambient' }
  const config = { providers: { codex: { home: '/srv/config' } } }
  const route = { codexHome: '/srv/route' }

  const routed = effectiveDefaultPaths('codex', { route, config, env, platform: 'linux' })
  assertEqual(routed.paths.home, '/srv/route', 'route override beats config and ambient')
  assertEqual(routed.sources.home, { kind: 'config', label: 'route.codexHome' }, 'route override labelled')
  assertEqual(routed.source, 'config', 'config source reported')
  assertEqual(routed.overrideLabels, ['route.codexHome'], 'route override label listed once')

  const configured = effectiveDefaultPaths('codex', { config, env, platform: 'linux' })
  assertEqual(configured.paths.home, '/srv/config', 'trusted config beats ambient')
  assertEqual(configured.sources.home, { kind: 'config', label: 'providers.codex.home' }, 'config override labelled')

  const overridden = effectiveDefaultPaths('codex', {
    route,
    config,
    env,
    platform: 'linux',
    overrides: { home: '/srv/override' },
  })
  assertEqual(overridden.paths.home, '/srv/override', 'explicit resolver override beats route/config')
  assertEqual(overridden.sources.home, { kind: 'config', label: 'overrides.home' }, 'resolver override labelled')
  assertEqual(overridden.overrideLabels, ['overrides.home'], 'only the winning override is listed')

  const grok = effectiveDefaultPaths('grok', {
    route: { grokHome: '/srv/grok-route' },
    config: { providers: { grok: { grokHome: '/srv/grok-config' } } },
    env: { HOME: '/home/me', GROK_HOME: '/srv/grok-ambient' },
    platform: 'linux',
  })
  assertEqual(grok.paths.home, '/srv/grok-route', 'grok route override wins')
  assertEqual(grok.sources.home.label, 'route.grokHome', 'grok route label')

  const opencode = effectiveDefaultPaths('opencode', {
    route: { configRoot: '/srv/oc-config', dataRoot: '/srv/oc-data' },
    config: { providers: { opencode: { configRoot: '/c', dataRoot: '/d' } } },
    env: { HOME: '/home/me', XDG_CONFIG_HOME: '/xdg/config' },
    platform: 'linux',
  })
  assertEqual(opencode.paths.configRoot, '/srv/oc-config', 'OpenCode route configRoot wins')
  assertEqual(opencode.paths.dataRoot, '/srv/oc-data', 'OpenCode route dataRoot wins')
  assertEqual(opencode.overrideLabels.sort(), ['route.configRoot', 'route.dataRoot'], 'OpenCode overrides labelled')
}

// ---------------------------------------------------------------------------
// Invalid trusted overrides are rejected; invalid ambient values fall back.
// ---------------------------------------------------------------------------
{
  for (const bad of ['relative/path', '~/codex', '/srv/../etc', '/srv/./codex', 'C:\\a\\..\\b', '']) {
    assertThrowsCode(
      () => effectiveDefaultPaths('codex', {
        env: linuxEnv,
        platform: 'linux',
        overrides: { home: bad },
      }),
      'INVALID_INPUT',
      `trusted override ${JSON.stringify(bad)} rejected`,
    )
  }
  assertThrowsCode(
    () => effectiveDefaultPaths('codex', {
      env: linuxEnv,
      platform: 'linux',
      overrides: { home: '/srv/codex\u0000evil' },
    }),
    'INVALID_INPUT',
    'NUL in trusted override rejected',
  )
  assertThrowsCode(
    () => effectiveDefaultPaths('hermes', {
      env: linuxEnv,
      platform: 'linux',
      route: { profile: '../escape' },
    }),
    'INVALID_INPUT',
    'profile traversal rejected',
  )
  assertThrowsCode(
    () => effectiveDefaultPaths('codex', {
      env: linuxEnv,
      platform: 'linux',
      overrides: 'not-an-object',
    }),
    'INVALID_INPUT',
    'malformed override bag rejected',
  )
  assertThrowsCode(
    () => accountPaths({ provider: 'codex', platform: 'linux', env: linuxEnv, paths: 'not-an-object' }),
    'INVALID_INPUT',
    'malformed trusted path context rejected',
  )

  const relativeAmbient = effectiveDefaultPaths('codex', {
    env: { HOME: '/home/me', CODEX_HOME: 'relative/codex' },
    platform: 'linux',
  })
  assertEqual(relativeAmbient.paths.home, nix('/home/me', '.codex'), 'invalid ambient home ignored')
  assertEqual(relativeAmbient.source, 'default', 'invalid ambient falls back to default')
  assert(relativeAmbient.warnings.some((warning) => warning.code === 'INVALID_INPUT'), 'invalid ambient warning')
  assertEqual(relativeAmbient.warnings.some((warning) => String(warning.message).includes('relative/codex')), false, 'warning carries no path value')

  const badAmbientProfile = effectiveDefaultPaths('hermes', {
    env: { HOME: '/home/me', HERMES_PROFILE: '../escape' },
    platform: 'linux',
  })
  assertEqual(badAmbientProfile.profile, null, 'invalid ambient profile ignored')
  assert(badAmbientProfile.warnings.some((warning) => warning.code === 'INVALID_INPUT'), 'invalid profile warning')
}

// ---------------------------------------------------------------------------
// Windows and POSIX roots, case folding and separators.
// ---------------------------------------------------------------------------
{
  const windows = effectiveDefaultPaths('codex', {
    env: { USERPROFILE: win('C:\\Users', 'me') },
    platform: 'win32',
  })
  assertEqual(windows.paths.home, win('C:\\Users', 'me', '.codex'), 'Windows default Codex home')
  assertEqual(windows.paths.sessions, win('C:\\Users', 'me', '.codex', 'sessions'), 'Windows separator')

  const folded = effectiveDefaultPaths('codex', {
    env: { USERPROFILE: win('C:\\Users', 'me'), 'codex_home': win('C:\\work', 'codex') },
    platform: 'win32',
  })
  assertEqual(folded.paths.home, win('C:\\work', 'codex'), 'Windows env names fold case')
  assertEqual(folded.sources.home.label, 'codex_home', 'Windows ambient label preserves spelling')

  const posixCase = effectiveDefaultPaths('codex', {
    env: { HOME: '/home/me', 'codex_home': '/srv/codex' },
    platform: 'linux',
  })
  assertEqual(posixCase.paths.home, nix('/home/me', '.codex'), 'POSIX env names are case-sensitive')

  const windowsHermes = effectiveDefaultPaths('hermes', {
    env: {
      USERPROFILE: win('C:\\Users', 'me'),
      LOCALAPPDATA: win('C:\\Users', 'me', 'AppData', 'Local'),
      HERMES_PROFILE: 'work',
    },
    platform: 'win32',
  })
  assertEqual(
    windowsHermes.paths.home,
    win('C:\\Users', 'me', 'AppData', 'Local', 'hermes'),
    'Windows Hermes default root follows LOCALAPPDATA',
  )
  assertEqual(
    windowsHermes.paths.configFile,
    win('C:\\Users', 'me', 'AppData', 'Local', 'hermes', 'profiles', 'work', 'config.yaml'),
    'Windows Hermes profile config path',
  )

  const posixHermes = effectiveDefaultPaths('hermes', {
    env: { HOME: '/home/me' },
    platform: 'linux',
  })
  assertEqual(posixHermes.paths.home, nix('/home/me', '.hermes'), 'POSIX Hermes default root')
}

// ---------------------------------------------------------------------------
// Managed-home allocation: random, provider-scoped, never label-derived.
// ---------------------------------------------------------------------------
const scratch = mkdtempSync(join(tmpdir(), 'dsh-accounts-paths-'))
try {
  const registryFile = join(scratch, 'state', 'llm-cli-accounts.json')
  const first = allocateHome('grok', { registryFile })
  const second = allocateHome('grok', { registryFile })
  const expectedRoot = join(dirname(registryFile), 'llm-cli-accounts', 'grok')

  assertEqual(first.provider, 'grok', 'allocated provider')
  assertEqual(first.root, expectedRoot, 'managed provider root')
  assertEqual(dirname(first.home), expectedRoot, 'home is a direct child of the provider root')
  assertMatch(win32.basename(first.home), UUID_RE, 'random UUID directory name')
  assert(first.home !== second.home, 'two allocations never collide')
  assert(existsSync(first.home) && statSync(first.home).isDirectory(), 'allocation creates a directory')
  assert(existsSync(second.home), 'second allocation exists')
  assertEqual(JSON.stringify(readdirSync(expectedRoot)).includes('Work'), false, 'no label is used in a directory name')
  assertEqual(managedRootFor('grok', { registryFile }), expectedRoot, 'managed root resolver')
  if (process.platform !== 'win32') {
    assertEqual(statSync(first.home).mode & 0o777, 0o700, 'POSIX managed home is private')
  }

  // Permission intent is portable: even where the host ignores POSIX mode bits,
  // allocation asks for 0700 on the provider root and the home.
  const calls = []
  const fakeFs = {
    existsSync: () => false,
    mkdirSync: (path, options) => calls.push({ op: 'mkdir', path, mode: options?.mode }),
    chmodSync: (path, mode) => calls.push({ op: 'chmod', path, mode }),
  }
  allocateHome('codex', {
    registryFile: win('C:\\state', 'llm-cli-accounts.json'),
    platform: 'win32',
    randomUUID: () => FIXED_UUID,
    fs: fakeFs,
  })
  assert(calls.some((call) => call.op === 'mkdir' && call.mode === 0o700), 'mkdir requests 0700')
  assert(calls.some((call) => call.op === 'chmod' && call.mode === 0o700), 'chmod enforces 0700')

  // A collision with a predictable generator is retried and then fails closed.
  assertThrowsCode(
    () => allocateHome('grok', {
      registryFile,
      randomUUID: () => FIXED_UUID,
      fs: {
        existsSync: () => true,
        mkdirSync: () => {},
        chmodSync: () => {},
      },
    }),
    'CONFLICT',
    'repeated collision fails closed',
  )

  assertThrowsCode(
    () => allocateHome('not-a-provider', { registryFile }),
    'INVALID_INPUT',
    'unknown provider rejected',
  )
  assertThrowsCode(
    () => allocateHome('grok', { registryFile: 'relative/accounts.json' }),
    'INVALID_INPUT',
    'relative registry file rejected',
  )
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// Managed-home validation: no traversal, no foreign or ambient homes.
// ---------------------------------------------------------------------------
{
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-accounts-validate-'))
  try {
    const registryFile = join(scratch, 'state', 'llm-cli-accounts.json')
    const allocated = allocateHome('codex', { registryFile })
    const validRow = {
      provider: 'codex',
      binding: { kind: 'codexHome', codexHome: allocated.home },
    }
    assertEqual(
      validateManagedHome(validRow, { registryFile }),
      allocated.home,
      'a managed home validates',
    )
    assertEqual(
      validateManagedHome(validRow, { registryFile, operation: 'delete' }),
      allocated.home,
      'delete validates the same managed path',
    )

    const providerRoot = join(dirname(registryFile), 'llm-cli-accounts', 'codex')
    for (const [label, home] of [
      ['outside managed root', join(scratch, 'elsewhere')],
      ['provider root itself', providerRoot],
      ['traversal', join(providerRoot, '..', 'evil')],
      ['nested below allocation', join(allocated.home, 'child')],
      ['non-UUID name', join(providerRoot, 'work')],
      ['host default home', join(scratch, '.codex')],
    ]) {
      assertThrowsCode(
        () => validateManagedHome(
          { provider: 'codex', binding: { kind: 'codexHome', codexHome: home } },
          { registryFile },
        ),
        'INVALID_INPUT',
        `${label} rejected`,
      )
    }

    assertThrowsCode(
      () => validateManagedHome(
        { provider: 'codex', binding: { kind: 'grokHome', grokHome: allocated.home } },
        { registryFile },
      ),
      'INVALID_INPUT',
      'binding kind must match provider',
    )
    assertThrowsCode(
      () => validateManagedHome(validRow, { registryFile, operation: 'chmod' }),
      'INVALID_INPUT',
      'unknown operation rejected',
    )
    assertThrowsCode(
      () => validateManagedHome({ provider: 'codex' }, { registryFile }),
      'INVALID_INPUT',
      'missing locator rejected',
    )

    // Simulated Win32 spelling: case is folded for containment, and a reparse
    // point that resolves outside the managed root is refused.
    const windowsRegistry = win('C:\\state', 'llm-cli-accounts.json')
    const windowsHome = win('C:\\state', 'llm-cli-accounts', 'codex', FIXED_UUID)
    const windowsRow = {
      provider: 'codex',
      binding: { kind: 'codexHome', codexHome: windowsHome.toUpperCase() },
    }
    assertEqual(
      validateManagedHome(windowsRow, {
        registryFile: windowsRegistry,
        platform: 'win32',
        fs: { existsSync: () => false },
      }),
      windowsHome.toUpperCase(),
      'Windows validation folds case',
    )
    assertThrowsCode(
      () => validateManagedHome(windowsRow, {
        registryFile: windowsRegistry,
        platform: 'win32',
        fs: {
          existsSync: () => true,
          statSync: () => ({ isDirectory: () => true }),
          realpathSync: (path) => path === windowsHome.toUpperCase()
            ? win('C:\\outside', 'codex')
            : path,
        },
      }),
      'CONFLICT',
      'realpath escape refused',
    )

    const posixRegistry = '/srv/state/llm-cli-accounts.json'
    const posixHome = nix('/srv/state', 'llm-cli-accounts', 'grok', FIXED_UUID)
    assertEqual(
      validateManagedHome(
        { provider: 'grok', binding: { kind: 'grokHome', grokHome: posixHome } },
        { registryFile: posixRegistry, platform: 'linux' },
      ),
      posixHome,
      'POSIX managed home validates',
    )
    assertThrowsCode(
      () => validateManagedHome(
        { provider: 'grok', binding: { kind: 'grokHome', grokHome: nix('/srv/state', 'llm-cli-accounts', 'grok', FIXED_UUID, '..', 'evil') } },
        { registryFile: posixRegistry, platform: 'linux' },
      ),
      'INVALID_INPUT',
      'POSIX traversal rejected',
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Trusted roots feed the same scope key for legacy and managed access.
// ---------------------------------------------------------------------------
{
  const legacyCodex = accountPaths({
    provider: 'codex',
    env: { HOME: '/home/me', CODEX_HOME: '/srv/codex-shared' },
    platform: 'linux',
  })
  const managedCodex = accountPaths({
    provider: 'codex',
    account: {
      id: 'codex:shared',
      provider: 'codex',
      label: 'Shared',
      binding: { kind: 'codexHome', codexHome: '/srv/codex-shared' },
    },
    env: { HOME: '/home/me', CODEX_HOME: '/srv/ambient-ignored' },
    platform: 'linux',
  })
  assertEqual(managedCodex.scopeKey, legacyCodex.scopeKey, 'same Codex home shares one scope key')

  const legacyHermes = accountPaths({
    provider: 'hermes',
    env: { HOME: '/home/me', HERMES_HOME: '/srv/hermes-shared', HERMES_PROFILE: 'work' },
    platform: 'linux',
  })
  const managedHermes = accountPaths({
    provider: 'hermes',
    account: {
      id: 'hermes:work',
      provider: 'hermes',
      label: 'Work',
      binding: { kind: 'hermesCredential', providerId: 'openai-codex', entryId: 'abcdef', profile: 'work' },
    },
    env: { HOME: '/home/me', HERMES_HOME: '/srv/should-not-matter' },
    platform: 'linux',
    paths: { home: '/srv/hermes-shared' },
  })
  assertEqual(managedHermes.scopeRoots.home, '/srv/hermes-shared', 'trusted Hermes root retained')
  assertEqual(managedHermes.scopeKey, legacyHermes.scopeKey, 'same Hermes root/profile shares one scope key')

  const legacyOmp = accountPaths({
    provider: 'omp',
    env: { HOME: '/home/me', OMP_PROFILE: 'work' },
    platform: 'linux',
  })
  const managedOmp = accountPaths({
    provider: 'omp',
    account: {
      id: 'omp:work',
      provider: 'omp',
      label: 'Work',
      binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 7, profile: 'work' },
    },
    env: { HOME: '/home/me' },
    platform: 'linux',
  })
  assertEqual(managedOmp.scopeKey, legacyOmp.scopeKey, 'OMP scope is the profile')

  const legacyOpenCode = accountPaths({
    provider: 'opencode',
    env: { HOME: '/home/me', XDG_CONFIG_HOME: '/xdg/config', XDG_DATA_HOME: '/xdg/data' },
    platform: 'linux',
  })
  const managedOpenCode = accountPaths({
    provider: 'opencode',
    account: {
      id: 'opencode:cred_1',
      provider: 'opencode',
      label: 'OpenAI',
      binding: { kind: 'opencodeCredential', integrationId: 'openai', credentialId: 'cred_1' },
    },
    env: { HOME: '/home/me', XDG_CONFIG_HOME: '/xdg/config', XDG_DATA_HOME: '/xdg/data' },
    platform: 'linux',
  })
  assertEqual(managedOpenCode.scopeKey, legacyOpenCode.scopeKey, 'same OpenCode roots share one scope key')

  const otherCodex = accountPaths({
    provider: 'codex',
    env: { HOME: '/home/me', CODEX_HOME: '/srv/other-codex' },
    platform: 'linux',
  })
  assert(otherCodex.scopeKey !== legacyCodex.scopeKey, 'different homes produce different scope keys')

  assertThrowsCode(
    () => accountPaths({
      provider: 'codex',
      account: { id: 'grok:work', provider: 'grok', binding: { kind: 'grokHome', grokHome: '/srv/grok' } },
      platform: 'linux',
    }),
    'CONFLICT',
    'provider mismatch rejected',
  )
  assertThrowsCode(
    () => accountPaths({
      provider: 'codex',
      account: { id: 'codex:bad', provider: 'codex', binding: { kind: 'ompCredential', providerId: 'x', credentialId: 1, profile: null } },
      platform: 'linux',
    }),
    'INVALID_INPUT',
    'binding kind mismatch rejected',
  )
  assertThrowsCode(
    () => accountPaths({ provider: 'codex', mode: 'managed', platform: 'linux', env: linuxEnv }),
    'INVALID_INPUT',
    'managed mode without a row rejected',
  )
}

// ---------------------------------------------------------------------------
// Purity: the env/config/route inputs are never mutated or echoed.
// ---------------------------------------------------------------------------
{
  const env = Object.freeze({
    HOME: '/home/me',
    CODEX_HOME: '/srv/codex',
    SECRET_TOKEN: 'sk-live-do-not-echo',
  })
  const route = Object.freeze({ codexHome: '/srv/route' })
  const config = Object.freeze({ providers: Object.freeze({ codex: Object.freeze({ home: '/srv/config' }) }) })
  const before = JSON.stringify(env)
  const result = effectiveDefaultPaths('codex', { env, route, config, platform: 'linux' })
  assertEqual(JSON.stringify(env), before, 'env is not mutated')
  assertEqual(route.codexHome, '/srv/route', 'route is not mutated')
  assertEqual(config.providers.codex.home, '/srv/config', 'config is not mutated')
  assertEqual(JSON.stringify(result).includes('sk-live-do-not-echo'), false, 'secrets never enter path results')
}

process.stdout.write('accounts-paths: ok\n')
