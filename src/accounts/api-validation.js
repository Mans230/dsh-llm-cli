/**
 * WP22: strict accounts HTTP request schema and limits.
 *
 * The API owner/CSRF gate in `api.js` establishes *who* is asking. This module
 * establishes *what* they may ask: the closed GET query schema, the closed POST
 * action union, an 8192-byte streamed body limit (Content-Length is never
 * trusted), prototype/unknown-key/type rejection, the request rate buckets and
 * the transport-only HTTP error mapping.
 *
 * Everything here is pure data validation plus bounded stream reading. It never
 * starts a probe, touches a registry or reads a credential store. Error
 * messages are fixed text: they never echo a submitted value, key name, path,
 * environment variable, API key or authorization code.
 */
import { ERROR_HTTP_STATUS, isProviderId } from './types.js'

/** Hard body ceiling in bytes, counted from the stream. */
export const MAX_BODY_BYTES = 8_192
export const MAX_ACCOUNT_ID_LENGTH = 200
export const MAX_LABEL_LENGTH = 200
export const MAX_SECRET_BYTES = 4_096
export const MAX_LINK_LENGTH = 200
export const MAX_METHOD_LENGTH = 64

/** The only POST actions this build accepts. */
export const ACCOUNT_ACTION_NAMES = Object.freeze([
  'add',
  'use',
  'remove',
  'reauth',
  'rename',
  'cancel',
  'complete',
  'deleteData',
  'resetRegistry',
])

const TOP_LEVEL_KEYS = Object.freeze([
  'action',
  'provider',
  'accountId',
  'link',
  'requestId',
  'input',
  'operationId',
  'confirmation',
])
const INPUT_KEYS = Object.freeze(['label', 'method', 'apiKey', 'code'])
const CONFIRMATION_KEYS = Object.freeze(['accountId', 'label', 'acknowledgeEffects', 'typed'])
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/
const LINK_PATTERN = /^[a-z0-9][a-z0-9._-]*$/
const METHOD_PATTERN = /^[a-z][a-z0-9_-]*$/

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/**
 * Closed per-action allowlists. `top` is the exact envelope key set, `input`
 * and `confirmation` are the exact nested key sets. Values are descriptive;
 * `normalizeActionBody` still enforces required fields and permissions.
 */
export const ACTION_SCHEMAS = deepFreeze({
  add: {
    top: ['action', 'provider', 'accountId', 'link', 'requestId', 'input', 'confirmation'],
    input: ['label', 'method', 'apiKey'],
    confirmation: ['accountId', 'acknowledgeEffects'],
  },
  use: {
    top: ['action', 'provider', 'accountId', 'requestId'],
    input: [],
    confirmation: [],
  },
  remove: {
    top: ['action', 'provider', 'accountId', 'requestId', 'confirmation'],
    input: [],
    confirmation: ['accountId', 'label', 'acknowledgeEffects'],
  },
  reauth: {
    top: ['action', 'provider', 'accountId', 'requestId', 'input', 'confirmation'],
    input: ['method', 'apiKey'],
    confirmation: ['accountId', 'label', 'acknowledgeEffects'],
  },
  rename: {
    top: ['action', 'provider', 'accountId', 'requestId', 'input'],
    input: ['label'],
    confirmation: [],
  },
  cancel: {
    top: ['action', 'provider', 'requestId', 'operationId'],
    input: [],
    confirmation: [],
  },
  complete: {
    top: ['action', 'requestId', 'operationId', 'input'],
    input: ['code'],
    confirmation: [],
  },
  deleteData: {
    top: ['action', 'provider', 'accountId', 'requestId', 'confirmation'],
    input: [],
    confirmation: ['accountId', 'label', 'acknowledgeEffects', 'typed'],
  },
  resetRegistry: {
    top: ['action', 'requestId', 'confirmation'],
    input: [],
    confirmation: ['acknowledgeEffects', 'typed'],
  },
})

/** Rate buckets from the contract, measured per authenticated principal. */
export const RATE_LIMITS = deepFreeze({
  read: { perMinute: 60, burst: 10 },
  force: { perMinute: 6, burst: 2 },
  mutation: { perMinute: 10, burst: 3 },
  poll: { perMinute: 30, burst: 30 },
  cancel: { perMinute: 60, burst: 60 },
})

/** All request limits in one immutable object. */
export const DEFAULT_LIMITS = deepFreeze({
  bodyBytes: MAX_BODY_BYTES,
  accountIdLength: MAX_ACCOUNT_ID_LENGTH,
  labelLength: MAX_LABEL_LENGTH,
  secretBytes: MAX_SECRET_BYTES,
  linkLength: MAX_LINK_LENGTH,
  methodLength: MAX_METHOD_LENGTH,
  maxPendingOperations: 5,
  maxPendingPerStore: 1,
  rate: RATE_LIMITS,
})

/** Transport-only additions; the inherited `ERROR_HTTP_STATUS` table is kept. */
export const TRANSPORT_ERROR_HTTP = Object.freeze({
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  UNAVAILABLE: 503,
})

/**
 * Map a typed error code to HTTP. The inherited account taxonomy wins when it
 * knows the code (so `NOT_SUPPORTED` stays 200 with `ok:false`, never 424/499);
 * transport-only codes fill the remaining gaps.
 *
 * @param {string|{code?: string}} code
 * @param {{inherited?: boolean|Record<string, number>}} [options]
 * @returns {number}
 */
export function mapErrorToHttp(code, options = {}) {
  const name = String(typeof code === 'object' && code !== null ? code.code ?? '' : code ?? '')
  const inherited = options.inherited === undefined ? ERROR_HTTP_STATUS : options.inherited
  if (inherited && typeof inherited === 'object' && Object.hasOwn(inherited, name)) {
    const status = Number(inherited[name])
    if (Number.isInteger(status)) return status
  }
  if (Object.hasOwn(TRANSPORT_ERROR_HTTP, name)) return TRANSPORT_ERROR_HTTP[name]
  return TRANSPORT_ERROR_HTTP.INTERNAL
}

/** Fixed messages stop any submitted value from reaching an error response. */
const SAFE_MESSAGE = Object.freeze({
  INVALID_INPUT: 'the accounts request is invalid',
  PAYLOAD_TOO_LARGE: 'the accounts request body is too large',
  UNSUPPORTED_MEDIA_TYPE: 'application/json is required',
  FORBIDDEN: 'this accounts action is not available to the caller',
  RATE_LIMITED: 'too many accounts requests',
  METHOD_NOT_ALLOWED: 'method not allowed',
  CANCELLED: 'the accounts request was cancelled',
  INTERNAL: 'the accounts request could not be validated',
})

/** Typed validation failure. Its message is always fixed, value-free text. */
export class AccountsValidationError extends Error {
  /**
   * @param {string} code
   * @param {string} [detail] optional fixed detail (never a submitted value)
   * @param {{retryAfterMs?: number, status?: number}} [options]
   */
  constructor(code, detail, options = {}) {
    const safe = SAFE_MESSAGE[code] ?? SAFE_MESSAGE.INVALID_INPUT
    super(detail ? `${safe}: ${detail}` : safe)
    this.name = 'AccountsValidationError'
    this.code = code
    this.status = Number.isInteger(options.status) ? options.status : mapErrorToHttp(code)
    if (Number.isFinite(options.retryAfterMs) && options.retryAfterMs >= 0) {
      this.retryAfterMs = Math.ceil(options.retryAfterMs)
    }
  }
}

function fail(code, detail, options = {}) {
  const error = new AccountsValidationError(code, detail, options)
  return {
    ok: false,
    code: error.code,
    status: error.status,
    message: error.message,
    error: { code: error.code, message: error.message },
    ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
  }
}

function ok(value) {
  return { ok: true, value }
}

function throwInvalid(detail) {
  throw new AccountsValidationError('INVALID_INPUT', detail)
}

/** Retry-After is whole seconds, rounded up, never zero. */
export function retryAfterSeconds(retryAfterMs) {
  const value = Number(retryAfterMs)
  if (!Number.isFinite(value) || value <= 0) return '1'
  return String(Math.max(1, Math.ceil(value / 1000)))
}

/**
 * Assert a detached, plain own-key object. Arrays, null, class instances,
 * accessor properties, symbol keys and reserved prototype keys are refused.
 * Only fixed path labels may appear in the error.
 */
export function assertPlainObject(value, path = 'body') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throwInvalid(`${path} must be an object`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throwInvalid(`${path} must be a plain object`)
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throwInvalid(`${path} cannot contain symbol keys`)
  }
  const descriptors = Object.getOwnPropertyDescriptors(value)
  for (const [name, descriptor] of Object.entries(descriptors)) {
    if (RESERVED_KEYS.has(name)) throwInvalid(`${path} contains a reserved key`)
    if (!descriptor.enumerable) throwInvalid(`${path} contains a hidden key`)
    if (descriptor.get || descriptor.set) throwInvalid(`${path} contains an accessor`)
    if (descriptor.value !== undefined && typeof descriptor.value === 'function') {
      throwInvalid(`${path} contains a function value`)
    }
  }
  return value
}

/**
 * Assert an object's own keys are exactly a subset of `allowed`.
 * The offending key name is deliberately not echoed.
 */
export function assertAllowedKeys(value, allowed, path = 'body') {
  assertPlainObject(value, path)
  const permitted = allowed instanceof Set ? allowed : new Set(allowed)
  for (const name of Object.getOwnPropertyNames(value)) {
    if (RESERVED_KEYS.has(name)) throwInvalid(`${path} contains a reserved key`)
    if (!permitted.has(name)) throwInvalid(`${path} has an unknown key`)
  }
  return true
}

function own(value, key) {
  return Object.hasOwn(value, key)
}

function expectString(value, path, { min = 1, max = 200 } = {}) {
  if (typeof value !== 'string') throwInvalid(`${path} must be a string`)
  if (value.length < min || value.length > max) throwInvalid(`${path} is out of range`)
  if (CONTROL_CHARS.test(value)) throwInvalid(`${path} contains a control character`)
  return value
}

function expectLabel(value, path, limits) {
  const label = expectString(value, path, { min: 1, max: limits.labelLength })
  if (label.trim() === '') throwInvalid(`${path} must not be blank`)
  return label
}

function expectAccountId(value, path, limits) {
  const id = expectString(value, path, { min: 1, max: limits.accountIdLength })
  if (!ACCOUNT_ID_PATTERN.test(id)) throwInvalid(`${path} has an invalid format`)
  return id
}

function expectUuid(value, path) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throwInvalid(`${path} must be a UUID`)
  }
  return value
}

function expectSecret(value, path, limits) {
  if (typeof value !== 'string') throwInvalid(`${path} must be a string`)
  const bytes = Buffer.byteLength(value, 'utf8')
  if (bytes < 1 || bytes > limits.secretBytes) throwInvalid(`${path} is out of range`)
  if (value.includes('\u0000')) throwInvalid(`${path} is invalid`)
  return value
}

function expectLink(value, path, limits, schema) {
  const link = expectString(value, path, { min: 1, max: limits.linkLength })
  if (!LINK_PATTERN.test(link)) throwInvalid(`${path} has an invalid format`)
  if (typeof schema.isKnownLink === 'function' && schema.isKnownLink(link) !== true) {
    throwInvalid(`${path} is not a known link`)
  }
  if (Array.isArray(schema.knownLinks) && !schema.knownLinks.includes(link)) {
    throwInvalid(`${path} is not a known link`)
  }
  return link
}

function expectMethod(value, path, limits, schema) {
  const method = expectString(value, path, { min: 1, max: limits.methodLength })
  if (!METHOD_PATTERN.test(method)) throwInvalid(`${path} is not an offered method id`)
  if (typeof schema.isKnownMethod === 'function' && schema.isKnownMethod(method) !== true) {
    throwInvalid(`${path} is not an offered method id`)
  }
  return method
}

function normalizeInput(value, actionSchema, limits, options) {
  assertAllowedKeys(value, actionSchema.input, 'input')
  const input = {}
  if (own(value, 'label')) input.label = expectLabel(value.label, 'input.label', limits)
  if (own(value, 'method')) input.method = expectMethod(value.method, 'input.method', limits, options)
  if (own(value, 'apiKey')) input.apiKey = expectSecret(value.apiKey, 'input.apiKey', limits)
  if (own(value, 'code')) input.code = expectSecret(value.code, 'input.code', limits)
  return input
}

function normalizeConfirmation(value, actionSchema, limits) {
  assertAllowedKeys(value, actionSchema.confirmation, 'confirmation')
  const confirmation = {}
  if (own(value, 'accountId')) {
    confirmation.accountId = expectAccountId(value.accountId, 'confirmation.accountId', limits)
  }
  if (own(value, 'label')) confirmation.label = expectLabel(value.label, 'confirmation.label', limits)
  if (own(value, 'acknowledgeEffects')) {
    if (value.acknowledgeEffects !== true) throwInvalid('confirmation.acknowledgeEffects must be true')
    confirmation.acknowledgeEffects = true
  }
  if (own(value, 'typed')) confirmation.typed = expectString(value.typed, 'confirmation.typed', { max: 300 })
  return confirmation
}

function requireProvider(body) {
  if (!own(body, 'provider')) throwInvalid('provider is required')
  if (!isProviderId(body.provider)) throwInvalid('provider is not enabled')
  return body.provider
}

function requireAccountId(body, limits) {
  if (!own(body, 'accountId')) throwInvalid('accountId is required')
  return expectAccountId(body.accountId, 'accountId', limits)
}

function requireTargetConfirmation(body, limits, { typed } = {}) {
  if (!own(body, 'confirmation')) throwInvalid('confirmation is required')
  const confirmation = body.confirmation
  if (confirmation.accountId !== body.accountId) throwInvalid('confirmation.accountId must match')
  if (confirmation.acknowledgeEffects !== true) throwInvalid('confirmation must acknowledge effects')
  if (confirmation.label === undefined) throwInvalid('confirmation.label is required')
  if (typed && confirmation.typed !== typed) throwInvalid('confirmation.typed does not match')
  return confirmation
}

function wantedSecretsAllowed(options) {
  if (options.principal && typeof options.principal === 'object') {
    return options.principal.canEnterSecrets === true
  }
  return options.local !== false
}

function localActionAllowed(options, permission) {
  if (options.principal && typeof options.principal === 'object') {
    return options.principal[permission] === true
  }
  return options.local !== false
}

/**
 * Normalize and validate a POST envelope. Returns a detached object containing
 * only allowlisted keys; throws `AccountsValidationError` on any violation.
 *
 * @param {unknown} value parsed JSON value or a pre-parsed plain object
 * @param {object} [options] `{limits, principal, knownLinks, isKnownLink, isKnownMethod}`
 */
export function normalizeActionBody(value, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) }
  assertAllowedKeys(value, TOP_LEVEL_KEYS, 'body')
  if (!own(value, 'action')) throwInvalid('action is required')
  if (typeof value.action !== 'string' || !ACCOUNT_ACTION_NAMES.includes(value.action)) {
    throwInvalid('action is not supported')
  }
  const action = value.action
  const actionSchema = ACTION_SCHEMAS[action]
  assertAllowedKeys(value, actionSchema.top, 'body')

  const body = { action }
  if (own(value, 'provider')) {
    if (!isProviderId(value.provider)) throwInvalid('provider is not enabled')
    body.provider = value.provider
  }
  if (own(value, 'accountId')) body.accountId = expectAccountId(value.accountId, 'accountId', limits)
  if (own(value, 'link')) body.link = expectLink(value.link, 'link', limits, options)
  if (!own(value, 'requestId')) throwInvalid('requestId is required')
  body.requestId = expectUuid(value.requestId, 'requestId')
  if (own(value, 'operationId')) body.operationId = expectUuid(value.operationId, 'operationId')
  if (own(value, 'input')) {
    if (value.input === null || typeof value.input !== 'object') throwInvalid('input must be an object')
    body.input = normalizeInput(value.input, actionSchema, limits, options)
  }
  if (own(value, 'confirmation')) {
    if (value.confirmation === null || typeof value.confirmation !== 'object') {
      throwInvalid('confirmation must be an object')
    }
    body.confirmation = normalizeConfirmation(value.confirmation, actionSchema, limits)
  }

  // Nested feature permissions are checked only after the shape is closed, so
  // a malformed remote request can never reach a manager by accident.
  if (body.input?.apiKey !== undefined && !wantedSecretsAllowed(options)) {
    throw new AccountsValidationError('FORBIDDEN', 'secrets are local-only')
  }

  switch (action) {
    case 'add': {
      requireProvider(body)
      if (!body.input || body.input.label === undefined) throwInvalid('input.label is required')
      if (body.accountId !== undefined) {
        if (!body.confirmation || body.confirmation.acknowledgeEffects !== true) {
          throwInvalid('replacing an account requires an effects acknowledgement')
        }
        if (
          body.confirmation.accountId !== undefined &&
          body.confirmation.accountId !== body.accountId
        ) {
          throwInvalid('confirmation.accountId must match')
        }
      } else if (body.confirmation && body.confirmation.acknowledgeEffects !== true) {
        throwInvalid('confirmation must acknowledge effects')
      }
      break
    }
    case 'use': {
      requireProvider(body)
      requireAccountId(body, limits)
      break
    }
    case 'remove': {
      requireProvider(body)
      requireAccountId(body, limits)
      requireTargetConfirmation(body, limits)
      break
    }
    case 'reauth': {
      requireProvider(body)
      requireAccountId(body, limits)
      if (!body.input || body.input.method === undefined) throwInvalid('input.method is required')
      requireTargetConfirmation(body, limits)
      break
    }
    case 'rename': {
      requireProvider(body)
      requireAccountId(body, limits)
      if (!body.input || body.input.label === undefined) throwInvalid('input.label is required')
      break
    }
    case 'cancel': {
      if (body.operationId === undefined) throwInvalid('operationId is required')
      break
    }
    case 'complete': {
      if (body.operationId === undefined) throwInvalid('operationId is required')
      if (!body.input || body.input.code === undefined) throwInvalid('input.code is required')
      break
    }
    case 'deleteData': {
      if (!localActionAllowed(options, 'canDeleteData')) {
        throw new AccountsValidationError('FORBIDDEN', 'data deletion is local-only')
      }
      requireProvider(body)
      requireAccountId(body, limits)
      if (!own(body, 'confirmation')) throwInvalid('confirmation is required')
      const currentLabel = options.currentLabel
      if (currentLabel !== undefined) {
        if (body.confirmation.label !== currentLabel) throwInvalid('confirmation.label does not match')
      }
      const expected = `DELETE ${body.confirmation.label ?? ''}`
      requireTargetConfirmation(body, limits, { typed: expected })
      break
    }
    case 'resetRegistry': {
      if (!localActionAllowed(options, 'canResetRegistry')) {
        throw new AccountsValidationError('FORBIDDEN', 'the registry reset is local-only')
      }
      if (!own(body, 'confirmation')) throwInvalid('confirmation is required')
      const confirmation = body.confirmation
      if (confirmation.acknowledgeEffects !== true) throwInvalid('confirmation must acknowledge effects')
      if (confirmation.typed !== 'RESET ACCOUNTS') throwInvalid('confirmation.typed does not match')
      break
    }
    default:
      throwInvalid('action is not supported')
  }
  return body
}

function jsonContentType(request) {
  const headers = request?.headers ?? {}
  let raw
  for (const [name, value] of Object.entries(headers)) {
    if (String(name).toLowerCase() !== 'content-type') continue
    if (Array.isArray(value)) {
      if (value.length !== 1) return false
      raw = value[0]
    } else {
      raw = value
    }
  }
  if (typeof raw !== 'string') return false
  const parts = raw.split(';').map((part) => part.trim().toLowerCase()).filter(Boolean)
  if (parts[0] !== 'application/json') return false
  for (const parameter of parts.slice(1)) {
    const [name, rawValue] = parameter.split('=').map((part) => part.trim())
    if (name !== 'charset') return false
    const value = String(rawValue ?? '').replace(/^"|"$/g, '')
    if (!['utf-8', 'utf8'].includes(value)) return false
  }
  return true
}

/** Exposed for the API gate's early 415 before any body read. */
export function isJsonContentType(request) {
  return jsonContentType(request)
}

function isBinary(value) {
  return Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer
}

function byteLength(value) {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
  if (Buffer.isBuffer(value)) return value.length
  if (value instanceof Uint8Array) return value.byteLength
  if (value instanceof ArrayBuffer) return value.byteLength
  return undefined
}

async function readStreamBody(stream, maxBytes) {
  const chunks = []
  let total = 0
  // Do not let the async iterator destroy the request: the API still has to
  // send a bounded 413 with the common headers. Pause instead and leave the
  // socket to the response lifecycle.
  const iterator = typeof stream[Symbol.asyncIterator] === 'function'
    ? stream[Symbol.asyncIterator]({ destroyOnReturn: false })
    : undefined
  if (!iterator) return { invalid: true }
  try {
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      const size = byteLength(next.value)
      if (size === undefined) return { invalid: true }
      total += size
      if (total > maxBytes) {
        try {
          await iterator.return?.()
        } catch {
          // The iterator may already be finished.
        }
        try {
          stream.pause?.()
        } catch {
          // The peer may already be gone.
        }
        stream.once?.('error', () => {})
        return { tooLarge: true }
      }
      chunks.push(Buffer.from(next.value))
    }
  } finally {
    try {
      iterator.return?.()
    } catch {
      // Already closed.
    }
  }
  return { bytes: Buffer.concat(chunks, total) }
}

async function readWebStreamBody(stream, maxBytes) {
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const size = byteLength(value)
      if (size === undefined) return { invalid: true }
      total += size
      if (total > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          // Cancellation failure is irrelevant to the refusal.
        }
        return { tooLarge: true }
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    try {
      reader.releaseLock?.()
    } catch {
      // Already released.
    }
  }
  return { bytes: Buffer.concat(chunks, total) }
}

/**
 * Read a request body with a streamed byte cap. Supports Node IncomingMessage,
 * a pre-read `body` string/Buffer, and a WHATWG Request/ReadableStream. A
 * Content-Length header is deliberately ignored: it is not proof of size.
 */
async function readRawBody(request, maxBytes, signal) {
  if (signal?.aborted) return { cancelled: true }
  const declared = request?.body
  if (declared !== undefined && declared !== null) {
    if (typeof declared === 'string' || isBinary(declared)) {
      const size = byteLength(declared)
      if (size > maxBytes) return { tooLarge: true }
      return { bytes: Buffer.from(declared) }
    }
    if (typeof declared.then === 'function') {
      let resolved
      try {
        resolved = await declared
      } catch {
        return { invalid: true }
      }
      return readRawBody({ body: resolved }, maxBytes, signal)
    }
    if (typeof declared.getReader === 'function') {
      return readWebStreamBody(declared, maxBytes)
    }
    if (typeof declared[Symbol.asyncIterator] === 'function') {
      return readStreamBody(declared, maxBytes)
    }
    if (typeof declared === 'object') {
      // A host may pre-parse JSON. Re-serialize only to enforce the byte limit;
      // normalizeActionBody then applies the real structural checks.
      let text
      try {
        text = JSON.stringify(declared)
      } catch {
        return { invalid: true }
      }
      if (typeof text !== 'string') return { invalid: true }
      const size = Buffer.byteLength(text, 'utf8')
      if (size > maxBytes) return { tooLarge: true }
      return { value: declared, bytes: Buffer.from(text) }
    }
    return { invalid: true }
  }
  if (typeof request?.getReader === 'function') return readWebStreamBody(request, maxBytes)
  if (typeof request?.arrayBuffer === 'function') {
    let buffer
    try {
      buffer = Buffer.from(await request.arrayBuffer())
    } catch {
      return { invalid: true }
    }
    if (buffer.length > maxBytes) return { tooLarge: true }
    return { bytes: buffer }
  }
  if (request && typeof request[Symbol.asyncIterator] === 'function') {
    return readStreamBody(request, maxBytes)
  }
  if (request && typeof request.on === 'function') {
    const chunks = []
    let total = 0
    try {
      await new Promise((resolve, reject) => {
        const onData = (chunk) => {
          const size = byteLength(chunk)
          if (size === undefined) {
            cleanup()
            reject(new AccountsValidationError('INVALID_INPUT', 'body chunk is invalid'))
            return
          }
          total += size
          if (total > maxBytes) {
            cleanup()
            request.pause?.()
            // The response closes the socket; absorb any late stream error.
            request.once?.('error', () => {})
            resolve({ tooLarge: true })
            return
          }
          chunks.push(Buffer.from(chunk))
        }
        const onEnd = () => {
          cleanup()
          resolve({ bytes: Buffer.concat(chunks, total) })
        }
        const onError = () => {
          cleanup()
          reject(new AccountsValidationError('INVALID_INPUT', 'body stream failed'))
        }
        const cleanup = () => {
          request.off?.('data', onData)
          request.off?.('end', onEnd)
          request.off?.('error', onError)
        }
        request.on('data', onData)
        request.on('end', onEnd)
        request.on('error', onError)
        request.resume?.()
      })
    } catch (error) {
      if (error instanceof AccountsValidationError) return { invalid: true }
      return { invalid: true }
    }
    return
  }
  // An empty stream is not automatically a valid JSON body; the parse below
  // turns zero bytes into INVALID_INPUT.
  return { bytes: Buffer.alloc(0) }
}

/**
 * Parse and validate a POST /llm-cli/accounts request.
 *
 * @param {object} request Node/host request; `body` may be pre-read for tests
 * @param {{limits?: object, principal?: object, local?: boolean, knownLinks?: string[],
 *   isKnownLink?: Function, isKnownMethod?: Function, signal?: AbortSignal}} [options]
 * @returns {Promise<object>} `{ok:true, value}` or the fixed failure envelope
 */
export async function parseAccountsAction(request, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) }
  try {
    if (!jsonContentType(request)) {
      return fail('UNSUPPORTED_MEDIA_TYPE', 'content type')
    }
    const raw = await readRawBody(request, limits.bodyBytes, options.signal)
    if (raw.cancelled) return fail('CANCELLED')
    if (raw.tooLarge) return fail('PAYLOAD_TOO_LARGE')
    if (raw.invalid) return fail('INVALID_INPUT')
    let value = raw.value
    if (value === undefined) {
      let text
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(raw.bytes)
      } catch {
        return fail('INVALID_INPUT')
      }
      try {
        value = JSON.parse(text)
      } catch {
        return fail('INVALID_INPUT')
      }
    }
    const body = normalizeActionBody(value, { ...options, limits })
    if (options.signal?.aborted) return fail('CANCELLED')
    return ok({ method: 'POST', action: body.action, body })
  } catch (error) {
    if (error instanceof AccountsValidationError) {
      return fail(error.code, error.message.replace(/^.*?: /, ''), {
        retryAfterMs: error.retryAfterMs,
        status: error.status,
      })
    }
    return fail('INTERNAL')
  }
}

/**
 * Extract and validate the GET query. Unknown parameters (including token, home,
 * sessionId and env) are refused; `force` is exactly "1"; `operationId` is a
 * manager-issued UUID.
 */
export function parseAccountsQuery(request, options = {}) {
  try {
    let url
    try {
      const raw = options.url ?? request?.url ?? ''
      url = new URL(String(raw), 'http://localhost')
    } catch {
      throwInvalid('url is invalid')
    }
    const allowed = new Set(['provider', 'force', 'operationId'])
    for (const key of url.searchParams.keys()) {
      if (!allowed.has(key)) throwInvalid('query has an unknown parameter')
    }
    for (const key of allowed) {
      if (url.searchParams.getAll(key).length > 1) throwInvalid('query repeats a parameter')
    }
    const value = { method: 'GET', kind: 'inventory' }
    if (url.searchParams.has('provider')) {
      const provider = url.searchParams.get('provider')
      if (!isProviderId(provider)) throwInvalid('provider is not enabled')
      value.provider = provider
    }
    if (url.searchParams.has('force')) {
      if (url.searchParams.get('force') !== '1') throwInvalid('force must be 1')
      value.force = true
    } else {
      value.force = false
    }
    if (url.searchParams.has('operationId')) {
      const operationId = url.searchParams.get('operationId')
      value.operationId = expectUuid(operationId, 'operationId')
      value.kind = 'operation'
      if (value.force) throwInvalid('force cannot be combined with operationId')
    }
    return ok(value)
  } catch (error) {
    if (error instanceof AccountsValidationError) {
      return fail(error.code, error.message.replace(/^.*?: /, ''), { status: error.status })
    }
    return fail('INTERNAL')
  }
}

/** Dispatch by method for callers that want one entry point. */
export function parseAccountsRequest(request, options = {}) {
  const method = String(request?.method ?? 'GET').toUpperCase()
  if (method === 'GET') return parseAccountsQuery(request, options)
  if (method === 'POST') return parseAccountsAction(request, options)
  return fail('METHOD_NOT_ALLOWED', 'method', { status: TRANSPORT_ERROR_HTTP.METHOD_NOT_ALLOWED })
}

/**
 * Token bucket with a fake-clock seam for tests. One instance is one plugin
 * lifetime; keys separate principals, and poll keys add the operation id.
 */
export function createRateLimiter(options = {}) {
  const table = options.limits ?? RATE_LIMITS
  const now = typeof options.now === 'function' ? options.now : Date.now
  const buckets = new Map()

  function config(kind) {
    const entry = table[kind] ?? RATE_LIMITS[kind]
    if (!entry) throw new TypeError('unknown rate bucket')
    return entry
  }

  function take(kind, key = 'default', cost = 1) {
    const entry = config(kind)
    const at = Number(now())
    if (!Number.isFinite(at)) throw new TypeError('rate clock must be finite')
    const id = `${kind}:${String(key)}`
    let bucket = buckets.get(id)
    if (!bucket) {
      bucket = { tokens: entry.burst, at }
      buckets.set(id, bucket)
    } else if (at > bucket.at) {
      const refill = ((at - bucket.at) * entry.perMinute) / 60_000
      bucket.tokens = Math.min(entry.burst, bucket.tokens + refill)
      bucket.at = at
    }
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost
      return { ok: true, kind, remaining: Math.floor(bucket.tokens), retryAfterMs: 0 }
    }
    const missing = cost - bucket.tokens
    const retryAfterMs = Math.max(1, Math.ceil((missing * 60_000) / entry.perMinute))
    return {
      ok: false,
      kind,
      code: 'RATE_LIMITED',
      status: TRANSPORT_ERROR_HTTP.RATE_LIMITED,
      message: SAFE_MESSAGE.RATE_LIMITED,
      retryAfterMs,
      remaining: 0,
    }
  }

  function reset() {
    buckets.clear()
  }

  return { take, reset, get size() { return buckets.size } }
}

/**
 * Pending-operation caps from B.4. The manager/pending service owns the actual
 * records; this helper is the single closed check the API/action layer uses so
 * the numbers cannot drift between modules.
 */
export function checkPendingCaps(counts = {}, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) }
  const pending = Number(counts.pending ?? 0)
  const storePending = Number(counts.storePending ?? 0)
  const retryAfterMs = Number.isFinite(options.retryAfterMs)
    ? Math.max(1, Math.ceil(options.retryAfterMs))
    : 1_000
  if (Number.isFinite(pending) && pending >= limits.maxPendingOperations) {
    return {
      ok: false,
      code: 'RATE_LIMITED',
      status: TRANSPORT_ERROR_HTTP.RATE_LIMITED,
      message: SAFE_MESSAGE.RATE_LIMITED,
      retryAfterMs,
    }
  }
  if (Number.isFinite(storePending) && storePending >= limits.maxPendingPerStore) {
    return {
      ok: false,
      code: 'RATE_LIMITED',
      status: TRANSPORT_ERROR_HTTP.RATE_LIMITED,
      message: SAFE_MESSAGE.RATE_LIMITED,
      retryAfterMs,
    }
  }
  return { ok: true }
}
