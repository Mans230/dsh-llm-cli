/**
 * Shared browser-side accounts state for the hosted dashboard and the
 * standalone bundle.
 *
 * This hook owns exactly one channel: the owner-only accounts inventory
 * (`GET /llm-cli/accounts.json`). It deliberately knows nothing about the
 * setup/update action tokens, the usage charts or any legacy dashboard auth.
 * A `403` on this channel becomes an accounts-local `forbidden` state and
 * never hides or clears the caller's usage or setup state; a last-good
 * inventory (including its quota/usage rows) is retained so the UI can show
 * "saved status" instead of blanking.
 *
 * 0.8.8 is read-only. `action` is a typed stub that always answers
 * `NOT_SUPPORTED`; the mutation wave replaces it without changing the read
 * state machine. The dedicated accounts action token is supplied by the
 * caller (it is never read from setup, storage, the URL or the document).
 *
 * The module must stay browser-safe: no `node:*` import, no `src/accounts/**`
 * import, no storage and no React import other than the hook primitives.
 */

import * as React from 'react'
import { PROVIDER_IDS } from './types'
import type {
  AccountsInventory,
  OperationAction,
  ProviderId,
  PublicOperation,
} from './types'

/** Canonical owner inventory route (never the POST alias). */
export const ACCOUNTS_INVENTORY_PATH = '/llm-cli/accounts.json'
/** Matches the frozen UI polling cadence (OAuth polls faster server-side). */
export const ACCOUNTS_POLL_MS = 5000

const PROVIDER_SET = new Set<string>(PROVIDER_IDS)
const CLOSED_CODE = /^[A-Z][A-Z0-9_]{0,63}$/
const ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  FORBIDDEN: 'owner access is required for accounts',
  RATE_LIMITED: 'the accounts inventory is being refreshed too often',
  UNAVAILABLE: 'the accounts inventory is unavailable',
  TIMEOUT: 'the accounts inventory did not finish in time',
  INTERNAL: 'the accounts inventory could not be read',
})

export type AccountsClientStatus = 'idle' | 'loading' | 'ready' | 'error' | 'forbidden'

export interface AccountsClientError {
  readonly code: string
  readonly message: string
}

/** A mutation request accepted by the future action channel. */
export interface AccountsActionRequest {
  readonly action: OperationAction
  readonly provider: ProviderId
  readonly accountId?: string
  readonly link?: string
  readonly requestId?: string
  readonly input?: {
    readonly label?: string
    readonly method?: string
    readonly apiKey?: string
    readonly code?: string
  }
  readonly operationId?: string
  readonly confirmation?: {
    readonly accountId?: string
    readonly label?: string
    readonly acknowledgeEffects?: boolean
    readonly typed?: string
  }
}

export interface AccountsActionResult {
  readonly ok: false
  readonly code: 'NOT_SUPPORTED'
  readonly message: string
  readonly operation?: PublicOperation
}

export interface UseAccountsOptions {
  /**
   * Dedicated `x-llm-cli-accounts` token from the owner GET. Supplied by the
   * caller; this hook never loads it from setup or storage. The read channel
   * itself does not need it (owner GET is authorized by the host).
   */
  readonly actionToken?: string
  /** Disable the channel (e.g. the summary view) without unmounting the page. */
  readonly enabled?: boolean
  /** Optional allowlisted provider filter; unknown values are ignored. */
  readonly provider?: ProviderId
  /** Auto-refresh cadence in ms; `0` disables polling. */
  readonly pollMs?: number
  /** Last-good inventory to paint immediately (never trusted as fresh). */
  readonly initialData?: AccountsInventory | null
  /** Injectable transport for host tests; defaults to global `fetch`. */
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  readonly setIntervalImpl?: (callback: () => void, ms: number) => unknown
  readonly clearIntervalImpl?: (handle: unknown) => void
  readonly queueMicrotaskImpl?: (callback: () => void) => void
}

export interface UseAccountsResult {
  readonly status: AccountsClientStatus
  readonly data: AccountsInventory | null
  readonly error: AccountsClientError | null
  /** Convenience flag: the accounts endpoint refused this caller (403). */
  readonly forbidden: boolean
  readonly revision: string | null
  /** Local receipt time of the last successful inventory, not a probe time. */
  readonly updatedAt: number | null
  readonly canManage: boolean
  readonly canEnterSecrets: boolean
  readonly actionToken: string
  readonly polling: boolean
  readonly refresh: () => void
  readonly action: (request: AccountsActionRequest) => Promise<AccountsActionResult>
}

interface AccountsSnapshot {
  status: AccountsClientStatus
  data: AccountsInventory | null
  error: AccountsClientError | null
  forbidden: boolean
  revision: string | null
  updatedAt: number | null
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Defensive shape check before a payload replaces last-good state. */
function isInventory(value: unknown): value is AccountsInventory {
  return (
    isObject(value) &&
    value.version === 1 &&
    typeof value.revision === 'string' &&
    Array.isArray(value.providers)
  )
}

function initialSnapshot(initialData?: AccountsInventory | null): AccountsSnapshot {
  return {
    status: initialData ? 'ready' : 'idle',
    data: initialData ?? null,
    error: null,
    forbidden: false,
    revision: initialData?.revision ?? null,
    updatedAt: null,
  }
}

function messageFor(code: string): string {
  return ERROR_MESSAGES[code] ?? ERROR_MESSAGES.UNAVAILABLE
}

/** Only a closed uppercase code from a public error body may cross. */
function errorCodeFrom(body: unknown, status: number): string {
  const direct = isObject(body) && typeof body.code === 'string' ? body.code : ''
  const nested = isObject(body) && isObject(body.error) && typeof body.error.code === 'string'
    ? body.error.code
    : ''
  const code = CLOSED_CODE.test(direct) ? direct : CLOSED_CODE.test(nested) ? nested : ''
  if (code) return code
  if (status === 403) return 'FORBIDDEN'
  if (status === 429) return 'RATE_LIMITED'
  if (status === 503) return 'UNAVAILABLE'
  if (status === 504) return 'TIMEOUT'
  return 'UNAVAILABLE'
}

function errorFrom(code: string): AccountsClientError {
  return { code, message: messageFor(code) }
}

/** Build the owner GET URL; only the two frozen query parameters are used. */
export function accountsInventoryUrl(provider?: ProviderId, force = false): string {
  const query: string[] = []
  if (provider && PROVIDER_SET.has(provider)) query.push(`provider=${encodeURIComponent(provider)}`)
  if (force) query.push('force=1')
  return query.length > 0
    ? `${ACCOUNTS_INVENTORY_PATH}?${query.join('&')}`
    : ACCOUNTS_INVENTORY_PATH
}

/**
 * Read-only until the mutation wave: a request is acknowledged and refused
 * without touching the network, the inventory token or any last-good row.
 */
const ACTION_STUB: AccountsActionResult = Object.freeze({
  ok: false,
  code: 'NOT_SUPPORTED',
  message: 'account changes are not available in this release',
})

export function useAccounts(options: UseAccountsOptions = {}): UseAccountsResult {
  const actionToken = typeof options.actionToken === 'string' ? options.actionToken : ''
  const enabled = options.enabled !== false
  const provider = options.provider
  const pollMs = Number.isFinite(options.pollMs)
    ? Math.max(0, Number(options.pollMs))
    : ACCOUNTS_POLL_MS

  const [snapshot, setSnapshot] = React.useState<AccountsSnapshot>(() =>
    initialSnapshot(options.initialData))

  // The latest render's options are read by the stable load callback so a
  // transport/clock change does not abort a healthy poll.
  const optionsRef = React.useRef(options)
  optionsRef.current = options

  const generationRef = React.useRef(0)
  const inflightRef = React.useRef<AbortController | null>(null)
  const forbiddenRef = React.useRef(false)
  const loadRef = React.useRef<((force: boolean) => void) | null>(null)

  const load = React.useCallback((force: boolean) => {
    const current = optionsRef.current
    const fetchImpl = typeof current.fetchImpl === 'function'
      ? current.fetchImpl
      : typeof fetch === 'function'
        ? fetch
        : undefined
    const now = typeof current.now === 'function' ? current.now : Date.now

    // Auto/microtask loads never overlap. A forced refresh (user action)
    // supersedes the older request before starting the new one.
    if (!force && inflightRef.current) return
    const previous = inflightRef.current
    if (previous) {
      previous.abort()
      inflightRef.current = null
    }
    // A user-requested refresh is the only way to recheck a forbidden channel;
    // automatic polling stays paused until it succeeds or is retried manually.
    if (force) forbiddenRef.current = false
    if (!fetchImpl) {
      setSnapshot((state) => ({
        ...state,
        status: 'error',
        error: errorFrom('UNAVAILABLE'),
        forbidden: false,
      }))
      return
    }

    const controller = new AbortController()
    inflightRef.current = controller
    const generation = ++generationRef.current
    const url = accountsInventoryUrl(current.provider, force)
    const stale = () => controller.signal.aborted || generation !== generationRef.current

    setSnapshot((state) => ({
      ...state,
      status: state.data ? 'ready' : 'loading',
      error: null,
      forbidden: false,
    }))

    const run = async () => {
      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        })
        if (stale()) return

        if (response.status === 403) {
          // Keep the last-good inventory (and its usage/quota rows); only the
          // accounts channel becomes forbidden. Automatic polling pauses so a
          // revoked reader does not hammer the endpoint every 5s.
          forbiddenRef.current = true
          setSnapshot((state) => ({
            ...state,
            status: 'forbidden',
            error: errorFrom('FORBIDDEN'),
            forbidden: true,
          }))
          return
        }
        if (!response.ok) {
          let body: unknown
          try {
            body = await response.json()
          } catch {
            body = null
          }
          if (stale()) return
          setSnapshot((state) => ({
            ...state,
            status: 'error',
            error: errorFrom(errorCodeFrom(body, response.status)),
            forbidden: false,
          }))
          return
        }

        let payload: unknown
        try {
          payload = await response.json()
        } catch {
          payload = null
        }
        if (stale()) return
        if (!isInventory(payload)) {
          setSnapshot((state) => ({
            ...state,
            status: 'error',
            error: errorFrom('UNAVAILABLE'),
            forbidden: false,
          }))
          return
        }
        setSnapshot({
          status: 'ready',
          data: payload,
          error: null,
          forbidden: false,
          revision: payload.revision,
          updatedAt: now(),
        })
        forbiddenRef.current = false
      } catch {
        if (stale()) return
        setSnapshot((state) => ({
          ...state,
          status: 'error',
          error: errorFrom('UNAVAILABLE'),
          forbidden: false,
        }))
      } finally {
        if (generation === generationRef.current) inflightRef.current = null
      }
    }

    void run()
  }, [])

  loadRef.current = load

  React.useEffect(() => {
    if (!enabled) {
      setSnapshot((state) => ({
        ...state,
        status: state.data ? 'ready' : 'idle',
      }))
      return undefined
    }

    let disposed = false
    const defer = optionsRef.current.queueMicrotaskImpl
      ?? (typeof queueMicrotask === 'function'
        ? queueMicrotask
        : (callback: () => void) => { Promise.resolve().then(callback) })
    const setIntervalImpl = optionsRef.current.setIntervalImpl
      ?? ((callback: () => void, ms: number) => setInterval(callback, ms))
    const clearIntervalImpl = optionsRef.current.clearIntervalImpl
      ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>))

    // Deferring one microtask coalesces React StrictMode's synchronous
    // setup -> cleanup -> setup: the first scheduled start is discarded and
    // exactly one request reaches the owner GET.
    defer(() => {
      if (disposed) return
      loadRef.current?.(false)
    })

    let interval: unknown
    if (pollMs > 0) {
      interval = setIntervalImpl(() => {
        if (disposed || forbiddenRef.current) return
        loadRef.current?.(false)
      }, pollMs)
    }

    return () => {
      disposed = true
      forbiddenRef.current = false
      if (interval !== undefined) clearIntervalImpl(interval)
      // Invalidate every response that belongs to this effect and abort the
      // physical request; an abort-ignoring transport is still ignored.
      generationRef.current += 1
      const controller = inflightRef.current
      inflightRef.current = null
      if (controller) controller.abort()
    }
  }, [enabled, provider, pollMs])

  const refresh = React.useCallback(() => {
    loadRef.current?.(true)
  }, [])

  const action = React.useCallback(
    async (_request: AccountsActionRequest): Promise<AccountsActionResult> => ACTION_STUB,
    [],
  )

  return {
    status: snapshot.status,
    data: snapshot.data,
    error: snapshot.error,
    forbidden: snapshot.forbidden,
    revision: snapshot.revision,
    updatedAt: snapshot.updatedAt,
    canManage: snapshot.forbidden !== true && snapshot.data?.canManage === true,
    canEnterSecrets: snapshot.forbidden !== true && snapshot.data?.canEnterSecrets === true,
    actionToken,
    polling: enabled && pollMs > 0 && snapshot.forbidden !== true,
    refresh,
    action,
  }
}
