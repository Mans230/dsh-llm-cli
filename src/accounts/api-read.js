/**
 * WP23: accounts read endpoint assembly.
 *
 * This module is the read half of the accounts API seam. WP21 owns the trust
 * boundary (local/owner authentication, Origin/CSRF, action-token gate, rate
 * buckets) and calls `inventory`/`operation` with a frozen principal. WP23
 * builds the GET responses:
 *
 * - `GET /llm-cli/accounts.json` -> the frozen B.3 inventory, projected through
 *   the final `public-view` allowlist (no groups, bindings, paths, native ids or
 *   remote identity);
 * - `GET /llm-cli/accounts.json?operationId=<uuid>` -> the frozen
 *   `{version, operation}` polling shape, never a token;
 * - every response is `no-store`, JSON, `nosniff`, with no ETag, Last-Modified,
 *   304 or CORS permission. Staleness, `checkedAt`, registry degradation and
 *   per-provider errors come from the manager snapshot unchanged.
 *
 * Reads never authenticate a CLI, start a login, probe a status, write the
 * registry or mutate an account. The only calls made are `manager.list()` for an
 * inventory and `pending.get()` for one operation lookup, and both happen after
 * the principal has been checked.
 */

import { ACCOUNTS_COMMON_HEADERS } from './api.js'
import { mapErrorToHttp, parseAccountsQuery } from './api-validation.js'
import { projectAccountsPayload, projectPublicOperation } from './public-view.js'
import { ERROR_CODES } from './types.js'

/** Non-overridable headers on every read response (same set as the WP21 gate). */
export const READ_RESPONSE_HEADERS = ACCOUNTS_COMMON_HEADERS

const NEVER_ABORTED = new AbortController().signal
const MAX_REVISION_LENGTH = 200
const READ_ERROR_CODES = new Set([
  ...Object.keys(ERROR_CODES),
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'INTERNAL',
  'UNAVAILABLE',
])

const SAFE_MESSAGE = Object.freeze({
  FORBIDDEN: 'owner access required',
  NOT_FOUND: 'the accounts operation was not found',
  INVALID_INPUT: 'the accounts request is invalid',
  CANCELLED: 'the accounts request was cancelled',
  TIMEOUT: 'the accounts inventory did not finish in time',
  UNAVAILABLE: 'the accounts read endpoint is unavailable',
  INTERNAL: 'the accounts inventory could not be built',
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function buildHeaders(extra = {}) {
  const headers = {}
  for (const [key, value] of Object.entries(extra ?? {})) {
    const name = String(key).toLowerCase()
    // A read response never carries a validator or a CORS grant.
    if (name === 'etag' || name === 'last-modified') continue
    if (name.startsWith('access-control-')) continue
    if (value !== undefined) headers[name] = value
  }
  for (const [key, value] of Object.entries(READ_RESPONSE_HEADERS)) {
    headers[key.toLowerCase()] = value
  }
  return headers
}

/**
 * Return a `Response` when the runtime has one. The WP21 gate supports both a
 * `Response` and a `{status, body, headers}` descriptor; keeping the branch
 * makes this module usable in older hosts too.
 */
function respond(status, body, extraHeaders = {}) {
  const headers = buildHeaders(extraHeaders)
  const text = JSON.stringify(body ?? null)
  if (typeof Response === 'function') {
    return new Response(text, { status, headers })
  }
  return { status, headers, body: text }
}

function errorBody(code, message) {
  return { ok: false, status: 'error', code, error: { code, message } }
}

function errorResponse(status, code, message = SAFE_MESSAGE[code]) {
  return respond(status, errorBody(code, message ?? SAFE_MESSAGE.INTERNAL))
}

function revoked(principal) {
  const signal = principal?.signal ?? NEVER_ABORTED
  return signal.aborted === true
}

/**
 * A request only reaches a read handler after WP21 built a frozen local/owner
 * principal. Recheck the shape and revocation here so a host that bypasses the
 * gate cannot look up an operation or build an inventory with an absent
 * identity.
 */
function authorizedPrincipal(principal) {
  if (!isPlainObject(principal)) return false
  if (principal.kind !== 'local' && principal.kind !== 'owner') return false
  return !revoked(principal)
}

function isRemote(principal) {
  return principal.remote === true || principal.kind === 'owner'
}

function readCodeFor(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  // Preserve only the frozen account taxonomy plus transport codes so an
  // arbitrary thrown value cannot smuggle text into the response.
  if (READ_ERROR_CODES.has(code)) return code
  return 'UNAVAILABLE'
}

/** Build one inventory response; no per-row timestamp is invented. */
function buildInventory(snapshot, principal, context, projectPayload, now, idSalt) {
  if (!isPlainObject(snapshot)) return undefined
  const source = {
    ...snapshot,
    generatedAt: Number.isFinite(snapshot.generatedAt) ? snapshot.generatedAt : now(),
    // The token is owned by the WP21 gate and arrives only in `context`.
    // Never inherit a token that a manager/snapshot object happens to carry.
    actionToken: typeof context?.actionToken === 'string' ? context.actionToken : '',
  }
  return projectPayload(source, {
    remote: isRemote(principal),
    canManage: principal.canManage !== false,
    canEnterSecrets: !isRemote(principal) && principal.canEnterSecrets === true,
    idSalt,
  })
}

/**
 * @param {{
 *   manager?: {list?: Function, idSalt?: string},
 *   cache?: object,
 *   pending?: {get?: Function},
 *   publicView?: {projectAccountsPayload?: Function, projectPublicOperation?: Function},
 *   now?: () => number,
 *   logger?: {info?: Function, warn?: Function},
 * }} [options]
 * @returns {{
 *   inventory: (request: object, principal: object, context?: object) => Promise<object>,
 *   operation: (request: object, principal: object, operationId: string) => Promise<object>,
 * }}
 */
export function createAccountsRead(options = {}) {
  const manager = options.manager
  const pending = options.pending
  const projectPayload = typeof options.publicView?.projectAccountsPayload === 'function'
    ? options.publicView.projectAccountsPayload
    : projectAccountsPayload
  const projectOperation = typeof options.publicView?.projectPublicOperation === 'function'
    ? options.publicView.projectPublicOperation
    : projectPublicOperation
  const now = typeof options.now === 'function' ? options.now : Date.now

  /** The gate normally supplies the already-validated query in `context`. */
  function inventoryQuery(request, context) {
    if (isPlainObject(context?.query)) {
      if (context.query.kind === 'operation') {
        return { error: errorResponse(400, 'INVALID_INPUT') }
      }
      return { query: context.query }
    }
    const parsed = parseAccountsQuery(request)
    if (!parsed.ok) {
      return {
        error: errorResponse(
          Number.isSafeInteger(parsed.status) ? parsed.status : 400,
          parsed.code ?? 'INVALID_INPUT',
          parsed.message,
        ),
      }
    }
    if (parsed.value.kind === 'operation') {
      return { error: errorResponse(400, 'INVALID_INPUT') }
    }
    return { query: parsed.value }
  }

  async function inventory(request, principal, context = {}) {
    if (!authorizedPrincipal(principal)) {
      return errorResponse(403, 'FORBIDDEN')
    }
    if (!manager || typeof manager.list !== 'function') {
      return errorResponse(503, 'UNAVAILABLE')
    }
    const extracted = inventoryQuery(request, context)
    if (extracted.error) return extracted.error
    const query = extracted.query

    let snapshot
    try {
      snapshot = await manager.list({
        provider: query.provider,
        force: query.force === true,
        signal: principal.signal ?? NEVER_ABORTED,
      })
    } catch (error) {
      // A revoked owner must not learn whether a partial inventory existed.
      if (revoked(principal)) return errorResponse(403, 'FORBIDDEN')
      const code = readCodeFor(error)
      return errorResponse(mapErrorToHttp(code), code)
    }

    // Recheck revocation before privileged output, as the principal may have
    // been revoked while the shared probe was in flight.
    if (revoked(principal)) return errorResponse(403, 'FORBIDDEN')

    let payload
    try {
      const idSalt = typeof context?.idSalt === 'string'
        ? context.idSalt
        : typeof manager.idSalt === 'string'
          ? manager.idSalt
          : undefined
      payload = buildInventory(snapshot, principal, context, projectPayload, now, idSalt)
    } catch {
      payload = undefined
    }
    if (!isPlainObject(payload)) {
      return errorResponse(503, 'UNAVAILABLE')
    }
    // Defense in depth: the schema requires a bounded string revision and no
    // response ever carries a validator or a nested action token beyond the
    // single top-level owner token.
    if (typeof payload.revision !== 'string') payload.revision = ''
    if (payload.revision.length > MAX_REVISION_LENGTH) {
      payload.revision = payload.revision.slice(0, MAX_REVISION_LENGTH)
    }
    return respond(200, payload)
  }

  async function operation(_request, principal, operationId) {
    if (!authorizedPrincipal(principal)) {
      return errorResponse(403, 'FORBIDDEN')
    }
    if (!pending || typeof pending.get !== 'function') {
      return errorResponse(503, 'UNAVAILABLE')
    }

    let value
    try {
      value = await pending.get(operationId)
    } catch {
      if (revoked(principal)) return errorResponse(403, 'FORBIDDEN')
      return errorResponse(503, 'UNAVAILABLE')
    }
    if (revoked(principal)) return errorResponse(403, 'FORBIDDEN')
    if (value === undefined || value === null) {
      // An authorized unknown id is a plain 404; an unauthorized caller never
      // reaches this lookup at all.
      return errorResponse(404, 'NOT_FOUND')
    }

    let projected
    try {
      projected = projectOperation(value)
    } catch {
      projected = undefined
    }
    if (!isPlainObject(projected)) {
      return errorResponse(404, 'NOT_FOUND')
    }
    // No action token, instruction after terminal state or raw record is
    // copied: the response is exactly the polling shape.
    return respond(200, { version: 1, operation: projected })
  }

  return { inventory, operation }
}
