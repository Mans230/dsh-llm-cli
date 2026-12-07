/**
 * Durable, non-secret account registry.
 *
 * The file holds only aliases and non-secret locators (a home path, a provider
 * and credential id, a Hermes entry id). No token, key, password or raw CLI
 * output may enter it. Writes use the same discipline as
 * `src/command-bridge/session-map.js`: mkdir 0700, temp file 0600, rename over
 * the target, and a stat+digest signature that reloads a sibling's write
 * before every read or write. A corrupt file degrades to an empty registry and
 * sets `degraded`, because an empty file is today's single-account behavior.
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, posix, resolve, sep, win32 } from 'node:path'
import {
  AUTH_TYPES,
  AccountError,
  BINDING_KINDS,
  ERROR_CODES,
  MAX_ACCOUNTS_PER_PROVIDER,
  MAX_ID_LENGTH,
  MAX_LABEL_LENGTH,
  PROVIDERS,
  REGISTRY_VERSION,
  SOURCES,
  isProviderId,
} from './types.js'
import { createStoreLocks } from './locks.js'

/** Files up to this size get a content digest in their change signature. */
const SIGNATURE_DIGEST_LIMIT_BYTES = 1024n * 1024n

/** Default registry location, beside the other `~/.dsh` private state. */
export function defaultAccountRegistryFile() {
  const base = process.env.USERPROFILE ?? process.env.HOME ?? homedir()
  return join(base, '.dsh', 'llm-cli-accounts.json')
}

/**
 * Private lock root used when the caller does not inject the process-wide
 * `createStoreLocks` instance. It sits beside the registry so every process
 * opening that file reaches the same lock domain without a second registry
 * database or a fixed shared temp name.
 */
function defaultRegistryLockRoot(file) {
  return join(dirname(file), '.llm-cli-locks')
}

/** Default profile root used for binding path validation. */
function defaultProfileRoot() {
  return process.env.USERPROFILE ?? process.env.HOME ?? homedir()
}

/** FNV-1a over the raw text: cheap, stable, only used for change detection. */
function digestOf(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16)
}

/** Path flavour for validation, so a test can pin `platform` on any host. */
function pathApiFor(platform) {
  return platform === 'win32' ? win32 : posix
}

/** Strip the trailing dots and spaces Win32 silently ignores per segment. */
function stripWin32Segment(segment) {
  return segment.replace(/[. ]+$/, '')
}

/**
 * Comparison key for a Win32 path. Folds case and the trailing dot/space form
 * Win32 resolves silently. Returns undefined for a spelling with no canonical
 * counterpart: an alternate data stream (`:`) or a UNC/device/drive-relative
 * form. An 8.3 short name is rejected separately on the final segment.
 *
 * @param {string} value
 * @returns {string|undefined}
 */
function win32ComparisonKey(value) {
  let text = typeof value === 'string' ? value.trim() : ''
  if (text.startsWith('\\\\?\\')) text = text.slice(4)
  const match = /^([A-Za-z]:)(?:[\\/](.*))?$/.exec(text)
  if (!match) return undefined // UNC/device/drive-relative spellings
  const drive = match[1].toLowerCase()
  const rest = match[2] ?? ''
  if (rest.includes(':')) return undefined // alternate data stream
  const segments = rest.split(/[\\/]+/).filter((segment) => segment !== '')
  const folded = []
  for (const segment of segments) {
    const stripped = stripWin32Segment(segment)
    if (stripped === '' || stripped === '.' || stripped === '..') return undefined
    folded.push(stripped.toLowerCase())
  }
  return folded.length === 0 ? `${drive}\\` : `${drive}\\${folded.join('\\')}`
}

/** Final segment of a path, for the 8.3 short-name check. */
function finalSegmentOf(value) {
  const segments = value.split(/[\\/]+/).filter((segment) => segment !== '')
  return segments.length === 0 ? '' : segments[segments.length - 1]
}

/** Platform-specific canonical form used only for equality/containment. */
function canonicalPath(value, platform) {
  return platform === 'win32' ? win32ComparisonKey(value) : resolve(value)
}

function samePath(left, right, platform) {
  const foldedLeft = canonicalPath(left, platform)
  const foldedRight = canonicalPath(right, platform)
  return foldedLeft !== undefined && foldedLeft === foldedRight
}

function isWithin(child, root, platform) {
  const foldedChild = canonicalPath(child, platform)
  const foldedRoot = canonicalPath(root, platform)
  if (foldedChild === undefined || foldedRoot === undefined) return false
  const separator = platform === 'win32' ? '\\' : sep
  const prefix = foldedRoot.endsWith(separator) ? foldedRoot : `${foldedRoot}${separator}`
  return foldedChild === foldedRoot || foldedChild.startsWith(prefix)
}

/**
 * Real path of an existing directory, or undefined when the path is missing or
 * is not a directory. A file is never followed, so this cannot expose or
 * resolve into a file that merely happens to sit at the binding path.
 */
function realDirectoryPath(value) {
  try {
    const stat = statSync(value, { throwIfNoEntry: false })
    if (!stat || !stat.isDirectory()) return undefined
    return realpathSync(value)
  } catch {
    return undefined
  }
}

/** Accept `accountsRoot` or `accountsRoots` as a string or array; keep absolute only. */
function normalizeRoots(value) {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value]
  const roots = []
  for (const candidate of values) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (trimmed === '' || !isAbsolute(trimmed)) continue
    roots.push(normalize(trimmed))
  }
  return roots
}

/** Strip control characters and collapse runs of whitespace in a label. */
function cleanLabel(value) {
  if (typeof value !== 'string') return undefined
  const text = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (text === '') return undefined
  return text.length > MAX_LABEL_LENGTH ? text.slice(0, MAX_LABEL_LENGTH) : text
}

/** Non-empty bounded string for ids, provider ids and profile names. */
function cleanText(value, maxLength = MAX_ID_LENGTH) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || text.length > maxLength) return undefined
  if (/[\u0000-\u001f\u007f]/.test(text)) return undefined
  return text
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate a `grokHome`/`codexHome` binding path.
 *
 * Requirements: absolute, already in its own normalized form, no `..` segment,
 * inside the user profile root (or an explicit `accountsRoot` allowlist), not a
 * filesystem/profile/accounts root itself, and never one of the two host
 * default homes (`~/.grok`, `~/.codex`) — those exist only as
 * `binding.kind: "default"`, which structurally makes "Remove" unable to
 * delete the host default home.
 *
 * On Win32 the spelling is also folded for case, per-segment trailing dots and
 * spaces, alternate data streams and 8.3 short names; an existing directory is
 * re-checked through its real path so a reparse point cannot rename a default
 * home. POSIX keeps the lexical checks only.
 *
 * @returns {string|undefined} normalized path, or undefined when rejected
 */
export function validateBindingPath(value, options = {}) {
  if (typeof value !== 'string') return undefined
  const platform = options.platform ?? process.platform
  const api = pathApiFor(platform)
  const profileRoot = options.profileRoot ?? defaultProfileRoot()
  const accountsRoots = normalizeRoots(options.accountsRoots ?? options.accountsRoot)
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.includes('\u0000')) return undefined
  if (!api.isAbsolute(trimmed)) return undefined
  // Equality with `normalize` rejects mixed separators, doubled separators and
  // a trailing separator: a path the caller had to clean up is not canonical.
  if (api.normalize(trimmed) !== trimmed) return undefined
  if (trimmed.split(/[\\/]+/).includes('..')) return undefined
  // A Win32 spelling that only resolves through an alias (ADS, 8.3 short name)
  // is refused outright: it names a directory without naming it canonically.
  // Only the final segment matters for naming the home itself; intermediate
  // short names are covered by the realpath comparison below.
  if (platform === 'win32') {
    if (win32ComparisonKey(trimmed) === undefined) return undefined
    // Tail-anchored on the final segment: an 8.3 short name ends in `~<digit>`.
    if (/~\d+$/.test(finalSegmentOf(trimmed))) return undefined
  }
  const resolved = api.resolve(trimmed)
  // A filesystem root (POSIX `/`, Windows `C:\`, UNC share root) has no parent.
  if (api.dirname(resolved) === resolved) return undefined
  const roots = [profileRoot, ...accountsRoots].filter((root) => typeof root === 'string' && root !== '')
  let inside = false
  for (const root of roots) {
    if (samePath(resolved, root, platform)) return undefined // the root itself
    if (isWithin(resolved, root, platform)) inside = true
  }
  if (!inside) return undefined
  for (const name of ['.grok', '.codex']) {
    const defaultHome = api.join(profileRoot, name)
    if (samePath(resolved, defaultHome, platform)) return undefined
    // A binding *under* the default home is also the host default's data
    // (`~/.codex/sessions`), so it must not be representable as a separate
    // removable account either.
    if (isWithin(resolved, defaultHome, platform)) return undefined
  }
  // Win32 also resolves a path through reparse points and case/alias folding
  // that the lexical checks cannot see. Re-check only when the target exists
  // as a directory; a file at the path is never followed.
  if (platform === 'win32') {
    const real = realDirectoryPath(resolved)
    if (real !== undefined) {
      const realProfileRoot = realDirectoryPath(profileRoot)
      if (realProfileRoot !== undefined && samePath(real, realProfileRoot, platform)) return undefined
      for (const name of ['.grok', '.codex']) {
        const realDefault = realDirectoryPath(api.join(profileRoot, name))
        if (realDefault === undefined) continue
        if (samePath(real, realDefault, platform)) return undefined
        if (isWithin(real, realDefault, platform)) return undefined
      }
    }
  }
  return trimmed
}

/** `apiKey: true` is the only non-secret flag a home binding may persist. */
function apiKeyFlag(raw) {
  return raw.apiKey === true ? { apiKey: true } : {}
}

function normalizeBinding(raw, context) {
  if (!isPlainObject(raw)) return { error: 'invalid' }
  if (!BINDING_KINDS.includes(raw.kind)) return { error: 'unknown-kind' }
  switch (raw.kind) {
    case 'default':
      return { binding: { kind: 'default', ...apiKeyFlag(raw) } }
    case 'grokHome': {
      const grokHome = validateBindingPath(raw.grokHome, context)
      return grokHome ? { binding: { kind: 'grokHome', grokHome, ...apiKeyFlag(raw) } } : { error: 'invalid' }
    }
    case 'codexHome': {
      const codexHome = validateBindingPath(raw.codexHome, context)
      return codexHome ? { binding: { kind: 'codexHome', codexHome } } : { error: 'invalid' }
    }
    case 'ompCredential': {
      const providerId = cleanText(raw.providerId)
      const credentialId = Number.isSafeInteger(raw.credentialId) ? raw.credentialId : undefined
      if (!providerId || credentialId === undefined) return { error: 'invalid' }
      const profile = raw.profile === undefined || raw.profile === null ? null : cleanText(raw.profile)
      if (raw.profile !== undefined && raw.profile !== null && !profile) return { error: 'invalid' }
      return { binding: { kind: 'ompCredential', providerId, credentialId, profile } }
    }
    case 'opencodeCredential': {
      const integrationId = cleanText(raw.integrationId)
      const credentialId = cleanText(raw.credentialId)
      if (!integrationId || !credentialId) return { error: 'invalid' }
      return { binding: { kind: 'opencodeCredential', integrationId, credentialId } }
    }
    case 'hermesCredential': {
      const providerId = cleanText(raw.providerId)
      const entryId = cleanText(raw.entryId)
      if (!providerId || !entryId) return { error: 'invalid' }
      const profile = raw.profile === undefined || raw.profile === null ? null : cleanText(raw.profile)
      if (raw.profile !== undefined && raw.profile !== null && !profile) return { error: 'invalid' }
      return { binding: { kind: 'hermesCredential', providerId, entryId, profile } }
    }
    default:
      return { error: 'unknown-kind' }
  }
}

/**
 * Project one raw row through the allowlist. Unknown fields are dropped, an
 * unknown binding kind or an invalid locator drops the row.
 *
 * @param {unknown} raw
 * @param {{profileRoot?: string, accountsRoots?: string[], platform?: string, nowValue?: number}} context
 * @returns {{row?: import('./types.js').AccountRow, error?: 'unknown-kind'|'invalid'}}
 */
function normalizeAccountRow(raw, context) {
  if (!isPlainObject(raw)) return { error: 'invalid' }
  const id = cleanText(raw.id)
  if (!id || !isProviderId(raw.provider)) return { error: 'invalid' }
  const provider = raw.provider
  const prefix = `${provider}:`
  if (!id.startsWith(prefix) || id.length === prefix.length) return { error: 'invalid' }
  // `<provider>:default` is synthesized in memory, never persisted. Allowing it
  // would duplicate the default row on every list+defaults merge.
  if (id.endsWith(':default')) return { error: 'reserved' }
  const label = cleanLabel(raw.label)
  if (!label) return { error: 'invalid' }
  const bindingResult = normalizeBinding(raw.binding, context)
  if (!bindingResult.binding) return { error: bindingResult.error }
  if (!PROVIDERS[provider].bindingKinds.includes(bindingResult.binding.kind)) return { error: 'invalid' }
  const now = finiteOr(context.nowValue, Date.now())
  const createdAt = finiteOr(raw.createdAt, now)
  return {
    row: {
      id,
      provider,
      label,
      binding: bindingResult.binding,
      authType: AUTH_TYPES.includes(raw.authType) ? raw.authType : 'unknown',
      createdAt,
      updatedAt: finiteOr(raw.updatedAt, createdAt),
      lastUsedAt: typeof raw.lastUsedAt === 'number' && Number.isFinite(raw.lastUsedAt) ? raw.lastUsedAt : null,
      source: SOURCES.includes(raw.source) ? raw.source : 'manual',
    },
  }
}

/**
 * Keep only selections that name a persisted row for that provider, or the
 * synthesized `<provider>:default` route. A hand-edited dangling selection is
 * removed instead of surviving into spawn resolution.
 *
 * @param {unknown} raw
 * @param {import('./types.js').AccountRow[]} accounts
 */
function normalizeSelection(raw, accounts) {
  const selection = {}
  if (!isPlainObject(raw)) return selection
  const known = new Set(accounts.map((row) => row.id))
  for (const [provider, value] of Object.entries(raw)) {
    if (!isProviderId(provider)) continue
    const id = cleanText(value)
    if (!id || !id.startsWith(`${provider}:`) || id.length === provider.length + 1) continue
    const isDefault = id === `${provider}:default`
    if (!isDefault && !known.has(id)) continue
    selection[provider] = id
  }
  return selection
}

/**
 * Strict allowlist projection of a parsed registry document. The return value
 * is always `{version: 1, accounts, selection}`; dropped rows and caps are
 * reported through `logger.warn` with no field values (never a path, label or
 * credential id).
 *
 * @param {unknown} raw
 * @param {{profileRoot?: string, accountsRoots?: string[], accountsRoot?: string|string[], platform?: string, now?: number|(() => number), logger?: {warn?: (message: string) => void}}} [options]
 * @returns {import('./types.js').RegistryDocument}
 */
export function normalizeRegistry(raw, options = {}) {
  const nowValue = typeof options.now === 'function' ? options.now() : finiteOr(options.now, Date.now())
  const context = {
    profileRoot: options.profileRoot ?? defaultProfileRoot(),
    accountsRoots: normalizeRoots(options.accountsRoots ?? options.accountsRoot),
    platform: options.platform ?? process.platform,
    nowValue,
  }
  const logger = options.logger
  const warned = new Set()
  const warn = (message) => {
    if (warned.has(message)) return
    warned.add(message)
    logger?.warn?.(message)
  }

  if (!isPlainObject(raw)) return { version: REGISTRY_VERSION, accounts: [], selection: {} }

  const rawAccounts = Array.isArray(raw.accounts) ? raw.accounts : []
  const byId = new Map()
  let droppedUnknown = false
  let droppedInvalid = false
  for (const candidate of rawAccounts) {
    const result = normalizeAccountRow(candidate, context)
    if (!result.row) {
      if (result.error === 'unknown-kind') droppedUnknown = true
      else droppedInvalid = true
      continue
    }
    // Last duplicate wins but keeps the first insertion position, so a
    // hand-edited file cannot reorder rows by duplicating an id.
    byId.set(result.row.id, result.row)
  }
  if (droppedUnknown) warn('accounts: dropped account row with unknown binding kind')
  if (droppedInvalid) warn('accounts: dropped invalid account row')

  const accounts = []
  const counts = new Map()
  let capped = false
  for (const row of byId.values()) {
    const count = counts.get(row.provider) ?? 0
    if (count >= MAX_ACCOUNTS_PER_PROVIDER) {
      capped = true
      continue
    }
    counts.set(row.provider, count + 1)
    accounts.push(row)
  }
  if (capped) warn('accounts: provider account limit reached; extra rows dropped')

  return { version: REGISTRY_VERSION, accounts, selection: normalizeSelection(raw.selection, accounts) }
}

/**
 * Run `fn` after every earlier mutation of the same registry file settles.
 * The key is per file, so two `createAccountRegistry` instances in one process
 * serialize their load-mutate-save cycles instead of clobbering each other.
 */
const registryTails = new Map()
function withRegistryLock(key, fn) {
  const previous = registryTails.get(key) ?? Promise.resolve()
  const run = previous.then(() => fn())
  const tail = run.then(() => undefined, () => undefined)
  registryTails.set(key, tail)
  return run.finally(() => {
    if (registryTails.get(key) === tail) registryTails.delete(key)
  })
}

function cloneRow(row) {
  return { ...row, binding: { ...row.binding } }
}

/**
 * Create a registry backed by `file` (default `~/.dsh/llm-cli-accounts.json`).
 *
 * Reads are synchronous and reload when a sibling changed the file. Mutations
 * are asynchronous and serialized per file; each one reloads before mutating
 * and saves atomically afterwards.
 *
 * @param {{
 *   file?: string,
 *   profileRoot?: string,
 *   accountsRoot?: string|string[],
 *   accountsRoots?: string|string[],
 *   platform?: string,
 *   now?: () => number,
 *   logger?: {warn?: (message: string) => void},
 *   locks?: {withRegistryWrite: Function},
 *   lockRoot?: string,
 *   __test?: {beforeRename?: (temp: string, target: string) => void, renameFile?: (temp: string, target: string) => void},
 * }} [options]
 */
export function createAccountRegistry({
  file = defaultAccountRegistryFile(),
  profileRoot = defaultProfileRoot(),
  accountsRoot,
  accountsRoots,
  platform = process.platform,
  now = Date.now,
  logger,
  locks,
  lockRoot,
  __test,
} = {}) {
  if (typeof file !== 'string' || file.trim() === '' || !isAbsolute(file)) {
    throw new AccountError(ERROR_CODES.INVALID_INPUT, 'registry file must be an absolute path')
  }
  if (locks !== undefined && (locks === null || typeof locks.withRegistryWrite !== 'function')) {
    throw new AccountError(ERROR_CODES.INVALID_INPUT, 'locks must provide withRegistryWrite')
  }
  if (lockRoot !== undefined && (typeof lockRoot !== 'string' || lockRoot.trim() === '' || !isAbsolute(lockRoot))) {
    throw new AccountError(ERROR_CODES.INVALID_INPUT, 'lockRoot must be an absolute path')
  }
  const target = file
  const roots = normalizeRoots(accountsRoots ?? accountsRoot)
  const context = { profileRoot, accountsRoots: roots, platform, nowValue: now(), logger }
  const lockKey = canonicalPath(resolve(target), platform) ?? resolve(target)
  const beforeRename = typeof __test?.beforeRename === 'function' ? __test.beforeRename : undefined
  const renameFile = typeof __test?.renameFile === 'function' ? __test.renameFile : renameSync

  // One write lease per registry file, shared by every process through the
  // lock root. Construct lazily so merely opening a missing registry for a read
  // does not create directories. A caller (WP05 wiring) can inject the same
  // createStoreLocks instance used for store leases; otherwise the file's own
  // private lock root keeps sibling processes in one domain.
  let writeLocks = locks
  const transactionLocks = () => {
    if (!writeLocks) {
      writeLocks = createStoreLocks({
        lockRoot: lockRoot ?? defaultRegistryLockRoot(target),
        platform,
        now,
        logger,
      })
    }
    return writeLocks
  }
  const withWriteLease = (fn) => transactionLocks().withRegistryWrite(target, fn)

  /** @type {import('./types.js').AccountRow[]} */
  let accounts = []
  /** @type {Partial<Record<string, string>>} */
  let selection = {}
  let degraded = false
  /** @type {'corrupt'|'shape'|'version'|'unreadable'|null} */
  let degradedReason = null
  let migrationNeeded = false
  /** @type {string|undefined} */
  let signature

  const statBase = () => {
    try {
      const stat = statSync(target, { bigint: true, throwIfNoEntry: false })
      if (!stat) return { key: 'missing', size: 0n, unavailable: true }
      return { key: `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}:${stat.ino}`, size: stat.size, unavailable: false }
    } catch (error) {
      // ENOENT is a normal empty registry; EACCES/EBUSY/EISDIR mean the file is
      // there but unreadable and must never be treated as safe to overwrite.
      if (error?.code === 'ENOENT') return { key: 'missing', size: 0n, unavailable: true }
      return { key: 'unreadable', size: 0n, unavailable: true }
    }
  }

  const signatureOf = (base, text) => {
    if (base.key === 'missing') return 'missing'
    const digest = base.size <= SIGNATURE_DIGEST_LIMIT_BYTES ? digestOf(text) : ''
    return `${base.key}#${digest}`
  }

  const currentSignature = () => {
    const base = statBase()
    if (base.unavailable) return base.key
    try {
      return signatureOf(base, readFileSync(target, 'utf8'))
    } catch {
      return base.key
    }
  }

  const snapshot = () => ({
    version: REGISTRY_VERSION,
    accounts: accounts.map(cloneRow),
    selection: { ...selection },
    degraded,
    degradedReason,
  })

  const load = () => {
    degraded = false
    degradedReason = null
    migrationNeeded = false
    const base = statBase()
    let text
    try {
      text = readFileSync(target, 'utf8')
    } catch (error) {
      accounts = []
      selection = {}
      signature = base.key
      // ENOENT is today's empty-registry behavior. Anything else is a file we
      // must not overwrite: degrade read-only until an explicit reset().
      if (error?.code !== 'ENOENT') {
        degraded = true
        degradedReason = 'unreadable'
        logger?.warn?.('accounts: registry is unreadable; using an empty registry')
      }
      return snapshot()
    }
    // Sign before parsing so a corrupt file is not re-read on every get().
    signature = signatureOf(base, text)
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      accounts = []
      selection = {}
      degraded = true
      degradedReason = 'corrupt'
      logger?.warn?.('accounts: registry is corrupt; using an empty registry')
      return snapshot()
    }
    if (!isPlainObject(parsed)) {
      accounts = []
      selection = {}
      degraded = true
      degradedReason = 'shape'
      logger?.warn?.('accounts: registry is not an object; using an empty registry')
      return snapshot()
    }
    if (Object.hasOwn(parsed, 'version') && parsed.version !== REGISTRY_VERSION) {
      accounts = []
      selection = {}
      degraded = true
      degradedReason = 'version'
      logger?.warn?.('accounts: unsupported registry version; using an empty registry')
      return snapshot()
    }
    if (!Object.hasOwn(parsed, 'version')) migrationNeeded = true
    const normalized = normalizeRegistry(parsed, {
      profileRoot,
      accountsRoots: roots,
      platform,
      now,
      logger,
    })
    accounts = normalized.accounts
    selection = normalized.selection
    return snapshot()
  }

  const save = () => {
    const directory = dirname(target)
    const created = !existsSync(directory)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (created) {
      try {
        chmodSync(directory, 0o700)
      } catch {
        // Best effort: Windows ignores POSIX modes; the ACL is the real boundary.
      }
    }
    const payload = {
      version: REGISTRY_VERSION,
      accounts: accounts.map(cloneRow),
      selection: { ...selection },
    }
    const text = `${JSON.stringify(payload, null, 2)}\n`
    // A unique temp per writer: two processes must never write the same temp
    // path, even though the final rename is last-write-wins.
    const temp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(temp, text, { mode: 0o600 })
      try {
        chmodSync(temp, 0o600)
      } catch {
        // Best effort on platforms without POSIX modes.
      }
      // Test-only observation/fault point; production never supplies it.
      if (beforeRename) beforeRename(temp, target)
      renameFile(temp, target)
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {
        // The rename may already have consumed the temp file.
      }
      throw error
    }
    const base = statBase()
    signature = base.key === 'missing' ? 'unknown' : signatureOf(base, text)
    // A successful save replaced whatever was on disk with a valid document.
    degraded = false
    degradedReason = null
  }

  const reloadIfChanged = () => {
    if (currentSignature() === signature) return false
    load()
    return true
  }

  const mutate = (fn) =>
    withRegistryLock(lockKey, () =>
      withWriteLease(() => {
        // The lease spans the fresh reload, the caller's pure mutation and the
        // unique-temp rename. A sibling process cannot load between our reload
        // and our write, so concurrent upsert/remove/select cannot lose an
        // update; the reload also catches bytes changed by a non-cooperating
        // writer while we waited for admission.
        load()
        // A corrupt, future-version or unreadable file is read-only. Writing
        // the normalized empty state over it would silently destroy every
        // mapping; the caller must reset() (quarantine) first.
        if (degraded) {
          throw new AccountError(
            ERROR_CODES.REGISTRY_DEGRADED,
            'account registry is degraded; reset it before mutating',
          )
        }
        let outcome
        try {
          outcome = fn()
        } catch (error) {
          // A rejected mutation must not leave a partly changed cache visible.
          load()
          throw error
        }
        if (outcome.changed) {
          try {
            save()
          } catch (error) {
            // The rename did not replace the target; resync the in-memory view
            // with the bytes that are still on disk instead of serving an
            // unpersisted row.
            load()
            throw error
          }
        }
        return outcome.value
      }),
    )

  const validateId = (id) => {
    if (typeof id !== 'string') return undefined
    const text = id.trim()
    if (text === '' || text.length > MAX_ID_LENGTH) return undefined
    return text
  }

  // Load eagerly, then migrate a version-absent file to the v1 envelope. The
  // migration is a mapping only: it never invents rows or touches CLI stores.
  // The synchronous constructor cannot await the cross-process lease, so it
  // only writes when the bytes it parsed are still the current bytes. Every
  // later mutation re-reads and writes under the lease.
  load()
  if (migrationNeeded && !degraded && currentSignature() === signature) save()

  return {
    /** Absolute registry path (host-only information; never send remotely). */
    file: target,

    /** True after a parse/version/unreadable failure degraded the registry. */
    get degraded() {
      return degraded
    },

    /** Reason for the degraded state, or null when the registry is healthy. */
    get degradedReason() {
      return degradedReason
    },

    /**
     * Quarantine the current file (if any) and start from an empty v1 registry.
     * The only way out of a degraded/read-only state; explicit by design.
     *
     * @returns {Promise<{ok: true, quarantined: boolean}>}
     */
    async reset() {
      return withRegistryLock(lockKey, () =>
        withWriteLease(() => {
          load()
          let quarantined = false
          if (existsSync(target)) {
            const quarantine = `${target}.corrupt-${Date.now()}-${process.pid}-${randomBytes(4).toString('hex')}`
            try {
              renameSync(target, quarantine)
              quarantined = true
            } catch (error) {
              throw new AccountError(
                ERROR_CODES.REGISTRY_DEGRADED,
                'could not quarantine the degraded registry',
                { cause: error },
              )
            }
          }
          accounts = []
          selection = {}
          degraded = false
          degradedReason = null
          migrationNeeded = false
          signature = 'missing'
          save()
          return { ok: true, quarantined }
        }),
      )
    },

    /** Re-read from disk and return the full snapshot. */
    load() {
      return load()
    },

    /** @param {string} [provider] */
    list(provider) {
      reloadIfChanged()
      const rows = provider === undefined ? accounts : accounts.filter((row) => row.provider === provider)
      return rows.map(cloneRow)
    },

    /** @param {string} id */
    get(id) {
      reloadIfChanged()
      if (typeof id !== 'string') return undefined
      const row = accounts.find((candidate) => candidate.id === id)
      return row ? cloneRow(row) : undefined
    },

    /**
     * Insert or replace one row. Rejects unknown providers, a malformed binding,
     * a label over 200 characters, and a new row above the 64-per-provider cap.
     *
     * @param {import('./types.js').AccountRow} account
     * @returns {Promise<import('./types.js').AccountRow>}
     */
    async upsert(account) {
      if (!isPlainObject(account)) {
        throw new AccountError(ERROR_CODES.INVALID_INPUT, 'invalid account row')
      }
      // A load may truncate a hand-edited label, but an explicit write above
      // the cap is refused instead of silently shortened.
      if (typeof account.label === 'string' && account.label.length > MAX_LABEL_LENGTH) {
        throw new AccountError(ERROR_CODES.INVALID_INPUT, 'account label is too long')
      }
      // `<provider>:default` is synthesized, never persisted.
      if (typeof account.id === 'string' && account.id.endsWith(':default')) {
        throw new AccountError(ERROR_CODES.INVALID_INPUT, 'reserved account id')
      }
      return mutate(() => {
        const nowValue = now()
        const normalized = normalizeAccountRow(account, { ...context, nowValue })
        if (!normalized.row) {
          throw new AccountError(ERROR_CODES.INVALID_INPUT, 'invalid account row')
        }
        const next = normalized.row
        const index = accounts.findIndex((row) => row.id === next.id)
        const existing = index >= 0 ? accounts[index] : undefined
        if (!existing && accounts.filter((row) => row.provider === next.provider).length >= MAX_ACCOUNTS_PER_PROVIDER) {
          throw new AccountError(ERROR_CODES.INVALID_INPUT, 'account limit reached for provider')
        }
        const requestedUpdatedAt =
          typeof account.updatedAt === 'number' && Number.isFinite(account.updatedAt) ? account.updatedAt : 0
        const merged = {
          ...next,
          createdAt: existing ? existing.createdAt : next.createdAt,
          // Never let a caller-supplied stale value move the clock backwards.
          updatedAt: Math.max(nowValue, existing ? existing.updatedAt : 0, requestedUpdatedAt),
          lastUsedAt:
            typeof account.lastUsedAt === 'number' && Number.isFinite(account.lastUsedAt)
              ? account.lastUsedAt
              : existing
                ? existing.lastUsedAt
                : null,
          authType: AUTH_TYPES.includes(account.authType) ? account.authType : existing?.authType ?? 'unknown',
          source: SOURCES.includes(account.source) ? account.source : existing?.source ?? 'manual',
        }
        if (index >= 0) accounts[index] = merged
        else accounts.push(merged)
        return { changed: true, value: cloneRow(merged) }
      })
    },

    /**
     * Remove one row and any selection that pointed at it.
     *
     * @param {string} id
     * @returns {Promise<boolean>} true when a row was removed
     */
    async remove(id) {
      const text = validateId(id)
      if (!text) throw new AccountError(ERROR_CODES.INVALID_INPUT, 'invalid account id')
      return mutate(() => {
        const index = accounts.findIndex((row) => row.id === text)
        if (index < 0) return { changed: false, value: false }
        const [removed] = accounts.splice(index, 1)
        if (selection[removed.provider] === removed.id) delete selection[removed.provider]
        return { changed: true, value: true }
      })
    },

    /**
     * Set (or with `null`, clear) the route-level account used by the next
     * spawn. The synthesized `<provider>:default` row is always selectable even
     * though it is never persisted.
     *
     * @param {string} provider
     * @param {string|null} id
     * @returns {Promise<string|null>}
     */
    async select(provider, id) {
      if (!isProviderId(provider)) {
        throw new AccountError(ERROR_CODES.INVALID_INPUT, 'unknown provider')
      }
      return mutate(() => {
        if (id === null || id === undefined || id === '') {
          if (selection[provider] === undefined) return { changed: false, value: null }
          delete selection[provider]
          return { changed: true, value: null }
        }
        const text = validateId(id)
        if (!text || !text.startsWith(`${provider}:`)) {
          throw new AccountError(ERROR_CODES.INVALID_INPUT, 'invalid account id')
        }
        const isDefault = text === `${provider}:default`
        if (!isDefault && !accounts.some((row) => row.id === text)) {
          throw new AccountError(ERROR_CODES.INVALID_INPUT, 'unknown account for provider')
        }
        if (selection[provider] === text) return { changed: false, value: text }
        selection[provider] = text
        return { changed: true, value: text }
      })
    },

    /**
     * Route-level selection. With no argument returns a copy of the whole map;
     * with a provider returns that provider's selected id or undefined.
     *
     * @param {string} [provider]
     */
    selection(provider) {
      reloadIfChanged()
      if (provider !== undefined) return selection[provider]
      return { ...selection }
    },

    /**
     * In-memory default rows for enabled routes that have no explicit registry
     * row ("the pre-existing single sign-in"). Never written to disk; selecting
     * one is what pins it. A `null`/`false`/`{enabled:false}` route is disabled.
     *
     * @param {Array<string|{provider?: string, id?: string, enabled?: boolean}|null|false>|Record<string, unknown>} routes
     * @returns {import('./types.js').AccountRow[]}
     */
    synthesizeDefaults(routes) {
      reloadIfChanged()
      const explicitProviders = new Set(accounts.map((row) => row.provider))
      let ids = []
      if (Array.isArray(routes)) {
        ids = routes
          .filter((route) => route !== null && route !== undefined && route !== false)
          .filter((route) => !(route && typeof route === 'object' && route.enabled === false))
          .map((route) => (typeof route === 'string' ? route : route?.provider ?? route?.id))
      } else if (isPlainObject(routes)) {
        ids = Object.keys(routes).filter((key) => {
          const value = routes[key]
          if (value === false || value === null || value === undefined) return false
          if (value && typeof value === 'object' && value.enabled === false) return false
          return true
        })
      }
      const stamp = now()
      const seen = new Set()
      const rows = []
      for (const id of ids) {
        if (!isProviderId(id) || seen.has(id) || explicitProviders.has(id)) continue
        seen.add(id)
        rows.push({
          id: `${id}:default`,
          provider: /** @type {import('./types.js').ProviderId} */ (id),
          label: 'Host default',
          binding: { kind: 'default' },
          authType: 'unknown',
          createdAt: stamp,
          updatedAt: stamp,
          lastUsedAt: null,
          source: 'discovered',
        })
      }
      return rows
    },
  }
}
