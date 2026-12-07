/**
 * OMP command catalog loader.
 *
 * OMP exposes its slash-command catalog over RPC mode. Spawning
 * `omp --mode rpc --no-session` and sending
 * `{"type":"get_available_commands","id":"catalog"}` yields the full catalog
 * twice: as an unsolicited `available_commands_update` event and as the
 * correlated `response`. Either is accepted here.
 *
 * The process is always killed as a tree in `finally`. The loader itself has
 * no cache; the bridge caches the result (see catalog-cache.js) and calls this
 * on a miss.
 *
 * Everything except `loadCatalog`'s process I/O is pure and exported for unit
 * tests, so no test ever has to launch the real CLI.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyAccountLaunch } from '../../accounts/launch.js'
import { ompSessionDirectory } from './omp-session.js'

export const OMP_PROVIDER = 'omp'
const OMP_CATALOG_ID = 'catalog'
const OMP_RUN_ID = 'run'
export const DEFAULT_TIMEOUT_MS = 20_000
const DEFAULT_RUN_TIMEOUT_MS = 120_000
const DEFAULT_TURN_TIMEOUT_MS = 30_000
const DEFAULT_CATALOG_TTL_MS = 300_000
export const DEFAULT_MAX_OUTPUT = 12_000

/**
 * The authoritative builtin interactive set. Every other catalog builtin is
 * `protocol`: OMP runs it locally through `prompt` with `/command`.
 */
const BUILTIN_INTERACTIVE_COMMANDS = new Set(['share', 'stats', 'trace'])

const SOURCE_MAP = {
  builtin: 'builtin',
  custom: 'custom',
  extension: 'plugin',
  file: 'file',
  plugin: 'plugin',
  skill: 'skill',
}

const WINDOWS_ABSOLUTE = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]*/g
const WINDOWS_UNC = /\\\\[^\s"'<>|]+/g
const POSIX_ABSOLUTE = /(^|[\s("'`=:,\[])\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]*/g

/**
 * Replace anything that looks like a local absolute path with `<path>`.
 * The catalog is not expected to contain paths, so this is defensive only.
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
 * Map an OMP `source` onto the bridge source enum.
 *
 * @param {unknown} source
 * @returns {'builtin' | 'plugin' | 'skill' | 'custom' | 'file'}
 */
export function mapSource(source) {
  const key = typeof source === 'string' ? source.trim().toLowerCase() : ''
  return SOURCE_MAP[key] || 'plugin'
}

function commandName(value) {
  return typeof value === 'string' ? value.trim().replace(/^\/+/, '') : ''
}

/**
 * Classify how the bridge should execute a catalog entry.
 *
 * The authoritative split for the 50 builtins is 47 `protocol`, 3
 * `interactive` (`trace`, `share`, `stats`), and 0 `pty`. Everything in the
 * catalog reaches OMP over the protocol path; `interactive` only marks the
 * browser/dashboard UI risk. Catalog-absent TUI names are not classified here
 * and must never be inferred from the catalog.
 *
 * @param {{ name?: unknown, source?: unknown }} command
 * @returns {'protocol' | 'interactive'}
 */
export function classifyExecution(command) {
  const name = commandName(command?.name)
  if (mapSource(command?.source) === 'builtin' && BUILTIN_INTERACTIVE_COMMANDS.has(name)) {
    return 'interactive'
  }
  return 'protocol'
}

function extractCommandList(payload) {
  if (Array.isArray(payload)) return payload
  if (!payload || typeof payload !== 'object') return null
  if (Array.isArray(payload.commands)) return payload.commands
  if (Array.isArray(payload.data?.commands)) return payload.data.commands
  if (Array.isArray(payload.data)) return payload.data
  return null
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

function normalizeCommand(entry, index) {
  if (!entry || typeof entry !== 'object') {
    throw new TypeError(`OMP catalog entry at index ${index} is not an object`)
  }
  const name = commandName(entry.name)
  if (!name) {
    throw new TypeError(`OMP catalog entry at index ${index} has no usable name`)
  }

  const command = {
    name,
    description: redactPaths(entry.description),
    source: mapSource(entry.source),
    execution: classifyExecution({ ...entry, name }),
  }

  if (Array.isArray(entry.aliases)) {
    const aliases = entry.aliases
      .filter((alias) => typeof alias === 'string' && alias.trim().length > 0)
      .map((alias) => alias.trim())
    if (aliases.length > 0) command.aliases = aliases
  }

  if (typeof entry.input?.hint === 'string' && entry.input.hint.length > 0) {
    command.inputHint = redactPaths(entry.input.hint)
  }

  if (Array.isArray(entry.subcommands) && entry.subcommands.length > 0) {
    const subcommands = entry.subcommands
      .map(normalizeSubcommand)
      .filter(Boolean)
    if (subcommands.length > 0) command.subcommands = subcommands
  }

  return command
}

/**
 * Pure mapping from an RPC payload (or the committed fixture) to `CliCommand[]`.
 *
 * Accepted shapes: a bare array, `{ commands }`, an RPC `response` with
 * `data.commands`, or an `available_commands_update` event with
 * `data.commands`. User-sourced commands are never filtered out.
 *
 * @param {unknown} payload
 * @returns {Array<object>}
 */
export function parseCatalog(payload) {
  const entries = extractCommandList(payload)
  if (!Array.isArray(entries)) {
    throw new TypeError('OMP catalog payload does not contain a commands array')
  }
  return entries.map(normalizeCommand)
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function versionFromMessage(message) {
  return firstString(
    message?.version,
    message?.ompVersion,
    message?.data?.version,
    message?.data?.ompVersion,
    message?.data?.catalog?.version,
  )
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
  const error = new Error(reason === undefined ? 'OMP catalog load aborted' : String(reason))
  error.name = 'AbortError'
  return error
}

function defaultOmpBinary() {
  if (process.env.OMP_BIN) return process.env.OMP_BIN
  if (process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, 'omp', 'omp.exe')
  return 'omp'
}

/**
 * OMP's RPC `ready`/catalog messages do not carry the CLI version. Read it
 * best-effort from `omp --version`; the probe uses the same source.
 */
function readOmpVersion(bin) {
  try {
    const result = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
    })
    const match = String(result.stdout || result.stderr || '').match(/v?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/)
    return match ? match[1] : undefined
  } catch {
    return undefined
  }
}

/**
 * Kill an OMP child and its descendants. Synchronous so `finally` can be sure
 * the tree is gone before the loader settles.
 */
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

function invocationSignal(providerOrSignal, maybeSignal) {
  if (providerOrSignal === undefined || typeof providerOrSignal === 'string') return maybeSignal
  return providerOrSignal
}

/** A launch profile is a single CLI argument, never a flag. */
function profileValue(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

/**
 * OMP's global `--profile` precedes the mode/verb. It is emitted exactly once;
 * callers must not also pass a route profile through the spawn wrapper.
 */
function ompRpcArgs({ profile, sessionDir, resume, noSession = false } = {}) {
  const args = []
  const selected = profileValue(profile)
  if (selected) args.push('--profile', selected)
  args.push('--mode', 'rpc')
  if (noSession || !sessionDir || !resume) args.push('--no-session')
  else args.push('--session-dir', sessionDir, '--resume', resume)
  return args
}

function normalizeLaunchResult(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') {
    throw new TypeError('OMP command bridge: resolveLaunch must return a launch context')
  }
  const context = value.context && typeof value.context === 'object' ? value.context : value
  if (context.mode !== 'legacy' && context.mode !== 'managed') {
    throw new TypeError('OMP command bridge: resolveLaunch returned an invalid launch context')
  }
  return context
}

/**
 * Resolve the per-operation launch. This is deliberately a function, not a
 * captured env: a bridge instance outlives a selection change.
 */
async function resolveOperationLaunch(resolveLaunch, input) {
  if (typeof resolveLaunch !== 'function') return undefined
  return normalizeLaunchResult(await resolveLaunch(input))
}

function launchProfile(context, fallback) {
  if (context?.mode === 'managed') return profileValue(context.effectiveProfile)
  return profileValue(fallback)
}

/** Apply one context to argv/env without mutating the captured base values. */
function applyLaunch(context, args, env) {
  if (!context) return { args, env }
  const applied = applyAccountLaunch(undefined, args, { env }, context)
  return { args: applied.args, env: applied.options.env }
}

/**
 * Build a catalog loader with injectable process I/O for tests.
 *
 * @param {object} [options]
 * @param {Function} [options.spawn] child_process.spawn-compatible function.
 * @param {Function} [options.killTree] Called with the child in `finally`.
 * @param {string} [options.bin] OMP executable.
 * @param {string} [options.profile] Managed OMP profile prefix.
 * @param {number} [options.timeoutMs] RPC timeout.
 * @param {() => number} [options.now] Clock for `fetchedAt`.
 * @param {() => string | undefined} [options.readVersion] Best-effort CLI version.
 *   Defaults to no probe so injected fakes never launch a real binary.
 * @param {string} [options.cwd] Working directory for the RPC process.
 * @param {NodeJS.ProcessEnv} [options.env] Environment for the RPC process.
 */
export function createOmpCatalogLoader({
  spawn: spawnProcess = spawn,
  killTree = defaultKillTree,
  bin = defaultOmpBinary(),
  profile,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = Date.now,
  readVersion = () => undefined,
  cwd = tmpdir(),
  env = process.env,
} = {}) {
  const catalogArgs = ompRpcArgs({ profile, noSession: true })
  return async function ompLoadCatalog(providerOrSignal, maybeSignal) {
    const signal = invocationSignal(providerOrSignal, maybeSignal)
    if (signal?.aborted) throw abortError(signal)

    let child
    let timer
    let onAbort

    try {
      child = spawnProcess(bin, catalogArgs, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        // A POSIX process group lets the default kill reach descendants.
        detached: process.platform !== 'win32',
      })
      if (!child || typeof child.on !== 'function' || !child.stdout || !child.stdin) {
        throw new Error('OMP RPC spawner did not return a child process with stdio')
      }

      const catalog = await new Promise((resolve, reject) => {
        let settled = false
        let buffer = ''
        let stderr = ''
        let version

        const finish = (error, value) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          if (error) reject(error)
          else resolve(value)
        }

        const accept = (message) => {
          let commands
          try {
            commands = parseCatalog(message)
          } catch (error) {
            finish(error)
            return true
          }
          if (commands.length === 0) return false
          version = versionFromMessage(message) || version
          if (version === undefined && typeof readVersion === 'function') {
            try {
              const detected = readVersion()
              if (typeof detected === 'string' && detected.trim().length > 0) {
                version = detected.trim()
              }
            } catch {
              // Version is optional; a probe failure must not fail the catalog.
            }
          }
          const result = {
            provider: OMP_PROVIDER,
            commands,
            fetchedAt: now(),
          }
          if (version !== undefined) result.version = version
          finish(null, result)
          return true
        }

        const handle = (message) => {
          if (!message || typeof message !== 'object') return
          if (message.type === 'ready') {
            version = versionFromMessage(message) || version
            return
          }
          if (message.type === 'available_commands_update') {
            accept(message)
            return
          }
          if (message.type === 'response' && message.id === OMP_CATALOG_ID) {
            if (message.success === false) {
              finish(new Error(`omp RPC get_available_commands failed: ${errorText(message.error)}`))
              return
            }
            if (!accept(message)) {
              finish(new Error('omp RPC get_available_commands returned no commands'))
            }
          }
        }

        child.stdout.setEncoding?.('utf8')
        child.stderr?.setEncoding?.('utf8')

        // A child can exit between spawn and the request drain. Without these
        // listeners an async EPIPE on any pipe would be an unhandled EventEmitter
        // error and could take down the host.
        const pipeError = (stream) => (error) => {
          finish(new Error(`omp RPC ${stream} pipe error: ${errorText(error)}`))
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
          finish(new Error(`failed to start omp RPC: ${errorText(error)}`))
        })

        child.on('close', (code, closeSignal) => {
          if (settled) return
          const reason = code ?? closeSignal ?? 'unknown'
          const detail = stderr.trim() ? `: ${stderr.trim()}` : ''
          finish(new Error(`omp RPC exited before returning the command catalog (exit ${reason})${detail}`))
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
          finish(new Error(`omp RPC catalog request timed out after ${timeoutMs}ms`))
        }, timeoutMs)

        if (settled) return
        try {
          child.stdin.write(`${JSON.stringify({ type: 'get_available_commands', id: OMP_CATALOG_ID })}\n`)
        } catch (error) {
          finish(new Error(`failed to write omp RPC catalog request: ${errorText(error)}`))
        }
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
 * Load the OMP command catalog over RPC.
 *
 * Accepts both `loadCatalog(signal)` (the OMP bridge shape) and
 * `loadCatalog(provider, signal)` (the `ProviderBridge`/cache loader shape).
 *
 * @param {AbortSignal | string} [providerOrSignal]
 * @param {AbortSignal} [maybeSignal]
 * @returns {Promise<{ provider: string, commands: Array<object>, fetchedAt: number, version?: string }>}
 */
export async function loadCatalog(providerOrSignal, maybeSignal) {
  const bin = defaultOmpBinary()
  return createOmpCatalogLoader({
    bin,
    readVersion: () => readOmpVersion(bin),
  })(providerOrSignal, maybeSignal)
}

/* ------------------------------------------------------------------------- *
 * Command execution
 *
 * Builtin slash commands are local handlers: OMP streams their output as
 * `command_output` events and ends them on the correlated `prompt` response
 * with `agentInvoked:false`. The response is the hard stop; a local command
 * never emits `prompt_result`. Anything absent from the live catalog is
 * rejected host-side because OMP turns an unknown slash command into a real,
 * billable model turn (`/help` is the proven example).
 * ------------------------------------------------------------------------- */

const CONTROL_INPUT = /[\u0000-\u001f\u007f-\u009f]/g
const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]/g
const TURN_TERMINATORS = new Set([
  'prompt_result',
  'agent_end',
  'turn_end',
  'turn_complete',
  'session_idle',
])
const INPUT_REQUESTS = new Set(['ask', 'editor', 'select'])
const INTERACTIVE_EXECUTIONS = new Set(['interactive', 'pty'])

/** A command that is absent from the catalog but has a documented RPC path. */
const GOAL_COMMAND = Object.freeze({
  name: 'goal',
  description: 'Read or change goal mode',
  source: 'builtin',
  execution: 'protocol',
})

/**
 * The RPC goal controller accepts exactly these ops (see OMP 19.4.5's
 * `rpc-goal` chunk): `get`, `create`, `resume`, `pause`, `drop`.
 */
const GOAL_SUBCOMMANDS = Object.freeze({
  clear: 'drop',
  drop: 'drop',
  get: 'get',
  pause: 'pause',
  resume: 'resume',
  status: 'get',
})

/** Only a builtin entry may take an OMP-specific RPC shortcut. */
function isBuiltinEntry(entry) {
  return entry?.source === 'builtin'
}

function runAbortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error(reason === undefined ? 'OMP command run aborted' : String(reason))
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw runAbortError(signal)
}

/** Command input is one safe line: no newline can submit a second command. */
function singleLine(value) {
  return String(value ?? '').replace(CONTROL_INPUT, ' ').replace(/\s+/g, ' ').trim()
}

function withoutProviderPrefix(name) {
  const stripped = commandName(name)
  const prefix = `${OMP_PROVIDER}:`
  return stripped.startsWith(prefix) ? commandName(stripped.slice(prefix.length)) : stripped
}

function parseInvocation(command, rawInput) {
  let raw = typeof rawInput === 'string' ? rawInput : ''
  let name =
    typeof command === 'string'
      ? command
      : command && typeof command === 'object'
        ? command.name
        : ''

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

function catalogCommands(payload) {
  if (Array.isArray(payload)) return payload
  if (Array.isArray(payload?.commands)) return payload.commands
  return []
}

function buildCatalogIndex(payload) {
  const list = []
  const byName = new Map()

  for (const entry of catalogCommands(payload)) {
    if (!entry || typeof entry !== 'object') continue
    const name = withoutProviderPrefix(entry.name)
    if (name === '') continue
    const normalized = {
      ...entry,
      name,
      execution: entry.execution ?? classifyExecution(entry),
    }
    list.push(normalized)
    if (!byName.has(name)) byName.set(name, normalized)
    if (Array.isArray(entry.aliases)) {
      for (const alias of entry.aliases) {
        const aliasName = withoutProviderPrefix(alias)
        if (aliasName !== '' && !byName.has(aliasName)) byName.set(aliasName, normalized)
      }
    }
  }

  return { list, byName }
}

function dshSessionIdOf(agent) {
  const candidates = [
    agent?.session?.id,
    agent?.session?.header?.id,
    agent?.session?.sessionId,
    agent?.sessionId,
    agent?.id,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return ''
}

function sessionDirectoryFor(ref, base, profile) {
  if (typeof ref?.sessionDir === 'string' && ref.sessionDir.trim().length > 0) {
    return ref.sessionDir
  }
  if (typeof base === 'function') return base(ref)
  const root =
    typeof base === 'string' && base.trim().length > 0
      ? base
      : join(homedir(), '.dsh', 'llm-cli-sessions')
  return ompSessionDirectory(root, ref.dshSessionId, profile ?? ref?.profile)
}

function agentCwdOf(agent) {
  const candidates = [
    agent?.session?.header?.cwd,
    agent?.session?.cwd,
    agent?.cwd,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate
  }
  return undefined
}

/**
 * Resolve the working directory per run, not at factory construction. A
 * configured string/function wins; otherwise the agent's workspace is used.
 * `process.cwd()` is the last resort so the CLI never starts in a temp dir.
 */
function resolveCwd(configured, { agent, ref }) {
  if (typeof configured === 'function') return configured({ agent, ref })
  if (typeof configured === 'string' && configured.trim().length > 0) return configured
  return agentCwdOf(agent) || process.cwd()
}

function bounded(text, maxOutput) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  return value.length > maxOutput ? value.slice(value.length - maxOutput) : value
}

function formatCount(value) {
  const number = Number(value)
  return Number.isFinite(number) ? String(number) : undefined
}

function renderSessionStats(data, ref) {
  const source =
    data && typeof data === 'object'
      ? data.data && typeof data.data === 'object' && !Array.isArray(data.data)
        ? data.data
        : data
      : {}

  const sessionId = firstString(source.sessionId, source.session?.id, ref?.cliSessionId) || '(unknown)'
  const lines = [`Session: ${sessionId}`]

  const counts = []
  const count = (label, value) => {
    const formatted = formatCount(value)
    if (formatted !== undefined) counts.push(`${label} ${formatted}`)
  }
  count('user', source.userMessages)
  count('assistant', source.assistantMessages)
  count('tool calls', source.toolCalls)
  count('tool results', source.toolResults)
  count('total', source.totalMessages)
  if (counts.length > 0) lines.push(`Messages: ${counts.join(', ')}`)

  const tokens = []
  const token = (label, value) => {
    const formatted = formatCount(value)
    if (formatted !== undefined) tokens.push(`${label} ${formatted}`)
  }
  token('input', source.inputTokens ?? source.tokens?.input)
  token('output', source.outputTokens ?? source.tokens?.output)
  token('total', source.totalTokens ?? source.tokens?.total)
  if (tokens.length > 0) lines.push(`Tokens: ${tokens.join(', ')}`)

  if (lines.length === 1) lines.push('Session stats returned no message counts.')
  return lines.join('\n')
}

function textFromMessage(payload) {
  if (!payload || typeof payload !== 'object') return ''
  const direct = [
    payload.delta,
    payload.text,
    payload.data?.delta,
    payload.data?.text,
    payload.data?.output,
    payload.message?.text,
    payload.data?.message?.text,
  ]
  for (const value of direct) {
    if (typeof value === 'string' && value.length > 0) return value
  }

  const content =
    payload.message?.content ??
    payload.data?.message?.content ??
    payload.data?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
  }
  return ''
}

function uiRequestText(payload) {
  return firstString(
    payload.prompt,
    payload.message,
    payload.data?.prompt,
    payload.data?.message,
    'This command needs input. Open OMP to continue.',
  )
}

function needsInputRequest(payload) {
  const method = firstString(
    payload.method,
    payload.data?.method,
    payload.data?.kind,
    payload.data?.type,
  )
  return method !== undefined && INPUT_REQUESTS.has(method.toLowerCase())
}

/** One clean display line: no control characters, no local absolute paths. */
function catalogDisplayText(value) {
  return redactPaths(String(value ?? ''))
    .replace(ANSI_ESCAPE, ' ')
    .replace(CONTROL_INPUT, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Render help as an alphabetized prefix. If the catalog does not fit, keep the
 * head of the list and append an explicit truncation marker instead of silently
 * dropping it in favor of the tail.
 */
function renderHelp(index, maxOutput) {
  const commands = [...index.list].sort((a, b) => a.name.localeCompare(b.name))
  if (commands.length === 0) {
    return 'No OMP commands are available. Refresh the catalog or check the OMP installation.'
  }

  const lines = commands.map((command) => {
    const name = commandName(catalogDisplayText(command.name))
    const hint = command.inputHint ? ` ${catalogDisplayText(command.inputHint)}` : ''
    const description = command.description
      ? ` — ${catalogDisplayText(command.description)}`
      : ''
    return `/${name}${hint}${description}`
  })

  let text = ''
  for (let index = 0; index < lines.length; index += 1) {
    const remaining = lines.length - index - 1
    const candidate = text === '' ? lines[index] : `${text}\n${lines[index]}`
    const marker = remaining > 0
      ? `\n… (${remaining} more command${remaining === 1 ? '' : 's'}; truncated)`
      : ''
    if (candidate.length + marker.length <= maxOutput) {
      text = candidate
      continue
    }

    const omitted = lines.length - index
    const suffix = `\n… (${omitted} more command${omitted === 1 ? '' : 's'}; truncated)`
    if (text === '') {
      const room = Math.max(0, maxOutput - suffix.length)
      return `${lines[index].slice(0, room)}${suffix}`.slice(0, maxOutput)
    }
    const room = Math.max(0, maxOutput - suffix.length)
    return `${text.slice(0, room)}${suffix}`.slice(0, maxOutput)
  }

  return text
}

function firstToken(value) {
  return String(value ?? '').trim().split(/\s+/)[0]
}

/**
 * Map `/goal [subcommand|objective]` onto the five RPC ops. Known no-argument
 * subcommands are exact; any other text is an objective for `create`.
 */
function goalRequest(rawInput) {
  const trimmed = String(rawInput ?? '').trim()
  if (trimmed === '') return { type: 'goal', id: OMP_RUN_ID, op: 'get' }

  const [head, ...rest] = trimmed.split(/\s+/)
  const op = GOAL_SUBCOMMANDS[head]
  if (op === undefined) {
    return { type: 'goal', id: OMP_RUN_ID, op: 'create', objective: trimmed }
  }
  if (rest.length > 0) {
    throw new Error(`/goal ${head} does not take arguments.`)
  }
  return { type: 'goal', id: OMP_RUN_ID, op }
}

/**
 * Build an OMP `ProviderBridge` command executor.
 *
 * Every command runs against the shared session:
 * `omp --mode rpc --session-dir <dir> --resume <cliSessionId>`.
 * A placeholder ref (`cliSessionId === ''`) omits `--resume`; OMP4 replaces it
 * with the real id created by the turn adapter.
 *
 * NOTE: this module intentionally exports **no** default bridge instance. The
 * host must construct one with C3's `SessionMap` and C2's catalog cache (or an
 * explicit `catalog`/`invalidateCatalog` lifecycle). A bare instance would run
 * every command against a placeholder session and a stale catalog.
 *
 * @param {object} [options]
 * @param {Array<object>|{ commands: Array<object> }} [options.catalog] Catalog
 *   to gate on. When omitted, the bridge lazily calls `loadCatalog`.
 * @param {object} [options.catalogCache] C2 catalog cache (`get`/`invalidate`).
 *   Takes precedence over the local TTL cache.
 * @param {Function} [options.loadCatalog] Injectable catalog loader.
 * @param {number} [options.catalogTtlMs] Local catalog TTL (default 5 min).
 * @param {object} [options.sessionMap] C3 `SessionMap` (get/set).
 * @param {Function|string} [options.sessionDir] Session directory base.
 * @param {Function} [options.mkdir] Directory creator (recursive).
 * @param {Function} [options.spawn] child_process.spawn-compatible function.
 * @param {Function} [options.killTree] Called with the child in `finally`.
 * @param {string} [options.bin] OMP executable.
 * @param {number} [options.timeoutMs] Hard command timeout.
 * @param {number} [options.turnTimeoutMs] Budget after `agentInvoked:true`.
 * @param {number} [options.maxOutput] Result text bound (default 12000).
 * @param {() => number} [options.now] Clock for TTLs and session refs.
 * @param {string|Function} [options.cwd] Per-run cwd, or a resolver
 *   `({ agent, ref }) => string`. Defaults to the agent workspace.
 * @param {NodeJS.ProcessEnv} [options.env] Environment for the RPC process.
 */
export function createOmpBridge({
  catalog,
  catalogCache,
  loadCatalog: loadCatalogFn = loadCatalog,
  catalogTtlMs = DEFAULT_CATALOG_TTL_MS,
  sessionMap,
  sessionDir,
  mkdir = (directory) => mkdirSync(directory, { recursive: true }),
  spawn: spawnProcess = spawn,
  killTree = defaultKillTree,
  bin = defaultOmpBinary(),
  profile: profileOption,
  resolveLaunch,
  timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  maxOutput = DEFAULT_MAX_OUTPUT,
  now = Date.now,
  cwd,
  env = process.env,
} = {}) {
  let catalogIndex = catalog === undefined ? null : buildCatalogIndex(catalog)
  let catalogAt = catalogIndex ? now() : 0
  let catalogLoading = null
  let catalogGeneration = 0
  const locks = new Map()

  async function catalogIndexFor(signal) {
    throwIfAborted(signal)

    if (catalogCache && typeof catalogCache.get === 'function') {
      const loaded = await catalogCache.get(
        OMP_PROVIDER,
        (provider, loadSignal) => loadCatalogFn(provider, loadSignal),
        signal,
      )
      return buildCatalogIndex(loaded)
    }

    if (catalogIndex && now() - catalogAt < catalogTtlMs) return catalogIndex
    if (catalogLoading) {
      const shared = await catalogLoading
      if (shared !== null) return shared
      return catalogIndexFor(signal)
    }

    const generation = catalogGeneration
    const loading = (async () => {
      const loaded = await loadCatalogFn(OMP_PROVIDER, signal)
      const index = buildCatalogIndex(loaded)
      if (generation !== catalogGeneration) return null
      catalogIndex = index
      catalogAt = now()
      return index
    })()

    catalogLoading = loading
    try {
      const index = await loading
      if (index !== null) return index
    } finally {
      if (catalogLoading === loading) catalogLoading = null
    }
    // The catalog was invalidated while it was loading; retry against the
    // refreshed catalog rather than executing a command with a stale index.
    return catalogIndexFor(signal)
  }

  /**
   * Drop the cached catalog so the next command re-reads the live one. A
   * removed or renamed skill/command must not survive in the index: OMP would
   * otherwise turn it into a billed model turn.
   */
  function invalidateCatalog() {
    catalogGeneration += 1
    catalogIndex = null
    catalogAt = 0
    try { catalogCache?.invalidate?.(OMP_PROVIDER) } catch { /* cache is best-effort */ }
  }

  function normalizeRef(ref, dshSessionId) {
    return {
      dshSessionId,
      provider: OMP_PROVIDER,
      cliSessionId: typeof ref?.cliSessionId === 'string' ? ref.cliSessionId : '',
      replayThroughSeq: Number.isFinite(ref?.replayThroughSeq) ? ref.replayThroughSeq : -1,
      updatedAt: Number.isFinite(ref?.updatedAt) ? ref.updatedAt : now(),
      ...(profileValue(ref?.profile) ? { profile: profileValue(ref.profile) } : {}),
      ...(typeof ref?.sessionDir === 'string' && ref.sessionDir.trim().length > 0
        ? { sessionDir: ref.sessionDir }
        : {}),
    }
  }

  async function ensureSession({ provider = OMP_PROVIDER, agent, signal, launch } = {}) {
    void provider
    throwIfAborted(signal)

    const dshSessionId = dshSessionIdOf(agent)
    if (dshSessionId === '') {
      throw new Error('OMP command bridge: a DSH session id is required')
    }

    const profile = launchProfile(launch, profileOption)
    const stored = sessionMap?.get?.(dshSessionId, OMP_PROVIDER)
    if (stored) {
      const storedProfile = profileValue(stored.profile)
      if (profile !== undefined && storedProfile !== profile) {
        throw new Error(
          `OMP session ${stored.cliSessionId || dshSessionId} belongs to profile `
          + `"${storedProfile ?? 'default'}", not "${profile}"; start a new conversation`,
        )
      }
      return normalizeRef(stored, dshSessionId)
    }

    // OMP4 wires the real id. The placeholder is deterministic and deliberately
    // not persisted: storing it would make the turn adapter resume a fake id.
    return {
      dshSessionId,
      provider: OMP_PROVIDER,
      cliSessionId: '',
      replayThroughSeq: -1,
      updatedAt: 0,
      ...(profile !== undefined ? { profile } : {}),
    }
  }

  function serialize(key, task) {
    const previous = locks.get(key) ?? Promise.resolve()
    const run = previous.then(task)
    const guard = run.then(
      () => {},
      () => {},
    )
    locks.set(key, guard)
    guard.then(() => {
      if (locks.get(key) === guard) locks.delete(key)
    })
    return run
  }

  async function runRpcProcess({ args, request, mode, name, ref, agent, signal, launch }) {
    let child
    try {
      throwIfAborted(signal)
      const applied = applyLaunch(launch, args, env)
      child = spawnProcess(bin, applied.args, {
        cwd: resolveCwd(cwd, { agent, ref }),
        env: applied.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      })
      if (!child || typeof child.on !== 'function' || !child.stdout || !child.stdin) {
        throw new Error('OMP command bridge: the RPC spawner did not return a child process with stdio')
      }

      return await new Promise((resolve, reject) => {
        let settled = false
        let timer
        let onAbort
        let buffer = ''
        let stderr = ''
        let output = ''
        let turn = false
        const label = `/${name}`

        const cleanup = () => {
          if (timer) clearTimeout(timer)
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        }
        const settle = (result) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(result)
        }
        const fail = (error) => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        }
        const arm = (ms) => {
          if (timer) clearTimeout(timer)
          timer = setTimeout(() => {
            settle({ text: bounded(output, maxOutput), status: 'timeout' })
          }, ms)
        }
        const append = (value) => {
          if (typeof value !== 'string' || value.length === 0) return
          if (output === '') output = value
          else output += output.endsWith('\n') ? value : `\n${value}`
          if (output.length > maxOutput * 4) output = output.slice(-maxOutput * 2)
        }
        const handle = (payload) => {
          if (!payload || typeof payload !== 'object') return

          if (payload.type === 'command_output') {
            append(payload.text ?? payload.data?.text)
            return
          }

          if (payload.type === 'extension_ui_request') {
            // Never answer a picker/editor/ask on the user's behalf.
            if (needsInputRequest(payload)) {
              settle({
                text: bounded(output || uiRequestText(payload), maxOutput),
                needsInput: true,
              })
            }
            return
          }

          // OMP prompt responses are sometimes emitted without a `type` field:
          // `{"id":"run","command":"prompt","success":true,...}`. Treat any
          // correlated response-ish frame as the response.
          const isResponse =
            payload.id === OMP_RUN_ID &&
            (payload.type === 'response' || payload.command !== undefined || payload.success !== undefined)
          if (isResponse) {
            if (payload.success === false) {
              fail(new Error(`${label} failed: ${errorText(payload.error)}`))
              return
            }

            if (mode === 'stats') {
              settle({ text: bounded(renderSessionStats(payload.data, ref), maxOutput) })
              return
            }

            if (mode === 'rpc') {
              append(textFromMessage(payload))
              settle({ text: bounded(output || `${label} completed.`, maxOutput) })
              return
            }

            append(textFromMessage(payload))
            if (payload.data?.agentInvoked === true) {
              // The prompt response is not the end of an agentic command. Give
              // the turn a bounded budget and return whatever streamed.
              turn = true
              arm(turnTimeoutMs)
              return
            }
            settle({ text: bounded(output, maxOutput) })
            return
          }

          if (turn) {
            if (TURN_TERMINATORS.has(payload.type)) {
              append(textFromMessage(payload))
              settle({ text: bounded(output, maxOutput) })
              return
            }
            append(textFromMessage(payload))
          }
        }

        child.stdout.setEncoding?.('utf8')
        child.stderr?.setEncoding?.('utf8')

        const pipeError = (stream) => (error) => {
          fail(new Error(`omp RPC ${stream} pipe error: ${errorText(error)}`))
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
            if (!line) continue
            let payload
            try { payload = JSON.parse(line) } catch { continue }
            handle(payload)
            if (settled) return
          }
        })

        child.stderr?.on('data', (chunk) => {
          stderr = (stderr + String(chunk)).slice(-4_000)
        })

        child.on('error', (error) => {
          fail(new Error(`failed to start omp RPC: ${errorText(error)}`))
        })

        child.on('close', (code, closeSignal) => {
          if (settled) return
          const reason = code ?? closeSignal ?? 'unknown'
          const detail = stderr.trim() ? `: ${stderr.trim()}` : ''
          fail(new Error(`omp RPC exited before completing ${label} (exit ${reason})${detail}`))
        })

        if (signal) {
          onAbort = () => settle({ text: bounded(output, maxOutput), status: 'cancelled' })
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }

        arm(timeoutMs)

        try {
          child.stdin.write(`${JSON.stringify(request)}\n`)
        } catch (error) {
          fail(new Error(`failed to write omp RPC ${label} request: ${errorText(error)}`))
        }
      })
    } finally {
      if (child) {
        try { await killTree(child) } catch { /* cleanup must not mask the result */ }
      }
    }
  }

  async function execute({ name, rawInput, signal, ref, agent, launch }) {
    throwIfAborted(signal)
    const index = await catalogIndexFor(signal)

    let entry = index.byName.get(name)
    if (!entry && name === GOAL_COMMAND.name) entry = GOAL_COMMAND
    if (!entry) {
      throw new Error(`Command "/${name}" is not available in OMP.`)
    }

    if (INTERACTIVE_EXECUTIONS.has(entry.execution)) {
      return {
        text: `/${entry.name} opens an interactive UI in OMP (browser/dashboard). Open OMP to run it.`,
        needsInput: true,
      }
    }

    const canonical = entry.name
    const builtin = isBuiltinEntry(entry)
    const selectedProfile = launchProfile(launch, profileOption)
    const directory = sessionDirectoryFor(ref, sessionDir, selectedProfile)
    // OMP writes the session file itself; the directory must exist first.
    await mkdir(directory)

    // A managed context owns the profile prefix (`context.argsPrefix`), so the
    // base argv carries no profile. A legacy launch keeps its explicit option.
    const args = []
    if (launch?.mode !== 'managed') {
      const legacyProfile = profileValue(profileOption)
      if (legacyProfile) args.push('--profile', legacyProfile)
    }
    args.push('--mode', 'rpc', '--session-dir', directory)
    if (typeof ref.cliSessionId === 'string' && ref.cliSessionId.length > 0) {
      args.push('--resume', ref.cliSessionId)
    }

    if (builtin && canonical === 'session' && firstToken(rawInput) === 'info') {
      return runRpcProcess({
        args,
        request: { type: 'get_session_stats', id: OMP_RUN_ID },
        mode: 'stats',
        name: canonical,
        ref,
        agent,
        signal,
        launch,
      })
    }

    if (builtin && canonical === 'compact' && rawInput === '') {
      return runRpcProcess({
        args,
        request: { type: 'compact', id: OMP_RUN_ID },
        mode: 'rpc',
        name: canonical,
        ref,
        agent,
        signal,
        launch,
      })
    }

    if (builtin && canonical === 'goal') {
      return runRpcProcess({
        args,
        request: goalRequest(rawInput),
        mode: 'rpc',
        name: canonical,
        ref,
        agent,
        signal,
        launch,
      })
    }

    const message = rawInput === '' ? `/${canonical}` : `/${canonical} ${rawInput}`
    return runRpcProcess({
      args,
      request: { type: 'prompt', id: OMP_RUN_ID, message },
      mode: 'prompt',
      name: canonical,
      ref,
      agent,
      signal,
      launch,
    })
  }

  async function runCommand({
    provider = OMP_PROVIDER,
    command,
    rawInput = '',
    agent,
    signal,
    ref: suppliedRef,
  } = {}) {
    void provider
    throwIfAborted(signal)

    const invocation = parseInvocation(command, rawInput)
    if (invocation.name === '') {
      throw new Error('OMP command bridge: a command name is required')
    }

    // `/help` is absent from the catalog and must never become a model turn.
    if (invocation.name === 'help') {
      const index = await catalogIndexFor(signal)
      return { text: renderHelp(index, maxOutput) }
    }

    // Resolve per operation: a captured env/profile would retarget an idle
    // bridge after a selection change.
    const launch = await resolveOperationLaunch(resolveLaunch, {
      provider,
      agent,
      signal,
    })

    const selected = launchProfile(launch, profileOption)
    if (suppliedRef && selected !== undefined) {
      const stored = profileValue(suppliedRef.profile)
      if (stored !== selected) {
        throw new Error(
          `OMP session ${suppliedRef.cliSessionId || suppliedRef.dshSessionId} belongs to profile `
          + `"${stored ?? 'default'}", not "${selected}"; start a new conversation`,
        )
      }
    }
    const ref = suppliedRef ?? await ensureSession({ provider, agent, signal, launch })
    const key = `${OMP_PROVIDER}:${selected ?? 'legacy'}:${ref.dshSessionId}:${ref.cliSessionId || 'pending'}`
    return serialize(key, () =>
      execute({
        name: invocation.name,
        rawInput: invocation.rawInput,
        agent,
        signal,
        ref,
        launch,
      }),
    )
  }

  return {
    provider: OMP_PROVIDER,
    loadCatalog: loadCatalogFn,
    runCommand,
    ensureSession,
    invalidateCatalog,
  }
}
