/**
 * WP05: accounts config normalization and the lazy composition seam.
 *
 * Covers the master-plan acceptance case: valid `accountsFile`/trusted-root
 * overrides normalize to absolute paths, invalid absolute/root/`..` overrides
 * are refused, mounting the plugin creates no registry file and performs no
 * probe/install/transport work, and the manager/registry/API seam stays lazy
 * until a caller asks for one. The legacy route config is unchanged.
 *
 * Every scratch path is a name only; this suite never creates an account file,
 * a managed home, a lock or a CLI install.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { apply, normalizeConfig } from '../index.js'
import { wireAccounts } from '../src/accounts/wiring.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const profileRoot = process.env.USERPROFILE ?? process.env.HOME
const scratch = join(profileRoot, `.dsh-wp05-config-${process.pid}`)
const accountsFile = join(scratch, 'accounts.json')
const explicitRoot = process.platform === 'win32'
  ? `C:\\dsh-wp05-explicit-${process.pid}`
  : join(tmpdir(), `dsh-wp05-explicit-${process.pid}`)
const unlistedRoot = process.platform === 'win32'
  ? `C:\\dsh-wp05-unlisted-${process.pid}`
  : `/dsh-wp05-unlisted-${process.pid}`
const filesystemRoot = process.platform === 'win32' ? 'C:\\' : '/'

function routes(extra = {}) {
  return {
    opencode: { bin: process.execPath },
    grok: false,
    codex: false,
    omp: false,
    hermes: false,
    ...extra,
  }
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function lockDirFor(lockRoot, key) {
  return join(lockRoot, `${sha256(key)}.lock`)
}

function assertThrows(fn, pattern, message) {
  let caught
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert(caught instanceof Error, `${message}: expected an Error`)
  assertMatch(caught.message, pattern, `${message}: message`)
  return caught
}

function createContext() {
  const effects = []
  return {
    logger: { info() {}, warn() {} },
    effect(execute) {
      const disposer = execute()
      if (typeof disposer === 'function') effects.push(disposer)
      return () => {}
    },
    // No host services: apply still registers routes but mounts no dashboard,
    // tools or command bridge work.
    inject() {
      return undefined
    },
    llm: { registerAdapter() { return () => {} } },
    async dispose() {
      while (effects.length > 0) await effects.pop()()
    },
  }
}

// --- 1. Valid overrides normalize ------------------------------------------
{
  const normalized = normalizeConfig({
    providers: routes({
      codex: { bin: process.execPath, accountsRoot: join(explicitRoot, 'codex-homes') },
      opencode: false,
    }),
    accountsFile,
    accountsRoot: explicitRoot,
  })
  assertEqual(normalized.accountsFile, accountsFile, 'accountsFile is preserved as an absolute path')
  assert(isAbsolute(normalized.accountsFile), 'accountsFile is absolute')
  assertEqual(
    normalized.accountsRoots,
    [explicitRoot, join(explicitRoot, 'codex-homes')],
    'global and provider roots are both trusted',
  )
  assertEqual(
    normalized.accountsRootsByProvider,
    { codex: join(explicitRoot, 'codex-homes') },
    'the provider root is reported for managed-home allocation',
  )
  assertEqual(
    normalized.providers.codex.accountsRoot,
    join(explicitRoot, 'codex-homes'),
    'the provider route carries the normalized root',
  )
}

// --- 2. Defaults are additive and legacy routes are unchanged --------------
{
  const baseline = normalizeConfig({ providers: routes() })
  const withAccounts = normalizeConfig({ providers: routes(), accountsRoot: explicitRoot })

  assert(isAbsolute(baseline.accountsFile), 'the default accounts file is absolute')
  assertEqual(baseline.accountsRoots, [], 'no account roots are configured by default')
  assertEqual(baseline.accountsRootsByProvider, {}, 'no provider roots are configured by default')
  assertEqual(baseline.providers.opencode.accountsRoot, undefined, 'legacy routes gain no account field')

  for (const field of ['bin', 'binArgs', 'profile', 'cwd']) {
    assertEqual(
      withAccounts.providers.opencode[field],
      baseline.providers.opencode[field],
      `accounts config does not change providers.opencode.${field}`,
    )
  }
  assertEqual(
    withAccounts.providers.opencode.accountsRoot,
    undefined,
    'a global root does not become a per-provider route override',
  )
}

// --- 3. Invalid overrides are refused --------------------------------------
assertThrows(
  () => normalizeConfig({ providers: routes(), accountsFile: '' }),
  /accountsFile/,
  'an empty accountsFile is refused',
)
assertThrows(
  () => normalizeConfig({ providers: routes(), accountsFile: join('..', '..', 'accounts.json') }),
  /accountsFile/,
  'an accountsFile with .. segments is refused',
)
assertThrows(
  () => normalizeConfig({ providers: routes(), accountsFile: join(unlistedRoot, 'accounts.json') }),
  /accountsFile/,
  'an accountsFile outside the profile and explicit roots is refused',
)
assertThrows(
  () => normalizeConfig({ providers: routes(), accountsRoot: 'relative-accounts' }),
  /accountsRoot/,
  'a relative root is refused',
)
assertThrows(
  () => normalizeConfig({ providers: routes(), accountsRoot: join('..', 'accounts') }),
  /accountsRoot/,
  'a root with .. segments is refused',
)
assertThrows(
  () => normalizeConfig({ providers: routes(), accountsRoot: filesystemRoot }),
  /accountsRoot/,
  'a filesystem root is refused',
)
assertThrows(
  () => normalizeConfig({
    providers: routes({ codex: { bin: process.execPath, accountsRoot: unlistedRoot } }),
    opencode: false,
  }),
  /codex\.accountsRoot/,
  'a provider root outside the profile and explicit roots is refused',
)

// A provider root inside the profile is trusted even without a global root.
{
  const insideProfile = join(profileRoot, `.dsh-wp05-inside-${process.pid}`)
  const normalized = normalizeConfig({
    providers: routes({ codex: { bin: process.execPath, accountsRoot: insideProfile } }),
    opencode: false,
    accountsFile,
  })
  assertEqual(normalized.accountsRootsByProvider.codex, insideProfile, 'a profile-contained provider root is allowed')
}

// --- 4. Applying the plugin creates no registry, probe or install ----------
{
  const ctx = createContext()
  apply(ctx, {
    cwd: scratch,
    usageFile: join(scratch, 'usage.json'),
    accountsFile,
    accountsRoot: explicitRoot,
    providers: routes(),
  })
  assertEqual(existsSync(accountsFile), false, 'apply does not create the registry file')
  assertEqual(existsSync(scratch), false, 'apply does not create the registry directory')
  await ctx.dispose()
  assertEqual(existsSync(accountsFile), false, 'disposal does not create the registry file')
}

// --- 5. The composition seam stays lazy ------------------------------------
{
  const calls = { registry: 0, locks: 0, manager: 0, actions: 0, api: 0, transport: 0 }
  const disposed = []
  let registryLocks
  let managerLocks
  let actionsLocks
  let apiLocks
  const injectedLocks = {
    acquire() {},
    release() {},
    withLock() {},
    acquireStoreUse() {},
    withStoreMutation() {},
    withRegistryWrite() {},
    dispose() { disposed.push('locks') },
  }
  const transport = {
    runCapture() { calls.transport += 1 },
    rpc() { calls.transport += 1 },
    fetch() { calls.transport += 1 },
  }
  const wiring = wireAccounts({
    normalized: { accountsFile, accountsRoots: [explicitRoot] },
    transport,
    factories: {
      locks() {
        calls.locks += 1
        return injectedLocks
      },
      registry(options) {
        calls.registry += 1
        registryLocks = options.locks
        assertEqual(options.file, accountsFile, 'the lazy registry receives accountsFile')
        assertEqual(
          options.lockRoot,
          join(dirname(accountsFile), '.llm-cli-locks'),
          'the registry receives the shared lock root',
        )
        return { list() { return [] } }
      },
      manager(input) {
        calls.manager += 1
        managerLocks = input.locks
        assertEqual(input.transport, transport, 'the manager receives the injected transport')
        assertEqual(input.accountsFile, accountsFile, 'the manager receives the normalized file')
        assertEqual(input.accountsRoots, [explicitRoot], 'the manager receives the trusted roots')
        return { name: 'manager', dispose() { disposed.push('manager') } }
      },
      actions(input) {
        calls.actions += 1
        actionsLocks = input.locks
        return { name: 'actions', dispose() { disposed.push('actions') } }
      },
      api(input) {
        calls.api += 1
        apiLocks = input.locks
        return { name: 'api', dispose() { disposed.push('api') } }
      },
    },
  })

  assertEqual(
    calls,
    { registry: 0, locks: 0, manager: 0, actions: 0, api: 0, transport: 0 },
    'wireAccounts constructs nothing and probes nothing',
  )
  assertEqual(wiring.manager, undefined, 'no manager exists before the first request')
  assertEqual(wiring.actions, undefined, 'no actions exist before the first request')
  assertEqual(wiring.api, undefined, 'no API exists before the first request')
  assertEqual(wiring.locks, undefined, 'no lock domain exists before the first request')

  const manager = await wiring.getManager()
  assertEqual(manager.name, 'manager', 'the manager is constructed on demand')
  assertEqual(wiring.manager, manager, 'the lazy getter exposes the constructed manager')
  assertEqual(calls.registry, 1, 'the registry is constructed once')
  assertEqual(calls.manager, 1, 'the manager is constructed once')
  assertEqual(calls.locks, 0, 'the shared lock domain is not created until a lease is needed')
  assertEqual(calls.actions, 0, 'actions stay lazy')
  assertEqual(calls.api, 0, 'the API stays lazy')

  const actions = await wiring.getActions()
  const api = await wiring.getApi()
  assertEqual(actions.name, 'actions', 'actions construct on demand')
  assertEqual(api.name, 'api', 'the API constructs on demand')
  assertEqual(calls.transport, 0, 'the seam itself never uses the transport')

  // Every component receives the same lock proxy; forcing the domain creates
  // exactly one underlying `createStoreLocks` instance.
  assert(registryLocks !== undefined, 'the registry receives a lock domain')
  assertEqual(managerLocks, registryLocks, 'the manager shares the registry lock domain')
  assertEqual(actionsLocks, registryLocks, 'actions share the registry lock domain')
  assertEqual(apiLocks, registryLocks, 'the API shares the registry lock domain')
  assertEqual(wiring.getLocks(), injectedLocks, 'the shared domain is created once')
  assertEqual(calls.locks, 1, 'one underlying lock instance is created')

  await wiring.dispose()
  assertEqual(disposed, ['api', 'actions', 'manager', 'locks'], 'dispose releases constructed parts once, in reverse')
  await wiring.dispose()
  assertEqual(disposed, ['api', 'actions', 'manager', 'locks'], 'dispose is idempotent')
}

// --- 6. The default registry is lazy and read-only when the file is absent --
{
  const wiring = wireAccounts({ normalized: { accountsFile } })
  assertEqual(existsSync(accountsFile), false, 'no registry file exists before use')
  const registry = wiring.getRegistry()
  assert(registry !== undefined, 'the default registry is constructed locally')
  assertEqual(existsSync(accountsFile), false, 'constructing the registry writes nothing')
  assertEqual(registry.list().length, 0, 'a missing registry reads as empty')
  assertEqual(existsSync(accountsFile), false, 'reading a missing registry writes nothing')
  await wiring.dispose()
}

// --- 7. Registry writes and store leases share one lock root ----------------
{
  const lockScratch = mkdtempSync(join(profileRoot, '.dsh-wp05-locks-'))
  const file = join(lockScratch, 'accounts.json')
  const lockRoot = join(lockScratch, '.llm-cli-locks')
  const wiring = wireAccounts({ normalized: { accountsFile: file, accountsRoots: [lockScratch] } })
  const registry = wiring.getRegistry()

  // A registry mutation goes through the injected shared `createStoreLocks`
  // instance and its `withRegistryWrite` file lease.
  await registry.reset()
  assertEqual(existsSync(file), true, 'the registry write created the registry file')
  assertEqual(existsSync(lockRoot), true, 'the registry write created the shared lock root')

  const scope = 'wp05-shared-scope'
  const release = await wiring.getLocks().acquireStoreUse(scope)
  await release()

  const canonicalFile = process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file)
  const fileKey = `file:${sha256(canonicalFile)}`
  const storeKey = `store:${scope}`
  assertEqual(
    existsSync(lockDirFor(lockRoot, fileKey)),
    true,
    'the registry file lease lives under the shared lock root',
  )
  assertEqual(
    existsSync(lockDirFor(lockRoot, storeKey)),
    true,
    'the account-store lease lives under the same shared lock root',
  )
  assertEqual(
    wiring.lockRoot,
    lockRoot,
    'the seam reports the single lock root the components use',
  )

  await wiring.dispose()
  rmSync(lockScratch, { recursive: true, force: true })
}

// --- 8. Packaging already includes the accounts directory -------------------
{
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const packaged = manifest.files.filter((entry) => entry === 'src/accounts')
  assertEqual(packaged.length, 1, 'src/accounts is packaged exactly once')
  assert(existsSync(join(root, 'src/accounts/wiring.js')), 'the wiring module is inside the packaged directory')
}

console.log('ok  accounts-config.test')
