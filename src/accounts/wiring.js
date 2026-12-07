/**
 * WP05 accounts composition seam.
 *
 * `wireAccounts` is the one place the host composes the account registry,
 * manager, mutation service and HTTP API. It deliberately does no work when the
 * plugin is applied:
 *
 * - no registry file is created or read;
 * - no adapter, lock, cache or pending manager is constructed;
 * - no CLI is probed, spawned or installed;
 * - the injected transport is never called.
 *
 * Every component is built on first request and then reused. The caller may
 * inject factories (`factories.registry`, `.locks`, `.manager`, `.actions`,
 * `.api`) so a host integration or a test can own construction. Without an
 * injected factory the matching module is imported lazily. One shared
 * `createStoreLocks` domain is created on first lease and passed to the
 * registry, manager, actions and API. This module never imports `index.js`, so
 * there is no composition cycle.
 *
 * The normalized host config is passed through unchanged. `accountsFile` and
 * `accountsRoots` are also exposed as explicit manager inputs because they are
 * the only filesystem values the account slice is allowed to use.
 *
 * Nothing here logs account data: there is no account data at apply time.
 */
import { dirname, join } from 'node:path'
import { createStoreLocks } from './locks.js'
import { createAccountRegistry, defaultAccountRegistryFile } from './registry.js'
import { AccountError, ERROR_CODES } from './types.js'

const COMPONENTS = Object.freeze(['registry', 'manager', 'actions', 'api'])

function unavailable(component) {
  return new AccountError(
    ERROR_CODES.NOT_SUPPORTED,
    `accounts ${component} composition is not available`,
  )
}

function disposeValue(value) {
  try {
    const result = typeof value?.dispose === 'function' ? value.dispose() : undefined
    return result && typeof result.then === 'function' ? result : Promise.resolve()
  } catch (error) {
    return Promise.reject(error)
  }
}

/**
 * Lazily import a default component. The literal specifiers keep bundlers from
 * following a module that is intentionally absent in this work package; the
 * import only runs when a caller actually asks for that component.
 */
function importComponent(component) {
  switch (component) {
    case 'manager':
      return import('./manager.js')
    case 'actions':
      return import('./manager-actions.js')
    case 'api':
      return import('./api.js')
    default:
      return Promise.reject(unavailable(component))
  }
}

function factoryFromModule(component, module) {
  switch (component) {
    case 'manager':
      return module.createAccountsManager
    case 'actions':
      return module.createAccountActions
    case 'api':
      return module.registerAccountsApi ?? module.createAccountsApi
    default:
      return undefined
  }
}

/**
 * @param {{
 *   normalized?: object,
 *   setup?: object,
 *   signIn?: object,
 *   adapter?: object,
 *   transport?: object,
 *   logger?: {info?: Function, warn?: Function},
 *   platform?: string,
 *   now?: () => number,
 *   factories?: {
 *     registry?: Function,
 *     locks?: Function,
 *     manager?: Function,
 *     actions?: Function,
 *     api?: Function,
 *   },
 * }} [input]
 */
export function wireAccounts(input = {}) {
  const normalized = input.normalized && typeof input.normalized === 'object' ? input.normalized : {}
  const factories = input.factories && typeof input.factories === 'object' ? input.factories : {}
  const platform = input.platform ?? process.platform
  const now = typeof input.now === 'function' ? input.now : Date.now
  const accountsFile =
    typeof normalized.accountsFile === 'string' && normalized.accountsFile !== ''
      ? normalized.accountsFile
      : typeof normalized.accounts?.file === 'string' && normalized.accounts.file !== ''
        ? normalized.accounts.file
        : defaultAccountRegistryFile()
  const accountsRoots = Array.isArray(normalized.accountsRoots)
    ? [...normalized.accountsRoots]
    : Array.isArray(normalized.accounts?.roots)
      ? [...normalized.accounts.roots]
      : []
  const accountsRootsByProvider =
    normalized.accountsRootsByProvider && typeof normalized.accountsRootsByProvider === 'object'
      ? { ...normalized.accountsRootsByProvider }
      : normalized.accounts?.rootsByProvider && typeof normalized.accounts.rootsByProvider === 'object'
        ? { ...normalized.accounts.rootsByProvider }
        : {}
  const lockRoot =
    typeof input.lockRoot === 'string' && input.lockRoot !== ''
      ? input.lockRoot
      : typeof normalized.accountsLockRoot === 'string' && normalized.accountsLockRoot !== ''
        ? normalized.accountsLockRoot
        : join(dirname(accountsFile), '.llm-cli-locks')

  const state = {
    disposed: false,
    disposePromise: undefined,
    registry: undefined,
  }
  let locksInstance
  function getLocks() {
    if (state.disposed) throw unavailable('locks')
    if (locksInstance !== undefined) return locksInstance
    const factory = factories.locks
    locksInstance = typeof factory === 'function'
      ? factory({ lockRoot, platform, now, logger: input.logger })
      : createStoreLocks({ lockRoot, platform, now, logger: input.logger })
    if (locksInstance === undefined || locksInstance === null) throw unavailable('locks')
    return locksInstance
  }

  // Components receive one shared lock domain. The proxy defers the first
  // mkdir until a lease is actually acquired, so composing the slice still
  // writes nothing; every later call resolves the same instance.
  const locks = {
    acquire(...args) { return getLocks().acquire(...args) },
    release(...args) { return getLocks().release(...args) },
    withLock(...args) { return getLocks().withLock(...args) },
    acquireStoreUse(...args) { return getLocks().acquireStoreUse(...args) },
    withStoreMutation(...args) { return getLocks().withStoreMutation(...args) },
    withRegistryWrite(...args) { return getLocks().withRegistryWrite(...args) },
    dispose(...args) { return getLocks().dispose(...args) },
  }

  /** @type {Record<string, object|undefined>} */
  const built = {}
  /** @type {Record<string, Promise<object>|undefined>} */
  const pending = {}

  const registryOptions = () => ({
    file: accountsFile,
    accountsRoots,
    profileRoot: normalized.accountsProfileRoot ?? normalized.profileRoot,
    platform,
    now,
    logger: input.logger,
    locks,
    lockRoot,
  })

  function getRegistry() {
    if (state.disposed) throw unavailable('registry')
    if (state.registry !== undefined) return state.registry
    const factory = factories.registry
    state.registry =
      typeof factory === 'function'
        ? factory(registryOptions())
        : createAccountRegistry(registryOptions())
    return state.registry
  }

  function componentInput(component) {
    const base = {
      config: normalized,
      normalized,
      accountsFile,
      accountsRoots,
      accountsRootsByProvider,
      setup: input.setup,
      signIn: input.signIn,
      adapter: input.adapter,
      transport: input.transport,
      locks,
      lockRoot,
      logger: input.logger,
      platform,
      now,
      getManager,
      getActions,
      getApi,
    }
    if (component === 'manager') return { ...base, registry: getRegistry() }
    if (component === 'actions') return { ...base, manager: built.manager, registry: getRegistry() }
    return {
      ...base,
      manager: built.manager,
      actions: built.actions,
      registry: getRegistry(),
    }
  }

  async function construct(component) {
    if (state.disposed) throw unavailable(component)
    if (built[component] !== undefined) return built[component]
    if (pending[component] !== undefined) return pending[component]
    const creation = (async () => {
      let factory = factories[component]
      if (typeof factory !== 'function') {
        let module
        try {
          module = await importComponent(component)
        } catch (error) {
          if (error?.code === 'ERR_MODULE_NOT_FOUND') throw unavailable(component)
          throw error
        }
        factory = factoryFromModule(component, module)
      }
      if (typeof factory !== 'function') throw unavailable(component)
      const value = await factory(componentInput(component))
      if (value === undefined || value === null) throw unavailable(component)
      if (state.disposed) {
        await disposeValue(value).catch(() => {})
        throw unavailable(component)
      }
      built[component] = value
      return value
    })()
    pending[component] = creation
    try {
      return await creation
    } finally {
      if (pending[component] === creation) delete pending[component]
    }
  }

  async function getManager() {
    return construct('manager')
  }

  async function getActions() {
    if (built.manager === undefined) await getManager()
    return construct('actions')
  }

  async function getApi() {
    if (built.manager === undefined) await getManager()
    return construct('api')
  }

  function dispose() {
    if (state.disposePromise !== undefined) return state.disposePromise
    state.disposed = true
    state.disposePromise = (async () => {
      await Promise.allSettled(Object.values(pending))
      const values = COMPONENTS
        .map((component) => built[component])
        .filter((value) => value !== undefined)
      for (let index = values.length - 1; index >= 0; index -= 1) {
        await disposeValue(values[index]).catch(() => {})
      }
      if (locksInstance !== undefined) {
        await disposeValue(locksInstance).catch(() => {})
      }
      built.api = undefined
      built.actions = undefined
      built.manager = undefined
      state.registry = undefined
      locksInstance = undefined
    })()
    return state.disposePromise
  }

  const wiring = {
    get registry() { return state.registry },
    get manager() { return built.manager },
    get actions() { return built.actions },
    get api() { return built.api },
    get locks() { return locksInstance },
    get lockRoot() { return lockRoot },
    getRegistry,
    getLocks,
    getManager,
    getActions,
    getApi,
    dispose,
  }
  return wiring
}
