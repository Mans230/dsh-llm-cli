/**
 * Hermes command catalog loader.
 *
 * Hermes advertises its built-in slash commands through
 * `hermes_cli/commands.py::COMMAND_REGISTRY`. The corrected registry snapshot
 * (`hermes-commands.json`, shipped next to this module) is a sanitized copy of
 * that registry (90 built-ins, all `source: "builtin"`). The probe fixture
 * under `test/probes/fixtures/` is the regeneration source; a parity test keeps
 * the shipped copy in sync. A caller may also supply a fresh live registry
 * snapshot through `context.registry` / `context.registryPath`, or a loader
 * hook through `context.loadRegistry` (the probe's Python import path).
 *
 * Two different classifications matter and must not be conflated:
 *
 * - `driver` is a Hermes source fact: `headless` (dispatched by
 *   `hermes chat -q`), `pty` (classic CLI/TUI only), or `interactive`
 *   (picker/editor). It comes from the fixture.
 * - `execution` is the bridge's contract class (`protocol` / `pty` /
 *   `interactive`) and comes from
 *   `docs/superpowers/specs/hermes-command-classification.md`: 56 protocol,
 *   23 pty, 11 interactive. It is deliberately *not* derived from `driver`
 *   (`history` is a protocol read but a pty driver; `approve` is an
 *   interactive confirmation but headless in the fixture).
 *
 * `gateway_only` is also a source fact, not a reachability verdict:
 * `/approve` and `/deny` are gateway-defined yet answer a local session's
 * pending approval, so they remain locally reachable. The five messaging-only
 * gateway commands (`start`, `topic`, `sethome`, `mute`, `restart`) are not.
 *
 * Runtime skill and plugin commands are not in the registry. They only become
 * known after `HermesCatalogState.refreshFromUpdate()` (or `refresh()` for a
 * registry reload); every other name fails closed. The cache key is
 * provider/profile-wide, so a runtime refresh must invalidate it.
 */
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyAccountLaunch } from '../../accounts/launch.js'

export const HERMES_PROVIDER = 'hermes'

/** Built-ins are the same for every profile of one Hermes install. */
export const catalogScope = 'provider'

/**
 * The shipped built-in snapshot. It lives next to this module so
 * `npm pack` includes it even when the source tree's `test/` directory is not
 * published. The probe fixture is a regeneration source; a parity test keeps
 * the two copies identical.
 */
export const DEFAULT_REGISTRY_FILE = fileURLToPath(
  new URL('./hermes-commands.json', import.meta.url),
)

const EXECUTION_VALUES = new Set(['protocol', 'pty', 'interactive'])
const EXECUTOR_VALUES = new Set(['registry', 'handler'])
const DRIVER_VALUES = new Set(['headless', 'pty', 'interactive'])

const SOURCE_MAP = {
  builtin: 'builtin',
  plugin: 'plugin',
  skill: 'skill',
  custom: 'custom',
  file: 'file',
}

/**
 * The bridge execution class for each registry command, copied from
 * `hermes-command-classification.md` section 3. A name missing here is a newer
 * command that has not been classified yet; it is marked unavailable and
 * `execution: 'interactive'` (never `pty`) so the driver refuses to guess.
 */
export const AUTHORITATIVE_EXECUTION = Object.freeze({
  start: 'pty',
  new: 'protocol',
  topic: 'pty',
  clear: 'pty',
  redraw: 'pty',
  history: 'protocol',
  save: 'protocol',
  retry: 'pty',
  prompt: 'interactive',
  undo: 'pty',
  rewind: 'interactive',
  title: 'protocol',
  handoff: 'protocol',
  branch: 'protocol',
  worktree: 'pty',
  compress: 'protocol',
  rollback: 'protocol',
  backup: 'pty',
  stop: 'protocol',
  discard: 'pty',
  pause: 'protocol',
  approve: 'interactive',
  deny: 'interactive',
  bg: 'protocol',
  btw: 'protocol',
  agents: 'protocol',
  journey: 'pty',
  queue: 'pty',
  steer: 'protocol',
  goal: 'protocol',
  refine: 'protocol',
  review: 'protocol',
  loop: 'protocol',
  plan: 'protocol',
  moa: 'protocol',
  status: 'protocol',
  context: 'protocol',
  whoami: 'protocol',
  profile: 'protocol',
  sethome: 'pty',
  resume: 'interactive',
  config: 'pty',
  model: 'interactive',
  personality: 'interactive',
  statusbar: 'pty',
  timestamps: 'pty',
  diff: 'protocol',
  verbose: 'protocol',
  footer: 'protocol',
  mute: 'pty',
  yolo: 'protocol',
  approvals: 'protocol',
  reasoning: 'protocol',
  fast: 'protocol',
  skin: 'interactive',
  voice: 'protocol',
  wake: 'pty',
  busy: 'protocol',
  autoprune: 'protocol',
  tools: 'protocol',
  toolsets: 'protocol',
  skills: 'protocol',
  memory: 'protocol',
  bundles: 'protocol',
  pet: 'pty',
  learn: 'protocol',
  init: 'protocol',
  cron: 'protocol',
  suggestions: 'protocol',
  blueprint: 'protocol',
  curator: 'protocol',
  kanban: 'protocol',
  reload: 'protocol',
  browser: 'pty',
  plugins: 'protocol',
  help: 'protocol',
  palette: 'interactive',
  restart: 'pty',
  usage: 'protocol',
  login: 'interactive',
  billing: 'protocol',
  insights: 'protocol',
  platforms: 'protocol',
  copy: 'pty',
  paste: 'pty',
  image: 'protocol',
  update: 'interactive',
  version: 'protocol',
  debug: 'protocol',
  quit: 'pty',
})

/** The five commands whose gateway handler returns a `send` directive. */
const MODEL_CALLING_COMMANDS = new Set(['plan', 'learn', 'init', 'moa', 'blueprint'])

/**
 * Paid model work that is not a conversation turn. `/compress` rewrites the
 * context through an LLM summarization call, so it needs the same token budget
 * as a turn even though it is a `protocol` read-shaped command.
 */
const SPENDS_TOKENS_COMMANDS = new Set(['compress'])

/**
 * Commands whose argument form can start, replay or queue a model turn even
 * though their bare form is a read (authority section 10). They are not
 * `modelCalling` outright — `/goal show` makes no model call — but a driver
 * must serialize them with turns and budget for tokens.
 */
const TURN_CAPABLE_COMMANDS = new Set([
  'bg', 'btw', 'steer', 'queue', 'goal', 'loop', 'review', 'refine',
  'retry', 'undo', 'rewind', 'prompt', 'handoff', 'cron', 'kanban',
  'plan', 'learn', 'init', 'moa', 'blueprint',
])

/** Gateway-only commands whose effects are messaging/operator concepts. */
const NON_LOCAL_GATEWAY_ONLY = new Set(['start', 'topic', 'sethome', 'mute', 'restart'])

const PATH_END = String.raw`(?=\s+(?:and|or|to|from|with|for|then|but|in|on|at|by|now|today|below|above|here|there|again|instead)\s|[,;:!?"'\`\]]|$|\.(?=\s|$))`
const WINDOWS_UNC = new RegExp(String.raw`\\\\[^\r\n\t"'<>|]*?` + PATH_END, 'g')
const WINDOWS_ABSOLUTE = new RegExp(
  String.raw`(?<![A-Za-z0-9])[A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])*?[^\\/:*?"<>|\r\n]*?` + PATH_END,
  'g',
)
const POSIX_ABSOLUTE = new RegExp(
  String.raw`(^|[\s("'\`=:,\[])\/(?:[^/\s]+(?: [^/\s]+)*\/)+?[^/\s][^/\r\n]*?` + PATH_END,
  'g',
)
// Single-segment POSIX roots such as `/tmp` are absolute paths, not slash
// commands. A bare `/help` or `/model` is deliberately not a root and survives.
const POSIX_ROOT = /(^|[\s("'`=:,\[])\/(?:tmp|etc|usr|home|root|var|opt|bin|sbin|lib|lib64|mnt|media|dev|proc|sys|run|srv|boot|Applications|Users|private|Volumes|System|Library)(?=$|[\s.,;:!?)\]}"'`])/g

/**
 * Replace anything that looks like a local absolute path with `<path>`.
 * Descriptions and hints are rendered in DSH, so a real home/profile path must
 * never leak through the catalog.
 *
 * The matcher is space-aware (`C:\Program Files\...`,
 * `/home/me/My Docs/...`) and root-aware for single-segment POSIX roots
 * (`/tmp`), while slash-command mentions (`/help`, `/goal`, `/hermes:model`)
 * are left alone. A matching path may swallow trailing prose that is not a
 * known connector or punctuation; over-redaction is preferred to a leak.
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
    .replace(POSIX_ROOT, (match, prefix) => `${prefix}<path>`)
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
  const error = new Error(reason === undefined ? 'Hermes catalog load aborted' : String(reason))
  error.name = 'AbortError'
  return error
}

function mapSource(source, fallback = 'builtin') {
  const key = typeof source === 'string' ? source.trim().toLowerCase() : ''
  return SOURCE_MAP[key] || fallback
}

function normalizeExecutor(value, name) {
  if (value === undefined || value === null || value === '') return 'handler'
  const key = String(value).trim().toLowerCase()
  if (EXECUTOR_VALUES.has(key)) return key
  throw new TypeError(`Hermes registry command "${name}" has unknown executor "${String(value)}"`)
}

function normalizeDriver(value, execution, name) {
  if (value !== undefined && value !== null && value !== '') {
    const key = String(value).trim().toLowerCase()
    if (DRIVER_VALUES.has(key)) return key
    throw new TypeError(`Hermes registry command "${name}" has unknown driver "${String(value)}"`)
  }
  // Live/partial registries may omit the driver. The bridge class is the safe
  // fallback: protocol paths run headless, the other two name themselves.
  return execution === 'protocol' ? 'headless' : execution
}

function normalizeAliases(value, canonical) {
  if (value === undefined || value === null) return undefined
  const list = Array.isArray(value) ? value : [value]
  const canonicalKey = nameKey(canonical)
  const seen = new Set([canonicalKey])
  const aliases = []
  for (const entry of list) {
    const alias = commandName(entry)
    const key = alias.toLowerCase()
    if (!alias || seen.has(key)) continue
    seen.add(key)
    aliases.push(alias)
  }
  return aliases.length > 0 ? aliases : undefined
}

function normalizeSubcommand(subcommand, index, command) {
  if (typeof subcommand === 'string') {
    const name = commandName(subcommand)
    if (!name) return null
    return { name, description: '' }
  }
  if (!subcommand || typeof subcommand !== 'object') {
    throw new TypeError(`Hermes command "${command}" subcommand at index ${index} is not an object or string`)
  }
  const name = commandName(subcommand.name)
  if (!name) {
    throw new TypeError(`Hermes command "${command}" subcommand at index ${index} has no usable name`)
  }
  const normalized = { name, description: redactPaths(subcommand.description) }
  if (typeof subcommand.usage === 'string' && subcommand.usage.length > 0) {
    normalized.usage = redactPaths(subcommand.usage)
  }
  return normalized
}

function normalizeSubcommands(value, command) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    throw new TypeError(`Hermes command "${command}" subcommands must be an array`)
  }
  const subcommands = value
    .map((subcommand, index) => normalizeSubcommand(subcommand, index, command))
    .filter(Boolean)
  return subcommands.length > 0 ? subcommands : undefined
}

function executionFor(name) {
  return AUTHORITATIVE_EXECUTION[name]
}

/**
 * The single runnable predicate. A command runs only when it is classified and
 * locally reachable; an unclassified or messaging-only gateway command is a
 * refusal, regardless of its execution label.
 *
 * @param {object} command
 * @returns {boolean}
 */
export function isRunnable(command) {
  return Boolean(command && command.available === true && command.localReachable === true)
}

/**
 * Normalize one registry entry into a bridge command plus the Hermes source
 * facts. `execution` comes from the classification authority; `executor` and
 * `driver` are preserved so a caller can still tell why.
 *
 * @param {unknown} entry
 * @param {number} index
 * @returns {object}
 */
function normalizeCommand(entry, index) {
  if (!entry || typeof entry !== 'object') {
    throw new TypeError(`Hermes registry entry at index ${index} is not an object`)
  }
  const name = commandName(entry.name)
  if (!name) {
    throw new TypeError(`Hermes registry entry at index ${index} has no usable name`)
  }

  const classified = executionFor(name)
  const execution = classified || 'interactive'
  const source = mapSource(entry.source, 'builtin')
  const sendsPrompt = entry.sendsPrompt === true || MODEL_CALLING_COMMANDS.has(name)
  const nonLocalGateway = NON_LOCAL_GATEWAY_ONLY.has(name)
  const available = classified !== undefined && !nonLocalGateway

  const command = {
    name,
    description: redactPaths(entry.description),
    source,
    execution,
    executor: normalizeExecutor(entry.executor, name),
    driver: normalizeDriver(entry.driver, execution, name),
    localReachable: available,
    available,
  }

  // Unclassified/newer commands and messaging-only gateway commands are kept
  // visible but refused. They must never be represented as a runnable pty.
  if (!available) {
    command.refusalReason = nonLocalGateway
      ? 'this gateway-only command runs only in a messaging chat'
      : 'this command is not classified for the installed Hermes version; refresh the registry'
  }
  if (!classified) command.unclassified = true

  const aliases = normalizeAliases(entry.aliases, name)
  if (aliases) command.aliases = aliases

  const inputHint = firstString(entry.inputHint, entry.input?.hint)
  if (inputHint !== undefined) command.inputHint = redactPaths(inputHint)

  const subcommands = normalizeSubcommands(entry.subcommands, name)
  if (subcommands) command.subcommands = subcommands

  const category = firstString(entry.category)
  if (category !== undefined) command.category = category

  if (entry.cli_only === true) command.cli_only = true
  if (entry.gateway_only === true) command.gateway_only = true

  const gate = firstString(entry.gateway_config_gate)
  if (gate !== undefined) command.gateway_config_gate = gate

  const desktop = firstString(entry.desktop)
  if (desktop !== undefined) command.desktop = desktop

  if (sendsPrompt) command.sendsPrompt = true
  if (sendsPrompt) command.modelCalling = true
  if (TURN_CAPABLE_COMMANDS.has(name)) command.mayStartTurn = true
  if (SPENDS_TOKENS_COMMANDS.has(name)) command.spendsTokens = true

  return command
}

/**
 * Normalize a runtime (skill/plugin) command. These are not registry entries,
 * so they have no classification row: they are submitted as a prompt turn over
 * the protocol path and always flagged as model-calling.
 *
 * @param {unknown} entry
 * @param {number} index
 * @param {'skill' | 'plugin' | 'custom' | 'file'} defaultSource
 * @returns {object | null} null for a built-in duplicate (it is already loaded)
 */
function normalizeRuntimeCommand(entry, index, defaultSource) {
  if (!entry || typeof entry !== 'object') {
    throw new TypeError(`Hermes runtime command at index ${index} is not an object`)
  }
  const name = commandName(entry.name)
  if (!name) {
    throw new TypeError(`Hermes runtime command at index ${index} has no usable name`)
  }
  const source = mapSource(entry.source, defaultSource)
  if (source === 'builtin') return null

  const execution = EXECUTION_VALUES.has(entry.execution) ? entry.execution : 'protocol'
  const command = {
    name,
    description: redactPaths(entry.description),
    source,
    execution,
    executor: normalizeExecutor(entry.executor, name),
    driver: normalizeDriver(entry.driver, execution, name),
    localReachable: true,
    available: true,
    runtime: true,
  }

  const aliases = normalizeAliases(entry.aliases, name)
  if (aliases) command.aliases = aliases

  const inputHint = firstString(entry.inputHint, entry.input?.hint)
  if (inputHint !== undefined) command.inputHint = redactPaths(inputHint)

  const subcommands = normalizeSubcommands(entry.subcommands, name)
  if (subcommands) command.subcommands = subcommands

  // A skill hit returns a directive the client submits as a turn; plugin
  // commands also enter through `session:submit`. Budget them like turns.
  if (source === 'skill' || source === 'plugin' || entry.sendsPrompt === true) {
    command.sendsPrompt = true
    command.modelCalling = true
    command.mayStartTurn = true
  }
  if (entry.spendsTokens === true) command.spendsTokens = true

  return command
}

/**
 * Build a name index from canonical names first, then aliases. A duplicate
 * canonical name is a broken catalog and throws; an alias that is already
 * claimed is skipped so it can never shadow a real command.
 *
 * @param {Array<object>} builtins
 * @param {Array<object>} runtime
 * @returns {Map<string, object>}
 */
function buildIndex(builtins, runtime) {
  const index = new Map()
  const canonical = new Set()

  const addCanonical = (command) => {
    const key = command.name.toLowerCase()
    if (canonical.has(key) || index.has(key)) {
      throw new Error(`Hermes catalog has a duplicate command name "${command.name}"`)
    }
    canonical.add(key)
    index.set(key, command)
  }

  const addAlias = (command, alias) => {
    const key = alias.toLowerCase()
    if (index.has(key)) {
      const owner = index.get(key)
      throw new Error(
        `Hermes catalog alias "${alias}" on "${command.name}" collides with "${owner.name}"`,
      )
    }
    index.set(key, command)
  }

  for (const command of builtins) addCanonical(command)
  for (const command of builtins) {
    for (const alias of command.aliases || []) addAlias(command, alias)
  }
  for (const command of runtime) addCanonical(command)
  for (const command of runtime) {
    for (const alias of command.aliases || []) addAlias(command, alias)
  }

  return index
}

/**
 * Pure registry -> catalog mapping.
 *
 * Accepts a parsed fixture object, a JSON string, a Buffer, a bare command
 * array, or `{ commands: [...] }` / `{ data: { commands: [...] } }`. Throws on
 * malformed or empty input; an empty menu is never a successful load.
 *
 * @param {unknown} payload
 * @param {{ provider?: string, version?: string, fetchedAt?: number, now?: () => number }} [options]
 * @returns {{ provider: string, commands: Array<object>, fetchedAt: number, version?: string }}
 */
export function parseRegistry(payload, options = {}) {
  let parsed = payload
  if (Buffer.isBuffer(parsed)) parsed = parsed.toString('utf8')
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch (error) {
      throw new TypeError(`Hermes command registry is not valid JSON: ${errorText(error)}`)
    }
  }

  let entries
  if (Array.isArray(parsed)) {
    entries = parsed
  } else if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.commands)) entries = parsed.commands
    else if (Array.isArray(parsed.data?.commands)) entries = parsed.data.commands
  }
  if (!Array.isArray(entries)) {
    throw new TypeError('Hermes registry payload does not contain a commands array')
  }
  if (entries.length === 0) {
    throw new Error('Hermes registry contains no commands; refusing to present an empty menu')
  }

  const commands = entries.map(normalizeCommand)
  // Validate canonical names and aliases before returning.
  buildIndex(commands, [])

  const now = typeof options.now === 'function' ? options.now : Date.now
  const catalog = {
    provider: firstString(options.provider, parsed?.provider) || HERMES_PROVIDER,
    commands,
    fetchedAt: options.fetchedAt ?? now(),
  }
  const version = firstString(options.version, parsed?.version)
  if (version !== undefined) catalog.version = version
  return catalog
}

function looksLikeJson(value) {
  const text = value.trimStart()
  return text.startsWith('{') || text.startsWith('[')
}

/**
 * Read and parse a registry from a path, URL, path-like string, parsed object,
 * JSON string, or Buffer. Read/parse failures are wrapped with the source so a
 * missing or empty registry is an explicit error, not an empty menu.
 *
 * @param {unknown} [source]
 * @param {object} [options]
 * @returns {{ provider: string, commands: Array<object>, fetchedAt: number, version?: string }}
 */
function loadRegistry(source = DEFAULT_REGISTRY_FILE, options = {}) {
  if (source === undefined || source === null) source = DEFAULT_REGISTRY_FILE

  if (typeof source === 'string' && looksLikeJson(source)) {
    return parseRegistry(source, options)
  }
  if (source && typeof source === 'object' && !Buffer.isBuffer(source) && !(source instanceof URL)) {
    return parseRegistry(source, options)
  }

  const label = source instanceof URL ? fileURLToPath(source) : String(source)
  let raw
  try {
    raw = readFileSync(source, 'utf8')
  } catch (error) {
    throw new Error(`Hermes command registry could not be read at ${label}: ${errorText(error)}`)
  }
  try {
    return parseRegistry(raw, options)
  } catch (error) {
    throw new Error(`Hermes command registry at ${label} is unusable: ${errorText(error)}`)
  }
}

/**
 * Build the catalog cache key. Built-ins are provider-wide; a named Hermes
 * profile gets its own key because plugin/skill/tool availability can differ
 * per profile. Runtime skill/plugin commands are not in this key: a refresh
 * must invalidate the cached entry explicitly.
 *
 * @param {string} [provider]
 * @param {{ profile?: string, profileName?: string }} [context]
 * @returns {string}
 */
export function catalogKey(provider, context = {}) {
  const name = provider === undefined || provider === null ? HERMES_PROVIDER : provider
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('command bridge: catalogKey requires a non-empty provider')
  }
  const profile = firstString(context?.profile, context?.profileName)
  return profile === undefined ? name.trim() : `${name.trim()}:${profile}`
}

function isAbortSignal(value) {
  return value !== null && typeof value === 'object'
    && typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function'
}

function normalizeLoadArgs(providerOrSignal, maybeSignal, maybeContext) {
  if (typeof providerOrSignal === 'string') {
    return {
      provider: providerOrSignal.trim() || HERMES_PROVIDER,
      signal: maybeSignal,
      context: maybeContext && typeof maybeContext === 'object' ? maybeContext : {},
    }
  }
  if (isAbortSignal(providerOrSignal)) {
    return {
      provider: HERMES_PROVIDER,
      signal: providerOrSignal,
      context: maybeContext && typeof maybeContext === 'object' ? maybeContext : {},
    }
  }
  if (providerOrSignal && typeof providerOrSignal === 'object') {
    return {
      provider: HERMES_PROVIDER,
      signal: maybeSignal,
      context: providerOrSignal,
    }
  }
  return {
    provider: HERMES_PROVIDER,
    signal: maybeSignal,
    context: maybeContext && typeof maybeContext === 'object' ? maybeContext : {},
  }
}

function selectRegistrySource(context) {
  if (context.registry !== undefined) return context.registry
  if (context.registryData !== undefined) return context.registryData
  if (context.payload !== undefined) return context.payload
  if (context.registryPath !== undefined) return context.registryPath
  if (context.fixturePath !== undefined) return context.fixturePath
  if (context.path !== undefined) return context.path
  if (context.liveRegistry !== undefined) return context.liveRegistry
  return process.env.HERMES_COMMANDS_FIXTURE
    || process.env.HERMES_REGISTRY_PATH
    || DEFAULT_REGISTRY_FILE
}

/**
 * Load the 90-command Hermes catalog.
 *
 * Accepts `loadCatalog(signal)`, `loadCatalog(provider, signal)` and
 * `loadCatalog(provider, signal, context)`.
 *
 * `context` may carry:
 * - `registry`: a parsed snapshot, a JSON string, or a path;
 * - `registryPath` / `fixturePath` / `path`: a snapshot path;
 * - `loadRegistry({ provider, context, signal })`: an async hook that returns
 *   the live Python registry (the H1 probe's serialization) or a path to it;
 * - `now` / `version` / `fetchedAt`: catalog metadata overrides.
 *
 * Throws on a missing, malformed or empty registry; it never returns an empty
 * menu.
 *
 * @param {string | AbortSignal} [providerOrSignal]
 * @param {AbortSignal} [maybeSignal]
 * @param {object} [maybeContext]
 * @returns {Promise<{ provider: string, commands: Array<object>, fetchedAt: number, version?: string }>}
 */
export async function loadCatalog(providerOrSignal, maybeSignal, maybeContext) {
  const { provider, signal, context } = normalizeLoadArgs(
    providerOrSignal,
    maybeSignal,
    maybeContext,
  )
  if (signal?.aborted) throw abortError(signal)

  let source
  if (typeof context.loadRegistry === 'function') {
    source = await context.loadRegistry({ provider, context, signal })
  } else {
    source = selectRegistrySource(context)
  }
  if (signal?.aborted) throw abortError(signal)

  const catalog = loadRegistry(source, {
    provider,
    now: typeof context.now === 'function' ? context.now : undefined,
    version: context.version,
    fetchedAt: context.fetchedAt,
  })
  if (signal?.aborted) throw abortError(signal)
  return catalog
}

function extractRuntimeEntries(update) {
  if (Array.isArray(update)) {
    return { entries: update, defaultSource: 'plugin' }
  }
  if (!update || typeof update !== 'object') {
    throw new TypeError('Hermes runtime command update must be an object or array')
  }

  const skills = Array.isArray(update.skills) ? update.skills : null
  const plugins = Array.isArray(update.plugin_commands) ? update.plugin_commands : null
  if (skills || plugins) {
    const entries = []
    for (const skill of skills || []) {
      entries.push({ ...skill, source: skill?.source || 'skill' })
    }
    for (const plugin of plugins || []) {
      entries.push({ ...plugin, source: plugin?.source || 'plugin' })
    }
    return { entries, defaultSource: 'plugin' }
  }

  const arrays = [
    update.commands,
    update.data?.commands,
    update.result?.commands,
    Array.isArray(update.data) ? update.data : null,
  ]
  for (const entries of arrays) {
    if (Array.isArray(entries)) return { entries, defaultSource: 'plugin' }
  }
  throw new TypeError('Hermes runtime command update does not contain a commands list')
}

/**
 * Live catalog state for one Hermes profile.
 *
 * Built-ins are immutable for the life of the state except through
 * `refresh()`, which re-reads the registry atomically. Runtime skill/plugin
 * commands are replaced by `refreshFromUpdate()`; a name that disappears from
 * the refresh set is removed and fails closed in `assertKnown()`. Malformed
 * updates and failed registry reloads leave the previous state intact.
 */
class HermesCatalogState {
  #provider
  #now
  #version
  #fetchedAt
  #source
  #builtins
  #runtime = []
  #index
  #runtimeRefreshed = false

  /**
   * @param {unknown} payload Registry snapshot/object/JSON/path.
   * @param {object} [options] Passed to `loadRegistry`; `source` overrides the
   *   payload used by a later bare `refresh()`.
   */
  constructor(payload, options = {}) {
    const catalog = loadRegistry(payload, options)
    this.#provider = catalog.provider
    this.#now = typeof options.now === 'function' ? options.now : Date.now
    this.#version = catalog.version
    this.#fetchedAt = catalog.fetchedAt
    this.#source = options.source ?? payload
    this.#builtins = catalog.commands
    this.#index = buildIndex(this.#builtins, [])
  }

  /** Built-ins plus the current runtime commands. */
  get commands() {
    return [...this.#builtins, ...this.#runtime]
  }

  /** Whether at least one runtime refresh has been applied. */
  get runtimeRefreshed() {
    return this.#runtimeRefreshed
  }

  /** A CommandCatalog-shaped snapshot of the current state. */
  get catalog() {
    const snapshot = {
      provider: this.#provider,
      commands: this.commands,
      fetchedAt: this.#fetchedAt,
      runtimeRefreshed: this.#runtimeRefreshed,
    }
    if (this.#version !== undefined) snapshot.version = this.#version
    return snapshot
  }

  /**
   * Resolve a canonical name or alias.
   *
   * @param {string} name
   * @returns {object | null}
   */
  resolve(name) {
    const key = nameKey(name)
    if (!key) return null
    return this.#index.get(key) || null
  }

  /**
   * Whether a name may be forwarded to Hermes. Removed and never-refreshed
   * runtime names are false.
   *
   * @param {string} name
   * @returns {boolean}
   */
  isKnown(name) {
    return this.resolve(name) !== null
  }

  /**
   * Fail-closed guard for the driver boundary.
   *
   * @param {string} name
   * @returns {object} The canonical command or an alias target.
   */
  assertKnown(name) {
    const command = this.resolve(name)
    if (!command) {
      throw new Error(
        `Hermes command "${commandName(name)}" is not in the catalog; refresh the runtime commands before forwarding it`,
      )
    }
    return command
  }

  /**
   * Fail-closed guard for execution: the command must be known and runnable.
   * Messaging-only gateway commands and unclassified commands carry a refusal
   * reason and are rejected here.
   *
   * @param {string} name
   * @returns {object} The canonical runnable command or an alias target.
   */
  assertRunnable(name) {
    const command = this.assertKnown(name)
    if (!isRunnable(command)) {
      throw new Error(
        `Hermes command "${command.name}" is not runnable: ${command.refusalReason || 'refused'}`,
      )
    }
    return command
  }

  /**
   * Replace the runtime (skill/plugin) set from a `commands.catalog` update.
   * Built-ins are never changed by this method. Validation is atomic, and a
   * name absent from the new set is removed (and then fails closed).
   *
   * Accepted shapes: a bare array, `{ commands }`, `{ data: { commands } }`,
   * `{ result: { commands } }`, and the discovery shape
   * `{ skills: [...], plugin_commands: [...] }`.
   *
   * @param {unknown} update
   * @returns {{ provider: string, commands: Array<object>, fetchedAt: number, runtimeRefreshed: boolean, version?: string }}
   */
  refreshFromUpdate(update) {
    const { entries, defaultSource } = extractRuntimeEntries(update)
    const runtime = []
    for (let index = 0; index < entries.length; index += 1) {
      const command = normalizeRuntimeCommand(entries[index], index, defaultSource)
      if (command) runtime.push(command)
    }

    // Build the next index before assigning, so a collision or malformed entry
    // cannot leave a half-refreshed state.
    const nextIndex = buildIndex(this.#builtins, runtime)

    this.#runtime = runtime
    this.#index = nextIndex
    this.#fetchedAt = this.#now()
    this.#runtimeRefreshed = true
    return this.catalog
  }

  /**
   * Reload the built-in registry from `source` (defaults to the constructor
   * source). The current runtime set is kept; a failed read or empty registry
   * throws and leaves the previous state intact.
   *
   * @param {unknown} [source]
   * @returns {{ provider: string, commands: Array<object>, fetchedAt: number, runtimeRefreshed: boolean, version?: string }}
   */
  refresh(source = this.#source) {
    const catalog = loadRegistry(source, {
      provider: this.#provider,
      now: this.#now,
    })
    const nextIndex = buildIndex(catalog.commands, this.#runtime)

    this.#builtins = catalog.commands
    this.#index = nextIndex
    this.#fetchedAt = catalog.fetchedAt
    this.#version = catalog.version ?? this.#version
    this.#source = source
    return this.catalog
  }
}

/**
 * Create a live catalog state from a registry snapshot.
 *
 * @param {unknown} payload
 * @param {object} [options]
 * @returns {HermesCatalogState}
 */
export function createHermesCatalogState(payload, options = {}) {
  return new HermesCatalogState(payload, options)
}

/* ------------------------------------------------------------------------- *
 * Command execution (H3)
 *
 * Hermes' headless P2 path is a command dispatcher, not a prompt runner:
 * `hermes chat [--resume <id>] -q "/<name> [args]" --oneshot --format
 * stream-json` runs a gateway-known command and prints one JSON object per
 * stdout line. The terminal `result` event carries the session id (the `init`
 * event's id is empty), the final text, and token counts. Exec-only commands
 * put their output in `result.text`; the `sendsPrompt` subset streams a model
 * reply as `text` deltas.
 *
 * Routing follows the fixture's reachability `driver`, not the bridge
 * `execution` class: 67 commands dispatch headlessly (including `/approve` and
 * `/deny`, which are gateway-defined but answer a local session), 14 need the
 * classic CLI/TUI under a PTY, and 9 are pickers/editors that only return
 * "Open in CLI". A name absent from the catalog, or a messaging-only gateway
 * command, is refused before a process starts.
 *
 * The session mapping is C3's `SessionMap` (`get`/`set`); it is injected so
 * this module never invents a second session store. The host passes the same
 * map, and the same lock, to the turn adapter so commands and turns cannot
 * write the same Hermes session concurrently.
 * ------------------------------------------------------------------------- */

/** A long-running command still needs a finite deadline. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000

/** Maximum characters returned from one command. */
const DEFAULT_MAX_COMMAND_TEXT = 12_000

/** stdout/stderr are diagnostics, not the result; keep them bounded in memory. */
const MAX_CAPTURED_STDIO = 4 * 1024 * 1024

const CONTROL_INPUT = /[\u0000-\u001f\u007f-\u009f]/g
const TERMINAL_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const ANSI_ESCAPE = /\x1b[@-_]/g

/** The first-run setup guard exits 1 before the dispatcher sees the command. */
const SETUP_GUARD = /no API keys or providers found|isn't configured yet|is not configured yet/i

/** Hermes refuses unknown slash commands with this wording. Never retry it. */
const UNKNOWN_COMMAND = /Unknown command\s+\/?([a-z0-9:_-]+)/i

const PROVIDER_PREFIX = `${HERMES_PROVIDER}:`

function stripProviderPrefix(name) {
  const value = commandName(name)
  return value.toLowerCase().startsWith(PROVIDER_PREFIX)
    ? value.slice(PROVIDER_PREFIX.length)
    : value
}

/** Command input is one safe line: a newline could submit a second command. */
function singleLine(value) {
  return String(value ?? '').replace(CONTROL_INPUT, ' ').replace(/\s+/g, ' ').trim()
}

function boundCommandText(value, maxOutput = DEFAULT_MAX_COMMAND_TEXT) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length > maxOutput ? text.slice(text.length - maxOutput) : text
}

function cleanTerminalText(value) {
  return String(value ?? '')
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_ESCAPE, '')
    .replace(/\r\n?/g, '\n')
    .replace(TERMINAL_CONTROL, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/^\n+|\n+$/g, '')
}

function detailText(value) {
  return singleLine(value).slice(0, 500)
}

function runAbortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(reason === undefined ? 'Hermes command cancelled' : String(reason))
  error.name = 'AbortError'
  return error
}

/**
 * A dependency-free in-memory `SessionMap`, only for tests or an ephemeral
 * host. The real host must pass C3's disk-backed map.
 */
export function createMemorySessionMap() {
  const refs = new Map()
  const keyOf = (dshSessionId, provider) => JSON.stringify([dshSessionId, provider])
  return {
    get(dshSessionId, provider) {
      const ref = refs.get(keyOf(dshSessionId, provider))
      return ref ? { ...ref } : undefined
    },
    set(ref) {
      if (!ref || typeof ref.dshSessionId !== 'string' || typeof ref.provider !== 'string') {
        throw new TypeError('session ref needs dshSessionId and provider')
      }
      refs.set(keyOf(ref.dshSessionId, ref.provider), { ...ref })
    },
    remove(dshSessionId, provider) {
      refs.delete(keyOf(dshSessionId, provider))
    },
  }
}

/** Hermes' per-user binary location on Windows; `hermes` from PATH elsewhere. */
export function defaultHermesBinary(env = process.env) {
  if (typeof env?.HERMES_BIN === 'string' && env.HERMES_BIN.trim() !== '') {
    return env.HERMES_BIN.trim()
  }
  if (process.platform === 'win32' && typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA !== '') {
    return join(env.LOCALAPPDATA, 'hermes', 'bin', 'hermes.exe')
  }
  return 'hermes'
}

/** Kill a Hermes child and its descendants so a timeout cannot leak a writer. */
function defaultKillTree(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return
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

function appendCapped(current, chunk) {
  const next = current + String(chunk)
  return next.length > MAX_CAPTURED_STDIO ? next.slice(next.length - MAX_CAPTURED_STDIO) : next
}

/**
 * Parse the `--format stream-json` contract
 * (`hermes_cli/stream_json.py`): `system/init`, `text` deltas,
 * `tool_use`/`tool_result`, then one `result` envelope. Non-JSON stdout lines
 * are ignored; diagnostics belong on stderr.
 *
 * @param {unknown} stdout
 * @returns {{ frames: Array<object>, text: string, result?: object, sessionId?: string }}
 */
function parseHermesStreamJson(stdout) {
  const text = String(stdout ?? '')
  const frames = []
  let streamed = ''
  let result
  let sessionId

  const consume = (line) => {
    const trimmed = line.trim()
    if (trimmed === '') return
    let frame
    try { frame = JSON.parse(trimmed) } catch { return }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return
    frames.push(frame)
    if (frame.type === 'text' && typeof frame.text === 'string') streamed += frame.text
    if (frame.type === 'result') {
      result = frame
      if (typeof frame.session_id === 'string' && frame.session_id !== '') {
        sessionId = frame.session_id
      }
    } else if (sessionId === undefined
      && typeof frame.session_id === 'string'
      && frame.session_id !== '') {
      // A non-empty id on another event is a usable fallback; `init` is empty.
      sessionId = frame.session_id
    }
  }

  let start = 0
  for (;;) {
    const newline = text.indexOf('\n', start)
    if (newline < 0) break
    consume(text.slice(start, newline))
    start = newline + 1
  }
  if (start < text.length) consume(text.slice(start))

  return {
    frames,
    text: streamed,
    ...(result === undefined ? {} : { result }),
    ...(sessionId === undefined ? {} : { sessionId }),
  }
}

function stderrSessionId(stderr) {
  const match = String(stderr ?? '').match(/session_id:\s*([A-Za-z0-9._:-]+)/)
  return match ? match[1] : undefined
}

function normalizeTokens(tokens) {
  const value = tokens && typeof tokens === 'object' ? tokens : {}
  const input = Number(value.input) || 0
  const output = Number(value.output) || 0
  const total = Number(value.total) || input + output
  return {
    input,
    output,
    total,
    cache_read: Number(value.cache_read) || 0,
    cache_write: Number(value.cache_write) || 0,
  }
}

function setupGuardError(profile) {
  const error = new Error(
    `Hermes is not set up for profile "${profile}": no API key or provider is configured. `
    + 'Run "hermes setup" (or add a provider to the profile) before using Hermes commands.',
  )
  error.code = 'HERMES_NOT_SET_UP'
  return error
}

/**
 * Run one headless Hermes process and return its raw stdio. The bridge parses
 * the stream and decides what the command means, so this runner never turns a
 * refusal or a `send` response into a silent model prompt.
 *
 * @param {object} [options]
 * @param {Function} [options.spawn] child_process.spawn-compatible function.
 * @param {Function} [options.killTree] Called with the child in `finally`.
 * @param {string} [options.bin] Hermes executable.
 * @param {number} [options.timeoutMs] Default hard deadline.
 * @returns {(spec: { args: string[], cwd?: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal, timeoutMs?: number }) => Promise<object>}
 */
function createHermesHeadlessRunner({
  spawn: spawnProcess = spawn,
  killTree = defaultKillTree,
  bin = defaultHermesBinary(process.env),
  binArgs = [],
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
} = {}) {
  if (!Array.isArray(binArgs) || binArgs.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('Hermes headless runner: binArgs must be an array of strings')
  }
  return async function hermesHeadlessRun(spec = {}) {
    const { args, cwd, env = process.env, signal } = spec
    const deadlineMs = spec.timeoutMs ?? timeoutMs
    if (!Array.isArray(args) || args.length === 0) {
      throw new TypeError('Hermes headless runner requires an args array')
    }
    if (signal?.aborted) throw runAbortError(signal)

    let child
    let timer
    let onAbort

    try {
      child = spawnProcess(bin, [...binArgs, ...args], {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // A POSIX process group lets the default kill reach descendants.
        detached: process.platform !== 'win32',
      })
      if (!child || typeof child.on !== 'function' || !child.stdout || !child.stderr) {
        throw new Error('Hermes headless spawner did not return a child process with stdio')
      }

      return await new Promise((resolve, reject) => {
        let settled = false
        let stdout = ''
        let stderr = ''

        const finish = (value) => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          resolve(value)
        }
        const fail = (error) => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          reject(error)
        }

        child.stdout.setEncoding?.('utf8')
        child.stderr.setEncoding?.('utf8')
        child.stdout.on('data', (chunk) => { stdout = appendCapped(stdout, chunk) })
        child.stderr.on('data', (chunk) => { stderr = appendCapped(stderr, chunk) })

        const pipeError = (stream) => (error) => {
          fail(new Error(`Hermes headless ${stream} pipe error: ${errorText(error)}`))
        }
        child.stdin?.on?.('error', pipeError('stdin'))
        child.stdout.on?.('error', pipeError('stdout'))
        child.stderr.on?.('error', pipeError('stderr'))

        child.on('error', (error) => {
          fail(new Error(`failed to start Hermes: ${errorText(error)}`))
        })
        child.on('close', (code, closeSignal) => {
          finish({ code, signal: closeSignal, stdout, stderr })
        })

        if (signal) {
          onAbort = () => finish({ code: null, stdout, stderr, aborted: true })
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }

        timer = setTimeout(() => {
          finish({ code: null, stdout, stderr, timedOut: true })
        }, deadlineMs)
      })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      if (child) {
        try { await killTree(child) } catch { /* cleanup must not mask the result */ }
      }
    }
  }
}

/**
 * A PTY command needs a runner that launches the Hermes TUI on the mapped
 * session. C4's generic one-send runner cannot: it would type `/history` into
 * a shell. The host must inject a runner that understands `launch`.
 */
export function isTuiAwarePty(pty) {
  return Boolean(
    pty
    && typeof pty.run === 'function'
    && (pty.tui === true || pty.hermesTui === true),
  )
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

function resolveDshSessionId(input) {
  const id = firstString(input?.dshSessionId) || dshSessionIdFromAgent(input?.agent)
  if (id === undefined) {
    throw new Error(
      'Hermes command bridge: the DSH session id is unavailable; pass an agent with session.id',
    )
  }
  return id
}

function parseInvocation(command, rawInput) {
  let raw = typeof rawInput === 'string' ? rawInput : ''
  let name = ''

  if (typeof command === 'string') {
    const text = command.trim().replace(/^\/+/, '')
    const [head, ...rest] = text.split(/\s+/)
    name = head ?? ''
    if (rest.length > 0 && raw === '') raw = rest.join(' ')
  } else if (command && typeof command === 'object') {
    name = commandName(command.name)
  }

  name = stripProviderPrefix(name)

  if (name === '') {
    const match = raw.trim().match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/)
    if (match) {
      name = stripProviderPrefix(match[1])
      raw = match[2] ?? ''
    }
  }

  return { name, rawInput: singleLine(raw) }
}

function buildQuery(name, rawInput) {
  return rawInput === '' ? `/${name}` : `/${name} ${rawInput}`
}

function profileValue(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

function normalizeLaunchResult(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') {
    throw new TypeError('Hermes command bridge: resolveLaunch must return a launch context')
  }
  const context = value.context && typeof value.context === 'object' ? value.context : value
  if (context.mode !== 'legacy' && context.mode !== 'managed') {
    throw new TypeError('Hermes command bridge: resolveLaunch returned an invalid launch context')
  }
  // Keep the trusted resolved snapshot beside the context so the bridge can
  // persist the same four-field identity without widening the public shape.
  if (value.context && value.resolved && typeof value.resolved === 'object') {
    Object.defineProperty(context, 'resolved', {
      value: value.resolved,
      enumerable: false,
      writable: false,
      configurable: false,
    })
  }
  return context
}

async function resolveOperationLaunch(resolveLaunch, input) {
  if (typeof resolveLaunch !== 'function') return undefined
  return normalizeLaunchResult(await resolveLaunch(input))
}

/** A managed binding owns its profile; legacy follows the route/factory option. */
function launchProfile(context, fallback) {
  if (context?.mode === 'managed') return profileValue(context.effectiveProfile)
  return profileValue(fallback)
}

/** Remove every matching env name; Windows names are case-insensitive. */
function deleteEnvNames(env, names, platform) {
  if (platform !== 'win32') {
    for (const name of names) delete env[name]
    return
  }
  const wanted = new Set(names.map((name) => String(name).toLowerCase()))
  for (const key of Object.keys(env)) {
    if (wanted.has(key.toLowerCase())) delete env[key]
  }
}

/**
 * Apply one launch context to the child environment.
 *
 * A managed custom root must be set explicitly: `bindingEnv` clears the
 * inherited Hermes selectors, and passing `-p` alone would otherwise make the
 * CLI resolve its own default root instead of the root discovery used.
 */
function envForLaunch(launch, baseEnv, homeOption, platform = process.platform) {
  if (!launch) return baseEnv
  const applied = applyAccountLaunch(undefined, [], { env: baseEnv }, launch)
  const env = applied.options.env
  if (launch.mode !== 'managed') return env

  const home = launch.paths?.home ?? launch.home ?? homeOption
  if (home === undefined || home === null) return env
  if (typeof home !== 'string' || home.trim() === '' || !isAbsolute(home)) {
    throw new TypeError('Hermes command bridge: the managed root must be an absolute path')
  }
  deleteEnvNames(env, ['HERMES_HOME'], platform)
  env.HERMES_HOME = home
  return env
}

/**
 * The exact headless invocation from the probe: the profile flag is a global
 * option (it sets HERMES_HOME before imports), so it precedes `chat`.
 *
 * `prefix` is the resolver's `argsPrefix`; this module owns the profile flag,
 * so any `-p <name>` in the prefix is removed and re-emitted once from the
 * resolved profile. That keeps a managed launch and a factory route profile
 * from producing `-p team -p team`.
 */
function buildHermesHeadlessArgs({ name, rawInput = '', resumeId, profile, prefix = [] } = {}) {
  const extras = []
  for (let index = 0; index < prefix.length; index += 1) {
    const arg = prefix[index]
    if (arg === '-p') {
      if (prefix[index + 1] === undefined) {
        throw new TypeError('Hermes command bridge: the launch prefix has no profile value')
      }
      index += 1
      continue
    }
    extras.push(arg)
  }

  const args = [...extras]
  const selected = profileValue(profile)
  if (selected && selected !== 'default') {
    args.push('-p', selected)
  }
  args.push('chat')
  if (typeof resumeId === 'string' && resumeId !== '') args.push('--resume', resumeId)
  args.push('-q', buildQuery(commandName(name), singleLine(rawInput)), '--oneshot', '--format', 'stream-json')
  return args
}

function shellQuote(value) {
  const text = String(value)
  return /[\s"'\\$`;&|<>()]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
}

function buildLaunchCommand({ profile, cliSessionId }, bin, binArgs = []) {
  const parts = [shellQuote(bin), ...binArgs.map(shellQuote)]
  if (typeof profile === 'string' && profile.trim() !== '' && profile.trim() !== 'default') {
    parts.push('-p', shellQuote(profile.trim()))
  }
  parts.push('--tui', '--resume', shellQuote(cliSessionId))
  return parts.join(' ')
}

function interactiveResult(name, detail, maxOutput = DEFAULT_MAX_COMMAND_TEXT) {
  const screen = cleanTerminalText(detail)
  if (screen !== '') {
    return {
      text: boundCommandText(`/${name} needs input:\n${screen}\n\nOpen in CLI to answer.`, maxOutput),
      needsInput: true,
      status: 'completed',
    }
  }
  return {
    text: `/${name} opens a Hermes picker or dialog. Open in CLI to use it.`,
    needsInput: true,
    status: 'completed',
  }
}

function catalogStateFrom(value) {
  if (value === undefined || value === null) return createHermesCatalogState(DEFAULT_REGISTRY_FILE)
  if (typeof value.assertRunnable === 'function' && typeof value.resolve === 'function') return value
  return createHermesCatalogState(value)
}

/** Accept either a transport object `{ run }` or a bare `run` function. */
function normalizeHeadlessTransport(value) {
  if (typeof value === 'function') return { run: value }
  if (value !== null && typeof value === 'object' && typeof value.run === 'function') return value
  return undefined
}

/**
 * Build the Hermes `ProviderBridge` command executor.
 *
 * External state is injected: the C3 session map, the headless transport, the
 * PTY runner and the catalog. A bare instance cannot run commands (the session
 * mapping would be lost), so the host must construct one.
 *
 * @param {object} [options]
 * @param {object} [options.sessions] C3 `SessionMap` (`get`/`set`).
 * @param {object} [options.sessionMap] Alias for `sessions`.
 * @param {boolean} [options.allowMemorySessions] Use an in-memory map (tests).
 * @param {object | Array<object>} [options.catalog] Catalog snapshot/state.
 * @param {object} [options.catalogState] Alias for `catalog`.
 * @param {object} [options.headless] Headless transport (`run(spec)` or a `run` function).
 * @param {Function} [options.runHeadless] Alias for `headless`.
 * @param {object} [options.pty] TUI-aware PTY runner (`run(agent, spec)`, `tui: true`).
 * @param {object} [options.ptyRunner] Alias for `pty`.
 * @param {boolean} [options.managedPty] Host opt-in: the runner proved it applies
 *   an account env/argv delta (`accountScoped`/`runWithContext`). Without it a
 *   managed PTY command fails closed with `NOT_SUPPORTED`.
 * @param {Function} [options.spawn] child_process.spawn-compatible spawner for the default headless runner.
 * @param {Function} [options.killTree] Process-tree killer for the default headless runner.
 * @param {string[]} [options.binArgs] Interpreter/shim arguments for the Hermes binary.
 * @param {boolean | Function} [options.hasProviderConfigured] Optional explicit
 *   setup check; when omitted the first-run guard's output is translated.
 * @param {string} [options.profile] Default Hermes profile.
 * @param {string | Function} [options.cwd] Per-run cwd or resolver.
 * @param {string} [options.terminalType] Required PTY backend type; no platform guess.
 * @param {string} [options.bin] Hermes executable (also used in the TUI launch).
 * @param {number} [options.timeoutMs] Headless command deadline.
 * @param {number} [options.ptyTimeoutMs] PTY command deadline.
 * @param {number} [options.maxOutput] Returned text bound.
 * @param {() => number} [options.now] Clock for session refs.
 * @param {NodeJS.ProcessEnv} [options.env] Environment for Hermes.
 */
export function createHermesBridge(options = {}) {
  const provider = HERMES_PROVIDER
  const now = typeof options.now === 'function' ? options.now : Date.now
  const maxOutput = Number.isFinite(options.maxOutput) ? options.maxOutput : DEFAULT_MAX_COMMAND_TEXT
  const timeoutMs = options.timeoutMs ?? options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const ptyTimeoutMs = options.ptyTimeoutMs ?? timeoutMs
  const env = options.env ?? process.env
  const profileOption = firstString(options.profile)
  const homeOption = firstString(options.home)
  const resolveLaunch = options.resolveLaunch
  const cwdOption = options.cwd
  const terminalType = firstString(options.terminalType)
  const bin = firstString(options.bin) || defaultHermesBinary(env)
  const binArgs = options.binArgs ?? []
  if (!Array.isArray(binArgs) || binArgs.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('Hermes command bridge: binArgs must be an array of strings')
  }

  const sessions = options.sessions
    ?? options.sessionMap
    ?? (options.allowMemorySessions === true ? createMemorySessionMap() : undefined)
  if (!sessions || typeof sessions.get !== 'function' || typeof sessions.set !== 'function') {
    throw new TypeError(
      'Hermes command bridge requires the C3 sessions map (createSessionMap) so CLI ids and '
      + 'cwds persist; pass options.sessions. Set allowMemorySessions: true only in tests.',
    )
  }

  const baseState = catalogStateFrom(options.catalogState ?? options.catalog)
  if (typeof baseState.assertRunnable !== 'function') {
    throw new TypeError('Hermes command bridge: the catalog state must expose assertRunnable()')
  }

  const injectedHeadless = options.headless ?? options.runHeadless
  let headless
  if (injectedHeadless !== undefined) {
    headless = normalizeHeadlessTransport(injectedHeadless)
    if (headless === undefined) {
      throw new TypeError('Hermes command bridge: options.headless must be run(spec) or { run(spec) }')
    }
  } else {
    headless = {
      run: createHermesHeadlessRunner({
        bin,
        binArgs,
        timeoutMs,
        spawn: options.spawn ?? spawn,
        killTree: options.killTree ?? defaultKillTree,
      }),
    }
  }

  const pty = options.pty ?? options.ptyRunner
  if (pty !== undefined && (pty === null || typeof pty.run !== 'function')) {
    throw new TypeError('Hermes command bridge: options.pty must provide run(agent, spec)')
  }

  const hasProviderConfigured = options.hasProviderConfigured
  const locks = new Map()

  /**
   * H3's own serialization guard. It is deliberately NOT the host's
   * `withSessionLock`: C7 holds that lock around ensureSession + runCommand, so
   * taking it again here would deadlock a non-reentrant lock. C7 owns the
   * turn/command lock; this chain only orders direct calls into one bridge.
   */
  function serialize(dshSessionId, task) {
    const previous = locks.get(dshSessionId) ?? Promise.resolve()
    const run = previous.then(task)
    const tail = run.then(() => undefined, () => undefined)
    locks.set(dshSessionId, tail)
    tail.then(() => {
      if (locks.get(dshSessionId) === tail) locks.delete(dshSessionId)
    })
    return run
  }

  async function assertProviderConfigured(profile, cwd) {
    if (hasProviderConfigured === undefined) return
    const configured = typeof hasProviderConfigured === 'function'
      ? await hasProviderConfigured({ profile, cwd })
      : hasProviderConfigured
    if (configured === false) throw setupGuardError(profile)
  }

  function configuredState(input) {
    if (input?.catalogState) return catalogStateFrom(input.catalogState)
    if (input?.catalog !== undefined) return catalogStateFrom(input.catalog)
    return baseState
  }

  function resolveProfile(input, existing, launch) {
    if (launch?.mode === 'managed') {
      return launchProfile(launch, undefined) || 'default'
    }
    return firstString(input?.profile, existing?.profile, profileOption) || 'default'
  }

  function normalizeProvider(value) {
    const selected = firstString(value) || provider
    if (selected !== provider) {
      throw new Error(`Hermes command bridge cannot run provider "${selected}"`)
    }
    return selected
  }

  function resolveCwd(input, existing) {
    const configured = typeof cwdOption === 'function'
      ? cwdOption({ agent: input?.agent, ref: existing })
      : cwdOption
    // A mapped session is bound to the cwd it was created in; the caller's path
    // is only used for a new session.
    return firstString(
      existing?.cwd,
      input?.cwd,
      configured,
      agentCwd(input?.agent),
    ) || process.cwd()
  }

  async function persist(ref, sessionId, launch) {
    const next = {
      ...ref,
      dshSessionId: ref.dshSessionId,
      provider,
      cliSessionId: sessionId,
      profile: ref.profile,
      cwd: ref.cwd,
      replayThroughSeq: Number.isFinite(ref.replayThroughSeq) ? ref.replayThroughSeq : -1,
      updatedAt: now(),
    }
    const identity = bindingIdentity(launch)
    // A managed identity is persisted at the same commit point as the CLI id;
    // its conflict must surface, not degrade to a warning.
    if (identity) {
      if (typeof sessions.commit === 'function') {
        await sessions.commit(next, { accountBinding: identity })
        return { ref: { ...next, accountBinding: identity } }
      }
      sessions.set({ ...next, accountBinding: identity })
      return { ref: { ...next, accountBinding: identity } }
    }
    try {
      sessions.set(next)
      return { ref: next }
    } catch (error) {
      return { ref: next, warning: `Hermes session mapping was not updated: ${errorText(error)}` }
    }
  }

  async function runProcess(args, { cwd, signal, deadline, environment }) {
    try {
      return await headless.run({ args, cwd, env: environment ?? env, signal, timeoutMs: deadline })
    } catch (error) {
      if (signal?.aborted === true) {
        return { code: null, stdout: '', stderr: '', aborted: true }
      }
      throw error
    }
  }

  function guardCheck(proc, profile) {
    const combined = `${proc?.stdout || ''}\n${proc?.stderr || ''}`
    if (SETUP_GUARD.test(combined)) throw setupGuardError(profile)
    return combined
  }

  function assertHeadlessSuccess(proc, name, combined, parsed = parseHermesStreamJson(proc?.stdout)) {
    // A refusal is exec-output wording. A model reply that merely mentions the
    // phrase must not be mistaken for one.
    const refusal = parsed.text === '' ? combined.match(UNKNOWN_COMMAND) : null
    if (refusal) {
      throw new Error(
        `Hermes refused "/${name}": it is not runnable on this local session. `
        + 'Open the CLI to run it; do not resend it as a prompt.',
      )
    }
    if (parsed.result && typeof parsed.result.error === 'string' && parsed.result.error !== '') {
      throw new Error(`Hermes command "/${name}" failed: ${detailText(parsed.result.error)}`)
    }
    const exitCode = Number.isFinite(parsed.result?.exit_code)
      ? parsed.result.exit_code
      : Number.isFinite(proc?.code) ? proc.code : 0
    if (exitCode !== 0) {
      const detail = detailText(proc?.stderr)
      const suffix = detail === '' ? '' : `: ${detail}`
      throw new Error(`Hermes command "/${name}" failed (exit ${exitCode})${suffix}`)
    }
    return parsed
  }

  async function createSessionWithHeadless({ profile, cwd, signal, launch }) {
    const args = buildHermesHeadlessArgs({
      name: 'version',
      rawInput: '',
      profile,
      prefix: launch?.argsPrefix ?? [],
    })
    const proc = await runProcess(args, {
      cwd,
      signal,
      deadline: timeoutMs,
      environment: envForLaunch(launch, env, homeOption),
    })
    const combined = guardCheck(proc, profile)
    const parsed = parseHermesStreamJson(proc?.stdout)
    if (proc?.timedOut === true && parsed.result === undefined) {
      throw new Error(`Hermes session creation for profile "${profile}" timed out after ${timeoutMs}ms`)
    }
    if (proc?.aborted === true || signal?.aborted === true) throw runAbortError(signal)
    const checked = assertHeadlessSuccess(proc, 'version', combined, parsed)
    const sessionId = checked.sessionId || stderrSessionId(proc?.stderr)
    if (sessionId === undefined) {
      throw new Error(
        'Hermes did not report a session id while creating a session; '
        + 'the stream-json result event is required to resume it',
      )
    }
    return sessionId
  }

  /**
   * The durable four-field identity a managed operation persists. Accepts the
   * resolver's `resolved` snapshot (attached by `normalizeLaunchResult`) or the
   * LaunchContext's trusted fields.
   */
  function bindingIdentity(launch) {
    const source = launch?.resolved ?? launch
    if (!source || source.mode === 'legacy' || source.kind === 'legacy' || source.kind === 'conflict') {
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

  async function persistRef(ref, launch) {
    const identity = bindingIdentity(launch)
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

  async function ensureSessionInternal(input, launch) {
    const dshSessionId = resolveDshSessionId(input)
    const existing = sessions.get(dshSessionId, provider)
    const profile = resolveProfile(input, existing, launch)
    const cwd = resolveCwd(input, existing)
    await assertProviderConfigured(profile, cwd)

    if (existing && typeof existing.cliSessionId === 'string' && existing.cliSessionId !== '') {
      const identity = bindingIdentity(launch)
      const existingProfile = profileValue(existing.profile)
      if (existingProfile !== undefined && existingProfile !== profile) {
        throw new Error(
          `Hermes session ${existing.cliSessionId} belongs to profile "${existingProfile}", not "${profile}"; start a new conversation`,
        )
      }
      // A pre-accounts ref carries no profile. A managed launch may never
      // consume and rebrand it (contract D.4); only the legacy path may resume
      // it under the route/default profile it was created with.
      if (existingProfile === undefined && launch?.mode === 'managed') {
        throw new Error(
          `Hermes session ${existing.cliSessionId} has no profile and cannot be resumed `
          + `under managed profile "${profile}"; start a new conversation`,
        )
      }
      // Defence in depth: a managed ref must carry exactly this identity. An
      // older managed ref without a persisted binding is not adopted.
      if (identity && !sameBinding(existing.accountBinding, identity)) {
        throw new Error(
          `Hermes session ${existing.cliSessionId} belongs to a different account; `
          + 'start a new conversation',
        )
      }
      const refreshed = {
        ...existing,
        profile,
        cwd,
        updatedAt: now(),
      }
      try {
        sessions.set(refreshed)
      } catch {
        // The mapped id is still usable; a failed refresh must not block a
        // command whose session already exists.
      }
      return { ...refreshed }
    }

    if (input.create === false) {
      // The command itself will create the session and report its id; a
      // placeholder ref is deliberately not persisted.
      return {
        dshSessionId,
        provider,
        cliSessionId: '',
        profile,
        cwd,
        replayThroughSeq: -1,
        updatedAt: 0,
      }
    }

    const cliSessionId = await createSessionWithHeadless({
      profile,
      cwd,
      signal: input.signal,
      launch,
    })
    const ref = {
      dshSessionId,
      provider,
      cliSessionId,
      profile,
      cwd,
      replayThroughSeq: -1,
      updatedAt: now(),
    }
    await persistRef(ref, launch)
    return { ...ref, ...(bindingIdentity(launch) ? { accountBinding: bindingIdentity(launch) } : {}) }
  }

  async function ensureSession(input = {}) {
    normalizeProvider(input.provider)
    const dshSessionId = resolveDshSessionId(input)
    // Lazy by default: the next headless command creates the session and
    // reports its id, so the first command pays one cold start, not two. A
    // caller that needs an id before dispatch (the PTY path) passes
    // `create: true`.
    return serialize(dshSessionId, () => ensureSessionInternal({
      ...input,
      create: input.create === true,
    }))
  }

  /**
   * Catalog/capability preflight for the handler. Resolves the command from the
   * configured catalog and checks only the runner capability: no headless
   * spawn, session creation, or mapping write.
   */
  async function preflightCommand(input = {}) {
    normalizeProvider(input.provider)
    const state = configuredState(input)
    if (typeof state.assertRunnable !== 'function') {
      throw new TypeError('Hermes command bridge: the catalog state must expose assertRunnable()')
    }
    const invocation = parseInvocation(input.command, input.rawInput)
    if (invocation.name === '') {
      throw new Error('Hermes command bridge: a command name is required')
    }
    const entry = state.assertRunnable(invocation.name)
    // `driver` is the routing authority: `history` is protocol-classified but
    // PTY-driven, so an `execution` check would miss it.
    if (entry.driver === 'pty') assertPtyRunner(entry)
  }

  async function runHeadlessCommand({ entry, rawInput, agent, signal, ref, launch }) {
    const args = buildHermesHeadlessArgs({
      name: entry.name,
      rawInput,
      resumeId: ref.cliSessionId,
      profile: ref.profile,
      prefix: launch?.argsPrefix ?? [],
    })
    const proc = await runProcess(args, {
      cwd: ref.cwd,
      signal,
      deadline: timeoutMs,
      environment: envForLaunch(launch, env, homeOption),
    })
    const combined = guardCheck(proc, ref.profile)
    const parsed = parseHermesStreamJson(proc?.stdout)

    if (proc?.timedOut === true && parsed.result === undefined) {
      const text = boundCommandText(parsed.text || parsed.result?.text || '', maxOutput)
      return { text, needsInput: false, status: 'timeout' }
    }
    if (proc?.aborted === true || signal?.aborted === true) {
      const text = boundCommandText(parsed.text || parsed.result?.text || '', maxOutput)
      return { text, needsInput: false, status: 'cancelled' }
    }

    assertHeadlessSuccess(proc, entry.name, combined, parsed)

    const sessionId = parsed.sessionId || stderrSessionId(proc?.stderr) || ref.cliSessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error(
        `Hermes command "/${entry.name}" returned no session id; the stream-json result event is required`,
      )
    }

    const modelTurn = entry.sendsPrompt === true
      || entry.modelCalling === true
      || parsed.text !== ''
      || parsed.result?.replay_gap === true

    const output = modelTurn
      ? (parsed.result?.replay_gap === true
        ? parsed.result?.text
        : parsed.text || parsed.result?.text)
      : parsed.result?.text || parsed.text

    const persisted = await persist({ ...ref, cliSessionId: sessionId }, sessionId, launch)
    const result = {
      text: boundCommandText(output || '', maxOutput),
      needsInput: false,
      status: 'completed',
      sessionId,
      command: entry.name,
      profile: ref.profile,
    }

    // `compress` is an LLM summarization call, not a conversation turn
    // (authority §10 / corrected probe §5.3), but it still spends tokens and
    // must be budgeted like a model run. `sendsPrompt`/streamed text marks a
    // real turn; `spendsTokens` marks the summarization case.
    if (modelTurn || entry.spendsTokens === true) {
      const tokens = normalizeTokens(parsed.result?.tokens)
      result.tokens = tokens
      result.totalTokens = tokens.total
      if (modelTurn) result.modelTurn = true
      if (entry.spendsTokens === true) result.spendsTokens = true
    }
    if (persisted.warning !== undefined) result.warning = persisted.warning
    return result
  }

  /**
   * Catalog/capability gate shared by preflight and direct dispatch. It never
   * spawns, writes, or creates a session: it only proves this command can be
   * typed into a TUI-aware runner.
   */
  function assertPtyRunner(entry) {
    if (!isTuiAwarePty(pty)) {
      throw new Error(
        `Hermes command "/${entry.name}" needs a TUI-aware PTY runner (pty.tui === true) `
        + 'that launches `hermes --tui --resume <id>`; refusing to type the command into a shell',
      )
    }
    if (terminalType === undefined) {
      throw new Error(
        'Hermes PTY bridge: options.terminalType is required; it is never guessed from the platform',
      )
    }
  }

  /**
   * A managed launch owns a profile/root pair that the shipping terminal
   * contract cannot apply. Refuse it unless the injected runner proves an
   * account env/argv transport; this mirrors the Codex/Grok PTY boundary.
   */
  function assertPtySupportsLaunch(launch, entry) {
    if (launch?.mode !== 'managed') return
    const capable = options.managedPty === true &&
      (pty?.accountScoped === true || typeof pty?.runWithContext === 'function')
    if (capable) return
    const error = new Error(
      `Hermes command "/${entry.name}" needs a TUI-aware PTY runner with a verified `
      + 'managed-account env/argv contract; managed PTY is not supported',
    )
    error.code = 'NOT_SUPPORTED'
    throw error
  }

  async function runPtyCommand({ entry, rawInput, agent, signal, ref, launch }) {
    assertPtyRunner(entry)
    assertPtySupportsLaunch(launch, entry)
    const text = buildQuery(entry.name, rawInput)
    const outcome = await pty.run(agent, {
      type: terminalType,
      cwd: ref.cwd,
      launch: buildLaunchCommand(ref, bin, binArgs),
      text,
      submit: true,
      signal,
      timeoutMs: ptyTimeoutMs,
      // Only a runner that proved it applies an account env receives one; a
      // managed launch without that proof was refused above.
      ...(launch?.mode === 'managed'
        ? { env: envForLaunch(launch, env, homeOption) }
        : {}),
    })

    const screen = cleanTerminalText(outcome?.text)
    if (outcome?.needsInput === true) return interactiveResult(entry.name, screen, maxOutput)
    return {
      text: boundCommandText(screen, maxOutput),
      needsInput: false,
      status: outcome?.status ?? 'completed',
      sessionId: ref.cliSessionId,
      command: entry.name,
      profile: ref.profile,
    }
  }

  async function runCommand(input = {}) {
    normalizeProvider(input.provider)
    const state = configuredState(input)
    if (typeof state.assertRunnable !== 'function') {
      throw new TypeError('Hermes command bridge: the catalog state must expose assertRunnable()')
    }

    const invocation = parseInvocation(input.command, input.rawInput)
    if (invocation.name === '') {
      throw new Error('Hermes command bridge: a command name is required')
    }

    // Fail closed before any process or session: an unknown or messaging-only
    // name must never become a model prompt.
    const entry = state.assertRunnable(invocation.name)

    // Pickers and editors cannot be relayed. Do not open a session or spawn.
    if (entry.driver === 'interactive') return interactiveResult(entry.name, '', maxOutput)
    if (entry.driver === 'pty') assertPtyRunner(entry)

    const dshSessionId = resolveDshSessionId(input)
    // Per-operation, never a factory-captured env: a selection change must be
    // visible to the next command on this same bridge instance.
    const launch = await resolveOperationLaunch(resolveLaunch, {
      provider: input.provider ?? provider,
      dshSessionId,
      agent: input.agent,
      signal: input.signal,
    })
    // Refuse a managed PTY before the headless session bootstrap or any spawn.
    if (entry.driver === 'pty') assertPtySupportsLaunch(launch, entry)
    return serialize(dshSessionId, async () => {
      const ref = await ensureSessionInternal({
        provider: input.provider ?? provider,
        agent: input.agent,
        signal: input.signal,
        dshSessionId,
        cwd: input.cwd,
        profile: input.profile,
        // PTY commands must resume a real id; headless commands can create the
        // session themselves and report it in their own result event.
        create: entry.driver === 'pty',
      }, launch)

      if (entry.driver === 'pty') {
        return runPtyCommand({
          entry,
          rawInput: invocation.rawInput,
          agent: input.agent,
          signal: input.signal,
          ref,
          launch,
        })
      }
      return runHeadlessCommand({
        entry,
        rawInput: invocation.rawInput,
        agent: input.agent,
        signal: input.signal,
        ref,
        launch,
      })
    })
  }

  return {
    provider,
    catalogScope,
    catalogKey,
    loadCatalog: options.loadCatalog ?? loadCatalog,
    runCommand,
    ensureSession,
    preflightCommand,
    refreshCatalog(update) {
      if (typeof baseState.refreshFromUpdate !== 'function') {
        throw new Error('Hermes command bridge: the injected catalog state cannot refresh')
      }
      return baseState.refreshFromUpdate(update)
    },
  }
}

const wrapperBridges = new WeakMap()
const WRAPPER_BRIDGE_LIMIT = 8

const WRAPPER_OPTION_KEYS = [
  'allowMemorySessions',
  'bin',
  'binArgs',
  'catalog',
  'catalogState',
  'commandTimeoutMs',
  'cwd',
  'env',
  'hasProviderConfigured',
  'headless',
  'home',
  'killTree',
  'loadCatalog',
  'maxOutput',
  'now',
  'profile',
  'pty',
  'ptyRunner',
  'ptyTimeoutMs',
  'resolveLaunch',
  'runHeadless',
  'spawn',
  'terminalType',
  'timeoutMs',
]

/**
 * Resolve a bridge for the top-level `runCommand` / `ensureSession` wrappers.
 *
 * A wrapper call must supply either `input.bridge` (an already configured
 * bridge) or `input.sessions` (the C3 map) plus transport options. Bridges are
 * cached per map **and per transport-option identity**, so a later call with a
 * different headless/PTY transport cannot silently reuse the earlier bridge.
 */
function sameWrapperOption(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  }
  return Object.is(a, b)
}

function sameWrapperSignature(a, b) {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index][0] !== b[index][0] || !sameWrapperOption(a[index][1], b[index][1])) return false
  }
  return true
}

function bridgeForInvocation(input = {}) {
  if (input.bridge !== undefined) {
    const bridge = input.bridge
    if (bridge === null || typeof bridge !== 'object'
      || typeof bridge.ensureSession !== 'function'
      || typeof bridge.runCommand !== 'function') {
      throw new TypeError('Hermes command bridge: input.bridge must expose ensureSession() and runCommand()')
    }
    return bridge
  }

  const sessions = input.sessions ?? input.sessionMap
  if (!sessions || typeof sessions.get !== 'function' || typeof sessions.set !== 'function') {
    throw new TypeError(
      'Hermes command bridge: pass input.sessions (the C3 map) or input.bridge '
      + 'when calling the top-level runCommand / ensureSession wrappers',
    )
  }

  const signature = WRAPPER_OPTION_KEYS.map((key) => [key, input[key]])
  let bridges = wrapperBridges.get(sessions)
  if (bridges === undefined) {
    bridges = []
    wrapperBridges.set(sessions, bridges)
  }
  const cached = bridges.find((entry) => sameWrapperSignature(entry.signature, signature))
  if (cached !== undefined) return cached.bridge

  const options = { sessions }
  for (const key of WRAPPER_OPTION_KEYS) {
    if (input[key] !== undefined) options[key] = input[key]
  }
  const bridge = createHermesBridge(options)
  bridges.push({ signature, bridge })
  if (bridges.length > WRAPPER_BRIDGE_LIMIT) bridges.shift()
  return bridge
}

/**
 * `ProviderBridge.ensureSession` with an explicitly configured bridge or C3
 * map. Unlike a bare default instance, this cannot silently lose the mapping.
 */
export async function ensureSession(input) {
  return bridgeForInvocation(input).ensureSession(input)
}

/** `ProviderBridge.runCommand` with an explicitly configured bridge or C3 map. */
export async function runCommand(input) {
  return bridgeForInvocation(input).runCommand(input)
}
