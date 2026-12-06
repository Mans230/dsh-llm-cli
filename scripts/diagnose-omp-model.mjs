#!/usr/bin/env node
/**
 * Read-only diagnosis for an OMP model id that answers HTTP 403.
 *
 * This tool never runs a model turn. It may run only the documented, read-only
 * catalog/status commands (`omp models --json`, `omp status`) with no prompt,
 * and it accepts fixture files for captured catalog/status/403 evidence so the
 * whole decision tree can be exercised offline.
 *
 * It deliberately imports nothing from production code: deleting this script
 * can never change a route. It prints paths and redacted values; credential-
 * shaped fields, authorization headers, cookies, API keys and tokens are
 * replaced before anything reaches stdout.
 *
 * Usage:
 *   node scripts/diagnose-omp-model.mjs [options]
 *
 * Options:
 *   --config <file>         llm-cli/profile cordis.patch.yml (or config JSON)
 *   --profile <name>        profile under ~/.dsh/profiles to inspect
 *   --omp-config <file>     explicit OMP agent/config.yml
 *   --model <id>            target model (default opencode-zen/claude-opus-5)
 *   --selected-model <id>   model the failing request selected, if known
 *   --catalog <file>        captured `omp models --json` output (no spawn)
 *   --status <file>         captured `omp status` output (no spawn)
 *   --response <file>       captured 403 JSON ({status,body,headers,model}) or text
 *   --no-spawn              never start a subprocess
 *   --with-status           also run the configured read-only status command
 *   --json                  machine-readable report
 *   --help                  show this help
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const DEFAULT_TARGET_MODEL = 'opencode-zen/claude-opus-5'
export const DEFAULT_OMP_MODEL = 'openai-codex/gpt-6.1-sol'

/** The only argv shapes this tool is allowed to pass to the OMP binary. */
export const READ_ONLY_COMMANDS = Object.freeze([
  Object.freeze(['models', '--json']),
  Object.freeze(['models']),
  Object.freeze(['status']),
  Object.freeze(['status', '--json']),
  Object.freeze(['status', '--full']),
  Object.freeze(['--version']),
  Object.freeze(['version']),
])
const READ_ONLY_KEYS = new Set(READ_ONLY_COMMANDS.map((argv) => argv.join('\u0000')))

/** True only for a documented read-only catalog/status invocation. */
export function isReadOnlyArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false
  if (argv.some((part) => typeof part !== 'string' || part.length === 0)) return false
  return READ_ONLY_KEYS.has(argv.join('\u0000'))
}

const SECRET_KEY = /^(api[_-]?key|.*token.*|.*secret.*|password|passwd|authorization|proxy-authorization|cookie|set-cookie|x-api-key)$/i
const SECRET_PAIR = /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*[:=]\s*)(["']?)([^\s"',;}]+)\2/gi
const SECRET_FLAG = /^--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|token|secret|client[-_]?secret|password|passwd|authorization|proxy-authorization|cookie|header)(?:=.*)?$/i
const MAX_DIAGNOSTIC_BYTES = 500
const MAX_BODY_SNIPPET_BYTES = 4000
const MAX_RESPONSE_SCAN_BYTES = 64 * 1024
const DEFAULT_COMMAND_TIMEOUT_MS = 20_000
const DEFAULT_COMMAND_MAX_BUFFER = 8 * 1024 * 1024

/** Bound diagnostic text before it reaches a report or a JSON document. */
export function boundText(value, max = MAX_DIAGNOSTIC_BYTES) {
  const text = String(value ?? '')
  if (text.length <= max) return text
  return `${text.slice(0, max)} [TRUNCATED ${text.length - max} chars]`
}

/** Redact value-bearing login/status argv entries, including space-separated forms. */
export function redactArgv(argv) {
  if (!Array.isArray(argv)) return argv
  const out = []
  let redactNext = false
  for (const arg of argv) {
    const text = String(arg)
    if (redactNext) {
      out.push('[REDACTED]')
      redactNext = false
      continue
    }
    if (SECRET_FLAG.test(text)) {
      const equals = text.indexOf('=')
      if (equals >= 0) out.push(`${text.slice(0, equals)}=[REDACTED]`)
      else {
        out.push(text)
        redactNext = true
      }
      continue
    }
    out.push(redactText(text))
  }
  return out
}

/**
 * Login arguments are never evidence a diagnostic needs to print. Keep the
 * subcommand and flag names, but redact every value after the first token.
 */
export function summarizeLoginArgs(argv) {
  if (!Array.isArray(argv)) return argv
  return argv.map((arg, index) => {
    const text = String(arg)
    if (index === 0) return text
    if (text.startsWith('-')) {
      const equals = text.indexOf('=')
      return equals >= 0 ? `${text.slice(0, equals)}=[REDACTED]` : text
    }
    return '[REDACTED]'
  })
}

/** Redact obvious credential material from a string. */
export function redactText(value) {
  let text = String(value ?? '')
  text = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-[REDACTED]')
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED JWT]')
  // JSON/quoted-object form, including nested `"headers":{"cookie":"..."}`.
  text = text.replace(/(["'])([^"']+)\1\s*:\s*(["'])((?:\\.|(?!\3)[\s\S])*?)\3/g, (match, keyQuote, key, valueQuote) => {
    if (!SECRET_KEY.test(key)) return match
    return `${keyQuote}${key}${keyQuote}: ${valueQuote}[REDACTED]${valueQuote}`
  })
  // Unquoted `key=value` / `key: value` and bare header lines.
  text = text.replace(/^(authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*.*$/gim, '$1: [REDACTED]')
  text = text.replace(SECRET_PAIR, '$1[REDACTED]')
  return text
}

/** Redact credential-shaped object keys and every string leaf. */
export function redactDeep(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactText(value)
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[CIRCULAR]'
  seen.add(value)
  if (Array.isArray(value)) {
    const out = value.map((item) => redactDeep(item, seen))
    seen.delete(value)
    return out
  }
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? '[REDACTED]' : redactDeep(item, seen)
  }
  seen.delete(value)
  return out
}

function stripComment(text) {
  let single = false
  let double = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\' && double) {
      i += 1
      continue
    }
    if (ch === "'" && !double) single = !single
    else if (ch === '"' && !single) double = !double
    else if (ch === '#' && !single && !double && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i)
  }
  return text
}

function parseScalar(raw) {
  let value = raw.trim()
  if (value === '') return ''
  if (value.startsWith('!!js ')) value = value.slice(5).trim()
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (!inner) return []
    return inner.split(',').map((part) => parseScalar(part.trim()))
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const out = {}
    for (const part of value.slice(1, -1).split(',')) {
      const match = /^([^:]+):(.*)$/.exec(part.trim())
      if (match) out[match[1].trim()] = parseScalar(match[2].trim())
    }
    return out
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true'
  if (/^(null|~)$/i.test(value)) return null
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return value
}

function tokenizeYaml(text) {
  const tokens = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue
    const indent = /^ */.exec(raw)[0].length
    const content = stripComment(raw.slice(indent)).replace(/\s+$/, '')
    if (!content.trim()) continue
    tokens.push({ indent, content })
  }
  return tokens
}

function parseNode(tokens, start, indent) {
  if (start >= tokens.length || tokens[start].indent < indent) return [undefined, start]
  const actual = tokens[start].indent
  if (tokens[start].content === '-' || tokens[start].content.startsWith('- ')) {
    return parseSequence(tokens, start, actual)
  }
  return parseMapping(tokens, start, actual)
}

function matchKeyValue(text) {
  // YAML needs a space (or end of line) after the key colon. This keeps model
  // selectors such as `opencode-zen/claude-opus-5:low` as scalars.
  const match = /^([^:\s][^:]*):(?:[ \t]+(.*))?$/.exec(text)
  if (!match) return undefined
  return { key: match[1].trim(), rest: (match[2] ?? '').trim() }
}

function parseMapping(tokens, start, indent) {
  const out = {}
  let index = start
  while (index < tokens.length) {
    const token = tokens[index]
    if (token.indent !== indent || token.content === '-' || token.content.startsWith('- ')) break
    const match = matchKeyValue(token.content)
    if (!match) {
      index += 1
      continue
    }
    const key = match.key
    const rest = match.rest
    if (rest === '') {
      const next = tokens[index + 1]
      if (next && next.indent > indent) {
        const [child, nextIndex] = parseNode(tokens, index + 1, next.indent)
        out[key] = child
        index = nextIndex
      } else {
        out[key] = null
        index += 1
      }
    } else {
      out[key] = parseScalar(rest)
      index += 1
    }
  }
  return [out, index]
}

function parseSequence(tokens, start, indent) {
  const out = []
  let index = start
  while (index < tokens.length) {
    const token = tokens[index]
    if (token.indent !== indent || (token.content !== '-' && !token.content.startsWith('- '))) break
    const rest = token.content.slice(1).trim()
    if (rest === '') {
      const next = tokens[index + 1]
      if (next && next.indent > indent) {
        const [child, nextIndex] = parseNode(tokens, index + 1, next.indent)
        out.push(child)
        index = nextIndex
      } else {
        out.push(null)
        index += 1
      }
      continue
    }
    const match = matchKeyValue(rest)
    if (match && !/^['"[{]/.test(rest)) {
      const item = {}
      const key = match.key
      const value = match.rest
      const next = tokens[index + 1]
      if (value === '') {
        if (next && next.indent > indent) {
          const [child, nextIndex] = parseNode(tokens, index + 1, next.indent)
          item[key] = child
          index = nextIndex
        } else {
          item[key] = null
          index += 1
        }
      } else {
        item[key] = parseScalar(value)
        index += 1
      }
      if (index < tokens.length && tokens[index].indent > indent) {
        const [continuation, nextIndex] = parseNode(tokens, index, tokens[index].indent)
        if (continuation && typeof continuation === 'object' && !Array.isArray(continuation)) {
          Object.assign(item, continuation)
        }
        index = nextIndex
      }
      out.push(item)
      continue
    }
    out.push(parseScalar(rest))
    index += 1
  }
  return [out, index]
}

/** Parse the small YAML subset used by DSH profile patches and OMP config. */
export function parseYamlLite(text) {
  return parseNode(tokenizeYaml(text), 0, 0)[0]
}

function parseConfigText(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      /* fall through to the YAML subset parser */
    }
  }
  return parseYamlLite(text)
}

function safeRead(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function profileRoot(env) {
  const home = env.USERPROFILE || env.HOME
  return home ? join(home, '.dsh') : undefined
}

function defaultOmpBins(env) {
  const bins = []
  if (env.LOCALAPPDATA) {
    bins.push(join(env.LOCALAPPDATA, 'Tern', 'omp', 'bin', 'omp.exe'))
    bins.push(join(env.LOCALAPPDATA, 'omp', 'omp.exe'))
  }
  const home = env.USERPROFILE || env.HOME
  if (home) {
    bins.push(join(home, '.local', 'bin', 'omp.exe'))
    bins.push(join(home, '.local', 'bin', 'omp'))
  }
  bins.push('omp')
  return bins
}

function builtinOmpRoute(env) {
  return {
    displayName: 'OMP (CLI)',
    bin: defaultOmpBins(env),
    defaultModel: DEFAULT_OMP_MODEL,
    models: [],
    loginArgs: ['login', 'openai-codex-device'],
    modelInfoArgs: ['models', '--json'],
    statusArgs: ['models', '--json'],
  }
}

/** Extract the llm-cli OMP override and harness default from a parsed patch. */
export function configFacts(doc) {
  const entries = Array.isArray(doc) ? doc : [doc]
  let omp
  let hasLlmCli = false
  let harnessDefault
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.id === 'llm-cli') {
      hasLlmCli = true
      const providers = entry.config?.providers
      if (providers && typeof providers === 'object' && Object.hasOwn(providers, 'omp')) {
        omp = omp === undefined ? providers.omp : omp
      }
    }
    if (entry.id === 'agent-default-model' && entry.config && typeof entry.config === 'object') {
      harnessDefault = {
        provider: entry.config.provider ?? null,
        model: entry.config.model ?? null,
      }
    }
  }
  if (omp === undefined && doc && typeof doc === 'object' && !Array.isArray(doc)) {
    if (doc.providers && typeof doc.providers === 'object' && Object.hasOwn(doc.providers, 'omp')) {
      omp = doc.providers.omp
    } else if (doc.omp && typeof doc.omp === 'object') {
      omp = doc.omp
    }
  }
  return { omp, hasLlmCli, harnessDefault }
}

/** Candidate llm-cli/profile config files, in inspection order. */
export function discoverConfigPaths({ explicitPath, profile, env = process.env } = {}) {
  const candidates = []
  const add = (path, source) => {
    if (!path) return
    const resolved = resolve(path)
    if (!candidates.some((row) => row.path === resolved)) candidates.push({ path: resolved, source })
  }
  if (explicitPath) {
    add(explicitPath, '--config')
    return candidates
  }
  if (env.DSH_LLM_CLI_CONFIG) add(env.DSH_LLM_CLI_CONFIG, 'DSH_LLM_CLI_CONFIG')
  const root = profileRoot(env)
  if (root) {
    if (profile) add(join(root, 'profiles', profile, 'cordis.patch.yml'), `profile:${profile}`)
    else {
      let names = []
      try {
        names = readdirSync(join(root, 'profiles'), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      } catch {
        names = []
      }
      names.sort((a, b) => (a === 'web' ? -1 : b === 'web' ? 1 : a.localeCompare(b)))
      for (const name of names) add(join(root, 'profiles', name, 'cordis.patch.yml'), `profile:${name}`)
    }
  }
  return candidates
}

function mergeOmpRoute(override, env) {
  if (override === false) return { ...builtinOmpRoute(env), disabled: true }
  const base = builtinOmpRoute(env)
  const extra = override && typeof override === 'object' ? override : {}
  return {
    ...base,
    ...extra,
    bin: extra.bin ?? base.bin,
    defaultModel: typeof extra.defaultModel === 'string' && extra.defaultModel.length > 0
      ? extra.defaultModel
      : base.defaultModel,
    configPath: typeof extra.configPath === 'string' && extra.configPath.length > 0 ? extra.configPath : undefined,
    loginArgs: Array.isArray(extra.loginArgs) ? extra.loginArgs : base.loginArgs,
    modelInfoArgs: Array.isArray(extra.modelInfoArgs) ? extra.modelInfoArgs : base.modelInfoArgs,
    statusArgs: Array.isArray(extra.statusArgs) ? extra.statusArgs : base.statusArgs,
    models: Array.isArray(extra.models) ? extra.models : base.models,
  }
}

const OMP_BIN_BASENAME = /^omp(?:\.(?:exe|cmd|bat|ps1))?$/i

/**
 * Config is operator-trusted, but a diagnostic that spawns a configured path
 * should still require an OMP-named executable so a typo cannot run another
 * tool with read-only-looking arguments.
 */
export function isTrustedOmpBin(bin) {
  if (typeof bin !== 'string' || bin.length === 0) return false
  // Use the basename on every platform: a profile may carry a Windows-style
  // path even when the diagnostic runs on POSIX (and vice versa).
  return OMP_BIN_BASENAME.test(basename(bin))
}

function resolvedBins(route) {
  const raw = Array.isArray(route.bin) ? route.bin : route.bin ? [route.bin] : []
  const candidates = raw.filter((bin) => typeof bin === 'string' && bin.length > 0)
  const existing = candidates.find((bin) => isAbsolute(bin) && existsSync(bin))
  const chosen = existing ?? candidates[0]
  return {
    candidates,
    chosen,
    trusted: isTrustedOmpBin(chosen),
    exists: existing !== undefined ? true : chosen && isAbsolute(chosen) ? false : null,
  }
}

function modelIds(models) {
  return models
    .map((entry) => {
      if (typeof entry === 'string') return entry
      if (entry && typeof entry === 'object' && typeof entry.id === 'string') return entry.id
      return undefined
    })
    .filter(Boolean)
}

/** Candidate OMP agent/config.yml files, mirroring the production lookup. */
export function ompConfigCandidates({ route, env = process.env, explicitPath } = {}) {
  if (explicitPath) return [{ path: resolve(explicitPath), source: '--omp-config' }]
  if (route?.configPath) return [{ path: resolve(route.configPath), source: 'providers.omp.configPath' }]
  const candidates = []
  if (env.OMP_HOME) candidates.push({ path: join(env.OMP_HOME, 'agent', 'config.yml'), source: 'OMP_HOME' })
  if (env.USERPROFILE) candidates.push({ path: join(env.USERPROFILE, '.omp', 'agent', 'config.yml'), source: 'USERPROFILE' })
  if (env.LOCALAPPDATA) candidates.push({ path: join(env.LOCALAPPDATA, 'omp', 'agent', 'config.yml'), source: 'LOCALAPPDATA' })
  return candidates
}

function modelRolesDefaultFromText(text) {
  if (text === undefined) return undefined
  try {
    const doc = parseConfigText(text)
    const value = doc?.modelRoles?.default
    if (typeof value === 'string' && value.length > 0) return value
  } catch {
    /* fall back to the production-shaped regex below */
  }
  const block = /^modelRoles:[ \t]*\r?\n((?:[ \t]+.*\r?\n?)*)/m.exec(text)
  const match = block && /^[ \t]+default:[ \t]*['"]?([^\s'"#]+)/m.exec(block[1])
  return match ? match[1] : undefined
}

function readOmpConfig({ route, env, explicitPath }) {
  const rows = ompConfigCandidates({ route, env, explicitPath }).map((candidate) => {
    const text = safeRead(candidate.path)
    return {
      path: candidate.path,
      source: candidate.source,
      exists: text !== undefined,
      modelRolesDefault: modelRolesDefaultFromText(text),
    }
  })
  const selected = rows.find((row) => row.modelRolesDefault !== undefined) ?? rows.find((row) => row.exists) ?? null
  return {
    candidates: rows,
    selectedPath: selected?.path,
    modelRolesDefault: selected?.modelRolesDefault,
  }
}

/** Parse `omp models --json` stdout without trusting stderr noise. */
export function parseCatalogPayload(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return { ok: false, error: 'empty output' }
  const start = trimmed.indexOf('{')
  const slice = start >= 0 ? trimmed.slice(start) : trimmed
  let payload
  try {
    payload = JSON.parse(slice)
  } catch (error) {
    return { ok: false, error: `invalid JSON: ${error.message}` }
  }
  const rawModels = Array.isArray(payload) ? payload : Array.isArray(payload?.models) ? payload.models : []
  const entries = []
  for (const raw of rawModels) {
    if (typeof raw === 'string') {
      entries.push({ id: raw, selector: raw, provider: undefined, name: undefined })
      continue
    }
    if (!raw || typeof raw !== 'object') continue
    const provider = typeof raw.provider === 'string' ? raw.provider : undefined
    const id = typeof raw.id === 'string' ? raw.id : undefined
    const selector = typeof raw.selector === 'string'
      ? raw.selector
      : id && provider
        ? `${provider}/${id}`
        : id
    if (!selector && !id) continue
    entries.push({
      id,
      selector,
      provider,
      name: typeof raw.name === 'string' ? raw.name : undefined,
    })
  }
  const ids = new Set()
  for (const entry of entries) {
    if (entry.selector) ids.add(entry.selector)
    if (entry.id) ids.add(entry.id)
  }
  return { ok: true, entries, ids, count: entries.length, version: payload?.version }
}

/** Run one allowlisted command. The injected runner is for tests only. */
export function runReadOnlyCommand(bin, argv, {
  cwd,
  runCommand,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  maxBuffer = DEFAULT_COMMAND_MAX_BUFFER,
} = {}) {
  if (!isReadOnlyArgv(argv)) {
    throw new Error(`refusing non-read-only OMP command: ${argv.join(' ')}`)
  }
  if (typeof runCommand === 'function') {
    return runCommand(bin, [...argv], { cwd, readOnly: true, timeoutMs, maxBuffer })
  }
  const result = spawnSync(bin, argv, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer,
    windowsHide: true,
    shell: false,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: boundText(result.stderr ?? '', MAX_DIAGNOSTIC_BYTES),
    error: result.error ? boundText(result.error.message) : undefined,
  }
}

function loadCatalog({ route, bins, catalogPath, env, cwd, noSpawn, runCommand, commands, timeoutMs, maxBuffer }) {
  if (catalogPath) {
    const text = safeRead(catalogPath)
    if (text === undefined) {
      return { loaded: false, source: 'fixture', fixture: catalogPath, error: 'fixture is unreadable' }
    }
    const parsed = parseCatalogPayload(text)
    if (!parsed.ok) return { loaded: false, source: 'fixture', fixture: catalogPath, error: boundText(parsed.error) }
    return {
      loaded: true,
      usable: parsed.count > 0,
      source: 'fixture',
      fixture: catalogPath,
      entries: parsed.entries,
      ids: parsed.ids,
      count: parsed.count,
      version: parsed.version,
    }
  }
  if (noSpawn) return { loaded: false, source: 'not-run', reason: '--no-spawn' }
  if (route.disabled) return { loaded: false, source: 'not-run', reason: 'providers.omp is disabled' }
  if (!bins.chosen) return { loaded: false, source: 'not-run', reason: 'no OMP binary candidate' }
  if (!bins.trusted) {
    return {
      loaded: false,
      source: 'not-run',
      reason: `refusing untrusted bin basename: ${boundText(redactText(basename(bins.chosen)))}`,
    }
  }
  const argv = route.modelInfoArgs
  if (!isReadOnlyArgv(argv)) {
    return {
      loaded: false,
      source: 'not-run',
      reason: `refusing non-read-only modelInfoArgs: ${boundText(redactArgv(argv).join(' '))}`,
    }
  }
  let result
  try {
    result = runReadOnlyCommand(bins.chosen, argv, { cwd, runCommand, timeoutMs, maxBuffer })
  } catch (error) {
    return {
      loaded: false,
      source: 'command',
      error: boundText(redactText(error.message)),
      command: { bin: bins.chosen, argv: redactArgv(argv) },
    }
  }
  commands.push({ bin: bins.chosen, argv })
  const parsed = parseCatalogPayload(result.stdout)
  if (!parsed.ok) {
    return {
      loaded: false,
      source: 'command',
      command: { bin: bins.chosen, argv: redactArgv(argv) },
      exitStatus: result.status,
      error: boundText(redactText(parsed.error || result.stderr || result.error || '')),
    }
  }
  return {
    loaded: true,
    usable: parsed.count > 0,
    source: 'command',
    command: { bin: bins.chosen, argv: redactArgv(argv) },
    exitStatus: result.status,
    entries: parsed.entries,
    ids: parsed.ids,
    count: parsed.count,
    version: parsed.version,
    stderr: result.stderr ? boundText(redactText(result.stderr)) : undefined,
  }
}

function parseStatusPayload(text) {
  const trimmed = String(text ?? '').trim()
  let json
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      json = JSON.parse(trimmed)
    } catch {
      json = undefined
    }
  }
  return { text: trimmed, json }
}

function loadStatus({ route, bins, statusPath, withStatus, env, cwd, noSpawn, runCommand, commands, catalog, timeoutMs, maxBuffer }) {
  if (statusPath) {
    const text = safeRead(statusPath)
    if (text === undefined) return { loaded: false, source: 'fixture', fixture: statusPath, error: 'fixture is unreadable' }
    return { loaded: true, source: 'fixture', fixture: statusPath, ...parseStatusPayload(text) }
  }
  if (!withStatus) return { loaded: false, source: 'not-run', reason: '--with-status not requested' }
  if (noSpawn) return { loaded: false, source: 'not-run', reason: '--no-spawn' }
  if (route.disabled) return { loaded: false, source: 'not-run', reason: 'providers.omp is disabled' }
  if (!bins.chosen) return { loaded: false, source: 'not-run', reason: 'no OMP binary candidate' }
  if (!bins.trusted) {
    return {
      loaded: false,
      source: 'not-run',
      reason: `refusing untrusted bin basename: ${boundText(redactText(basename(bins.chosen)))}`,
    }
  }
  const statusArgv = route.statusArgs
  const catalogArgv = catalog.command?.argv ?? route.modelInfoArgs
  if (JSON.stringify(statusArgv) === JSON.stringify(catalogArgv) && catalog.loaded) {
    return {
      loaded: false,
      source: 'reused-catalog',
      reason: 'statusArgs equals modelInfoArgs; the non-empty catalog is the signed-in signal',
    }
  }
  if (!isReadOnlyArgv(statusArgv)) {
    return {
      loaded: false,
      source: 'not-run',
      reason: `refusing non-read-only statusArgs: ${boundText(redactArgv(statusArgv).join(' '))}`,
    }
  }
  let result
  try {
    result = runReadOnlyCommand(bins.chosen, statusArgv, { cwd, runCommand, timeoutMs, maxBuffer })
  } catch (error) {
    return {
      loaded: false,
      source: 'command',
      error: boundText(redactText(error.message)),
      command: { bin: bins.chosen, argv: redactArgv(statusArgv) },
    }
  }
  commands.push({ bin: bins.chosen, argv: statusArgv })
  return {
    loaded: true,
    source: 'command',
    command: { bin: bins.chosen, argv: redactArgv(statusArgv) },
    exitStatus: result.status,
    ...parseStatusPayload(result.stdout),
  }
}

function loadResponse({ responsePath }) {
  if (!responsePath) return { provided: false, source: 'not-provided' }
  const text = safeRead(responsePath)
  if (text === undefined) return { provided: true, source: 'fixture', fixture: responsePath, error: 'fixture is unreadable' }
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  const numeric = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
  const status = numeric(json?.status) ?? numeric(json?.statusCode)
  let bodyText
  let bodyWasObject = false
  if (json === undefined) {
    bodyText = text
  } else if (typeof json.body === 'string') {
    bodyText = json.body
  } else if (json.body !== undefined) {
    bodyText = JSON.stringify(redactDeep(json.body))
    bodyWasObject = true
  } else if (typeof json.message === 'string') {
    bodyText = json.message
  } else if (typeof json.error === 'string') {
    bodyText = json.error
  } else if (json.error !== undefined) {
    bodyText = JSON.stringify(redactDeep(json.error))
    bodyWasObject = true
  } else {
    bodyText = text
  }
  const headers = json?.headers && typeof json.headers === 'object' ? json.headers : undefined
  const model = typeof json?.model === 'string'
    ? json.model
    : typeof json?.request?.model === 'string'
      ? json.request.model
      : undefined
  const headersText = headers ? boundText(JSON.stringify(redactDeep(headers)), 16 * 1024) : ''
  // Scan unredacted-but-bounded evidence for signal words; only the redacted
  // snippet is ever returned.
  const combined = [
    status !== undefined ? `HTTP ${status}` : '',
    model ?? '',
    bodyText.slice(0, MAX_RESPONSE_SCAN_BYTES),
    headersText,
  ].join('\n')
  const bodySnippet = bodyWasObject
    ? boundText(bodyText, MAX_BODY_SNIPPET_BYTES)
    : boundText(redactText(bodyText.slice(0, MAX_BODY_SNIPPET_BYTES)), MAX_BODY_SNIPPET_BYTES)
  return {
    provided: true,
    source: 'fixture',
    fixture: responsePath,
    status,
    model,
    headers: headers ? redactDeep(headers) : undefined,
    bodySnippet,
    signals: detectSignals(combined, status),
  }
}

const ENTITLEMENT_PATTERNS = [
  [/\bplan\b/i, 'plan'],
  [/\bquota\b/i, 'quota'],
  [/\bentitlement\b/i, 'entitlement'],
  [/\bsubscription\b/i, 'subscription'],
  [/\bbilling\b/i, 'billing'],
  [/\bcredits?\b/i, 'credits'],
  [/\bbalance\b/i, 'balance'],
  [/\busage limit\b/i, 'usage limit'],
  [/\brate limit\b/i, 'rate limit'],
  [/\bupgrade\b/i, 'upgrade'],
  [/\bnot (?:supported|available|entitled)\b/i, 'not supported/available'],
  [/\bunsupported\b/i, 'unsupported'],
  [/\baccess denied\b/i, 'access denied'],
  [/\brequires? (?:a )?(?:paid )?(?:plan|subscription)\b/i, 'requires plan/subscription'],
]

const CREDENTIAL_PATTERNS = [
  [/\bnot logged in\b/i, 'not logged in'],
  [/\bnot signed in\b/i, 'not signed in'],
  [/\bno credentials?\b/i, 'no credentials'],
  [/\bunauthorized\b/i, 'unauthorized'],
  [/\binvalid[_ -]?token\b/i, 'invalid token'],
  [/\btoken (?:expired|invalid)\b/i, 'token expired/invalid'],
  [/\bcredential(?:s)? (?:missing|expired|invalid)\b/i, 'credential missing/expired'],
  [/\bauth(?:entication)? (?:required|failed|expired)\b/i, 'authentication required/failed'],
]

function detectSignals(text, status) {
  const credential = []
  const entitlement = []
  for (const [pattern, label] of CREDENTIAL_PATTERNS) {
    if (pattern.test(text)) credential.push(label)
  }
  for (const [pattern, label] of ENTITLEMENT_PATTERNS) {
    if (pattern.test(text)) entitlement.push(label)
  }
  if (status === 401) credential.push('HTTP 401')
  return { credential: [...new Set(credential)], entitlement: [...new Set(entitlement)] }
}

function negativeStatusFacts(node, path = '', depth = 0) {
  if (depth > 6 || !node || typeof node !== 'object') return []
  const facts = []
  for (const [key, value] of Object.entries(node)) {
    const label = path ? `${path}.${key}` : key
    if (typeof value === 'object') {
      facts.push(...negativeStatusFacts(value, label, depth + 1))
      continue
    }
    if (typeof value === 'boolean' && /^(logged ?in|signed ?in|authenticated|valid|active|hasCredentials)$/i.test(key) && value === false) {
      facts.push(`${label}=false`)
    }
    if (typeof value === 'string' && /credential|auth|token|login|signin|status|state/i.test(key)) {
      if (/\b(not logged in|not signed in|missing|expired|invalid|unauthenticated|unauthorized|none|required|failed)\b/i.test(value)) {
        facts.push(redactText(`${label}=${value}`))
      }
    }
  }
  return facts
}

function assessCredential({ catalog, status, response }) {
  const facts = []
  if (status?.json) facts.push(...negativeStatusFacts(status.json))
  if (status?.text) {
    for (const [pattern, label] of CREDENTIAL_PATTERNS) {
      if (pattern.test(status.text)) facts.push(`status: ${label}`)
    }
  }
  if (response?.signals?.credential?.length) {
    facts.push(`captured response: ${response.signals.credential.join(', ')}`)
  }
  const unique = [...new Set(facts)]
  if (unique.length > 0) {
    return { state: 'missing', source: 'status/response evidence', detail: unique.join('; ') }
  }
  if (catalog?.usable) {
    return { state: 'present', source: 'native catalog non-empty (OMP signed-in signal)', detail: `${catalog.count} models advertised` }
  }
  if (catalog?.loaded) {
    return { state: 'unknown', source: 'native catalog empty', detail: 'an empty catalog cannot distinguish no sign-in from no catalog data' }
  }
  return { state: 'unknown', source: 'catalog unavailable', detail: status?.reason ?? catalog?.reason ?? 'no read-only credential signal' }
}

function selectionNote(selection, model) {
  const differing = selection.effective.filter((row) => row.value !== model)
  return differing
    .map((row) => `${row.key}="${row.value}"${row.inCatalog === false ? ' (also absent from the catalog)' : ''}`)
    .join(', ')
}

function secondaryNote(selection, model) {
  if (!selection.secondaryConfiguration) return ''
  const differing = selection.defaultSources.filter((row) => row.value !== model)
  if (differing.length === 0) return ''
  return ` Secondary configuration evidence (not the explicit request selection): ${differing
    .map((row) => `${row.key}="${row.value}"${row.inCatalog === false ? ' (also absent from the catalog)' : ''}`)
    .join(', ')}.`
}

function branchFor({ model, catalog, selection, credential, response }) {
  const targetPresent = catalog?.usable ? catalog.ids.has(model) : undefined
  const match = targetPresent
    ? catalog.entries.find((entry) => entry.selector === model || entry.id === model)
    : undefined
  const differing = selection.effective.filter((row) => row.value !== model)
  const absentSelections = differing.filter((row) => row.inCatalog === false)
  const secondary = secondaryNote(selection, model)
  if (targetPresent === false) {
    return {
      branch: 1,
      classification: 'unsupported-model-id',
      label: 'wrong/unsupported model ID',
      targetPresent,
      match,
      decision: `The native OMP catalog advertises ${catalog.count} model(s) but not "${model}". This is an ID/provider-catalog mismatch, not a credential or billing failure; do not change billing.`,
    }
  }
  if (targetPresent === true && selection.mismatch) {
    return {
      branch: 2,
      classification: 'configuration-mapping-mismatch',
      label: 'configuration mapping mismatch',
      targetPresent,
      match,
      decision: `"${model}" is advertised by the native catalog, but a differing selection/default source exists: ${selectionNote(selection, model)}. Review those keys; this tool does not mutate them.${absentSelections.length > 0 ? ' These values name IDs the native catalog does not advertise at all.' : ''}`,
    }
  }
  if (targetPresent === true && selection.confirmed && credential.state === 'missing') {
    return {
      branch: 3,
      classification: 'credential-problem',
      label: 'credential problem',
      targetPresent,
      match,
      decision: `"${model}" is advertised and selected, but read-only credential evidence says: ${credential.detail}. Remediate by signing in on the host; this tool did not run login and did not mutate credentials.${secondary}`,
    }
  }
  if (targetPresent === true && selection.confirmed && response?.signals?.entitlement?.length) {
    const selectionPhrase = selection.explicitSources.length > 0
      ? 'explicitly selected'
      : 'selected by the effective default'
    return {
      branch: 4,
      classification: 'plan-account-entitlement',
      label: 'plan/account entitlement',
      targetPresent,
      match,
      decision: `"${model}" is advertised and ${selectionPhrase}, but the captured response contains plan/quota/entitlement evidence: ${response.signals.entitlement.join(', ')}. Do not spend tokens or alter billing.${secondary}`,
    }
  }
  return {
    branch: 5,
    classification: 'environment-unknown',
    label: 'environment limitation/unknown',
    targetPresent,
    match,
    decision: `The catalog, configuration, credential, and captured-response evidence is inconclusive. Preserve the exact captured 403; no source change is warranted.${secondary}`,
  }
}

/** Run the read-only diagnosis and return the report object. */
export function diagnose(options = {}) {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const model = typeof options.model === 'string' && options.model.length > 0 ? options.model : DEFAULT_TARGET_MODEL
  const commands = []
  const notes = []

  const configCandidates = discoverConfigPaths({
    explicitPath: options.configPath,
    profile: options.profile,
    env,
  }).map((candidate) => {
    const text = safeRead(candidate.path)
    let facts
    if (text !== undefined) {
      try {
        facts = configFacts(parseConfigText(text))
      } catch (error) {
        facts = { error: error.message }
      }
    }
    return {
      ...candidate,
      exists: text !== undefined,
      hasOmp: facts?.omp !== undefined,
      hasLlmCli: facts?.hasLlmCli ?? false,
      error: facts?.error,
      facts,
    }
  })
  const chosenConfig = configCandidates.find((candidate) => candidate.exists) ?? null
  if (!chosenConfig && configCandidates.length > 0) notes.push('no configured llm-cli/profile file was readable; built-in route defaults were used')
  const facts = chosenConfig?.facts ?? {}
  const route = mergeOmpRoute(facts.omp, env)
  const bins = resolvedBins(route)
  if (route.disabled) notes.push('providers.omp is disabled in the selected config')

  const ompConfig = readOmpConfig({ route, env, explicitPath: options.ompConfigPath })
  const catalog = loadCatalog({
    route,
    bins,
    catalogPath: options.catalogPath,
    env,
    cwd,
    noSpawn: options.noSpawn === true,
    runCommand: options.runCommand,
    commands,
    timeoutMs: options.timeoutMs,
    maxBuffer: options.maxBuffer,
  })
  if (!catalog.loaded) notes.push(`native catalog unavailable: ${catalog.reason ?? catalog.error ?? catalog.source}`)
  if (catalog.loaded && !catalog.usable) notes.push('native catalog is empty; model-ID absence cannot be proven from it')

  const status = loadStatus({
    route,
    bins,
    statusPath: options.statusPath,
    withStatus: options.withStatus === true,
    env,
    cwd,
    noSpawn: options.noSpawn === true,
    runCommand: options.runCommand,
    commands,
    catalog,
    timeoutMs: options.timeoutMs,
    maxBuffer: options.maxBuffer,
  })
  const response = loadResponse({ responsePath: options.responsePath })
  const credential = assessCredential({ catalog, status, response })

  const explicitSources = []
  const defaultSources = []
  const inCatalog = (value) => (catalog?.usable ? catalog.ids.has(value) : undefined)
  if (typeof options.selectedModel === 'string' && options.selectedModel.length > 0) {
    explicitSources.push({ key: '--selected-model', value: options.selectedModel, inCatalog: inCatalog(options.selectedModel), explicit: true })
  }
  if (response.model) {
    explicitSources.push({ key: 'captured response model', value: response.model, inCatalog: inCatalog(response.model), explicit: true })
  }
  defaultSources.push({ key: 'providers.omp.defaultModel', value: route.defaultModel, inCatalog: inCatalog(route.defaultModel), explicit: false })
  if (ompConfig.modelRolesDefault) {
    defaultSources.push({ key: 'modelRoles.default', value: ompConfig.modelRolesDefault, inCatalog: inCatalog(ompConfig.modelRolesDefault), explicit: false })
  }
  const explicitMismatch = explicitSources.some((row) => row.value !== model)
  const defaultMismatch = defaultSources.some((row) => row.value !== model)
  const selection = {
    sources: [...explicitSources, ...defaultSources],
    explicitSources,
    defaultSources,
    explicitMismatch,
    defaultMismatch,
    // Explicit request evidence wins. A defaults/model-role mismatch only
    // drives branch 2 when the request itself did not name the target.
    mismatch: explicitSources.length > 0 ? explicitMismatch : defaultMismatch,
    confirmed: explicitSources.length > 0
      ? !explicitMismatch
      : defaultSources.length > 0 && !defaultMismatch,
    secondaryConfiguration: explicitSources.length > 0 && !explicitMismatch && defaultMismatch,
    effective: explicitSources.length > 0 ? explicitSources : defaultSources,
  }

  const branch = branchFor({ model, catalog, selection, credential, response })
  if (!options.catalogPath && !options.noSpawn) notes.push('catalog was read by a read-only OMP command; no prompt was sent')
  if (!response.provided) notes.push('no captured 403 evidence supplied (--response); plan/quota classification is unavailable')
  if (!status.loaded) notes.push(`status evidence not read: ${status.reason ?? status.error ?? status.source}`)

  return {
    readOnly: true,
    generatedAt: new Date().toISOString(),
    targetModel: model,
    classification: branch.classification,
    label: branch.label,
    branch: branch.branch,
    decision: branch.decision,
    evidence: {
      targetInCatalog: branch.targetPresent,
      catalogMatch: branch.match,
      selection,
      credential,
      response: {
        provided: response.provided,
        status: response.status,
        model: response.model,
        signals: response.signals,
        bodySnippet: response.bodySnippet,
      },
    },
    config: {
      source: chosenConfig?.path ?? null,
      sourceKind: chosenConfig?.source ?? null,
      candidates: configCandidates.map((candidate) => ({
        path: candidate.path,
        source: candidate.source,
        exists: candidate.exists,
        hasLlmCli: candidate.hasLlmCli,
        hasOmp: candidate.hasOmp,
        error: candidate.error,
      })),
      harnessDefaultModel: facts.harnessDefault ?? null,
      providersOmp: {
        configured: facts.omp !== undefined,
        disabled: route.disabled === true,
        bin: {
          candidates: bins.candidates,
          chosen: bins.chosen ?? null,
          trusted: bins.trusted,
          exists: bins.exists,
        },
        configPath: route.configPath ?? null,
        defaultModel: route.defaultModel,
        models: modelIds(route.models),
        loginArgs: summarizeLoginArgs(route.loginArgs),
        modelInfoArgs: redactArgv(route.modelInfoArgs),
        statusArgs: redactArgv(route.statusArgs),
      },
    },
    ompConfig: {
      selectedPath: ompConfig.selectedPath,
      modelRolesDefault: ompConfig.modelRolesDefault ?? null,
      candidates: ompConfig.candidates,
      env: {
        OMP_HOME: env.OMP_HOME || null,
        USERPROFILE: env.USERPROFILE || null,
        LOCALAPPDATA: env.LOCALAPPDATA || null,
      },
    },
    catalog: {
      loaded: catalog.loaded,
      usable: catalog.usable === true,
      source: catalog.source,
      fixture: catalog.fixture ?? null,
      command: catalog.command ?? null,
      count: catalog.count ?? null,
      version: catalog.version ?? null,
      targetPresent: branch.targetPresent ?? null,
      nativeSelectors: catalog.entries
        ? [...new Set(catalog.entries.map((entry) => entry.selector).filter(Boolean))]
        : [],
      error: catalog.error ?? null,
      reason: catalog.reason ?? null,
    },
    status: {
      loaded: status.loaded,
      source: status.source,
      fixture: status.fixture ?? null,
      command: status.command ?? null,
      exitStatus: status.exitStatus ?? null,
      error: status.error ?? null,
      reason: status.reason ?? null,
    },
    commandsRun: commands.map((row) => ({ bin: row.bin, argv: redactArgv(row.argv) })),
    notes,
  }
}

function formatText(raw) {
  const report = redactDeep(raw)
  const lines = []
  lines.push('OMP model 403 diagnosis (read-only)')
  lines.push(`Target model: ${report.targetModel}`)
  lines.push(`Classification: [branch ${report.branch}] ${report.label} (${report.classification})`)
  lines.push(`Why: ${report.decision}`)
  lines.push('')
  lines.push('Evidence')
  lines.push(`  llm-cli config: ${report.config.source ?? '(none found; built-in route defaults)'}${report.config.sourceKind ? ` [${report.config.sourceKind}]` : ''}`)
  for (const candidate of report.config.candidates) {
    lines.push(`    candidate ${candidate.path} exists=${candidate.exists} llm-cli=${candidate.hasLlmCli} omp=${candidate.hasOmp}`)
  }
  lines.push(`  providers.omp.configured: ${report.config.providersOmp.configured}`)
  lines.push(`  providers.omp.disabled: ${report.config.providersOmp.disabled}`)
  lines.push(`  providers.omp.defaultModel: ${report.config.providersOmp.defaultModel}`)
  lines.push(`  providers.omp.models: ${report.config.providersOmp.models.length > 0 ? report.config.providersOmp.models.join(', ') : '(unset; catalog fills the picker)'}`)
  lines.push(`  providers.omp.bin: ${report.config.providersOmp.bin.chosen ?? '(unresolved)'} trusted=${report.config.providersOmp.bin.trusted} exists=${report.config.providersOmp.bin.exists}`)
  lines.push(`  providers.omp.configPath: ${report.config.providersOmp.configPath ?? '(unset)'}`)
  lines.push(`  providers.omp.loginArgs: ${report.config.providersOmp.loginArgs.join(' ')}`)
  lines.push(`  providers.omp.modelInfoArgs: ${report.config.providersOmp.modelInfoArgs.join(' ')}`)
  lines.push(`  providers.omp.statusArgs: ${report.config.providersOmp.statusArgs.join(' ')}`)
  lines.push(`  harness agent-default-model: ${report.config.harnessDefaultModel ? `${report.config.harnessDefaultModel.provider ?? '?'}/${report.config.harnessDefaultModel.model ?? '?'}` : '(not configured)'}`)
  lines.push('  OMP config candidates:')
  for (const candidate of report.ompConfig.candidates) {
    lines.push(`    ${candidate.path} exists=${candidate.exists} modelRoles.default=${candidate.modelRolesDefault ?? '(unset)'}`)
  }
  lines.push(`  modelRoles.default: ${report.ompConfig.modelRolesDefault ?? '(unset)'}`)
  lines.push(`  selection evidence:`)
  for (const row of report.evidence.selection.sources) {
    lines.push(`    ${row.key} = ${row.value} (in catalog: ${row.inCatalog === true ? 'yes' : row.inCatalog === false ? 'no' : 'unknown'}; ${row.explicit ? 'explicit request selection' : 'default/config evidence'})`)
  }
  if (report.evidence.selection.secondaryConfiguration) {
    const secondary = report.evidence.selection.defaultSources.filter((row) => row.value !== report.targetModel)
    lines.push(`  secondary configuration evidence (not the explicit request selection): ${secondary.map((row) => `${row.key}="${row.value}"`).join(', ')}`)
  }
  lines.push(`  target in native catalog: ${report.evidence.targetInCatalog === true ? 'yes' : report.evidence.targetInCatalog === false ? 'no' : 'unknown'}`)
  lines.push(`  native catalog: ${report.catalog.loaded ? `${report.catalog.count} model(s)` : `unavailable (${report.catalog.reason ?? report.catalog.error ?? report.catalog.source})`} source=${report.catalog.source}${report.catalog.fixture ? ` fixture=${report.catalog.fixture}` : ''}`)
  if (report.catalog.nativeSelectors.length > 0) {
    const selectors = [...report.catalog.nativeSelectors].sort((a, b) => (
      a === report.targetModel ? -1 : b === report.targetModel ? 1 : a.localeCompare(b)
    ))
    const shown = selectors.slice(0, 12)
    lines.push(`  native catalog selectors: ${shown.join(', ')}${selectors.length > shown.length ? ` (+${selectors.length - shown.length} more; use --json for all)` : ''}`)
  }
  if (report.evidence.catalogMatch) {
    lines.push(`  catalog match: selector=${report.evidence.catalogMatch.selector ?? '?'} provider=${report.evidence.catalogMatch.provider ?? '?'} name=${report.evidence.catalogMatch.name ?? '?'}`)
  }
  lines.push(`  credential: ${report.evidence.credential.state} (${report.evidence.credential.source}; ${report.evidence.credential.detail})`)
  lines.push(`  captured 403: ${report.evidence.response.provided ? `status=${report.evidence.response.status ?? 'unknown'} model=${report.evidence.response.model ?? 'unknown'}` : '(not supplied)'}`)
  if (report.evidence.response.provided) {
    const signals = [
      ...report.evidence.response.signals.credential.map((item) => `credential:${item}`),
      ...report.evidence.response.signals.entitlement.map((item) => `entitlement:${item}`),
    ]
    lines.push(`  response signals: ${signals.length > 0 ? signals.join(', ') : '(none recognized)'}`)
    if (report.evidence.response.bodySnippet) lines.push(`  response body: ${report.evidence.response.bodySnippet}`)
  }
  lines.push(`  commands run: ${report.commandsRun.length === 0 ? '(none)' : report.commandsRun.map((row) => `${row.bin} ${row.argv.join(' ')}`).join(' | ')}`)
  if (report.notes.length > 0) {
    lines.push('  notes:')
    for (const note of report.notes) lines.push(`    - ${note}`)
  }
  lines.push('')
  lines.push('No model turn, login, logout, credential write, config write, or billing change was performed.')
  return lines.join('\n')
}

/** Format a diagnosis as text (default) or JSON, always redacted. */
export function formatReport(diagnosis, { json = false } = {}) {
  if (json) return JSON.stringify(redactDeep(diagnosis), null, 2)
  return formatText(diagnosis)
}

const USAGE = `Read-only OMP model diagnosis

Usage: node scripts/diagnose-omp-model.mjs [options]

  --config <file>         llm-cli/profile cordis.patch.yml (or config JSON)
  --profile <name>        profile under ~/.dsh/profiles to inspect
  --omp-config <file>     explicit OMP agent/config.yml
  --model <id>            target model (default ${DEFAULT_TARGET_MODEL})
  --selected-model <id>   model the failing request selected, if known
  --catalog <file>        captured "omp models --json" output (no spawn)
  --status <file>         captured "omp status" output (no spawn)
  --response <file>       captured 403 JSON ({status,body,headers,model}) or text
  --no-spawn              never start a subprocess
  --with-status           also run the configured read-only status command
  --json                  machine-readable report
  --help                  show this help

Only "omp models --json", "omp status" (and --version) are ever spawned, with no
prompt. Secrets and authorization headers are redacted from all output.`

export function parseArgs(argv) {
  const options = { noSpawn: false, withStatus: false, json: false, help: false }
  const valueFlags = new Map([
    ['--config', 'configPath'],
    ['--omp-config', 'ompConfigPath'],
    ['--model', 'model'],
    ['--selected-model', 'selectedModel'],
    ['--catalog', 'catalogPath'],
    ['--status', 'statusPath'],
    ['--response', 'responsePath'],
    ['--profile', 'profile'],
  ])
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--no-spawn') options.noSpawn = true
    else if (arg === '--with-status') options.withStatus = true
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (valueFlags.has(arg)) {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`)
      options[valueFlags.get(arg)] = value
      index += 1
    } else {
      throw new Error(`unknown option: ${arg}`)
    }
  }
  return options
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const diagnosis = diagnose(options)
  process.stdout.write(`${formatReport(diagnosis, { json: options.json })}\n`)
  return 0
}

const invokedDirectly = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (invokedDirectly) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`diagnose-omp-model: ${redactText(error?.message ?? error)}\n`)
    process.exitCode = 2
  }
}
