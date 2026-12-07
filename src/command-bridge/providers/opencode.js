/**
 * OpenCode command catalog loader.
 *
 * OpenCode's catalog is session/cwd scoped: ACP emits an
 * `available_commands_update` after `session/new`, `session/load` or
 * `session/resume`, and the experimental `GET /api/command` endpoint returns
 * the same list after a session exists at the project directory. Those
 * messages are the authority for commands the bridge may send over the
 * protocol. The TUI's `/` menu is a superset: it adds UI-local commands that
 * only make sense in a terminal (`/cd`, `/models`, `/sessions`, ...). Those are
 * kept in the catalog with `execution: 'pty'` or `'interactive'` and are never
 * sent to the HTTP/ACP command routes.
 *
 * Everything here is pure except `loadCatalog`'s optional discovery call, so
 * unit tests parse the committed probe fixture and never launch the CLI.
 */
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'

export const OPENCODE_PROVIDER = 'opencode'
export const catalogScope = 'session'

export const OPENCODE_BUILTIN_NAMES = Object.freeze([
  'init',
  'review',
  'goal',
  'automation',
  'compact',
])

const BUILTIN_NAMES = new Set(OPENCODE_BUILTIN_NAMES)

/**
 * ACP/HTTP advertise these builtins. If a source omits one (the experimental
 * HTTP catalog omits `compact`) the bridge still keeps the known builtin so
 * the five-command set is stable across transports.
 */
const BUILTIN_COMMANDS = Object.freeze([
  { name: 'init', description: 'guided AGENTS.md setup' },
  {
    name: 'review',
    description: 'review changes [commit|branch|pr], defaults to uncommitted',
    inputHint: 'commit|branch|pr (optional; defaults to uncommitted)',
  },
  {
    name: 'goal',
    description: 'keep working until an objective is met [pause|resume|clear]',
    inputHint: 'pause|resume|clear (optional)',
  },
  {
    name: 'automation',
    description: "create an automation, or list, pause, resume and delete this project's automations",
    inputHint: 'create|list|pause|resume|delete (optional)',
  },
  { name: 'compact', description: 'Compact the session' },
])

/**
 * Commands that open a picker, editor, browser or other UI. Captured from the
 * v2.4.2 TUI menu; a live TUI catalog can replace the snapshot.
 */
const INTERACTIVE_COMMANDS = new Set([
  'agents',
  'auth',
  'cd',
  'connect',
  'continue',
  'diff',
  'editor',
  'effort',
  'login',
  'mcps',
  'models',
  'open',
  'pair',
  'plugins',
  'project',
  'projects',
  'resume',
  'sessions',
  'settings',
  'skills',
  'terminal',
  'themes',
  'thinking',
  'timeline',
  'variants',
  'web',
  'worktrees',
])

/** TUI-only commands that run in the terminal without a picker. */
const PTY_COMMANDS = new Set([
  'btw',
  'clear',
  'copy',
  'debug',
  'exit',
  'export',
  'fork',
  'help',
  'highlights',
  'new',
  'q',
  'quit',
  'reload',
  'rename',
  'stats',
  'status',
  'undo',
  'update',
  'usage',
])

const VALID_EXECUTION = new Set(['protocol', 'pty', 'interactive'])

const SOURCE_MAP = {
  builtin: 'builtin',
  custom: 'custom',
  file: 'file',
  markdown: 'file',
  project: 'file',
  plugin: 'plugin',
  extension: 'plugin',
  skill: 'skill',
}

/**
 * The canonical TUI menu captured from OpenCode v2.4.2. Alias entries from the
 * probe (`q`/`quit`, `login`/`connect`, ...) are folded into `aliases`.
 * `createCatalogState`/`loadCatalog` may be given a newer `tui` list.
 *
 * Shipping the snapshot as a fixture keeps the host's catalog-only fallback
 * (and `npm pack`) independent of the source tree's `test/` directory. The
 * probe fixture under `test/probes/fixtures/opencode-commands.json` is the
 * regeneration source; `test/command-bridge-opencode.test.mjs` checks the two
 * agree.
 */
const OPENCODE_TUI_SNAPSHOT = Object.freeze(JSON.parse(readFileSync(
  new URL('../fixtures/opencode-tui-commands-2.4.2.json', import.meta.url),
  'utf8',
)))

const WINDOWS_ABSOLUTE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]*/g
const WINDOWS_UNC = /\\\\[^\s"'<>|]+/g
const POSIX_ABSOLUTE = /(^|[\s("'`=:,\[])\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]*/g

/**
 * Replace anything that looks like a local absolute path with `<path>`.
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

/**
 * Catalog key for a session-scoped OpenCode catalog.
 *
 * @param {string} [provider]
 * @param {{ sessionId?: string, cwd?: string }} [context]
 * @returns {string}
 */
export function catalogKey(provider = OPENCODE_PROVIDER, context = {}) {
  const name = typeof provider === 'string' && provider.trim().length > 0
    ? provider.trim()
    : OPENCODE_PROVIDER
  const sessionId = typeof context?.sessionId === 'string' ? context.sessionId.trim() : ''
  if (!sessionId) {
    throw new Error('command bridge: the OpenCode catalog is session-scoped but context.sessionId is missing')
  }
  return `${name}:${sessionId}`
}

function commandName(value) {
  return typeof value === 'string' ? value.trim().replace(/^\/+/, '') : ''
}

function mapSource(source) {
  const key = typeof source === 'string' ? source.trim().toLowerCase() : ''
  return SOURCE_MAP[key]
}

function hasMarkdownFile(entry) {
  const file = typeof entry?.file === 'string' ? entry.file : ''
  return /\.md$/i.test(file)
    || /\.md$/i.test(typeof entry?.path === 'string' ? entry.path : '')
}

function inferSource(entry, name) {
  const mapped = mapSource(entry?.source)
  if (mapped) return mapped
  if (BUILTIN_NAMES.has(name)) return 'builtin'
  if (hasMarkdownFile(entry)) return 'file'
  // ACP lists project/global Markdown commands without a source field, so an
  // advertised name outside the known builtin set is a custom command.
  return 'custom'
}

function inferTuiSource(entry, name) {
  const mapped = mapSource(entry?.source)
  if (mapped) return mapped
  if (BUILTIN_NAMES.has(name)) return 'builtin'
  if (hasMarkdownFile(entry)) return 'file'
  // The TUI `/` menu is the CLI's own builtin UI, not a project Markdown file.
  return 'builtin'
}

/**
 * Derive a short input hint from a description such as
 * `review changes [commit|branch|pr], defaults to uncommitted`.
 *
 * @param {string} description
 * @returns {string | undefined}
 */
function deriveInputHint(description) {
  const text = typeof description === 'string' ? description : ''
  const match = text.match(/\[([^\]]+)\]/)
  if (!match || match[1].trim().length === 0) return undefined
  let hint = match[1].trim()
  const after = text.slice(match.index + match[0].length)
  const fallback = after.match(/^\s*,\s*defaults?\s+to\s+([^;.]+)/i)
  if (fallback && fallback[1].trim().length > 0) {
    hint += ` (optional; defaults to ${fallback[1].trim()})`
  } else {
    hint += ' (optional)'
  }
  return hint
}

/**
 * Classify how the bridge should execute a catalog entry.
 *
 * An explicit, valid `execution` wins. Advertised ACP/HTTP commands are
 * `protocol`; the TUI-only picker/editor set is `interactive`; every other
 * TUI-only command runs in the terminal (`pty`).
 *
 * @param {{ name?: unknown, execution?: unknown, surface?: unknown }} [command]
 * @param {{ advertised?: boolean }} [options]
 * @returns {'protocol' | 'pty' | 'interactive'}
 */
export function classifyExecution(command, options = {}) {
  const explicit = command?.execution
  if (VALID_EXECUTION.has(explicit)) return explicit

  const name = commandName(command?.name)
  if (options.advertised || BUILTIN_NAMES.has(name)) return 'protocol'
  if (INTERACTIVE_COMMANDS.has(name)) return 'interactive'
  if (PTY_COMMANDS.has(name) || command?.surface === 'tui') return 'pty'
  return 'pty'
}

function normalizeAliases(entry) {
  if (!Array.isArray(entry?.aliases)) return undefined
  const aliases = entry.aliases
    .filter((alias) => typeof alias === 'string' && alias.trim().length > 0)
    .map((alias) => alias.trim().replace(/^\/+/, ''))
    .filter((alias) => alias.length > 0)
  return aliases.length > 0 ? aliases : undefined
}

function normalizeSubcommand(subcommand) {
  const name = commandName(subcommand?.name)
  if (!name) return null
  const normalized = {
    name,
    description: redactPaths(subcommand?.description),
  }
  if (typeof subcommand?.usage === 'string' && subcommand.usage.length > 0) {
    normalized.usage = redactPaths(subcommand.usage)
  }
  return normalized
}

function normalizeAdvertisedCommand(entry, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError(`OpenCode catalog entry at index ${index} is not an object`)
  }
  const name = commandName(entry.name)
  if (!name) {
    throw new TypeError(`OpenCode catalog entry at index ${index} has no usable name`)
  }

  const description = redactPaths(entry.description)
  const command = {
    name,
    description,
    source: inferSource(entry, name),
    execution: 'protocol',
  }

  const aliases = normalizeAliases(entry)
  if (aliases) command.aliases = aliases

  if (typeof entry.inputHint === 'string' && entry.inputHint.length > 0) {
    command.inputHint = redactPaths(entry.inputHint)
  } else if (typeof entry.input?.hint === 'string' && entry.input.hint.length > 0) {
    command.inputHint = redactPaths(entry.input.hint)
  } else {
    const hint = deriveInputHint(description)
    if (hint) command.inputHint = hint
  }

  if (Array.isArray(entry.subcommands) && entry.subcommands.length > 0) {
    const subcommands = entry.subcommands.map(normalizeSubcommand).filter(Boolean)
    if (subcommands.length > 0) command.subcommands = subcommands
  }

  return command
}

function builtinCommand(definition) {
  const command = {
    name: definition.name,
    description: redactPaths(definition.description),
    source: 'builtin',
    execution: 'protocol',
  }
  const hint = definition.inputHint || deriveInputHint(command.description)
  if (hint) command.inputHint = hint
  return command
}

/**
 * Keep the five known builtins in a stable order, then every advertised
 * non-builtin command in source order.
 *
 * @param {Array<object>} commands
 * @returns {Array<object>}
 */
function withBuiltins(commands) {
  const byName = new Map(commands.map((command) => [command.name, command]))
  const result = []

  for (const definition of BUILTIN_COMMANDS) {
    const existing = byName.get(definition.name)
    result.push(existing ? { ...existing, execution: 'protocol' } : builtinCommand(definition))
  }
  for (const command of commands) {
    if (!BUILTIN_NAMES.has(command.name)) result.push(command)
  }
  return result
}

function normalizeAdvertisedList(entries) {
  const commands = entries.map((entry, index) => normalizeAdvertisedCommand(entry, index))
  return withBuiltins(commands)
}

function normalizeAdvertisedLenient(entries) {
  const commands = []
  entries.forEach((entry, index) => {
    try {
      commands.push(normalizeAdvertisedCommand(entry, index))
    } catch {
      // A newer CLI may add fields this loader does not understand. Skip that
      // one entry; if nothing valid remains the caller treats it as malformed.
    }
  })
  return commands.length > 0 ? withBuiltins(commands) : null
}

function normalizeTuiList(entries) {
  if (!Array.isArray(entries)) return []
  const canonical = new Map()
  const aliasOf = new Map()

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const name = commandName(entry.name)
    if (!name) continue
    if (typeof entry.aliasOf === 'string' && entry.aliasOf.trim().length > 0) {
      aliasOf.set(name, commandName(entry.aliasOf))
      continue
    }
    const command = {
      name,
      description: redactPaths(entry.description),
      source: inferTuiSource(entry, name),
      execution: classifyExecution({ ...entry, name }),
    }
    const aliases = normalizeAliases(entry)
    if (aliases) command.aliases = aliases
    if (typeof entry.inputHint === 'string' && entry.inputHint.length > 0) {
      command.inputHint = redactPaths(entry.inputHint)
    }
    canonical.set(name, command)
  }

  for (const [alias, targetName] of aliasOf) {
    const target = canonical.get(targetName)
    if (!target) continue
    const aliases = new Set(target.aliases || [])
    aliases.add(alias)
    target.aliases = [...aliases]
  }

  return [...canonical.values()]
}

function mergeCommands(advertised, tui) {
  const merged = new Map()
  for (const command of advertised) merged.set(command.name, command)
  for (const command of tui) {
    const existing = merged.get(command.name)
    if (!existing) {
      merged.set(command.name, command)
      continue
    }
    // The advertised command wins (it is protocol-authoritative), but keep any
    // extra TUI aliases and a description if ACP supplied an empty one.
    const aliases = new Set([...(existing.aliases || []), ...(command.aliases || [])])
    const mergedCommand = { ...existing }
    if (aliases.size > 0) mergedCommand.aliases = [...aliases]
    if (!mergedCommand.description && command.description) mergedCommand.description = command.description
    merged.set(command.name, mergedCommand)
  }
  return [...merged.values()]
}

function unwrapPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload
  if (payload.params && typeof payload.params === 'object' && payload.params.update) {
    return payload.params.update
  }
  if (
    payload.update
    && typeof payload.update === 'object'
    && (payload.update.sessionUpdate || Array.isArray(payload.update.availableCommands))
  ) {
    return payload.update
  }
  return payload
}

function extractAdvertisedEntries(payload) {
  const value = unwrapPayload(payload)
  if (Array.isArray(value)) return value
  if (!value || typeof value !== 'object') return null

  if (typeof value.sessionUpdate === 'string' && value.sessionUpdate !== 'available_commands_update') {
    return null
  }
  if (Array.isArray(value.availableCommands)) return value.availableCommands
  if (Array.isArray(value.commands) && Array.isArray(value.customCommands)) {
    return [...value.commands, ...value.customCommands]
  }
  if (Array.isArray(value.commands)) return value.commands
  if (Array.isArray(value.data)) return value.data
  if (Array.isArray(value.data?.commands)) return value.data.commands
  if (Array.isArray(value.commands?.commands)) return value.commands.commands
  return null
}

function extractTuiEntries(payload) {
  const value = unwrapPayload(payload)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (Array.isArray(value.tuiCommands)) return value.tuiCommands
  if (Array.isArray(value.tui)) return value.tui
  if (Array.isArray(value.data?.tuiCommands)) return value.data.tuiCommands
  return null
}

/**
 * Parse the advertised ACP/HTTP command set. The five known builtins are kept
 * even when a fallback source omits one.
 *
 * @param {unknown} payload
 * @returns {Array<object>}
 */
export function parseAdvertised(payload) {
  const entries = extractAdvertisedEntries(payload)
  if (!Array.isArray(entries)) {
    throw new TypeError('OpenCode catalog payload does not contain an availableCommands/commands/data array')
  }
  if (entries.length === 0) {
    throw new Error('OpenCode did not advertise any commands (empty catalog)')
  }
  return normalizeAdvertisedList(entries)
}

/**
 * Parse a TUI `/` menu payload. Alias entries collapse into `aliases` on the
 * canonical command.
 *
 * @param {unknown} payload
 * @returns {Array<object>}
 */
export function parseTuiMenu(payload) {
  const entries = extractTuiEntries(payload)
  return normalizeTuiList(entries || [])
}

/**
 * Parse a complete catalog: the advertised set plus TUI-only commands.
 *
 * @param {unknown} payload
 * @returns {Array<object>}
 */
export function parseCatalog(payload) {
  return mergeCommands(parseAdvertised(payload), parseTuiMenu(payload))
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function versionOf(payload) {
  const value = unwrapPayload(payload)
  if (!value || typeof value !== 'object') return undefined
  return firstString(
    value.cliVersion,
    value.version,
    value.agentInfo?.version,
    value.data?.cliVersion,
    value.data?.version,
  )
}

function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(reason === undefined ? 'OpenCode catalog load aborted' : String(reason))
  error.name = 'AbortError'
  return error
}

function normalizeSessionId(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Session id carried by an ACP `session/update` envelope or a server payload.
 * ACP puts it in `params.sessionId`, outside the `update` object.
 */
function sessionIdOfUpdate(payload) {
  if (!payload || typeof payload !== 'object') return undefined
  return firstString(
    payload.params?.sessionId,
    payload.sessionId,
    payload.update?.params?.sessionId,
    payload.update?.sessionId,
    payload.data?.sessionId,
  )
}

/**
 * Mutable catalog state for a live session. `refreshFromUpdate` replaces the
 * advertised set when ACP sends a new `available_commands_update`; empty or
 * malformed updates throw and leave the current set intact.
 *
 * @param {object} [options]
 * @param {string} [options.provider]
 * @param {string} [options.sessionId]
 * @param {Array<object>} [options.advertised] Advertised ACP/HTTP commands.
 * @param {Array<object>} [options.tui] TUI menu snapshot. Defaults to the
 *   v2.4.2 snapshot; pass `[]` to expose only protocol commands.
 * @param {string} [options.version]
 * @param {() => number} [options.now]
 */
export function createCatalogState({
  provider = OPENCODE_PROVIDER,
  sessionId,
  advertised = [],
  tui = OPENCODE_TUI_SNAPSHOT,
  version,
  now = Date.now,
} = {}) {
  if (!Array.isArray(advertised) || advertised.length === 0) {
    throw new Error('OpenCode catalog needs at least one advertised command')
  }

  let expectedSessionId = normalizeSessionId(sessionId)
  let advertisedCommands = normalizeAdvertisedList(advertised)
  let tuiCommands = normalizeTuiList(tui)
  let currentVersion = version
  let fetchedAt = now()
  let liveCatalog

  function commands() {
    return mergeCommands(advertisedCommands, tuiCommands)
  }

  function resolve(name) {
    const wanted = commandName(name)
    if (!wanted) return undefined
    const current = commands()
    const direct = current.find((command) => command.name === wanted)
    if (direct) return direct
    for (const command of current) {
      if (Array.isArray(command.aliases) && command.aliases.includes(wanted)) return command
    }
    return undefined
  }

  /** The command exists anywhere in the menu (protocol, pty or interactive). */
  function isKnown(name) {
    return resolve(name) !== undefined
  }

  function allowsProtocol(name) {
    return resolve(name)?.execution === 'protocol'
  }

  /**
   * Fail-closed gate for the HTTP/ACP command routes: return the advertised
   * protocol command or throw. A TUI-only, alias-of-TUI, or unknown name is
   * never sent to the API.
   */
  function requireProtocol(name) {
    const command = resolve(name)
    if (!command || command.execution !== 'protocol') {
      throw new Error(
        `command bridge: OpenCode command "${commandName(name)}" is not in the advertised protocol set`,
      )
    }
    return command
  }

  /**
   * One live catalog object per state. `commands`/`fetchedAt`/`version` are
   * getters, so a `refreshFromUpdate` mutates this same object in place and a
   * caller that keeps the original result never sees a stale snapshot.
   */
  function publicCatalog() {
    if (liveCatalog) return liveCatalog
    liveCatalog = { provider }
    Object.defineProperties(liveCatalog, {
      commands: { get: commands, enumerable: true },
      fetchedAt: { get: () => fetchedAt, enumerable: true },
      sessionId: { get: () => expectedSessionId, enumerable: true },
      version: { get: () => currentVersion, enumerable: true },
      // Read-only helpers: `isKnown`/`allowsAnywhere` are menu checks, never a
      // protocol gate. Execution must go through `requireProtocol`.
      isKnown: { value: isKnown, enumerable: false },
      allowsAnywhere: { value: isKnown, enumerable: false },
      allowsProtocol: { value: allowsProtocol, enumerable: false },
      has: { value: (name) => resolve(name) !== undefined, enumerable: false },
      resolve: { value: resolve, enumerable: false },
      requireProtocol: { value: requireProtocol, enumerable: false },
      refreshFromUpdate: { value: refreshFromUpdate, enumerable: false },
    })
    return liveCatalog
  }

  function refreshFromUpdate(update) {
    const incomingSessionId = sessionIdOfUpdate(update)
    if (expectedSessionId && incomingSessionId && incomingSessionId !== expectedSessionId) {
      throw new Error(
        `OpenCode command update for session ${incomingSessionId} cannot replace the catalog for session ${expectedSessionId}`,
      )
    }

    const entries = extractAdvertisedEntries(update)
    const currentCount = commands().length
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error(
        `OpenCode command update is empty or malformed; keeping the current ${currentCount} commands`,
      )
    }

    const next = normalizeAdvertisedLenient(entries)
    if (!next) {
      throw new Error(
        `OpenCode command update has no usable commands; keeping the current ${currentCount} commands`,
      )
    }

    const nextTui = extractTuiEntries(update)
    if (nextTui !== null) tuiCommands = normalizeTuiList(nextTui)

    advertisedCommands = next
    fetchedAt = now()
    const nextVersion = versionOf(update)
    if (nextVersion) currentVersion = nextVersion
    if (!expectedSessionId && incomingSessionId) expectedSessionId = incomingSessionId

    return publicCatalog()
  }

  const state = {
    provider,
    get sessionId() { return expectedSessionId },
    get commands() { return commands() },
    get catalog() { return publicCatalog() },
    get names() { return new Set(commands().map((command) => command.name)) },
    refreshFromUpdate,
    isKnown,
    allowsAnywhere: isKnown,
    allowsProtocol,
    requireProtocol,
    resolve,
    has: (name) => resolve(name) !== undefined,
  }

  return state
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
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  }
  return {}
}

function normalizeLoadArgs(providerOrSignal, maybeSignal, maybeContext) {
  if (typeof providerOrSignal === 'string') {
    const provider = providerOrSignal.trim() || OPENCODE_PROVIDER
    if (isSignal(maybeSignal)) {
      return { provider, signal: maybeSignal, context: pickContext(maybeContext) }
    }
    return { provider, signal: undefined, context: pickContext(maybeContext, maybeSignal) }
  }
  if (isSignal(providerOrSignal)) {
    return {
      provider: OPENCODE_PROVIDER,
      signal: providerOrSignal,
      context: pickContext(maybeContext, maybeSignal),
    }
  }
  return {
    provider: OPENCODE_PROVIDER,
    signal: undefined,
    context: pickContext(providerOrSignal),
  }
}

function httpUrl(baseUrl) {
  const text = String(baseUrl)
  return /^[a-z]+:\/\//i.test(text) ? text : `http://${text}`
}

async function fetchServerCatalog(baseUrl, signal, context) {
  const url = new URL('/api/command', httpUrl(baseUrl))
  const directory = context.cwd || context.directory
  if (typeof directory === 'string' && directory.length > 0) {
    url.searchParams.set('location[directory]', directory)
  }

  const headers = { accept: 'application/json', ...(context.headers || {}) }
  if (typeof context.password === 'string' && context.password.length > 0) {
    headers.authorization = `Basic ${Buffer.from(`opencode:${context.password}`).toString('base64')}`
  } else if (typeof context.token === 'string' && context.token.length > 0) {
    headers.authorization = `Bearer ${context.token}`
  }

  let response
  try {
    response = await fetch(url, { headers, signal })
  } catch (error) {
    if (signal?.aborted) throw abortError(signal)
    throw new Error(`OpenCode server catalog request failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) {
    throw new Error(`OpenCode server catalog request failed with HTTP ${response.status}`)
  }
  try {
    return await response.json()
  } catch {
    throw new Error('OpenCode server catalog response is not valid JSON')
  }
}

async function discoverCatalog(signal, context) {
  if (signal?.aborted) throw abortError(signal)

  if (context.update !== undefined) return context.update
  if (context.catalog !== undefined) return context.catalog
  if (Array.isArray(context.advertised)) return { availableCommands: context.advertised }
  if (Array.isArray(context.availableCommands)) return { availableCommands: context.availableCommands }

  if (typeof context.discover === 'function') {
    const result = await context.discover(signal, context)
    if (result !== undefined && result !== null) return result
  }
  if (typeof context.fetchCatalog === 'function') {
    const result = await context.fetchCatalog(signal, context)
    if (result !== undefined && result !== null) return result
  }

  const acp = context.acp
  if (acp && typeof acp === 'object') {
    if (typeof acp.getAvailableCommands === 'function') {
      const result = await acp.getAvailableCommands(signal, context)
      if (result !== undefined && result !== null) return result
    }
    if (Array.isArray(acp.availableCommands)) return { availableCommands: acp.availableCommands }
    if (acp.catalog !== undefined) return acp.catalog
  }

  const server = context.server
  if (server && typeof server === 'object') {
    if (typeof server.getCommands === 'function') {
      const result = await server.getCommands(signal, context)
      if (result !== undefined && result !== null) return result
    }
    if (typeof server.fetchCatalog === 'function') {
      const result = await server.fetchCatalog(signal, context)
      if (result !== undefined && result !== null) return result
    }
    if (Array.isArray(server.commands)) return { data: server.commands }
    if (server.catalog !== undefined) return server.catalog
  }

  const baseUrl = context.baseUrl || context.serverUrl || context.url
  if (typeof baseUrl === 'string' && baseUrl.length > 0) {
    return fetchServerCatalog(baseUrl, signal, context)
  }

  throw new Error(
    'OpenCode catalog unavailable: provide an ACP available_commands_update, '
    + 'a server catalog, a discover function, or a server URL in context',
  )
}

/**
 * Load the OpenCode command catalog for a live session.
 *
 * Accepts the `ProviderBridge` shape `loadCatalog(provider, signal, context)`
 * and the convenience shapes `loadCatalog(signal, context)` /
 * `loadCatalog(context)`. The context may carry:
 *
 * - `update` / `catalog`: an ACP `session/update` or `GET /api/command` payload;
 * - `discover(signal, context)`: a function returning one of those payloads;
 * - `acp.getAvailableCommands(signal, context)` or `acp.availableCommands`;
 * - `server.getCommands(signal, context)` or `server.catalog`;
 * - `baseUrl` plus optional `cwd`, `password`/`token` and `headers`;
 * - `tui`: a TUI menu snapshot (defaults to the v2.4.2 fixture snapshot);
 * - `sessionId` (the **DSH** session id) and `cliSessionId` (the **OpenCode**
 *   `ses_` id). Only `cliSessionId` is compared with a payload session id; a
 *   DSH id is never compared with a `ses_` id.
 * - `version`, `now`.
 *
 * An unavailable or empty advertised set is a hard error: an empty menu is
 * never reported as a successful catalog.
 *
 * @param {string | AbortSignal | object} [providerOrSignal]
 * @param {AbortSignal | object} [maybeSignal]
 * @param {object} [maybeContext]
 * @returns {Promise<object>}
 */
export async function loadCatalog(providerOrSignal, maybeSignal, maybeContext) {
  const { provider, signal, context } = normalizeLoadArgs(providerOrSignal, maybeSignal, maybeContext)
  if (signal?.aborted) throw abortError(signal)

  const payload = await discoverCatalog(signal, context)
  if (signal?.aborted) throw abortError(signal)

  const entries = extractAdvertisedEntries(payload)
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(
      'OpenCode did not advertise any commands; refusing to present an empty menu '
      + '(the session may not be registered at this cwd)',
    )
  }

  // `context.sessionId` is the DSH session id. OpenCode payloads carry a
  // `ses_...` CLI id, so only `context.cliSessionId` may be compared with one.
  // When the caller has no CLI id yet the cross-check is skipped deliberately.
  // A DSH id must never become the ACP scope: if neither a CLI nor a payload id
  // exists, the catalog has no session scope.
  const cliSessionId = normalizeSessionId(context.cliSessionId)
  const payloadSessionId = sessionIdOfUpdate(payload)
  if (cliSessionId && payloadSessionId && cliSessionId !== payloadSessionId) {
    throw new Error(
      `OpenCode catalog belongs to session ${payloadSessionId}, not the requested CLI session ${cliSessionId}`,
    )
  }

  const tui = extractTuiEntries(payload) ?? context.tui ?? OPENCODE_TUI_SNAPSHOT
  const state = createCatalogState({
    provider,
    sessionId: cliSessionId || payloadSessionId,
    advertised: entries,
    tui,
    version: versionOf(payload) || (typeof context.version === 'string' ? context.version : undefined),
    now: typeof context.now === 'function' ? context.now : Date.now,
  })

  return state.catalog
}

/* ------------------------------------------------------------------------- *
 * Execution (P3)
 *
 * The advertised catalog is the execution allowlist. Protocol commands use the
 * private server's HTTP command route (primary) or an injected ACP connection
 * (fallback). PTY-only commands run in the mapped cwd; interactive commands
 * return "Open in CLI". Nothing here starts a server: C8/G4 injects one.
 * ------------------------------------------------------------------------- */

/** The probe verified this server/CLI behavior; older versions fail closed. */
export const OPENCODE_PROBE_VERSION = '2.4.2'

/** A long-running command still needs a finite deadline. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000

/** Maximum characters returned from a command. */
const MAX_COMMAND_TEXT = 12_000

/** TUI commands that would break the shared session or look like a crash. */
const BLOCKED_PTY_COMMANDS = new Set([
  'clear',
  'exit',
  'fork',
  'new',
  'q',
  'quit',
  'undo',
])

const OPENCODE_NO_SERVER = 'OpenCode command execution requires an injected server handle or ACP connection; '
  + 'refusing to start an unmanaged server'

const TERMINAL_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const TERMINAL_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const TERMINAL_ESCAPE = /\x1b[@-_]/g
const TERMINAL_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g

/** Keep the newest output, which is where a command's answer usually lives. */
function boundCommandText(value) {
  const text = typeof value === 'string' ? value : ''
  return text.length > MAX_COMMAND_TEXT ? text.slice(text.length - MAX_COMMAND_TEXT) : text
}

/** Arguments are a single line on both the HTTP and PTY paths. */
function sanitizeArgument(value) {
  if (value === undefined || value === null) return ''
  return String(value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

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

/** The DSH session id carried by the agent, with a conservative fallback. */
export function dshSessionIdFromAgent(agent) {
  const candidates = [
    agent?.sessionId,
    agent?.session?.id,
    agent?.session?.header?.id,
    agent?.session?.sessionId,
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
  const provider = firstString(value) || OPENCODE_PROVIDER
  if (provider !== OPENCODE_PROVIDER) {
    throw new Error(`OpenCode bridge cannot run provider "${provider}"`)
  }
  return provider
}

function stripProviderPrefix(name, provider) {
  const prefix = `${provider}:`
  return name.startsWith(prefix) ? name.slice(prefix.length) : name
}

function parseCommandInvocation(command) {
  if (typeof command === 'string') {
    const text = sanitizeArgument(command).replace(/^\/+/, '')
    const [name, ...rest] = text.split(' ')
    return { name: name ?? '', args: rest.filter(Boolean).join(' ') }
  }
  return { name: commandName(command?.name), args: '' }
}

function resolveDshSessionId(input) {
  const id = firstString(input?.dshSessionId) || dshSessionIdFromAgent(input?.agent)
  if (id === undefined) {
    throw new Error(
      'OpenCode command bridge: the DSH session id is unavailable; pass an agent with sessionId/session.id',
    )
  }
  return id
}

function paramsError(message) {
  const error = new Error(message)
  error.code = -32602
  return error
}

function sameCwd(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const normalize = (value) => value.replace(/\\/g, '/').replace(/\/+$/, '')
  const a = normalize(left)
  const b = normalize(right)
  // Windows paths are case-insensitive; POSIX paths are not. The bridge runs
  // on both, so only fold case for drive-letter/UNC-looking paths.
  if (/^[A-Za-z]:\//.test(a) || a.startsWith('//')) {
    return a.toLowerCase() === b.toLowerCase()
  }
  return a === b
}

function createMemorySessionMap() {
  const store = new Map()
  const key = (dshSessionId, provider) => `${dshSessionId}\u0000${provider}`
  return {
    get(dshSessionId, provider) {
      const found = store.get(key(dshSessionId, provider))
      return found === undefined ? undefined : { ...found }
    },
    set(ref) {
      store.set(key(ref.dshSessionId, ref.provider), { ...ref })
    },
    removeForSession(dshSessionId) {
      for (const [entryKey, ref] of store) {
        if (ref.dshSessionId === dshSessionId) store.delete(entryKey)
      }
    },
    resetWatermark(dshSessionId, provider) {
      const found = store.get(key(dshSessionId, provider))
      if (found) store.set(key(dshSessionId, provider), { ...found, replayThroughSeq: -1 })
    },
  }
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

function versionAtLeast(version, minimum) {
  const parse = (value) => {
    const match = String(value).match(/(\d+)\.(\d+)(?:\.(\d+))?/)
    return match === null
      ? undefined
      : [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
  }
  const actual = parse(version)
  const wanted = parse(minimum)
  if (actual === undefined || wanted === undefined) return true
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] > wanted[index]) return true
    if (actual[index] < wanted[index]) return false
  }
  return true
}

function experimentalSupported(server, options) {
  const version = firstString(server?.version, server?.cliVersion, options?.version)
  if (version === undefined) return true
  return versionAtLeast(version, OPENCODE_PROBE_VERSION)
}

function experimentalError(server, options) {
  const version = firstString(server?.version, server?.cliVersion, options?.version) || 'unknown'
  return new Error(
    `OpenCode experimental command routes require v${OPENCODE_PROBE_VERSION} or newer `
    + `(server reports ${version}); refusing to dispatch without an ACP fallback`,
  )
}

function serverBaseUrl(server) {
  return firstString(server?.baseUrl, server?.url, server?.serverUrl, server?.origin)
}

async function resolveServerHandle(input, options) {
  let source = input?.server ?? input?.serverResolver ?? input?.context?.server ?? options.server
  if (typeof source === 'function') source = await source(input)
  return source && serverBaseUrl(source) ? source : undefined
}

function serverHeaders(server, hasBody) {
  const headers = {
    accept: 'application/json',
    ...(server?.headers && typeof server.headers === 'object' ? server.headers : {}),
  }
  if (hasBody) headers['content-type'] = 'application/json'
  if (typeof server?.password === 'string' && server.password.length > 0) {
    headers.authorization = `Basic ${Buffer.from(`opencode:${server.password}`).toString('base64')}`
  } else if (typeof server?.token === 'string' && server.token.length > 0) {
    headers.authorization = `Bearer ${server.token}`
  }
  return headers
}

/** Scrub every configured secret out of text that may be surfaced. */
function scrubSecrets(value, secrets = []) {
  let text = String(value ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      text = text.split(secret).join('<redacted>')
    }
  }
  return text
}

/** Scrub the server password out of any HTTP text that may be surfaced. */
function scrubSecret(value, server) {
  return scrubSecrets(value, [server?.password])
}

/**
 * The P3 PTY path needs a runner that starts the OpenCode TUI on the mapped
 * session. C4's generic runner sends one foreground command and ignores
 * `launch`; using it here would type `/help` into a shell. The integration must
 * opt in explicitly with `pty.tui === true`.
 */
export function isTuiAwarePty(pty) {
  return Boolean(pty && typeof pty.run === 'function' && pty.tui === true)
}

function timeoutError(label, timeoutMs) {
  const error = new Error(`${label} timed out after ${timeoutMs}ms`)
  error.code = 'OPENCODE_TIMEOUT'
  return error
}

async function httpRequest(server, method, path, { body, signal, timeoutMs } = {}) {
  const controller = new AbortController()
  let timedOut = false
  let timer
  let onAbort

  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else {
      onAbort = () => controller.abort(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    }
  }
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(timeoutError('OpenCode request', timeoutMs))
    }, timeoutMs)
  }

  const url = new URL(path, httpUrl(serverBaseUrl(server)))
  let response
  try {
    response = await fetch(url, {
      method,
      headers: serverHeaders(server, body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (error) {
    if (timedOut) throw timeoutError(`OpenCode ${method} ${path}`, timeoutMs)
    if (signal?.aborted) throw abortError(signal)
    const detail = scrubSecret(error instanceof Error ? error.message : String(error), server)
    throw new Error(`OpenCode ${method} ${path} failed: ${detail}`)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }

  const text = await response.text()
  let payload
  if (text.length > 0) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = text
    }
  }

  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    text,
    payload,
  }
}

function routeMissingStatus(status) {
  return status === 404 || status === 405
}

function httpFailure(server, method, path, response) {
  const detail = scrubSecret(
    typeof response.text === 'string' ? response.text.slice(0, 300) : '',
    server,
  )
  const suffix = detail.length > 0 ? `: ${detail}` : ''
  if (response.status === 401 || response.status === 403) {
    return new Error(`OpenCode ${method} ${path} was rejected (HTTP ${response.status}); check server credentials${suffix}`)
  }
  return new Error(`OpenCode ${method} ${path} failed with HTTP ${response.status}${suffix}`)
}

function assertOk(server, method, path, response) {
  if (!response.ok) throw httpFailure(server, method, path, response)
}

function extractSessionId(payload) {
  if (typeof payload === 'string' && payload.trim().length > 0) return payload.trim()
  if (!payload || typeof payload !== 'object') return undefined
  return firstString(
    payload.id,
    payload.sessionId,
    payload.session?.id,
    payload.result?.sessionId,
    payload.result?.id,
    payload.data?.id,
    payload.data?.sessionId,
    payload.data?.session?.id,
  )
}

function extractLocationSessionId(headers) {
  const location = headers?.get?.('location')
  if (typeof location !== 'string' || location.trim() === '') return undefined
  const parts = location.trim().split('/').filter(Boolean)
  const last = parts[parts.length - 1]
  return last === undefined ? undefined : decodeURIComponent(last)
}

async function createServerSession(server, cwd, signal, timeoutMs) {
  const response = await httpRequest(server, 'POST', '/api/session', {
    body: { title: 'DSH OpenCode session', location: { directory: cwd } },
    signal,
    timeoutMs,
  })
  if (routeMissingStatus(response.status)) {
    const error = new Error('OpenCode session route is unavailable on this server')
    error.routeMissing = true
    throw error
  }
  assertOk(server, 'POST', '/api/session', response)
  const sessionId = extractSessionId(response.payload) || extractLocationSessionId(response.headers)
  if (sessionId === undefined) {
    throw new Error('OpenCode POST /api/session returned no session id')
  }
  return sessionId
}

async function createAcpSession(acp, cwd, signal, input = {}) {
  if (!acp || typeof acp.createSession !== 'function') return undefined
  const created = await acp.createSession({
    provider: OPENCODE_PROVIDER,
    cwd,
    signal,
    agent: input.agent,
    connection: input.connection ?? input.acpConnection,
    context: input.context,
  })
  const sessionId = firstString(
    created?.sessionId,
    created?.id,
    created?.result?.sessionId,
    created?.result?.id,
  )
  if (sessionId === undefined) {
    throw new Error('OpenCode ACP session/new returned no session id')
  }
  return {
    sessionId,
    update: created?.update ?? created?.catalog ?? created?.result?.update,
  }
}

function extractMessageList(payload) {
  if (Array.isArray(payload)) return payload
  if (!payload || typeof payload !== 'object') return []
  if (Array.isArray(payload.data)) return payload.data
  if (Array.isArray(payload.messages)) return payload.messages
  if (Array.isArray(payload.data?.messages)) return payload.data.messages
  return []
}

function messageRole(message) {
  return firstString(
    message?.role,
    message?.info?.role,
    message?.message?.role,
    message?.type,
    message?.info?.type,
  )
}

function partText(part) {
  if (typeof part === 'string') return part
  if (!part || typeof part !== 'object') return ''
  if (typeof part.type === 'string' && part.type !== 'text') return ''
  return firstString(part.text, part.content?.text, typeof part.content === 'string' ? part.content : undefined) || ''
}

function messageText(message) {
  const direct = firstString(
    message?.text,
    message?.content?.text,
    typeof message?.content === 'string' ? message.content : undefined,
    message?.part?.text,
    message?.message?.text,
  )
  if (direct !== undefined) return direct

  const arrays = [
    message?.parts,
    message?.content?.parts,
    Array.isArray(message?.content) ? message.content : undefined,
    message?.message?.parts,
  ]
  for (const parts of arrays) {
    if (!Array.isArray(parts)) continue
    const text = parts.map(partText).join('')
    if (text.length > 0) return text
  }
  return undefined
}

function messageTime(message) {
  const values = [
    message?.time?.created,
    message?.time?.completed,
    message?.createdAt,
    message?.created,
    message?.timestamp,
    message?.info?.time?.created,
    message?.time?.updated,
    message?.updatedAt,
  ]
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string') {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

/**
 * Messages that belong to this dispatch, newest first.
 *
 * A small skew allowance keeps a just-created message from being dropped, but
 * an old message is never accepted as this command's output. If every timed
 * message predates the dispatch, the output is unknown. Without timestamps the
 * probe's newest-first ordering is the only evidence available.
 */
function freshEntries(payload, dispatchAt, predicate) {
  const candidates = extractMessageList(payload).filter(predicate)
  if (candidates.length === 0) return []

  const timed = []
  for (const message of candidates) {
    const time = messageTime(message)
    if (time !== undefined) timed.push({ message, time })
  }

  if (timed.length > 0) {
    return timed
      .filter((entry) => entry.time >= dispatchAt - 2_000)
      .sort((left, right) => right.time - left.time)
  }
  return candidates.map((message) => ({ message }))
}

function freshAssistantEntries(payload, dispatchAt) {
  return freshEntries(
    payload,
    dispatchAt,
    (message) => String(messageRole(message) ?? '').toLowerCase() === 'assistant',
  )
}

/** Fresh non-user messages, including `type: 'compaction'` status messages. */
function freshNonUserEntries(payload, dispatchAt) {
  return freshEntries(
    payload,
    dispatchAt,
    (message) => String(messageRole(message) ?? '').toLowerCase() !== 'user',
  )
}

/** Newest assistant text created at or after the dispatch timestamp. */
function newestAssistantText(payload, dispatchAt) {
  for (const entry of freshAssistantEntries(payload, dispatchAt)) {
    const text = messageText(entry.message)
    if (text !== undefined && text.trim().length > 0) return text
  }
  return undefined
}

/* ------------------------------------------------------------------------- *
 * Compact result classification
 *
 * The `/compact` endpoint accepts the request before it knows whether the
 * summarization worked. A 200 response can still carry an explicit provider
 * failure. OpenCode v2.4.2 reports it as a fresh message
 * `{ type: 'compaction', status: 'failed', error: { message } }`, so failures
 * are classified on every fresh non-user message, not only assistant replies.
 * Only narrow, explicit signals qualify so ordinary prose, unrelated tool
 * errors and stale output are never reported as a failed compaction.
 * ------------------------------------------------------------------------- */

const COMPACT_FAILURE_STATES = new Set([
  'error',
  'failed',
  'failure',
  'errored',
  'aborted',
  'cancelled',
  'canceled',
  'timeout',
  'timed_out',
])

const COMPACT_SUCCESS_STATES = new Set([
  'completed',
  'complete',
  'success',
  'succeeded',
  'ok',
  'done',
])

const COMPACT_FAILURE_TEXT = /^(?:compaction|compact)\s+(?:failed|failure|error)\b|^failed to compact\b|^error\s+(?:while\s+)?compacting\b|^error:\s*compact(?:ion)?\b/i

const COMPACT_FAILURE_FALLBACK = 'Compaction failed.'

function compactState(value) {
  const state = firstString(value?.status, typeof value?.state === 'string' ? value.state : undefined)
  return state === undefined ? undefined : state.toLowerCase().replace(/[\s-]+/g, '_')
}

function compactFailureText(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    return COMPACT_FAILURE_TEXT.test(text) ? text : undefined
  }
  return undefined
}

function messageTypeKey(message) {
  const type = firstString(message?.type, message?.info?.type, message?.message?.type)
  return type === undefined ? undefined : type.toLowerCase()
}

/** The v2.4.2 failure/status carrier (`{ type: 'compaction', ... }`). */
function isCompactionMessage(message) {
  return messageTypeKey(message) === 'compaction'
}

/**
 * A narrow `error` field check: only a non-empty string or a non-empty object
 * is a failure. Empty strings, `0`, `false`, `true`, and `{}` are ignored.
 */
function compactErrorDetail(error) {
  if (typeof error === 'string') {
    const text = error.trim()
    return text.length > 0 ? text : undefined
  }
  if (!error || typeof error !== 'object') return undefined
  if (Array.isArray(error)) return error.length > 0 ? COMPACT_FAILURE_FALLBACK : undefined
  if (Object.keys(error).length === 0) return undefined
  return firstString(error.message, error.text, error.detail, error.reason) ?? COMPACT_FAILURE_FALLBACK
}

/**
 * Read a single compaction-shaped node for an explicit failure.
 *
 * Narrow by design: only a non-empty `error`, `success === false`, a failure
 * `status`/`state`, or failure-prefixed CLI text qualify.
 */
function compactNodeFailure(value) {
  const textFailure = compactFailureText(value)
  if (textFailure !== undefined) return textFailure
  if (!value || typeof value !== 'object') return undefined

  const errorDetail = compactErrorDetail(value.error)
  if (errorDetail !== undefined) {
    return firstString(errorDetail, value.errorText, value.message, value.reason, value.detail)
      ?? COMPACT_FAILURE_FALLBACK
  }

  if (value.success === false) {
    return firstString(value.message, value.reason, value.detail) ?? COMPACT_FAILURE_FALLBACK
  }

  const state = compactState(value)
  if (state !== undefined && COMPACT_FAILURE_STATES.has(state)) {
    return firstString(value.message, value.reason, value.detail, value.text) ?? COMPACT_FAILURE_FALLBACK
  }

  const prefixed = firstString(
    value.text,
    value.message,
    typeof value.content === 'string' ? value.content : undefined,
    value.content?.text,
    value.reason,
    value.detail,
  )
  if (prefixed !== undefined) {
    const text = prefixed.trim()
    if (COMPACT_FAILURE_TEXT.test(text)) return text
  }
  return undefined
}

/** Depth-bounded full walk, for the response body or a compaction message. */
function findCompactFailure(value, depth = 0, seen = new Set()) {
  if (value === null || value === undefined || depth > 6) return undefined
  if (typeof value !== 'object') return compactFailureText(value)
  if (seen.has(value)) return undefined
  seen.add(value)

  // A user echo is never the compaction result.
  const role = firstString(value.role, value.info?.role, value.message?.role)
  if (role !== undefined && role.toLowerCase() === 'user') return undefined

  const direct = compactNodeFailure(value)
  if (direct !== undefined) return direct

  const candidates = [
    value.data,
    value.result,
    value.compaction,
    value.summary,
    value.message,
    value.part,
    value.parts,
    value.content,
    value.status,
    value.state,
  ]
  if (Array.isArray(value)) candidates.push(...value)

  for (const candidate of candidates) {
    const failure = findCompactFailure(candidate, depth + 1, seen)
    if (failure !== undefined) return failure
  }
  return undefined
}

/** Text-only failure check for an assistant message (no tool-state fields). */
function compactNodeTextFailure(value) {
  if (typeof value === 'string') return compactFailureText(value)
  if (!value || typeof value !== 'object') return undefined
  const prefixed = firstString(
    value.text,
    value.message,
    typeof value.content === 'string' ? value.content : undefined,
    value.content?.text,
    value.summary?.text,
    typeof value.summary === 'string' ? value.summary : undefined,
    value.reason,
    value.detail,
  )
  if (prefixed !== undefined) {
    const text = prefixed.trim()
    if (COMPACT_FAILURE_TEXT.test(text)) return text
  }
  return undefined
}

function findCompactTextFailure(value, depth = 0, seen = new Set()) {
  if (value === null || value === undefined || depth > 6) return undefined
  if (typeof value !== 'object') return compactFailureText(value)
  if (seen.has(value)) return undefined
  seen.add(value)

  const direct = compactNodeTextFailure(value)
  if (direct !== undefined) return direct

  const candidates = [value.part, value.parts, value.content, value.message, value.summary]
  if (Array.isArray(value)) candidates.push(...value)

  for (const candidate of candidates) {
    const failure = findCompactTextFailure(candidate, depth + 1, seen)
    if (failure !== undefined) return failure
  }
  return undefined
}

/**
 * Classify one fresh message.
 *
 * Only a compaction-typed message may fail on nested `status`/`state`/`error`
 * fields. An assistant message is limited to message-level failure fields
 * (`error`/`status`/`state`/`success`, including `info.*`) and
 * failure-prefixed text, so an unrelated failed tool part cannot turn a
 * successful compaction into an error.
 */
function compactMessageFailure(message) {
  if (isCompactionMessage(message)) return findCompactFailure(message)

  for (const node of [message, message?.info, message?.message]) {
    if (!node || typeof node !== 'object') continue
    const direct = compactNodeFailure(node)
    if (direct !== undefined) return direct
  }
  return findCompactTextFailure(message)
}

/** A compaction message may carry the summary of a successful compaction. */
function compactionMessageText(message) {
  return firstString(
    typeof message?.summary === 'string' ? message.summary : undefined,
    message?.summary?.text,
    message?.text,
    typeof message?.content === 'string' ? message.content : undefined,
    message?.content?.text,
    typeof message?.message === 'string' ? message.message : undefined,
  )
}

/** Explicit success text carried by the compact response body itself. */
function compactBodySuccessText(payload) {
  if (!payload || typeof payload !== 'object') return undefined
  const state = compactState(payload)
  const successful = payload.success === true || (state !== undefined && COMPACT_SUCCESS_STATES.has(state))
  if (!successful) return undefined
  return firstString(
    payload.text,
    payload.message,
    payload.result?.text,
    payload.result?.message,
    payload.data?.text,
    payload.data?.message,
    payload.compaction?.summary,
    payload.summary?.text,
    typeof payload.summary === 'string' ? payload.summary : undefined,
  )
}

async function waitForIdle(server, sessionId, signal, timeoutMs) {
  const path = `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`
  const response = await httpRequest(server, 'POST', path, { signal, timeoutMs })
  if (routeMissingStatus(response.status)) {
    const error = new Error(
      'OpenCode experimental completion route is unavailable; the command was accepted but its output cannot be awaited',
    )
    error.routeMissing = true
    error.accepted = true
    throw error
  }
  assertOk(server, 'POST', path, response)
}

async function fetchMessages(server, sessionId, signal, timeoutMs) {
  const path = `/api/session/${encodeURIComponent(sessionId)}/message?limit=20`
  const response = await httpRequest(server, 'GET', path, { signal, timeoutMs })
  if (routeMissingStatus(response.status)) {
    const error = new Error('OpenCode message route is unavailable; command output cannot be fetched')
    error.routeMissing = true
    error.accepted = true
    throw error
  }
  assertOk(server, 'GET', path, response)
  return response.payload
}

function executedOutputUnavailable(name) {
  return `/${name} executed, output unavailable.`
}

async function runHttpProtocol({ server, ref, command, args, signal, timeoutMs, now }) {
  const dispatchAt = now()
  const path = `/api/session/${encodeURIComponent(ref.cliSessionId)}/command`
  const response = await httpRequest(server, 'POST', path, {
    body: { name: command.name, text: args },
    signal,
    timeoutMs,
  })
  if (routeMissingStatus(response.status)) {
    const error = new Error(`OpenCode command route is unavailable on this server (HTTP ${response.status})`)
    error.routeMissing = true
    throw error
  }
  assertOk(server, 'POST', path, response)

  try {
    await waitForIdle(server, ref.cliSessionId, signal, timeoutMs)
  } catch (error) {
    // Only an absent route is a soft degradation. Auth failures, server
    // errors, timeouts and cancellation are real failures and must surface.
    if (error.routeMissing === true) {
      // The command was accepted before the wait route failed. Per the
      // classification rule this is "executed, output unavailable", not a
      // reason to resend it (which would double-run the turn).
      return { text: executedOutputUnavailable(command.name), status: 'completed' }
    }
    throw error
  }

  let payload
  try {
    payload = await fetchMessages(server, ref.cliSessionId, signal, timeoutMs)
  } catch (error) {
    if (error.routeMissing === true) {
      return { text: executedOutputUnavailable(command.name), status: 'completed' }
    }
    throw error
  }

  const text = newestAssistantText(payload, dispatchAt)
  return { text: boundCommandText(text ?? executedOutputUnavailable(command.name)), status: 'completed' }
}

async function runHttpCompact({ server, ref, signal, timeoutMs, now }) {
  const path = `/api/session/${encodeURIComponent(ref.cliSessionId)}/compact`
  const dispatchAt = now()
  const response = await httpRequest(server, 'POST', path, { body: {}, signal, timeoutMs })
  if (routeMissingStatus(response.status)) {
    throw new Error(
      'OpenCode compact route is unavailable on this server; refusing to fall back to a prompt',
    )
  }
  assertOk(server, 'POST', path, response)

  // A 200 response may already state that compaction failed. Surface that text
  // as the command error instead of reporting an unconditional completion.
  const bodyFailure = findCompactFailure(response.payload)
  if (bodyFailure !== undefined) {
    throw new Error(boundCommandText(scrubSecret(bodyFailure, server)))
  }

  // The probe listed this route but did not dispatch-verify its termination.
  // Wait and fetch are best-effort only when the route is absent (404/405); a
  // 401/403/500 or timeout is a real failure.
  try {
    await waitForIdle(server, ref.cliSessionId, signal, timeoutMs)
  } catch (error) {
    if (error.routeMissing !== true) throw error
  }

  let messages
  try {
    messages = await fetchMessages(server, ref.cliSessionId, signal, timeoutMs)
  } catch (error) {
    if (error.routeMissing !== true) throw error
    messages = undefined
  }

  if (messages !== undefined) {
    for (const entry of freshNonUserEntries(messages, dispatchAt)) {
      const failure = compactMessageFailure(entry.message)
      if (failure !== undefined) {
        throw new Error(boundCommandText(scrubSecret(failure, server)))
      }
    }
  }

  let text = messages === undefined ? undefined : newestAssistantText(messages, dispatchAt)
  if (text === undefined && messages !== undefined) {
    for (const entry of freshNonUserEntries(messages, dispatchAt)) {
      if (!isCompactionMessage(entry.message)) continue
      const summary = compactionMessageText(entry.message)
      if (summary !== undefined) {
        text = summary
        break
      }
    }
  }
  const successText = text ?? compactBodySuccessText(response.payload)
  return { text: boundCommandText(successText ?? 'Compact completed.'), status: 'completed' }
}

function acpResultText(result) {
  return firstString(
    result?.text,
    result?.result?.text,
    result?.content?.text,
    typeof result?.content === 'string' ? result.content : undefined,
  )
}

async function runAcpProtocol({
  acp, ref, command, args, signal, agent, connection, context, server, options,
}) {
  if (!acp || typeof acp.prompt !== 'function') {
    throw new Error(OPENCODE_NO_SERVER)
  }

  const text = args.length > 0 ? `/${command.name} ${args}` : `/${command.name}`
  const prompt = [{ type: 'text', text }]
  // Forward the full ACP envelope (including params.sessionId) so a shared
  // connection can route the prompt to the right session; a bare text update
  // is only safe on a per-session connection. `agent` / `connection` let the
  // adapter fetch the persisted assistant message after the silent slash turn.
  const result = await acp.prompt({
    jsonrpc: '2.0',
    method: 'session/prompt',
    provider: OPENCODE_PROVIDER,
    sessionId: ref.cliSessionId,
    cwd: ref.cwd,
    text,
    prompt,
    params: { sessionId: ref.cliSessionId, cwd: ref.cwd, prompt },
    agent,
    connection,
    context,
    signal,
  })

  if (result?.stopReason === 'cancelled' || result?.result?.stopReason === 'cancelled') {
    return { text: '', status: 'cancelled' }
  }
  // ACP slash turns do not stream. Without HTTP the adapter must re-load and
  // diff messages; if it cannot, this is a visible "output unavailable".
  const textResult = acpResultText(result)
  const scrubbed = scrubSecrets(textResult ?? executedOutputUnavailable(command.name), [
    options?.password,
    server?.password,
  ])
  return {
    text: boundCommandText(scrubbed),
    status: 'completed',
    needsInput: result?.needsInput === true,
  }
}

function interactiveResult(name, detail) {
  const screen = cleanTerminalText(detail)
  if (screen.length > 0) {
    return {
      text: boundCommandText(`/${name} needs input:\n${screen}\n\nOpen in CLI to answer.`),
      needsInput: true,
      status: 'completed',
    }
  }
  return {
    text: boundCommandText(`/${name} opens a CLI picker or dialog. Open in CLI to use it.`),
    needsInput: true,
    status: 'completed',
  }
}

function shellQuote(value) {
  const text = String(value)
  return /[\s"'\\$`;&|<>()]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
}

function buildLaunchCommand(ref) {
  return `opencode --session ${shellQuote(ref.cliSessionId)}`
}

/**
 * Catalog/capability gate shared by preflight and direct dispatch. It never
 * spawns, writes, or creates a session: it only proves this command can be
 * typed into a TUI-aware runner. Blocked commands are handled separately as an
 * "Open in CLI" result, so they do not need the runner.
 */
function assertPtyCommandReady(command, { pty, terminalType }) {
  if (BLOCKED_PTY_COMMANDS.has(command.name)) return
  if (!isTuiAwarePty(pty)) {
    throw new Error(
      `OpenCode command "/${command.name}" needs a TUI-aware PTY runner `
      + '(pty.tui === true) that launches `opencode --session <id>`; '
      + 'refusing to type the command into a shell',
    )
  }
  if (terminalType === undefined) {
    throw new Error(
      'OpenCode PTY bridge: options.terminalType is required for the injected TUI-aware runner',
    )
  }
}

async function runPtyCommand({
  options, ref, command, args, agent, signal, ptyTimeoutMs, server,
}) {
  if (BLOCKED_PTY_COMMANDS.has(command.name)) {
    return {
      text: boundCommandText(
        `/${command.name} would change or close the shared OpenCode session. Open in CLI to run it.`,
      ),
      needsInput: true,
      status: 'completed',
    }
  }
  assertPtyCommandReady(command, {
    pty: options.pty,
    terminalType: firstString(options.terminalType),
  })
  const terminalType = firstString(options.terminalType)

  const text = args.length > 0 ? `/${command.name} ${args}` : `/${command.name}`
  const outcome = await options.pty.run(agent, {
    type: terminalType,
    cwd: ref.cwd,
    launch: buildLaunchCommand(ref),
    text,
    submit: true,
    signal,
    timeoutMs: ptyTimeoutMs,
  })

  const screen = scrubSecrets(cleanTerminalText(outcome?.text), [
    options.password,
    server?.password,
  ])
  if (outcome?.needsInput === true) return interactiveResult(command.name, screen)
  return {
    text: boundCommandText(screen),
    needsInput: false,
    status: outcome?.status ?? 'completed',
  }
}

function catalogStateFrom(value, now) {
  if (value === undefined || value === null) return undefined
  if (typeof value.requireProtocol === 'function' && typeof value.resolve === 'function') {
    return value
  }

  const commands = Array.isArray(value) ? value : value.commands
  if (!Array.isArray(commands) || commands.length === 0) {
    throw new Error('OpenCode catalog is empty; refusing to execute commands')
  }
  const advertised = commands.filter((command) => command?.execution === 'protocol')
  if (advertised.length === 0) {
    throw new Error('OpenCode catalog advertised no protocol commands; refusing to execute')
  }
  const tui = commands.filter((command) => command?.execution !== 'protocol')
  return createCatalogState({
    provider: OPENCODE_PROVIDER,
    sessionId: value.sessionId,
    advertised,
    tui,
    version: value.version,
    now,
  })
}

/**
 * Build the OpenCode provider bridge used by C7's handler.
 *
 * Everything external is injected: the C3 session map, the private server
 * handle (`{ baseUrl, password, version, close }`), the ACP connection and the
 * PTY runner. The bridge never starts or closes the server.
 *
 * @param {object} [options]
 * @param {object} [options.sessions] C3 SessionMap (`get`/`set`).
 * @param {object | (() => object)} [options.server] Injected private server.
 * @param {object} [options.acp] `{ createSession?, prompt }` ACP connection.
 * @param {object} [options.pty] PTY runner (`run(agent, spec)`).
 * @param {object | Array<object>} [options.catalog] Preloaded catalog/state.
 * @param {Function} [options.loadCatalog] Catalog loader override.
 * @param {() => number} [options.now]
 * @param {number} [options.commandTimeoutMs]
 * @param {number} [options.ptyTimeoutMs]
 * @param {string} [options.terminalType]
 * @param {string} [options.version]
 */
export function createOpencodeBridge(options = {}) {
  const provider = OPENCODE_PROVIDER
  const now = typeof options.now === 'function' ? options.now : Date.now
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const ptyTimeoutMs = options.ptyTimeoutMs ?? commandTimeoutMs
  const catalogLoader = options.loadCatalog ?? loadCatalog
  const sessions = options.sessions
    ?? options.sessionMap
    ?? (options.allowMemorySessions === true ? createMemorySessionMap() : undefined)
  if (!sessions || typeof sessions.get !== 'function' || typeof sessions.set !== 'function') {
    throw new TypeError(
      'OpenCode bridge requires the C3 sessions map (createSessionMap) so CLI ids and cwds '
      + 'persist; pass options.sessions. Set allowMemorySessions: true only in tests.',
    )
  }
  if (options.pty !== undefined && (options.pty === null || typeof options.pty.run !== 'function')) {
    throw new TypeError('OpenCode bridge: options.pty must provide run(agent, spec)')
  }
  const locks = new Map()
  const catalogCache = new Map()
  // Memoize the bridge-wide catalog so `refreshCatalog` mutates the same live
  // state that `runCommand` consults. Per-call catalogs remain supported.
  const baseState = catalogStateFrom(options.catalog ?? options.catalogState, now)

  function configuredState(input) {
    if (input?.catalogState) return input.catalogState
    if (input?.catalog !== undefined) return catalogStateFrom(input.catalog, now)
    return baseState
  }

  const resolveLaunchOption = typeof options.resolveLaunch === 'function'
    ? options.resolveLaunch
    : undefined

  /** Normalize the host envelope to the launch context plus binding snapshot. */
  function normalizeLaunchValue(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const context = value.context && typeof value.context === 'object' ? value.context : value
    if (context.mode !== 'legacy' && context.mode !== 'managed') return undefined
    return { context, resolved: value.resolved ?? null }
  }

  async function resolveOperationLaunch(input = {}) {
    if (resolveLaunchOption === undefined) return undefined
    return normalizeLaunchValue(await resolveLaunchOption({
      provider,
      agent: input.agent,
      dshSessionId: resolveDshSessionId(input),
      cwd: input.cwd,
      command: input.command,
      signal: input.signal,
    }))
  }

  /**
   * Managed OpenCode slash commands have no verified server-root/scope
   * transport in this build (WP44). Refuse before a session or process instead
   * of silently running the command in the ambient store.
   */
  function assertManagedSupported(operation) {
    if (operation?.context?.mode !== 'managed') return
    const error = new Error(
      'OpenCode managed commands need the managed server root/scope transport, '
      + 'which is not supported in this build',
    )
    error.code = 'NOT_SUPPORTED'
    throw error
  }

  async function ensureSessionInternal(input) {
    const dshSessionId = resolveDshSessionId(input)
    // `input.cwd` and `options.cwd` are explicit wiring fallbacks. There is no
    // implicit process.cwd(): a session is cwd-bound, so guessing would load
    // or command the wrong session.
    const requestedCwd = firstString(input.cwd, agentCwd(input.agent), options.cwd)
    const existing = sessions.get(dshSessionId, provider)

    if (existing && typeof existing.cliSessionId === 'string' && existing.cliSessionId.length > 0) {
      if (requestedCwd && existing.cwd && !sameCwd(requestedCwd, existing.cwd)) {
        throw paramsError(
          `OpenCode session ${existing.cliSessionId} does not belong to cwd: ${requestedCwd} `
          + `(mapped cwd: ${existing.cwd})`,
        )
      }
      // `cliSessionId` is the CLI `ses_` id. `sessionId`/DSH ids are never
      // compared with it; callers that cannot supply it skip this check.
      if (input.cliSessionId && existing.cliSessionId !== input.cliSessionId) {
        throw paramsError(
          `OpenCode session id mismatch: the mapping holds ${existing.cliSessionId}, `
          + `not ${input.cliSessionId}`,
        )
      }
      const mappedCwd = existing.cwd || requestedCwd
      if (mappedCwd === undefined) {
        throw paramsError(
          'OpenCode bridge: the native cwd is unavailable; pass input.cwd or configure options.cwd',
        )
      }
      const ref = {
        ...existing,
        cwd: mappedCwd,
        updatedAt: now(),
      }
      sessions.set(ref)
      return { ...ref }
    }

    const cwd = requestedCwd
    if (cwd === undefined) {
      throw paramsError(
        'OpenCode bridge: the native cwd is unavailable; pass input.cwd or configure options.cwd',
      )
    }
    if (input.cliSessionId) {
      // Adopt an externally created CLI session without pretending to know
      // anything about its cwd beyond what the caller supplied.
      const ref = {
        dshSessionId,
        provider,
        cliSessionId: input.cliSessionId,
        cwd,
        replayThroughSeq: -1,
        updatedAt: now(),
      }
      sessions.set(ref)
      return { ...ref }
    }

    const server = await resolveServerHandle(input, options)
    const acp = input.acp ?? options.acp
    let created

    if (server) {
      try {
        const sessionId = await createServerSession(server, cwd, input.signal, commandTimeoutMs)
        created = { sessionId }
      } catch (error) {
        if (!error.routeMissing) throw error
        // The server lacks /api/session. Only ACP may create one.
      }
    }

    if (created === undefined) {
      if (!acp || typeof acp.createSession !== 'function') {
        throw new Error(
          'OpenCode session unavailable: no injected server session route or ACP session/new; '
          + 'refusing to start an unmanaged server',
        )
      }
      created = await createAcpSession(acp, cwd, input.signal, input)
    }

    const ref = {
      dshSessionId,
      provider,
      cliSessionId: created.sessionId,
      cwd,
      replayThroughSeq: -1,
      updatedAt: now(),
    }
    sessions.set(ref)

    if (created.update !== undefined) {
      try {
        const catalog = await catalogLoader(provider, input.signal, {
          sessionId: dshSessionId,
          cliSessionId: created.sessionId,
          cwd,
          agent: input.agent,
          update: created.update,
          tui: options.tui,
          version: options.version,
          now,
        })
        catalogCache.set(dshSessionId, catalogStateFrom(catalog, now))
      } catch {
        // The session is valid even if this ACP update was not a catalog; a
        // later runCommand can load the catalog from the server.
      }
    }

    return { ...ref }
  }

  async function resolveCatalogState(ref, input) {
    const configured = configuredState(input)
    if (configured !== undefined) return configured

    const cached = catalogCache.get(ref.dshSessionId)
    if (cached !== undefined) return cached

    const server = await resolveServerHandle(input, options)
    const acp = input.acp ?? options.acp
    const catalog = await catalogLoader(provider, input.signal, {
      sessionId: ref.dshSessionId,
      cliSessionId: ref.cliSessionId,
      cwd: ref.cwd,
      agent: input.agent,
      server,
      baseUrl: server === undefined ? undefined : serverBaseUrl(server),
      password: server?.password,
      token: server?.token,
      headers: server?.headers,
      acp,
      discover: input.discover ?? options.discover,
      update: input.catalogUpdate,
      tui: input.tui ?? options.tui,
      version: server?.version ?? options.version,
      now,
    })
    const state = catalogStateFrom(catalog, now)
    catalogCache.set(ref.dshSessionId, state)
    return state
  }

  /**
   * Replace the live allowlist from an ACP `available_commands_update`.
   *
   * Without this call the cached catalog would silently stay stale (for
   * example after `/reload` or a project command file changes). The host/ACP
   * adapter must call this for every `available_commands_update`, then use the
   * same bridge for dispatch.
   */
  function refreshCatalog({ dshSessionId, update } = {}) {
    const key = firstString(dshSessionId)
    if (key === undefined) {
      throw new Error('OpenCode refreshCatalog requires the DSH session id')
    }
    const state = catalogCache.get(key) ?? configuredState({})
    if (!state || typeof state.refreshFromUpdate !== 'function') {
      throw new Error(
        `OpenCode has no live catalog for session ${key}; load it before applying an update`,
      )
    }
    const refreshed = state.refreshFromUpdate(update)
    catalogCache.set(key, state)
    return state.catalog ?? refreshed
  }

  async function dispatchProtocol(ref, entry, args, input, server, acp) {
    const acpContext = {
      acp,
      ref,
      command: entry,
      args,
      signal: input.signal,
      agent: input.agent,
      connection: input.connection ?? input.acpConnection,
      context: input.context,
      server,
      options,
    }

    if (entry.name === 'compact') {
      if (server === undefined) {
        throw new Error(
          'OpenCode compact requires the dedicated server route; no server was injected '
          + '(ACP compact is not a verified fallback)',
        )
      }
      if (!experimentalSupported(server, options)) throw experimentalError(server, options)
      return runHttpCompact({
        server,
        ref,
        signal: input.signal,
        timeoutMs: commandTimeoutMs,
        now,
      })
    }

    if (server !== undefined) {
      if (!experimentalSupported(server, options)) {
        if (acp) return runAcpProtocol(acpContext)
        throw experimentalError(server, options)
      }
      try {
        return await runHttpProtocol({
          server,
          ref,
          command: entry,
          args,
          signal: input.signal,
          timeoutMs: commandTimeoutMs,
          now,
        })
      } catch (error) {
        if (error.routeMissing && !error.accepted) {
          if (acp) return runAcpProtocol(acpContext)
          throw new Error(
            'OpenCode command route is unavailable on this server and no ACP fallback is available; '
            + 'refusing to send a prompt',
          )
        }
        throw error
      }
    }

    return runAcpProtocol(acpContext)
  }

  async function runCommand(input = {}) {
    const selected = normalizeProvider(input.provider)
    const invocation = parseCommandInvocation(input.command)
    const name = stripProviderPrefix(invocation.name, selected)
    if (name === '') {
      throw new Error('OpenCode command bridge: the command has no usable name')
    }
    const args = sanitizeArgument(input.rawInput ?? invocation.args)
    const dshSessionId = resolveDshSessionId(input)
    const signal = input.signal

    return serializeBySession(locks, `${selected}:${dshSessionId}`, async () => {
      const operation = await resolveOperationLaunch({ ...input, provider: selected, dshSessionId })
      assertManagedSupported(operation)
      let state = configuredState(input)
      if (state !== undefined && input.catalogUpdate !== undefined) {
        if (typeof state.refreshFromUpdate !== 'function') {
          throw new Error('OpenCode catalog update supplied but the bridge has no live catalog state')
        }
        // Apply the update in place so the next `resolve`/`requireProtocol`
        // sees the new allowlist rather than the stale one.
        state.refreshFromUpdate(input.catalogUpdate)
      }
      let entry = state?.resolve(name)

      if (state !== undefined) {
        if (!entry) {
          throw new Error(
            `OpenCode command "${name}" is not advertised for this session; refusing to send it`,
          )
        }
        if (entry.execution === 'interactive') return interactiveResult(entry.name)
        if (entry.execution === 'pty') {
          assertPtyCommandReady(entry, {
            pty: input.pty ?? options.pty,
            terminalType: firstString(options.terminalType),
          })
        }
      }

      const ref = await ensureSessionInternal({ ...input, provider: selected, dshSessionId })

      if (state === undefined) {
        state = await resolveCatalogState(ref, input)
        entry = state.resolve(name)
        if (!entry) {
          throw new Error(
            `OpenCode command "${name}" is not advertised for this session; refusing to send it`,
          )
        }
        if (entry.execution === 'interactive') return interactiveResult(entry.name)
      }

      if (entry.execution === 'pty') {
        return runPtyCommand({
          options: { ...options, pty: input.pty ?? options.pty },
          ref,
          command: entry,
          args,
          agent: input.agent,
          signal,
          ptyTimeoutMs,
          server: await resolveServerHandle(input, options),
        })
      }

      // The throwing gate is the actual protocol authority. `resolve` above
      // found a menu entry; this rejects anything not advertised as protocol.
      const command = state.requireProtocol(name)
      const server = await resolveServerHandle(input, options)
      const acp = input.acp ?? options.acp

      try {
        return await dispatchProtocol(ref, command, args, input, server, acp)
      } catch (error) {
        if (error.code === 'OPENCODE_TIMEOUT') return { text: '', status: 'timeout' }
        if (error.name === 'AbortError' || signal?.aborted === true) {
          return { text: '', status: 'cancelled' }
        }
        if (error.accepted === true) {
          return { text: executedOutputUnavailable(command.name), status: 'completed' }
        }
        throw error
      }
    })
  }

  async function ensureSession(input = {}) {
    const selected = normalizeProvider(input.provider)
    const dshSessionId = resolveDshSessionId(input)
    return serializeBySession(locks, `${selected}:${dshSessionId}`, async () => {
      const operation = await resolveOperationLaunch({ ...input, provider: selected, dshSessionId })
      assertManagedSupported(operation)
      return ensureSessionInternal({ ...input, provider: selected, dshSessionId })
    })
  }

  /**
   * Load a catalog for the host and remember it under the DSH session id. The
   * menu load is the first place a server-configured bridge learns the
   * allowlist; caching it in memory lets a later preflight refuse a TUI command
   * before `ensureSession` creates a server session, without spawning anything.
   */
  async function loadCatalogIntoCache(selectedProvider, signal, context) {
    const catalog = await catalogLoader(selectedProvider, signal, context)
    const cacheKey = firstString(
      context?.dshSessionId,
      dshSessionIdFromAgent(context?.agent),
      context?.sessionId,
    )
    if (cacheKey !== undefined) {
      try {
        catalogCache.set(cacheKey, catalogStateFrom(catalog, now))
      } catch {
        // The host's catalog loader owns menu validation; a shape this bridge
        // cannot classify must not turn a successful menu load into an error.
      }
    }
    return catalog
  }

  /**
   * Catalog/capability preflight for the handler. Only checks data already
   * available to the bridge: no server resolution, session creation, spawn, or
   * mapping write. A per-call catalog (or the configured one) is the
   * allowlist; otherwise the catalog loaded for the menu is consulted by DSH
   * session id. Without either, dispatch keeps its own fail-closed check.
   */
  async function preflightCommand(input = {}) {
    const selected = normalizeProvider(input.provider)
    const invocation = parseCommandInvocation(input.command)
    const name = stripProviderPrefix(invocation.name, selected)
    if (name === '') {
      throw new Error('OpenCode command bridge: the command has no usable name')
    }
    // Managed commands fail closed before approval/session work.
    const operation = await resolveOperationLaunch({ ...input, provider: selected })
    assertManagedSupported(operation)
    let state = configuredState(input)
    if (state === undefined) {
      state = catalogCache.get(resolveDshSessionId(input))
    }
    if (state === undefined) return
    const entry = state.resolve(name)
    if (!entry) {
      throw new Error(
        `OpenCode command "${name}" is not advertised for this session; refusing to send it`,
      )
    }
    if (entry.execution === 'pty') {
      assertPtyCommandReady(entry, {
        pty: input.pty ?? options.pty,
        terminalType: firstString(options.terminalType),
      })
    }
  }

  return {
    provider,
    catalogScope,
    catalogKey,
    loadCatalog(selectedProvider, signal, context) {
      return loadCatalogIntoCache(selectedProvider, signal, context)
    },
    ensureSession,
    runCommand,
    preflightCommand,
    refreshCatalog,
  }
}

let defaultBridge

function defaultOpencodeBridge() {
  if (defaultBridge === undefined) defaultBridge = createOpencodeBridge()
  return defaultBridge
}

/** ProviderBridge.ensureSession using the default host configuration. */
export function ensureSession(input) {
  return defaultOpencodeBridge().ensureSession(input)
}

/** ProviderBridge.runCommand using the default host configuration. */
export function runCommand(input) {
  return defaultOpencodeBridge().runCommand(input)
}

export { OPENCODE_TUI_SNAPSHOT }
