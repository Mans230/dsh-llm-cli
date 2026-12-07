/**
 * Codex command catalog loader.
 *
 * Codex exposes **no machine-readable slash-command catalog**. `codex --help`
 * lists CLI subcommands, `codex app-server` exposes thread/turn/config methods,
 * and the TUI `/` popup is the only source for the 60 builtin slash commands.
 * The shipped fixture is a versioned, sanitized capture of that popup.
 *
 * Execution is deliberately conservative:
 *
 * - `protocol` only for `/rename` (`thread/name/set`, verified) and `/usage`
 *   (`account/usage/read`, read-only and verified);
 * - `interactive` for the nine picker/editor commands;
 * - `pty` for everything else, including `/compact` (proven through the TUI,
 *   not through `thread/compact/start`), and `/compact` spends a model turn.
 *
 * The catalog is version-coupled: it is keyed by the DSH session and carries a
 * fingerprint of the fixture version, the running `codex --version`, and the
 * binary mtime. A fixture for another version, an unknown version, or an
 * unknown binary mtime degrades explicitly: the menu still parses so it can be
 * shown, but `assertExecutable()` refuses every command. An unknown command
 * name never reaches a PTY or a model turn.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertCodexBinding, normalizeCodexBinding } from './codex-session.js'

export const CODEX_PROVIDER = 'codex'
export const catalogScope = 'session'

/** The version whose TUI popup produced the shipped fixture. */
const CODEX_FIXTURE_VERSION = '0.172.0'

export const DEFAULT_FIXTURE_PATH = fileURLToPath(
  new URL('../fixtures/codex-commands-0.172.0.json', import.meta.url),
)

/**
 * Only these commands have a verified protocol path. `/usage` is read-only;
 * everything else, including `/compact`, stays on the PTY or interactive path
 * until the whole command path is proven.
 */
const PROTOCOL_COMMANDS = new Set(['rename', 'usage'])

/**
 * The nine picker/editor commands in the 0.172.0 fixture. They are also marked
 * `interactive` in the fixture, so a future capture can extend this set.
 */
export const INTERACTIVE_COMMANDS = new Set([
  'model',
  'permissions',
  'pets',
  'resume',
  'statusline',
  'theme',
  'title',
  'tui',
  'voice',
])

/** Read-only commands: `/usage` is the only one executed over protocol. */
const READ_ONLY_COMMANDS = new Set(['usage', 'status', 'pwd', 'diff', 'warnings', 'ps'])

/**
 * Commands that can start model work. `/compact` is the one the probe proved;
 * the rest are documented turn starters in the classification report and are
 * flagged so a driver budgets them rather than treating them as local.
 */
const TOKEN_SPENDING_COMMANDS = new Set([
  'compact',
  'review',
  'goal',
  'fork',
  'btw',
  'side',
  'recap',
  'init',
  'presets',
  'worktree',
  'agents',
  'subagents',
])

const SOURCE_MAP = {
  builtin: 'builtin',
  custom: 'custom',
  extension: 'plugin',
  file: 'file',
  markdown: 'file',
  plugin: 'plugin',
  project: 'file',
  skill: 'skill',
}

// Absolute-path redaction. The order matters: UNC before drive letters.
const WINDOWS_UNC = /\\\\[^\s"'<>|]+/g
const WINDOWS_ABSOLUTE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]*/g
// The prefix deliberately excludes `:` so `https://host/path` is not treated
// as a POSIX absolute path.
const POSIX_ABSOLUTE = /(^|[\s("'`=,\[])\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]*/g

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isSignal(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof value.addEventListener === 'function'
    && typeof value.aborted === 'boolean',
  )
}

function pickContext(...values) {
  for (const value of values) {
    if (isObject(value)) return value
  }
  return {}
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function firstNumber(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue
    const number = Number(value)
    if (Number.isFinite(number)) return number
  }
  return undefined
}

/**
 * Normalize a Codex version string to its numeric component.
 * `codex-cli 0.172.0` -> `0.172.0`; `unknown` -> `undefined`.
 */
function normalizeVersion(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || /^(unknown|n\/a|none)$/i.test(trimmed)) return undefined
  const match = trimmed.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/)
  return match ? match[1] : trimmed
}

function commandName(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/^\/+/, '').trim()
}

/**
 * Replace local absolute paths with `<path>`. The catalog is not expected to
 * contain paths, so this is defensive for future fixtures and captured hints.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function redactPaths(value) {
  if (value === undefined || value === null) return ''
  return String(value)
    .replace(WINDOWS_UNC, '<path>')
    .replace(WINDOWS_ABSOLUTE, '<path>')
    .replace(POSIX_ABSOLUTE, (match, prefix) => `${prefix}<path>`)
}

function mapSource(source) {
  const key = typeof source === 'string' ? source.trim().toLowerCase() : ''
  return SOURCE_MAP[key] || 'builtin'
}

/**
 * Classify an entry for the bridge. A TUI description is never enough to
 * promote a command to the protocol driver; only the verified set can.
 *
 * @param {{ name?: unknown, execution?: unknown }} command
 * @returns {'protocol' | 'pty' | 'interactive'}
 */
export function classifyExecution(command) {
  const name = commandName(command?.name)
  if (PROTOCOL_COMMANDS.has(name)) return 'protocol'
  if (command?.execution === 'interactive' || INTERACTIVE_COMMANDS.has(name)) return 'interactive'
  return 'pty'
}

function normalizeAliases(value) {
  if (!Array.isArray(value)) return []
  const aliases = []
  for (const entry of value) {
    const alias = commandName(entry)
    if (alias !== '' && !aliases.includes(alias)) aliases.push(alias)
  }
  return aliases
}

function normalizeSubcommand(entry) {
  if (!isObject(entry)) return null
  const name = commandName(entry.name)
  if (name === '') return null
  const subcommand = {
    name,
    description: redactPaths(entry.description),
  }
  if (typeof entry.usage === 'string' && entry.usage.trim().length > 0) {
    subcommand.usage = redactPaths(entry.usage)
  }
  return subcommand
}

function normalizeCommand(entry, index) {
  if (!isObject(entry)) {
    throw new TypeError(`Codex catalog entry at index ${index} is not an object`)
  }
  const name = commandName(entry.name)
  if (name === '') {
    throw new TypeError(`Codex catalog entry at index ${index} has no usable name`)
  }

  const command = {
    name,
    description: redactPaths(entry.description),
    source: mapSource(entry.source),
    execution: classifyExecution(entry),
  }

  const aliases = normalizeAliases(entry.aliases)
  if (aliases.length > 0) command.aliases = aliases

  const hint = firstString(entry.inputHint, entry.input?.hint, entry.hint)
  if (hint !== undefined) command.inputHint = redactPaths(hint)

  if (Array.isArray(entry.subcommands) && entry.subcommands.length > 0) {
    const subcommands = entry.subcommands.map(normalizeSubcommand).filter(Boolean)
    if (subcommands.length > 0) command.subcommands = subcommands
  }

  // Preserve the probe's evidence fields; they help the driver and reviewers
  // distinguish a candidate RPC hint from a proven command path.
  if (typeof entry.protocolHint === 'string' && entry.protocolHint.trim().length > 0) {
    command.protocolHint = redactPaths(entry.protocolHint)
  }
  if (typeof entry.protocolStatus === 'string' && entry.protocolStatus.trim().length > 0) {
    command.protocolStatus = entry.protocolStatus.trim()
  }
  if (entry.tuiVerified === true) command.tuiVerified = true
  if (entry.spendsTokens === true || TOKEN_SPENDING_COMMANDS.has(name)) command.spendsTokens = true
  if (entry.readOnly === true || READ_ONLY_COMMANDS.has(name)) command.readOnly = true

  return command
}

function extractEntries(payload) {
  if (Array.isArray(payload)) return payload
  if (!isObject(payload)) return null
  if (Array.isArray(payload.commands)) return payload.commands
  if (Array.isArray(payload.data?.commands)) return payload.data.commands
  if (Array.isArray(payload.result?.commands)) return payload.result.commands
  if (Array.isArray(payload.catalog?.commands)) return payload.catalog.commands
  return null
}

function fixtureVersionOf(payload, options) {
  const value = isObject(payload)
    ? firstString(payload.codexVersion, payload.fixtureVersion, options?.fixtureVersion)
    : firstString(options?.fixtureVersion)
  return normalizeVersion(value) ?? CODEX_FIXTURE_VERSION
}

function fingerprintOf(fixtureVersion, codexVersion, binaryMtime) {
  const version = normalizeVersion(codexVersion) ?? 'unknown'
  const mtime = binaryMtime === undefined ? 'unknown' : String(binaryMtime)
  return `${fixtureVersion ?? 'unknown'}:${version}:${mtime}`
}

function compatibilityReasons({ codexVersion, binaryMtime, fixtureVersion, requireMtime }) {
  const reasons = []
  if (codexVersion === undefined) {
    reasons.push('Codex version is unknown; the TUI command catalog cannot be verified against the installed binary')
  } else if (normalizeVersion(codexVersion) !== normalizeVersion(fixtureVersion)) {
    reasons.push(
      `Codex command catalog fixture is for ${fixtureVersion}, but the installed Codex is ${codexVersion}`,
    )
  }
  if (requireMtime && binaryMtime === undefined) {
    reasons.push('Codex binary mtime is unknown; the command catalog cannot be invalidated after an update')
  }
  return reasons
}

/**
 * Pure mapping from a fixture/catalog payload to a CommandCatalog.
 *
 * Accepted shapes: a bare command array, `{ commands }`, `{ data: { commands } }`,
 * `{ result: { commands } }`, or `{ catalog: { commands } }`.
 *
 * @param {unknown} payload
 * @param {object} [options]
 * @param {string} [options.provider]
 * @param {string} [options.version]
 * @param {number} [options.binaryMtime]
 * @param {() => number} [options.now]
 * @returns {{ provider: string, commands: Array<object>, fetchedAt: number, version: string, fixtureVersion: string, fingerprint: string }}
 */
export function parseCatalog(payload, options = {}) {
  const entries = extractEntries(payload)
  if (!Array.isArray(entries)) {
    throw new TypeError('Codex command catalog fixture does not contain a commands array')
  }
  if (entries.length === 0) {
    throw new Error('Codex command catalog fixture is empty; refusing to present an empty menu as success')
  }

  const commands = entries.map(normalizeCommand)
  if (commands.length === 0) {
    throw new Error('Codex command catalog fixture contains no usable commands')
  }

  const fixtureVersion = fixtureVersionOf(payload, options)
  const codexVersion =
    normalizeVersion(firstString(options.version, isObject(payload) ? payload.version : undefined))
    ?? fixtureVersion
  const binaryMtime = firstNumber(options.binaryMtime, isObject(payload) ? payload.binaryMtime : undefined)
  const now = typeof options.now === 'function' ? options.now : Date.now

  const catalog = {
    provider: firstString(options.provider) ?? CODEX_PROVIDER,
    commands,
    fetchedAt: now(),
    version: codexVersion,
    fixtureVersion,
    fingerprint: fingerprintOf(fixtureVersion, codexVersion, binaryMtime),
    catalogSource: isObject(payload) && typeof payload.catalogSource === 'string'
      ? payload.catalogSource
      : 'tui-popup',
  }
  if (binaryMtime !== undefined) catalog.binaryMtime = binaryMtime
  if (isObject(payload) && typeof payload.capturedAt === 'string') catalog.capturedAt = payload.capturedAt

  return catalog
}

function buildIndex(commands) {
  const index = new Map()
  for (const command of commands) {
    if (index.has(command.name)) {
      throw new Error(`Codex command catalog contains a duplicate command "${command.name}"`)
    }
    index.set(command.name, command)
  }
  for (const command of commands) {
    for (const alias of command.aliases ?? []) {
      if (index.has(alias)) {
        throw new Error(`Codex command catalog alias "${alias}" collides with an existing command`)
      }
      index.set(alias, command)
    }
  }
  return index
}

function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(reason === undefined ? 'Codex catalog load aborted' : String(reason))
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal)
}

/**
 * Mutable catalog state for one Codex session.
 *
 * `refreshFromUpdate()` atomically replaces the menu after a Codex upgrade or a
 * new TUI capture. A name removed from the new set no longer resolves and fails
 * closed. Empty or malformed updates throw and leave the previous set intact.
 *
 * @param {unknown} payload Fixture-shaped catalog.
 * @param {object} [options]
 * @param {string} [options.provider]
 * @param {string} [options.version] Runtime Codex version.
 * @param {string} [options.codexVersion] Alias for `version`; `null` means unknown.
 * @param {number} [options.binaryMtime]
 * @param {boolean} [options.degraded] Explicit degradation flag.
 * @param {string} [options.degradedReason]
 * @param {boolean} [options.requireMtime] Degrade when the mtime is unknown.
 * @param {boolean} [options.enforceFingerprint] Re-evaluate compatibility on refresh.
 * @param {() => number} [options.now]
 */
export function createCodexCatalogState(payload, options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  const parsed = parseCatalog(payload, {
    provider: options.provider,
    version: options.version,
    binaryMtime: options.binaryMtime,
    now,
  })

  let provider = parsed.provider
  let fixtureVersion = normalizeVersion(options.fixtureVersion) ?? parsed.fixtureVersion
  const hasExplicitCodexVersion = Object.prototype.hasOwnProperty.call(options, 'codexVersion')
  let codexVersion = hasExplicitCodexVersion
    ? normalizeVersion(options.codexVersion)
    : normalizeVersion(options.version) ?? fixtureVersion
  let binaryMtime = firstNumber(options.binaryMtime, parsed.binaryMtime)
  let commands = parsed.commands
  let fetchedAt = parsed.fetchedAt
  let index = buildIndex(commands)

  const evaluated = compatibilityReasons({
    codexVersion,
    binaryMtime,
    fixtureVersion,
    requireMtime: options.requireMtime === true,
  })
  let degraded = typeof options.degraded === 'boolean' ? options.degraded : evaluated.length > 0
  let degradedReason = firstString(options.degradedReason)
  if (!degraded) {
    degraded = evaluated.length > 0
    degradedReason = evaluated.join('; ')
  } else if (degradedReason === undefined) {
    degradedReason = evaluated.join('; ') || 'Codex command catalog is degraded'
  }
  if (!degraded) degradedReason = undefined

  let fingerprint = fingerprintOf(fixtureVersion, codexVersion, binaryMtime)
  let liveCatalog

  function commandsSnapshot() {
    return commands
  }

  function resolve(name) {
    const wanted = commandName(name)
    return wanted === '' ? null : (index.get(wanted) ?? null)
  }

  function isKnown(name) {
    return resolve(name) !== null
  }

  function assertKnown(name) {
    const command = resolve(name)
    if (command === null) {
      const wanted = commandName(name) || String(name ?? '')
      const label = codexVersion ?? fixtureVersion
      throw new Error(
        `Codex command "${wanted}" is not available in Codex ${label}; refresh the catalog or open Codex.`,
      )
    }
    return command
  }

  function assertExecutable(name) {
    const command = assertKnown(name)
    if (degraded) {
      throw new Error(
        `Codex command catalog is degraded (${degradedReason}); refusing to execute "/${command.name}". `
          + 'Refresh the catalog against the installed Codex first.',
      )
    }
    return command
  }

  function refreshFromUpdate(update) {
    const next = parseCatalog(update, { provider, now })
    const nextIndex = buildIndex(next.commands)

    const nextFixtureVersion = normalizeVersion(
      firstString(isObject(update) ? update.codexVersion : undefined, next.fixtureVersion),
    )
    const nextMtime = firstNumber(isObject(update) ? update.binaryMtime : undefined) ?? binaryMtime

    commands = next.commands
    index = nextIndex
    fetchedAt = next.fetchedAt
    provider = next.provider || provider
    if (nextFixtureVersion !== undefined) fixtureVersion = nextFixtureVersion
    // `update.codexVersion` names the capture's version, never the installed
    // binary. Only an explicit runtime `version` may change the compatibility
    // check; otherwise a new fixture against an old binary must stay degraded.
    if (isObject(update) && update.version !== undefined) {
      codexVersion = normalizeVersion(update.version)
    }
    binaryMtime = nextMtime
    fingerprint = fingerprintOf(fixtureVersion, codexVersion, binaryMtime)

    if (options.enforceFingerprint === true) {
      const reasons = compatibilityReasons({
        codexVersion,
        binaryMtime,
        fixtureVersion,
        requireMtime: options.requireMtime !== false,
      })
      degraded = reasons.length > 0
      degradedReason = reasons.length > 0 ? reasons.join('; ') : undefined
    }

    return publicCatalog()
  }

  function publicCatalog() {
    if (liveCatalog) return liveCatalog
    liveCatalog = {}
    Object.defineProperties(liveCatalog, {
      provider: { get: () => provider, enumerable: true },
      commands: { get: commandsSnapshot, enumerable: true },
      fetchedAt: { get: () => fetchedAt, enumerable: true },
      version: { get: () => codexVersion, enumerable: true },
      fixtureVersion: { get: () => fixtureVersion, enumerable: true },
      binaryMtime: { get: () => binaryMtime, enumerable: true },
      fingerprint: { get: () => fingerprint, enumerable: true },
      degraded: { get: () => degraded, enumerable: true },
      degradedReason: { get: () => degradedReason, enumerable: true },
      catalogSource: { get: () => 'tui-popup', enumerable: true },
      refreshFromUpdate: { value: refreshFromUpdate, enumerable: false },
      resolve: { value: resolve, enumerable: false },
      isKnown: { value: isKnown, enumerable: false },
      assertKnown: { value: assertKnown, enumerable: false },
      assertExecutable: { value: assertExecutable, enumerable: false },
      isExecutable: { value: (name) => !degraded && isKnown(name), enumerable: false },
    })
    return liveCatalog
  }

  const state = {
    get provider() { return provider },
    get fixtureVersion() { return fixtureVersion },
    get version() { return codexVersion },
    get binaryMtime() { return binaryMtime },
    get fingerprint() { return fingerprint },
    get degraded() { return degraded },
    get degradedReason() { return degradedReason },
    get commands() { return commandsSnapshot() },
    get catalog() { return publicCatalog() },
    get names() { return new Set(commands.map((command) => command.name)) },
    refreshFromUpdate,
    resolve,
    isKnown,
    assertKnown,
    assertExecutable,
    isExecutable: (name) => !degraded && isKnown(name),
  }

  return state
}

/* ------------------------------------------------------------------------- *
 * Version and binary fingerprint
 * ------------------------------------------------------------------------- */

/**
 * Candidate Codex executables in resolution order. `CODEX_BIN` wins so a host
 * route or test can pin one. An absolute candidate is checked for existence;
 * a bare `codex` is left to PATH.
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, home?: string }} [options]
 * @returns {string[]}
 */
function codexBinaryCandidates({
  env = process.env,
  platform = process.platform,
  home = env.USERPROFILE || env.HOME || homedir(),
} = {}) {
  const suffixes = platform === 'win32' ? ['.exe', ''] : ['', '.exe']
  const candidates = []
  const explicit = typeof env.CODEX_BIN === 'string' ? env.CODEX_BIN.trim() : ''
  if (explicit !== '') candidates.push(explicit)
  if (env.LOCALAPPDATA) {
    for (const suffix of suffixes) {
      candidates.push(join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', `codex${suffix}`))
    }
  }
  if (home) {
    for (const suffix of suffixes) candidates.push(join(home, '.codex', 'bin', `codex${suffix}`))
    for (const suffix of suffixes) candidates.push(join(home, '.dsh', 'clis', 'codex', `codex${suffix}`))
  }
  candidates.push('codex')
  return [...new Set(candidates)]
}

function isBareCommand(candidate) {
  return !/[/\\]/.test(candidate)
}

/**
 * Resolve a Codex executable, preferring an existing absolute path. When no
 * absolute candidate exists, return bare `codex` so the spawn error names the
 * command rather than a stale path.
 *
 * @param {{ bin?: string | string[], env?: NodeJS.ProcessEnv, platform?: string, home?: string, exists?: (path: string) => boolean }} [options]
 * @returns {string}
 */
function resolveCodexBinary({
  bin,
  env = process.env,
  platform = process.platform,
  home = env.USERPROFILE || env.HOME || homedir(),
  exists = existsSync,
} = {}) {
  let candidates
  if (Array.isArray(bin)) {
    candidates = bin.map((entry) => (typeof entry === 'string' ? entry.trim() : '')).filter(Boolean)
  } else if (typeof bin === 'string' && bin.trim() !== '') {
    candidates = [bin.trim()]
  } else {
    candidates = codexBinaryCandidates({ env, platform, home })
  }
  for (const candidate of candidates) {
    if (isBareCommand(candidate) || exists(candidate)) return candidate
  }
  return candidates.find(isBareCommand) || candidates[candidates.length - 1] || 'codex'
}

/** Best-effort `codex --version`; the catalog fixture is the fallback. */
function readCodexVersion(bin, binArgs = []) {
  try {
    const result = spawnSync(bin, [...binArgs, '--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      // A Windows `.cmd`/`.bat` shim cannot be launched directly without a
      // shell; the fingerprint must probe the configured route binary.
      shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin),
    })
    return normalizeVersion(String(result.stdout || result.stderr || ''))
  } catch {
    return undefined
  }
}

/** Best-effort binary mtime in epoch milliseconds. */
function readCodexBinaryMtime(bin, binArgs = []) {
  const probe = binArgs.find((arg) => typeof arg === 'string' && isAbsolute(arg)) ?? bin
  try {
    return statSync(probe).mtimeMs
  } catch {
    return undefined
  }
}

function readFixturePayload(path) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(
      `Codex command catalog fixture is unavailable at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (String(raw).trim() === '') {
    throw new Error(`Codex command catalog fixture at ${path} is empty`)
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(
      `Codex command catalog fixture at ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function normalizeLoadArgs(providerOrSignal, maybeSignal, maybeContext) {
  if (typeof providerOrSignal === 'string') {
    const provider = providerOrSignal.trim() || CODEX_PROVIDER
    if (isSignal(maybeSignal)) {
      return { provider, signal: maybeSignal, context: pickContext(maybeContext) }
    }
    return { provider, signal: undefined, context: pickContext(maybeSignal, maybeContext) }
  }
  if (isSignal(providerOrSignal)) {
    return { provider: CODEX_PROVIDER, signal: providerOrSignal, context: pickContext(maybeContext, maybeSignal) }
  }
  return {
    provider: CODEX_PROVIDER,
    signal: isSignal(maybeSignal) ? maybeSignal : undefined,
    context: pickContext(providerOrSignal, maybeSignal, maybeContext),
  }
}

/**
 * Cache key for one DSH session's Codex catalog.
 *
 * The base key is exactly `codex:<sessionId>`. When the caller supplies the
 * running version and/or binary mtime, they are appended so a Codex auto-update
 * cannot reuse a pre-update entry. The catalog itself also exposes
 * `fingerprint`; the session id remains the isolation boundary.
 *
 * @param {string} [provider]
 * @param {{ sessionId?: string, version?: string, codexVersion?: string, binaryMtime?: number }} [context]
 * @returns {string}
 */
export function catalogKey(provider = CODEX_PROVIDER, context = {}) {
  const name = typeof provider === 'string' && provider.trim() !== '' ? provider.trim() : CODEX_PROVIDER
  const sessionId = context?.sessionId
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new Error(
      `command bridge: the ${name} catalog is session-scoped but context.sessionId is missing`,
    )
  }

  let key = `${name}:${sessionId.trim()}`
  const version = normalizeVersion(firstString(context.codexVersion, context.version))
  const mtime = firstNumber(context.binaryMtime)
  if (version !== undefined) key += `:${version}`
  if (mtime !== undefined) key += `:${mtime}`
  return key
}

/**
 * Load the versioned Codex command catalog.
 *
 * Accepts the `ProviderBridge` shape `loadCatalog(provider, signal, context)`
 * and the convenience shapes `loadCatalog(signal, context)` /
 * `loadCatalog(context)`.
 *
 * Context fields:
 * - `fixture` / `fixturePath` / `readFixture`: inject or locate the capture;
 * - `version` / `codexVersion` and `binaryMtime`: explicit fingerprint;
 * - `readVersion(bin)` / `readBinaryMtime(bin)`: injectable probes;
 * - `detectVersion: false`: do not launch `codex --version`;
 * - `bin`, `env`, `platform`, `home`: executable resolution;
 * - `now`: clock for `fetchedAt`.
 *
 * A missing, empty, or unparsable fixture throws. A missing or mismatched
 * version, or an unknown binary mtime, returns a degraded catalog with no
 * executable commands rather than pretending an unverified menu is current.
 *
 * @param {string | AbortSignal | object} [providerOrSignal]
 * @param {AbortSignal | object} [maybeSignal]
 * @param {object} [maybeContext]
 * @returns {Promise<object>}
 */
export async function loadCatalog(providerOrSignal, maybeSignal, maybeContext) {
  const { provider, signal, context } = normalizeLoadArgs(providerOrSignal, maybeSignal, maybeContext)
  throwIfAborted(signal)

  let payload
  if (context.fixture !== undefined) {
    payload = context.fixture
  } else if (typeof context.readFixture === 'function') {
    payload = await context.readFixture(context.fixturePath ?? DEFAULT_FIXTURE_PATH, context)
  } else {
    payload = readFixturePayload(context.fixturePath ?? DEFAULT_FIXTURE_PATH)
  }
  throwIfAborted(signal)

  // Parse before probing the binary: a missing fixture is its own hard error,
  // never disguised as a version failure.
  const parsed = parseCatalog(payload, {
    provider,
    now: typeof context.now === 'function' ? context.now : Date.now,
  })

  const bin = resolveCodexBinary({
    bin: context.bin,
    env: context.env,
    platform: context.platform,
    home: context.home,
  })
  // A resolved Windows shim is `node <script>`: the catalog probe must append
  // the version flag after the script, not pass it to node.
  const binArgs = Array.isArray(context.binArgs)
    ? context.binArgs.filter((arg) => typeof arg === 'string')
    : []

  let codexVersion = normalizeVersion(firstString(context.codexVersion, context.version))
  if (codexVersion === undefined && context.detectVersion !== false) {
    const injected = typeof context.readVersion === 'function'
    try {
      codexVersion = normalizeVersion(injected
        ? context.readVersion(bin)
        : readCodexVersion(bin, binArgs))
    } catch {
      codexVersion = undefined
    }
  }

  let binaryMtime = firstNumber(context.binaryMtime)
  if (
    binaryMtime === undefined
    && context.detectVersion !== false
    && context.detectBinaryMtime !== false
  ) {
    const injected = typeof context.readBinaryMtime === 'function'
    try {
      binaryMtime = firstNumber(injected
        ? context.readBinaryMtime(bin)
        : readCodexBinaryMtime(bin, binArgs))
    } catch {
      binaryMtime = undefined
    }
  }

  const reasons = compatibilityReasons({
    codexVersion,
    binaryMtime,
    fixtureVersion: parsed.fixtureVersion,
    requireMtime: true,
  })
  const state = createCodexCatalogState(payload, {
    provider,
    codexVersion,
    binaryMtime,
    fixtureVersion: parsed.fixtureVersion,
    degraded: reasons.length > 0,
    degradedReason: reasons.join('; '),
    requireMtime: true,
    enforceFingerprint: true,
    now: typeof context.now === 'function' ? context.now : Date.now,
  })

  throwIfAborted(signal)
  return state.catalog
}

/* ------------------------------------------------------------------------- *
 * Command execution
 *
 * Codex is PTY-first. The only verified protocol fast paths are `/rename`
 * (`thread/name/set`, read back with `thread/read`) and `/usage`
 * (`account/usage/read`, read-only — never the reset/consume method). Every
 * other command is typed into a TUI that resumes the durable thread, or is
 * refused as an interactive picker.
 *
 * Two boundaries are deliberate:
 *
 * - the catalog's `assertExecutable()` gates the name before a session or
 *   process exists, so an unknown name never becomes a model turn;
 * - a PTY command requires a runner that understands `launch` (`pty.tui ===
 *   true`). C4's generic one-send runner would type `/compact` into a shell, so
 *   it is refused before the session is created.
 * ------------------------------------------------------------------------- */

const CODEX_TUI_READY_MARKER = 'Ask Codex to do anything'
const DEFAULT_CODEX_COMMAND_TIMEOUT_MS = 120_000
const DEFAULT_CODEX_PROTOCOL_TIMEOUT_MS = 30_000
const DEFAULT_CODEX_MAX_OUTPUT = 12_000

const MAX_COMMAND_INPUT = 4_000

// Control characters other than a plain space are separators, not content.
// Replacing them (rather than deleting them) prevents `help\n/clear` from
// collapsing into a different command word.
const CONTROL_INPUT = /[\u0000-\u001f\u007f-\u009f]/g

// OSC (window titles, hyperlinks), CSI (colour, cursor moves, erases), and the
// remaining two-byte escapes. OSC goes first because its payload may contain
// characters the CSI pattern would otherwise leave behind.
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const ANSI_ESCAPE = /\x1b[@-_]/g

/** Command input is one safe line: no newline can submit a second command. */
function singleLine(value) {
  return String(value ?? '')
    .replace(CONTROL_INPUT, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_COMMAND_INPUT)
}

/** Keep the newest text; command answers usually live at the bottom. */
function boundText(text, maxOutput) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  return value.length > maxOutput ? value.slice(value.length - maxOutput) : value
}

/** ANSI- and control-free terminal text, with CRLF normalized. */
function cleanTerminalText(value) {
  return String(value ?? '')
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_ESCAPE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/^\n+|\n+$/g, '')
}

function withoutProviderPrefix(name) {
  const stripped = commandName(name)
  const prefix = `${CODEX_PROVIDER}:`
  return stripped.startsWith(prefix) ? commandName(stripped.slice(prefix.length)) : stripped
}

/**
 * Read the command name and arguments from either a descriptor or a raw slash
 * string. The provider prefix (`codex:`) is stripped so `/codex:rename` and
 * `/rename` reach the same canonical entry.
 */
function parseInvocation(command, rawInput) {
  let raw = typeof rawInput === 'string' ? rawInput : ''
  let name = ''

  if (typeof command === 'string') {
    const text = command.trim().replace(/^\/+/, '')
    const [head, ...rest] = text.split(/\s+/)
    name = head ?? ''
    if (rest.length > 0 && raw === '') raw = rest.join(' ')
  } else if (isObject(command)) {
    name = commandName(command.name)
  }

  name = withoutProviderPrefix(name)

  if (name === '') {
    const match = raw.trim().match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/)
    if (match) {
      name = withoutProviderPrefix(match[1])
      raw = match[2] ?? ''
    }
  }

  return { name, rawInput: singleLine(raw) }
}

function buildQuery(name, rawInput) {
  return rawInput === '' ? `/${name}` : `/${name} ${rawInput}`
}

/** The DSH session id carried by the agent, with a conservative fallback. */
export function dshSessionIdFromAgent(agent) {
  const candidates = [
    agent?.session?.id,
    agent?.session?.header?.id,
    agent?.session?.sessionId,
    agent?.sessionId,
    agent?.id,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

/** The native working directory carried by the agent. */
export function agentCwd(agent) {
  const candidates = [
    agent?.session?.header?.cwd,
    agent?.session?.cwd,
    agent?.cwd,
    agent?.workspace?.cwd,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

function modelFromValue(value) {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (isObject(value)) return firstString(value.model, value.id, value.name)
  return undefined
}

/**
 * The selected model carried by the agent. A Codex thread pins its model at
 * `thread/start`, so a command that creates a thread must start it with the
 * same model the next turn will request.
 */
function agentModelOf(agent) {
  try {
    const selection = agent?.model?.current?.()
    const selected = modelFromValue(selection)
    if (selected !== undefined) return selected
  } catch {
    // A model service that is not ready must not block a command.
  }
  return modelFromValue(agent?.model)
    ?? firstString(
      agent?.options?.model,
      agent?.session?.header?.model,
      agent?.session?.model,
    )
}

function resolveDshSessionId(input) {
  const id = firstString(input?.dshSessionId) || dshSessionIdFromAgent(input?.agent)
  if (id === undefined) {
    throw new Error(
      'Codex command bridge: the DSH session id is unavailable; pass an agent with session.id',
    )
  }
  return id
}

/**
 * A PTY command needs a runner that starts the Codex TUI on the mapped thread.
 * C4's generic one-send runner cannot: it would type `/compact` into a shell.
 * The host must inject a runner that understands `launch` and declares either
 * `tui: true` or `launch: true`.
 */
export function isTuiAwarePty(pty) {
  return Boolean(
    pty
    && typeof pty.run === 'function'
    && (pty.tui === true || pty.launch === true),
  )
}

/** The probe's readiness marker for a resumed Codex TUI. */
export function isCodexTuiReady(viewport) {
  return cleanTerminalText(viewport).includes(CODEX_TUI_READY_MARKER)
}

const SHELL_SPECIAL = /[\s"'\\$`;&|<>()^%!]/

/**
 * Quote one token for a command line that a runner may hand to a shell.
 * Windows uses double quotes and backslash escaping; POSIX uses single quotes.
 * `buildCodexLaunchArgs` is the unambiguous form for runners that spawn argv.
 */
function shellQuote(value) {
  const text = String(value)
  if (text === '') return '""'
  if (!SHELL_SPECIAL.test(text)) return text
  if (process.platform === 'win32') {
    // Escape embedded quotes and double a trailing backslash run so the
    // closing quote is not escaped.
    const escaped = text
      .replace(/(\\*)"/g, '$1$1\\"')
      .replace(/(\\+)$/, '$1$1')
    return `"${escaped}"`
  }
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * The exact resume invocation used by the X1/X1b probe:
 * `codex resume <id> -C <cwd> -c check_for_update_on_startup=false`.
 * `-C` and the process cwd both point at the native session directory so a
 * working-directory picker never consumes the keystrokes.
 */
export function buildCodexLaunchArgs(ref, bin = 'codex') {
  const id = String(ref?.cliSessionId ?? '')
  const cwd = firstString(ref?.cwd)
  const args = [bin, 'resume', id]
  if (cwd !== undefined) args.push('-C', cwd)
  args.push('-c', 'check_for_update_on_startup=false')
  return args
}

/** The command-line form of `buildCodexLaunchArgs`, quoted for a shell. */
export function buildCodexLaunchCommand(ref, bin = 'codex') {
  return buildCodexLaunchArgs(ref, bin).map(shellQuote).join(' ')
}

function interactiveResult(name, detail = '', maxOutput = DEFAULT_CODEX_MAX_OUTPUT) {
  const screen = cleanTerminalText(detail)
  if (screen !== '') {
    return {
      text: boundText(`/${name} needs input:\n${screen}\n\nOpen in CLI to answer.`, maxOutput),
      needsInput: true,
      status: 'completed',
    }
  }
  return {
    text: `/${name} opens a Codex picker or dialog. Open in CLI to use it.`,
    needsInput: true,
    status: 'completed',
  }
}

/**
 * A usage key or value is untrusted account metadata. Strip ANSI escapes and
 * C0/C1 controls before it reaches the transcript, then keep one display line.
 */
function sanitizeUsageText(value) {
  return singleLine(cleanTerminalText(value)).slice(0, 200)
}

function usageLabel(key) {
  const label = sanitizeUsageText(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return label === '' ? 'value' : label.toLowerCase()
}

function formatUsageScalar(value) {
  if (value === null) return 'null'
  if (value === undefined) return 'unknown'
  if (typeof value === 'string') return sanitizeUsageText(value) || '(empty)'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return sanitizeUsageText(String(value))
}

function formatUsageItem(item) {
  if (Array.isArray(item)) return `${item.length} item(s)`
  if (isObject(item)) {
    const parts = []
    for (const [key, value] of Object.entries(item).slice(0, 8)) {
      if (Array.isArray(value)) parts.push(`${usageLabel(key)}=${value.length} item(s)`)
      else if (isObject(value)) parts.push(`${usageLabel(key)}=(object)`)
      else parts.push(`${usageLabel(key)}=${formatUsageScalar(value)}`)
    }
    return parts.length === 0 ? '(empty)' : parts.join(', ')
  }
  return formatUsageScalar(item)
}

/** Join whole lines; never slice serialized JSON into an invalid fragment. */
function fitUsageLines(lines, maxOutput) {
  let text = ''
  for (const line of lines) {
    const candidate = text === '' ? line : `${text}\n${line}`
    if (candidate.length <= maxOutput) {
      text = candidate
      continue
    }
    const marker = '… (usage summary truncated)'
    if (text === '') return marker.slice(0, maxOutput)
    return `${text}\n${marker}`.slice(0, maxOutput)
  }
  return text
}

/**
 * Render `account/usage/read` as a bounded structural summary. The response is
 * account metadata, not a command transcript; dumping raw JSON into a
 * conversation is both noisy and unsafe to truncate.
 */
function renderUsage(value, maxOutput) {
  const lines = ['Codex account usage']

  if (!isObject(value)) {
    lines.push(`value: ${formatUsageItem(value)}`)
    return fitUsageLines(lines, maxOutput)
  }

  const keys = Object.keys(value)
  if (keys.length === 0) {
    lines.push('(no usage data)')
    return fitUsageLines(lines, maxOutput)
  }

  for (const key of keys) {
    const entry = value[key]
    if (Array.isArray(entry)) {
      lines.push(`${usageLabel(key)}: ${entry.length} item(s)`)
      for (const item of entry.slice(0, 5)) lines.push(`  - ${formatUsageItem(item)}`)
      if (entry.length > 5) lines.push(`  … ${entry.length - 5} more`)
    } else if (isObject(entry)) {
      lines.push(`${usageLabel(key)}:`)
      const fields = Object.entries(entry)
      for (const [field, fieldValue] of fields.slice(0, 12)) {
        if (Array.isArray(fieldValue)) {
          lines.push(`  ${usageLabel(field)}: ${fieldValue.length} item(s)`)
        } else if (isObject(fieldValue)) {
          lines.push(`  ${usageLabel(field)}: (object)`)
        } else {
          lines.push(`  ${usageLabel(field)}: ${formatUsageScalar(fieldValue)}`)
        }
      }
      if (fields.length > 12) lines.push(`  … ${fields.length - 12} more`)
    } else {
      lines.push(`${usageLabel(key)}: ${formatUsageScalar(entry)}`)
    }
  }

  return fitUsageLines(lines, maxOutput)
}

function catalogStateFrom(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value.assertExecutable === 'function') return value
  return createCodexCatalogState(value)
}

/** Accept either a protocol function or an object with `request(request)`. */
function normalizeProtocol(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'function') return value
  if (typeof value.request === 'function') {
    return (request) => value.request(request)
  }
  return undefined
}

function errorText(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** Windows `taskkill /T` first; otherwise a POSIX process group. */
function defaultKillTree(child) {
  if (!child || child.exitCode != null) return
  if (process.platform === 'win32' && child.pid) {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 2_000,
      })
      return
    } catch {
      // Fall through to child.kill().
    }
  }
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL')
  } catch {
    // Not a process-group leader (or already gone); try the child itself.
  }
  try { child.kill('SIGKILL') } catch { /* already gone */ }
}

/* ------------------------------------------------------------------------- *
 * Default protocol client
 *
 * One short-lived `codex app-server --listen stdio://` process per request.
 * The bridge only promotes `/rename` and `/usage`, both of which are cheap
 * metadata calls; a persistent connection is a later optimization.
 * ------------------------------------------------------------------------- */

function createCodexProtocolClient({
  spawn: spawnProcess = spawn,
  killTree = defaultKillTree,
  bin,
  env = process.env,
  cwd,
  timeoutMs = DEFAULT_CODEX_PROTOCOL_TIMEOUT_MS,
  clientInfo = { name: 'dsh-command-bridge', version: '0.1.0' },
} = {}) {
  return {
    async request({ method, params = {}, signal } = {}) {
      if (typeof method !== 'string' || method.trim() === '') {
        throw new TypeError('Codex command bridge: a protocol method is required')
      }
      if (signal?.aborted) throw abortError(signal)

      const executable = firstString(bin) || resolveCodexBinary()
      let child
      let timer
      let onAbort

      try {
        child = spawnProcess(executable, ['app-server', '--listen', 'stdio://'], {
          cwd,
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        })
        if (!child || typeof child.on !== 'function' || !child.stdout || !child.stdin) {
          throw new Error('Codex command bridge: the app-server spawner did not return stdio')
        }

        return await new Promise((resolve, reject) => {
          let settled = false
          let buffer = ''
          let stderr = ''
          let nextId = 1
          const pending = new Map()

          const cleanup = () => {
            if (timer !== undefined) clearTimeout(timer)
            if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          }
          const finish = (error, value) => {
            if (settled) return
            settled = true
            cleanup()
            if (error) reject(error)
            else resolve(value)
          }
          const write = (message) => {
            try {
              child.stdin.write(`${JSON.stringify(message)}\n`)
            } catch (error) {
              finish(new Error(`failed to write codex app-server request: ${errorText(error)}`))
            }
          }
          const call = (requestMethod, requestParams) => new Promise((resolveCall, rejectCall) => {
            const id = nextId++
            pending.set(id, { resolve: resolveCall, reject: rejectCall })
            write({ id, method: requestMethod, params: requestParams })
          })

          const handle = (packet) => {
            if (!isObject(packet)) return
            if (packet.id !== undefined && pending.has(packet.id)) {
              const waiter = pending.get(packet.id)
              pending.delete(packet.id)
              if (packet.error) {
                waiter.reject(new Error(packet.error.message ?? `codex app-server ${method} failed`))
              } else {
                waiter.resolve(packet.result)
              }
              return
            }
            if (packet.method !== undefined && packet.id !== undefined) {
              // Server-initiated approval/tool requests are out of scope for
              // the two read/metadata fast paths. Refuse instead of hanging.
              write({
                id: packet.id,
                error: {
                  code: -32601,
                  message: 'server-initiated requests are not supported by the command bridge',
                },
              })
            }
          }

          child.stdout.setEncoding?.('utf8')
          child.stderr?.setEncoding?.('utf8')

          const pipeError = (stream) => (error) => {
            finish(new Error(`codex app-server ${stream} pipe error: ${errorText(error)}`))
          }
          child.stdin.on?.('error', pipeError('stdin'))
          child.stdout.on?.('error', pipeError('stdout'))
          child.stderr?.on?.('error', pipeError('stderr'))

          child.stdout.on('data', (chunk) => {
            buffer += String(chunk)
            let index
            while ((index = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, index).trim()
              buffer = buffer.slice(index + 1)
              if (line === '') continue
              let packet
              try { packet = JSON.parse(line) } catch { continue }
              handle(packet)
              if (settled) return
            }
          })

          child.stderr?.on('data', (chunk) => {
            stderr = (stderr + String(chunk)).slice(-4_000)
          })

          child.on('error', (error) => {
            finish(new Error(`failed to start codex app-server: ${errorText(error)}`))
          })

          child.on('close', (code, closeSignal) => {
            if (settled) return
            const reason = code ?? closeSignal ?? 'unknown'
            const detail = stderr.trim() ? `: ${stderr.trim()}` : ''
            finish(new Error(`codex app-server exited before completing ${method} (exit ${reason})${detail}`))
          })

          if (signal) {
            onAbort = () => finish(abortError(signal))
            if (signal.aborted) {
              onAbort()
              return
            }
            signal.addEventListener('abort', onAbort, { once: true })
          }

          timer = setTimeout(() => {
            finish(new Error(`codex app-server ${method} timed out after ${timeoutMs}ms`))
          }, timeoutMs)

          ;(async () => {
            await call('initialize', {
              clientInfo,
              capabilities: { experimentalApi: true },
            })
            write({ method: 'initialized', params: {} })
            return call(method, params)
          })().then(
            (value) => finish(null, value),
            (error) => finish(error),
          )
        })
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        if (child) {
          try { await killTree(child) } catch { /* cleanup must not mask the result */ }
        }
      }
    },
  }
}

/* ------------------------------------------------------------------------- *
 * Bridge factory and ProviderBridge face
 * ------------------------------------------------------------------------- */

/**
 * Build the Codex `ProviderBridge` command executor.
 *
 * External state is injected: C3's session map, the X3b durable-thread
 * `ensureThread` seam, a TUI-aware PTY runner, and (optionally) a protocol
 * client. A bare instance cannot run PTY commands, because it cannot create
 * the durable thread itself.
 *
 * X4 owns the TUI runner: the bridge only supplies `launch`/`launchArgs`,
 * `readyMarker` (see `isCodexTuiReady`), the one-line command, and the cwd. The
 * runner must wait for readiness or a stable viewport, capture the final
 * screen, and kill the process tree on timeout or cancellation.
 *
 * @param {object} [options]
 * @param {object} [options.sessions] C3 `SessionMap` (`get`/`set`).
 * @param {object} [options.sessionMap] Alias for `sessions`.
 * @param {object} [options.catalog] Catalog state or fixture-shaped snapshot.
 * @param {object} [options.catalogState] Alias for `catalog`.
 * @param {Function} [options.ensureThread] X3b seam: create/resume the durable
 *   Codex thread for one DSH session.
 * @param {Function} [options.resolveLaunch] Per-command account resolver
 *   `({provider,agent,dshSessionId,signal,cwd}) => ({binding?,env?,context?})`.
 *   When present, every command path (thread creation, protocol and `/usage`)
 *   uses that binding and environment; a managed result must include `env`.
 * @param {object} [options.pty] TUI-aware PTY runner (`run(agent, spec)`, `tui: true`).
 * @param {object} [options.ptyRunner] Alias for `pty`.
 * @param {boolean} [options.managedPty] Host opt-in: the runner proved it applies
 *   an account env/argv delta (`accountScoped`/`runWithContext`). Without it a
 *   managed PTY command fails closed with `NOT_SUPPORTED`.
 * @param {Function|object} [options.protocol] Protocol client/function.
 * @param {Function} [options.spawn] app-server spawner for the default client.
 * @param {Function} [options.killTree] Process-tree killer.
 * @param {string} [options.bin] Codex executable (also used in the TUI launch).
 * @param {string|Function} [options.cwd] Per-run cwd or resolver.
 * @param {string|Function} [options.model] Default selected model, or a
 *   resolver `({ agent, ref }) => string`; used only when X3 creates a thread.
 * @param {string} [options.terminalType] DSH terminal backend type.
 * @param {number} [options.timeoutMs] Command deadline.
 * @param {number} [options.ptyTimeoutMs] PTY command deadline.
 * @param {number} [options.protocolTimeoutMs] app-server request deadline.
 * @param {number} [options.maxOutput] Returned text bound.
 * @param {() => number} [options.now] Clock for session refs.
 * @param {NodeJS.ProcessEnv} [options.env] Environment for Codex.
 */
export function createCodexBridge(options = {}) {
  const provider = CODEX_PROVIDER
  const now = typeof options.now === 'function' ? options.now : Date.now
  const maxOutput = Number.isFinite(options.maxOutput) ? options.maxOutput : DEFAULT_CODEX_MAX_OUTPUT
  const timeoutMs = options.timeoutMs ?? options.commandTimeoutMs ?? DEFAULT_CODEX_COMMAND_TIMEOUT_MS
  const ptyTimeoutMs = options.ptyTimeoutMs ?? timeoutMs
  const protocolTimeoutMs = options.protocolTimeoutMs ?? DEFAULT_CODEX_PROTOCOL_TIMEOUT_MS
  const env = options.env ?? process.env
  const bin = firstString(options.bin) || resolveCodexBinary()
  // Never guess a terminal backend: the host owns the DSH terminal type.
  const terminalType = firstString(options.terminalType)
  const cwdOption = options.cwd
  const modelOption = options.model
  const loadCatalogFn = options.loadCatalog ?? loadCatalog

  const sessions = options.sessions ?? options.sessionMap
  if (!sessions || typeof sessions.get !== 'function' || typeof sessions.set !== 'function') {
    throw new TypeError(
      'Codex command bridge requires the C3 sessions map (createSessionMap) so thread ids and '
      + 'cwds persist; pass options.sessions or options.sessionMap.',
    )
  }

  const baseState = catalogStateFrom(options.catalogState ?? options.catalog)

  const injectedPty = options.pty ?? options.ptyRunner
  if (injectedPty !== undefined && (injectedPty === null || typeof injectedPty.run !== 'function')) {
    throw new TypeError('Codex command bridge: options.pty must provide run(agent, spec)')
  }
  const pty = injectedPty

  const injectedProtocol = options.protocol ?? options.protocolClient
  const hasInjectedProtocol = injectedProtocol !== undefined
  const protocolOptions = {
    bin,
    timeoutMs: protocolTimeoutMs,
    spawn: options.spawn ?? spawn,
    killTree: options.killTree ?? defaultKillTree,
  }
  let protocol
  if (hasInjectedProtocol) {
    protocol = normalizeProtocol(injectedProtocol)
    if (protocol === undefined) {
      throw new TypeError('Codex command bridge: options.protocol must be a function or { request() }')
    }
  } else {
    protocol = normalizeProtocol(createCodexProtocolClient({ ...protocolOptions, env }))
  }

  /**
   * The account binding resolver is optional; without it the bridge keeps its
   * byte-identical legacy behavior. With it, every command path resolves the
   * same durable binding a turn would use and applies its environment to the
   * protocol process.
   */
  const resolveLaunchFn = options.resolveLaunch
    ?? options.launchResolver
    ?? (typeof options.launch === 'function' ? options.launch : undefined)
  if (resolveLaunchFn !== undefined && typeof resolveLaunchFn !== 'function') {
    throw new TypeError('Codex command bridge: options.resolveLaunch must be a function')
  }

  function protocolClientFor(environment) {
    if (hasInjectedProtocol) return protocol
    return normalizeProtocol(createCodexProtocolClient({
      ...protocolOptions,
      env: environment ?? env,
    }))
  }

  const ensureThread = options.ensureThread
  if (ensureThread !== undefined && typeof ensureThread !== 'function') {
    throw new TypeError('Codex command bridge: options.ensureThread must be a function')
  }

  const locks = new Map()

  /**
   * X3's own serialization guard. It is deliberately NOT the host's
   * `withSessionLock`: C7 already holds that lock around ensureSession +
   * runCommand, so taking it again here would deadlock a non-reentrant lock.
   */
  function serialize(dshSessionId, task) {
    const key = String(dshSessionId ?? '')
    if (key === '') return Promise.resolve().then(task)
    const previous = locks.get(key) ?? Promise.resolve()
    const run = previous.then(task)
    const tail = run.then(() => undefined, () => undefined)
    locks.set(key, tail)
    tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key)
    })
    return run
  }

  function normalizeProvider(value) {
    const selected = firstString(value) || provider
    if (selected !== provider) {
      throw new Error(`Codex command bridge cannot run provider "${selected}"`)
    }
    return selected
  }

  function resolveCwd(input, existing) {
    const configured = typeof cwdOption === 'function'
      ? cwdOption({ agent: input?.agent, ref: existing })
      : cwdOption
    // A mapped thread is bound to the cwd it was created in; the caller's path
    // is only used for a new thread.
    return firstString(
      existing?.cwd,
      input?.cwd,
      configured,
      agentCwd(input?.agent),
    ) || process.cwd()
  }

  /**
   * The model a newly created thread must be pinned to. A mapped thread keeps
   * its own model; this is only consulted when X3 creates a thread.
   */
  function resolveModel(input, existing) {
    const configured = typeof modelOption === 'function'
      ? modelOption({ agent: input?.agent, ref: existing })
      : modelOption
    return firstString(
      modelFromValue(input?.model),
      modelFromValue(configured),
      agentModelOf(input?.agent),
    )
  }

  function configuredState(input) {
    const candidate = input?.catalogState ?? input?.catalog
    if (candidate !== undefined) return catalogStateFrom(candidate)
    return baseState
  }

  /**
   * Resolve the account launch for one command. The host supplies this
   * per-command resolver (never a mount-time env snapshot), so a session that
   * is bound to a home keeps using that home after a registry selection change.
   *
   * Accepted result: `{ binding?, env?, context? }`. A managed context must
   * carry an environment; falling back to ambient env would run Codex under
   * the wrong credential store.
   */
  async function commandLaunch({ agent, dshSessionId, signal, cwd }) {
    if (resolveLaunchFn === undefined) return undefined
    const resolved = await resolveLaunchFn({
      provider,
      agent,
      dshSessionId,
      signal,
      cwd,
    })
    if (resolved === undefined || resolved === null) return undefined
    if (!isObject(resolved)) {
      throw new TypeError('Codex command bridge: resolveLaunch must return an object')
    }
    const binding = normalizeCodexBinding(
      resolved.binding ?? resolved.accountBinding ?? resolved.resolved,
    )
    const managed = resolved.managed === true || resolved.context?.mode === 'managed'
    if (managed && !isObject(resolved.env)) {
      throw new Error(
        'Codex command bridge: a managed account launch must supply its environment',
      )
    }
    return {
      binding,
      env: isObject(resolved.env) ? resolved.env : undefined,
      managed,
    }
  }

  function assertSessionBinding(dshSessionId, selectedProvider, binding) {
    if (!binding) return
    assertCodexBinding(sessions.get(dshSessionId, selectedProvider), binding)
  }

  async function persistSessionRef(ref, binding, stored) {
    const { accountBinding: _persisted, ...plain } = ref
    if (binding && binding.accountId !== null && !stored?.accountBinding) {
      if (typeof sessions.commit === 'function') {
        await sessions.commit(ref, { accountBinding: binding })
        return
      }
      // A reduced fake/legacy map without the leased surface gets the binding
      // inline; the real C3 map always exposes `commit`.
      sessions.set({ ...plain, accountBinding: binding })
      return
    }
    sessions.set(plain)
  }

  async function ensureSessionInternal({
    provider: selectedProvider,
    agent,
    signal,
    dshSessionId,
    cwd,
    model: modelOverride,
    create = true,
    ensureThread: ensureThreadOverride,
    binding,
    env: accountEnv,
  }) {
    throwIfAborted(signal)
    const existing = sessions.get(dshSessionId, selectedProvider)
    if (existing && typeof existing.cliSessionId === 'string' && existing.cliSessionId !== '') {
      // A mapped thread belongs to the home that created it. Even an injected
      // caller or a changed selection must not silently resume it.
      assertCodexBinding(existing, binding)
      const refreshed = {
        ...existing,
        provider: selectedProvider,
        cwd: firstString(existing.cwd, cwd),
        replayThroughSeq: Number.isFinite(existing.replayThroughSeq) ? existing.replayThroughSeq : -1,
        updatedAt: now(),
      }
      try {
        await persistSessionRef(refreshed, binding, existing)
      } catch {
        // A mapped id is still usable; a failed refresh must not block a command.
      }
      return { ...refreshed }
    }

    // A binding-only ref is a managed session whose thread has not been created
    // yet. It is not a resumable thread, but it must keep its identity.
    if (existing) assertCodexBinding(existing, binding)

    const resolvedCwd = firstString(cwd, resolveCwd({ agent }, existing)) || process.cwd()
    if (create === false) {
      return {
        dshSessionId,
        provider: selectedProvider,
        cliSessionId: '',
        cwd: resolvedCwd,
        replayThroughSeq: -1,
        updatedAt: 0,
        ...(existing?.accountBinding ? { accountBinding: existing.accountBinding } : {}),
      }
    }

    const createThread = ensureThreadOverride ?? ensureThread
    if (typeof createThread !== 'function') {
      throw new Error(
        'Codex command bridge: no durable Codex thread is mapped for this DSH session and no '
        + 'ensureThread seam is configured; the X3b thread adapter must create or resume one first.',
      )
    }

    const requestedModel = resolveModel({ agent, model: modelOverride }, existing)
    const created = await createThread({
      provider: selectedProvider,
      agent,
      dshSessionId,
      cwd: resolvedCwd,
      model: requestedModel,
      signal,
      ...(binding ? { binding } : {}),
      ...(accountEnv ? { env: accountEnv } : {}),
    })
    throwIfAborted(signal)

    const cliSessionId = typeof created === 'string'
      ? created
      : firstString(created?.threadId, created?.cliSessionId, created?.id)
    if (cliSessionId === undefined) {
      throw new Error(
        'Codex command bridge: ensureThread did not return a durable thread id '
        + '(expected { threadId } or a string)',
      )
    }
    const nextCwd = firstString(isObject(created) ? created.cwd : undefined, resolvedCwd) || process.cwd()

    // The seam persists the thread (including its pinned model) into the same
    // C3 map. Merge that write instead of replacing it, or the next turn sees a
    // legacy ref with no model and opens a new thread.
    const stored = sessions.get(dshSessionId, selectedProvider)
    if (stored) assertCodexBinding(stored, binding)
    const pinnedModel = firstString(
      isObject(created) ? created.model : undefined,
      stored?.model,
      requestedModel,
    )
    const storedWatermark = Number.isFinite(stored?.replayThroughSeq)
      ? stored.replayThroughSeq
      : -1
    const ref = {
      ...stored,
      dshSessionId,
      provider: selectedProvider,
      cliSessionId,
      cwd: nextCwd,
      ...(pinnedModel !== undefined ? { model: pinnedModel } : {}),
      // A command-created thread owns no DSH turns. A watermark of 0 lets the
      // next turn resume this thread and replay the whole transcript; -1 would
      // be read as a compaction reset and open a new thread.
      replayThroughSeq: storedWatermark >= 0 ? storedWatermark : 0,
      updatedAt: now(),
    }
    await persistSessionRef(ref, binding, stored)
    return { ...ref }
  }

  async function callProtocol({ method, params, signal, protocol: protocolOverride, env: accountEnv }) {
    const caller = normalizeProtocol(protocolOverride)
      ?? (accountEnv !== undefined ? protocolClientFor(accountEnv) : protocol)
    if (typeof caller !== 'function') {
      throw new Error('Codex command bridge: a protocol client is required for this command')
    }
    return caller({
      method,
      params,
      signal,
      ...(accountEnv !== undefined ? { env: accountEnv } : {}),
    })
  }

  async function runRenameCommand({ rawInput, signal, ref, protocol: protocolOverride, env: accountEnv }) {
    const threadId = ref.cliSessionId
    if (typeof threadId !== 'string' || threadId === '') {
      throw new Error('Codex command bridge: the rename path needs a durable thread id')
    }

    const name = singleLine(rawInput)
    if (name === '') {
      return interactiveResult('rename', '', maxOutput)
    }
    await callProtocol({
      method: 'thread/name/set',
      params: { threadId, name },
      signal,
      protocol: protocolOverride,
      env: accountEnv,
    })
    const read = await callProtocol({
      method: 'thread/read',
      params: { threadId },
      signal,
      protocol: protocolOverride,
      env: accountEnv,
    })
    const confirmed = firstString(read?.thread?.name, read?.name)
    if (confirmed !== name) {
      throw new Error(
        `Codex did not confirm the new thread name "${name}"`
        + `${confirmed === undefined ? '' : ` (saw "${confirmed}")`}.`,
      )
    }
    return {
      text: `Renamed Codex thread to "${confirmed}".`,
      needsInput: false,
      status: 'completed',
      sessionId: threadId,
      command: 'rename',
    }
  }

  /**
   * `/usage` is account-scoped and read-only. It deliberately does not take a
   * thread id, create a thread, or call the reset/consume method.
   */
  async function runUsageCommand({ signal, protocol: protocolOverride, env: accountEnv }) {
    const usage = await callProtocol({
      method: 'account/usage/read',
      params: {},
      signal,
      protocol: protocolOverride,
      env: accountEnv,
    })
    return {
      text: renderUsage(usage, maxOutput),
      needsInput: false,
      status: 'completed',
      command: 'usage',
      readOnly: true,
    }
  }

  /**
   * Catalog/capability gate shared by preflight and direct dispatch. It never
   * spawns, creates a thread, or writes a mapping: it only proves this command
   * can be typed into a TUI-aware runner.
   */
  function assertPtyRunner(entry, runner, activeTerminalType) {
    if (!isTuiAwarePty(runner)) {
      throw new Error(
        `Codex command "/${entry.name}" needs a TUI-aware PTY runner (pty.tui === true) that `
        + 'launches `codex resume <id> -C <cwd>`; refusing to type the command into a generic '
        + 'one-send runner',
      )
    }
    if (activeTerminalType === undefined) {
      throw new Error(
        'Codex PTY bridge: options.terminalType is required; it is never guessed from the platform',
      )
    }
  }

  /**
   * A managed account is a per-process env delta, not a global activation.
   * The shipping terminal contract forwards only `{type,cwd}`, so a managed
   * Codex PTY must fail closed unless the injected runner proves it applies the
   * bound environment (or the full launch context). Mirrors the Grok guard.
   */
  function assertPtySupportsLaunch(launch, commandName, runner) {
    if (launch === undefined || launch === null || launch.managed !== true) return
    const capable = options.managedPty === true &&
      (runner?.accountScoped === true || typeof runner?.runWithContext === 'function')
    if (capable) return
    const error = new Error(
      `Codex command "/${commandName}" needs a TUI-aware PTY runner with a verified `
      + 'managed-account env/argv contract; managed PTY is not supported',
    )
    error.code = 'NOT_SUPPORTED'
    throw error
  }

  async function runPtyCommand({
    runner = pty,
    entry,
    rawInput,
    agent,
    signal,
    ref,
    terminalType: activeTerminalType,
    env: accountEnv,
    launch: accountLaunch,
  }) {
    assertPtyRunner(entry, runner, activeTerminalType)
    assertPtySupportsLaunch(accountLaunch, entry.name, runner)

    const launch = buildCodexLaunchCommand(ref, bin)
    const outcome = await runner.run(agent, {
      type: activeTerminalType,
      cwd: ref.cwd,
      launch,
      launchArgs: buildCodexLaunchArgs(ref, bin),
      readyMarker: CODEX_TUI_READY_MARKER,
      text: buildQuery(entry.name, rawInput),
      submit: true,
      signal,
      timeoutMs: ptyTimeoutMs,
      ...(accountEnv ? { env: accountEnv } : {}),
    })

    const screen = cleanTerminalText(outcome?.text)
    const status = outcome?.status ?? 'completed'
    if (outcome?.needsInput === true) {
      const result = interactiveResult(entry.name, screen, maxOutput)
      if (entry.spendsTokens === true) result.spendsTokens = true
      return result
    }

    const result = {
      text: boundText(screen, maxOutput),
      needsInput: false,
      status,
      sessionId: ref.cliSessionId,
      command: entry.name,
    }
    // `/compact` and the other documented turn starters spend model tokens.
    // Report it so the host can budget; never retry a spending command.
    if (entry.spendsTokens === true) result.spendsTokens = true
    return result
  }

  /**
   * ProviderBridge ensureSession. Lazy by default: it returns the mapped
   * thread ref when one exists, otherwise a placeholder ref, without creating
   * or persisting a thread. Callers that need a durable thread before dispatch
   * pass `create: true`; runCommand does that only after its fail-closed checks.
   */
  async function ensureSession(input = {}) {
    const selectedProvider = normalizeProvider(input.provider)
    const dshSessionId = resolveDshSessionId(input)
    const launch = await commandLaunch({
      agent: input.agent,
      dshSessionId,
      signal: input.signal,
      cwd: input.cwd,
    })
    // Lazy by default: C7 calls ensureSession before runCommand, so creating a
    // thread here would spend one before the command's fail-closed checks. A
    // caller that needs a real id before dispatch (the PTY path) passes
    // `create: true`; runCommand does that only after its own checks.
    return serialize(dshSessionId, () => ensureSessionInternal({
      provider: selectedProvider,
      agent: input.agent,
      signal: input.signal,
      dshSessionId,
      cwd: input.cwd,
      model: input.model,
      create: input.create === true,
      ensureThread: input.ensureThread,
      binding: launch?.binding,
      env: launch?.env,
    }))
  }

  async function runCommand(input = {}) {
    const selectedProvider = normalizeProvider(input.provider)
    throwIfAborted(input.signal)

    const invocation = parseInvocation(input.command, input.rawInput)
    if (invocation.name === '') {
      throw new Error('Codex command bridge: a command name is required')
    }

    let state = configuredState(input)
    if (state === undefined) {
      const loader = typeof input.loadCatalog === 'function' ? input.loadCatalog : loadCatalogFn
      state = catalogStateFrom(await loader(
        selectedProvider,
        input.signal,
        {
          agent: input.agent,
          sessionId: dshSessionIdFromAgent(input.agent),
          cwd: agentCwd(input.agent),
          bin: options.bin,
          binArgs: options.binArgs,
        },
      ))
    }
    if (state === undefined || typeof state.assertExecutable !== 'function') {
      throw new TypeError('Codex command bridge: the catalog state must expose assertExecutable()')
    }

    // Fail closed before any session or process. `assertExecutable` resolves
    // aliases to the canonical entry and refuses unknown or degraded catalogs.
    const entry = state.assertExecutable(invocation.name)
    const canonical = entry.name

    // Pickers and editors cannot be relayed. Do not open a session or spawn.
    if (entry.execution === 'interactive') {
      return interactiveResult(canonical, '', maxOutput)
    }

    // Only `/rename` and `/usage` have a verified protocol path. Refuse any
    // other protocol-classified name before a thread exists.
    if (entry.execution === 'protocol' && entry.name !== 'rename' && entry.name !== 'usage') {
      throw new Error(
        `Codex command "/${canonical}" has no verified protocol path in this build; open Codex to run it.`,
      )
    }

    // A bare `/rename` is a TUI prompt (or generated title); it must not create
    // a thread just to discover that it needs a name.
    if (
      entry.execution === 'protocol'
      && entry.name === 'rename'
      && singleLine(invocation.rawInput) === ''
    ) {
      return interactiveResult(canonical, '', maxOutput)
    }

    const activePty = input.pty ?? pty
    const activeTerminalType = firstString(input.terminalType) ?? terminalType
    if (entry.execution === 'pty') {
      assertPtyRunner(entry, activePty, activeTerminalType)
    }

    const dshSessionId = resolveDshSessionId(input)
    return serialize(dshSessionId, async () => {
      // Resolve the account launch inside the per-session serialization so a
      // turn and a command cannot observe different selections, and so a
      // registry change between commands is picked up on the next command.
      const launch = await commandLaunch({
        agent: input.agent,
        dshSessionId,
        signal: input.signal,
        cwd: input.cwd,
      })
      const accountBinding = launch?.binding
      const accountEnv = launch?.env

      // A managed PTY has no verified transport in the shipping terminal
      // contract. Refuse before a thread is created or a process is spawned.
      if (entry.execution === 'pty') {
        assertPtySupportsLaunch(launch, entry.name, activePty)
      }

      // `/usage` is account-scoped and read-only; it must not require, create,
      // or persist a durable thread. It still uses the session's bound home.
      if (entry.execution === 'protocol' && entry.name === 'usage') {
        assertSessionBinding(dshSessionId, selectedProvider, accountBinding)
        return runUsageCommand({
          signal: input.signal,
          protocol: input.protocol,
          env: accountEnv,
        })
      }

      const ref = await ensureSessionInternal({
        provider: selectedProvider,
        agent: input.agent,
        signal: input.signal,
        dshSessionId,
        cwd: input.cwd,
        model: input.model,
        create: true,
        ensureThread: input.ensureThread,
        binding: accountBinding,
        env: accountEnv,
      })

      if (entry.execution === 'protocol') {
        return runRenameCommand({
          rawInput: invocation.rawInput,
          signal: input.signal,
          ref,
          protocol: input.protocol,
          env: accountEnv,
        })
      }
      if (entry.execution === 'pty') {
        return runPtyCommand({
          runner: activePty,
          entry,
          rawInput: invocation.rawInput,
          agent: input.agent,
          signal: input.signal,
          ref,
          terminalType: activeTerminalType,
          env: accountEnv,
          launch,
        })
      }

      throw new Error(
        `Codex command "/${canonical}" has an unknown execution class "${entry.execution}".`,
      )
    })
  }

  /**
   * Catalog/capability preflight for the handler. Uses only the configured
   * catalog snapshot: it never loads a catalog (which can probe the binary),
   * creates a thread, spawns a process, or writes a mapping. When no snapshot
   * is configured the command cannot be classified until dispatch, which keeps
   * its own fail-closed checks.
   */
  async function preflightCommand(input = {}) {
    normalizeProvider(input.provider)
    throwIfAborted(input.signal)
    const invocation = parseInvocation(input.command, input.rawInput)
    if (invocation.name === '') {
      throw new Error('Codex command bridge: a command name is required')
    }
    const state = configuredState(input)
    if (state === undefined || typeof state.assertExecutable !== 'function') return
    const entry = state.assertExecutable(invocation.name)
    const canonical = entry.name
    if (entry.execution === 'interactive') return
    if (entry.execution === 'protocol' && entry.name !== 'rename' && entry.name !== 'usage') {
      throw new Error(
        `Codex command "/${canonical}" has no verified protocol path in this build; open Codex to run it.`,
      )
    }
    if (
      entry.execution === 'protocol'
      && entry.name === 'rename'
      && singleLine(invocation.rawInput) === ''
    ) {
      return
    }
    if (entry.execution === 'pty') {
      assertPtyRunner(
        entry,
        input.pty ?? pty,
        firstString(input.terminalType) ?? terminalType,
      )
    }
  }

  return {
    provider,
    catalogScope,
    catalogKey,
    loadCatalog: loadCatalogFn,
    runCommand,
    ensureSession,
    preflightCommand,
    protocolClient: protocol,
  }
}

/** Wrapper bridges, keyed by the C3 session map they were built for. */
const wrapperBridges = new WeakMap()

function bridgeForWrapper(input = {}) {
  const supplied = input.bridge
  if (supplied !== undefined) {
    if (
      supplied === null
      || typeof supplied.runCommand !== 'function'
      || typeof supplied.ensureSession !== 'function'
    ) {
      throw new TypeError(
        'Codex command bridge: input.bridge must expose runCommand() and ensureSession()',
      )
    }
    return supplied
  }

  const sessions = input.sessions ?? input.sessionMap
  if (!sessions || typeof sessions.get !== 'function' || typeof sessions.set !== 'function') {
    throw new TypeError(
      'Codex command bridge: pass input.bridge or a C3 input.sessions map; refusing to use an '
      + 'ephemeral in-memory map in production',
    )
  }

  let bridge = wrapperBridges.get(sessions)
  if (bridge === undefined) {
    bridge = createCodexBridge({
      sessions,
      catalog: input.catalog ?? input.catalogState,
      ensureThread: input.ensureThread,
      model: input.model,
      pty: input.pty ?? input.ptyRunner,
      protocol: input.protocol ?? input.protocolClient,
      loadCatalog: input.loadCatalog,
      bin: input.bin,
      terminalType: input.terminalType,
      cwd: input.cwd,
      env: input.env,
      now: input.now,
      maxOutput: input.maxOutput,
      timeoutMs: input.timeoutMs,
      ptyTimeoutMs: input.ptyTimeoutMs,
      protocolTimeoutMs: input.protocolTimeoutMs,
      spawn: input.spawn,
      killTree: input.killTree,
    })
    wrapperBridges.set(sessions, bridge)
  }
  return bridge
}

/** Do not leak wrapper-only fields into the provider call. */
function delegateInput(input) {
  const { bridge, sessions, sessionMap, ...rest } = input ?? {}
  return rest
}

/**
 * `ProviderBridge.runCommand` convenience wrapper. A production host must pass
 * either its constructed `input.bridge` or a C3 `input.sessions` map. A bridge
 * built from a map is cached per map; an ephemeral default map is never used.
 */
export async function runCommand(input = {}) {
  return bridgeForWrapper(input).runCommand(delegateInput(input))
}

/**
 * `ProviderBridge.ensureSession` with the same bridge/session requirement.
 * Lazy by default; pass `create: true` when a durable thread must exist before
 * the next dispatch.
 */
export async function ensureSession(input = {}) {
  return bridgeForWrapper(input).ensureSession(delegateInput(input))
}

export { createCodexProtocolClient }
