/**
 * Read-only Codex account adapter.
 *
 * Codex has no multi-account store: one credential belongs to one `CODEX_HOME`.
 * This adapter therefore lists one row per registry binding (plus the host
 * default), probes each with `codex login status`, and optionally asks an
 * injected `accountRead(home)` for display-only identity. It never reads or
 * writes `auth.json`, never touches the OS keyring, and never returns raw CLI
 * output or credential material.
 *
 * The injected `runCapture` uses the same signature as the host's existing
 * helper: `(route, args, { env, signal, timeoutMs })` resolving to
 * `{ code, stdout, stderr }`. Passing `signal` is what lets the runner kill the
 * child process on cancellation.
 */
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { projectAccountView, redactAccountText } from './adapter.js'
import {
  AccountError,
  ERROR_CODES,
  STATUS_TIMEOUT_MS,
} from './types.js'

export const CODEX_PROVIDER = 'codex'
export const CODEX_DEFAULT_ACCOUNT_ID = 'codex:default'
export const CODEX_STATUS_ARGS = Object.freeze(['login', 'status'])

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

function validateBinding(binding, api) {
  if (!isPlainObject(binding)) return 'Codex account binding is invalid'
  if (binding.kind === 'default') return null
  if (binding.kind !== 'codexHome') return 'Codex account binding is not supported'
  const value = binding.codexHome
  if (typeof value !== 'string' || value.trim() === '' || !api.isAbsolute(value)) {
    return 'Codex home path must be absolute'
  }
  return null
}

function resolveDefaultHome(home, api) {
  if (typeof home !== 'string' || home.trim() === '') return undefined
  const value = home.trim()
  // Accept either a profile root (`~`) or the Codex home itself (`~/.codex`).
  return api.basename(value) === '.codex' ? value : api.join(value, '.codex')
}

function safeTimestamp() {
  return new Date().toISOString()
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
  const policy = /(?:forced[_ ]login|workspace[^.]*not (?:allowed|permitted)|policy[^.]*block|login method[^.]*required)/i.test(text)
  const expired = /\b(?:session|token|credential)s?\s+(?:has\s+)?expired\b/i.test(text)

  if (policy && result.code !== 0) {
    return { code: ERROR_CODES.POLICY_BLOCKED, status: 'policy-blocked', detail: 'Codex sign-in is blocked by policy' }
  }

  if (result.code === 1) {
    // A non-zero "not signed in" probe is authoritative. A line claiming a
    // login at the same time is contradictory, so fail closed instead of
    // pairing a row with an impossible status.
    if (chatgpt || apiKey) {
      return { code: ERROR_CODES.PARSE_CHANGED, status: 'unreadable', detail: 'Codex status output was not recognized' }
    }
    return { status: 'signed-out', authType: 'unknown', detail: 'Not logged in' }
  }

  if (result.code !== 0) {
    if (signedOut) return { status: 'signed-out', authType: 'unknown', detail: 'Not logged in' }
    if (policy) return { code: ERROR_CODES.POLICY_BLOCKED, status: 'policy-blocked', detail: 'Codex sign-in is blocked by policy' }
    return { code: ERROR_CODES.AUTH_FAILED, status: 'unreadable', detail: 'Codex reported a credential error' }
  }

  if (chatgpt && apiKey) {
    return { code: ERROR_CODES.PARSE_CHANGED, status: 'unreadable', detail: 'Codex status output was not recognized' }
  }
  if (chatgpt) return { status: 'signed-in', authType: 'oauth', detail: 'Signed in with ChatGPT' }
  if (apiKey) return { status: 'api-key', authType: 'api_key', detail: 'API key configured' }
  if (expired) return { status: 'expired', authType: 'oauth', detail: 'Codex credential expired' }
  if (signedOut) return { status: 'signed-out', authType: 'unknown', detail: 'Not logged in' }

  return { code: ERROR_CODES.PARSE_CHANGED, status: 'unreadable', detail: 'Codex status output was not recognized' }
}

/** Identity is display-only: email, plan and workspace survive; user ids do not. */
function pickIdentity(value) {
  if (!isPlainObject(value)) return undefined
  const source = isPlainObject(value.account) ? value.account : value
  const identity = {}
  if (typeof source.email === 'string' && source.email.trim() !== '') identity.email = source.email
  if (typeof source.planType === 'string' && source.planType.trim() !== '') identity.planType = source.planType
  if (typeof source.workspaceName === 'string' && source.workspaceName.trim() !== '') {
    identity.workspaceName = source.workspaceName
  }
  return Object.keys(identity).length > 0 ? identity : undefined
}

function rowsFrom(accounts) {
  if (Array.isArray(accounts)) return accounts
  if (accounts && typeof accounts.list === 'function') {
    try {
      return accounts.list(CODEX_PROVIDER)
    } catch {
      return []
    }
  }
  if (isPlainObject(accounts) && Array.isArray(accounts.accounts)) return accounts.accounts
  return []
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
 *   timeoutMs?: number,
 * }} options
 *
 * `readFile` is accepted for factory symmetry only. The adapter never reads a
 * credential file (`auth.json`) or the OS keyring; identity comes solely from
 * the injected, optional `accountRead`.
 */
export function createCodexAccounts({
  runCapture,
  readFile,
  accountRead,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  timeoutMs = STATUS_TIMEOUT_MS,
} = {}) {
  if (typeof runCapture !== 'function') throw new TypeError('createCodexAccounts requires runCapture')
  void readFile // Accepted for symmetry; auth-store reads are deliberately forbidden.

  const api = pathApiFor(platform)
  const baseEnv = isPlainObject(env) ? env : {}
  const limit = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : STATUS_TIMEOUT_MS
  const defaultHome = resolveDefaultHome(home, api)

  /** Run one injected operation with a child signal and a hard wall clock. */
  async function withDeadline(start, callerSignal) {
    if (callerSignal?.aborted) {
      throw new AccountError(ERROR_CODES.CANCELLED, 'Codex status check was cancelled')
    }
    const controller = new AbortController()
    let timedOut = false
    let callerAborted = false
    const onAbort = () => {
      callerAborted = true
      controller.abort()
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
      return await Promise.race([work, deadline])
    } catch (error) {
      if (error instanceof AccountError) throw error
      if (callerAborted || callerSignal?.aborted) {
        throw new AccountError(ERROR_CODES.CANCELLED, 'Codex status check was cancelled')
      }
      if (timedOut) throw new AccountError(ERROR_CODES.TIMEOUT, 'Codex status check timed out')
      throw new AccountError(ERROR_CODES.SPAWN_FAILED, 'Codex status check could not start')
    } finally {
      clearTimeout(timer)
      callerSignal?.removeEventListener('abort', onAbort)
    }
  }

  async function readIdentity(homePath, signal) {
    if (typeof accountRead !== 'function' || typeof homePath !== 'string' || homePath === '') return undefined
    try {
      const value = await withDeadline(
        (childSignal) => accountRead(homePath, { signal: childSignal, timeoutMs: limit }),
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
    const bindingError = validateBinding(account?.binding, api)
    if (bindingError) {
      return { status: 'unreadable', code: ERROR_CODES.INVALID_INPUT, detail: bindingError, authType: account?.authType }
    }

    const probeEnv = childEnvFor(baseEnv, platform, account.binding)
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
      }
    }

    const parsed = parseLoginStatus(result)
    const authType = parsed.authType ?? account?.authType ?? 'unknown'
    let identity
    if (parsed.status === 'signed-in' || parsed.status === 'api-key') {
      const homePath = account.binding.kind === 'codexHome' ? account.binding.codexHome : defaultHome
      identity = await readIdentity(homePath, signal)
    }
    return { ...parsed, authType, identity }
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
    const registered = rowsFrom(accounts)
      .filter((row) => row && row.provider === CODEX_PROVIDER)
      .map((row) => ({ ...row, binding: row.binding && { ...row.binding } }))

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
    const warnings = []
    const errors = []
    const results = await Promise.all(
      registered.map(async (account) => {
        const probe = await probeAccount(account, route, signal)
        if (probe.code) {
          errors.push({ id: account.id, code: probe.code })
          warnings.push(redactAccountText(`${probe.code}: ${probe.detail}`))
        }
        const view = viewFor(account, probe, account.id === selectedId)
        if (!view) {
          warnings.push(redactAccountText(`${ERROR_CODES.INVALID_INPUT}: account row could not be projected`))
          return undefined
        }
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
      checkedAt: safeTimestamp(),
    }
  }

  /**
   * Probe one account and return its projected row. Account problems are
   * reported as an `unreadable` row with a code; caller cancellation rejects.
   *
   * @param {{route?: object, account?: object, signal?: AbortSignal, selected?: boolean}} [options]
   */
  async function statusAccount({ route, account, signal, selected } = {}) {
    const checkedAt = safeTimestamp()
    if (!isPlainObject(account) || account.provider !== CODEX_PROVIDER) {
      return {
        status: 'unknown',
        code: ERROR_CODES.INVALID_INPUT,
        detail: 'Codex account row is invalid',
        checkedAt,
      }
    }
    let probe
    try {
      probe = await probeAccount(account, route, signal)
    } catch (error) {
      if (error instanceof AccountError && error.code === ERROR_CODES.CANCELLED) throw error
      probe = {
        status: 'unreadable',
        code: error instanceof AccountError ? error.code : ERROR_CODES.SPAWN_FAILED,
        detail: 'Codex status check failed',
        authType: account.authType,
      }
    }
    const view = viewFor(account, probe, selected === true)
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
