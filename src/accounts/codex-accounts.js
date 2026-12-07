/**
 * Read-only Codex account adapter.
 *
 * Codex has no multi-account store: one credential belongs to one `CODEX_HOME`.
 * This adapter therefore lists one row per registry binding (plus the host
 * default), probes each with `codex login status`, and reads display-only
 * identity through a bounded `codex app-server` process started on the *same*
 * effective home (WP08 `accountPaths`). It never reads or writes `auth.json`,
 * never touches the OS keyring, and never returns raw CLI output or credential
 * material.
 *
 * The status `runCapture` uses the same signature as the host's existing
 * helper: `(route, args, { env, signal, timeoutMs })` resolving to
 * `{ code, stdout, stderr }`. Passing `signal` is what lets the runner kill the
 * child process on cancellation. Identity uses WP13's bounded JSON-lines RPC;
 * an injected `accountRead(home, options)` is still accepted for tests/hosts
 * that already own the app-server.
 */
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { projectAccountView, redactAccountText } from './adapter.js'
import { accountPaths } from './paths.js'
import { createRpc } from './transport.js'
import {
  AccountError,
  ERROR_CODES,
  STATUS_TIMEOUT_MS,
} from './types.js'

export const CODEX_PROVIDER = 'codex'
export const CODEX_DEFAULT_ACCOUNT_ID = 'codex:default'
export const CODEX_STATUS_ARGS = Object.freeze(['login', 'status'])
export const CODEX_APP_SERVER_ARGS = Object.freeze(['app-server', '--listen', 'stdio://'])
export const CODEX_ACCOUNT_METHODS = Object.freeze(['initialize', 'account/read'])

// Codex 0.172.0's ClientInfo.version is required (no serde default), so this
// fallback must always carry a non-empty value. It is only a protocol-valid
// placeholder: WP31 must pass the actual host/plugin version via `clientInfo`.
const DEFAULT_CLIENT_INFO = Object.freeze({ name: 'dsh-llm-cli', version: '0.0.0' })

const DEFAULT_LABEL = 'Host default'
const MAX_STATUS_OUTPUT = 64 * 1024
const READ_ONLY_REASON = 'Codex account changes are not supported by this read-only adapter'

const CAPABILITIES = Object.freeze({
  list: true,
  status: true,
  add: false,
  use: false,
  remove: false,
  reAuth: false,
  deleteData: false,
  identity: true,
  quota: false,
  binding: 'home',
  activeScope: 'spawn',
})

const ANSI_PATTERN = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]/g

function notSupported(operation) {
  return {
    status: 'error',
    error: {
      code: ERROR_CODES.NOT_SUPPORTED,
      message: `${operation} is not supported by the read-only Codex account adapter`,
    },
  }
}

function pathApiFor(platform) {
  return platform === 'win32' ? win32 : posix
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Build a child environment without mutating the caller's base map. Windows
 * environment names are case-insensitive, so both `CODEX_HOME` and a stray
 * `codex_home` are removed before a binding sets its own value.
 */
function childEnvFor(baseEnv, platform, binding) {
  const env = { ...baseEnv }
  if (platform === 'win32') {
    for (const name of Object.keys(env)) {
      if (name.toUpperCase() === 'CODEX_HOME') delete env[name]
    }
  } else {
    delete env.CODEX_HOME
  }
  if (binding?.kind === 'codexHome') env.CODEX_HOME = binding.codexHome
  return env
}

/**
 * Accept either a profile root (`~`) or the Codex home itself (`~/.codex`).
 * When the caller names the Codex home, remember the exact spelling so the
 * default path keeps the caller's case instead of the platform default name.
 */
function homeContext(home, api, platform) {
  if (typeof home !== 'string' || home.trim() === '') {
    return { homeDir: undefined, codexHome: undefined }
  }
  const value = home.trim()
  const basename = api.basename(value)
  const isCodexHome = platform === 'win32'
    ? basename.toLowerCase() === '.codex'
    : basename === '.codex'
  if (!isCodexHome) return { homeDir: value, codexHome: undefined }
  return { homeDir: api.dirname(value), codexHome: value }
}

/** Canonical comparison key: normalized, no trailing separator, case-folded on Windows. */
function pathKey(value, api, platform) {
  let text = api.normalize(value)
  const root = api.parse(text).root
  while (text.length > root.length && (text.endsWith('/') || text.endsWith('\\'))) {
    text = text.slice(0, -1)
  }
  return platform === 'win32' ? text.toLowerCase() : text
}

/**
 * When the caller supplies a trusted profile root, it is the default-user root
 * instead of whatever `USERPROFILE`/`HOME` happens to be in the base env. The
 * base env itself is never mutated; this copy is only used to resolve paths.
 */
function resolutionEnv(baseEnv, platform, hasHomeDir) {
  if (!hasHomeDir) return baseEnv
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    const upper = key.toUpperCase()
    const isUserRoot = platform === 'win32'
      ? upper === 'USERPROFILE' || upper === 'HOME'
      : key === 'HOME' || key === 'USERPROFILE'
    if (isUserRoot) continue
    env[key] = value
  }
  return env
}

/** Strip ANSI before matching so a coloured status line still parses. */
function normalizedOutput(stdout, stderr) {
  const combined = `${typeof stdout === 'string' ? stdout : ''}\n${typeof stderr === 'string' ? stderr : ''}`
  return combined.slice(0, MAX_STATUS_OUTPUT).replace(ANSI_PATTERN, '')
}

/**
 * Parse `codex login status` text. Exit code 1 is the documented not-signed-in
 * signal. Anything else must match one of the three known lines; otherwise the
 * adapter refuses to guess and reports `PARSE_CHANGED`.
 */
function parseLoginStatus(result) {
  if (!isPlainObject(result) || !Number.isInteger(result.code)) {
    return { code: ERROR_CODES.PARSE_CHANGED, status: 'unreadable', detail: 'Codex status output was not recognized' }
  }
  const text = normalizedOutput(result.stdout, result.stderr)
  const chatgpt = /Logged in using ChatGPT/i.test(text)
  const apiKey = /API key configured/i.test(text)
  const signedOut = /Not logged in/i.test(text)

  // Exit code and the documented signed-out line are authoritative. Do not run
  // speculative "policy" or "expired" text heuristics ahead of them: the CLI
  // documents exit 1 for an empty/credential-less home, and guessing broader
  // meanings from free text would turn a successful probe into a false status.
  if (result.code === 1) return { status: 'signed-out', authType: 'unknown', detail: 'Not logged in' }
  if (signedOut) return { status: 'signed-out', authType: 'unknown', detail: 'Not logged in' }

  if (result.code !== 0) {
    return { code: ERROR_CODES.AUTH_FAILED, status: 'unreadable', detail: 'Codex reported a credential error' }
  }

  if (chatgpt && apiKey) {
    return { code: ERROR_CODES.PARSE_CHANGED, status: 'unreadable', detail: 'Codex status output was not recognized' }
  }
  if (chatgpt) return { status: 'signed-in', authType: 'oauth', detail: 'Signed in with ChatGPT' }
  if (apiKey) return { status: 'api-key', authType: 'api_key', detail: 'API key configured' }

  return { code: ERROR_CODES.PARSE_CHANGED, status: 'unreadable', detail: 'Codex status output was not recognized' }
}

/** Identity is display-only: email, plan and workspace survive; user ids do not. */
function pickIdentity(value) {
  if (!isPlainObject(value)) return undefined
  const source = isPlainObject(value.account) ? value.account : value
  // An API key (and Bedrock/GCP credential) has no email/plan/workspace. Never
  // invent identity from a stray field in an unknown response.
  if (source.type === 'apiKey') return undefined
  const identity = {}
  if (typeof source.email === 'string' && source.email.trim() !== '') identity.email = source.email
  if (typeof source.planType === 'string' && source.planType.trim() !== '') identity.planType = source.planType
  if (typeof source.workspaceName === 'string' && source.workspaceName.trim() !== '') {
    identity.workspaceName = source.workspaceName
  }
  return Object.keys(identity).length > 0 ? identity : undefined
}

function rowsFrom(accounts) {
  if (Array.isArray(accounts)) return { rows: accounts }
  if (accounts && typeof accounts.list === 'function') {
    try {
      const rows = accounts.list(CODEX_PROVIDER)
      return Array.isArray(rows) ? { rows } : { rows: [], degraded: true }
    } catch {
      // A registry read failure must be visible on the result, not silently
      // reduced to the synthesized default row.
      return { rows: [], degraded: true }
    }
  }
  if (isPlainObject(accounts) && Array.isArray(accounts.accounts)) return { rows: accounts.accounts }
  return { rows: [] }
}

/** One row per physical codex home; the first registry row wins. */
function dedupeHomes(rows, api, platform) {
  const seen = new Set()
  const deduped = []
  for (const row of rows) {
    if (row?.binding?.kind === 'codexHome' && typeof row.binding.codexHome === 'string') {
      const normalized = api.normalize(row.binding.codexHome)
      const key = platform === 'win32' ? normalized.toLowerCase() : normalized
      if (seen.has(key)) continue
      seen.add(key)
    }
    deduped.push(row)
  }
  return deduped
}

function selectedIdFrom({ route, accounts, selection }) {
  if (typeof selection === 'string') return selection
  if (isPlainObject(selection) && typeof selection[CODEX_PROVIDER] === 'string') return selection[CODEX_PROVIDER]
  if (accounts && typeof accounts.selection === 'function') {
    try {
      return accounts.selection(CODEX_PROVIDER)
    } catch {
      return undefined
    }
  }
  if (isPlainObject(accounts) && isPlainObject(accounts.selection)) {
    const value = accounts.selection[CODEX_PROVIDER]
    if (typeof value === 'string') return value
  }
  if (typeof route?.selectedAccountId === 'string') return route.selectedAccountId
  if (typeof route?.accountId === 'string') return route.accountId
  return undefined
}

/**
 * Create a read-only Codex adapter on the S0 account contract.
 *
 * @param {{
 *   runCapture: (route: object, args: string[], options: object) => Promise<{code: number, stdout?: string, stderr?: string}>,
 *   readFile?: Function,
 *   accountRead?: (home: string, options?: {signal?: AbortSignal, timeoutMs?: number}) => Promise<object|undefined>,
 *   env?: Record<string, string|undefined>, base environment for probes
 *   platform?: string,
 *   home?: string, profile root (`~`) or the default Codex home (`~/.codex`)
 *   config?: object, trusted host config (`providers.codex.home`, ...)
 *   clientInfo?: {name: string, version: string}, app-server initialize client.
 *     Codex requires a non-empty version; the default `0.0.0` is a placeholder
 *     and WP31 must pass the actual host/plugin version.
 *   appServerArgs?: string[], default `app-server --listen stdio://`
 *   timeoutMs?: number,
 *   now?: () => number, epoch-millisecond clock for `checkedAt`
 * }} options
 *
 * `readFile` is accepted for factory symmetry only. The adapter never reads a
 * credential file (`auth.json`) or the OS keyring. Identity comes from the
 * injected optional `accountRead`, otherwise from a bounded app-server process
 * started on the effective home resolved by WP08 `accountPaths`.
 */
export function createCodexAccounts({
  runCapture,
  readFile,
  accountRead,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  config,
  clientInfo,
  appServerArgs = CODEX_APP_SERVER_ARGS,
  timeoutMs = STATUS_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  if (typeof runCapture !== 'function') throw new TypeError('createCodexAccounts requires runCapture')
  void readFile // Accepted for symmetry; auth-store reads are deliberately forbidden.
  if (!Array.isArray(appServerArgs) || appServerArgs.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('createCodexAccounts appServerArgs must be an array of strings')
  }

  const api = pathApiFor(platform)
  const baseEnv = isPlainObject(env) ? env : {}
  const limit = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : STATUS_TIMEOUT_MS
  const { homeDir, codexHome } = homeContext(home, api, platform)
  const resolveEnv = resolutionEnv(baseEnv, platform, Boolean(homeDir))
  const initializeClientInfo = isPlainObject(clientInfo)
    ? { ...clientInfo }
    : { ...DEFAULT_CLIENT_INFO }
  const appServerCommand = [...appServerArgs]
  /**
   * A projected row deliberately drops `binding`; keep the locator only in
   * memory so a row returned by `listAccounts` can be re-probed by
   * `statusAccount` without exposing a home path.
   */
  const accountByView = new WeakMap()

  function isManagedAccount(account) {
    return account?.binding?.kind === 'codexHome'
  }

  function isDefaultAccount(account) {
    return !account || account?.binding?.kind === 'default'
  }

  /**
   * Resolve the actual home a launch would use. A managed row binds its own
   * home; the synthesized default inherits route/config/ambient/home context.
   * This is the one place status and identity agree on the path.
   */
  function resolveCodexHome(account, route) {
    if (!isManagedAccount(account) && !isDefaultAccount(account)) {
      throw new AccountError(ERROR_CODES.INVALID_INPUT, 'Codex account binding is not supported')
    }
    const managed = isManagedAccount(account)
    const resolved = accountPaths({
      provider: CODEX_PROVIDER,
      account: managed ? account : null,
      mode: managed ? 'managed' : 'legacy',
      route,
      config,
      env: resolveEnv,
      platform,
      homeDir,
    })
    let effectiveHome = resolved.paths.home
    // Preserve the caller's exact spelling when they named the default Codex
    // home and no route/config/ambient selector overrode it. Paths remain
    // case-insensitively equal to what `accountPaths` returned.
    if (
      !managed &&
      codexHome !== undefined &&
      resolved.sources.home?.kind === 'default' &&
      pathKey(effectiveHome, api, platform) === pathKey(codexHome, api, platform)
    ) {
      effectiveHome = codexHome
    }
    return { home: effectiveHome, warnings: resolved.warnings }
  }

  /** Run one injected operation with a child signal and a hard wall clock. */
  async function withDeadline(start, callerSignal) {
    if (callerSignal?.aborted) {
      throw new AccountError(ERROR_CODES.CANCELLED, 'Codex status check was cancelled')
    }
    const controller = new AbortController()
    let timedOut = false
    let callerAborted = false
    let interruptReject
    const interrupt = new Promise((_, reject) => {
      interruptReject = reject
    })
    const onAbort = () => {
      callerAborted = true
      controller.abort()
      // A runner that ignores its child signal must not keep the call pending
      // until the deadline: cancellation rejects immediately.
      interruptReject(new AccountError(ERROR_CODES.CANCELLED, 'Codex status check was cancelled'))
    }
    callerSignal?.addEventListener('abort', onAbort, { once: true })

    let timer
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        reject(new AccountError(ERROR_CODES.TIMEOUT, 'Codex status check timed out'))
      }, limit)
    })

    const work = Promise.resolve().then(() => start(controller.signal))
    try {
      return await Promise.race([work, deadline, interrupt])
    } catch (error) {
      // Cancellation wins even when a timeout and an abort land together.
      if (callerAborted || callerSignal?.aborted) {
        throw new AccountError(ERROR_CODES.CANCELLED, 'Codex status check was cancelled')
      }
      if (error instanceof AccountError) throw error
      if (timedOut) throw new AccountError(ERROR_CODES.TIMEOUT, 'Codex status check timed out')
      throw new AccountError(ERROR_CODES.SPAWN_FAILED, 'Codex status check could not start')
    } finally {
      clearTimeout(timer)
      callerSignal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * One bounded app-server per home. The transport is newline-delimited
   * JSON-RPC and allowlists only the two read methods, so this path cannot
   * start a turn, read quota, or invoke an arbitrary method.
   */
  async function readIdentityOverTransport(homePath, route, options = {}) {
    const args = isPlainObject(route) && Array.isArray(route.appServerArgs)
      ? route.appServerArgs
      : appServerCommand
    const session = createRpc({
      route,
      args,
      env: childEnvFor(baseEnv, platform, { kind: 'codexHome', codexHome: homePath }),
      methods: CODEX_ACCOUNT_METHODS,
      timeoutMs: limit,
      platform,
    })
    try {
      await session.rpc('initialize', { clientInfo: initializeClientInfo }, {
        signal: options.signal,
        timeoutMs: limit,
      })
      return await session.rpc('account/read', { refreshToken: false }, {
        signal: options.signal,
        timeoutMs: limit,
      })
    } finally {
      await session.close()
    }
  }

  async function readIdentity(homePath, route, signal) {
    if (typeof homePath !== 'string' || homePath === '') return undefined
    const reader = typeof accountRead === 'function'
      ? (home, options) => accountRead(home, options)
      : (home, options) => readIdentityOverTransport(home, route, options)
    try {
      const value = await withDeadline(
        (childSignal) => reader(homePath, { signal: childSignal, timeoutMs: limit }),
        signal,
      )
      return pickIdentity(value)
    } catch (error) {
      if (error instanceof AccountError && error.code === ERROR_CODES.CANCELLED) throw error
      // Identity is optional display data. A failed app-server read must not
      // change the credential status of the row or hide other rows.
      return undefined
    }
  }

  async function probeAccount(account, route, signal) {
    let context
    try {
      context = resolveCodexHome(account, route)
    } catch (error) {
      return {
        status: 'unreadable',
        code: ERROR_CODES.INVALID_INPUT,
        detail: error instanceof AccountError ? error.message : 'Codex account paths could not be resolved',
        authType: account?.authType,
        pathWarnings: [],
      }
    }

    const probeEnv = childEnvFor(baseEnv, platform, { kind: 'codexHome', codexHome: context.home })
    let result
    try {
      result = await withDeadline(
        (childSignal) =>
          runCapture(route, [...CODEX_STATUS_ARGS], {
            env: probeEnv,
            signal: childSignal,
            timeoutMs: limit,
          }),
        signal,
      )
    } catch (error) {
      if (error instanceof AccountError && error.code === ERROR_CODES.CANCELLED) throw error
      const code = error instanceof AccountError ? error.code : ERROR_CODES.SPAWN_FAILED
      return {
        status: 'unreadable',
        code,
        detail: code === ERROR_CODES.TIMEOUT ? 'Codex status check timed out' : 'Codex status check could not start',
        authType: account?.authType,
        pathWarnings: context.warnings,
      }
    }

    const parsed = parseLoginStatus(result)
    const authType = parsed.authType ?? account?.authType ?? 'unknown'
    let identity
    // API-key credentials have no email/plan/workspace identity in Codex
    // (research §2), so an app-server account read is pointless for that row.
    // It also has no ChatGPT quota; this adapter advertises quota:false.
    if (parsed.status === 'signed-in') {
      identity = await readIdentity(context.home, route, signal)
    }
    return { ...parsed, authType, identity, pathWarnings: context.warnings }
  }

  function viewFor(account, probe, selected) {
    const merged = {
      ...account,
      provider: CODEX_PROVIDER,
      authType: probe.authType ?? account.authType ?? 'unknown',
      binding: account.binding,
    }
    return projectAccountView(merged, {
      selected,
      status: probe.status,
      statusDetail: probe.detail,
      identity: probe.identity,
      activeScope: 'spawn',
      inUseBySessions: 0,
      readOnlyReason: READ_ONLY_REASON,
    })
  }

  /**
   * List one row per registered Codex account plus the synthesized host
   * default. The returned `accounts` array contains only `AccountView` rows.
   *
   * @param {{route?: object, accounts?: object|Array<object>, signal?: AbortSignal, selection?: string|Record<string, string>}} [options]
   */
  async function listAccounts({ route, accounts, signal, selection } = {}) {
    const warnings = []
    const errors = []
    const source = rowsFrom(accounts)
    if (source.degraded) {
      errors.push({ code: ERROR_CODES.REGISTRY_DEGRADED })
      warnings.push(redactAccountText(`${ERROR_CODES.REGISTRY_DEGRADED}: registry account rows could not be read`))
    }

    const registered = dedupeHomes(
      source.rows
        .filter((row) => row && row.provider === CODEX_PROVIDER)
        .map((row) => ({ ...row, binding: row.binding && { ...row.binding } })),
      api,
      platform,
    )

    if (!registered.some((row) => row.id === CODEX_DEFAULT_ACCOUNT_ID)) {
      registered.unshift({
        id: CODEX_DEFAULT_ACCOUNT_ID,
        provider: CODEX_PROVIDER,
        label: DEFAULT_LABEL,
        binding: { kind: 'default' },
        authType: 'unknown',
        createdAt: 0,
        updatedAt: 0,
        lastUsedAt: null,
        source: 'discovered',
      })
    }

    const selectedId = selectedIdFrom({ route, accounts, selection })
    const pathWarningKeys = new Set()
    const results = await Promise.all(
      registered.map(async (account) => {
        const probe = await probeAccount(account, route, signal)
        for (const warning of probe.pathWarnings ?? []) {
          const key = `${warning.code}:${warning.message}`
          if (pathWarningKeys.has(key)) continue
          pathWarningKeys.add(key)
          warnings.push(redactAccountText(`${warning.code}: ${warning.message}`))
        }
        if (probe.code) {
          errors.push({ id: account.id, code: probe.code })
          warnings.push(redactAccountText(`${probe.code}: ${probe.detail}`))
        }
        const view = viewFor(account, probe, account.id === selectedId)
        if (!view) {
          warnings.push(redactAccountText(`${ERROR_CODES.INVALID_INPUT}: account row could not be projected`))
          return undefined
        }
        accountByView.set(view, account)
        return view
      }),
    )

    if (signal?.aborted) throw new AccountError(ERROR_CODES.CANCELLED, 'Codex status check was cancelled')

    const projected = results.filter(Boolean)
    return {
      provider: CODEX_PROVIDER,
      status: projected.length > 0 ? 'ok' : 'empty',
      accounts: projected,
      warnings,
      errors,
      ...(source.degraded ? { degraded: true } : {}),
      checkedAt: now(),
    }
  }

  /** Accept both the documented options object and a bare account row. */
  function statusOptions(input) {
    if (!isPlainObject(input)) return {}
    if (
      Object.hasOwn(input, 'route') ||
      Object.hasOwn(input, 'account') ||
      Object.hasOwn(input, 'accountId')
    ) {
      return input
    }
    if (Object.hasOwn(input, 'id') || Object.hasOwn(input, 'provider') || Object.hasOwn(input, 'binding')) {
      return { account: input }
    }
    return input
  }

  /**
   * Probe one account and return its projected row. Account problems are
   * reported as an `unreadable` row with a code; caller cancellation rejects.
   *
   * @param {{route?: object, account?: object, signal?: AbortSignal, selected?: boolean}} [options]
   */
  async function statusAccount(input = {}, extra = {}) {
    const args = statusOptions(input)
    const route = args.route
    const account = args.account
    const signal = args.signal
    const selected = Object.hasOwn(args, 'selected') ? args.selected : extra?.selected
    const checkedAt = now()
    if (!isPlainObject(account) || account.provider !== CODEX_PROVIDER) {
      return {
        status: 'unknown',
        code: ERROR_CODES.INVALID_INPUT,
        detail: 'Codex account row is invalid',
        checkedAt,
      }
    }
    // A row returned by `listAccounts` is an `AccountView` without a binding;
    // its in-memory locator lets this call re-probe the same home.
    const resolved = accountByView.get(account) ?? account
    let probe
    try {
      probe = await probeAccount(resolved, route, signal)
    } catch (error) {
      if (error instanceof AccountError && error.code === ERROR_CODES.CANCELLED) throw error
      probe = {
        status: 'unreadable',
        code: error instanceof AccountError ? error.code : ERROR_CODES.SPAWN_FAILED,
        detail: 'Codex status check failed',
        authType: resolved.authType,
      }
    }
    // Preserve the listed row's selection when the caller does not override it.
    const isSelected = selected === undefined ? account.selected === true : selected === true
    const view = viewFor(resolved, probe, isSelected)
    if (view) accountByView.set(view, resolved)
    return {
      status: probe.status,
      ...(probe.code ? { code: probe.code } : {}),
      detail: probe.detail,
      checkedAt,
      ...(view ? { account: view } : {}),
    }
  }

  return {
    provider: CODEX_PROVIDER,
    capabilities: CAPABILITIES,
    listAccounts,
    statusAccount,
    addAccount: async () => notSupported('add'),
    useAccount: async () => notSupported('use'),
    removeAccount: async () => notSupported('remove'),
    reAuthAccount: async () => notSupported('re-auth'),
    deleteAccountData: async () => notSupported('delete data'),
  }
}
