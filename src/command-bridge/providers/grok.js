/**
 * Grok command catalog loader.
 *
 * Grok advertises its slash commands over ACP as a `session/update` frame with
 * `update.sessionUpdate === 'available_commands_update'`. The set is
 * **session-scoped**: it changes with cwd, folder trust, memory/goal/workflow
 * settings and loaded skills, and the agent re-advertises it mid-session.
 * A provider-only cache is therefore wrong; see `catalogScope`/`catalogKey`.
 *
 * The ACP catalog is the only safe execution allowlist. Sending an unknown
 * `/name` over `session/prompt` is *not* rejected by Grok: it becomes an
 * ordinary model turn. Everything here fails closed against that.
 *
 * The committed fixture (`test/probes/fixtures/grok-commands.json`) also records
 * documented TUI/pager commands that this session did not advertise. Those are
 * mapped to `execution: 'pty'` or `'interactive'` and are deliberately excluded
 * from the live catalog and from the ACP allowlist.
 *
 * Only `loadCatalog` performs process I/O. Parsing, mapping, redaction and the
 * live-state helper are pure and exported so tests never launch the real CLI.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { applyAccountLaunch } from '../../accounts/launch.js'
import { sanitizeCommandInput } from '../safety.js'
import { createSessionMap } from '../session-map.js'

const GROK_PROVIDER = 'grok'
export const catalogScope = 'session'
export const DEFAULT_TIMEOUT_MS = 30_000
export const GROK_ACP_ARGS = ['agent', '--no-leader', 'stdio']

const AVAILABILITIES = new Set(['acp', 'docs-only'])
const EXECUTIONS = new Set(['protocol', 'pty', 'interactive'])
const CLASSIFICATIONS = new Set([
  'read-only',
  'mutating',
  'destructive',
  'interactive',
  'long-running',
])
const SOURCE_MAP = {
  builtin: 'builtin',
  custom: 'custom',
  extension: 'plugin',
  file: 'plugin',
  plugin: 'plugin',
  skill: 'skill',
  workflow: 'custom',
}

/**
 * Commands that open a modal, picker, editor, browser or account flow. They
 * may be advertised (ACP) but should not be driven blind.
 */
const INTERACTIVE_COMMANDS = new Set([
  'always-approve',
  'auto',
  'config-agents',
  'copy',
  'dashboard',
  'delete',
  'density',
  'docs',
  'edit-prompt',
  'feedback',
  'history',
  'hooks',
  'import-claude',
  'login',
  'logout',
  'marketplace',
  'mcps',
  'memory',
  'model',
  'new',
  'personas',
  'plan',
  'plugins',
  'privacy',
  'rename',
  'resume',
  'settings',
  'skills',
  'theme',
  'tutorial',
  'usage',
  'view-plan',
  'workflows',
])

/** Commands the design's safety section treats as destructive/gated. */
const DESTRUCTIVE_COMMANDS = new Set([
  'always-approve',
  'auto',
  'delete',
  'fork',
  'logout',
  'rewind',
])

/** Commands that can keep running or spend a lot of quota. */
const LONG_RUNNING_COMMANDS = new Set(['deep-research', 'goal', 'loop', 'workflow'])

const READ_ONLY_COMMANDS = new Set([
  'context',
  'copy',
  'doctor',
  'export',
  'feedback',
  'release-notes',
  'session-info',
  'usage',
])

const WINDOWS_ABSOLUTE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]*/g
const WINDOWS_UNC = /\\\\[^\s"'<>|]+/g
const POSIX_ABSOLUTE = /(^|[\s("'`=:,\[])\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]*/g

/**
 * Replace anything that looks like a local absolute path with `<path>`.
 * During the probe, `<home>` and `<probe-cwd>` were already substituted in the
 * committed fixture; this is defence for live descriptions and transcripts.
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

function commandName(value) {
  return typeof value === 'string' ? value.trim().replace(/^\/+/, '') : ''
}

function nameKey(value) {
  return commandName(value).toLowerCase()
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function normalizeAvailability(value, fallback = 'acp') {
  if (value === undefined || value === null || value === '') return fallback
  const key = String(value).trim().toLowerCase()
  if (key === 'acp') return 'acp'
  if (key === 'docs-only' || key === 'docs_only' || key === 'tui' || key === 'pty') {
    return 'docs-only'
  }
  throw new TypeError(`Grok catalog: unknown availability "${String(value)}"`)
}

/**
 * Map an ACP/fixture entry onto a bridge execution mode.
 *
 * Fixture entries carry an explicit `execution` produced by the probe. Live ACP
 * entries do not, so they default to `protocol` unless the command is a known
 * picker/editor (`interactive`). Docs-only TUI commands default to `pty`.
 *
 * @param {{ name?: unknown, execution?: unknown, classification?: unknown, availability?: unknown }} entry
 * @returns {'protocol' | 'pty' | 'interactive'}
 */
export function classifyExecution(entry) {
  if (entry && EXECUTIONS.has(entry.execution)) return entry.execution

  const name = commandName(entry?.name)
  const availability = entry?.availability === 'docs-only' ? 'docs-only' : 'acp'

  if (INTERACTIVE_COMMANDS.has(name) || entry?.classification === 'interactive') {
    return 'interactive'
  }
  if (availability === 'docs-only') return 'pty'
  return 'protocol'
}

/** Alias kept for provider bridges that call the mapping `mapExecution`. */
const mapExecution = classifyExecution

function mapSource(entry) {
  const key = typeof entry?.source === 'string' ? entry.source.trim().toLowerCase() : ''
  if (SOURCE_MAP[key]) return SOURCE_MAP[key]

  const meta = entry?._meta
  if (meta && typeof meta === 'object') {
    if (firstString(meta.workflowSource, meta.workflowPath)) return 'custom'
    if (firstString(meta.scope, meta.qualifiedName)) return 'skill'
  }
  return 'builtin'
}

function deriveOrigin(entry, source) {
  const explicit = firstString(entry?.origin)
  if (explicit) return explicit

  const meta = entry?._meta
  if (meta && typeof meta === 'object') {
    const workflowSource = firstString(meta.workflowSource)
    if (workflowSource) return `workflow:${workflowSource}`
    const qualifiedName = firstString(meta.qualifiedName)
    if (qualifiedName && qualifiedName.includes(':')) {
      return `skill:${qualifiedName.split(':')[0]}`
    }
    const scope = firstString(meta.scope)
    if (scope) return `skill:${scope}`
  }

  const qualifiedName = firstString(entry?.qualifiedName)
  if (qualifiedName && qualifiedName.includes(':')) {
    return `skill:${qualifiedName.split(':')[0]}`
  }
  return source
}

function classifyCommand(entry) {
  if (entry && CLASSIFICATIONS.has(entry.classification)) return entry.classification

  const name = commandName(entry?.name)
  if (DESTRUCTIVE_COMMANDS.has(name)) return 'destructive'
  if (LONG_RUNNING_COMMANDS.has(name)) return 'long-running'
  if (READ_ONLY_COMMANDS.has(name)) return 'read-only'
  if (INTERACTIVE_COMMANDS.has(name)) return 'interactive'
  return 'mutating'
}

function normalizeSubcommand(subcommand, index) {
  if (!subcommand || typeof subcommand !== 'object') {
    throw new TypeError(`Grok catalog subcommand at index ${index} is not an object`)
  }
  const name = commandName(subcommand.name)
  if (!name) {
    throw new TypeError(`Grok catalog subcommand at index ${index} has no usable name`)
  }
  const normalized = { name, description: redactPaths(subcommand.description) }
  if (typeof subcommand.usage === 'string' && subcommand.usage.length > 0) {
    normalized.usage = redactPaths(subcommand.usage)
  }
  return normalized
}

function normalizeCommand(entry, index, availabilityOverride) {
  if (!entry || typeof entry !== 'object') {
    throw new TypeError(`Grok catalog entry at index ${index} is not an object`)
  }
  const name = commandName(entry.name)
  if (!name) {
    throw new TypeError(`Grok catalog entry at index ${index} has no usable name`)
  }

  const availability = normalizeAvailability(
    entry.availability,
    availabilityOverride || 'acp',
  )
  const source = mapSource(entry)
  const command = {
    name,
    description: redactPaths(entry.description),
    source,
    execution: classifyExecution({ ...entry, name, availability }),
    availability,
    classification: classifyCommand(entry),
    origin: deriveOrigin(entry, source),
  }

  if (Array.isArray(entry.aliases)) {
    const aliases = []
    for (const alias of entry.aliases) {
      const normalized = commandName(alias)
      if (normalized && nameKey(normalized) !== nameKey(name) && !aliases.includes(normalized)) {
        aliases.push(normalized)
      }
    }
    if (aliases.length > 0) command.aliases = aliases
  }

  const inputHint = firstString(entry.inputHint, entry.input?.hint)
  if (inputHint !== undefined) command.inputHint = redactPaths(inputHint)

  if (Array.isArray(entry.subcommands) && entry.subcommands.length > 0) {
    command.subcommands = entry.subcommands.map(normalizeSubcommand)
  }

  const qualifiedName = firstString(entry.qualifiedName, entry._meta?.qualifiedName)
  if (qualifiedName !== undefined) command.qualifiedName = qualifiedName

  // Preserve the docs-only display marker through a catalog round trip.
  const sourceMarker = firstString(entry.sourceMarker)
  if (sourceMarker !== undefined) command.sourceMarker = sourceMarker
  if (entry.docsOnly === true) command.docsOnly = true

  return command
}

/**
 * Find an advertised command array in the shapes Grok emits or the probe saved.
 *
 * Accepted:
 * - commit fixture `{ commands: [...] }`;
 * - ACP update `{ sessionUpdate: 'available_commands_update', availableCommands }`;
 * - JSON-RPC notification `{ method: 'session/update', params: { update } }`;
 * - a bare array;
 * - a JSON string of any of the above.
 *
 * @param {unknown} payload
 * @param {number} [depth]
 * @returns {{ entries: unknown[], availabilityOverride: 'acp' | null, sessionId?: string } | null}
 */
function extractAvailableCommands(payload, depth = 0) {
  if (depth > 5) return null

  if (typeof payload === 'string') {
    try {
      return extractAvailableCommands(JSON.parse(payload), depth + 1)
    } catch {
      return null
    }
  }

  if (Array.isArray(payload)) {
    return { entries: payload, availabilityOverride: null }
  }
  if (!payload || typeof payload !== 'object') return null

  const sessionId = firstString(payload.sessionId, payload.params?.sessionId)

  if (payload.params && typeof payload.params === 'object') {
    const nested = extractAvailableCommands(payload.params, depth + 1)
    if (nested && sessionId && !nested.sessionId) nested.sessionId = sessionId
    return nested
  }
  if (payload.update && typeof payload.update === 'object') {
    const nested = extractAvailableCommands(payload.update, depth + 1)
    if (nested && sessionId && !nested.sessionId) nested.sessionId = sessionId
    return nested
  }

  if (payload.sessionUpdate === 'available_commands_update') {
    if (!Array.isArray(payload.availableCommands)) return null
    return { entries: payload.availableCommands, availabilityOverride: 'acp', sessionId }
  }
  if (Array.isArray(payload.availableCommands)) {
    return { entries: payload.availableCommands, availabilityOverride: 'acp', sessionId }
  }
  if (Array.isArray(payload.commands)) {
    return { entries: payload.commands, availabilityOverride: null, sessionId }
  }
  if (Array.isArray(payload.data?.commands)) {
    return { entries: payload.data.commands, availabilityOverride: null, sessionId }
  }
  if (Array.isArray(payload.data?.availableCommands)) {
    return { entries: payload.data.availableCommands, availabilityOverride: 'acp', sessionId }
  }
  return null
}

/**
 * Parse a fixture, an ACP update, or a JSON-RPC notification into a catalog.
 *
 * All entries are preserved, including docs-only ones, so callers can build the
 * PTY/TUI set separately. `availability` is carried on each command and the
 * live ACP allowlist is `availability === 'acp'`.
 *
 * @param {unknown} payload
 * @param {{ provider?: string, now?: () => number, version?: string, sessionId?: string }} [options]
 * @returns {{ provider: string, commands: Array<object>, fetchedAt: number, version?: string, sessionId?: string }}
 */
export function parseCatalog(payload, options = {}) {
  const extracted = extractAvailableCommands(payload)
  if (!extracted) {
    throw new TypeError(
      'Grok catalog payload is malformed: no available_commands_update or commands array found',
    )
  }

  const commands = extracted.entries.map((entry, index) => normalizeCommand(
    entry,
    index,
    extracted.availabilityOverride,
  ))
  if (commands.length === 0) {
    throw new Error(
      'Grok advertised an empty command set; refusing to present it as a successful catalog',
    )
  }

  const now = typeof options.now === 'function' ? options.now : Date.now
  const catalog = {
    provider: options.provider || GROK_PROVIDER,
    commands,
    fetchedAt: now(),
  }

  const version = firstString(
    options.version,
    payload?.cliVersion,
    payload?.version,
    payload?.params?.update?.version,
    payload?.params?.version,
  )
  if (version !== undefined) catalog.version = version

  const sessionId = firstString(
    options.sessionId,
    extracted.sessionId,
    payload?.sessionId,
    payload?.params?.sessionId,
    payload?.result?.sessionId,
  )
  if (sessionId !== undefined) catalog.sessionId = sessionId

  return catalog
}

/**
 * Return only entries that may be sent over ACP.
 *
 * @param {Array<object>} commands
 * @returns {Array<object>}
 */
export function advertisedCommands(commands) {
  return (Array.isArray(commands) ? commands : [])
    .filter((command) => command?.availability === 'acp')
}

/**
 * Parse a payload and keep only the advertised ACP set.
 *
 * @param {unknown} payload
 * @param {object} [options]
 * @returns {{ provider: string, commands: Array<object>, fetchedAt: number, version?: string, sessionId?: string }}
 */
function parseAdvertisedCommands(payload, options = {}) {
  const catalog = parseCatalog(payload, options)
  const commands = advertisedCommands(catalog.commands)
  if (commands.length === 0) {
    throw new Error(
      'Grok advertised no ACP commands; refusing to present an empty menu as success',
    )
  }
  return { ...catalog, commands }
}

/**
 * Live catalog state for one Grok/ACP session.
 *
 * It holds the currently advertised set and (when the fixture/docs were
 * supplied) the separate docs-only TUI set. `refreshFromUpdate` atomically
 * replaces the advertised set, so a skills reload or a `session/load` can
 * change the menu without restarting the bridge. A malformed or empty update
 * throws and leaves the previous set intact.
 */
class GrokCatalogState {
  #provider
  #now
  #version
  #sessionId
  #fetchedAt
  #advertised = []
  #docsOnly = []

  /**
   * @param {unknown} payload Initial fixture or advertised update.
   * @param {{ provider?: string, now?: () => number, version?: string, sessionId?: string }} [options]
   */
  constructor(payload, options = {}) {
    const catalog = parseCatalog(payload, options)
    const advertised = advertisedCommands(catalog.commands)
    if (advertised.length === 0) {
      throw new Error('Grok catalog state requires at least one advertised ACP command')
    }
    this.#provider = catalog.provider
    this.#now = typeof options.now === 'function' ? options.now : Date.now
    this.#version = catalog.version
    this.#sessionId = catalog.sessionId
    this.#fetchedAt = catalog.fetchedAt
    this.#advertised = advertised
    this.#docsOnly = catalog.commands.filter((command) => command.availability === 'docs-only')
  }

  /** Commands currently advertised over ACP (safe to send). */
  get commands() {
    return [...this.#advertised]
  }

  /** Docs-only/pager commands known for this CLI, for a PTY driver or UI. */
  get docsOnlyCommands() {
    return [...this.#docsOnly]
  }

  /** Advertised plus docs-only, for a menu that marks execution mode. */
  get allCommands() {
    return [...this.#advertised, ...this.#docsOnly]
  }

  /** A CommandCatalog-shaped snapshot of the live advertised set. */
  get catalog() {
    const snapshot = {
      provider: this.#provider,
      commands: this.commands,
      fetchedAt: this.#fetchedAt,
    }
    if (this.#version !== undefined) snapshot.version = this.#version
    if (this.#sessionId !== undefined) snapshot.sessionId = this.#sessionId
    return snapshot
  }

  /** Names of advertised commands, before alias resolution. */
  get advertisedNames() {
    return this.#advertised.map((command) => command.name)
  }

  /**
   * Resolve a canonical name or an advertised command's alias.
   *
   * @param {string} name
   * @returns {object | null}
   */
  resolve(name) {
    const key = nameKey(name)
    if (!key) return null
    for (const command of this.#advertised) {
      if (nameKey(command.name) === key) return command
      if (Array.isArray(command.aliases) && command.aliases.some((alias) => nameKey(alias) === key)) {
        return command
      }
    }

    // Live ACP advertisements carry no alias arrays. Resolve a documented alias
    // only while its canonical base command is advertised in this session.
    const canonical = ACP_ALIASES.get(key)
    if (canonical !== undefined) {
      for (const command of this.#advertised) {
        if (nameKey(command.name) === nameKey(canonical)) return command
      }
    }
    return null
  }

  /**
   * Whether a name may be sent over ACP. Aliases of advertised commands are
   * allowed because they resolve to an advertised command and Grok accepts them
   * (the probe verified `/status` for `session-info`).
   *
   * @param {string} name
   * @returns {boolean}
   */
  isAllowed(name) {
    return this.resolve(name) !== null
  }

  /**
   * Fail-closed guard for the driver boundary.
   *
   * @param {string} name
   * @returns {object} The advertised command or its alias target.
   */
  assertAllowed(name) {
    const command = this.resolve(name)
    if (!command) {
      throw new Error(
        `Grok command "${commandName(name)}" is not advertised for this session; refusing to send it over ACP`,
      )
    }
    return command
  }

  /**
   * Replace the advertised set from an ACP `available_commands_update`.
   *
   * Validation is atomic: parse first, then assign. An empty or malformed
   * update throws and the previous set remains active.
   *
   * @param {unknown} update
   * @returns {{ provider: string, commands: Array<object>, fetchedAt: number, version?: string, sessionId?: string }}
   */
  refreshFromUpdate(update) {
    const parsed = parseCatalog(update, {
      provider: this.#provider,
      now: this.#now,
      version: this.#version,
      sessionId: this.#sessionId,
    })
    const advertised = advertisedCommands(parsed.commands)
    if (advertised.length === 0) {
      throw new Error(
        'Grok update contained no advertised ACP commands; keeping the previous catalog',
      )
    }
    const docsOnly = parsed.commands.filter((command) => command.availability === 'docs-only')

    this.#advertised = advertised
    if (docsOnly.length > 0) this.#docsOnly = docsOnly
    this.#fetchedAt = parsed.fetchedAt
    this.#sessionId = parsed.sessionId
    return this.catalog
  }
}

/**
 * Create a live catalog state for one session.
 *
 * @param {unknown} payload Initial fixture or advertised update.
 * @param {object} [options]
 * @returns {GrokCatalogState}
 */
export function createGrokCatalogState(payload, options = {}) {
  return new GrokCatalogState(payload, options)
}

/**
 * Cache key for one session's catalog. The DSH session id is required: without
 * it, two different cwds/skills sets would collide.
 *
 * @param {string} provider
 * @param {{ sessionId?: string, cwd?: string, agent?: unknown }} [context]
 * @returns {string}
 */
export function catalogKey(provider, context = {}) {
  const name = typeof provider === 'string' && provider.trim() ? provider.trim() : GROK_PROVIDER
  const sessionId = context?.sessionId
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new Error(
      `command bridge: the ${name} catalog is session-scoped but context.sessionId is missing`,
    )
  }
  return `${name}:${sessionId.trim()}`
}

function errorText(error) {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    if (typeof error.message === 'string') return error.message
    try { return JSON.stringify(error) } catch { return 'unknown error' }
  }
  return error === undefined ? 'unknown error' : String(error)
}

function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(reason === undefined ? 'Grok catalog load aborted' : String(reason))
  error.name = 'AbortError'
  return error
}

/**
 * Candidate executables in resolution order. The host route's existing list
 * uses `~/.grok/bin`; DSH-managed installs live under `~/.dsh/clis`; and PATH
 * is the final fallback. Windows publishes `.exe` shims, POSIX does not.
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, home?: string }} [options]
 * @returns {string[]}
 */
export function grokBinaryCandidates({
  env = process.env,
  platform = process.platform,
  home = env.USERPROFILE || env.HOME || homedir(),
} = {}) {
  const suffixes = platform === 'win32' ? ['.exe', ''] : ['', '.exe']
  const candidates = []
  if (env.GROK_BIN && String(env.GROK_BIN).trim()) candidates.push(String(env.GROK_BIN).trim())
  if (home) {
    for (const suffix of suffixes) candidates.push(join(home, '.grok', 'bin', `grok${suffix}`))
    for (const suffix of suffixes) candidates.push(join(home, '.dsh', 'clis', 'grok', `grok${suffix}`))
  }
  candidates.push('grok')
  return [...new Set(candidates)]
}

function isBareCommand(candidate) {
  return !/[/\\]/.test(candidate)
}

/**
 * Resolve a Grok executable from an explicit host route (`bin`/`binArgs`) or
 * the default candidate list. Absolute candidates are checked for existence;
 * a bare command is left for PATH resolution. If nothing exists, PATH is
 * returned so the spawn error names the command instead of a stale path.
 *
 * @param {{
 *   bin?: string | string[],
 *   env?: NodeJS.ProcessEnv,
 *   platform?: string,
 *   home?: string,
 *   exists?: (path: string) => boolean,
 * }} [options]
 * @returns {string}
 */
export function resolveGrokBinary({
  bin,
  env = process.env,
  platform = process.platform,
  home = env.USERPROFILE || env.HOME || homedir(),
  exists = existsSync,
} = {}) {
  let candidates
  if (Array.isArray(bin)) {
    candidates = bin.map((entry) => (typeof entry === 'string' ? entry.trim() : '')).filter(Boolean)
  } else if (typeof bin === 'string' && bin.trim()) {
    candidates = [bin.trim()]
  } else {
    candidates = grokBinaryCandidates({ env, platform, home })
  }

  for (const candidate of candidates) {
    if (isBareCommand(candidate) || exists(candidate)) return candidate
  }
  return candidates.find(isBareCommand) || candidates[candidates.length - 1] || 'grok'
}

/** Best-effort `grok --version`; the ACP frames do not carry it. */
function readGrokVersion(bin, binArgs = [], env) {
  try {
    const result = spawnSync(bin, [...binArgs, '--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      ...(env && typeof env === 'object' ? { env } : {}),
    })
    const text = String(result.stdout || result.stderr || '')
    const match = text.match(/grok\s+([0-9][^\s(]*)/i) || text.match(/(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/)
    return match ? match[1] : undefined
  } catch {
    return undefined
  }
}

/** Kill a Grok ACP child and its descendants before the loader settles. */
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

function normalizeLoadArgs(providerOrSignal, maybeSignal, maybeContext) {
  if (typeof providerOrSignal === 'string') {
    return {
      provider: providerOrSignal.trim() || GROK_PROVIDER,
      signal: maybeSignal,
      context: maybeContext && typeof maybeContext === 'object' ? maybeContext : {},
    }
  }
  if (providerOrSignal && typeof providerOrSignal === 'object') {
    if ('aborted' in providerOrSignal) {
      return {
        provider: GROK_PROVIDER,
        signal: providerOrSignal,
        context: maybeContext && typeof maybeContext === 'object' ? maybeContext : {},
      }
    }
    return {
      provider: GROK_PROVIDER,
      signal: maybeSignal,
      context: maybeContext && typeof maybeContext === 'object' ? maybeContext : providerOrSignal,
    }
  }
  return {
    provider: GROK_PROVIDER,
    signal: maybeSignal,
    context: maybeContext && typeof maybeContext === 'object' ? maybeContext : {},
  }
}

/**
 * Build a catalog loader with injectable process I/O for tests.
 *
 * ACP handshake (newline-delimited JSON-RPC 2.0):
 *   initialize -> session/new { cwd, mcpServers: [] } -> wait for
 *   session/update with available_commands_update.
 *
 * @param {object} [options]
 * @param {Function} [options.spawn] child_process.spawn-compatible function.
 * @param {Function} [options.killTree] Called with the child in `finally`.
 * @param {string | string[]} [options.bin] Host route executable or candidate list.
 * @param {string[]} [options.binArgs] Host route prefix (Windows shims use this).
 * @param {number} [options.timeoutMs] Handshake timeout.
 * @param {() => number} [options.now] Clock for `fetchedAt`.
 * @param {() => string | undefined} [options.readVersion] Best-effort CLI version.
 * @param {NodeJS.ProcessEnv} [options.env] Environment for the ACP process.
 */
export function createGrokCatalogLoader(options = {}) {
  const {
    spawn: spawnProcess = spawn,
    killTree = defaultKillTree,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    now = Date.now,
    env = process.env,
  } = options
  const bin = resolveGrokBinary({ bin: options.bin, env })
  const binArgs = options.binArgs ?? []
  if (!Array.isArray(binArgs) || binArgs.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('Grok catalog: binArgs must be an array of strings')
  }
  const readVersion = options.readVersion ?? ((callEnv) => readGrokVersion(bin, binArgs, callEnv))
  const args = [...binArgs, ...GROK_ACP_ARGS]

  return async function grokLoadCatalog(providerOrSignal, maybeSignal, maybeContext) {
    const { provider, signal, context } = normalizeLoadArgs(
      providerOrSignal,
      maybeSignal,
      maybeContext,
    )
    if (signal?.aborted) throw abortError(signal)

    const cwd = firstString(context?.cwd) || process.cwd()
    // A bridge resolves one account per operation; the factory env is only the
    // legacy base, never a mount-time credential snapshot.
    const callEnv = context?.env && typeof context.env === 'object' && !Array.isArray(context.env)
      ? context.env
      : env
    let child
    let timer
    let onAbort

    try {
      child = spawnProcess(bin, args, {
        cwd,
        env: callEnv,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        // A POSIX process group lets the default kill reach descendants.
        detached: process.platform !== 'win32',
      })
      if (!child || typeof child.on !== 'function' || !child.stdout || !child.stdin) {
        throw new Error('Grok ACP spawner did not return a child process with stdio')
      }

      const catalog = await new Promise((resolve, reject) => {
        let settled = false
        let buffer = ''
        let stderr = ''
        let version
        let versionRead = false
        let sessionId

        const finish = (error, value) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          if (error) reject(error)
          else resolve(value)
        }

        const getVersion = () => {
          if (versionRead) return version
          versionRead = true
          if (typeof readVersion === 'function') {
            try {
              const detected = readVersion(callEnv)
              if (typeof detected === 'string' && detected.trim().length > 0) {
                version = detected.trim()
              }
            } catch {
              // Version is optional; a probe failure must not fail the catalog.
            }
          }
          return version
        }

        const write = (message) => {
          try {
            child.stdin.write(`${JSON.stringify(message)}\n`)
          } catch (error) {
            finish(new Error(`failed to write Grok ACP ${message.method || 'request'}: ${errorText(error)}`))
          }
        }

        const acceptUpdate = (update, frameSessionId) => {
          let catalog
          try {
            catalog = parseAdvertisedCommands(update, {
              provider,
              now,
              version: getVersion(),
              sessionId: frameSessionId || sessionId,
            })
          } catch (error) {
            finish(new Error(`Grok advertised an unusable command set: ${errorText(error)}`))
            return
          }
          finish(null, catalog)
        }

        const handle = (message) => {
          if (!message || typeof message !== 'object') return

          // ACP server-to-client requests also carry ids. They must be answered
          // before id-based response matching, or an fs/permission request with
          // id 1/2 is mistaken for initialize/session-new and stalls the peer.
          if (typeof message.method === 'string' && message.id !== undefined) {
            if (message.method === 'session/request_permission') {
              write({
                jsonrpc: '2.0',
                id: message.id,
                result: { outcome: { outcome: 'cancelled' } },
              })
            } else {
              write({
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32601, message: 'Client method not supported' },
              })
            }
            return
          }

          if (message.error) {
            const label = message.id === 1 ? 'initialize' : message.id === 2 ? 'session/new' : 'ACP request'
            finish(new Error(`Grok ACP ${label} failed: ${errorText(message.error)}`))
            return
          }

          if (message.id === 1) {
            // initialize succeeded; create the session whose catalog we want.
            write({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/new',
              params: { cwd, mcpServers: [] },
            })
            return
          }
          if (message.id === 2) {
            sessionId = firstString(message.result?.sessionId, sessionId)
            return
          }

          if (message.method === 'session/update') {
            const update = message.params?.update
            if (update?.sessionUpdate === 'available_commands_update') {
              acceptUpdate(update, message.params?.sessionId)
            }
            return
          }
          if (message.method === 'available_commands_update') {
            acceptUpdate(message.params || message, message.params?.sessionId)
          }
        }

        child.stdout.setEncoding?.('utf8')
        child.stderr?.setEncoding?.('utf8')

        child.stdout.on('data', (chunk) => {
          buffer += String(chunk)
          let index
          while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index).trim()
            buffer = buffer.slice(index + 1)
            if (!line) continue
            let message
            try { message = JSON.parse(line) } catch { continue }
            handle(message)
            if (settled) return
          }
        })

        child.stderr?.on('data', (chunk) => {
          stderr = (stderr + String(chunk)).slice(-4_000)
        })

        child.on('error', (error) => {
          finish(new Error(`failed to start Grok ACP: ${errorText(error)}`))
        })

        child.on('close', (code, closeSignal) => {
          if (settled) return
          const reason = code ?? closeSignal ?? 'unknown'
          const detail = stderr.trim() ? `: ${stderr.trim()}` : ''
          finish(new Error(
            `Grok ACP exited before advertising commands (exit ${reason})${detail}`,
          ))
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
          finish(new Error(
            `Grok ACP command catalog timed out after ${timeoutMs}ms without an advertised set`,
          ))
        }, timeoutMs)

        if (settled) return
        write({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: 'dsh-llm-cli-grok', version: '0.0.0' },
          },
        })
      })

      return catalog
    } finally {
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      if (child) {
        try { await killTree(child) } catch { /* cleanup must not mask the result */ }
      }
    }
  }
}

/**
 * Load the Grok command catalog from a live ACP session.
 *
 * Accepts `loadCatalog(signal)`, `loadCatalog(provider, signal)` and
 * `loadCatalog(provider, signal, context)` (the `ProviderBridge` shape). The
 * ACP process is created in `context.cwd`; without a session id it still loads
 * the set for that cwd, but the bridge must never cache it without one.
 *
 * The returned catalog merges the fixed docs-only menu (marked
 * `availability: 'docs-only'`) so the `/` menu can show PTY and interactive
 * entries. `advertisedCommands()` still returns only the ACP execution
 * allowlist.
 *
 * Throws if no advertised set can be obtained; it never returns an empty menu
 * as success.
 *
 * @param {string | AbortSignal} [providerOrSignal]
 * @param {AbortSignal} [maybeSignal]
 * @param {{ sessionId?: string, cwd?: string, agent?: unknown }} [maybeContext]
 * @returns {Promise<{ provider: string, commands: Array<object>, fetchedAt: number, version?: string, sessionId?: string }>}
 */
export async function loadCatalog(providerOrSignal, maybeSignal, maybeContext) {
  const catalog = await createGrokCatalogLoader()(providerOrSignal, maybeSignal, maybeContext)
  return mergeDocsOnlyCatalog(catalog)
}

/* ------------------------------------------------------------------------- *
 * Execution (G3)
 *
 * The ACP catalog is the only safe execution allowlist. An advertised name runs
 * as a host turn over `session/prompt`; a fixed docs-only allowlist runs through
 * the PTY; interactive pickers return "Open in CLI". Anything else is refused
 * before a prompt is written.
 * ------------------------------------------------------------------------- */

/** Image prompts are not supported by this ACP agent. */
export const GROK_PROMPT_CAPABILITIES = Object.freeze({
  image: false,
  audio: false,
  embeddedContext: true,
})

/** A long-running command still needs a finite deadline. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000

/** Maximum characters returned from a command. */
const MAX_COMMAND_TEXT = 12_000

/**
 * Docs-only commands parsed from the CLI's own reference. They were not
 * advertised over ACP, so they must never reach `session/prompt`; the pager
 * commands run in the TUI and the pickers/editors/browsers are relayed as
 * "Open in CLI". Classification follows the authoritative Grok classification
 * document (52 entries: 21 pty, 31 interactive).
 */
const DOCS_ONLY_COMMANDS = new Map()
const DOCS_ONLY_ALIASES = new Map()

function docsOnly(name, execution, classification, aliases = []) {
  DOCS_ONLY_COMMANDS.set(name, { name, execution, classification, aliases })
  for (const alias of aliases) DOCS_ONLY_ALIASES.set(alias, name)
}

docsOnly('new', 'interactive', 'interactive', ['clear'])
docsOnly('resume', 'interactive', 'interactive')
docsOnly('dashboard', 'interactive', 'interactive', ['agents-dashboard', 'sessions'])
docsOnly('fork', 'pty', 'mutating')
docsOnly('rewind', 'pty', 'mutating', ['undo'])
docsOnly('copy', 'interactive', 'read-only')
docsOnly('export', 'pty', 'read-only')
docsOnly('quit', 'pty', 'mutating', ['exit'])
docsOnly('home', 'pty', 'mutating', ['welcome'])
docsOnly('delete', 'interactive', 'destructive')
docsOnly('rename', 'interactive', 'interactive', ['title'])
docsOnly('model', 'interactive', 'mutating', ['m'])
docsOnly('effort', 'pty', 'mutating')
docsOnly('context-window', 'pty', 'mutating')
docsOnly('auto', 'interactive', 'destructive')
docsOnly('multiline', 'pty', 'mutating', ['ml'])
docsOnly('history', 'interactive', 'interactive')
docsOnly('compact-mode', 'pty', 'mutating')
docsOnly('density', 'interactive', 'interactive')
docsOnly('vim-mode', 'pty', 'mutating')
docsOnly('edit-prompt', 'interactive', 'interactive')
docsOnly('minimal', 'pty', 'mutating')
docsOnly('fullscreen', 'pty', 'mutating', ['full'])
docsOnly('plan', 'interactive', 'interactive')
docsOnly('view-plan', 'interactive', 'interactive', ['show-plan', 'plan-view'])
docsOnly('memory', 'interactive', 'interactive', ['mem'])
docsOnly('flush', 'pty', 'mutating')
docsOnly('dream', 'pty', 'mutating')
docsOnly('remember', 'pty', 'mutating')
docsOnly('hooks', 'interactive', 'interactive')
docsOnly('plugins', 'interactive', 'interactive')
docsOnly('marketplace', 'interactive', 'interactive')
docsOnly('skills', 'interactive', 'interactive')
docsOnly('imagine', 'pty', 'mutating')
docsOnly('imagine-video', 'pty', 'mutating')
docsOnly('workflows', 'interactive', 'interactive')
docsOnly('theme', 'interactive', 'interactive', ['t'])
docsOnly('btw', 'pty', 'mutating')
docsOnly('mcps', 'interactive', 'interactive')
docsOnly('doctor', 'pty', 'mutating')
docsOnly('release-notes', 'pty', 'read-only', ['changelog'])
docsOnly('docs', 'interactive', 'interactive', ['howto', 'guides'])
docsOnly('tutorial', 'interactive', 'interactive', ['tour', 'onboarding'])
docsOnly('import-claude', 'interactive', 'interactive')
docsOnly('config-agents', 'interactive', 'interactive', ['agents'])
docsOnly('personas', 'interactive', 'interactive')
docsOnly('login', 'interactive', 'interactive')
docsOnly('logout', 'interactive', 'destructive')
docsOnly('usage', 'interactive', 'interactive', ['cost'])
docsOnly('privacy', 'interactive', 'interactive')
docsOnly('settings', 'interactive', 'interactive', ['config', 'preferences', 'prefs'])
docsOnly('timestamps', 'pty', 'mutating')

/** Docs-only commands that can also appear in a configured ACP session. */
const GATED_DOCS_ONLY = new Set(['memory', 'flush', 'dream'])

/** Advertised commands that still require user input. */
const ACP_INTERACTIVE = new Map([
  ['always-approve', { name: 'always-approve', aliases: ['yolo'] }],
  ['feedback', { name: 'feedback', aliases: [] }],
])

/**
 * Documented aliases for ACP-advertised base commands. The live ACP
 * advertisement carries no alias arrays (the G2 probe saw only `name`,
 * `description`, `input` and `_meta`), so the docs table supplies them. An alias
 * is usable only while its canonical command is actually advertised.
 */
const ACP_ALIASES = new Map([
  ['status', 'session-info'],
  ['info', 'session-info'],
  ['yolo', 'always-approve'],
])

function stripProviderPrefix(name, provider) {
  const prefix = `${provider}:`
  return name.startsWith(prefix) ? name.slice(prefix.length) : name
}

function resolveDocsOnly(name) {
  if (DOCS_ONLY_COMMANDS.has(name)) return DOCS_ONLY_COMMANDS.get(name)
  const canonical = DOCS_ONLY_ALIASES.get(name)
  return canonical === undefined ? undefined : DOCS_ONLY_COMMANDS.get(canonical)
}

/**
 * Return the fixed docs-only entry for a canonical name or alias, or
 * `undefined` when the name is unknown. Unknown names stay fail-closed.
 */
export function docsOnlyCommand(name) {
  const entry = resolveDocsOnly(commandName(name))
  return entry === undefined
    ? undefined
    : { ...entry, aliases: [...(entry.aliases ?? [])] }
}

/**
 * Catalog-shaped docs-only entries for the `/` menu. They carry
 * `availability: 'docs-only'`, the bridge execution (`pty` or `interactive`),
 * and a `sourceMarker`/`origin` so a host can render them differently without
 * mistaking them for ACP-advertised commands.
 */
export function docsOnlyCatalogCommands() {
  return [...DOCS_ONLY_COMMANDS.values()].map((entry) => ({
    name: entry.name,
    description: entry.execution === 'pty'
      ? 'Grok docs-only pager command'
      : 'Grok docs-only interactive command',
    source: 'builtin',
    execution: entry.execution,
    availability: 'docs-only',
    classification: entry.classification,
    origin: 'docs-only',
    sourceMarker: 'docs-only',
    docsOnly: true,
    ...(entry.aliases.length > 0 ? { aliases: [...entry.aliases] } : {}),
  }))
}

/**
 * Merge the fixed docs-only menu into an ACP-advertised catalog. The ACP entry
 * wins on a name collision, so the live allowlist stays the authoritative
 * execution set; docs-only entries are display/PTY metadata only.
 */
export function mergeDocsOnlyCatalog(catalog) {
  if (!catalog || !Array.isArray(catalog.commands)) {
    throw new TypeError('Grok catalog merge requires catalog.commands')
  }

  const aliasesByCanonical = new Map()
  for (const [alias, canonical] of ACP_ALIASES) {
    const aliases = aliasesByCanonical.get(canonical) ?? []
    aliases.push(alias)
    aliasesByCanonical.set(canonical, aliases)
  }

  const commands = catalog.commands.map((command) => {
    const extra = aliasesByCanonical.get(command.name)
    if (extra === undefined || extra.length === 0) return command
    const aliases = [...(Array.isArray(command.aliases) ? command.aliases : [])]
    for (const alias of extra) {
      if (!aliases.includes(alias)) aliases.push(alias)
    }
    return { ...command, aliases }
  })
  const seen = new Set(commands.map((command) => command.name))
  for (const entry of docsOnlyCatalogCommands()) {
    if (seen.has(entry.name)) continue
    seen.add(entry.name)
    commands.push(entry)
  }
  return { ...catalog, commands }
}

function resolveAcpInteractive(name) {
  if (ACP_INTERACTIVE.has(name)) return ACP_INTERACTIVE.get(name)
  for (const entry of ACP_INTERACTIVE.values()) {
    if (entry.aliases.includes(name)) return entry
  }
  return undefined
}

/**
 * Resolve a canonical name or an advertised alias. Matching is case-sensitive;
 * `Session-Info` must not resolve just because `session-info` is advertised.
 */
function resolveAdvertisedExact(state, name) {
  for (const command of state.commands) {
    if (command.name === name) return command
    if (Array.isArray(command.aliases) && command.aliases.includes(name)) return command
  }

  // The live advertisement has no aliases; resolve a documented alias only when
  // its canonical base command is advertised for this same session.
  const canonical = ACP_ALIASES.get(name)
  if (canonical !== undefined) {
    for (const command of state.commands) {
      if (command.name === canonical) return command
    }
  }
  return undefined
}

/** The DSH session id carried by the agent, with a conservative fallback. */
export function dshSessionIdFromAgent(agent) {
  const candidates = [
    agent?.sessionId,
    agent?.session?.id,
    agent?.session?.header?.id,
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

function normalizeProvider(value) {
  const provider = firstString(value) || GROK_PROVIDER
  if (provider !== GROK_PROVIDER) {
    throw new Error(`Grok bridge cannot run provider "${provider}"`)
  }
  return provider
}

function resolveDshSessionId(input) {
  const id = firstString(input?.dshSessionId) || dshSessionIdFromAgent(input?.agent)
  if (id === undefined) {
    throw new Error(
      'Grok command bridge: the DSH session id is unavailable; pass an agent with sessionId/session.id',
    )
  }
  return id
}

function parseCommandInvocation(command) {
  if (typeof command === 'string') {
    const text = sanitizeCommandInput(command).replace(/^\/+/, '').trim()
    const [name, ...rest] = text.split(' ')
    return { name: name ?? '', args: rest.filter(Boolean).join(' ') }
  }
  return { name: commandName(command?.name), args: '' }
}

function boundCommandText(value) {
  const text = typeof value === 'string' ? value : ''
  return text.length > MAX_COMMAND_TEXT ? text.slice(-MAX_COMMAND_TEXT) : text
}

/** Keep the streaming accumulator bounded instead of buffering an unbounded turn. */
function appendBoundedOutput(current, chunk) {
  const next = current + chunk
  return next.length > MAX_COMMAND_TEXT ? next.slice(-MAX_COMMAND_TEXT) : next
}

const TERMINAL_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const TERMINAL_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const TERMINAL_ESCAPE = /\x1b[@-_]/g
const TERMINAL_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g

/** Strip terminal escapes and control bytes; keep the visible screen. */
function cleanTerminalText(value) {
  return String(value ?? '')
    .replace(TERMINAL_OSC, '')
    .replace(TERMINAL_CSI, '')
    .replace(TERMINAL_ESCAPE, '')
    .replace(/\r\n?/g, '\n')
    .replace(TERMINAL_CONTROL, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/^\n+|\n+$/g, '')
}

function interactiveResult(name, viewport) {
  const screen = cleanTerminalText(viewport)
  if (screen === '') {
    return { text: `/${name} needs input. Open in CLI to answer.`, needsInput: true }
  }
  return {
    text: `/${name} needs input:\n${screen}\n\nOpen in CLI to answer.`,
    needsInput: true,
  }
}

function shellQuote(value) {
  const text = String(value)
  // Windows paths carry backslashes; an unquoted shell argument would eat
  // them. Quote anything that is not a plain token.
  return /[\s"'\\$`;&|<>()]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
}

function buildResumeCommand(bin, sessionId) {
  return `${shellQuote(bin)} --resume ${shellQuote(sessionId)} --no-alt-screen --minimal`
}

function attachWarning(result, warning) {
  return warning === undefined ? result : { ...result, warning }
}

function promptRunResult(prompt) {
  const text = boundCommandText(prompt?.text)
  if (prompt?.status === 'cancelled') return { text, status: 'cancelled' }
  if (prompt?.modelTurn === true) {
    const detail = Number.isFinite(prompt.totalTokens) ? ` (${prompt.totalTokens} tokens)` : ''
    return {
      text: `This command ran a model turn${detail} instead of a Grok host command.\n\n${text}`,
      status: 'completed',
      modelTurn: true,
      totalTokens: prompt.totalTokens,
    }
  }
  return { text, status: 'completed', needsInput: false, modelTurn: false }
}

function timeoutError(label, timeoutMs) {
  const error = new Error(`Grok ACP ${label} timed out after ${timeoutMs}ms`)
  error.code = 'GROK_TIMEOUT'
  return error
}

function abortedError(signal) {
  const reason = signal?.reason
  const error = new Error(reason === undefined ? 'Grok command cancelled' : String(reason))
  error.name = 'AbortError'
  error.code = 'GROK_ABORTED'
  return error
}

function serializeBySession(locks, key, task) {
  const previous = locks.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.then(() => undefined, () => undefined)
  locks.set(key, tail)
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key)
  })
  return run
}

/**
 * One ACP process for one operation.
 *
 * `action: 'new'` performs initialize + session/new and resolves on the
 * session/new response. `action: 'load'` performs initialize + session/load,
 * waits for the re-advertised catalog, calls `selectPrompt`, and only then sends
 * `session/prompt` and resolves on its response. Callers own the allowlist
 * decision in `selectPrompt`; no prompt is written unless it returns one.
 */
async function runAcpSession(options) {
  const {
    action,
    cwd,
    sessionId,
    selectPrompt,
    spawnProcess,
    killTree,
    bin,
    binArgs,
    env,
    signal,
    handshakeTimeoutMs,
    promptTimeoutMs,
    provider,
  } = options

  if (signal?.aborted) throw abortedError(signal)

  let child
  let timer
  let onAbort

  try {
    return await new Promise((resolve, reject) => {
      let settled = false
      let buffer = ''
      let stderr = ''
      let phase = 'handshake'
      let sessionFromResult = sessionId
      let advertisedState
      let selectionDone = false
      let promptSent = false
      let output = ''
      let sawAgentChunk = false
      let sawHostTurn = false
      let sawUserChunk = false

      const clearTimer = () => {
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
      }

      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimer()
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve(value)
      }

      const setTimer = (ms, label) => {
        clearTimer()
        timer = setTimeout(() => finish(timeoutError(label, ms)), ms)
      }

      const write = (message) => {
        try {
          child.stdin.write(`${JSON.stringify(message)}\n`)
        } catch (error) {
          finish(new Error(
            `failed to write Grok ACP ${message.method || 'request'}: ${errorText(error)}`,
          ))
        }
      }

      const maybePrompt = () => {
        if (action !== 'load' || selectionDone || promptSent) return
        if (!advertisedState || sessionFromResult === undefined) return

        let selection
        try {
          selection = selectPrompt(advertisedState, { sessionId: sessionFromResult })
        } catch (error) {
          finish(error)
          return
        }
        if (!selection || typeof selection !== 'object' || typeof selection.kind !== 'string') {
          finish(new Error('Grok command selection returned no execution action'))
          return
        }

        selectionDone = true
        if (selection.kind === 'prompt') {
          promptSent = true
          phase = 'prompt'
          setTimer(promptTimeoutMs, 'prompt')
          write({
            jsonrpc: '2.0',
            id: 3,
            method: 'session/prompt',
            params: {
              sessionId: sessionFromResult,
              prompt: [{ type: 'text', text: selection.text }],
            },
          })
          return
        }

        finish(null, {
          kind: selection.kind,
          command: selection.command,
          sessionId: sessionFromResult,
          catalog: advertisedState.catalog,
        })
      }

      const handle = (message) => {
        if (settled || !message || typeof message !== 'object') return

        // Server-to-client requests also carry ids and must be answered before
        // id-based response matching.
        if (typeof message.method === 'string' && message.id !== undefined) {
          if (message.method === 'session/request_permission') {
            write({
              jsonrpc: '2.0',
              id: message.id,
              result: { outcome: { outcome: 'cancelled' } },
            })
          } else {
            write({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32601, message: 'Client method not supported' },
            })
          }
          return
        }

        if (message.error) {
          const detail = errorText(message.error)
          if (message.id === 2 && action === 'load') {
            const fsNotFound = message.error.code === -32603
              || /FS_NOT_FOUND|Path not found/i.test(detail)
            if (fsNotFound) {
              finish(new Error(
                `Grok session/load failed for ${cwd} (FS_NOT_FOUND); the mapped native cwd must match the session store: ${detail}`,
              ))
              return
            }
          }
          const label = message.id === 1 ? 'initialize' : message.id === 2
            ? (action === 'load' ? 'session/load' : 'session/new')
            : 'session/prompt'
          finish(new Error(`Grok ACP ${label} failed: ${detail}`))
          return
        }

        if (message.id === 1) {
          if (action === 'new') {
            write({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/new',
              params: { cwd, mcpServers: [] },
            })
          } else {
            write({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/load',
              params: { sessionId, cwd, mcpServers: [] },
            })
          }
          return
        }

        if (message.id === 2) {
          sessionFromResult = firstString(message.result?.sessionId, sessionId)
          if (sessionFromResult === undefined) {
            finish(new Error('Grok ACP session/new returned no session id'))
            return
          }
          if (action === 'new') {
            finish(null, {
              kind: 'new',
              sessionId: sessionFromResult,
              catalog: advertisedState?.catalog,
            })
            return
          }
          phase = 'catalog'
          setTimer(handshakeTimeoutMs, 'advertised command set')
          maybePrompt()
          return
        }

        if (message.id === 3 && promptSent) {
          const totalTokens = message.result?._meta?.totalTokens
          const modelTurn = (Number.isFinite(totalTokens) && totalTokens > 0)
            || (sawAgentChunk && !sawHostTurn)
          const status = message.result?.stopReason === 'cancelled' ? 'cancelled' : 'completed'
          finish(null, {
            kind: 'prompt',
            sessionId: sessionFromResult,
            catalog: advertisedState?.catalog,
            prompt: {
              text: output,
              stopReason: message.result?.stopReason,
              totalTokens,
              modelTurn,
              status,
              sawUserChunk,
            },
          })
          return
        }

        if (message.method !== 'session/update') return
        const update = message.params?.update
        if (!update || typeof update !== 'object') return

        if (update.sessionUpdate === 'available_commands_update') {
          let state
          try {
            state = new GrokCatalogState(update, {
              provider,
              sessionId: sessionFromResult || sessionId,
            })
          } catch (error) {
            if (action === 'load') {
              finish(new Error(`Grok advertised an unusable command set: ${errorText(error)}`))
            }
            return
          }
          advertisedState = state
          if (phase === 'catalog') maybePrompt()
          return
        }

        if (!promptSent) return
        if (update.sessionUpdate === 'user_message_chunk') {
          sawUserChunk = true
          if (update._meta?.hostTurn === true || update.content?._meta?.hostTurn === true) {
            sawHostTurn = true
          }
          return
        }
        if (update.sessionUpdate !== 'agent_message_chunk') return

        sawAgentChunk = true
        if (update._meta?.hostTurn === true || update.content?._meta?.hostTurn === true) {
          sawHostTurn = true
        }
        const content = update.content
        if (typeof content === 'string') {
          output = appendBoundedOutput(output, content)
        } else if (content?.type === 'text' && typeof content.text === 'string') {
          output = appendBoundedOutput(output, content.text)
        }
      }

      try {
        child = spawnProcess(bin, [...binArgs, ...GROK_ACP_ARGS], {
          cwd,
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
        })
      } catch (error) {
        finish(new Error(`failed to start Grok ACP: ${errorText(error)}`))
        return
      }

      if (!child || typeof child.on !== 'function' || !child.stdout || !child.stdin) {
        finish(new Error('Grok ACP spawner did not return a child process with stdio'))
        return
      }

      child.stdout.setEncoding?.('utf8')
      child.stderr?.setEncoding?.('utf8')

      child.stdout.on('data', (chunk) => {
        buffer += String(chunk)
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim()
          buffer = buffer.slice(index + 1)
          if (!line) continue
          let message
          try { message = JSON.parse(line) } catch { continue }
          handle(message)
          if (settled) return
        }
      })

      child.stderr?.on('data', (chunk) => {
        stderr = (stderr + String(chunk)).slice(-4_000)
      })

      child.on('error', (error) => {
        finish(new Error(`failed to start Grok ACP: ${errorText(error)}`))
      })

      child.on('close', (code, closeSignal) => {
        if (settled) return
        const reason = code ?? closeSignal ?? 'unknown'
        const detail = stderr.trim() ? `: ${stderr.trim()}` : ''
        finish(new Error(`Grok ACP exited before the command finished (exit ${reason})${detail}`))
      })

      if (signal) {
        if (signal.aborted) {
          finish(abortedError(signal))
          return
        }
        onAbort = () => finish(abortedError(signal))
        signal.addEventListener('abort', onAbort, { once: true })
      }

      setTimer(handshakeTimeoutMs, 'initialize')
      write({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'dsh-llm-cli-grok', version: '0.0.0' },
        },
      })
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    if (child) {
      try { child.stdin?.end?.() } catch { /* already closed */ }
      try { await killTree(child) } catch { /* cleanup must not mask the result */ }
    }
  }
}

function chooseAdvertised(state, name, args) {
  const command = resolveAdvertisedExact(state, name)
  if (command !== undefined) {
    if (command.execution === 'interactive') {
      return { kind: 'interactive', command }
    }
    const text = args === '' ? `/${command.name}` : `/${command.name} ${args}`
    return { kind: 'prompt', command, text }
  }

  const docs = resolveDocsOnly(name)
  if (docs !== undefined) {
    if (GATED_DOCS_ONLY.has(docs.name)) {
      throw new Error(
        `Grok command "/${docs.name}" is not available in this session; enable its feature or open the CLI`,
      )
    }
    return { kind: 'docs-only', command: docs }
  }

  const closest = state.commands
    .map((entry) => entry.name)
    .filter((entry) => entry.toLowerCase().includes(name.toLowerCase()))
    .slice(0, 5)
  const hint = closest.length > 0 ? ` Closest advertised names: ${closest.join(', ')}.` : ''
  throw new Error(
    `Grok command "${name}" is not advertised for this session; refusing to send it over ACP.${hint}`,
  )
}

async function runDocsOnlyCommand(options) {
  const {
    entry, ref, args, agent, signal, pty, terminalType, bin, timeoutMs,
  } = options

  if (entry.execution === 'interactive') return interactiveResult(entry.name)
  if (!pty || typeof pty.run !== 'function') {
    throw new Error(
      `Grok command "/${entry.name}" needs the PTY runner, which is not configured`,
    )
  }

  const text = args === '' ? `/${entry.name}` : `/${entry.name} ${args}`
  const outcome = await pty.run(agent, {
    type: terminalType,
    cwd: ref.cwd,
    launch: buildResumeCommand(bin, ref.cliSessionId),
    text,
    signal,
    timeoutMs,
  })

  const screen = cleanTerminalText(outcome?.text)
  if (outcome?.needsInput === true) return interactiveResult(entry.name, screen)
  return {
    text: boundCommandText(screen),
    needsInput: false,
    status: outcome?.status,
  }
}

/** The documented minimal-mode footer, or the transcript hint. */
const GROK_TUI_READY = /(?:^|\n)\s*minimal\s*[·•.]|ctrl\+o transcript/i

function isGrokTuiReady(viewport) {
  return GROK_TUI_READY.test(String(viewport ?? ''))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Two-send PTY runner over the Harness terminal service.
 *
 * Grok's TUI is a long-lived process, so a single send cannot both launch it and
 * deliver a command. This runner spawns a shell in the native cwd, launches
 * `grok --resume <id> --no-alt-screen --minimal`, waits for the documented
 * minimal footer (or a stable viewport) before typing, sends the one-line
 * command, and closes the session in `finally`.
 *
 * The Harness terminal service permits one active send per session. Every send
 * here is awaited to settlement before the next one starts.
 */
export function createGrokPtyRunner({
  terminals,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  readyTimeoutMs = 30_000,
  pollMs = 50,
  stableMs = 1_000,
} = {}) {
  if (terminals === null || terminals === undefined) {
    throw new TypeError('createGrokPtyRunner requires a terminals service')
  }

  function send(agent, sessionId, text, deadlineMs, signal, submit = true) {
    return new Promise((resolve) => {
      let settled = false
      let timer
      let onAbort

      const done = (status, result, error) => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        resolve({ status, result, error })
      }

      let operation
      try {
        operation = terminals.startSend(agent, sessionId, { text, submit, signal })
      } catch (error) {
        // SEND_ACTIVE here would mean the launch send had not settled; surface
        // it instead of overlapping a second foreground command.
        done('error', undefined, error)
        return
      }

      timer = setTimeout(() => {
        try { operation.cancel() } catch { /* already settled */ }
        done('timeout')
      }, deadlineMs)

      if (signal) {
        if (signal.aborted) {
          try { operation.cancel() } catch { /* already settled */ }
          done('cancelled')
          return
        }
        onAbort = () => {
          try { operation.cancel() } catch { /* already settled */ }
          done('cancelled')
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      operation.done.then(
        (result) => done('done', result),
        (error) => done('error', undefined, error),
      )
    })
  }

  async function waitForReady(agent, sessionId, initialViewport, signal, budgetMs) {
    let viewport = String(initialViewport ?? '')
    let last = ''
    let stableHits = 0
    let stableSince = Date.now()
    const deadline = Date.now() + budgetMs

    for (;;) {
      if (isGrokTuiReady(viewport)) return viewport

      if (viewport !== '' && viewport === last) {
        if (stableHits === 0) stableSince = Date.now()
        stableHits += 1
      } else {
        stableHits = 0
        stableSince = Date.now()
      }
      last = viewport

      // A static, non-empty screen is the documented fallback when a terminal
      // size or theme hides the footer. Require several identical reads over a
      // full stable window so a startup splash does not count as ready.
      if (stableHits >= 3 && Date.now() - stableSince >= stableMs) return viewport

      if (signal?.aborted) throw abortedError(signal)
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw timeoutError('Grok TUI readiness', budgetMs)
      }

      await sleep(Math.min(pollMs, remaining))

      if (typeof terminals.read === 'function') {
        try {
          const page = terminals.read(agent, sessionId, { offset: 0, count: 200 })
          if (typeof page?.text === 'string') viewport = page.text
        } catch {
          // A read failure leaves the last viewport; the stable fallback or the
          // readiness timeout still bounds the wait.
        }
      }
    }
  }

  return {
    async run(agent, spec) {
      const { type, cwd, launch, text, signal, timeoutMs: specTimeout } = spec
      const deadlineMs = specTimeout ?? timeoutMs

      const { sessionId } = await terminals.spawn(agent, { type, cwd }, signal)
      let timedOut = false
      let outcome
      let failure
      let cleanupFailure

      try {
        const launchOutcome = await send(agent, sessionId, launch, deadlineMs, signal)
        if (launchOutcome.error) throw launchOutcome.error
        if (launchOutcome.status !== 'done') {
          timedOut = launchOutcome.status === 'timeout'
          outcome = { text: '', needsInput: false, status: launchOutcome.status }
        } else if (launchOutcome.result.waitReason === 'session_exit') {
          throw new Error('Grok TUI exited before the command could be sent')
        } else {
          try {
            await waitForReady(
              agent,
              sessionId,
              launchOutcome.result.viewport,
              signal,
              Math.min(readyTimeoutMs, deadlineMs),
            )
          } catch (error) {
            if (error?.code === 'GROK_TIMEOUT') {
              timedOut = true
              outcome = { text: '', needsInput: false, status: 'timeout' }
            } else {
              throw error
            }
          }

          if (outcome === undefined) {
            const commandOutcome = await send(agent, sessionId, text, deadlineMs, signal)
            if (commandOutcome.error) throw commandOutcome.error
            if (commandOutcome.status !== 'done') {
              timedOut = commandOutcome.status === 'timeout'
              outcome = { text: '', needsInput: false, status: commandOutcome.status }
            } else {
              const result = commandOutcome.result
              const status = result.waitReason === 'timeout'
                ? 'timeout'
                : result.waitReason === 'session_exit'
                  ? 'completed'
                  : undefined
              timedOut = status === 'timeout'
              outcome = {
                text: boundCommandText(cleanTerminalText(result.viewport)),
                needsInput: result.waitReason === 'stdin_read',
                status,
              }
            }
          }
        }
      } catch (error) {
        failure = error
      } finally {
        try {
          // The facade's close path releases ownership only after a successful
          // awaited kill. A failure must reach the caller instead of being
          // swallowed, so disposal can still report/retry the record.
          await terminals.kill(agent, sessionId, timedOut ? 'command timeout' : 'command done')
        } catch (error) {
          cleanupFailure = error
        }
      }

      if (failure !== undefined) throw failure
      if (cleanupFailure !== undefined) throw cleanupFailure
      return outcome
    },
  }
}

/**
 * Normalize the common shapes a bridge resolver may return. WP35 owns the
 * facade; this adapter accepts either the frozen `{resolved,context,account}`
 * result or a bare `LaunchContext`.
 */
function normalizeLaunchValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { context: null, resolved: null, account: null }
  }
  if (value.context && typeof value.context === 'object' && !Array.isArray(value.context)) {
    return {
      context: value.context,
      resolved: value.resolved ?? null,
      account: value.account ?? null,
    }
  }
  if (value.launchContext && typeof value.launchContext === 'object') {
    return {
      context: value.launchContext,
      resolved: value.resolved ?? null,
      account: value.account ?? null,
    }
  }
  if (typeof value.mode === 'string' && value.envDelta && typeof value.envDelta === 'object') {
    return { context: value, resolved: null, account: null }
  }
  return { context: null, resolved: null, account: null }
}

/**
 * Create the provider bridge. `sessions` and `pty` are injectable so tests never
 * touch the real session file or terminal service.
 *
 * `resolveLaunch` is the WP35 per-operation seam: it receives
 * `{provider, agent, dshSessionId, cwd, command, signal}` and returns a trusted
 * launch context. Without it the bridge preserves the legacy ambient launch
 * byte-for-byte (D.5) and keeps the factory env unchanged.
 *
 * @param {object} [options]
 */
export function createGrokBridge(options = {}) {
  const baseEnv = options.env ?? process.env
  const spawnProcess = options.spawnProcess ?? options.spawn ?? spawn
  const killTree = options.killTree ?? defaultKillTree
  const bin = resolveGrokBinary({
    bin: options.bin,
    env: baseEnv,
    platform: options.platform,
    home: options.home,
    exists: options.exists,
  })
  const binArgs = options.binArgs ?? []
  if (!Array.isArray(binArgs) || binArgs.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('Grok bridge: binArgs must be an array of strings')
  }
  const resolveLaunchOption = typeof options.resolveLaunch === 'function'
    ? options.resolveLaunch
    : typeof options.launchResolver === 'function'
      ? options.launchResolver
      : options.launch && typeof options.launch.resolve === 'function'
        ? (input) => (typeof input.dshSessionId === 'string' && input.dshSessionId !== ''
          ? options.launch.resolve(input)
          : typeof options.launch.resolveSelection === 'function'
            ? options.launch.resolveSelection(input)
            : options.launch.resolve(input))
        : undefined

  const provider = GROK_PROVIDER
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_TIMEOUT_MS
  const promptTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const ptyTimeoutMs = options.ptyTimeoutMs ?? promptTimeoutMs
  const terminalType = options.terminalType ?? 'bash'
  const now = typeof options.now === 'function' ? options.now : Date.now
  const sessions = options.sessions
    ?? options.sessionMap
    ?? createSessionMap({ file: options.sessionMapFile ?? options.sessionFile })
  if (!sessions || typeof sessions.get !== 'function' || typeof sessions.set !== 'function') {
    throw new TypeError('Grok bridge: sessions must provide get() and set()')
  }

  const pty = options.pty
    ?? options.ptyRunner
    ?? (options.terminals === undefined
      ? undefined
      : createGrokPtyRunner({ terminals: options.terminals, timeoutMs: ptyTimeoutMs }))

  const loader = options.loadCatalog ?? createGrokCatalogLoader({
    spawn: spawnProcess,
    killTree,
    bin,
    binArgs,
    timeoutMs: handshakeTimeoutMs,
    now,
    env: baseEnv,
  })
  const locks = new Map()

  function legacyLaunch() {
    return {
      context: null,
      resolved: null,
      account: null,
      env: baseEnv,
      bin,
      binArgs: [...binArgs],
      managed: false,
    }
  }

  /**
   * Resolve one operation's trusted launch context and fold it once into an env
   * and argv prefix. The returned env is always a copy; the caller's base env,
   * process.env and another concurrent operation are never mutated.
   */
  async function resolveOperationLaunch(input = {}) {
    if (typeof resolveLaunchOption !== 'function') return legacyLaunch()
    const value = await resolveLaunchOption({
      provider,
      agent: input.agent,
      dshSessionId: input.dshSessionId,
      cwd: input.cwd,
      command: input.command,
      route: input.route,
      signal: input.signal,
    })
    const normalized = normalizeLaunchValue(value)
    const context = normalized.context
    if (!context) return legacyLaunch()
    if (context.mode !== 'legacy' && context.mode !== 'managed') {
      throw new Error('Grok bridge: the launch context has an unknown mode')
    }

    const applied = applyAccountLaunch({ bin, binArgs }, [], { env: baseEnv }, context)
    const appliedRoute = applied.route && typeof applied.route === 'object'
      ? applied.route
      : undefined
    const effectiveBin = typeof appliedRoute?.bin === 'string' && appliedRoute.bin !== ''
      ? appliedRoute.bin
      : bin
    const routePrefix = Array.isArray(appliedRoute?.binArgs) ? appliedRoute.binArgs : binArgs
    return {
      context,
      resolved: normalized.resolved,
      account: normalized.account,
      env: applied.options?.env ?? baseEnv,
      bin: effectiveBin,
      binArgs: [...routePrefix, ...(Array.isArray(applied.args) ? applied.args : [])],
      managed: context.mode === 'managed' || context.accountId !== null && context.accountId !== undefined,
    }
  }

  /** Managed PTY has no verified env/argv transport in this package. */
  function assertPtySupportsLaunch(launch, commandName) {
    if (!launch.managed) return
    const capable = options.managedPty === true &&
      (pty?.accountScoped === true || typeof pty?.runWithContext === 'function')
    if (capable) return
    const error = new Error(
      `Grok command "/${commandName}" needs a PTY with a verified managed-account env/argv contract; managed PTY is not supported`,
    )
    error.code = 'NOT_SUPPORTED'
    throw error
  }

  function launchForInput(input = {}, dshSessionId, cwd) {
    return resolveOperationLaunch({
      agent: input.agent,
      dshSessionId,
      cwd: cwd ?? firstString(agentCwd(input.agent), input.cwd) ?? process.cwd(),
      command: input.command,
      route: input.route,
      signal: input.signal,
    })
  }

  /**
   * A command already succeeded; a C3 write failure must become a warning so
   * its output is not lost. The host can still surface the mapping problem.
   */
  function refreshMapping(ref) {
    try {
      sessions.set({ ...ref, updatedAt: now() })
      return undefined
    } catch (error) {
      return `Grok session mapping was not updated: ${errorText(error)}`
    }
  }

  /**
   * The durable four-field identity a managed operation must persist. Accepts
   * the resolver's `resolved` snapshot, falling back to the LaunchContext's own
   * trusted fields (a context-only test seam). A legacy launch has no identity.
   */
  function bindingIdentity(operation) {
    const resolved = operation?.resolved
    const context = operation?.context
    const source = resolved ?? context
    if (!source) return undefined
    if (source.kind === 'legacy' || source.kind === 'conflict' || source.mode === 'legacy') {
      return undefined
    }
    const { accountId, bindingKey, proof } = source
    if (typeof accountId !== 'string' || accountId === '') return undefined
    if (typeof bindingKey !== 'string' || bindingKey === '') return undefined
    if (typeof proof !== 'string' || proof === '' || proof === 'legacy') return undefined
    const generation = Number.isSafeInteger(source.generation) && source.generation >= 0
      ? source.generation
      : 0
    return { accountId, bindingKey, generation, proof }
  }

  function sameBinding(left, right) {
    return Boolean(left) && Boolean(right) &&
      left.accountId === right.accountId &&
      left.bindingKey === right.bindingKey
  }

  /** Persist a ref and, for a managed operation, its four-field identity. */
  async function persistRef(ref, operation) {
    const identity = bindingIdentity(operation)
    if (!identity) {
      sessions.set(ref)
      return
    }
    if (typeof sessions.commit === 'function') {
      await sessions.commit(ref, { accountBinding: identity })
      return
    }
    sessions.set({ ...ref, accountBinding: identity })
  }

  async function ensureSessionInternal({ agent, signal, dshSessionId, cwd, launch }) {
    const operation = launch ?? legacyLaunch()
    const identity = bindingIdentity(operation)
    const existing = sessions.get(dshSessionId, provider)
    if (existing && typeof existing.cliSessionId === 'string' && existing.cliSessionId !== '') {
      // Defence in depth: the host resolver already refuses a legacy ref for a
      // managed selection, but a bridge used directly must not resume a
      // conversation that belongs to another account (D.4).
      if (identity && !sameBinding(existing.accountBinding, identity)) {
        throw new Error(
          `Grok session ${existing.cliSessionId} belongs to a different account; `
          + 'start a new conversation',
        )
      }
      if (typeof existing.cwd === 'string' && existing.cwd !== '') return { ...existing }
      const nativeCwd = firstString(agentCwd(agent), cwd) || process.cwd()
      const ref = { ...existing, cwd: nativeCwd }
      sessions.set(ref)
      return { ...ref }
    }

    // The agent carries the native cwd the session was created in. A caller's
    // normalized input path is only a fallback; persisting the wrong spelling
    // makes session/load fail with FS_NOT_FOUND.
    const nativeCwd = firstString(agentCwd(agent), cwd) || process.cwd()
    const outcome = await runAcpSession({
      action: 'new',
      cwd: nativeCwd,
      sessionId: undefined,
      selectPrompt: undefined,
      spawnProcess,
      killTree,
      bin: operation.bin,
      binArgs: operation.binArgs,
      env: operation.env,
      signal,
      handshakeTimeoutMs,
      promptTimeoutMs,
      provider,
    })

    if (typeof outcome.sessionId !== 'string' || outcome.sessionId === '') {
      throw new Error('Grok ACP session/new returned no session id')
    }

    const ref = {
      dshSessionId,
      provider,
      cliSessionId: outcome.sessionId,
      cwd: nativeCwd,
      replayThroughSeq: -1,
      updatedAt: now(),
    }
    await persistRef(ref, operation)
    return { ...ref, ...(bindingIdentity(operation) ? { accountBinding: bindingIdentity(operation) } : {}) }
  }

  async function ensureSession(input = {}) {
    const selected = normalizeProvider(input.provider)
    const dshSessionId = resolveDshSessionId(input)
    return serializeBySession(locks, `${selected}:${dshSessionId}`, async () => {
      const cwd = firstString(agentCwd(input.agent), input.cwd) || process.cwd()
      const launch = await launchForInput(input, dshSessionId, cwd)
      return ensureSessionInternal({
        agent: input.agent,
        signal: input.signal,
        dshSessionId,
        cwd,
        launch,
      })
    })
  }

  async function runCommand(input = {}) {
    const selected = normalizeProvider(input.provider)
    if (Array.isArray(input.images) && input.images.length > 0) {
      throw new Error(
        'Grok does not accept images over ACP; promptCapabilities.image is false',
      )
    }

    const invocation = parseCommandInvocation(input.command)
    if (invocation.name === '') {
      throw new Error('Grok command bridge: the command has no usable name')
    }
    const name = stripProviderPrefix(invocation.name, selected)
    const args = sanitizeCommandInput(input.rawInput) || invocation.args
    const dshSessionId = resolveDshSessionId(input)
    const signal = input.signal

    return serializeBySession(locks, `${selected}:${dshSessionId}`, async () => {
      // Destructive ACP-advertised commands are never typed or prompted blind.
      const acpInteractive = resolveAcpInteractive(name)
      if (acpInteractive !== undefined) return interactiveResult(acpInteractive.name)

      const launch = await launchForInput(input, dshSessionId)

      const docs = resolveDocsOnly(name)
      if (docs !== undefined && !GATED_DOCS_ONLY.has(docs.name)) {
        if (docs.execution === 'interactive') return interactiveResult(docs.name)
        assertPtySupportsLaunch(launch, docs.name)
        if (!pty || typeof pty.run !== 'function') {
          throw new Error(
            `Grok command "/${docs.name}" needs the PTY runner, which is not configured`,
          )
        }
        const ref = await ensureSessionInternal({
          agent: input.agent,
          signal,
          dshSessionId,
          cwd: input.cwd,
          launch,
        })
        const result = await runDocsOnlyCommand({
          entry: docs,
          ref,
          args,
          agent: input.agent,
          signal,
          pty,
          terminalType,
          bin: launch.bin,
          timeoutMs: ptyTimeoutMs,
        })
        return attachWarning(result, refreshMapping(ref))
      }

      const ref = await ensureSessionInternal({
        agent: input.agent,
        signal,
        dshSessionId,
        cwd: input.cwd,
        launch,
      })

      let outcome
      try {
        outcome = await runAcpSession({
          action: 'load',
          cwd: ref.cwd,
          sessionId: ref.cliSessionId,
          selectPrompt: (state) => chooseAdvertised(state, name, args),
          spawnProcess,
          killTree,
          bin: launch.bin,
          binArgs: launch.binArgs,
          env: launch.env,
          signal,
          handshakeTimeoutMs,
          promptTimeoutMs,
          provider,
        })
      } catch (error) {
        if (error?.code === 'GROK_TIMEOUT') return { text: '', status: 'timeout' }
        if (error?.code === 'GROK_ABORTED' || signal?.aborted === true) {
          return { text: '', status: 'cancelled' }
        }
        throw error
      }

      // A successful load proves the mapped session is still resumable; refresh
      // the mapping so the C3 store reflects that use. A save failure is a
      // warning, never a replacement for the successful command output.
      const mappingWarning = refreshMapping(ref)

      if (outcome.kind === 'interactive') {
        return attachWarning(interactiveResult(outcome.command.name), mappingWarning)
      }
      if (outcome.kind === 'docs-only') {
        assertPtySupportsLaunch(launch, outcome.command.name)
        const result = await runDocsOnlyCommand({
          entry: outcome.command,
          ref,
          args,
          agent: input.agent,
          signal,
          pty,
          terminalType,
          bin: launch.bin,
          timeoutMs: ptyTimeoutMs,
        })
        return attachWarning(result, mappingWarning)
      }
      return attachWarning(promptRunResult(outcome.prompt), mappingWarning)
    })
  }

  return {
    provider,
    catalogScope,
    catalogKey,
    async loadCatalog(selectedProvider, signal, context) {
      const callContext = context && typeof context === 'object' && !Array.isArray(context)
        ? context
        : {}
      const dshSessionId = firstString(
        callContext.sessionId,
        dshSessionIdFromAgent(callContext.agent),
      )
      const launch = await resolveOperationLaunch({
        agent: callContext.agent,
        dshSessionId,
        cwd: callContext.cwd,
        route: callContext.route,
        signal,
      })
      return mergeDocsOnlyCatalog(await loader(selectedProvider, signal, {
        ...callContext,
        env: launch.env,
      }))
    },
    ensureSession,
    runCommand,
  }
}

let defaultBridge

function defaultGrokBridge() {
  if (defaultBridge === undefined) defaultBridge = createGrokBridge()
  return defaultBridge
}

/** ProviderBridge.ensureSession using the default host configuration. */
export function ensureSession(input) {
  return defaultGrokBridge().ensureSession(input)
}

/** ProviderBridge.runCommand using the default host configuration. */
export function runCommand(input) {
  return defaultGrokBridge().runCommand(input)
}
