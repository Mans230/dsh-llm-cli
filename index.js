/**
 * dsh-llm-cli — DeepSeek Harness LLM provider routes backed by agent CLIs.
 *
 * Routes:
 *   opencode  -> the OpenCode CLI  (`opencode run --model <m> --format json`)
 *   grok      -> the Grok Build CLI (`grok -p <prompt> -m <m> --output-format streaming-json`)
 *   codex     -> the OpenAI Codex app-server (streamed JSON-RPC over stdio)
 *   omp       -> the omp CLI (`omp -p --mode json --model <m>`)
 *   hermes    -> the Hermes Agent CLI (`hermes chat --query-file ... --format stream-json`)
 *
 * The CLI owns authentication and model access; this adapter only maps the
 * harness message/stream vocabulary onto one headless CLI turn. The CLI agent
 * runs in the session workspace. Text streams incrementally; offered harness
 * tools use a validated JSON relay, and attachments use CLI image transports.
 *
 * Every route is optional; a profile patch supplies `config.providers`.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  posix,
  resolve,
  win32,
} from 'node:path'
import { fileURLToPath } from 'node:url'
import { DASHBOARD_REFRESH_MS, DASHBOARD_REFRESH_SECONDS } from './refresh.js'
import { acquireSessionLock } from './src/command-bridge/session-lock.js'
import { createOmpSessions, defaultOmpSessionRoot } from './src/command-bridge/providers/omp-session.js'
import {
  createCodexSessions,
  isMissingCodexThreadError,
  normalizeCodexBinding,
  sameCodexBinding,
} from './src/command-bridge/providers/codex-session.js'
import { createOmpBridge, createOmpCatalogLoader } from './src/command-bridge/providers/omp.js'
import { createGrokBridge } from './src/command-bridge/providers/grok.js'
import {
  OPENCODE_PROBE_VERSION,
} from './src/command-bridge/providers/opencode.js'
import { createHermesBridge } from './src/command-bridge/providers/hermes.js'
import { createManagedOpencodeBridge } from './src/command-bridge/opencode-host.js'
import { createOpencodeServerManager } from './src/command-bridge/opencode-server.js'
import {
  createCodexBridge,
  createCodexProtocolClient,
  dshSessionIdFromAgent,
} from './src/command-bridge/providers/codex.js'
import { createSessionMap, defaultSessionMapFile } from './src/command-bridge/session-map.js'
import { createCommandBridge, setCommandBridge } from './src/command-bridge/bridge.js'
import {
  extractOpencodeKey,
  normalizeCodexLimits,
  normalizeGrokBudget,
  normalizeHermesUsage,
  normalizeOmpUsage,
  probeOpencodeGoUsage,
  sanitizeQuotaText,
  unavailableQuota,
  QUOTA_TTL_MS as LINK_QUOTA_TTL_MS,
} from './src/provider-quota.js'
import { wireAccounts } from './src/accounts/wiring.js'
import { applyAccountLaunch } from './src/accounts/launch.js'
import { runCapture as accountsTransportCapture } from './src/accounts/transport.js'
import { createAccountsApi } from './src/accounts/api.js'
import { createAccountsRead } from './src/accounts/api-read.js'
import { createAccountsManager } from './src/accounts/manager.js'
import { createPendingManager } from './src/accounts/pending.js'

export const name = 'llm-cli'
export const inject = ['llm']

const DEFAULT_CONTEXT_WINDOW = 200000
const LIST_TTL_MS = 5 * 60 * 1000
/** Windows caps a whole command line near 32 KiB; longer prompts go through a file. */
const ARG_PROMPT_LIMIT = 20000
/** File-backed routes repeat what a prompt file is for, in one voice. */
const NEXT_REPLY_INSTRUCTION = 'Write only the next assistant message the transcript asks for. Do not comment on the file or the transcript format.'
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000
/** Model-limit lookups read the CLI's own cache; a short TTL keeps them cheap. */
const LIMITS_TTL_MS = 60 * 1000
/** A sign-in probe spawns the CLI, so the dashboard reuses a recent answer. */
// The dashboard refreshes every 30 s; probing every refresh re-spawns slow CLIs.
const ROUTE_FACTS_TTL_MS = 5 * 60 * 1000
/** One CLI status probe answers every link on that CLI; keep it briefly warm. */
const LINK_STATUS_TTL_MS = 5000
/** Reading the CLIs' own usage (grok session files, `opencode stats`) is cached. */
// Usage accounting changes slowly; keep it warm across several page refreshes.
const CLI_USAGE_TTL_MS = 5 * 60 * 1000
/** The Grok CLI records cost in ticks of 1e-10 USD. */
const TICKS_PER_USD = 1e10
/** How long a device-code sign-in may wait for a human before it is closed. */
const DEFAULT_SIGN_IN_TTL_MS = 10 * 60 * 1000
/** A dashboard token shorter than this is not worth calling a secret. */
const MIN_DASHBOARD_TOKEN = 16
/** Where an update check reads the published version from. */
const UPDATE_SOURCE = 'https://raw.githubusercontent.com/Mans230/dsh-llm-cli/main/package.json'
/** A check result is reused this long, so a click cannot hammer the source. */
const UPDATE_TTL_MS = 10 * 60 * 1000
/** Keep only the tail of CLI diagnostics; a chatty CLI must not grow memory without bound. */
const MAX_DIAGNOSTIC_BYTES = 64 * 1024
/** A captured catalog/report larger than this is a broken probe, not a payload. */
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024
/** The turn buffer keeps a head and a tail; beyond this it is only diagnostics. */
const MAX_TURN_STDOUT_BYTES = 1024 * 1024
/** A recovered plain-text answer is capped at this size. */
const MAX_PLAIN_ANSWER_BYTES = 256 * 1024
/** After a child exits, stop waiting for pipes a grandchild may still hold. */
const CLOSE_GRACE_MS = 250
/** How long an install command may run before it is killed. */
const UPDATE_TIMEOUT_MS = 3 * 60 * 1000
/** How often an auto-updating install looks for a new version. */
const DEFAULT_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000

/** Resolve a path under %APPDATA% without importing when the env var is absent. */
function appDataPath(...parts) {
  const base = process.env.APPDATA
  return base ? join(base, ...parts) : undefined
}

/** Resolve a path under the user profile without importing when it is absent. */
function profilePath(...parts) {
  const base = process.env.USERPROFILE ?? process.env.HOME
  return base ? join(base, ...parts) : undefined
}

/** Resolve a path under %LOCALAPPDATA% without importing when it is absent. */
function localAppDataPath(...parts) {
  const base = process.env.LOCALAPPDATA
  return base ? join(base, ...parts) : undefined
}

/** Resolve a path under HERMES_HOME without importing when it is absent. */
function hermesHomePath(...parts) {
  const base = process.env.HERMES_HOME
  return base ? join(base, ...parts) : undefined
}

/**
 * Read-only probes only need enough environment to find the CLI and its own
 * config, so they must not inherit the harness's whole environment: that would
 * hand every API key and token to a child that only prints a report.
 *
 * Kept on purpose: PATH/PATHEXT/ComSpec/SystemRoot let Windows resolve a
 * launcher, TEMP/TMP let it write a socket or lock file, HOME/USERPROFILE
 * locate a POSIX profile. The CLI's own config roots are kept too:
 * HERMES_HOME (Hermes' override), LOCALAPPDATA/APPDATA (the Windows default
 * install and config root) and XDG_CONFIG_HOME/XDG_DATA_HOME (POSIX).
 */
const PROBE_ENV_KEYS = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE',
  'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'HERMES_HOME', 'HERMES_CONFIG', 'HERMES_CONFIG_DIR', 'HERMES_PROFILE',
  // A non-secret config root: the quota probe must read the same home the
  // linked Codex credential was written to.
  'CODEX_HOME',
]

function probeEnv(source = process.env) {
  const env = {}
  for (const key of PROBE_ENV_KEYS) {
    if (typeof source[key] === 'string') env[key] = source[key]
  }
  return env
}

/**
 * Candidate locations for the Codex CLI. The npm package ships a native
 * executable under a platform-specific vendor folder; the bare `codex` on PATH
 * is the `.cmd` shim, which Node cannot spawn without a shell, so the real
 * `codex.exe` is preferred and the shim is only a last resort.
 */
function codexBinCandidates() {
  return [
    // The Codex app's own installer puts the signed-in executable here; the
    // npm package's vendor copy is often absent or stale. Prefer the installer
    // so `codex login status` reads the account the user actually signed in.
    localAppDataPath('Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
    appDataPath(
      'npm',
      'node_modules',
      '@openai',
      'codex',
      'node_modules',
      '@openai',
      'codex-win32-x64',
      'vendor',
      'x86_64-pc-windows-msvc',
      'bin',
      'codex.exe',
    ),
    profilePath('.codex', 'bin', 'codex.exe'),
    'codex',
  ].filter(Boolean)
}

/**
 * Candidate locations for the Hermes Agent CLI. The Windows source installer
 * publishes a native launcher under %LOCALAPPDATA%\\hermes\\bin; POSIX source
 * installs expose a `hermes` symlink in ~/.local/bin. A bare command name is
 * the last resort so a package-managed or PATH install still resolves.
 */
function hermesBinCandidates() {
  return [
    hermesHomePath('bin', 'hermes.exe'),
    hermesHomePath('bin', 'hermes.cmd'),
    hermesHomePath('bin', 'hermes'),
    localAppDataPath('hermes', 'bin', 'hermes.exe'),
    localAppDataPath('hermes', 'bin', 'hermes.cmd'),
    profilePath('.local', 'bin', 'hermes.exe'),
    profilePath('.local', 'bin', 'hermes'),
    profilePath('.hermes', 'bin', 'hermes'),
    'hermes',
  ].filter(Boolean)
}

/**
 * Built-in route defaults. A profile patch may override any field; `bin` is a
 * candidate list tried in order, so a bare command name still works when the
 * CLI is on PATH.
 */
function defaultRoutes() {
  return {
    opencode: {
      displayName: 'OpenCode (CLI)',
      bin: [appDataPath('npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'), 'opencode'],
      listArgs: ['models'],
      modelInfoArgs: ['api', 'GET', '/api/model'],
      contextWindowCap: 500000,
      preserveFreeContext: true,
      defaultModel: 'opencode/deepseek-v4.1-flash-free',
      // `opencode run --file` rejects attachments larger than 10 MiB.
      imageMaxBytes: 10 * 1024 * 1024,
      parseList: parseOpencodeList,
      parseLine: parseOpencodeLine,
      buildArgs: (model, prompt, promptFile, execution = {}) => {
        if (execution.variant) model = `${model}#${execution.variant}`
        // --thinking enables reasoning events in --format json; --archived keeps
        // scripted turns out of the interactive session picker.
        const flags = ['run', '--model', model, '--format', 'json', '--thinking', '--archived']
        return execution.images?.length
          ? [
              ...flags,
              promptFile ? `The attached files include the conversation transcript. ${NEXT_REPLY_INSTRUCTION}` : prompt,
              '--file', execution.images[0],
              ...(promptFile ? ['--file', promptFile] : []),
            ]
          : promptFile
          ? [...flags, `The attached file is the conversation transcript. ${NEXT_REPLY_INSTRUCTION}`, '--file', promptFile]
          : [...flags, prompt]
      },
    },
    grok: {
      displayName: 'Grok (CLI)',
      // POSIX installs publish `~/.grok/bin/grok` without the Windows suffix.
      bin: [profilePath('.grok', 'bin', 'grok.exe'), profilePath('.grok', 'bin', 'grok'), 'grok'],
      listArgs: ['models'],
      defaultModel: 'grok-4.7',
      parseList: parseGrokList,
      parseLine: parseGrokLine,
      imageTransport: 'acp',
      buildArgs: (model, prompt, promptFile, execution = {}) => {
        const effort = execution.effort ? ['--reasoning-effort', execution.effort] : []
        // Text mode runs unattended, so the CLI gets the read-only sandbox, no
        // interactive permission prompts, no web tools and no subagent spawn;
        // each flag is confirmed by the installed `grok --help`. ACP image mode
        // negotiates its own session and keeps the published `agent stdio` list.
        const sandbox = ['--sandbox', 'read-only', '--permission-mode', 'dontAsk', '--disable-web-search', '--no-subagents']
        return execution.images?.length
          // Agent mode parses --reasoning-effort on the `agent` subcommand.
          ? ['agent', ...effort, '-m', model, 'stdio']
          : promptFile
          ? [...effort, '--prompt-file', promptFile, '-m', model, ...sandbox, '--output-format', 'streaming-json']
          : [...effort, '-p', prompt, '-m', model, ...sandbox, '--output-format', 'streaming-json']
      },
    },
    omp: {
      displayName: 'OMP (CLI)',
      bin: [
        localAppDataPath('Tern', 'omp', 'bin', 'omp.exe'),
        localAppDataPath('omp', 'omp.exe'),
        profilePath('.local', 'bin', 'omp.exe'),
        profilePath('.local', 'bin', 'omp'),
        'omp',
      ].filter(Boolean),
      modelInfoArgs: ['models', '--json'],
      // The catalog branch fills the picker. If it cannot answer, the generic
      // discovery step must not spawn `omp` with no arguments (interactive
      // mode); fall back to defaultModel instead.
      readModels: () => [],
      // omp has no generic `auth status`; a usable catalog is the honest
      // signed-in signal, and the dashboard already needs it for limits.
      signedInFromCatalog: true,
      defaultModel: 'openai-codex/gpt-6.1-sol',
      parseLine: parseOmpLine,
      // omp's documented attachment cap is 5 MiB, so reject at the route
      // boundary instead of letting a larger file fail late inside omp.
      imageMaxBytes: 5 * 1024 * 1024,
      // omp reads a piped prompt exactly for text-only turns. When images are
      // attached, the prompt must travel with the @file argv elements: omp can
      // ignore piped stdin once an argv message exists.
      promptStdin: true,
      plainTextFallback: false,
      buildArgs: (model, prompt, promptFile, execution = {}) => {
        const args = ['-p', '--mode', 'json']
        if (execution.ompSession?.sessionDir) args.push('--session-dir', execution.ompSession.sessionDir)
        if (execution.ompSession?.resumeId) args.push('--resume', execution.ompSession.resumeId)
        args.push('--no-title', '--model', model)
        if (execution.effort) args.push('--thinking', execution.effort)
        if (execution.images?.length) {
          args.push(...execution.images.map((file) => `@${file}`))
          args.push(promptFile ? `@${promptFile}` : prompt)
        }
        return args
      },
    },
    hermes: {
      displayName: 'Hermes Agent (CLI)',
      bin: hermesBinCandidates(),
      // Hermes has no non-interactive model catalog command. The configured
      // default model is the one honest answer; pin `models` to offer more.
      listArgs: ['config', 'get', 'model.default', '--json'],
      parseList: parseHermesModelList,
      parseLine: parseHermesLine,
      // Always write the transcript to a file: Hermes reads it verbatim and
      // the Windows command line stays far below its length limit.
      promptMode: 'file',
      // The gateway chat path rejects --image (hermes >= 0.23.6); image turns
      // belong to the Hermes TUI/Desktop. Reject them here with a clear limit.
      imageLimit: 0,
      // The documented protocol always ends with a `result`; a process that
      // exits after partial deltas is a failed turn, not a short answer.
      terminalEvent: true,
      buildArgs: (model, prompt, promptFile, execution = {}) => {
        const query = promptFile ? ['--query-file', promptFile] : ['-q', prompt]
        const args = ['chat', ...query, '--format', 'stream-json', '--oneshot', '-m', model, '--source', execution.source ?? 'tool']
        if (execution.provider) args.push('--provider', execution.provider)
        if (execution.effort) args.push('--reasoning', execution.effort)
        // The harness SIGKILLs at timeoutMs; a run budget just inside that used
        // to let Hermes wrap up and still emit its terminal result. The gateway
        // chat path (hermes >= 0.23.6) rejects `--run-budget` as an unsupported
        // option (hermes_cli/gateway_chat.py `_UNSUPPORTED`) and tells callers
        // to set `agent.run_budget_seconds` in hermes' config.yaml instead —
        // so never pass it here. `--max-turns` stays on the gateway's allowed
        // policy list; only pass it when a finite value is configured.
        if (Number.isFinite(execution.maxTurns) && execution.maxTurns > 0) {
          args.push('--max-turns', String(Math.floor(execution.maxTurns)))
        }
        if (execution.yolo) args.push('--yolo')
        // `--image` is also rejected by the gateway chat path; the route's zero
        // image limit stops attachments before a spawn.
        return args
      },
    },
    codex: {
      displayName: 'Codex (CLI)',
      bin: codexBinCandidates(),
      // Codex has no `models` listing command; it caches the account's catalog
      // at `~/.codex/models_cache.json`, which `readModels` reads. A profile
      // patch may instead pin `providers.codex.models`.
      readModels: () => readCodexModelList(),
      defaultModel: 'gpt-6.1-sol',
      parseLine: parseCodexLine,
      buildArgs: (model, prompt, promptFile, execution = {}) => {
        const args = promptFile
          ? [
              'exec',
              '--json',
              '--skip-git-repo-check',
              '--color',
              'never',
              '-s',
              execution.sandbox ?? 'read-only',
              '-m',
              model,
              `The attached file is the conversation transcript. Read it (${promptFile}). ${NEXT_REPLY_INSTRUCTION}`,
            ]
          : ['exec', '--json', '--skip-git-repo-check', '--color', 'never', '-s', execution.sandbox ?? 'read-only', '-m', model, prompt]
        args.splice(1, 0, ...(execution.images ?? []).flatMap((file) => ['--image', file]))
        if (execution.effort) args.splice(1, 0, '-c', `model_reasoning_effort=${JSON.stringify(execution.effort)}`)
        if (execution.serviceTier) args.splice(1, 0, '-c', `service_tier=${JSON.stringify(execution.serviceTier)}`)
        return args
      },
    },
  }
}

/**
 * The omp CLI publishes its complete chat catalog as JSON, including exact
 * selectors (`provider/model`), context windows, output limits, thinking levels
 * and input modalities. The dashboard and model picker read it once per TTL;
 * `resolveModel` uses the same cache so limits do not need a per-model process.
 */
const OMP_CATALOG_TTL_MS = LIST_TTL_MS

/** Read omp's catalog. The adapter owns the per-configuration cache. */
async function readOmpCatalog(route, cwd) {
  const { code, stdout } = await runCapture(route, route?.modelInfoArgs ?? ['models', '--json'], {
    cwd,
    timeoutMs: 30000,
  })
  if (code !== 0) throw new Error(`omp models --json failed (exit ${code ?? 'null'})`)
  const payload = JSON.parse(stdout)
  const byModel = {}
  for (const entry of Array.isArray(payload?.models) ? payload.models : []) {
    if (!entry || (entry.kind && entry.kind !== 'chat')) continue
    const id = typeof entry.selector === 'string' && entry.selector.length > 0
      ? entry.selector
      : typeof entry.provider === 'string' && typeof entry.id === 'string'
        ? `${entry.provider}/${entry.id}`
        : entry.id
    if (typeof id !== 'string' || id.length === 0) continue
    byModel[id] = {
      name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : id,
      contextWindow: firstNumber(entry.contextWindow),
      maxOutputTokens: firstNumber(entry.maxTokens),
      thinking: Array.isArray(entry.thinking)
        ? [...new Set(entry.thinking.filter((level) => typeof level === 'string' && level.length > 0))]
        : [],
      image: Array.isArray(entry.input) && entry.input.includes('image'),
    }
  }
  return byModel
}

/**
 * The Grok Build CLI caches the model catalog it fetched from its own proxy,
 * limits included: `context_window`, the larger `context_windows` an account
 * may unlock, and `max_completion_tokens`. Reading that cache is the only
 * source of real per-model limits a CLI-backed route has. The CLI publishes no
 * subscription quota, no remaining-request count and no reset time, so no
 * "remaining" figure exists to report.
 */
function readGrokModelLimits(file = profilePath('.grok', 'models_cache.json')) {
  if (!file || !existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const limits = Object.create(null)
    for (const [id, entry] of Object.entries(parsed?.models ?? {})) {
      const info = entry?.info ?? {}
      const published = Number.isSafeInteger(info.context_window) && info.context_window > 0
        ? info.context_window
        : undefined
      const windows = (Array.isArray(info.context_windows) ? info.context_windows : [])
        .filter((window) => Number.isSafeInteger(window) && window > 0)
      limits[id] = {
        // `context_window` is the published default; `context_windows` lists
        // the windows an account may unlock, so their maximum stands in when
        // no default window is published.
        contextWindow: published ?? (windows.length > 0 ? Math.max(...windows) : undefined),
        providerContextWindow: published,
        maxOutputTokens:
          typeof info.max_completion_tokens === 'number' && info.max_completion_tokens > 0
            ? info.max_completion_tokens
            : undefined,
        supportsReasoningEffort: info.supports_reasoning_effort === true ? true
          : info.supports_reasoning_effort === false ? false
          : undefined,
        reasoningEfforts: Array.isArray(info.reasoning_efforts)
          ? [...new Set(info.reasoning_efforts
            .map((level) => (typeof level?.id === 'string' ? level.id : undefined))
            .filter((id) => typeof id === 'string' && id.length > 0))]
          : undefined,
        source: 'grok models cache',
      }
    }
    return limits
  } catch {
    return {}
  }
}

/** Fields a token/cost accumulator carries, in the order the UI shows them. */
const USAGE_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
  'totalTokens',
  'modelCalls',
  'costUsd',
  'turns',
]

function blankUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    modelCalls: 0,
    costUsd: 0,
    turns: 0,
  }
}

/**
 * The shape every CLI usage view returns, whether or not the CLI could answer.
 * `capabilities` says what that CLI actually reports, so a consumer can show a
 * dash instead of inventing a zero. `costReason` explains a `cost: false`.
 */
function blankCliUsage(source, capabilities) {
  return {
    available: false,
    source,
    ...blankUsage(),
    sessions: [],
    sessionCount: 0,
    models: [],
    daily: [],
    note: '',
    mix: tokenMix({}, { cacheInInput: false }),
    capabilities: capabilities ?? { cost: false, rateLimits: false, perStep: false },
  }
}

/**
 * Split a view's counters into slices that add up to its total. The CLIs
 * disagree about where cache reads live: OpenCode counts them beside input,
 * Grok and Codex count them inside it. Reasoning is reported separately by all
 * three and is never a slice, so the parts always sum to the whole.
 */
function tokenMix(usage, { cacheInInput }) {
  const cache = toCount(usage?.cacheReadTokens)
  const input = Math.max(0, toCount(usage?.inputTokens) - (cacheInInput ? cache : 0))
  const output = toCount(usage?.outputTokens)
  return {
    total: input + output + cache,
    slices: [
      { key: 'input', label: 'Input', value: input },
      { key: 'output', label: 'Output', value: output },
      { key: 'cache', label: 'Cache read', value: cache },
    ],
  }
}

/** Add the numeric usage fields of `source` into `target` in place. */
function addUsage(target, source) {
  for (const field of USAGE_FIELDS) {
    const value = source?.[field]
    if (typeof value === 'number' && Number.isFinite(value)) target[field] = (target[field] ?? 0) + value
  }
  // Completeness is a flag, not a counter: a combined total is known only when
  // every contributor reported a cost.
  if (source?.costKnown !== undefined) {
    target.costKnown = target.costKnown === undefined
      ? source.costKnown
      : target.costKnown && source.costKnown
  }
  return target
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Turn a Grok `usage.json` session block into the accumulator shape. The file
 * counts cached input inside `inputTokens`, and a per-model block has no total
 * of its own, so the total is derived from the counters.
 */
function grokSessionUsage(block) {
  // A missing or partial cost is not free: leave it undefined so the card can
  // show a dash instead of a confident $0.00.
  const costKnown = Number.isFinite(block.costUsdTicks)
    && block.costIsPartial !== true
    && block.usageIsIncomplete !== true
  const usage = {
    inputTokens: toCount(block.inputTokens),
    outputTokens: toCount(block.outputTokens),
    cacheReadTokens: toCount(block.cachedReadTokens),
    cacheWriteTokens: toCount(block.cacheCreationTokens),
    reasoningTokens: toCount(block.reasoningTokens),
    modelCalls: toCount(block.modelCalls),
    costUsd: costKnown ? block.costUsdTicks / TICKS_PER_USD : undefined,
  }
  usage.totalTokens = tokenMix(usage, { cacheInInput: true }).total
  usage.costKnown = costKnown
  return usage
}

/**
 * A Map with both a file-count and a retained-source-byte budget. Parse caches
 * used to evict only when their entry count reached a maximum, so a handful of
 * large session histories could still hold hundreds of megabytes. Eviction is
 * least-recently-read, so an active session is not dropped just because it was
 * first seen early.
 */
function cacheByteBudget() {
  const raw = Number(process.env.DSH_LLM_CLI_USAGE_CACHE_MAX_BYTES)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 64 * 1024 * 1024
}
const USAGE_CACHE_MAX_BYTES = cacheByteBudget()

class BoundedUsageCache {
  constructor(maxCount, maxBytes = USAGE_CACHE_MAX_BYTES) {
    this.entries = new Map()
    this.maxCount = maxCount
    this.maxBytes = maxBytes
    this.bytes = 0
  }

  get size() {
    return this.entries.size
  }

  get(key) {
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    // Recency refresh: eviction is least-recently-read, not least-recently-set.
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry
  }

  set(key, entry) {
    const bytes = Number.isFinite(entry?.bytes) ? entry.bytes : 0
    const previous = this.entries.get(key)
    if (previous) {
      this.entries.delete(key)
      this.bytes -= Number.isFinite(previous.bytes) ? previous.bytes : 0
    }
    while (this.entries.size > 0 && (this.entries.size >= this.maxCount || this.bytes + bytes > this.maxBytes)) {
      const oldest = this.entries.keys().next().value
      const removed = this.entries.get(oldest)
      this.entries.delete(oldest)
      this.bytes -= Number.isFinite(removed?.bytes) ? removed.bytes : 0
    }
    // A single entry larger than the whole budget is read but never retained.
    if (this.entries.size >= this.maxCount || this.bytes + bytes > this.maxBytes) return false
    this.entries.set(key, entry)
    this.bytes += bytes
    return true
  }

  clear() {
    this.entries.clear()
    this.bytes = 0
  }

  stats() {
    return { count: this.entries.size, bytes: this.bytes, maxCount: this.maxCount, maxBytes: this.maxBytes }
  }
}

/**
 * The Grok Build CLI persists real token and cost accounting per session at
 * `<grokHome>/sessions/<encoded-cwd>/<sessionId>/usage.json`. Reading those
 * files is the one place a Grok *usage* total exists (the CLI exports no
 * subscription quota, so there is still no "remaining" figure to show).
 * `costUsdTicks` is cost in units of 1e-10 USD.
 */
const GROK_SESSION_CACHE_MAX = 4000
/** file path -> { key: content digest, value: parsed JSON | null, bytes } */
const grokSessionCache = new BoundedUsageCache(GROK_SESSION_CACHE_MAX)

/**
 * Parse one Grok `usage.json` file. Reuse the parsed value when bytes match:
 * a same-size rewrite can leave the filesystem timestamp unchanged.
 */
function readGrokSessionFile(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  usageParseReads += 1
  const key = createHash('sha256').update(text).digest('hex')
  const cached = grokSessionCache.get(file)
  if (cached && cached.key === key) return cached.value
  let value
  try {
    value = JSON.parse(text)
  } catch {
    value = null
  }
  grokSessionCache.set(file, { key, value, bytes: Buffer.byteLength(text) })
  return value
}

function readGrokCliUsage(dir) {
  const empty = {
    ...blankCliUsage('grok session usage.json files', {
      cost: false,
      costReason: 'the Grok CLI has not recorded a session on this host yet',
      rateLimits: false,
      perStep: false,
    }),
    dir: dir ?? '',
  }
  if (!dir || !existsSync(dir)) return { ...empty, note: 'grok sessions directory not found' }
  let workspaces = []
  try {
    workspaces = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dir, entry.name))
  } catch (error) {
    return { ...empty, note: `could not read ${dir}: ${error?.message ?? error}` }
  }
  const totals = blankUsage()
  const byModel = new Map()
  const byDay = new Map()
  const sessions = []
  let sessionCount = 0
  for (const workspace of workspaces) {
    let sessionIds = []
    try {
      sessionIds = readdirSync(workspace, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch {
      continue
    }
    for (const id of sessionIds) {
      const file = join(workspace, id, 'usage.json')
      const parsed = readGrokSessionFile(file)
      const block = parsed?.session
      if (!block || typeof block !== 'object') continue
      sessionCount += 1
      const usage = grokSessionUsage(block)
      addUsage(totals, usage)
      totals.turns += toCount(block.turnCount) || 1
      for (const [model, entry] of Object.entries(block.modelUsage ?? {})) {
        const row = byModel.get(model) ?? { id: model, ...blankUsage() }
        addUsage(row, grokSessionUsage(entry))
        row.turns += toCount(entry.modelCalls) || 1
        byModel.set(model, row)
      }
      const sessionTurns = []
      for (const turn of Array.isArray(parsed.turns) ? parsed.turns : []) {
        // The turn's own stamp is kept so a later window can filter turns
        // before day bucketing; a turn without one falls back to the session
        // stamp, and one with neither time stays out of the daily chart.
        const at = firstNumber(turn?.endedAt, Date.parse(turn?.endedAt ?? ''), Date.parse(parsed.updatedAt ?? '')) ?? 0
        if (!(at > 0)) continue
        const turnUsage = grokSessionUsage(turn)
        const date = new Date(at).toISOString().slice(0, 10)
        const day = byDay.get(date) ?? { date, ...blankUsage() }
        addUsage(day, turnUsage)
        day.turns += 1
        byDay.set(date, day)
        sessionTurns.push({ at, date, ...turnUsage })
      }
      sessions.push({
        id,
        workspace: basename(workspace),
        endedAt: Date.parse(parsed.updatedAt ?? '') || Date.parse(block.endedAt ?? '') || 0,
        model: typeof block.primaryModelId === 'string' ? block.primaryModelId : '',
        models: Object.entries(block.modelUsage ?? {}).map(([modelId, entry]) => ({
          id: modelId,
          ...grokSessionUsage(entry),
          turns: toCount(entry.modelCalls) || 1,
        })),
        // The turns as timestamped rows, so a window can rebuild its day chart
        // from exactly the sessions the window keeps.
        turnEvents: sessionTurns,
        ...usage,
        turns: toCount(block.turnCount) || 1,
      })
    }
  }
  sessions.sort((left, right) => right.endedAt - left.endedAt)
  const models = [...byModel.values()].sort((left, right) => right.totalTokens - left.totalTokens)
  const daily = [...byDay.values()].sort((left, right) => (left.date < right.date ? -1 : 1))
  const available = sessionCount > 0
  // The CLI may omit cost for a session (or mark it partial). Only claim a
  // cost figure when every counted session actually reported one.
  // The session file counts cached input inside inputTokens.
  const mix = tokenMix(totals, { cacheInInput: true })
  return {
    ...empty,
    available,
    ...totals,
    totalTokens: mix.total,
    mix,
    sessions,
    // Grok's persisted model totals are session aggregates. Their placement is
    // explicitly identified as session last activity, never exact turn timing.
    timeline: sessions.flatMap(session => session.models.map(model => ({ at: session.endedAt, model: model.id, ...model }))),
    timelinePrecision: 'session',
    sessionCount,
    models,
    daily,
    note: available ? '' : 'no grok session usage recorded yet',
    capabilities: grokCostCapabilities(empty.capabilities, sessions),
  }
}

function grokCostCapabilities(capabilities, sessions) {
  const cost = sessions.length > 0 && sessions.every((session) => session.costKnown === true)
  return {
    ...capabilities,
    cost,
    costReason: cost ? undefined : sessions.length > 0
      ? 'the Grok CLI did not report a cost for these sessions'
      : 'no Grok sessions were recorded in this range',
  }
}

/**
 * Project the full Grok usage onto a trailing window (for example the last 7
 * days). The per-model totals and the recent list are recomputed over the same
 * window so they agree with the headline numbers. The day chart is rebuilt from
 * each windowed session's timestamped turns — filtering sessions before day
 * bucketing keeps pre-cutoff sessions out of the chart and makes the daily sums
 * equal the window total, while each turn still lands on its own day. A
 * non-positive window means "all". The full session list is kept so plans can
 * still measure their own billing period.
 */
function windowGrokUsage(full, sinceMs, windowDays = 0) {
  const window = windowCliUsage(full, sinceMs, 'grok', windowDays)
  if (!window?.sessions || !(sinceMs > 0)) return window
  const byDay = new Map()
  for (const session of window.sessions) {
    for (const event of session.turnEvents ?? []) {
      const day = byDay.get(event.date) ?? { date: event.date, ...blankUsage() }
      addUsage(day, event)
      day.turns += 1
      byDay.set(event.date, day)
    }
  }
  return {
    ...window,
    daily: [...byDay.values()].sort((left, right) => (left.date < right.date ? -1 : 1)),
    capabilities: grokCostCapabilities(full.capabilities, window.sessions),
  }
}

/**
 * Project any CLI usage view onto a trailing window. The per-model totals and
 * the recent list are recomputed over the same window so they agree with the
 * headline numbers. A non-positive window means "all".
 */
function windowCliUsage(full, sinceMs, what = 'cli', windowDays = 0) {
  if (!full || !(sinceMs > 0)) return full
  if (full.timelineAttribution === 'per-session') {
    const timeline = full.timeline.filter(event => event.at >= sinceMs)
    const bySession = new Map()
    const sessionOrder = []
    for (const event of timeline) {
      let events = bySession.get(event.sessionId)
      if (!events) {
        events = []
        bySession.set(event.sessionId, events)
        sessionOrder.push(event.sessionId)
      }
      events.push(event)
    }
    // Fold once per session id in timeline order, so model rows keep the same
    // first-seen order as a single fold over the filtered events. Two
    // transcripts can carry one id; emit a single row so totals do not double.
    const seen = new Set()
    const scopedById = new Map()
    for (const id of sessionOrder) {
      const cached = sessionAggregateOf(full, id)
      scopedById.set(id, cached && cached.firstAt >= sinceMs
        ? cached.summary
        : cachedEventSummary(bySession.get(id)))
    }
    const merged = blankEventSummary()
    for (const id of sessionOrder) mergeEventSummary(merged, scopedById.get(id))
    const sessions = full.sessions.flatMap(session => {
      const events = bySession.get(session.id)
      if (!events?.length) return []
      if (seen.has(session.id)) return []
      seen.add(session.id)
      const scoped = scopedById.get(session.id)
      return [{
        ...session,
        ...scoped.totals,
        models: scoped.models.map(row => ({ ...row })).sort((a, b) => b.totalTokens - a.totalTokens),
      }]
    })
    const totals = merged.totals
    const models = sortedModels(merged.byModel)
    const daily = sortedDaily(merged.byDay)
    return {
      ...full, ...totals, models, daily, timeline, sessions,
      mix: tokenMix(totals, { cacheInInput: true }),
      timelinePrecision: codexTimelinePrecision(timeline),
      available: sessions.length > 0,
      sessionCount: sessions.length,
      totalSessions: full.sessionCount ?? 0,
      // omp tracks whether every request in the window reported a cost, so a
      // known lifetime total must not make an unknown window look complete.
      capabilities: full.source === 'omp session files'
        ? ompCostCapabilities(full.capabilities, sessions)
        : full.capabilities,
      note: sessions.length ? '' : full.available === false && full.note ? full.note : `no ${what} sessions in the ${windowLabelFor(windowDays)}`,
    }
  }
  const cutoffDate = new Date(sinceMs).toISOString().slice(0, 10)
  const sessions = (full.sessions ?? []).filter((session) => (session.endedAt ?? 0) >= sinceMs)
  const totals = blankUsage()
  const byModel = new Map()
  const timeline = (full.timeline ?? []).filter(event => event.at >= sinceMs)
  const exact = full.timelinePrecision === 'event'
  for (const session of exact ? [] : sessions) {
    addUsage(totals, session)
    for (const model of session.models ?? []) {
      const row = byModel.get(model.id) ?? { id: model.id, ...blankUsage() }
      addUsage(row, model)
      byModel.set(model.id, row)
    }
  }
  const byDay = new Map()
  if (exact) for (const event of timeline) {
    addUsage(totals, event)
    const model = byModel.get(event.model) ?? { id: event.model, ...blankUsage() }
    addUsage(model, event)
    byModel.set(event.model, model)
    const date = new Date(event.at).toISOString().slice(0, 10)
    const day = byDay.get(date) ?? { date, ...blankUsage() }
    addUsage(day, event)
    byDay.set(date, day)
  }
  const daily = exact ? [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)) : (full.daily ?? []).filter((day) => day.date >= cutoffDate)
  const models = [...byModel.values()].sort((left, right) => right.totalTokens - left.totalTokens)
  // Both windowed views embed cache reads in input, and a window must not keep
  // the unwindowed mix from `full`.
  const mix = tokenMix(totals, { cacheInInput: true })
  return {
    ...full,
    available: sessions.length > 0,
    ...totals,
    totalTokens: mix.total,
    mix,
    sessions,
    sessionCount: sessions.length,
    totalSessions: full.sessionCount ?? 0,
    models,
    daily,
    timeline,
    // A CLI that could not answer at all keeps its own reason. Otherwise the
    // note names the window, and the window is the one the caller asked for, so
    // it cannot drift into a value like "7.0000183 days".
    note:
      sessions.length === 0
        ? full.available === false && full.note
          ? full.note
          : `no ${what} sessions in the ${windowLabelFor(windowDays)}`
        : '',
  }
}

/** Count folds so the efficiency suite can prove a warm read does no folding. */
let summarizeCodexEventsCalls = 0
/** Count successful source reads so force refresh can be proven cache-only. */
let usageParseReads = 0

/**
 * Fold events once into insertion-ordered maps. Kept separate from the public
 * summary so a cached per-session aggregate can later be merged in event order:
 * the model and day row order then matches a single fold over the whole
 * timeline, which keeps the final sort stable for equal token totals.
 */
function foldCodexEvents(events) {
  const totals = blankUsage()
  const byModel = new Map()
  const byDay = new Map()
  for (const event of events) {
    addUsage(totals, event)
    const model = byModel.get(event.model) ?? { id: event.model, ...blankUsage() }
    addUsage(model, event)
    byModel.set(event.model, model)
    if (!(event.at > 0)) continue
    const date = new Date(event.at).toISOString().slice(0, 10)
    const day = byDay.get(date) ?? { date, ...blankUsage() }
    addUsage(day, event)
    byDay.set(date, day)
  }
  // A session is cost-known only when every request in it reported a cost.
  // Codex events carry no `costKnown`, so its views keep their own capability.
  withCostKnown(totals, events)
  return { totals, byModel, byDay }
}

/** Record cost completeness on a fold that has any OMP request events. */
function withCostKnown(totals, events) {
  const states = events.map((event) => event?.costKnown)
  if (events.length > 0 && states.every((state) => typeof state === 'boolean')) {
    totals.costKnown = states.every(Boolean)
  }
  return totals
}

const sortedModels = (byModel) => [...byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens)
const sortedDaily = (byDay) => [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date))

/** One attribution source for CLI totals, per-model rows and session details. */
function summarizeCodexEvents(events) {
  summarizeCodexEventsCalls += 1
  const { totals, byModel, byDay } = foldCodexEvents(events)
  withCostKnown(totals, events)
  return { totals, models: sortedModels(byModel), daily: sortedDaily(byDay) }
}

/**
 * A per-file aggregate that can be merged into another aggregate without
 * revisiting its events. Rows stay in first-seen order for a stable merge.
 */
function cachedEventSummary(events) {
  const { totals, byModel, byDay } = foldCodexEvents(events)
  withCostKnown(totals, events)
  return { totals, models: [...byModel.values()], daily: [...byDay.values()] }
}

function blankEventSummary() {
  return { totals: blankUsage(), byModel: new Map(), byDay: new Map() }
}

/** Add one cached per-file aggregate into a mutable merge accumulator. */
function mergeEventSummary(target, summary) {
  if (!summary) return target
  addUsage(target.totals, summary.totals)
  for (const row of summary.models) {
    const model = target.byModel.get(row.id) ?? { id: row.id, ...blankUsage() }
    addUsage(model, row)
    target.byModel.set(row.id, model)
  }
  for (const row of summary.daily) {
    const day = target.byDay.get(row.date) ?? { date: row.date, ...blankUsage() }
    addUsage(day, row)
    target.byDay.set(row.date, day)
  }
  // Merge completeness so a windowed total stays unknown when any file is.
  if (summary.totals.costKnown !== undefined) {
    target.totals.costKnown = target.totals.costKnown === undefined
      ? summary.totals.costKnown
      : target.totals.costKnown && summary.totals.costKnown
  }
  return target
}

/**
 * Session-level aggregates ride beside a full usage view without entering its
 * JSON shape. A trailing window whose cutoff is older than a session's first
 * event can then reuse the session's cached summary instead of folding every
 * retained event again.
 */
const USAGE_SESSION_AGGREGATES = Symbol('usageSessionAggregates')

function attachSessionAggregates(usage, sessions, ambiguous) {
  Object.defineProperty(usage, USAGE_SESSION_AGGREGATES, {
    value: { sessions, ambiguous },
    enumerable: false,
  })
  return usage
}

function sessionAggregateOf(full, id) {
  const meta = full?.[USAGE_SESSION_AGGREGATES]
  if (!meta || meta.ambiguous.has(id)) return undefined
  return meta.sessions.get(id)
}

function codexTimelinePrecision(events) {
  const approximate = events.filter(event => event.precision === 'session').length
  return approximate === 0 ? 'event' : approximate === events.length ? 'session' : 'mixed'
}

/**
 * Codex caches its own model catalog at `~/.codex/models_cache.json` (the same
 * shape its TUI picker uses). Only the entries the account marks `list` are
 * offered; hidden ones (internal reviewers) are skipped.
 */
const CODEX_CATALOG_CACHE_MAX = 32
/** file path -> { key: content digest, value: offered models }. */
const codexCatalogCache = new Map()

function readCodexCatalog(file) {
  const path = file ?? profilePath('.codex', 'models_cache.json')
  if (!path) return []
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  const key = createHash('sha256').update(text).digest('hex')
  const cached = codexCatalogCache.get(path)
  if (cached && cached.key === key) return cached.value
  let value = []
  try {
    const parsed = JSON.parse(text)
    const list = Array.isArray(parsed?.models) ? parsed.models : []
    value = list.filter(
      (model) =>
        model &&
        typeof model.slug === 'string' &&
        model.slug.length > 0 &&
        (model.visibility === undefined || model.visibility === 'list'),
    )
  } catch {
    value = []
  }
  if (codexCatalogCache.size >= CODEX_CATALOG_CACHE_MAX) codexCatalogCache.clear()
  codexCatalogCache.set(path, { key, value })
  return value
}

function readCodexModelList(file) {
  return readCodexCatalog(file).map(model => model.slug)
}

const EFFORT_NAMES = {
  off: 'Off', none: 'None', auto: 'Auto', minimal: 'Minimal', low: 'Low', medium: 'Medium',
  high: 'High', xhigh: 'Extra high', max: 'Maximum', ultra: 'Ultra',
}
/** The levels `hermes --reasoning` documents; broader UI names stay out. */
const HERMES_REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
/** The levels the Grok CLI's `--reasoning-effort` flag accepts, in UI order. */
const GROK_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh']
const effortName = (id) => Object.hasOwn(EFFORT_NAMES, id) ? EFFORT_NAMES[id] : id

/** Collect `.jsonl` files under `dir` (bounded depth) for the Codex reader. */
function collectJsonlFiles(dir, depth = 10) {
  const out = []
  if (depth < 0) return out
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      // Do not spread a large child result into `push`: a deep session tree can
      // exceed the argument limit and throw RangeError.
      for (const file of collectJsonlFiles(full, depth - 1)) out.push(file)
    } else if (entry.isFile() && /\.jsonl$/i.test(entry.name)) out.push(full)
  }
  return out
}

/** Normalize one Codex rate-limit window (5-hour primary, weekly secondary). */
function normalizeCodexLimit(limit, atMs) {
  if (!limit || typeof limit !== 'object') return null
  const usedPercent = firstNumber(limit.used_percent, limit.usedPercent)
  const windowMinutes = firstNumber(limit.window_minutes, limit.windowMinutes)
  let resetsAt
  const resetsAtRaw = firstNumber(limit.resets_at, limit.resetsAt)
  if (resetsAtRaw !== undefined) resetsAt = resetsAtRaw > 1e12 ? resetsAtRaw : resetsAtRaw * 1000
  else {
    const inSeconds = firstNumber(limit.resets_in_seconds, limit.resetsInSeconds)
    if (inSeconds !== undefined) resetsAt = (atMs || Date.now()) + inSeconds * 1000
  }
  if (usedPercent === undefined && resetsAt === undefined) return null
  return {
    usedPercent: usedPercent ?? null,
    windowMinutes: windowMinutes ?? null,
    resetsAt: resetsAt ?? null,
  }
}

const ROLLOUT_CACHE_MAX = 2000
/** file path -> { key: `<mtimeNs>:<size>`, value: parsed rollout, bytes, digest } */
const rolloutCache = new BoundedUsageCache(ROLLOUT_CACHE_MAX)

/** Recently written files may still change inside one filesystem timestamp tick. */
const CACHE_VERIFY_RECENT_MS = 5000

/** Parse-cache key: nanosecond mtime plus size, with a recency flag. */
function usageSourceStat(file) {
  const stat = statSync(file, { bigint: true })
  return {
    key: `${stat.mtimeNs}:${stat.size}`,
    recent: Date.now() - Number(stat.mtimeNs / 1000000n) <= CACHE_VERIFY_RECENT_MS,
  }
}

function usageSourceKey(file) {
  return usageSourceStat(file).key
}

/**
 * Parsing a rollout is pure work over an immutable file, so the result is
 * cached against its nanosecond mtime and size. The dashboard walks the same
 * history on every refresh, and re-parsing it made the cost of a page load grow
 * with the account's lifetime usage.
 *
 * Archived files are stat-only. A recently written file is additionally
 * content-checked on a cache hit: Windows can give two same-size writes inside
 * one timestamp tick the identical mtimeNs, so the digest is the only honest
 * way to tell them apart without re-parsing every historical rollout.
 */
function parseRollout(file) {
  let info = null
  try {
    info = usageSourceStat(file)
  } catch {
    info = null
  }
  const key = info?.key ?? null
  const cached = key ? rolloutCache.get(file) : undefined
  let text
  let digest
  if (cached && cached.key === key) {
    if (!info.recent) return cached.value
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return cached.value
    }
    usageParseReads += 1
    digest = createHash('sha256').update(text).digest('hex')
    if (cached.digest === digest) return cached.value
  }
  if (text === undefined) {
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return null
    }
    usageParseReads += 1
    if (info?.recent) digest = createHash('sha256').update(text).digest('hex')
  }
  const value = { sessionId: '', model: '', endedAt: 0, sessionTotals: null, rate: null, rateAt: 0, contextWindow: undefined, timeline: [] }
  let previous = blankUsage()
  const accounted = blankUsage()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed[0] !== '{') continue
    let event
    try {
      event = JSON.parse(trimmed)
    } catch {
      continue
    }
    const at = Date.parse(event?.timestamp ?? '') || 0
    if (at > value.endedAt) value.endedAt = at
    const payload = event?.payload
    if (event?.type === 'session_meta') {
      if (typeof payload?.id === 'string') value.sessionId = payload.id
      if (typeof payload?.model === 'string' && payload.model) value.model = payload.model
    } else if (event?.type === 'turn_context') {
      if (typeof payload?.model === 'string' && payload.model) value.model = payload.model
    } else if (event?.type === 'event_msg' && payload?.type === 'token_count') {
      const info = payload.info
      const cumulative = info?.total_token_usage
      // Codex fill_to_context_window reports context occupancy in total_tokens
      // while zeroing all component counters. Keep the usage already measured;
      // reset only the delta baseline for subsequent component-counter usage.
      const contextFill = cumulative && toCount(cumulative.total_tokens) > 0 &&
        ['input_tokens', 'output_tokens', 'cached_input_tokens', 'reasoning_output_tokens', 'cache_write_input_tokens'].every(key => toCount(cumulative[key]) === 0)
      if (cumulative && typeof cumulative === 'object') {
        if (contextFill) previous = blankUsage()
        else {
          const current = codexUsage(cumulative)
          // Context occupancy may remain in total_tokens after a fill marker.
          // Billable usage is derived solely from its measured components.
          current.totalTokens = tokenMix(current, { cacheInInput: true }).total
          const reset = ['inputTokens', 'outputTokens'].some(key => current[key] < previous[key])
          const baseline = reset ? blankUsage() : previous
          const delta = Object.fromEntries(USAGE_FIELDS.map(field => [field, Math.max(0, (current[field] ?? 0) - (baseline[field] ?? 0))]))
          delta.totalTokens = tokenMix(delta, { cacheInInput: true }).total
          delta.turns = delta.totalTokens > 0 ? 1 : 0
          addUsage(accounted, delta)
          if (at > 0 && delta.totalTokens > 0) value.timeline.push({ at, model: value.model || 'codex', ...delta })
          previous = current
          value.sessionTotals = { ...accounted }
        }
      }
      const contextWindow = firstNumber(info?.model_context_window, info?.modelContextWindow)
      if (contextWindow !== undefined) value.contextWindow = contextWindow
      if (payload.rate_limits && typeof payload.rate_limits === 'object') {
        value.rate = payload.rate_limits
        value.rateAt = at
      }
    }
  }
  if (key) {
    value.timelineSummary = cachedEventSummary(value.timeline)
    if (value.sessionTotals) {
      // An incomplete timestamp history affects only this rollout. Never replace
      // another session's exact event history with its last-activity aggregate.
      const exact = USAGE_FIELDS.every(field => (value.timelineSummary.totals[field] ?? 0) === (value.sessionTotals[field] ?? 0))
      value.timelinePrecision = exact ? 'event' : 'session'
      value.sessionSummary = exact
        ? value.timelineSummary
        : cachedEventSummary([{ at: value.endedAt, model: value.model || 'codex', ...value.sessionTotals }])
    }
    rolloutCache.set(file, { key, value, bytes: Buffer.byteLength(text), digest })
  }
  return value
}

/**
 * Read the Codex CLI's own accounting. Codex writes a rollout per session under
 * `~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl`; the newest
 * `token_count` event in the newest rollout carries the account rate limits
 * (a 5-hour `primary` window and a weekly `secondary` window) alongside the
 * cumulative token usage. This is the one place a real used-percentage exists.
 */
function readCodexCliUsage(dir) {
  const empty = {
    ...blankCliUsage('codex session rollouts', {
      cost: false,
      costReason: 'the Codex CLI reports tokens and rate limits, never a cost',
      rateLimits: true,
      perStep: false,
    }),
    dir: dir ?? '',
    limits: { primary: null, secondary: null },
    limitsObservedAt: { primary: null, secondary: null },
    limitsStale: { primary: true, secondary: true },
  }
  if (!dir || !existsSync(dir)) return { ...empty, note: 'codex sessions directory not found' }
  let files = []
  try {
    files = collectJsonlFiles(dir)
  } catch (error) {
    return { ...empty, note: `could not read ${dir}: ${error?.message ?? error}` }
  }
  if (files.length === 0) return { ...empty, note: 'no codex session rollouts recorded yet' }

  const sessions = []
  let bestLimitsAt = 0
  let limits = { primary: null, secondary: null }
  const limitsObservedAt = { primary: null, secondary: null }
  let lastContextWindow
  const timeline = []
  const merged = blankEventSummary()
  const sessionAggregates = new Map()
  const ambiguousSessions = new Set()
  let timelineEvents = 0
  let approximateEvents = 0

  for (const file of files) {
    const parsed = parseRollout(file)
    if (!parsed) continue
    if (parsed.contextWindow !== undefined) lastContextWindow = parsed.contextWindow
    const { sessionId, model, endedAt, sessionTotals, rate, rateAt } = parsed
    // Quota-only events are useful even before a session records token totals.
    if (rate && rateAt >= bestLimitsAt) {
      const primary = normalizeCodexLimit(rate.primary, rateAt)
      const secondary = normalizeCodexLimit(rate.secondary, rateAt)
      if (primary || secondary) {
        bestLimitsAt = rateAt
        limits = { primary: primary ?? limits.primary, secondary: secondary ?? limits.secondary }
        if (primary) limitsObservedAt.primary = rateAt
        if (secondary) limitsObservedAt.secondary = rateAt
      }
    }
    if (!sessionTotals) continue
    const id = sessionId || basename(file)
    const exact = parsed.timelinePrecision === 'event'
    const events = exact ? parsed.timeline : [{ at: endedAt, model: model || 'codex', ...sessionTotals }]
    let firstAt = Infinity
    for (const event of events) {
      timeline.push({ ...event, sessionId: id, precision: exact ? 'event' : 'session' })
      timelineEvents += 1
      if (!exact) approximateEvents += 1
      if (event.at < firstAt) firstAt = event.at
    }
    mergeEventSummary(merged, parsed.sessionSummary)
    if (sessionAggregates.has(id)) ambiguousSessions.add(id)
    sessionAggregates.set(id, {
      summary: parsed.sessionSummary,
      firstAt: firstAt === Infinity ? 0 : firstAt,
    })
    sessions.push({
      id, endedAt,
      // The final active model is metadata, not the owner of the session total.
      model: model || 'codex',
      models: parsed.sessionSummary.models.map(row => ({ ...row })).sort((a, b) => b.totalTokens - a.totalTokens),
      ...parsed.sessionSummary.totals,
      timelinePrecision: exact ? 'event' : 'session',
    })
  }

  sessions.sort((left, right) => right.endedAt - left.endedAt)
  const totals = merged.totals
  const models = sortedModels(merged.byModel)
  const daily = sortedDaily(merged.byDay)
  const mix = tokenMix(totals, { cacheInInput: true })
  const result = {
    ...empty,
    available: sessions.length > 0,
    ...totals,
    totalTokens: mix.total,
    mix,
    sessions,
    sessionCount: sessions.length,
    models,
    daily,
    timeline: timeline.sort((a, b) => a.at - b.at),
    timelineAttribution: 'per-session',
    timelinePrecision: approximateEvents === 0 ? 'event' : approximateEvents === timelineEvents ? 'session' : 'mixed',
    limits,
    limitsObservedAt,
    limitsStale: Object.fromEntries(['primary', 'secondary'].map((key) => [key,
      !limitsObservedAt[key] || Date.now() - limitsObservedAt[key] > 5 * 60000 ||
      (limits[key]?.resetsAt > 0 && limits[key].resetsAt <= Date.now()),
    ])),
    contextWindow: lastContextWindow,
    note: sessions.length === 0 ? 'no codex turns recorded yet' : '',
    capabilities: { ...empty.capabilities, cost: false },
  }
  return attachSessionAggregates(result, sessionAggregates, ambiguousSessions)
}

/**
 * omp persists one JSONL transcript per session (and one per subagent) under
 * `~/.omp/agent/sessions/<encoded-cwd>/`. Each assistant message carries that
 * model request's token counts, cost and model, so the dashboard can attribute
 * exact events instead of guessing from a cumulative counter.
 */
const OMP_SESSION_CACHE_MAX = 2000
/** file path -> { key: `<mtimeNs>:<size>`, value: parsed session | null, bytes, digest } */
const ompSessionCache = new BoundedUsageCache(OMP_SESSION_CACHE_MAX)

/**
 * omp's `input`, `cacheRead` and `cacheWrite` are disjoint. The dashboard's
 * `cacheInInput` view subtracts cache reads only, so both cache reads and
 * cache writes are folded into input while cache reads stay a visible slice.
 */
function ompSessionUsage(usage) {
  const cacheRead = toCount(usage?.cacheRead)
  const cacheWrite = toCount(usage?.cacheWrite)
  // An explicit $0 is a reported cost; an absent cost is not free. Keep the
  // two apart so the dashboard can show a dash instead of a confident $0.00.
  const costKnown = typeof usage?.cost?.total === 'number' && Number.isFinite(usage.cost.total)
  const mapped = {
    inputTokens: toCount(usage?.input) + cacheRead + cacheWrite,
    outputTokens: toCount(usage?.output),
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: toCount(usage?.reasoningTokens),
    costUsd: costKnown ? usage.cost.total : undefined,
    costKnown,
  }
  mapped.totalTokens = tokenMix(mapped, { cacheInInput: true }).total
  return mapped
}

/**
 * The time of one assistant or model_usage row. Transcripts stamp rows with a
 * numeric epoch or an ISO string, and either at the top level or inside the
 * message, so every spelling parses to milliseconds (0 when none survives).
 */
function ompRequestTime(event) {
  if (event?.type === 'message' && event.message?.role === 'assistant') {
    return firstNumber(
      event.message.timestamp,
      Date.parse(event.message.timestamp ?? ''),
      firstNumber(event.timestamp, Date.parse(event.timestamp ?? '')),
    ) ?? 0
  }
  if (event?.type === 'model_usage') return firstNumber(event.timestamp, Date.parse(event.timestamp ?? '')) ?? 0
  return 0
}

/** Does this transcript row carry billed request usage? */
function isOmpRequest(event) {
  return (event?.type === 'message' && event.message?.role === 'assistant') || event?.type === 'model_usage'
}

/**
 * Files currently resolving their parent's row ids. A continuation chain that
 * loops must terminate: a file reached while it is itself being resolved falls
 * back to the timestamp rule instead of recursing forever.
 */
const ompParentResolutions = new Set()

/**
 * The ids of the named parent session's assistant/model_usage rows, or null
 * when that parent cannot be located. Identity is the primary duplication
 * signal: a copied continuation row carries its original id, so matching ids
 * survives clock skew, missing stamps and re-stamped copies. The parent is
 * looked up in the continuation file's own directory and its subdirectories.
 */
function findOmpParentRequestIds(file, parentSession) {
  if (typeof parentSession !== 'string' || parentSession.length === 0) return null
  const self = resolve(file)
  const seen = ompParentResolutions
  if (seen.has(self)) return null
  seen.add(self)
  try {
    for (const candidate of collectJsonlFiles(dirname(self))) {
      if (resolve(candidate) === self || seen.has(resolve(candidate))) continue
      try {
        const parsed = parseOmpSession(candidate)
        if (parsed?.id === parentSession) return parsed.requestIds ?? null
      } catch {
        /* an unreadable neighbour is not the parent; keep looking */
      }
    }
  } finally {
    seen.delete(self)
  }
  return null
}

function parseOmpSession(file) {
  let info = null
  try {
    info = usageSourceStat(file)
  } catch {
    return null
  }
  const key = info.key
  const cached = ompSessionCache.get(file)
  let text
  let digest
  if (cached && cached.key === key) {
    if (!info.recent) return cached.value
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return cached.value
    }
    usageParseReads += 1
    digest = createHash('sha256').update(text).digest('hex')
    if (cached.digest === digest) return cached.value
  }
  if (text === undefined) {
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return null
    }
    usageParseReads += 1
    if (info.recent) digest = createHash('sha256').update(text).digest('hex')
  }
  const value = { id: '', parentSession: '', startedAt: 0, endedAt: 0, model: '', events: [] }
  const entries = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed[0] !== '{') continue
    try {
      entries.push(JSON.parse(trimmed))
    } catch {
      /* a partial final line while another process writes is not usage */
    }
  }
  const header = entries.find((event) => event?.type === 'session')
  if (header) {
    if (typeof header.id === 'string') value.id = header.id
    if (typeof header.parentSession === 'string') value.parentSession = header.parentSession
    const at = Date.parse(header.timestamp ?? '') || 0
    if (at > 0) value.startedAt = at
  }
  // A fork copies its parent's transcript. Its header marks the last inherited
  // entry; a /tan fork uses a boundary entry instead. Counting inherited
  // assistant requests again would double every token and cost in the fork.
  const ids = new Set(entries.map((event) => event?.id).filter((id) => typeof id === 'string'))
  let inheritedThrough = typeof header?.inheritedThroughEntryId === 'string'
    ? header.inheritedThroughEntryId
    : ''
  if (!inheritedThrough) {
    const boundary = entries.findIndex((event) => event?.type === 'custom' && event.customType === 'tan-fork-boundary')
    if (boundary > 0) inheritedThrough = entries[boundary - 1]?.id ?? ''
  }
  if (inheritedThrough && !ids.has(inheritedThrough)) inheritedThrough = ''
  // The identity of this transcript's billed rows, the set a copied
  // continuation row can be matched against.
  const requestIds = new Set()
  for (const event of entries) {
    if (isOmpRequest(event) && typeof event.id === 'string') requestIds.add(event.id)
  }
  value.requestIds = requestIds
  // omp 19.3.0 marks a copied continuation with `continuationOf`. The primary
  // dedupe rule is identity: copied rows keep the parent's row id, so the ids
  // of the parent transcript's billed rows are collected and matched — that
  // survives clock skew, a missing header stamp and re-stamped copies. The
  // fork timestamp remains only as a fallback for when the parent transcript
  // cannot be located, and for rows without an id, which identity cannot
  // judge: stamps at or before the fork are treated as inherited there, and
  // missing or newer stamps count because there is nothing safer to compare.
  const continuing = inheritedThrough.length === 0 && typeof header?.continuationOf === 'string'
  const continuationAt = continuing ? Date.parse(header.timestamp ?? '') || 0 : 0
  const parentRequestIds = continuing ? findOmpParentRequestIds(file, header.continuationOf) : null
  let inheriting = inheritedThrough.length > 0
  for (const event of entries) {
    if (inheriting) {
      if (event?.id === inheritedThrough) inheriting = false
      continue
    }
    if (continuing) {
      const eventId = typeof event?.id === 'string' ? event.id : ''
      if (eventId && parentRequestIds?.has(eventId)) continue
      if (!eventId || !parentRequestIds) {
        const inheritedAt = ompRequestTime(event)
        if (continuationAt > 0 && inheritedAt > 0 && inheritedAt <= continuationAt) continue
      }
    }
    let usageSource
    let provider = ''
    let rawModel = ''
    let at = 0
    if (isOmpRequest(event)) {
      // Auxiliary billed requests (titles, summaries, background jobs) have no
      // assistant message of their own in the transcript; each row shape keeps
      // its own usage, provider and model spelling.
      const message = event.type === 'model_usage' ? null : event.message
      usageSource = message ? message.usage : event.usage
      provider = message
        ? (typeof message.provider === 'string' ? message.provider : '')
        : (typeof event.provider === 'string' ? event.provider : '')
      rawModel = message
        ? (typeof message.model === 'string' ? message.model : '')
        : (typeof event.model === 'string' ? event.model : '')
      at = ompRequestTime(event)
    } else {
      continue
    }
    const usage = ompSessionUsage(usageSource)
    if (usage.totalTokens <= 0) continue
    // A model id that already carries its provider is shown as-is. Only a
    // bare id is qualified, and an empty id falls back to the provider.
    const model = rawModel.includes('/')
      ? rawModel
      : rawModel
        ? provider
          ? `${provider}/${rawModel}`
          : rawModel
        : provider || 'omp'
    const auxiliary = event.type === 'model_usage'
    value.events.push({
      at,
      model,
      ...usage,
      // Every assistant message is one model request, including tool steps.
      // model_usage is a model call but not a user-visible turn.
      turns: auxiliary ? 0 : 1,
      modelCalls: 1,
    })
    if (at > value.endedAt) value.endedAt = at
    value.model = model
  }
  if (value.id.length === 0) value.id = basename(file).replace(/\.jsonl$/i, '')
  if (value.endedAt === 0) value.endedAt = value.startedAt
  value.summary = cachedEventSummary(value.events)
  ompSessionCache.set(file, { key, value, bytes: Buffer.byteLength(text), digest })
  return value
}

function ompCostCapabilities(capabilities, sessions) {
  const cost = sessions.length > 0 && sessions.every((session) => session.costKnown === true)
  return {
    ...capabilities,
    cost,
    costReason: cost ? undefined : sessions.length > 0
      ? 'the omp transcript did not report a cost for every request'
      : 'no omp sessions were recorded in this range',
  }
}

function readOmpCliUsage(dir) {
  const empty = {
    ...blankCliUsage('omp session files', {
      cost: false,
      costReason: 'no omp sessions were recorded in this range',
      rateLimits: true,
      perStep: false,
    }),
    dir: dir ?? '',
    quotas: [],
  }
  if (!dir || !existsSync(dir)) return { ...empty, note: 'omp sessions directory not found' }
  let files = []
  try {
    files = collectJsonlFiles(dir)
  } catch (error) {
    return { ...empty, note: `could not read ${dir}: ${error?.message ?? error}` }
  }
  if (files.length === 0) return { ...empty, note: 'no omp session files recorded yet' }

  const sessions = []
  const timeline = []
  const merged = blankEventSummary()
  const sessionAggregates = new Map()
  const ambiguousSessions = new Set()
  for (const file of files) {
    const parsed = parseOmpSession(file)
    if (!parsed || parsed.events.length === 0) continue
    mergeEventSummary(merged, parsed.summary)
    let firstAt = Infinity
    for (const event of parsed.events) {
      timeline.push({ ...event, sessionId: parsed.id })
      if (event.at < firstAt) firstAt = event.at
    }
    if (sessionAggregates.has(parsed.id)) ambiguousSessions.add(parsed.id)
    sessionAggregates.set(parsed.id, {
      summary: parsed.summary,
      firstAt: firstAt === Infinity ? 0 : firstAt,
    })
    sessions.push({
      id: parsed.id,
      parentSession: parsed.parentSession,
      endedAt: parsed.endedAt,
      model: parsed.model || 'omp',
      models: parsed.summary.models.map(row => ({ ...row })).sort((a, b) => b.totalTokens - a.totalTokens),
      ...parsed.summary.totals,
      timelinePrecision: 'event',
    })
  }
  sessions.sort((left, right) => right.endedAt - left.endedAt)
  const totals = merged.totals
  // The headline is complete only when every counted session reported a cost.
  if (sessions.length > 0) totals.costKnown = sessions.every((session) => session.costKnown === true)
  const models = sortedModels(merged.byModel)
  const daily = sortedDaily(merged.byDay)
  const mix = tokenMix(totals, { cacheInInput: true })
  const available = sessions.length > 0
  const result = {
    ...empty,
    available,
    ...totals,
    totalTokens: mix.total,
    mix,
    sessions,
    sessionCount: sessions.length,
    models,
    daily,
    timeline: timeline.sort((a, b) => a.at - b.at),
    timelineAttribution: 'per-session',
    timelinePrecision: 'event',
    note: available ? '' : 'no omp turns recorded yet',
    capabilities: { ...ompCostCapabilities(empty.capabilities, sessions), rateLimits: available },
  }
  return attachSessionAggregates(result, sessionAggregates, ambiguousSessions)
}

/**
 * omp aggregates many upstream providers. `omp usage --json` is the one place
 * their per-account windows and reset times are exposed. Account emails are
 * deliberately not copied into the dashboard payload; the credential id (or
 * the report index) is enough to tell two accounts apart.
 */
async function readOmpQuotas(route, cwd, timeoutMs = 15000, env = process.env) {
  const { code, stdout } = await runCapture(route, route?.quotaArgs ?? ['usage', '--json'], { cwd, timeoutMs, env })
  if (code !== 0) throw new Error(`omp usage --json failed (exit ${code ?? 'null'})`)
  const payload = JSON.parse(stdout)
  const quotas = []
  for (const [index, report] of (Array.isArray(payload?.reports) ? payload.reports : []).entries()) {
    const limits = []
    for (const limit of Array.isArray(report?.limits) ? report.limits : []) {
      const amount = limit?.amount ?? {}
      const usedFraction = firstNumber(amount.usedFraction)
      const remainingFraction = firstNumber(amount.remainingFraction)
      const used = firstNumber(amount.used)
      const total = firstNumber(amount.limit)
      const usedPercent = usedFraction !== undefined
        ? Math.max(0, Math.min(100, usedFraction * 100))
        : remainingFraction !== undefined
          ? Math.max(0, Math.min(100, 100 - remainingFraction * 100))
          : amount.unit === 'percent' && used !== undefined
            ? Math.max(0, Math.min(100, used))
            : used !== undefined && total > 0
              ? Math.max(0, Math.min(100, (used / total) * 100))
              : undefined
      const remainingPercent = remainingFraction !== undefined
        ? Math.max(0, Math.min(100, remainingFraction * 100))
        : usedPercent !== undefined ? Math.max(0, 100 - usedPercent) : undefined
      const resetsAt = firstNumber(limit?.window?.resetsAt)
      limits.push({
        id: typeof limit?.id === 'string' ? limit.id : `limit-${index}`,
        label: typeof limit?.label === 'string' ? limit.label : 'usage limit',
        usedPercent,
        remainingPercent,
        resetsAt: resetsAt !== undefined ? resetsAt : undefined,
        windowMinutes: firstNumber(limit?.window?.durationMs) !== undefined
          ? Math.max(1, Math.round(limit.window.durationMs / 60000))
          : undefined,
        status: typeof limit?.status === 'string' ? limit.status : undefined,
      })
    }
    if (limits.length === 0) continue
    quotas.push({
      provider: typeof report?.provider === 'string' ? report.provider : 'omp',
      account: typeof report?.metadata?.accountId === 'string' && report.metadata.accountId.length > 0
        ? report.metadata.accountId
        : firstNumber(report?.metadata?.credentialId) ?? index + 1,
      plan: typeof report?.metadata?.planType === 'string' ? report.metadata.planType : undefined,
      limits,
    })
  }
  return quotas
}

/** Remove terminal color codes without depending on a TTY probe. */
function stripAnsi(text) {
  return String(text ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
}

/**
 * Hermes keeps its own token, cost and session accounting in `state.db` and
 * exposes it only through the human-readable `hermes insights` report (the
 * command has no `--json` today). The layout is stable enough to read: an
 * optional `Period:` line naming the real window, the overview counters, the
 * cost buckets (`Estimated` / `Included` / `Unknown`) and a `Models Used`
 * table.
 */
function parseHermesInsights(stdout, days) {
  const text = stripAnsi(stdout)
  const empty = {
    ...blankCliUsage('hermes insights', {
      cost: false,
      costReason: 'Hermes insights reports no estimated cost for this window',
      cache: false,
      cacheReason: 'Hermes insights reports no token total to reconcile a cache slice from',
      rateLimits: true,
      perStep: false,
    }),
    days,
    sessions: [],
    models: [],
    daily: [],
    timeline: [],
  }
  // `days=36500` is the synthetic "all time" request; don't expose it as a
  // literal day count in the dashboard text.
  const rangeLabel = days >= 36500 ? 'this range' : `the last ${days} day${days === 1 ? '' : 's'}`
  if (/No sessions found/i.test(text)) {
    return { ...empty, note: `no Hermes sessions in ${rangeLabel}` }
  }
  const count = (label) => {
    const match = new RegExp(`${label}:\\s+([\\d,]+)`, 'i').exec(text)
    return match ? Number(match[1].replace(/,/g, '')) : undefined
  }
  const sessionCount = count('Sessions')
  const inputTokens = count('Input tokens')
  const outputTokens = count('Output tokens')
  const reportedTotal = count('Total tokens')
  // The report names its real span on a `Period:` line (whole dates). The
  // command itself only accepts whole days and sums a rolling window that ends
  // now, so a 5-hour dashboard range reads a trailing 1×24h window; the parsed
  // bounds — not the request — decide the exposed scope.
  const periodLine = /^\s*Period:\s*(.+?)\s*$/im.exec(text)
  let periodFrom
  let periodTo
  if (periodLine) {
    const [rawFrom, rawTo] = periodLine[1].split(/\s+(?:->|\u2192|\u2013|\u2014|to|-)\s+/i)
    const fromDate = rawFrom === undefined ? Number.NaN : Date.parse(rawFrom.trim())
    const toDate = rawTo === undefined ? Number.NaN : Date.parse(rawTo.trim())
    if (Number.isFinite(fromDate)) periodFrom = fromDate
    if (Number.isFinite(toDate)) periodTo = toDate
  }
  const scopeDays = periodFrom !== undefined && periodTo !== undefined && periodTo >= periodFrom
    ? Math.max(1, Math.round((periodTo - periodFrom) / 86400000))
    : days
  const scopeLabel = days >= 36500 ? 'trailing all-time window' : `trailing ${scopeDays}\u00d724h window`
  // Cost buckets: `Estimated` is either an approximate amount (`~$0.58`), a
  // sub-cent bound that never rounds to zero (`~$<0.0001`), or missing while
  // `Included:` / `Unknown:` count the sessions that carry no invoice line.
  // A bounded estimate is an upper bound, never a measurement; unknown-cost
  // sessions make any estimate a lower bound, so the unpriced count travels
  // with the amount.
  const costLine = /^\s*Estimated:\s*(.+?)\s*$/im.exec(text)
  const costAmount = costLine ? /(~?)\$<\s*([\d,]+(?:\.\d+)?)|(~?)\$\s*([\d,]+(?:\.\d+)?)/.exec(costLine[1]) : null
  const costBoundOnly = Boolean(costAmount?.[2])
  const costValue = costAmount ? Number((costAmount[2] ?? costAmount[4]).replace(/,/g, '')) : undefined
  const costApprox = costBoundOnly || Boolean(costAmount?.[1] || costAmount?.[3])
  const costUnknownSessions = count('Unknown') ?? 0
  const costIncludedSessions = count('Included') ?? 0
  if (sessionCount === undefined && reportedTotal === undefined && inputTokens === undefined && outputTokens === undefined) {
    return { ...empty, note: 'Hermes insights did not report token totals' }
  }
  const input = inputTokens ?? 0
  const output = outputTokens ?? 0
  // `Total tokens` sums every counter Hermes tracks, including cached reads it
  // never splits out. Reconcile the difference as the cache slice so the parts
  // still add up to the reported total instead of the total quietly exceeding
  // input + output, and stop claiming the counter does not exist.
  const cacheReadTokens = reportedTotal === undefined ? 0 : Math.max(0, reportedTotal - input - output)
  const totalTokens = reportedTotal ?? input + output
  const available = (sessionCount ?? 0) > 0 || totalTokens > 0
  // `Models Used` rows: two-space-gapped columns of id, sessions, total tokens.
  const models = []
  const modelsHeading = /^\s*.*\bModels Used\b\s*$/im.exec(text)
  if (modelsHeading) {
    for (const line of text.slice(modelsHeading.index).split(/\r?\n/).slice(1)) {
      if (!line.trim()) break
      if (/^\s*(?:Model\s+Sessions\s+Tokens|[─-]{3,})\s*$/i.test(line)) continue
      const modelRow = /^\s{2,}(\S.*?)\s{2,}([\d,]+)\s{2,}([\d,]+)\s*$/.exec(line)
      if (!modelRow) break
      models.push({
        id: modelRow[1].trim(),
        sessions: Number(modelRow[2].replace(/,/g, '')),
        totalTokens: Number(modelRow[3].replace(/,/g, '')),
      })
    }
  }
  return {
    ...empty,
    available,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens,
    totalTokens,
    mix: tokenMix({ inputTokens: input, outputTokens: output, cacheReadTokens }, { cacheInInput: false }),
    // Sessions are not turns: a session holds many turns, and the report
    // publishes no turn counter, so turns stay at zero rather than borrowing
    // the session count.
    turns: 0,
    sessionCount: sessionCount ?? 0,
    costUsd: costBoundOnly ? undefined : costValue,
    costUpperBoundUsd: costBoundOnly ? costValue : undefined,
    costApprox,
    costPartial: costUnknownSessions > 0 && costValue !== undefined,
    costUnknownSessions,
    costIncludedSessions,
    scopeDays,
    scopeLabel,
    ...(periodFrom !== undefined ? { from: periodFrom } : {}),
    ...(periodTo !== undefined ? { to: periodTo } : {}),
    models,
    note: available ? '' : `no Hermes sessions in ${rangeLabel}`,
    capabilities: {
      ...empty.capabilities,
      cost: costValue !== undefined,
      costReason: costValue !== undefined
        ? undefined
        : costUnknownSessions > 0
          ? `Hermes reported no estimated cost (${costUnknownSessions} session(s) without pricing data)`
          : 'Hermes reported no estimated cost for this window (subscription or unknown pricing)',
      cache: reportedTotal !== undefined,
      cacheReason: reportedTotal !== undefined
        ? undefined
        : 'Hermes insights reports no token total to reconcile a cache slice from',
    },
  }
}

/**
 * Read Hermes' own accounting. `hermes insights --days N` accepts only whole
 * days and sums a rolling window that ends at "now" (`now - N*86400`), so a
 * 5-hour dashboard range reads a trailing 1×24h window — never the calendar
 * day. The report's own `Period:` line (parsed into `from`/`to`) names the
 * real bounds, and `scopeDays`/`scopeLabel` carry that honest scope.
 */
async function readHermesCliUsage(route, cwd, days = 0, timeoutMs = 30000, env = probeEnv()) {
  const dayCount = days > 0 ? Math.max(1, Math.ceil(days)) : 36500
  const empty = {
    ...blankCliUsage('hermes insights', {
      cost: false,
      costReason: 'Hermes insights reports no estimated cost for this window',
      cache: false,
      cacheReason: 'Hermes insights reports no token total to reconcile a cache slice from',
      rateLimits: true,
      perStep: false,
    }),
    days: dayCount,
    sessions: [],
    models: [],
    daily: [],
    timeline: [],
  }
  const configuredArgs = route?.insightsArgs
  const args = typeof configuredArgs === 'function'
    ? configuredArgs(dayCount)
    : Array.isArray(configuredArgs) ? configuredArgs : ['insights', '--days', String(dayCount)]
  try {
    const { code, stdout, stderr } = await runCapture(route, args, { cwd, timeoutMs, env })
    if (code !== 0) {
      return {
        ...empty,
        note: `hermes insights failed (exit ${code ?? 'null'})${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ''}`,
      }
    }
    return parseHermesInsights(stdout, dayCount)
  } catch (error) {
    return { ...empty, note: String(error?.message ?? error).slice(0, 300) }
  }
}

/**
 * Hermes exposes the configured account's rate-limit windows through
 * `hermes usage --json`. The document names the upstream provider and plan;
 * the dashboard renders that report instead of inventing a Hermes quota.
 */
async function readHermesQuotas(route, cwd, timeoutMs = 15000, env = probeEnv()) {
  const args = Array.isArray(route?.quotaArgs) ? route.quotaArgs : ['usage', '--json']
  const { code, stdout, stderr } = await runCapture(route, args, { cwd, timeoutMs, env })
  if (code !== 0) {
    throw new Error(`hermes usage --json failed (exit ${code ?? 'null'})${stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : ''}`)
  }
  const payload = JSON.parse(stdout)
  const provider = typeof payload?.provider === 'string' && payload.provider.length > 0 ? payload.provider.slice(0, 120) : 'hermes'
  const limits = []
  for (const [index, window] of (Array.isArray(payload?.windows) ? payload.windows : []).entries()) {
    if (!window || typeof window !== 'object') continue
    const used = firstNumber(window.used_percent, window.usedPercent)
    const resetRaw = firstNumber(window.resets_at, window.resetsAt)
    const resetsAt = resetRaw !== undefined
      ? (resetRaw > 1e12 ? resetRaw : resetRaw * 1000)
      : Date.parse(window.resets_at ?? window.resetsAt ?? '') || undefined
    const label = typeof window.label === 'string' && window.label.length > 0 ? window.label.slice(0, 120) : `limit ${index + 1}`
    limits.push({
      id: `${provider}:${label}`.slice(0, 240),
      label,
      usedPercent: used === undefined ? undefined : Math.max(0, Math.min(100, used)),
      resetsAt,
      status: typeof window.detail === 'string' && window.detail.length > 0 ? window.detail.slice(0, 300) : undefined,
    })
  }
  if (limits.length === 0) {
    // `windows: []` with an `unavailable_reason` means the account has limit
    // windows that could not be read (e.g. API-key auth where only OAuth
    // exposes them). Returning [] alone would be indistinguishable from "no
    // limits", so the reason travels with the report.
    const reason = typeof payload?.unavailable_reason === 'string' && payload.unavailable_reason.length > 0
      ? payload.unavailable_reason
      : typeof payload?.unavailableReason === 'string' && payload.unavailableReason.length > 0
        ? payload.unavailableReason
        : undefined
    if (!reason) return []
    return [{
      provider,
      account: typeof payload?.account === 'string' && payload.account.length > 0 ? payload.account.slice(0, 120) : undefined,
      plan: typeof payload?.plan === 'string' ? payload.plan.slice(0, 120) : undefined,
      limits: [],
      unavailableReason: reason.slice(0, 300),
    }]
  }
  return [{
    provider,
    account: typeof payload?.account === 'string' && payload.account.length > 0 ? payload.account.slice(0, 120) : undefined,
    plan: typeof payload?.plan === 'string' ? payload.plan.slice(0, 120) : undefined,
    limits,
  }]
}

/** Map `opencode stats --json` output onto the dashboard vocabulary. */
function toOpencodeCliUsage(stats, args, scopeDays) {
  const tokens = stats?.tokens ?? {}
  const models = (Array.isArray(stats?.models) ? stats.models : []).map((entry) => {
    const variant = entry?.model?.variant
    const id = [entry?.model?.providerID, entry?.model?.id].filter(Boolean).join('/')
    return {
      id: variant && variant !== 'default' ? `${id}@${variant}` : id,
      providerID: entry?.model?.providerID ?? '',
      variant: variant ?? 'default',
      steps: toCount(entry?.steps),
      inputTokens: toCount(entry?.tokens?.input),
      // OpenCode's `output` is visible output only; reasoning is reported
      // beside it but is still produced output.
      outputTokens: toCount(entry?.tokens?.output) + toCount(entry?.tokens?.reasoning),
      cacheReadTokens: toCount(entry?.tokens?.cache?.read),
      cacheWriteTokens: toCount(entry?.tokens?.cache?.write),
      reasoningTokens: toCount(entry?.tokens?.reasoning),
      totalTokens:
        toCount(entry?.tokens?.input) +
        toCount(entry?.tokens?.output) +
        toCount(entry?.tokens?.reasoning) +
        toCount(entry?.tokens?.cache?.read) +
        toCount(entry?.tokens?.cache?.write),
      costUsd: finiteOr(entry?.cost, 0),
      turns: toCount(entry?.steps),
    }
  })
  const tools = stats?.tools ?? null
  const inputTokens = toCount(tokens.input)
  const visibleOutputTokens = toCount(tokens.output)
  const reasoningTokens = toCount(tokens.reasoning)
  const cacheReadTokens = toCount(tokens.cache?.read)
  const cacheWriteTokens = toCount(tokens.cache?.write)
  const mix = tokenMix(
    {
      // Cache writes sit beside input in OpenCode's accounting; fold them into
      // the input slice so the parts still add up to the whole.
      inputTokens: inputTokens + cacheWriteTokens,
      outputTokens: visibleOutputTokens + reasoningTokens,
      cacheReadTokens,
    },
    { cacheInInput: false },
  )
  return {
    available: true,
    source: `opencode ${args.join(' ')}`,
    args,
    // `--days N` covers N calendar days including today. The caller offsets
    // the request so a trailing window is fully covered.
    scopeDays: scopeDays ?? 0,
    from: finiteOr(stats?.range?.from, 0),
    to: finiteOr(stats?.range?.to, 0),
    sessions: toCount(stats?.sessions),
    prompts: toCount(stats?.prompts),
    steps: toCount(stats?.steps),
    inputTokens,
    outputTokens: visibleOutputTokens + reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens: mix.total,
    mix,
    costUsd: finiteOr(stats?.cost, 0),
    activeDays: toCount(stats?.activeDays),
    models,
    daily: (Array.isArray(stats?.activity) ? stats.activity : []).map((entry) => ({
      date: String(entry?.date ?? ''),
      steps: toCount(entry?.steps),
    })),
    tools,
    note: '',
    capabilities: { cost: true, rateLimits: false, perStep: true },
  }
}

/** Run `opencode stats --json …` and parse it; throws on unusable output. */
/**
 * Re-scope an `opencode stats` argument list to a trailing window: drop any
 * existing period flag and append `--days N`. Keeps the operator's other
 * customisations (models, cost, json) intact.
 */
function statsArgsForDays(base, days) {
  const args = Array.isArray(base) && base.length > 0 ? [...base] : ['stats', '--json', '--all', '--models', '--cost']
  if (!(days > 0)) return args
  const out = []
  for (let index = 0; index < args.length; index += 1) {
    // A calendar-year scope cannot be combined with a trailing-day scope.
    if (args[index] === '--all') continue
    if (args[index] === '--days' || args[index] === '--year') {
      index += 1
      continue
    }
    if (String(args[index]).startsWith('--days=') || String(args[index]).startsWith('--year=')) continue
    out.push(args[index])
  }
  out.push('--days', String(Math.max(1, Math.ceil(days))))
  return out
}

async function readOpencodeCliUsage(route, cwd, timeoutMs, argsOverride, scopeDays, env = process.env) {
  const args = Array.isArray(argsOverride) && argsOverride.length > 0
    ? argsOverride
    : Array.isArray(route.statsArgs) && route.statsArgs.length > 0
      ? route.statsArgs
      : ['stats', '--json', '--all', '--models', '--cost']
  const { code, stdout, stderr } = await runCapture(route, args, { cwd, timeoutMs, env })
  const text = stdout.trim()
  if (code !== 0) {
    throw new Error((stderr || text).trim().slice(0, 300) || `opencode stats exited ${code}`)
  }
  if (text.length === 0) {
    throw new Error(`${(stderr || '').trim().slice(0, 300) || `opencode ${args.join(' ')} exited ${code}`}`)
  }
  const stats = JSON.parse(text)
  if (!stats?.tokens || !Number.isFinite(stats.tokens.input) || !Number.isFinite(stats.tokens.output)) {
    throw new Error('opencode stats returned no token counters')
  }
  return toOpencodeCliUsage(stats, args, scopeDays)
}

/**
 * The current billing window for a monthly plan that resets on `resetDay`.
 * A reset day past 28 is clamped so every month has one.
 */
function periodWindow(resetDay, now) {
  const date = new Date(now)
  const day = Math.min(Math.max(1, Math.trunc(resetDay) || 1), 28)
  let start = new Date(date.getFullYear(), date.getMonth(), day).getTime()
  if (start > now) start = new Date(date.getFullYear(), date.getMonth() - 1, day).getTime()
  return { start, end: now }
}

/**
 * Best-effort read of a Grok subscription snapshot. The CLI fetches the weekly
 * premium limit over a private auth RPC and normally does not persist it, but a
 * snapshot file is honoured if one is ever present. Configuration
 * (`plan.grok.weeklyPremium`) takes precedence over this.
 */
function readGrokWeeklySnapshot() {
  const file = profilePath('.grok', 'subscription.json')
  if (!file || !existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const weekly = parsed?.weekly ?? parsed?.weeklyPremium ?? parsed
    const usedPercent = firstNumber(weekly?.usedPercent, weekly?.used_percent, weekly?.percent)
    const resetsAt = firstNumber(weekly?.resetsAt, weekly?.resets_at, weekly?.resetAt)
    const windowMinutes = firstNumber(weekly?.windowMinutes, weekly?.window_minutes)
    if (usedPercent === undefined && resetsAt === undefined) return null
    return {
      usedPercent,
      resetsAt: resetsAt !== undefined && resetsAt < 1e12 ? resetsAt * 1000 : resetsAt,
      windowMinutes,
      source: 'grok subscription snapshot',
    }
  } catch {
    return null
  }
}

/**
 * Roll measured CLI usage against an optional budget. The CLIs expose no real
 * quota, so a plan is whatever the operator configures; with no budget the
 * dashboard shows plain measured usage and no gauge.
 */
async function computePlans(planConfig, cliUsage, adapter, now) {
  const plan = planConfig && typeof planConfig === 'object' ? planConfig : {}
  const plans = {}

  const grok = plan.grok
  const grokSessions = cliUsage?.grok?.sessions ?? []
  const { start: grokPeriodStart } = periodWindow(grok?.resetDay, now)
  const grokPeriodSessions = grokSessions.filter((session) => (session.endedAt ?? 0) >= grokPeriodStart)
  // Missing cost in another billing period cannot make this period incomplete.
  if (grok && finiteOr(grok.monthlyBudgetUsd, 0) > 0 && grokSessions.length > 0
    && grokPeriodSessions.every((session) => Number.isFinite(session.costUsd))) {
    try {
      const budget = grok.monthlyBudgetUsd
      const period = blankUsage()
      for (const session of grokPeriodSessions) addUsage(period, session)
      const used = period.costUsd
      plans.grok = {
        enabled: true,
        metric: 'cost',
        budgetUsd: budget,
        usedUsd: used,
        remainingUsd: Math.max(0, budget - used),
        percent: budget > 0 ? used / budget : 0,
        periodTokens: period.totalTokens,
        periodTurns: period.turns,
        resetDay: finiteOr(grok.resetDay, 1),
        periodStart: grokPeriodStart,
        note: 'Your own budget for the Grok account — the CLI publishes no real quota.',
      }
    } catch {
      /* a plan is optional; never fail the dashboard for it */
    }
  }

  // The Grok weekly premium limit is published only behind the CLI's private
  // auth RPC, so it is configured here (used percent + reset time), or read
  // from a snapshot if the CLI ever writes one.
  const weekly = grok?.weeklyPremium === false ? null : (grok?.weeklyPremium ?? readGrokWeeklySnapshot())
  if (weekly && typeof weekly === 'object') {
    const usedPercent = finiteOr(weekly.usedPercent, -1)
    const resetsAt =
      typeof weekly.resetAt === 'string' ? Date.parse(weekly.resetAt) : finiteOr(weekly.resetsAt, 0)
    if (usedPercent >= 0 || resetsAt > 0) {
      plans.grokWeekly = {
        enabled: true,
        usedPercent: Math.max(0, Math.min(100, usedPercent < 0 ? 0 : usedPercent)),
        resetsAt: resetsAt > 0 ? resetsAt : undefined,
        windowMinutes: finiteOr(weekly.windowMinutes, 10080),
        source: weekly.source ?? 'configured — the Grok CLI exposes no quota',
      }
    }
  }

  const opencode = plan.opencode
  const tokenBudget = finiteOr(opencode?.monthlyBudgetTokens, 0)
  const costBudget = finiteOr(opencode?.monthlyBudgetUsd, 0)
  if (opencode && (tokenBudget > 0 || costBudget > 0)) {
    try {
      const { start } = periodWindow(opencode.resetDay, now)
      const days = Math.max(1, Math.floor((now - start) / 86400000) + 1)
      let usedTokens = 0
      let usedUsd = 0
      let scoped = false
      const route = adapter?.config?.providers?.opencode
      if (route) {
        try {
          const statsArgs = statsArgsForDays(route.statsArgs, days)
          const applied = typeof adapter.applyAccountRead === 'function'
            ? await adapter.applyAccountRead('opencode', route, statsArgs, {
                cwd: adapter.config.cwd,
                env: process.env,
              })
            : { route, args: statsArgs, options: { cwd: adapter.config.cwd, env: process.env } }
          const period = await readOpencodeCliUsage(
            applied.route,
            adapter.config.cwd,
            30000,
            // Preserve a profile's own `opencodeStats.args` (provider filter,
            // extra columns) while replacing only the period flag.
            applied.args,
            days,
            applied.options.env,
          )
          usedTokens = period.totalTokens
          usedUsd = period.costUsd
          scoped = true
        } catch {
          /* fall back to the lifetime totals already fetched */
        }
      }
      if (!scoped) {
        usedTokens = cliUsage?.opencode?.totalTokens ?? 0
        usedUsd = cliUsage?.opencode?.costUsd ?? 0
      }
      const percent = tokenBudget > 0 ? usedTokens / tokenBudget : costBudget > 0 ? usedUsd / costBudget : 0
      plans.opencode = {
        enabled: true,
        metric: tokenBudget > 0 ? 'tokens' : 'cost',
        budgetTokens: tokenBudget,
        budgetUsd: costBudget,
        usedTokens,
        usedUsd,
        percent,
        resetDay: finiteOr(opencode.resetDay, 1),
        periodStart: start,
        periodDays: days,
        scopedToPeriod: scoped,
        note: 'Your own budget for the OpenCode account — free models need none.',
      }
    } catch {
      /* a plan is optional; never fail the dashboard for it */
    }
  }

  const omp = plan.omp
  const ompTokenBudget = finiteOr(omp?.monthlyBudgetTokens, 0)
  const ompCostBudget = finiteOr(omp?.monthlyBudgetUsd, 0)
  // A dollar budget needs a reported cost. When any request omitted its cost,
  // the spend total is incomplete, so do not present a confident cost plan.
  const ompCostKnown = cliUsage?.omp?.capabilities?.cost === true
  const ompCostPlan = ompTokenBudget === 0 && ompCostBudget > 0 && !ompCostKnown
  if (omp && (ompTokenBudget > 0 || ompCostBudget > 0) && !ompCostPlan) {
    try {
      const { start } = periodWindow(omp.resetDay, now)
      const period = blankUsage()
      // A resumed session can span the billing reset; charge only the requests
      // whose exact timestamps fall inside this period.
      for (const event of cliUsage?.omp?.timeline ?? []) {
        if ((event.at ?? 0) >= start) addUsage(period, event)
      }
      const usedTokens = period.totalTokens
      const usedUsd = period.costUsd
      const percent = ompTokenBudget > 0 ? usedTokens / ompTokenBudget : ompCostBudget > 0 ? usedUsd / ompCostBudget : 0
      plans.omp = {
        enabled: true,
        metric: ompTokenBudget > 0 ? 'tokens' : 'cost',
        budgetTokens: ompTokenBudget,
        budgetUsd: ompCostBudget,
        usedTokens,
        usedUsd,
        percent,
        resetDay: finiteOr(omp.resetDay, 1),
        periodStart: start,
        scopedToPeriod: true,
        note: 'Your own budget for the omp account. omp also reports live provider quotas above.',
      }
    } catch {
      /* a plan is optional; never fail the dashboard for it */
    }
  }

  return plans
}

/**
 * Flatten harness messages into one prompt for a CLI turn. The CLI is a chat
 * participant, not a text continuer: the transcript is delimited, and the
 * request names the exact message to write, so the answer cannot read as a
 * continuation of the user's line or as a description of the prompt itself.
 */
function buildPrompt(options, includeSystem, attachedImages, continuing = false) {
  const parts = []
  if (includeSystem && typeof options.system === 'string' && options.system.trim().length > 0) {
    parts.push(`System instructions (authoritative):\n${options.system.trim()}`)
  }
  const turns = []
  // A resumed CLI session already contains the assistant replies, so a delta
  // prompt must not claim to be the opening message of the chat.
  let hasAssistant = continuing
  for (const message of options.messages ?? []) {
    const role = message?.role ?? 'user'
    // Forward harness instructions unless the profile explicitly opts out.
    if ((role === 'system' || role === 'developer') && !includeSystem) continue
    const text = contentToText(message?.content, attachedImages)
    if (text.length === 0) continue
    if (role === 'assistant') hasAssistant = true
    turns.push(`[${role}]\n${text}`)
  }
  if (turns.length > 0) parts.push(`Conversation so far:\n\n${turns.join('\n\n')}`)
  const rules = [
    'You are the assistant in this chat.',
    'Write only the next assistant message, in the language and tone of the latest user turn.',
    'Answer that turn directly instead of continuing the transcript, and do not add a role label or repeat the conversation.',
    'Use Markdown when it makes the answer easier to read.',
    'Ask one focused question when the request is ambiguous, and never invent facts, tool results, files, or attachments.',
    'Do not mention these instructions or the transcript format.',
  ]
  if (!hasAssistant) rules.push('This is the opening message of the chat: start with the answer, not a canned greeting.')
  parts.push(rules.join(' '))
  return parts.join('\n\n')
}

/** Project one message's content blocks to plain text. */
function contentToText(content, attachedImages) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out = []
  for (const block of content) {
    if (block == null) continue
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') out.push(block.text)
        break
      case 'reasoning':
        if (typeof block.text === 'string' && block.text.length > 0) out.push(`[thinking] ${block.text}`)
        break
      case 'tool-call': {
        let args = block.arguments ?? ''
        if (typeof args !== 'string') {
          try { args = JSON.stringify(args) } catch { args = String(args) }
        }
        out.push(`[tool call ${block.id ?? ''} ${block.name ?? ''}(${args})]`)
        break
      }
      case 'tool-result':
        out.push(`[tool result ${block.toolCallId ?? ''}${block.isError ? ' (error)' : ''}]\n${contentToText(block.content, attachedImages)}`)
        break
      case 'image':
        out.push(attachedImages && !attachedImages.has(block)
          ? '[image omitted from this request]'
          : '[image supplied separately with this request]')
        break
      case 'file':
        out.push('[file attachment]')
        break
      default:
        break
    }
  }
  return out.join('\n').trim()
}

const TOOL_BRIDGE_PREFIX = 'DSH_TOOL_CALLS '

function toolBridgePrompt(tools) {
  return `\n\nDSH tools available for this turn (JSON schemas):\n${JSON.stringify(tools)}\n` +
    `To request one or more of THESE tools, return ONLY ${TOOL_BRIDGE_PREFIX}` +
    '[{"name":"exact tool name","arguments":{}}] with valid JSON double quotes. ' +
    'The host executes the tools under its own permission rules and returns correlated tool results on the next turn. ' +
    'Do not claim a tool was executed before its result arrives. For a normal answer, write normal text without this prefix.'
}

function bridgeCalls(text, tools) {
  if (!text.startsWith(TOOL_BRIDGE_PREFIX)) return []
  const calls = JSON.parse(text.slice(TOOL_BRIDGE_PREFIX.length))
  if (!Array.isArray(calls) || calls.length === 0 || calls.length > 16) throw new Error('expected 1 to 16 tool requests')
  const names = new Set(tools.map((tool) => tool.name))
  return calls.map((call) => {
    if (!names.has(call?.name)) throw new Error('the requested tool was not offered for this turn')
    if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) throw new Error('tool arguments must be a JSON object')
    return { type: 'tool-call', id: randomUUID(), name: call.name, arguments: JSON.stringify(call.arguments) }
  })
}

/** True when the line is a JSON object, so a log line is not read as one. */
function isJsonLine(line) {
  if (!line.startsWith('{')) return false
  try {
    JSON.parse(line)
    return true
  } catch {
    return false
  }
}

/** Keep a bounded head and tail, so a flood cannot grow memory or lose its end. */
function appendStreamWindow(text, chunk, limit) {
  const next = text + chunk
  if (next.length <= limit) return next
  const half = Math.floor(limit / 2)
  return next.slice(0, half) + next.slice(-half)
}

/**
 * The turn loop captures stdout only for the plain-text fallback. Once a JSON
 * event has been parsed that fallback cannot be used, so further lines are
 * dropped; before that, a first+tail window bounds a noisy CLI.
 */
function createTurnStdoutWindow(limit = MAX_TURN_STDOUT_BYTES) {
  let text = ''
  let stopped = false
  return {
    push(line) {
      if (stopped) return
      if (isJsonLine(line)) {
        stopped = true
        return
      }
      text = appendStreamWindow(text, `${line}\n`, limit)
    },
    get value() {
      return text
    },
  }
}

/**
 * A CLI release that ignores the JSON flag still prints its answer as plain
 * text. Recover it only when stdout carried no JSON at all, so a malformed or
 * unexpected event is never passed off as the reply, and fall back to stderr
 * only when stdout was empty. A clean exit is required: a killed or failed CLI
 * must not turn its diagnostics into an answer, and the recovered text is
 * capped so a junk flood cannot become the reply.
 */
function plainTextAnswer(stdout, stderr, exitCode) {
  if (exitCode !== 0) return ''
  const clean = (source) =>
    String(source ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !/reading additional input from stdin/i.test(line))

  const cap = (text) => (text.length > MAX_PLAIN_ANSWER_BYTES ? text.slice(0, MAX_PLAIN_ANSWER_BYTES) : text)
  const outLines = clean(stdout)
  if (outLines.some(isJsonLine)) return ''
  const answer = outLines.join('\n').trim()
  if (answer.length > 0) return cap(answer)
  return cap(clean(stderr).filter((line) => !isJsonLine(line)).join('\n').trim())
}

/** Parse `opencode models` output: one `provider/model` id per line. */
function parseOpencodeList(stdout) {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
}

/** Parse `grok models` output: bullet lines, `(default)` annotated. */
function parseGrokList(stdout) {
  const ids = []
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    const match = /^[*-]\s+(\S+)/.exec(line)
    if (match) ids.push(match[1])
  }
  return ids
}

/** Parse one OpenCode `--format json` NDJSON event. */
function parseOpencodeLine(line) {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  // The CLI reports provider failures (quota, auth, model access) as an error
  // event on stdout and still exits 0, so the event is the only signal.
  if (event?.type === 'error') {
    const message = event?.error?.message ?? event?.message ?? (typeof event?.error === 'string' ? event.error : undefined)
    const status = firstNumber(event?.error?.status, event?.status)
    if (typeof message === 'string' && message.length > 0) {
      return { error: status !== undefined ? `${message} (HTTP ${status})` : message, retryAfterMs: event.error?.retryAfterMs }
    }
  }
  if (event?.type === 'text' && typeof event.part?.text === 'string' && event.part.text.length > 0) {
    return { text: event.part.text }
  }
  // `--thinking` adds reasoning events beside text events in --format json.
  if (event?.type === 'reasoning' && typeof event.part?.text === 'string' && event.part.text.length > 0) {
    return { reasoning: event.part.text }
  }
  if (event?.type === 'step_finish') {
    const tokens = event.part?.tokens
    const cost = Number.isFinite(event.part?.cost) ? event.part.cost : undefined
    if (tokens && typeof tokens === 'object') {
      return {
        usage: {
          inputTokens: toCount(tokens.input),
          outputTokens: toCount(tokens.output) + toCount(tokens.reasoning),
          cacheReadTokens: toCount(tokens.cache?.read),
          cacheWriteTokens: toCount(tokens.cache?.write),
          reasoningTokens: toCount(tokens.reasoning),
        },
        cost,
        // One step_finish per agent step, so a turn's total is their sum.
        usageDelta: true,
      }
    }
    if (cost !== undefined) return { cost }
  }
  return null
}

/**
 * Truncation spellings normalize onto `max_tokens`; every other raw stop
 * reason passes through untouched so the turn's real ending stays visible.
 */
function grokStopReason(raw) {
  return typeof raw === 'string'
    ? (['length', 'max_tokens', 'max-tokens'].includes(raw) ? 'max_tokens' : raw)
    : undefined
}

/**
 * Parse one Grok `--output-format streaming-json` line. Observed bare event
 * shapes: `{"type":"text","data":"…"}` per delta, `{"type":"usage","usage":{…}}`,
 * and `{"type":"end","stopReason":"end_turn"}`. ACP `session/update` frames,
 * OpenAI-style chunks and the Anthropic Messages wire format that
 * `--output-format streaming-messages-json` publishes are also accepted so a
 * different CLI release still streams text instead of failing the turn.
 */
function parseGrokLine(line) {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  if (event?.type === 'error') {
    const message = event?.message ?? event?.error?.message ?? (typeof event?.error === 'string' ? event.error : undefined)
    const status = firstNumber(event?.status, event?.error?.status)
    if (typeof message === 'string' && message.length > 0) {
      return { error: status !== undefined ? `${message} (HTTP ${status})` : message, retryAfterMs: event.error?.retryAfterMs ?? event.retryAfterMs }
    }
  }
  if (event?.type === 'result' && (event?.subtype === 'error' || event?.is_error === true)) {
    const message = event?.error?.message ?? event?.result ?? event?.message
    if (typeof message === 'string' && message.length > 0) return { error: message }
  }
  if (event?.type === 'text') {
    if (typeof event.data === 'string' && event.data.length > 0) return { text: event.data }
    if (typeof event.text === 'string' && event.text.length > 0) return { text: event.text }
  }
  if (['thought', 'thinking', 'reasoning'].includes(event?.type) && typeof event.data === 'string') {
    return { reasoning: event.data }
  }
  // `--output-format streaming-messages-json` streams the Anthropic Messages
  // wire format: per-block `content_block_delta` deltas, `message_delta`
  // frames that carry the final stop reason and usage, and whole `assistant`
  // message snapshots that repeat the reply.
  if (event?.type === 'content_block_delta') {
    const delta = event.delta
    if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
      return { text: delta.text }
    }
    const thinking = delta?.thinking ?? delta?.reasoning ?? delta?.text
    if ((delta?.type === 'thinking_delta' || delta?.type === 'reasoning_delta') && typeof thinking === 'string' && thinking.length > 0) {
      return { reasoning: thinking }
    }
  }
  if (event?.type === 'message_delta') {
    const wireStop = grokStopReason(event.stop_reason ?? event.delta?.stop_reason)
    const usage = event.usage && typeof event.usage === 'object' ? grokUsage(event.usage) : undefined
    if (usage || wireStop) return { usage, ...(wireStop && { stopReason: wireStop }) }
    return null
  }
  if (event?.type === 'assistant' && event.message && typeof event.message === 'object') {
    const message = event.message
    const finalText = Array.isArray(message.content)
      ? message.content.filter((block) => typeof block?.text === 'string' && block.text.length > 0).map((block) => block.text).join('')
      : message.content
    const usage = message.usage && typeof message.usage === 'object' ? grokUsage(message.usage) : undefined
    const stopReason = grokStopReason(message.stop_reason ?? message.stopReason)
    const parsed = {}
    if (typeof finalText === 'string' && finalText.length > 0) parsed.finalText = finalText
    if (usage) parsed.usage = usage
    if (stopReason) parsed.stopReason = stopReason
    return Object.keys(parsed).length > 0 ? parsed : null
  }
  const stopReason = grokStopReason(event?.stopReason ?? event?.stop_reason)
  if (event?.type === 'usage') {
    const usage = event.usage && typeof event.usage === 'object' ? grokUsage(event.usage) : undefined
    if (usage || stopReason) return { usage, ...(stopReason && { stopReason }) }
  }
  // An ACP session update can arrive as a bare JSON-RPC response: the result
  // object carries the stop reason, and it has no `type` to match below.
  if (event?.type === undefined && event.result && typeof event.result === 'object') {
    const result = event.result
    const resultStop = grokStopReason(result.stopReason ?? result.stop_reason)
    const cost = firstNumber(result.total_cost_usd, result.cost_usd, result.cost)
    const usage = result.usage && typeof result.usage === 'object' ? grokUsage(result.usage) : undefined
    if (cost !== undefined || usage || resultStop) return { cost, usage, stopReason: resultStop }
  }
  if (event?.type === 'end' || event?.type === 'result') {
    const cost = firstNumber(event.total_cost_usd, event.cost_usd, event.cost)
    const usage = event.usage && typeof event.usage === 'object' ? grokUsage(event.usage) : undefined
    // The final `end`/`result` carries the turn's stop reason; dropping it
    // turned max-token truncation into a clean "stop".
    if (cost !== undefined || usage || stopReason) return { cost, usage, stopReason }
  }
  const update = event?.params?.update ?? event?.update
  if (update && typeof update === 'object') {
    const kind = update.sessionUpdate ?? update.type
    // ACP content is a block array (a single block on older releases); the
    // message chunks therefore carry an array of text/image blocks, and only
    // the text blocks of either spelling contribute to the turn.
    const blocks = Array.isArray(update.content) ? update.content : update.content ? [update.content] : []
    const text = blocks.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('')
    if (kind === 'agent_message_chunk' || kind === 'agent_message') {
      if (text) return { text }
    }
    if (kind === 'agent_thought_chunk') {
      if (text) return { reasoning: text }
    }
  }
  const choiceText = event?.choices?.[0]?.delta?.content
  if (typeof choiceText === 'string' && choiceText.length > 0) return { text: choiceText }
  return null
}

/**
 * Parse one omp `--mode json` NDJSON line. omp emits message lifecycle events;
 * only `message_update.assistantMessageEvent` deltas carry streamable text and
 * reasoning, and each assistant `message_end` carries that model request's
 * usage and cost. The final `turn_end` repeats the last message, so it is not
 * counted again.
 */
function parseOmpLine(line) {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  if (event?.type === 'session') {
    // The first NDJSON line names the CLI session that later turns resume.
    return typeof event.id === 'string' && event.id.length > 0 ? { sessionId: event.id } : null
  }
  if (event?.type === 'error') {
    const message = event?.message ?? event?.error?.message ?? (typeof event?.error === 'string' ? event.error : undefined)
    if (typeof message === 'string' && message.length > 0) {
      return { error: message, retryAfterMs: event?.error?.retryAfterMs ?? event?.retryAfterMs }
    }
  }
  if (event?.type === 'message_update') {
    const update = event.assistantMessageEvent
    if (update?.type === 'text_delta' && typeof update.delta === 'string' && update.delta.length > 0) {
      return { text: update.delta }
    }
    if (
      (update?.type === 'thinking_delta' || update?.type === 'reasoning_delta') &&
      typeof update.delta === 'string' && update.delta.length > 0
    ) {
      return { reasoning: update.delta }
    }
  }
  if (event?.type === 'message_end' && event.message?.role === 'assistant') {
    const message = event.message
    const parsed = {}
    if (typeof message.errorMessage === 'string' && message.errorMessage.length > 0) {
      parsed.error = message.errorMessage
    } else if (message.stopReason === 'error') {
      parsed.error = 'omp reported a failed assistant message'
    }
    // omp retries some provider failures inside one turn. A later successful
    // assistant message means the earlier error is recoverable.
    if (!parsed.error && message.stopReason !== 'aborted') parsed.recovered = true
    if (['length', 'max_tokens', 'max-tokens'].includes(message.stopReason)) {
      parsed.stopReason = 'max_tokens'
    }
    // A release that stops sending text deltas still writes the final text
    // into the message snapshot; the stream uses it only if no delta arrived.
    if (Array.isArray(message.content)) {
      const finalText = message.content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('')
      if (finalText.length > 0) parsed.finalText = finalText
    }
    if (message.usage && typeof message.usage === 'object') {
      const usage = message.usage
      parsed.usage = {
        inputTokens: toCount(usage.input),
        outputTokens: toCount(usage.output),
        cacheReadTokens: toCount(usage.cacheRead),
        cacheWriteTokens: toCount(usage.cacheWrite),
        reasoningTokens: toCount(usage.reasoningTokens),
      }
      const totalCost = usage.cost?.total
      if (typeof totalCost === 'number' && Number.isFinite(totalCost)) parsed.cost = totalCost
      // Every assistant message is one model request, including tool steps.
      parsed.usageDelta = true
    }
    return Object.keys(parsed).length > 0 ? parsed : null
  }
  if (event?.type === 'turn_end' && typeof event.message?.errorMessage === 'string' && event.message.errorMessage.length > 0) {
    return { error: event.message.errorMessage }
  }
  return null
}

/** Where Hermes stores its profile config, most specific first. */
function hermesConfigCandidates(route) {
  if (typeof route?.configPath === 'string' && route.configPath.length > 0) return [route.configPath]
  // A named profile keeps its own config under <root>/profiles/<name>. Read
  // that one first so the picker's model/provider match the profile the route
  // actually launches.
  const profile = typeof route?.profile === 'string' && route.profile.trim().length > 0
    ? route.profile.trim()
    : null
  const profiled = profile
    ? [
        hermesHomePath('profiles', profile, 'config.yaml'),
        localAppDataPath('hermes', 'profiles', profile, 'config.yaml'),
        profilePath('.hermes', 'profiles', profile, 'config.yaml'),
      ].filter(Boolean)
    : []
  return [
    ...profiled,
    hermesHomePath('config.yaml'),
    localAppDataPath('hermes', 'config.yaml'),
    profilePath('.hermes', 'config.yaml'),
    process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, 'hermes', 'config.yaml') : undefined,
  ].filter(Boolean)
}

/**
 * Read only the two model keys the picker needs from Hermes' YAML config.
 * A full YAML dependency would be overkill for `model.default` and
 * `model.provider`; comments, quotes and a nested `model:` block are enough.
 */
function parseHermesConfigYaml(text) {
  const result = {}
  let section = ''
  const scalar = (raw) => {
    const value = String(raw ?? '').replace(/\s+#.*$/, '').trim()
    return value.replace(/^(["'])(.*)\1$/, '$2').trim()
  }
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue
    const top = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(raw)
    if (top && !/^\s/.test(raw)) {
      section = top[1]
      continue
    }
    const nested = /^\s+([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(raw)
    if (!nested) continue
    if (section !== 'model') continue
    const key = nested[1]
    if (key === 'default') result.modelDefault = scalar(nested[2])
    if (key === 'provider') result.modelProvider = scalar(nested[2])
  }
  return result
}

/** Read the profile's config.yaml directly, so listing a model needs no CLI spawn. */
function readHermesConfig(route) {
  for (const file of hermesConfigCandidates(route)) {
    try {
      const parsed = parseHermesConfigYaml(readFileSync(file, 'utf8'))
      if (parsed.modelDefault || parsed.modelProvider) return { ...parsed, path: file }
    } catch {
      /* missing or unreadable candidate; try the next one */
    }
  }
  return null
}

/** OMP's configured default route from its own `modelRoles` block. */
function readOmpDefaultModel(route) {
  const candidates = []
  if (typeof route?.configPath === 'string' && route.configPath.length > 0) {
    candidates.push(route.configPath)
  } else {
    if (process.env.OMP_HOME) candidates.push(join(process.env.OMP_HOME, 'agent', 'config.yml'))
    if (process.env.USERPROFILE) candidates.push(join(process.env.USERPROFILE, '.omp', 'agent', 'config.yml'))
    if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'omp', 'agent', 'config.yml'))
  }
  for (const file of candidates) {
    try {
      const text = readFileSync(file, 'utf8')
      const block = /^modelRoles:[ \t]*\r?\n((?:[ \t]+.*\r?\n?)*)/m.exec(text)
      const match = block && /^[ \t]+default:[ \t]*['"]?([^\s'"#]+)/m.exec(block[1])
      if (match) return match[1]
    } catch {
      /* no readable OMP config at this location */
    }
  }
  return undefined
}

/** Hermes' own curated model catalog, written by its interactive picker. */
function readHermesModelCatalog(route) {
  const config = readHermesConfig(route)
  const roots = []
  // An explicitly configured file owns its sibling cache; otherwise search the
  // standard Hermes homes.
  if (typeof route.configPath === 'string' && route.configPath.length > 0) {
    roots.push(dirname(route.configPath))
  } else {
    if (config?.path) roots.push(dirname(config.path))
    if (typeof process.env.HERMES_HOME === 'string' && process.env.HERMES_HOME.length > 0) roots.push(process.env.HERMES_HOME)
    if (process.env.LOCALAPPDATA) roots.push(join(process.env.LOCALAPPDATA, 'hermes'))
    roots.push(profilePath('.hermes'))
  }
  for (const root of roots) {
    try {
      const parsed = JSON.parse(readFileSync(join(root, 'cache', 'model_catalog.json'), 'utf8'))
      const providers = parsed?.providers
      if (providers && typeof providers === 'object') return { providers, config }
    } catch {
      /* no catalog here */
    }
  }
  return { providers: null, config }
}

/**
 * Every model Hermes' own picker offers for the configured provider. The
 * catalog ids are the CLI's `-m` ids; a bare configured default is mapped to
 * its provider-qualified entry so the selected model stays in the list.
 */
function readHermesModelList(route) {
  const { providers, config } = readHermesModelCatalog(route)
  const configured = config?.modelProvider || route.provider
  const source = providers && (configured ? providers[configured] : undefined)
  const groups = source ? [source] : Object.values(providers ?? {})
  const ids = []
  for (const group of groups) {
    for (const model of Array.isArray(group?.models) ? group.models : []) {
      if (typeof model?.id === 'string' && model.id.length > 0 && !ids.includes(model.id)) ids.push(model.id)
    }
  }
  const fallback = config?.modelDefault ?? route.defaultModel
  if (fallback) {
    const qualified = ids.find((id) => id === fallback || id.endsWith(`/${fallback}`))
    if (qualified && !ids.includes(fallback)) {
      // Keep the exact configured id selectable even when the catalog qualifies it.
      ids.unshift(fallback)
    } else if (!qualified && !ids.includes(fallback)) {
      ids.unshift(fallback)
    }
  }
  return ids
}

/**
 * `hermes config get model.default --json` prints the configured default as a
 * JSON string. Older releases may print the raw YAML scalar instead, so both
 * shapes are accepted. Hermes publishes no non-interactive list of every
 * provider model; a profile that wants more than the default pins `models`.
 */
function parseHermesModelList(stdout) {
  const text = String(stdout ?? '').trim()
  if (text.length === 0) return []
  let value = text
  try {
    value = JSON.parse(text)
  } catch {
    /* a raw scalar from an older release */
  }
  if (value && typeof value === 'object') value = value.value ?? value.model ?? value.default
  if (typeof value !== 'string') return []
  const id = value.trim().replace(/^["']|["']$/g, '')
  if (
    id.length === 0 ||
    id.length > 200 ||
    id.startsWith('-') ||
    /\s/.test(id) ||
    /^(?:null|undefined|not set|\(not set\)|error\b)/i.test(id)
  ) return []
  return [id]
}

/**
 * Parse one `hermes chat --format stream-json` JSONL line. Each line is one
 * event; only `text` carries a streamable delta, and the terminal `result`
 * repeats the whole reply and the turn's token counters.
 */
function parseHermesLine(line) {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  if (!event || typeof event !== 'object') return null
  if (event.type === 'error') {
    const message = event?.message ?? event?.error?.message ?? (typeof event?.error === 'string' ? event.error : undefined)
    if (typeof message === 'string' && message.length > 0) {
      return { error: message, retryAfterMs: event?.retryAfterMs ?? event?.error?.retryAfterMs }
    }
    return null
  }
  if (event.type === 'text') {
    return typeof event.text === 'string' && event.text.length > 0 ? { text: event.text } : null
  }
  if (event.type !== 'result') return null
  const parsed = { terminal: true }
  const failed = typeof event.exit_code === 'number' && event.exit_code !== 0
  const message = event?.error?.message ?? (typeof event?.error === 'string' ? event.error : undefined)
  if (failed || message) {
    parsed.error = message || `Hermes exited with code ${event.exit_code ?? 'unknown'}`
  }
  // A release or a replay gap can omit deltas while still reporting the whole
  // reply here. The stream uses this only when no delta arrived.
  if (typeof event.text === 'string' && event.text.length > 0) parsed.finalText = event.text
  if (event.tokens && typeof event.tokens === 'object') parsed.usage = hermesUsage(event.tokens)
  return Object.keys(parsed).length > 0 ? parsed : null
}

/** Map Hermes' stream-json token counters onto the harness vocabulary. */
function hermesUsage(tokens) {
  const inputTokens = toCount(tokens.input)
  const outputTokens = toCount(tokens.output)
  const cacheReadTokens = toCount(tokens.cache_read ?? tokens.cacheRead)
  const cacheWriteTokens = toCount(tokens.cache_write ?? tokens.cacheWrite)
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: toCount(tokens.reasoning),
    totalTokens: toCount(tokens.total) || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  }
}

/**
 * Map Grok's snake_case token counters onto the harness usage vocabulary;
 * other releases send the camelCase spellings. An unreadable counter set or
 * one that maps to all zeros returns `undefined`, so a zero chunk the parser
 * cannot genuinely read is never recorded as real usage.
 */
function grokUsage(usage) {
  const mapped = {
    inputTokens: toCount(usage.input_tokens ?? usage.inputTokens),
    outputTokens: toCount(usage.output_tokens ?? usage.outputTokens),
    cacheReadTokens: toCount(usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? usage.cache_read_tokens),
    cacheWriteTokens: toCount(usage.cache_creation_input_tokens ?? usage.cacheWriteTokens ?? usage.cache_write_tokens),
    reasoningTokens: toCount(usage.reasoning_tokens ?? usage.reasoningTokens),
  }
  if (mapped.inputTokens + mapped.outputTokens + mapped.cacheReadTokens + mapped.cacheWriteTokens + mapped.reasoningTokens === 0) {
    return undefined
  }
  return mapped
}

/**
 * Map the route's final stop reason onto the finish chunk. `max_tokens` keeps
 * its own kind; any other non-standard reason rides along verbatim instead of
 * being presented to the harness as a clean stop.
 */
function finishStopReason(rawStop) {
  if (rawStop === 'max_tokens') return { kind: 'max-tokens' }
  if (rawStop && !['end_turn', 'stop', 'stop_sequence', 'end', 'completed', 'complete'].includes(rawStop)) {
    return { kind: 'stop', raw: rawStop }
  }
  return { kind: 'stop' }
}

/**
 * Parse one `codex exec --json` JSONL line. Codex emits item lifecycle events
 * and a final `turn.completed` with usage; older releases use flat
 * `agent_message` / `token_count` events, so both spellings are accepted.
 */
function parseCodexLine(line) {
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  const item = event?.item
  const itemType = item?.type
  if (event?.type === 'error' && typeof event.message === 'string' && event.message.length > 0) {
    return { error: event.message }
  }
  if (event?.type === 'turn.failed') {
    return { error: event?.error?.message ?? event?.message ?? 'the codex turn failed' }
  }
  if (itemType === 'error' && typeof item.message === 'string' && item.message.length > 0) {
    // `codex exec --json` reports nonfatal metadata fallbacks as item errors;
    // the turn's own top-level error/exit status decides failure.
    return { diagnostic: item.message }
  }
  if ((itemType === 'agent_message' || itemType === 'assistant_message') && typeof item.text === 'string' && item.text.length > 0) {
    return { text: item.text }
  }
  if (itemType === 'reasoning' && typeof item.text === 'string' && item.text.length > 0) {
    return { reasoning: item.text }
  }
  if (
    (event?.type === 'agent_message' || event?.type === 'assistant_message' || event?.type === 'text') &&
    typeof event.text === 'string' &&
    event.text.length > 0
  ) {
    return { text: event.text }
  }
  const usage = event?.usage ?? event?.info?.last_token_usage ?? event?.info?.total_token_usage
  if (usage && typeof usage === 'object') {
    const mapped = codexUsage(usage)
    // The harness requires disjoint input/cache counters. Keep rollout readers
    // in Codex's native accounting; only the streaming boundary subtracts cache.
    return { usage: { ...mapped, inputTokens: Math.max(0, mapped.inputTokens - mapped.cacheReadTokens) } }
  }
  return null
}

/** Adapt app-server notifications to the same chunks as other CLI routes. */
function parseCodexServerPacket(packet) {
  const params = packet?.params ?? {}
  if (packet?.method === 'item/agentMessage/delta') return { text: params.delta }
  if (packet?.method === 'item/reasoning/summaryTextDelta') return { reasoning: params.delta }
  if (packet?.method === 'thread/tokenUsage/updated') {
    const u = params.tokenUsage?.total
    if (!u) return null
    const mapped = codexUsage({ input_tokens: u.inputTokens, output_tokens: u.outputTokens,
      cached_input_tokens: u.cachedInputTokens, reasoning_output_tokens: u.reasoningOutputTokens, total_tokens: u.totalTokens })
    return { usage: { ...mapped, inputTokens: Math.max(0, mapped.inputTokens - mapped.cacheReadTokens) } }
  }
  return null
}

/** A bounded, quota-only RPC: never starts an inference turn or reads credentials. */
async function readLiveCodexLimits(route, cwd, options = {}) {
  const env = options.env && typeof options.env === 'object' ? options.env : process.env
  const child = spawnCommand(route, route.appServerArgs ?? ['app-server', '--listen', 'stdio://'],
    { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdin.on('error', () => {})
  child.stderr.resume()
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const send = packet => child.stdin.write(JSON.stringify(packet) + '\n')
  return await new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reader.close()
      killProcessTree(child)
      error ? reject(error) : resolve(result)
    }
    const timer = setTimeout(() => finish(new Error('Codex live quota request timed out')), 8000)
    child.on('error', error => finish(error))
    child.on('close', () => finish(new Error('Codex exited before returning live quota')))
    reader.on('line', line => {
      let packet
      try { packet = JSON.parse(line) } catch { return }
      if (packet.error) {
        const message = packet.error.message ?? 'Codex quota request failed'
        // A signed-out or API-key home answers the quota RPC with -32600.
        // Callers that can show a note get that instead of a failed probe.
        if (options.signedOutNote && (packet.error.code === -32600 || /not logged in|sign in|authenticat|api key/i.test(message))) {
          return finish(null, { signedOut: true, note: options.signedOutNote })
        }
        return finish(new Error(message))
      }
      if (packet.id === 1) {
        send({ method: 'initialized' })
        send({ id: 2, method: 'account/rateLimits/read' })
      }
      if (packet.id === 2) {
        const limits = packet.result?.rateLimitsByLimitId?.codex ?? packet.result?.rateLimits
        if (!limits || (!limits.primary && !limits.secondary)) {
          if (options.signedOutNote) return finish(null, { signedOut: true, note: options.signedOutNote })
          return finish(new Error('Codex returned no account quota windows'))
        }
        finish(null, limits)
      }
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'dsh_llm_cli', version: currentVersion() } } })
  })
}

/** Preserve native counters; the stream boundary subtracts cached input. */
function codexUsage(usage) {
  const inputTokens = toCount(usage.input_tokens)
  const outputTokens = toCount(usage.output_tokens)
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: toCount(usage.cached_input_tokens),
    cacheWriteTokens: 0,
    reasoningTokens: toCount(usage.reasoning_output_tokens),
    totalTokens: toCount(usage.total_tokens) || inputTokens + outputTokens,
  }
}

function toCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** The first finite number among the candidates, so CLI spellings can vary. */
function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

/**
 * Kill the whole process tree. On Windows, killing the direct child leaves a
 * grandchild that may still hold the stdout/stderr pipes, so `close` never
 * fires; `taskkill /T` takes the descendants with it.
 */
function killProcessTree(child) {
  if (!child || child.exitCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      // Do not kill the parent before taskkill has enumerated the tree: that
      // race leaves the grandchild behind. Fall back only if taskkill fails.
      killer.on('error', () => {
        try {
          child.kill()
        } catch {
          /* already gone */
        }
      })
      killer.on('exit', (code) => {
        if (code !== 0 && child.exitCode === null) {
          try {
            child.kill()
          } catch {
            /* already gone */
          }
        }
      })
      const fallback = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill()
          } catch {
            /* already gone */
          }
        }
      }, 1000)
      fallback.unref?.()
      killer.unref?.()
      return
    } catch {
      /* fall through to the direct kill */
    }
  }
  try {
    child.kill()
  } catch {
    /* already gone */
  }
}

/**
 * Resolve on `close`, but never wait forever: once the process itself has
 * exited, a grandchild holding a pipe must not keep the turn open.
 */
function waitForClose(child, graceMs = CLOSE_GRACE_MS) {
  return new Promise((resolve) => {
    let settled = false
    let grace
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(grace)
      resolve(value)
    }
    child.on('close', (code, signal) => finish({ code, signal }))
    child.on('error', (error) => finish({ code: null, signal: null, error }))
    child.on('exit', (code, signal) => {
      grace = setTimeout(() => finish({ code, signal }), graceMs)
      grace.unref?.()
    })
  })
}

/** The shim path behind a cmd.exe launch, or null for an ordinary spawn. */
function cmdShimTarget(bin, prefix) {
  if (process.platform !== 'win32' || !/(?:^|[\\/])cmd\.exe$/i.test(String(bin ?? ''))) return null
  if (prefix.length !== 4) return null
  if (!/^\/d$/i.test(prefix[0]) || !/^\/s$/i.test(prefix[1]) || !/^\/c$/i.test(prefix[2])) return null
  return prefix[3]
}

/**
 * Quote one argument for cmd.exe. Every argument gets its own quotes, so
 * `& | < > ( ) ^` stay literal; embedded quotes are doubled. A unique
 * environment placeholder preserves literal `%` because cmd expands `%VAR%`
 * even inside quotes.
 */
function quoteCmdArg(arg, percentVar) {
  const protectedArg = percentVar ? arg.replace(/%/g, `%${percentVar}%`) : arg
  return `"${protectedArg.replace(/"/g, '""')}"`
}

/**
 * A route carries the executable and any arguments that must come before the
 * real ones. A Windows shim resolved to a node script needs `node <script>`
 * ahead of the CLI arguments.
 */
function spawnCommand(route, args, options) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('llm-cli: CLI arguments must be an array of strings')
  }
  const bin = typeof route === 'string' ? route : route?.bin
  const prefix = typeof route === 'string' ? [] : route?.binArgs ?? []
  if (!Array.isArray(prefix) || prefix.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('llm-cli: the CLI prefix must be an array of strings')
  }
  // Hermes keeps credentials per profile. A route may name its profile so the
  // status probe, model list, sign-in and chat all read the same credential
  // store instead of the CLI's default home.
  const profile = typeof route === 'object' && typeof route?.profile === 'string' && route.profile.trim().length > 0
    ? route.profile.trim()
    : null
  const profileArgs = profile ? ['-p', profile] : []
  const launchArgs = [...profileArgs, ...args]
  const shim = cmdShimTarget(bin, prefix)
  if (shim) {
    // cmd.exe /s /c strips the first and last quote, so the command itself is
    // wrapped once more and every argument is quoted for cmd.
    const percentVar = `DSH_LLM_PCT_${randomUUID().replace(/-/g, '')}`
    const tail = launchArgs.map((arg) => quoteCmdArg(arg, percentVar)).join(' ')
    const command = `""${shim}"${tail ? ` ${tail}` : ''}"`
    return spawn(bin, ['/d', '/s', '/c', command], {
      ...options,
      env: { ...(options.env ?? process.env), [percentVar]: '%' },
      windowsVerbatimArguments: true,
    })
  }
  return spawn(bin, [...prefix, ...launchArgs], options)
}

/** The message to show when a route's executable cannot be launched at all. */
function launchErrorFor(route) {
  if (!route?.launchError) return null
  return `llm-cli: ${route.launchError}`
}

/** Spawn one CLI process and collect its stdout/stderr to completion. */
function runCapture(route, args, { cwd, timeoutMs, env = process.env, signal }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnCommand(route, args, { cwd, windowsHide: true, env, signal, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    const timer = timeoutMs ? setTimeout(() => killProcessTree(child), timeoutMs) : undefined
    const onAbort = () => killProcessTree(child)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      if (stdout.length >= MAX_CAPTURE_BYTES) return
      stdout += chunk.slice(0, MAX_CAPTURE_BYTES - stdout.length)
      if (stdout.length >= MAX_CAPTURE_BYTES) killProcessTree(child)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-MAX_DIAGNOSTIC_BYTES)
    })
    waitForClose(child).then((result) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (result.error) reject(result.error)
      else resolve({ code: result.code, stdout, stderr })
    })
  })
}

/** Read a fetch body with a hard byte cap, so a chunked response cannot grow memory unbounded. */
async function readBodyTextLimited(response, limit) {
  const reader = response.body?.getReader?.()
  if (!reader || typeof TextDecoder === 'undefined') return ''
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new Error('response body exceeds the size limit')
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock?.()
  }
  return text + decoder.decode()
}

/**
 * A PATH entry can arrive POSIX-shaped when the harness was launched from a
 * shell that rewrites PATH (git-bash, WSL interop). Native lookup needs a
 * Windows path, so translate those entries instead of failing every probe.
 */
function windowsPathEntry(dir) {
  const wsl = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(dir)
  if (wsl) return `${wsl[1].toUpperCase()}:\\${wsl[2].replace(/\//g, '\\')}`
  const msys = /^\/([a-zA-Z])\/(.*)$/.exec(dir)
  if (msys) return `${msys[1].toUpperCase()}:\\${msys[2].replace(/\//g, '\\')}`
  return dir
}

/**
 * Find a bare command on PATH the way a shell would, including the `.cmd` shims
 * npm installs. Node's own spawn lookup only finds executables, so without this
 * a globally installed CLI that ships nothing but a shim is invisible.
 */
function findOnPath(name) {
  if (process.platform !== 'win32') return null
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const extensions = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = join(windowsPathEntry(dir), `${name}${extension.toLowerCase()}`)
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        /* unreadable PATH entry */
      }
    }
  }
  return null
}

/** Split one batch invocation line into words, or null on shell operators. */
function tokenizeBatchLine(line) {
  const tokens = []
  let current = ''
  let started = false
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quoted) {
      if (char === '"') quoted = false
      else current += char
    } else if (char === '"') {
      quoted = true
      started = true
    } else if (char === '^') {
      current += line[index + 1] ?? ''
      index += 1
      started = true
    } else if (/\s/.test(char)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
    } else if ('&|<>'.includes(char)) {
      return null
    } else {
      current += char
      started = true
    }
  }
  if (quoted) return null
  if (started) tokens.push(current)
  return tokens
}

/** Expand `%~dp0` and `%VAR%` in a shim line without a shell. */
function expandShimToken(token, shimDir, vars) {
  const dirWithSep = shimDir.endsWith('\\') ? shimDir : `${shimDir}\\`
  let value = token
    .replace(/%~dp0[\\/]?/gi, dirWithSep)
    .replace(/%dp0%[\\/]?/gi, dirWithSep)
  const lookup = (name) => {
    const key = name.trim().toUpperCase()
    if (key === 'CD') return shimDir
    return vars.get(key) ?? process.env[name.trim()] ?? process.env[key]
  }
  for (let pass = 0; pass < 5; pass += 1) {
    const next = value.replace(/%([^%]+)%/g, (whole, name) => lookup(name) ?? whole)
    if (next === value) break
    value = next
  }
  return value
}

/**
 * Parse an interpreter-only shim into a direct launch of that interpreter.
 * Handing the shim to cmd.exe lets cmd re-parse argv, so `&`, `|`, `<`, `>`
 * or `%` in a prompt can change the command or expand. The shim itself names
 * the interpreter and its literal options, so those can be launched directly
 * with Node's safe argument quoting; only an unparseable shim falls back to
 * cmd.exe.
 */
function interpreterShimLaunch(bin, text, target) {
  const shimDir = dirname(bin)
  const lines = text.split(/\r?\n/)
  const vars = new Map()
  for (const raw of lines) {
    const assignment = /^\s*@?\s*set\s+"?([^="]+)=(.*?)"?\s*$/i.exec(raw)
    if (!assignment) continue
    vars.set(assignment[1].trim().toUpperCase(), expandShimToken(assignment[2], shimDir, vars))
  }
  let command
  for (const raw of lines) {
    let line = raw.trim().replace(/^@/, '').trim()
    if (!line || line.startsWith('::') || /^(?:rem|set|if|for|goto|echo|exit|endlocal|pause)\b/i.test(line)) continue
    if (line.startsWith(':')) continue
    line = line.replace(/^call\s+/i, '').replace(/^&\s*/, '')
    line = line.replace(/\s+\d?>&\d+\s*$/, '').replace(/\s+\d?>\s*(?:nul|con)\s*$/i, '')
    if (line) command = line
  }
  if (!command) return null
  const tokens = tokenizeBatchLine(command)
  if (!tokens || tokens.length === 0) return null
  const expanded = tokens.map((token) => (token === '%*' ? token : expandShimToken(token, shimDir, vars)))
  // A leftover %VAR% means the shim relied on a shell expansion this parse
  // cannot reproduce; letting cmd.exe run it is safer than guessing.
  if (expanded.some((token) => token !== '%*' && /%[^%]+%/.test(token))) return null
  const argsAt = expanded.indexOf('%*')
  if (argsAt !== -1 && argsAt !== expanded.length - 1) return null
  const words = argsAt === -1 ? expanded : expanded.slice(0, argsAt)
  const interpreter = words[0]
  if (!interpreter) return null
  const expected = (target.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/i, '')
  const actual = (interpreter.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/i, '')
  if (actual !== expected) return null
  if ((interpreter.includes('\\') || interpreter.includes('/')) && !existsSync(interpreter)) return null
  return { bin: interpreter, prefix: words.slice(1) }
}

/**
 * Node cannot spawn a `.cmd` or `.bat` without a shell, and a shell would put
 * the prompt on a command line where `&` and `|` mean something. The shim is a
 * text file that names its real target, so read it and launch that instead.
 *
 * npm's own shim assigns a variable first (`SET "NODE_EXE=%~dp0\node.exe"`) and
 * runs the script last, so every quoted candidate is collected: assignments are
 * skipped, a script wins over an executable, and the first target that exists is
 * used. Returns null when nothing resolves, and the caller then explains itself
 * rather than falling back to a shell.
 */
function resolveWindowsShim(bin) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(bin)) return { bin, prefix: [] }
  let text
  try {
    text = readFileSync(bin, 'utf8')
  } catch {
    return null
  }
  // Two kinds of quoted target: one the shim runs directly, and one it assigns
  // to a variable first. npm uses the second form for both its node and its
  // script, so an assigned target is used when there is no direct one.
  const direct = []
  const assigned = []
  for (const match of text.matchAll(/"([^"\r\n]+)"/g)) {
    const quoted = match[1]
    const isAssignment = quoted.includes('=')
    const value = (isAssignment ? quoted.slice(quoted.indexOf('=') + 1) : quoted).trim()
    // A shim may name the interpreter without a path (`"node.exe" -e ...`);
    // PATH lookup finds it, exactly as the batch file would.
    if (!/[\\/]/.test(value) && /^(?:node|python|python3|py)(?:\.exe)?$/i.test(value)) {
      ;(isAssignment ? assigned : direct).push(findOnPath(value.replace(/\.exe$/i, '')) ?? value)
      continue
    }
    if (!/\.(exe|js|mjs|cjs)$/i.test(value)) continue
    const relative = value.replace(/%~dp0\\?/gi, '').replace(/%dp0%\\?/gi, '').replace(/%[^%]*%/g, '')
    if (!relative || relative.includes('%')) continue
    const target = isAbsolute(relative) ? relative : join(dirname(bin), relative)
    try {
      if (existsSync(target)) (isAssignment ? assigned : direct).push(target)
    } catch {
      /* skip an entry the filesystem will not answer for */
    }
  }
  // A shim hands off on its last line, so the last matching target wins. npm
  // assigns a prefix helper before its real entry, and the later assignment is
  // the one it runs.
  const pick = (list, pattern) => {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (pattern.test(list[index])) return list[index]
    }
    return undefined
  }
  const target =
    pick(direct, /\.(js|mjs|cjs)$/i) ??
    pick(direct, /\.exe$/i) ??
    pick(direct, /^(?:node|python|python3|py)(?:\.exe)?$/i) ??
    pick(assigned, /\.(js|mjs|cjs)$/i) ??
    pick(assigned, /\.exe$/i) ??
    pick(assigned, /^(?:node|python|python3|py)(?:\.exe)?$/i)
  if (!target) return null
  // A batch shim can name only an interpreter and pass its script through its
  // own command line (`python -c`, `python -m`, `node -e`). Launching the bare
  // interpreter would drop that code, so reproduce the shim's own command line;
  // only a shim this parse cannot follow falls back to cmd.exe.
  const interpreter = /^(?:node|python|python3|py)(?:\.exe)?$/i.test(target.split(/[\\/]/).pop() ?? '')
  if (interpreter) {
    return interpreterShimLaunch(bin, text, target) ?? {
      bin: process.env.ComSpec ?? 'cmd.exe',
      prefix: ['/d', '/s', '/c', bin],
    }
  }
  return /\.exe$/i.test(target) ? { bin: target, prefix: [] } : { bin: process.execPath, prefix: [target] }
}

/** The first candidate that exists on disk, else the bare command name. */
function resolveBin(candidates) {
  const list = (Array.isArray(candidates) ? candidates : [candidates]).filter(Boolean)
  for (const candidate of list) {
    if (candidate.includes('\\') || candidate.includes('/')) {
      try {
        if (existsSync(candidate)) return candidate
      } catch {
        /* fall through */
      }
      continue
    }
    return findOnPath(candidate) ?? candidate
  }
  return list.pop()
}

function classifyFailure(message) {
  // A rejected flag is a configuration mistake; repeating the same request
  // cannot fix it, so it must not read as a transient provider failure.
  if (/unrecognized (?:option|argument)|unknown (?:option|flag|argument)|invalid (?:value|option|argument|flag)|unexpected argument/i.test(message)) return 'configuration'
  // Provider-side billing exhaustion is distinct from quota windows: the
  // account is out of balance or lacks the plan for this model.
  if (/\b1113\b|insufficient balance|no resource package/i.test(message)) return 'provider-billing'
  // A stored sign-in that expired needs a fresh login, not a new plan.
  if (/no access token found|invalid refresh token|invalid_grant|relogin_required/i.test(message)) return 'provider-auth-expired'
  // OpenCode rejects a stored Console credential server-side (issue #58891);
  // free and paid models fail alike until the credential is replaced.
  if (/workspace access denied/i.test(message)) return 'credential-rejected'
  if (/free usage limit|weekly limit|insufficient.quota|quota exhausted/i.test(message)) return 'quota'
  if (/not signed in|unauthenticated|unauthorized|HTTP 401/i.test(message)) return 'sign-in'
  if (/subscription|billing|payment|insufficient (credit|balance)|HTTP 402|HTTP 403/i.test(message)) return 'account-access'
  if (/rate limit|too many requests|HTTP 429/i.test(message)) return 'rate-limit'
  if (/connection refused|actively refused|ECONNREFUSED|upstream request failed|HTTP 50[0234]/i.test(message)) return 'upstream'
  if (/timed out|received no response/i.test(message)) return 'timeout'
}

const FAILURE_HINTS = {
  quota: 'Switch models or wait for quota to reset.',
  'sign-in': 'Check the CLI sign-in on the Harness host.',
  'account-access': 'Check model access and the provider plan for this account.',
  'provider-billing': 'The provider this route is pinned to rejected the request for lack of balance or plan; a funded account elsewhere is used only when the CLI points at it.',
  'provider-auth-expired': 'The CLI\'s stored sign-in has expired; re-authenticate on the Harness host, then send the message again.',
  'credential-rejected': 'The provider behind the selected model rejected the stored CLI credential. Choose a model from an authenticated provider, or re-authenticate that CLI on the Harness host.',
  'rate-limit': 'Wait before trying again, or choose another model.',
  upstream: 'Check the provider or gateway connection before retrying.',
  configuration: 'Fix the route arguments or configured binary for this provider; sending the same request again will not help.',
}
/** Shared last line of a turn that produced no answer, so every route reads alike. */
const RETRY_ADVICE = 'Send the message again; if it keeps happening, check the CLI sign-in and provider access on the Harness host.'

/**
 * omp prints a fatal startup failure as one `error: ...` line followed by a
 * source-code frame dump. Keep the actionable line and drop the frames; other
 * routes keep the compact one-line stderr report they already used.
 */
function stderrDetail(provider, stderr) {
  const text = stripAnsi(String(stderr ?? ''))
  if (provider === 'omp') {
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*error:\s*(.+?)\s*$/i.exec(line)
      if (match) return match[1]
    }
  }
  return text.trim().replace(/\s+/g, ' ').slice(0, 500)
}

/** Project one resolved session binding to the four durable identity fields. */
function resolvedAccountBinding(resolved, provider = 'codex') {
  if (!resolved || typeof resolved !== 'object') return undefined
  if (resolved.kind === 'conflict') return undefined
  if (resolved.kind === 'legacy') {
    return {
      accountId: null,
      bindingKey: `legacy:${provider}`,
      generation: 0,
      proof: 'legacy',
    }
  }
  try {
    return normalizeCodexBinding({
      accountId: resolved.accountId,
      bindingKey: resolved.bindingKey,
      generation: resolved.generation,
      proof: resolved.proof,
    })
  } catch {
    // A fresh-selection descriptor (no DSH session) may not carry a durable
    // generation/proof yet. It is not a session identity; ignore it rather
    // than failing an unrelated turn.
    return undefined
  }
}

/** One CLI-backed adapter serving every configured route. */
class CliAdapter {
  constructor(ctx, config, signIn, ledger) {
    this.ctx = ctx
    this.config = config
    this.signIn = signIn
    this.setup = signIn?.setup
    this.ledger = ledger
    this.listCache = new Map()
    this.limitsCache = undefined
    this.routeFactsCache = undefined
    this.routeFactsPending = undefined
    this.routeFactsEpoch = 0
    this.cliUsageCache = new Map()
    this.cliUsagePending = new Map()
    // A failed quota probe is cached for the same TTL as a successful one, so
    // every dashboard window does not spawn the CLI again just to fail.
    this.quotaFailures = new Map()
    // Per-link live quota (contract above) is held briefly. The raw CLI report
    // behind several links is held separately so one `omp usage` answers four
    // links instead of spawning four times.
    this.linkQuotaCache = new Map()
    this.linkQuotaPending = new Map()
    this.linkQuotaSources = new Map()
    this.linkQuotaSourcePending = new Map()
    // A credential change bumps the quota epoch. A probe that started before
    // the change must discard its result instead of caching the old account.
    this.linkQuotaEpoch = 0
    // WP31 host seam: set by apply() after the lazy accounts composition is
    // wired. Every audited spawn site below resolves its launch through this
    // object; until then the adapter behaves exactly as before.
    this.accounts = undefined
  }

  /**
   * The C3 map that owns this provider's durable refs (including the additive
   * `accountBinding`). Codex/OMP keep their own wrappers over the same file.
   */
  sessionMapFor(provider) {
    if (provider === 'codex') return this.codexSessions.map
    if (provider === 'omp') return this.ompSessions.map
    return this.cliSessions
  }

  /**
   * Resolve and apply one managed launch to an arbitrary spawn. A missing
   * account seam (older host/test) returns the original references.
   */
  async applyAccountSpawn(provider, route, args, options, context = {}) {
    if (!this.accounts || typeof this.accounts.getLaunch !== 'function') {
      return { route, args, options }
    }
    const launch = await this.accounts.getLaunch()
    const baseEnv = options?.env && typeof options.env === 'object' ? options.env : process.env
    const prepared = typeof context.dshSessionId === 'string' && context.dshSessionId !== ''
      ? launch.resolve({
        provider,
        dshSessionId: context.dshSessionId,
        route,
        baseEnv,
        signal: context.signal,
      })
      : launch.resolveSelection({ provider, route, baseEnv })
    return applyAccountLaunch(route, args, options, prepared.context)
  }

  /** Fresh-selection (quota/read) context; quota reads are not session-bound. */
  async accountReadLaunch(provider, route, baseEnv = process.env) {
    if (!this.accounts || typeof this.accounts.getLaunch !== 'function') return undefined
    const launch = await this.accounts.getLaunch()
    return launch.resolveSelection({ provider, route, baseEnv }).context
  }

  /**
   * Apply the fresh-selection context to a read probe. This is the audited
   * quota/usage path: `launch.route/args/options` are what a bounded capture
   * receives, so a managed home/profile can never be silently ignored.
   */
  async applyAccountRead(provider, route, args, options) {
    const context = await this.accountReadLaunch(
      provider,
      route,
      options?.env && typeof options.env === 'object' ? options.env : process.env,
    )
    if (!context) return { route, args, options }
    return applyAccountLaunch(route, args, options, context)
  }

  /**
   * Turn preparation: resolve the sticky binding, persist a fresh managed
   * selection at the plan point, and hold the store-use lease until the
   * streamed turn ends. The release is always idempotent.
   */
  async prepareAccountTurn(provider, route, options) {
    if (!this.accounts || typeof this.accounts.getLaunch !== 'function') {
      return { context: undefined, binding: undefined, release: async () => {} }
    }
    const launch = await this.accounts.getLaunch()
    if (typeof options?.sessionId !== 'string' || options.sessionId === '') {
      const prepared = launch.resolveSelection({ provider, route, baseEnv: process.env })
      return {
        context: prepared.context,
        binding: resolvedAccountBinding(prepared.resolved),
        release: async () => {},
      }
    }
    const prepared = await launch.prepare({
      provider,
      dshSessionId: options.sessionId,
      route,
      baseEnv: process.env,
      signal: options.signal,
    })
    return {
      context: prepared.context,
      binding: resolvedAccountBinding(prepared.resolved, provider),
      release: prepared.release,
    }
  }

  /**
   * Per-command account launch for a provider bridge. It resolves the durable
   * binding for this DSH session (never a mount-time env snapshot) and returns
   * the environment that must reach every protocol process.
   */
  async resolveCommandLaunch(provider, route, input = {}) {
    if (!this.accounts || typeof this.accounts.getLaunch !== 'function') return undefined
    const dshSessionId = typeof input.dshSessionId === 'string' && input.dshSessionId !== ''
      ? input.dshSessionId
      : dshSessionIdFromAgent(input.agent)
    if (!dshSessionId) return undefined
    const launch = await this.accounts.getLaunch()
    const prepared = launch.resolve({
      provider,
      dshSessionId,
      route,
      baseEnv: process.env,
      signal: input.signal,
    })
    const context = prepared.context
    const env = context?.mode === 'managed'
      ? applyAccountLaunch(route, [], { env: process.env }, context).options.env
      : process.env
    return {
      context,
      resolved: prepared.resolved,
      account: prepared.account,
      binding: resolvedAccountBinding(prepared.resolved, provider),
      env,
    }
  }

  /**
   * Bridge-level launch: the same sticky resolution as a command plus one
   * store-use lease held across the catalog/session/command dispatch. No binding
   * is persisted here; a provider writes its own four-field identity at the
   * session/thread commit point.
   */
  async resolveBridgeLaunch(input = {}) {
    if (!this.accounts || typeof this.accounts.getLaunch !== 'function') return undefined
    const provider = input.provider
    const route = provider ? this.config.providers?.[provider] : undefined
    if (typeof provider !== 'string' || provider === '' || !route) return undefined
    const dshSessionId = typeof input.dshSessionId === 'string' && input.dshSessionId !== ''
      ? input.dshSessionId
      : dshSessionIdFromAgent(input.agent)
    if (!dshSessionId) return undefined
    const launch = await this.accounts.getLaunch()
    if (typeof launch.lease !== 'function') return undefined
    const prepared = await launch.lease({
      provider,
      dshSessionId,
      route,
      baseEnv: process.env,
      signal: input.signal,
    })
    const context = prepared.context
    const env = context?.mode === 'managed'
      ? applyAccountLaunch(route, [], { env: process.env }, context).options.env
      : process.env
    return {
      context,
      resolved: prepared.resolved,
      account: prepared.account,
      binding: resolvedAccountBinding(prepared.resolved, provider),
      env,
      release: prepared.release,
    }
  }

  /**
   * Lazily create the OMP session map: a mount without an OMP turn must not
   * read or create the host's real `~/.dsh` session file.
   */
  get ompSessions() {
    this._ompSessions ??= createOmpSessions({
      file: this.config.sessionMapFile,
      sessionRoot: this.config.sessionDir,
    })
    return this._ompSessions
  }

  /**
   * Lazily create the shared C3 map for CLI routes without their own turn
   * adapter (Grok, OpenCode, Hermes). Codex and OMP reuse the map their turn
   * adapters write so a command resumes the session a turn created.
   */
  get cliSessions() {
    this._cliSessions ??= createSessionMap({ file: this.config.sessionMapFile })
    return this._cliSessions
  }

  /**
   * Create a durable Codex thread through the same app-server path a turn uses.
   * A command can arrive before any turn, so the shared thread store needs a
   * creator of its own instead of failing with "no Codex thread creator".
   */
  defaultCodexStartThread() {
    const route = this.config.providers?.codex
    if (!route) return undefined
    return async ({ model, cwd, signal, dshSessionId, binding } = {}) => {
      const directory = typeof cwd === 'string' && cwd.length > 0 ? cwd : this.config.cwd
      // A command can create the durable thread before any turn. Use the exact
      // binding the caller supplied, so the thread is opened in the same home
      // that will own its durable ref.
      let spawnContext
      let spawnEnv = process.env
      if (this.accounts && typeof this.accounts.getLaunch === 'function') {
        const launch = this.accounts.getLaunch()
        const baseEnv = process.env
        let prepared
        if (binding && typeof binding.accountId === 'string' && binding.accountId !== '') {
          prepared = launch.resolveAccount({
            provider: 'codex', accountId: binding.accountId, route, baseEnv, signal,
          })
        } else if (binding && binding.accountId === null) {
          prepared = launch.resolveLegacy({ provider: 'codex', route, baseEnv })
        } else if (typeof dshSessionId === 'string' && dshSessionId !== '') {
          prepared = launch.resolve({ provider: 'codex', dshSessionId, route, baseEnv, signal })
        } else {
          prepared = launch.resolveSelection({ provider: 'codex', route, baseEnv })
        }
        if (binding) {
          const resolved = resolvedAccountBinding(prepared.resolved, 'codex')
          if (!sameCodexBinding(resolved, binding)) {
            throw new Error(
              'Codex thread creator: the resolved account does not match the requested binding',
            )
          }
        }
        spawnContext = prepared.context
        spawnEnv = applyAccountLaunch(route, [], { env: baseEnv }, spawnContext).options.env
      }
      const spawn = (_bin, args, options) => {
        // Keep the legacy `route.appServerArgs ?? args` choice byte-identical;
        // a managed context only folds its env/argv prefix on top.
        const baseArgs = route.appServerArgs ?? args ?? ['app-server', '--listen', 'stdio://']
        const baseOptions = { ...options, env: options?.env ?? spawnEnv }
        const applied = spawnContext
          ? applyAccountLaunch(route, baseArgs, baseOptions, spawnContext)
          : { route, args: baseArgs, options: baseOptions }
        return spawnCommand(applied.route, applied.args, applied.options)
      }
      const protocol = createCodexProtocolClient({
        bin: route.bin,
        spawn,
        cwd: directory,
        env: spawnEnv,
      })
      const result = await protocol.request({
        method: 'thread/start',
        params: {
          ...(typeof model === 'string' && model.length > 0 ? { model } : {}),
          cwd: directory,
          sandbox: route.sandbox ?? 'read-only',
          approvalPolicy: 'never',
          // Durable on purpose: the command bridge and the TUI resume it.
          ephemeral: false,
        },
        signal,
      })
      const threadId = result?.thread?.id
      if (typeof threadId !== 'string' || threadId.length === 0) {
        throw new Error('Codex thread creator returned no thread id')
      }
      return {
        threadId,
        cwd: directory,
        ...(typeof model === 'string' && model.length > 0 ? { model } : {}),
      }
    }
  }

  /**
   * Lazily create the Codex thread map: a mount without a Codex turn must not
   * read or create the host's real `~/.dsh` session file.
   */
  get codexSessions() {
    this._codexSessions ??= createCodexSessions({
      file: this.config.sessionMapFile,
      startThread: this.config.codexStartThread ?? this.defaultCodexStartThread(),
    })
    return this._codexSessions
  }

  /** Record a failed turn so the dashboard shows it beside the successful ones. */
  recordFailure(provider, model, startedAt, message, retryAt) {
    this.ledger?.record({
      at: startedAt,
      ms: Date.now() - startedAt,
      provider,
      model,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      ok: false,
      error: String(message).slice(0, 200),
      failureCode: classifyFailure(message),
      retryAt,
    })
  }

  providerInfo(provider) {
    return { id: provider, name: this.config.providers[provider]?.displayName ?? provider }
  }

  /**
   * Load omp's native model catalog once per execution configuration. The
   * cache lives on the adapter, so two mounted profiles cannot serve each
   * other's limits, and a superseded load cannot overwrite a newer key.
   */
  async loadOmpModelInfo() {
    const route = this.config.providers.omp
    if (!route) return {}
    const key = JSON.stringify([route.bin, route.binArgs, route.modelInfoArgs, this.config.cwd])
    const cached = this.ompModelInfo
    if (cached?.key === key && Date.now() - cached.at < OMP_CATALOG_TTL_MS) return cached.byModel
    if (this.ompModelInfoPending?.key === key) return this.ompModelInfoPending.promise
    const pending = {
      key,
      promise: undefined,
    }
    pending.promise = readOmpCatalog(route, this.config.cwd)
      .then((byModel) => {
        if (this.ompModelInfoPending === pending) this.ompModelInfo = { at: Date.now(), key, byModel }
        return byModel
      })
      .catch(() => {
        // Retry soon rather than pinning an empty catalog for the full TTL.
        if (this.ompModelInfoPending === pending) {
          this.ompModelInfo = { at: Date.now() - (OMP_CATALOG_TTL_MS - 15000), key, byModel: {} }
        }
        return {}
      })
      .finally(() => {
        if (this.ompModelInfoPending === pending) this.ompModelInfoPending = undefined
      })
    this.ompModelInfoPending = pending
    return pending.promise
  }

  async loadOpencodeModelInfo() {
    const route = this.config.providers.opencode
    if (!route || route.modelInfoArgs === false) return
    if (this.opencodeModelInfo && Date.now() - this.opencodeModelInfo.at < LIST_TTL_MS) return
    if (this.opencodeModelInfoPending) return this.opencodeModelInfoPending
    const pending = this.fetchOpencodeModelInfo(route)
    this.opencodeModelInfoPending = pending
    try {
      const byModel = await pending
      if (this.opencodeModelInfoPending === pending) {
        // The CLI's first catalog request can answer before its background
        // server has loaded providers (`data: []`). Never pin an empty answer
        // for the full TTL: keep the last good catalog and retry soon.
        if (Object.keys(byModel).length > 0) this.opencodeModelInfo = { at: Date.now(), byModel }
        else {
          this.opencodeModelInfo = {
            at: Date.now() - (LIST_TTL_MS - 15000),
            byModel: this.opencodeModelInfo?.byModel ?? byModel,
          }
        }
      }
    } finally {
      if (this.opencodeModelInfoPending === pending) this.opencodeModelInfoPending = undefined
    }
  }

  async fetchOpencodeModelInfo(route) {
    const readOnce = async () => {
      const byModel = {}
      let answered = false
      try {
        const { code, stdout } = await runCapture(route, route.modelInfoArgs, { cwd: this.config.cwd, timeoutMs: 30000 })
        if (code === 0) {
          answered = true
          const payload = JSON.parse(stdout)
          for (const entry of (Array.isArray(payload) ? payload : payload.data ?? [])) {
            if (typeof entry.id !== 'string' || typeof entry.providerID !== 'string' || entry.enabled === false) continue
            byModel[`${entry.providerID}/${entry.id}`] = {
              contextWindow: firstNumber(entry.limit?.context),
              maxOutputTokens: firstNumber(entry.limit?.output),
              name: entry.name,
              variants: Array.isArray(entry.variants) ? entry.variants.map(variant => variant?.id) : [],
            }
          }
        }
      } catch { /* Older CLIs without the catalog API retain the labelled fallback. */ }
      return { byModel, answered }
    }
    let result = await readOnce()
    // A freshly started OpenCode server answers the first catalog request with
    // an empty list before providers are loaded. One short retry avoids
    // caching that cold answer and losing every published model limit.
    if (result.answered && Object.keys(result.byModel).length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      result = await readOnce()
    }
    return result.byModel
  }

  /** The CLI route keeps the harness default retry policy. */
  providerRetryPolicy() {
    return undefined
  }

  /** The CLIs expose no separate image-price estimate to the harness. */
  imageRequestPricing() {
    return undefined
  }

  /** Bind exact model metadata to this adapter generation. */
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  /**
   * Name the provider a Hermes failure was charged to, and the re-login command
   * when the stored sign-in is the thing that expired. Other routes keep their
   * own guidance.
   */
  failureAttribution(provider, failure) {
    if (failure === 'credential-rejected') {
      if (provider === 'opencode') {
        return 'This is OpenCode issue #58891: re-login with `opencode auth logout opencode <credential-id>` then `opencode auth login opencode --method device`; free models need only a free account, not a subscription.'
      }
      if (provider === 'omp') {
        const configured = readOmpDefaultModel(this.config.providers.omp)
        return `OMP's stored credential for the selected model's provider was rejected. Pick a model from an authenticated provider${configured ? ` (OMP's configured default is "${configured}")` : ''}, or run \`omp login openai-codex-device\` on the Harness host.`
      }
    }
    if (provider !== 'hermes' || (failure !== 'provider-billing' && failure !== 'provider-auth-expired')) return ''
    const config = readHermesConfig(this.config.providers.hermes)
    const pinned = config?.modelProvider
    if (failure === 'provider-billing' && pinned) {
      return `Hermes is pinned to provider "${pinned}" (model.provider); a different funded account is used only when that setting points at it.`
    }
    if (failure === 'provider-auth-expired') {
      const target = pinned || 'nous'
      return `The stored sign-in for the pinned provider "${target}" has expired; run \`hermes auth add ${target}\` on the Harness host.`
    }
    return ''
  }

  /**
   * Explain a turn that produced no text. A signed-out CLI is the common cause
   * and the one case the plugin can act on: it starts the CLI's own sign-in and
   * reports the page and code the human must confirm, so the next attempt works.
   */
  async describeEmptyTurn(route, provider, exit, stderr, signal) {
    if (this.signIn) {
      try {
        const status = await this.signIn.status(provider)
        // Free-model routes (OpenCode) mark sign-in optional: an empty answer
        // must not start a device login the user does not need.
        const optional = LOGIN[provider]?.optional === true
        if (!status.signedIn && !optional) {
          const started = await this.signIn.start(provider, signal)
          const where = started.url
            ? `Open ${started.url}${started.code ? ` and confirm code ${started.code}` : ''}`
            : started.code ? `Confirm code ${started.code}` : ''
          return `llm-cli: "${route.displayName}" is not signed in, so it cannot answer yet. ${
            where ? `${where}, then send the message again.` : 'Sign in on the Harness host, then send the message again.'
          }`
        }
      } catch {
        /* fall through to the plain explanation */
      }
    }
    const reported = stderrDetail(provider, stderr)
    const detail = reported ? `The CLI reported: ${reported}` : ''
    const failure = classifyFailure(reported)
    const hint = failure === 'configuration'
      ? `Fix providers.${provider} arguments or its configured binary; sending the same request again will not help.`
      : FAILURE_HINTS[failure] ?? RETRY_ADVICE
    const attribution = this.failureAttribution(provider, failure)
    return [
      `llm-cli: "${route.displayName}" produced no reply (exit ${exit?.code ?? 'null'}), so there is no answer to show.`,
      detail,
      hint,
      attribution,
    ].filter(Boolean).join(' ')
  }

  async listModels(provider) {
    const route = this.config.providers[provider]
    if (!route) return []
    if (provider === 'hermes' && modelEntries(route.models).length === 0) {
      // The provider's own picker catalog is the richest non-interactive
      // source; it is read by `readModels` below without spawning the CLI.
      const config = readHermesConfig(route)
      if (config?.modelProvider && !route.provider) route.provider = config.modelProvider
      if (config?.modelDefault && !route.defaultModel) route.defaultModel = config.modelDefault
    }
    if (provider === 'omp') {
      await this.loadOmpModelInfo()
      const configured = modelEntries(route.models)
      const catalog = this.ompModelInfo?.byModel ?? {}
      const ids = Object.keys(catalog)
      // A pinned list still wins; otherwise the CLI's own catalog is the
      // picker, including its display names and exact limits.
      if (configured.length === 0 && ids.length > 0) {
        // Keep OMP's configured default first so a new session does not pick
        // whichever provider sorts first (often an unauthenticated one).
        const preferred = route.defaultModel && ids.includes(route.defaultModel)
          ? [route.defaultModel, ...ids.filter((id) => id !== route.defaultModel)]
          : ids
        return preferred.map((id) => ({ provider, id, name: catalog[id].name ?? id }))
      }
    }
    if (provider === 'opencode') {
      await this.loadOpencodeModelInfo()
      // The catalog API already carries the exact ids the picker offers; using
      // it avoids a separate `opencode models` process on every cold load.
      const catalog = this.opencodeModelInfo?.byModel ?? {}
      const catalogIds = Object.keys(catalog)
      if (catalogIds.length > 0) {
        const configured = modelEntries(route.models)
        // An explicit reader is a profile override; the catalog only replaces
        // the CLI's own `models` listing.
        if (configured.length === 0 && typeof route.readModels !== 'function') {
          return catalogIds.map((id) => ({ provider, id, name: catalog[id].name ?? id }))
        }
      }
    }
    const configured = modelEntries(route.models)
    if (configured.length > 0) {
      return configured.map((entry) => ({ provider, id: entry.id, name: entry.name ?? entry.id }))
    }
    const cached = this.listCache.get(provider)
    if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.models
    let ids = []
    if (typeof route.readModels === 'function') {
      try {
        ids = await route.readModels()
      } catch (error) {
        this.ctx.logger?.warn?.(`llm-cli: could not read the model list for route "${provider}"`)
      }
      // A disk catalog that has no answer for this profile leaves the CLI's
      // own listing as the fallback, exactly as before.
      if (ids.length === 0 && Array.isArray(route.listArgs)) {
        try {
          const { code, stdout } = await runCapture(route, route.listArgs, {
            cwd: this.config.cwd,
            timeoutMs: 30000,
          })
          if (code === 0) ids = route.parseList ? route.parseList(stdout) : []
        } catch {
          /* the disk reader already had its chance */
        }
      }
    } else {
      try {
        const { code, stdout } = await runCapture(route, route.listArgs ?? [], {
          cwd: this.config.cwd,
          timeoutMs: 30000,
        })
        if (code === 0) ids = route.parseList ? route.parseList(stdout) : []
        else this.ctx.logger?.warn?.(`llm-cli: could not list models for route "${provider}" (exit ${code ?? 'null'})`)
      } catch (error) {
        this.ctx.logger?.warn?.(`llm-cli: could not list models for route "${provider}"`)
      }
    }
    if (!Array.isArray(ids)) ids = []
    if (ids.length === 0 && route.defaultModel) ids = [route.defaultModel]
    const models = ids.map((id) => ({ provider, id, name: id }))
    this.listCache.set(provider, { at: Date.now(), models })
    return models
  }

  /**
   * What this route can honestly say about one model's limits. Grok's CLI
   * caches the limits its own proxy publishes; the OpenCode CLI prints model
   * ids without limits, so the harness default stands in and says so.
   */
  limitsFor(provider, model) {
    const route = this.config.providers[provider]
    // A profile may state one model's limits where its CLI publishes none
    // (OpenCode prints ids only). A configured entry wins over every probe.
    const configured = modelEntries(route?.models).find((entry) => entry.id === model)
    const configuredContext = configured?.contextWindow
    const configuredMax = configured?.maxOutputTokens
    const maxField = configuredMax === undefined ? {} : { maxOutputTokens: configuredMax }
    if (provider === 'hermes') {
      return {
        contextWindow: configuredContext ?? route?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        ...maxField,
        source:
          configuredContext !== undefined
            ? 'configured for this model'
            : route?.contextWindow ? 'configured for this route'
              : 'harness default: Hermes CLI publishes no per-model limits',
      }
    }
    if (provider === 'omp') {
      const native = this.ompModelInfo?.byModel?.[model]
      const nativeContext = native?.contextWindow > 0 ? native.contextWindow : undefined
      return {
        contextWindow: configuredContext ?? nativeContext ?? route?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        providerContextWindow: nativeContext,
        maxOutputTokens: configuredMax ?? (native?.maxOutputTokens > 0 ? native.maxOutputTokens : undefined),
        source:
          configuredContext !== undefined
            ? 'configured for this model'
            : nativeContext ? 'omp model catalog'
              : route?.contextWindow ? 'configured for this route'
                : 'harness default: omp model catalog unavailable',
      }
    }
    if (provider === 'opencode') {
      const native = this.opencodeModelInfo?.byModel?.[model]
      const nativeContext = native?.contextWindow > 0 ? native.contextWindow : undefined
      const cap = route?.contextWindowCap > 0 ? route.contextWindowCap : undefined
      const preserveFree = route?.preserveFreeContext !== false && /(?:^|[-/])free$/.test(model) && nativeContext >= 1000000
      const contextWindow = configuredContext ?? route?.contextWindow ??
        (nativeContext ? (cap && !preserveFree ? Math.min(cap, nativeContext) : nativeContext) : DEFAULT_CONTEXT_WINDOW)
      return {
        contextWindow,
        providerContextWindow: nativeContext,
        maxOutputTokens: configuredMax ?? (native?.maxOutputTokens > 0 ? native.maxOutputTokens : undefined),
        source: configuredContext !== undefined ? 'configured for this model'
          : route?.contextWindow ? 'configured for this route'
            : nativeContext ? `opencode model catalog${contextWindow < nativeContext ? ' (configured context cap)' : ''}`
              : 'harness default: OpenCode model catalog unavailable',
      }
    }
    if (provider === 'codex') {
      const entry = readCodexCatalog(route?.modelsCacheFile ?? this.config.codexModelsCache).find(row => row.slug === model)
      const window = entry?.context_window
      const percent = entry?.effective_context_window_percent
      const catalogContext = Number.isSafeInteger(window) && window > 0
        ? Math.max(1, Math.floor(window * (Number.isFinite(percent) && percent > 0 && percent <= 100 ? percent / 100 : 1)))
        : undefined
      return {
        contextWindow: configuredContext ?? catalogContext ?? route?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        providerContextWindow: catalogContext !== undefined ? window : undefined,
        ...maxField,
        source:
          configuredContext !== undefined
            ? 'configured for this model'
            : catalogContext !== undefined ? 'Codex model catalog'
              : route?.contextWindow ? 'configured for this route'
                : 'harness default: Codex catalog has no context for this model',
      }
    }
    if (provider !== 'grok') {
      return {
        contextWindow: configuredContext ?? route?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        ...maxField,
        source:
          configuredContext !== undefined
            ? 'configured for this model'
            : `harness default: the ${route?.displayName ?? provider} CLI publishes no model limits`,
      }
    }
    const now = Date.now()
    if (!this.limitsCache || now - this.limitsCache.at > LIMITS_TTL_MS) {
      this.limitsCache = { at: now, byModel: readGrokModelLimits(route?.modelsCacheFile) }
    }
    const byModel = this.limitsCache.byModel
    const found = byModel[model]
    return {
      ...found,
      // The cache's effective limit is the published default window, or the
      // maximum unlockable window when the cache carries `context_windows`.
      contextWindow: configuredContext ?? found?.contextWindow ?? route?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      ...maxField,
      source:
        configuredContext !== undefined
          ? 'configured for this model'
          : found?.contextWindow ? found.source
            : route?.contextWindow ? 'configured for this route'
            : Object.keys(byModel).length === 0
            ? 'grok models cache unavailable: sign in with the grok CLI to refresh it'
            : 'harness default: Grok cache has no default context for this exact model',
    }
  }

  /**
   * Route identity, sign-in state, model limits and recorded usage for the
   * dashboard. Sign-in probes spawn the CLI, so the whole answer is held for a
   * short TTL.
   */
  async routeFacts({ plansReady } = {}) {
    const now = Date.now()
    if (this.routeFactsCache && now - this.routeFactsCache.at < ROUTE_FACTS_TTL_MS) {
      return this.refreshCachedQuotas(this.routeFactsCache.entries)
    }
    // Two dashboard requests can miss the same TTL. Share one probe instead of
    // spawning every sign-in and model probe twice.
    if (this.routeFactsPending) return this.routeFactsPending
    const pending = this.readRouteFacts({ plansReady })
    this.routeFactsPending = pending
    try {
      return await pending
    } finally {
      if (this.routeFactsPending === pending) this.routeFactsPending = undefined
    }
  }

  /**
   * The route-facts cache is longer than the quota TTL (sign-in and model
   * probes are expensive; quota is cheap and should not look 5 minutes old).
   * On a warm route-facts hit, refresh only the link quotas whose own 60 s TTL
   * has expired and keep the longer cache for everything else.
   */
  async refreshCachedQuotas(entries) {
    const now = Date.now()
    const stale = []
    for (const entry of entries) {
      for (const link of entry.links ?? []) {
        const checkedAt = link.quota?.checkedAt
        if (typeof checkedAt !== 'number' || now - checkedAt >= LINK_QUOTA_TTL_MS) {
          stale.push({ provider: entry.id, link })
        }
      }
    }
    if (stale.length === 0) return entries
    const refreshed = await Promise.all(stale.map(async ({ provider, link }) => {
      const spec = linkFor(provider, link.id, this.config.providers[provider]) ?? link
      return [`${provider}:${link.id}`, await this.linkQuota(provider, spec)]
    }))
    const byKey = new Map(refreshed)
    const next = entries.map((entry) => ({
      ...entry,
      links: (entry.links ?? []).map((link) => {
        const key = `${entry.id}:${link.id}`
        return byKey.has(key) ? { ...link, quota: byKey.get(key) } : link
      }),
    }))
    if (this.routeFactsCache?.entries === entries) this.routeFactsCache = { at: this.routeFactsCache.at, entries: next }
    return next
  }

  async readRouteFacts({ plansReady } = {}) {
    const epoch = this.routeFactsEpoch
    if (plansReady) this.plansReadyForQuota = plansReady
    const usage = new Map(this.ledger?.summary().providers.map((row) => [row.key, row]) ?? [])
    await this.loadOpencodeModelInfo()
    // Sign-in probes spawn a CLI each, and model listing may too. They are
    // independent routes, so run them together instead of serializing several
    // second-long child processes behind the dashboard's first paint.
    const entries = await Promise.all(Object.entries(this.config.providers).map(async ([id, route]) => {
      const configured = modelEntries(route.models)
      const specs = providerLinks(id, route)
      // The sign-in probe, the route-level probe, the model list and every
      // link's live quota are independent, so they share one first-paint wait
      // instead of running in sequence. A quota failure already returns a
      // note, never a rejection.
      const catalogSignedIn = route.signedInFromCatalog
        ? this.loadOmpModelInfo().then(() => Object.keys(this.ompModelInfo?.byModel ?? {}).length > 0)
        : Promise.resolve(undefined)
      const linkStatuses = this.signIn && specs.length > 0
        ? typeof this.signIn.statuses === 'function'
          ? this.signIn.statuses(id).catch(() => [])
          // A test or host may provide only the single-link status surface.
          : Promise.all(specs.map((spec) => this.signIn.status(id, spec.id).catch(() => ({ signedIn: null }))))
        : Promise.resolve([])
      // The route-level answer is the CLI-level one, not "any curated link".
      // That keeps main's behavior when Hermes is signed in through a provider
      // that has no curated link.
      const routeStatus = this.signIn && specs.length > 0
        && typeof this.signIn.statuses === 'function'
        && typeof this.signIn.status === 'function'
        ? this.signIn.status(id).catch(() => null)
        : Promise.resolve(null)
      const linksQuota = Promise.all(specs.map(async (spec) => {
        // The Grok budget can be derived from `cliUsage` (lastPlans). Wait for
        // that probe before deciding the budget is "not configured", so a cold
        // first paint does not cache a missing weekly limit for five minutes.
        if (id === 'grok' && spec.quota === 'grok' && plansReady) {
          await plansReady.catch(() => null)
        }
        return this.linkQuota(id, spec)
      }))
      // No model filter is configured, so the route offers whatever the CLI
      // lists (listModels already falls back to the default model).
      const listedModels = configured.length > 0
        ? Promise.resolve(configured.map((entry) => entry.id))
        : this.listModels(id).then((models) => models.map((model) => model.id))
      const [catalogSignedInValue, linkStatusesValue, routeStatusValue, listedModelIds, linkQuotaValues] = await Promise.all([
        catalogSignedIn,
        linkStatuses,
        routeStatus,
        listedModels,
        linksQuota,
      ])
      const signedIn = route.signedInFromCatalog
        ? catalogSignedInValue
        : typeof routeStatusValue?.signedIn === 'boolean'
          ? routeStatusValue.signedIn
          : linkStatusesValue.length > 0
            ? linkStatusesValue.some((status) => status.signedIn === true)
            : null
      const row = usage.get(id)
      return {
        id,
        displayName: route.displayName ?? id,
        signedIn,
        signInOptional: LOGIN[id]?.optional === true,
        links: specs.map((spec, index) => ({
          // Allowlist the public fields; never spread the spec, because that
          // would export argv (`loginArgs`/`statusArgs`) or a future secret.
          id: spec.id,
          label: spec.label,
          provider: spec.provider,
          kind: spec.kind,
          optional: spec.optional,
          default: spec.default,
          note: spec.note,
          quota: linkQuotaValues[index],
          readOnly: spec.readOnly,
          manageNote: spec.manageNote,
          signedIn: typeof linkStatusesValue[index]?.signedIn === 'boolean'
            ? linkStatusesValue[index].signedIn
            : spec.default && route.signedInFromCatalog
              ? signedIn
              : null,
          error: linkStatusesValue[index]?.error ?? '',
        })),
        bin: Array.isArray(route.bin) ? route.bin[0] : route.bin,
        defaultModel: route.defaultModel,
        models: listedModelIds.map((model) => ({ id: model, ...this.limitsFor(id, model) })),
        usage: {
          turns: row?.turns ?? 0,
          errors: row?.errors ?? 0,
          inputTokens: row?.inputTokens ?? 0,
          outputTokens: row?.outputTokens ?? 0,
          cacheReadTokens: row?.cacheReadTokens ?? 0,
          costUsd: row?.costUsd ?? 0,
          costTurns: row?.costTurns ?? 0,
          ms: row?.ms ?? 0,
          lastAt: row?.lastAt ?? 0,
        },
      }
    }))
    // Sign-in and model probes can take seconds; start the TTL after they finish.
    if (epoch === this.routeFactsEpoch) this.routeFactsCache = { at: Date.now(), entries }
    return entries
  }

  /**
   * Drop every live quota answer after a credential changes. The dashboard's
   * route facts are also cleared so the next paint probes the new account
   * instead of showing the previous link's windows for five minutes.
   */
  invalidateLinkQuotas() {
    // Bump first: every in-flight probe reads the epoch when it starts and
    // refuses to cache when it no longer matches.
    this.linkQuotaEpoch += 1
    this.linkQuotaCache.clear()
    this.linkQuotaSources.clear()
    // Cancel in-flight work too, so a late result cannot repopulate a cache
    // for the previous account even if its own `.then` races this clear.
    this.linkQuotaPending.clear()
    this.linkQuotaSourcePending.clear()
    this.routeFactsCache = undefined
    this.routeFactsPending = undefined
    this.routeFactsEpoch += 1
  }

  /** The child environment used by quota probes: no ambient API keys. */
  quotaEnv() {
    return this.config.quotaEnv && typeof this.config.quotaEnv === 'object'
      ? this.config.quotaEnv
      : process.env
  }

  /**
   * One link's live quota, cached for a minute with in-flight coalescing. A
   * failed probe reuses the last good snapshot and adds `error`; a link is
   * never nulled because one provider API had a bad minute.
   */
  async linkQuota(provider, spec) {
    const route = this.config.providers[provider]
    const link = linkFor(provider, spec?.id, route) ?? spec
    const source = link?.quota ?? spec?.quota ?? provider
    const key = `${provider}:${link?.id ?? spec?.id ?? source}`
    const now = Date.now()
    const cached = this.linkQuotaCache.get(key)
    if (cached && now - cached.at < LINK_QUOTA_TTL_MS) return cached.value
    const pending = this.linkQuotaPending.get(key)
    if (pending) return pending
    const epoch = this.linkQuotaEpoch
    const run = this.readLinkQuota(provider, link, source)
      .then((value) => {
        // A credential change may land while this probe is running. Its answer
        // belongs to the old account, so return it to the caller but never
        // cache it for the next dashboard paint.
        if (epoch === this.linkQuotaEpoch) this.linkQuotaCache.set(key, { at: Date.now(), value })
        return value
      })
      .catch((error) => {
        const message = sanitizeQuotaText(error?.message ?? error, 300) ?? 'quota probe failed'
        // Keep the last good timestamp and values; the error is new, not the
        // time the quota was observed. A first failure has no last-good time.
        const value = cached?.value
          ? { ...cached.value, error: message }
          : unavailableQuota(source, undefined, { error: message })
        if (epoch === this.linkQuotaEpoch) this.linkQuotaCache.set(key, { at: Date.now(), value })
        return value
      })
    this.linkQuotaPending.set(key, run)
    try {
      return await run
    } finally {
      if (this.linkQuotaPending.get(key) === run) this.linkQuotaPending.delete(key)
    }
  }

  /** Raw `omp usage --json`, shared by every link on the OMP route. */
  async ompUsagePayload(route) {
    const key = 'omp'
    const cached = this.linkQuotaSources.get(key)
    if (cached && Date.now() - cached.at < LINK_QUOTA_TTL_MS) return cached.value
    const pending = this.linkQuotaSourcePending.get(key)
    if (pending) return pending
    const epoch = this.linkQuotaEpoch
    const run = (async () => {
      const baseEnv = probeEnv(this.quotaEnv())
      const applied = await this.applyAccountRead(
        'omp',
        route,
        route?.quotaArgs ?? ['usage', '--json'],
        { cwd: this.config.cwd, env: baseEnv },
      )
      const { code, stdout } = await runCapture(applied.route, applied.args, {
        cwd: this.config.cwd,
        timeoutMs: 15000,
        env: applied.options.env,
      })
      if (code !== 0) throw new Error(`omp usage --json failed (exit ${code ?? 'null'})`)
      let payload
      try { payload = JSON.parse(stdout) } catch { throw new Error('omp returned an unreadable usage report') }
      if (epoch === this.linkQuotaEpoch) this.linkQuotaSources.set(key, { at: Date.now(), value: payload })
      return payload
    })()
    this.linkQuotaSourcePending.set(key, run)
    try {
      return await run
    } finally {
      if (this.linkQuotaSourcePending.get(key) === run) this.linkQuotaSourcePending.delete(key)
    }
  }

  /** Raw `hermes usage --json --provider <p>` for one provider link. */
  async hermesUsagePayload(route, provider) {
    const key = `hermes:${provider}`
    const cached = this.linkQuotaSources.get(key)
    if (cached && Date.now() - cached.at < LINK_QUOTA_TTL_MS) return cached.value
    const pending = this.linkQuotaSourcePending.get(key)
    if (pending) return pending
    const epoch = this.linkQuotaEpoch
    const run = (async () => {
      const baseEnv = probeEnv(this.quotaEnv())
      const applied = await this.applyAccountRead(
        'hermes',
        route,
        Array.isArray(route?.quotaArgs) ? route.quotaArgs : ['usage', '--json'],
        { cwd: this.config.cwd, env: baseEnv },
      )
      const args = [...applied.args]
      if (!args.includes('--provider')) args.push('--provider', provider)
      const { code, stdout } = await runCapture(applied.route, args, {
        cwd: this.config.cwd,
        timeoutMs: 15000,
        env: applied.options.env,
      })
      if (code !== 0) throw new Error(`hermes usage --json failed (exit ${code ?? 'null'})`)
      let payload
      try { payload = JSON.parse(stdout) } catch { throw new Error('hermes returned an unreadable usage report') }
      if (epoch === this.linkQuotaEpoch) this.linkQuotaSources.set(key, { at: Date.now(), value: payload })
      return payload
    })()
    this.linkQuotaSourcePending.set(key, run)
    try {
      return await run
    } finally {
      if (this.linkQuotaSourcePending.get(key) === run) this.linkQuotaSourcePending.delete(key)
    }
  }

  /**
   * Resolve the OpenCode Go key once per minute. Only the key string is kept;
   * the export rows are reduced in memory by `extractOpencodeKey`.
   */
  async opencodeQuotaKey(route, source) {
    // Console and Go are separate links with independent credentials. A shared
    // `opencode-key` cache would let the first link's key answer the other's
    // quota, so the cache key includes the link's quota source.
    const key = `opencode-key:${source}`
    const cached = this.linkQuotaSources.get(key)
    if (cached && Date.now() - cached.at < LINK_QUOTA_TTL_MS) return cached.value
    const pending = this.linkQuotaSourcePending.get(key)
    if (pending) return pending
    const epoch = this.linkQuotaEpoch
    const run = extractOpencodeKey({
      env: this.quotaEnv(),
      source,
      run: async (args) => {
        const applied = await this.applyAccountRead(
          'opencode',
          route,
          args,
          { cwd: this.config.cwd, timeoutMs: 15000, env: probeEnv(this.quotaEnv()) },
        )
        return runCapture(applied.route, applied.args, applied.options)
      },
    }).catch(() => ({ note: 'Quota needs an OpenCode API key' }))
      .then((result) => {
        if (epoch === this.linkQuotaEpoch) this.linkQuotaSources.set(key, { at: Date.now(), value: result })
        return result
      })
    this.linkQuotaSourcePending.set(key, run)
    try {
      return await run
    } finally {
      if (this.linkQuotaSourcePending.get(key) === run) this.linkQuotaSourcePending.delete(key)
    }
  }

  /** The configured Grok weekly budget, or one already derived by plans. */
  async grokQuota() {
    const configured = this.config.plan?.grok?.weeklyPremium
    if (configured !== undefined) return normalizeGrokBudget(configured)
    // `computePlans` runs inside `cliUsage`. Wait for that probe so a cold
    // first paint cannot cache "not configured" before lastPlans exists.
    if (this.plansReadyForQuota) await this.plansReadyForQuota.catch(() => null)
    const derived = this.lastPlans?.grokWeekly
    if (derived && derived.enabled === true) return normalizeGrokBudget(derived)
    return normalizeGrokBudget(undefined)
  }

  /** Choose the source that can actually answer this route/link pair. */
  async readLinkQuota(provider, link, source) {
    const route = this.config.providers[provider]
    if (!route) return unavailableQuota(source, `Quota is unavailable because the ${provider} route is disabled`)
    if (this.setup && !this.setup.status(provider).installed) {
      return unavailableQuota(source, `Quota needs the ${provider} CLI installed`)
    }
    const linkProvider = typeof link?.provider === 'string' && link.provider.length > 0 ? link.provider : provider

    if (source === 'codex') {
      if (provider === 'codex') {
        const env = probeEnv(this.quotaEnv())
        const codexHome = link?.codexHome ?? route?.codexHome ?? env.CODEX_HOME
        if (typeof codexHome === 'string' && codexHome.length > 0) env.CODEX_HOME = codexHome
        const applied = await this.applyAccountRead(
          'codex',
          route,
          route.appServerArgs ?? ['app-server', '--listen', 'stdio://'],
          { cwd: this.config.cwd, env },
        )
        const limits = await readLiveCodexLimits(applied.route, this.config.cwd, {
          env: applied.options.env,
          signedOutNote: 'ChatGPT sign-in required for Codex quota',
        })
        return normalizeCodexLimits(limits)
      }
      if (provider === 'omp') return normalizeOmpUsage(await this.ompUsagePayload(route), linkProvider)
      if (provider === 'hermes') return normalizeHermesUsage(await this.hermesUsagePayload(route, linkProvider), linkProvider)
      return unavailableQuota(source, 'Quota unavailable for the OpenCode ChatGPT link')
    }

    if (source === 'anthropic') {
      if (provider === 'omp') return normalizeOmpUsage(await this.ompUsagePayload(route), linkProvider)
      if (provider === 'hermes') return normalizeHermesUsage(await this.hermesUsagePayload(route, linkProvider), linkProvider)
      return unavailableQuota(source, 'Quota unavailable for an Anthropic API key')
    }

    if (source === 'nous') {
      return unavailableQuota(source, 'Quota unavailable for Nous Portal')
    }

    if (source === 'openrouter') {
      if (provider === 'hermes') return normalizeHermesUsage(await this.hermesUsagePayload(route, linkProvider), linkProvider)
      return unavailableQuota(source, 'Quota unavailable for OpenRouter on this route')
    }

    if (source === 'grok') {
      if (provider === 'omp') return normalizeOmpUsage(await this.ompUsagePayload(route), linkProvider)
      if (provider === 'grok') return this.grokQuota()
      return unavailableQuota(source, 'Quota unavailable for the Grok link on this route')
    }

    if (source === 'opencode-go' || source === 'opencode') {
      if (provider === 'omp') return normalizeOmpUsage(await this.ompUsagePayload(route), linkProvider)
      if (provider === 'hermes') return normalizeHermesUsage(await this.hermesUsagePayload(route, linkProvider), linkProvider)
      if (provider === 'opencode') {
        // The Go link is read-only and must use only a Go key. It may never
        // borrow the Console credential, so a missing Go key is an explained
        // unavailable quota instead of the Console account's meters.
        const resolved = await this.opencodeQuotaKey(route, source)
        if (!resolved?.key) {
          const note = source === 'opencode-go'
            ? (link?.manageNote ?? 'OpenCode Go needs its own API key; manage it from OpenCode.')
            : (resolved?.note ?? 'Quota needs an OpenCode API key')
          return unavailableQuota(source, note)
        }
        return probeOpencodeGoUsage({
          key: resolved.key,
          fetchImpl: this.config.quotaFetch ?? globalThis.fetch,
          source,
        })
      }
      return unavailableQuota(source, 'Quota unavailable for the OpenCode Go link on this route')
    }

    return unavailableQuota(source, `Quota is unavailable for ${link?.label ?? source}`)
  }

  /**
   * The CLIs' own recorded usage, independent of this harness's ledger: the
   * Grok CLI's per-session usage files, and `opencode stats`. `days` selects a
   * trailing window (7 by convention on the dashboard); 0 means lifetime.
   * Results are cached per window because they touch disk or spawn a process.
   */
  invalidateCaches({ parse = false } = {}) {
    // A manual force refresh invalidates derived answers, not the parse work.
    // Stat and content keys already notice a changed source file; re-reading an
    // unchanged multi-second history just to rebuild the same aggregates is
    // waste. Tests and diagnostics can still drop the parse caches explicitly.
    if (parse) {
      rolloutCache.clear()
      grokSessionCache.clear()
      codexCatalogCache.clear()
      ompSessionCache.clear()
    }
    this.cliUsageCache.clear()
    this.cliUsagePending.clear()
    this.quotaFailures.clear()
    this.invalidateLinkQuotas()
    this.codexLimitsCache = undefined
    this.limitsCache = undefined
    this.listCache.clear()
    this.opencodeModelInfo = undefined
    this.opencodeModelInfoPending = undefined
    this.ompModelInfo = undefined
    this.ompModelInfoPending = undefined
    this.signIn?.invalidateStatuses?.()
  }

  async cliUsage(days = 0, { force = false } = {}) {
    if (force) this.invalidateCaches()
    const windowDays = Number.isFinite(days) && days > 0 ? days : 0
    const now = Date.now()
    const cached = this.cliUsageCache.get(windowDays)
    if (cached && now - cached.at < CLI_USAGE_TTL_MS) return cached.value
    const pending = this.cliUsagePending.get(windowDays)
    if (pending) return pending
    // The dashboard and the JSON endpoint can expire the same window together.
    // One shared read means one disk walk and one set of CLI spawns.
    const run = this.readCliUsage(windowDays)
    this.cliUsagePending.set(windowDays, run)
    try {
      return await run
    } finally {
      if (this.cliUsagePending.get(windowDays) === run) this.cliUsagePending.delete(windowDays)
    }
  }

  async readCliUsage(windowDays) {
    const now = Date.now()
    // `opencode stats --days N` covers N calendar days including today, not a
    // trailing N*24h range. One extra day makes short ranges fully covered.
    const statsDays = windowDays > 0 ? Math.ceil(windowDays) + 1 : 0
    const daysArg =
      statsDays > 0 ? statsArgsForDays(this.config.providers.opencode?.statsArgs, statsDays) : undefined
    const value = {
      grok: null,
      opencode: null,
      codex: null,
      omp: null,
      hermes: null,
      plans: {},
      windowDays,
      windowLabel: windowLabelFor(windowDays),
      generatedAt: now,
    }
    let fullGrok = null
    let fullCodex = null
    let fullOmp = null
    let fullHermes = null
    if (this.config.providers.grok) {
      try {
        fullGrok = readGrokCliUsage(this.config.grokUsageDir)
      } catch (error) {
        fullGrok = { ...blankCliUsage('grok session usage.json files'), note: String(error?.message ?? error) }
      }
    }
    if (this.config.providers.codex) {
      try {
        fullCodex = readCodexCliUsage(this.config.codexUsageDir)
      } catch (error) {
        fullCodex = {
          ...blankCliUsage('codex session rollouts', { cost: false, rateLimits: true, perStep: false }),
          limits: { primary: null, secondary: null },
          note: String(error?.message ?? error),
        }
      }
    }
    if (this.config.providers.omp) {
      try {
        fullOmp = readOmpCliUsage(this.config.ompUsageDir)
      } catch (error) {
        fullOmp = {
          ...blankCliUsage('omp session files', { cost: true, rateLimits: true, perStep: false }),
          quotas: [],
          note: String(error?.message ?? error),
        }
      }
    }
    const codexRoute = this.config.providers.codex
    // Each probe owns its own failure, so they can run together: a slow or
    // broken quota command only blanks that route's section.
    const codexLiveProbe = fullCodex && codexRoute?.liveQuota
      ? (async () => {
          const applied = await this.applyAccountRead(
            'codex',
            codexRoute,
            codexRoute.appServerArgs ?? ['app-server', '--listen', 'stdio://'],
            { cwd: this.config.cwd, env: probeEnv(this.quotaEnv()) },
          )
          const live = await readLiveCodexLimits(applied.route, this.config.cwd, { env: applied.options.env })
          const observedAt = Date.now()
          fullCodex.limits = {}
          fullCodex.limitsObservedAt = {}
          fullCodex.limitsStale = {}
          for (const key of ['primary', 'secondary']) {
            const window = live[key]
            fullCodex.limits[key] = window ? {
              usedPercent: finiteOr(window.usedPercent, null),
              windowMinutes: finiteOr(window.windowDurationMins, null),
              resetsAt: typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) ? window.resetsAt * 1000 : null,
            } : null
            fullCodex.limitsObservedAt[key] = window ? observedAt : null
            fullCodex.limitsStale[key] = false
          }
          fullCodex.limitsSource = 'live'
        })().catch((error) => {
          fullCodex.limitsSource = 'recorded'
          fullCodex.liveQuotaError = String(error.message).slice(0, 300)
        })
      : Promise.resolve()

    const ompQuotaProbe = this.config.providers.omp
      ? (async () => {
          const baseEnv = probeEnv(this.quotaEnv())
          const applied = await this.applyAccountRead(
            'omp',
            this.config.providers.omp,
            this.config.providers.omp.quotaArgs ?? ['usage', '--json'],
            { cwd: this.config.cwd, env: baseEnv },
          )
          const quotas = await readOmpQuotas(
            applied.route,
            this.config.cwd,
            15000,
            applied.options.env,
          )
          fullOmp.quotas = quotas
          fullOmp.quotasCheckedAt = Date.now()
        })().catch((error) => {
          fullOmp.quotas = []
          fullOmp.quotaError = String(error?.message ?? error).slice(0, 300)
        })
      : Promise.resolve()

    const hermesUsageProbe = this.config.providers.hermes
      ? (async () => {
          const applied = await this.applyAccountRead(
            'hermes',
            this.config.providers.hermes,
            this.config.providers.hermes.insightsArgs ?? ['insights'],
            { cwd: this.config.cwd, env: probeEnv(this.quotaEnv()) },
          )
          const result = await readHermesCliUsage(
            applied.route,
            this.config.cwd,
            windowDays,
            30000,
            applied.options.env,
          )
          fullHermes = result
        })().catch((error) => {
          fullHermes = {
            ...blankCliUsage('hermes insights', { cost: false, cache: false, cacheReason: 'Hermes insights reports no cache-read counter', rateLimits: true, perStep: false }),
            quotas: [],
            note: String(error?.message ?? error).slice(0, 300),
          }
        })
      : Promise.resolve()

    // `hermes usage` is independent of `hermes insights`, so it may land first.
    // Hold its result until both probes settle, then attach it to the usage row.
    let hermesQuotas = null
    let hermesQuotasCheckedAt = 0
    let hermesQuotaError = ''
    const hermesQuotaProbe = this.config.providers.hermes
      ? (async () => {
          const cachedFailure = this.quotaFailures.get('hermes')
          if (cachedFailure && Date.now() - cachedFailure.at < CLI_USAGE_TTL_MS) {
            hermesQuotaError = cachedFailure.message
            return
          }
          try {
            const applied = await this.applyAccountRead(
              'hermes',
              this.config.providers.hermes,
              this.config.providers.hermes.quotaArgs ?? ['usage', '--json'],
              { cwd: this.config.cwd, env: probeEnv(this.quotaEnv()) },
            )
            hermesQuotas = await readHermesQuotas(
              applied.route,
              this.config.cwd,
              15000,
              applied.options.env,
            )
            hermesQuotasCheckedAt = Date.now()
            this.quotaFailures.delete('hermes')
          } catch (error) {
            hermesQuotaError = String(error?.message ?? error).slice(0, 300)
            this.quotaFailures.set('hermes', { at: Date.now(), message: hermesQuotaError })
          }
        })()
      : Promise.resolve()

    const opencodeProbe = this.config.providers.opencode
      ? (async () => {
          const applied = await this.applyAccountRead(
            'opencode',
            this.config.providers.opencode,
            Array.isArray(daysArg) ? daysArg : [],
            { cwd: this.config.cwd, env: process.env },
          )
          const usage = await readOpencodeCliUsage(
            applied.route,
            this.config.cwd,
            30000,
            daysArg,
            statsDays,
            applied.options.env,
          )
          value.opencode = usage
        })().catch((error) => {
          value.opencode = {
            ...blankCliUsage('opencode stats', { cost: true, rateLimits: false, perStep: true }),
            note: String(error?.message ?? error),
          }
        })
      : Promise.resolve()

    await Promise.all([codexLiveProbe, ompQuotaProbe, hermesUsageProbe, hermesQuotaProbe, opencodeProbe])
    if (fullHermes) {
      if (hermesQuotas !== null) {
        fullHermes.quotas = hermesQuotas
        fullHermes.quotasCheckedAt = hermesQuotasCheckedAt
      } else {
        fullHermes.quotas = []
        fullHermes.quotaError = hermesQuotaError
      }
    }
    try {
      value.plans = await computePlans(
        this.config.plan,
        { grok: fullGrok, opencode: value.opencode, omp: fullOmp },
        this,
        now,
      )
    } catch {
      value.plans = {}
    }
    // The route-facts quota probe can reuse a derived Grok weekly budget even
    // when the profile did not spell it out under plan.grok.
    this.lastPlans = value.plans
    const since = windowDays > 0 ? now - windowDays * 86400000 : 0
    value.grok = fullGrok ? windowGrokUsage(fullGrok, since, windowDays) : null
    value.codex = fullCodex ? windowCliUsage(fullCodex, since, 'codex', windowDays) : null
    value.omp = fullOmp ? windowCliUsage(fullOmp, since, 'omp', windowDays) : null
    // Hermes sums its own trailing whole-day window (never the calendar day
    // and never narrower than one day), so it needs no
    // post-filter: it carries aggregate totals rather than a session timeline.
    value.hermes = fullHermes
    this.cliUsageCache.set(windowDays, { at: now, value })
    return value
  }

  async reasoningOptions(provider, model) {
    if (provider === 'hermes') {
      const configured = Array.isArray(this.config.providers.hermes?.reasoningLevels)
        ? this.config.providers.hermes.reasoningLevels
        : HERMES_REASONING_LEVELS
      const levels = [...new Set(configured.filter((id) => HERMES_REASONING_LEVELS.includes(id)))]
      return levels.map((id) => ({ id, name: effortName(id), execution: { effort: id } }))
    }
    if (provider === 'omp') {
      await this.loadOmpModelInfo()
      const levels = this.ompModelInfo?.byModel?.[model]?.thinking ?? []
      return levels
        .filter((id) => Object.hasOwn(EFFORT_NAMES, id))
        .map((id) => ({ id, name: effortName(id), execution: { effort: id } }))
    }
    if (provider === 'opencode') {
      await this.loadOpencodeModelInfo()
      const variants = this.opencodeModelInfo?.byModel[model]?.variants ?? []
      return [...new Set(variants.filter(id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)))]
        .map(id => ({ id, name: effortName(id), execution: { variant: id } }))
    }
    if (provider === 'grok') {
      const entry = readGrokModelLimits(this.config.providers.grok?.modelsCacheFile)[model]
      // The models cache is the only per-model source: a model with the flag
      // disabled offers none, cached levels are offered, and the four known
      // levels stand in only where effort support is established (the legacy
      // grok-4.7 default keeps answering when the cache lists nothing).
      if (entry?.supportsReasoningEffort === false) return []
      const cached = GROK_EFFORT_LEVELS.filter((id) => entry?.reasoningEfforts?.includes(id))
      const efforts = cached.length > 0
        ? cached
        : entry !== undefined || model === 'grok-4.7' ? GROK_EFFORT_LEVELS : []
      return efforts.map((id) => ({ id, name: effortName(id), execution: { effort: id } }))
    }
    if (provider !== 'codex') return []
    const entry = readCodexCatalog(this.config.providers.codex?.modelsCacheFile ?? this.config.codexModelsCache).find(row => row.slug === model)
    const levels = Array.isArray(entry?.supported_reasoning_levels) ? entry.supported_reasoning_levels : []
    const efforts = [...new Set(levels.map(item => item?.effort).filter(id => Object.hasOwn(EFFORT_NAMES, id)))]
    const fast = (Array.isArray(entry?.additional_speed_tiers) && entry.additional_speed_tiers.includes('fast'))
      || (Array.isArray(entry?.service_tiers) && entry.service_tiers.some(tier => tier?.id === 'priority'))
    const options = efforts.map(id => ({ id, name: effortName(id), execution: { effort: id, ...(fast && { serviceTier: 'default' }) } }))
    if (fast) {
      options.unshift({ id: 'standard', name: 'Standard speed · default effort', execution: { serviceTier: 'default' } })
      options.push({ id: 'fast', name: 'Fast · default effort (increased usage)', execution: { serviceTier: 'priority' } })
      for (const id of efforts) options.push({ id: `fast-${id}`, name: `Fast · ${effortName(id)} (increased usage)`, execution: { effort: id, serviceTier: 'priority' } })
    }
    return options
  }

  async resolveModel(provider, model) {
    if (provider === 'opencode') await this.loadOpencodeModelInfo()
    if (provider === 'omp') await this.loadOmpModelInfo()
    const route = this.config.providers[provider]
    const limits = this.limitsFor(provider, model)
    const efforts = (await this.reasoningOptions(provider, model)).map(({ id, name }) => ({ id, name }))
    return {
      provider,
      id: model,
      name:
        modelEntries(route?.models).find((entry) => entry.id === model)?.name ??
        (provider === 'omp' ? this.ompModelInfo?.byModel?.[model]?.name : undefined) ??
        model,
      ...(efforts.length && { reasoning: { efforts } }),
      context: {
        contextWindow: limits.contextWindow ?? route?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      },
    }
  }

  async resolveTurnCwd(options) {
    if (typeof options.taskCwd === 'string' && options.taskCwd.length > 0) return options.taskCwd
    if (typeof this.config.resolveCwd === 'function') return this.config.resolveCwd(options)
    if (options.sessionId) {
      const session = (this.sessions ?? this.ctx.sessions)?.get(options.sessionId)
      if (!session?.header?.cwd) throw new Error('llm-cli: the session workspace is unavailable; no global-directory fallback was used')
      return session.header.cwd
    }
    return this.config.providers[options.provider]?.cwd ?? this.config.cwd
  }

  /**
   * Serialize shared-CLI turns per DSH session. The command writer uses the
   * same `withSessionLock` primitive, so a turn and a slash command cannot
   * append to one CLI transcript or durable thread at the same time.
   */
  async *stream(options) {
    const provider = options?.provider
    const route = provider ? this.config.providers?.[provider] : undefined
    const sharesSession = provider === 'omp' || (provider === 'codex' && route?.appServer === true)
    const sessionId = sharesSession
      && typeof options.sessionId === 'string'
      && options.sessionId.length > 0
      ? options.sessionId
      : undefined
    if (!sessionId) {
      yield* this.streamUnlocked(options)
      return
    }
    const release = await acquireSessionLock(sessionId)
    try {
      yield* this.streamUnlocked(options)
    } finally {
      release()
    }
  }

  async *streamUnlocked(options) {
    const provider = options.provider
    const route = this.config.providers[provider]
    if (!route) throw new Error(`llm-cli: unknown provider route "${provider}"`)
    let selection
    if (options.reasoningEffort !== undefined) {
      selection = (await this.reasoningOptions(provider, options.model)).find(option => option.id === options.reasoningEffort)?.execution
      if (!selection) throw new Error('llm-cli: Unsupported reasoning option for this model. Choose an available option or the model default.')
    }
    const turnStartedAt = Date.now()
    const timingStart = performance.now()
    if (options.signal?.aborted) {
      this.recordFailure(provider, options.model, turnStartedAt, 'the request was aborted')
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'the request was aborted', code: 'ABORTED' } } }
      return
    }
    let cwd
    try { cwd = await this.resolveTurnCwd(options) } catch (error) {
      this.recordFailure(provider, options.model, turnStartedAt, error.message)
      throw error
    }
    if (options.signal?.aborted) {
      this.recordFailure(provider, options.model, turnStartedAt, 'the request was aborted')
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'the request was aborted', code: 'ABORTED' } } }
      return
    }

    // A missing cwd makes spawn fail with an ENOENT that names the binary, so
    // the turn looks like a missing CLI instead of a bad config path.
    let cwdIsDirectory = false
    try {
      cwdIsDirectory = typeof cwd === 'string' && isAbsolute(cwd) && statSync(cwd).isDirectory()
    } catch {
      cwdIsDirectory = false
    }
    if (!cwdIsDirectory) {
      const message = `llm-cli: the configured cwd is not a directory: ${cwd}`
      this.recordFailure(provider, options.model, turnStartedAt, message)
      throw new Error(message)
    }

    try { await this.setup?.ensure(provider) } catch (error) {
      this.recordFailure(provider, options.model, turnStartedAt, error.message)
      throw error
    }
    if (options.signal?.aborted) {
      this.recordFailure(provider, options.model, turnStartedAt, 'the request was aborted')
      yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'the request was aborted', code: 'ABORTED' } } }
      return
    }
    const launchError = launchErrorFor(route)
    if (launchError) {
      this.recordFailure(provider, options.model, turnStartedAt, launchError)
      throw new Error(launchError)
    }

    // Resolve the account launch once, before CLI-session planning: a bound
    // home/profile must be chosen before a durable thread/session resumes, and
    // a fresh managed selection persists its binding here. A conflict fails
    // closed instead of silently using another store.
    let accountTurn
    try {
      accountTurn = await this.prepareAccountTurn(provider, route, options)
    } catch (error) {
      this.recordFailure(provider, options.model, turnStartedAt, error.message)
      throw error
    }
    const releaseAccount = async () => {
      const release = accountTurn?.release
      accountTurn = undefined
      if (typeof release === 'function') {
        try { await release() } catch { /* the turn result is already decided */ }
      }
    }

    const offeredTools = this.config.toolBridge === 'json' && Array.isArray(options.tools) ? options.tools : []
    const bridgeEnabled = offeredTools.length > 0
    let promptFile
    let promptDir
    let child
    let acpPrompt
    let codexInput
    let ompTurn
    let codexTurn
    let ephemeralSessionDir
    const removePromptDir = () => { if (promptDir) { try { rmSync(promptDir, { recursive: true, force: true }) } catch { /* best effort */ } } }
    const removeEphemeralSession = () => { if (ephemeralSessionDir) { try { rmSync(ephemeralSessionDir, { recursive: true, force: true }) } catch { /* best effort */ } } }
    try {
      const taskMode = typeof options.taskPrompt === 'string'
      // omp's conservative unspecified-provider budget is five images; the
      // other file-path routes already advertise eight. A route may override
      // the limit when its CLI accepts a different number.
      const imageLimit = route.imageLimit ?? (provider === 'opencode' ? 1 : provider === 'omp' ? 5 : 8)
      const allMessages = options.messages ?? []
      if (provider === 'omp') {
        if (!taskMode && typeof options.sessionId === 'string' && options.sessionId.length > 0) {
          ompTurn = this.ompSessions.plan(options.sessionId, allMessages)
          if (ompTurn.skip) {
            const message = `llm-cli: "${route.displayName}" has no new conversation messages to send; the OMP session is already up to date.`
            this.recordFailure(provider, options.model, turnStartedAt, message)
            throw new Error(message)
          }
        } else {
          // A subagent task or a turn without a DSH session id still gets a
          // session directory, but it is throwaway: no shared map entry.
          ephemeralSessionDir = mkdtempSync(join(tmpdir(), 'dsh-llm-cli-omp-'))
          ompTurn = {
            sessionId: undefined,
            sessionDir: ephemeralSessionDir,
            resumeId: undefined,
            fullReplay: true,
            replayThroughSeq: -1,
            messages: allMessages,
          }
        }
      }
      if (provider === 'codex' && route.appServer && !taskMode
        && typeof options.sessionId === 'string' && options.sessionId.length > 0) {
        // A DSH conversation maps to one durable app-server thread. Plan the
        // replay before the prompt is built so a resumed thread receives only
        // the messages it does not already own.
        codexTurn = this.codexSessions.plan(
          options.sessionId, allMessages, cwd, options.model, accountTurn?.binding,
        )
        if (codexTurn.skip) {
          const message = `llm-cli: "${route.displayName}" has no new conversation messages to send; the Codex thread is already up to date.`
          this.recordFailure(provider, options.model, turnStartedAt, message)
          throw new Error(message)
        }
      }
      // A resumed CLI session already owns the earlier transcript, so only the
      // delta is flattened; images are resolved from the same slice.
      const sessionTurn = ompTurn ?? codexTurn
      const messages = sessionTurn ? sessionTurn.messages : allMessages
      const messageImages = messages.map((message) => Array.isArray(message?.content)
        ? message.content.filter((block) => block?.type === 'image')
        : [])
      const lastUser = messages.findLastIndex?.((message) => (message?.role ?? 'user') === 'user') ?? messages.length - 1
      const currentImages = messageImages[lastUser] ?? []
      // Only the message being answered is a hard limit. Older history images
      // are attached when the route has room; they must not make every later
      // turn fail after the account has sent more than one image.
      if (currentImages.length > imageLimit) {
        const allowed = imageLimit === 1 ? 'one image' : `${imageLimit} images`
        throw new Error(`llm-cli: this route supports at most ${allowed} in one message`)
      }
      // slice(-0) would mean "all"; an explicit zero limit attaches none.
      const blocks = imageLimit > 0 ? messageImages.flat().slice(-imageLimit) : []
      const attachedImages = new Set(blocks)
      // The system prompt is part of the first replay only; a resumed CLI
      // session already has it, and repeating it would double-feed history.
      const includeSystem = sessionTurn && !sessionTurn.fullReplay ? false : this.config.includeSystemPrompt === true
      const promptOptions = sessionTurn ? { ...options, messages } : options
      const prompt = (taskMode ? options.taskPrompt : buildPrompt(promptOptions, includeSystem, attachedImages, Boolean(sessionTurn && !sessionTurn.fullReplay))) + (bridgeEnabled ? toolBridgePrompt(offeredTools) : '')
      const images = []
      const imageContent = []
      // Only Grok's ACP transport consumes inline base64; the file-path routes
      // must not allocate a second copy per image.
      const needsInlineImage = provider === 'grok' && route.imageTransport === 'acp'
      const imageMaxBytes = route.imageMaxBytes ?? 20 * 1024 * 1024
      for (const block of blocks) {
        const store = this.attachments ?? this.ctx.attachments
        if (!store?.readImage || !block.attachment) throw new Error('llm-cli: image bytes require the DSH attachment service; the image was not replaced by text')
        const stored = await store.readImage(block.attachment)
        const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[stored?.ref?.mediaType]
        if (!extension || !(stored.data instanceof Uint8Array) || stored.data.length > imageMaxBytes) {
          throw new Error(`llm-cli: unsupported or oversized image attachment (this route accepts up to ${Math.round(imageMaxBytes / (1024 * 1024))} MiB)`)
        }
        promptDir ??= mkdtempSync(join(tmpdir(), 'dsh-llm-cli-'))
        const file = join(promptDir, `image-${images.length}.${extension}`)
        // Grok's ACP transport carries the bytes inline in its prompt; a temp
        // copy it never reads would only spend a write on every image turn.
        if (!needsInlineImage) writeFileSync(file, stored.data, { mode: 0o600 })
        images.push(file)
        if (needsInlineImage) {
          imageContent.push({
            type: 'image',
            // Avoid a full copy of a 20 MiB attachment before base64 encoding.
            data: Buffer.from(stored.data.buffer, stored.data.byteOffset, stored.data.byteLength).toString('base64'),
            mimeType: stored.ref.mediaType,
          })
        }
      }
      // Codex's app-server, Grok's ACP and omp's text-only stdin transport
      // receive the prompt on stdin, so a transcript file would only add an
      // unused write. omp image turns carry the prompt on argv (or an @file
      // when it is too long), because omp may ignore piped stdin once an argv
      // message exists.
      const promptStdin = route.promptStdin === true && images.length === 0
      const promptFileUsed = !promptStdin && !(
        (provider === 'codex' && route.appServer) ||
        (provider === 'grok' && images.length && route.imageTransport === 'acp')
      )
      if (promptFileUsed && (prompt.length > ARG_PROMPT_LIMIT || route.promptMode === 'file')) {
        promptDir ??= mkdtempSync(join(tmpdir(), 'dsh-llm-cli-'))
        promptFile = join(promptDir, 'prompt.txt')
        writeFileSync(promptFile, prompt, { mode: 0o600 })
      }
      options.signal?.throwIfAborted()
      if (ompTurn?.sessionDir) mkdirSync(ompTurn.sessionDir, { recursive: true, mode: 0o700 })
      if (provider === 'grok' && images.length && route.imageTransport === 'acp') acpPrompt = [{ type: 'text', text: prompt }, ...imageContent]
      if (provider === 'codex' && route.appServer) codexInput = [{ type: 'text', text: prompt }, ...images.map(path => ({ type: 'localImage', path }))]
      const args = codexInput ? (route.appServerArgs ?? ['app-server', '--listen', 'stdio://']) : route.buildArgs(options.model, prompt, promptFile, {
        cwd,
        sandbox: route.sandbox,
        images,
        provider: route.provider,
        ompSession: ompTurn ? { sessionDir: ompTurn.sessionDir, resumeId: ompTurn.resumeId } : undefined,
        timeoutMs: Number.isFinite(route.timeoutMs) && route.timeoutMs > 0 ? route.timeoutMs : this.config.timeoutMs,
        maxTurns: route.maxTurns,
        yolo: route.yolo === true,
        source: route.source,
        ...selection,
      })
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
        throw new Error('llm-cli: the route produced an invalid CLI argument list')
      }
      const spawnOptions = {
        cwd, windowsHide: true, env: process.env,
        stdio: [acpPrompt || codexInput || promptStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      }
      const launched = accountTurn?.context
        ? applyAccountLaunch(route, args, spawnOptions, accountTurn.context)
        : { route, args, options: spawnOptions }
      child = spawnCommand(launched.route, launched.args, launched.options)
      child.stdin?.on('error', () => {})
      // omp reads a piped prompt until EOF; closing stdin starts the turn.
      if (promptStdin && !acpPrompt && !codexInput) child.stdin?.end(prompt)
    } catch (error) {
      removePromptDir()
      removeEphemeralSession()
      // The streaming `finally` below is not reached when planning/prompt/
      // spawn preparation throws. Release the store-use lease here before
      // rethrowing so a failed pre-spawn never leaves an active use behind.
      await releaseAccount()
      this.recordFailure(provider, options.model, turnStartedAt, error.message)
      throw error
    }

    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-MAX_DIAGNOSTIC_BYTES)
    })

    let aborted = false
    const onAbort = () => {
      aborted = true
      killProcessTree(child)
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    // An abort that lands between the pre-spawn check and this listener is not
    // replayed by the signal; honor it now.
    if (options.signal?.aborted) onAbort()

    const timeoutMs = Number.isFinite(route.timeoutMs) && route.timeoutMs > 0
      ? route.timeoutMs
      : this.config.timeoutMs
    let timedOut = false
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; killProcessTree(child) }, timeoutMs) : undefined
    const firstResponseTimeoutMs = route.firstResponseTimeoutMs ?? 45000
    let firstResponseTimedOut = false
    // Every route can stall silently before its first parsed event, not only
    // Codex's app-server, so arm the no-response guard for all of them.
    let firstResponseTimer = Number.isFinite(firstResponseTimeoutMs)
      && firstResponseTimeoutMs > 0 && firstResponseTimeoutMs < timeoutMs
      ? setTimeout(() => { firstResponseTimedOut = true; killProcessTree(child) }, firstResponseTimeoutMs)
      : undefined

    const finishCleanup = () => {
      clearTimeout(timer)
      clearTimeout(firstResponseTimer)
      options.signal?.removeEventListener('abort', onAbort)
      if (child.exitCode === null) killProcessTree(child)
      removePromptDir()
      removeEphemeralSession()
    }

    let started = false
    let firstTextMs
    let text = ''
    let usage
    let cost
    // Block indices are allocated on first use, so text that starts before any
    // reasoning cannot collide with the reasoning block's index.
    let nextIndex = 0
    let textIndex = -1
    let reasoningIndex = -1
    let reasoningText = ''
    let cliError = ''
    const cliWarnings = []
    let retryAt
    const stdoutWindow = createTurnStdoutWindow()
    let codexCompleted = false
    let codexTurnStarted = false
    let codexThreadId
    let codexResumeId
    let codexTurnId
    const codexTextItems = new Map()
    let acpCompleted = false
    let acpStopReason
    let cliStopReason
    let cliSessionId
    let retryWithoutResume = false
    let committed = false
    let finalTextFromMessage = ''
    let sawTerminalResult = false
    const parseLine = route.parseLine

    try {
      const closed = waitForClose(child)

      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
      // If the process has exited but a grandchild still holds the pipe, end
      // the reader after the close grace instead of waiting for EOF forever.
      closed.then(() => {
        try {
          reader.close()
        } catch {
          /* already closed */
        }
      })
      const send = (packet) => child.stdin?.write(JSON.stringify(packet) + '\n')
      if (codexInput) send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'dsh_llm_cli', version: currentVersion() } } })
      if (acpPrompt) send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-llm-cli', version: currentVersion() } } })
      for await (const line of reader) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        stdoutWindow.push(line)
        let codexParsed
        let codexWorkStarted = false
        if (codexInput) {
          let packet
          try { packet = JSON.parse(trimmed) } catch { continue }
          if (packet?.id === 2) {
            if (packet.error) {
              if (codexResumeId) {
                if (isMissingCodexThreadError(packet.error)) {
                  // The mapped thread was deleted or is unreadable. Clear the
                  // dead mapping and retry once without a resume.
                  if (codexTurn?.sessionId) {
                    try {
                      this.codexSessions.taint(codexTurn.sessionId, {
                        cliSessionId: codexResumeId,
                        binding: codexTurn.accountBinding,
                      })
                    } catch { /* the retry still starts a new thread */ }
                  }
                  retryWithoutResume = true
                  killProcessTree(child)
                  break
                }
                // A transient/auth resume failure must not churn the thread:
                // keep the mapping and surface the reason so the same thread
                // can be resumed by the next healthy turn.
                cliError = packet.error.message ?? 'Codex app-server request failed'
                killProcessTree(child)
              } else {
                cliError = packet.error.message ?? 'Codex app-server request failed'
                killProcessTree(child)
              }
            } else {
              const threadId = packet.result?.thread?.id
              if (!threadId) {
                cliError = 'Codex returned no thread id'
                killProcessTree(child)
              } else if (codexResumeId && threadId !== codexResumeId && !options._codexRetry) {
                // Codex resumed a different thread than requested. Its history
                // is incomplete, so reset the watermark and retry from scratch
                // with a full replay into a new durable thread.
                if (codexTurn?.sessionId) {
                  try { this.codexSessions.reset(codexTurn.sessionId) } catch { /* the retry still replays */ }
                }
                retryWithoutResume = true
                killProcessTree(child)
                break
              } else {
                codexThreadId = threadId
                if (codexTurn?.sessionId && !codexResumeId) {
                  try {
                    await this.codexSessions.recordSession(
                      codexTurn.sessionId,
                      threadId,
                      codexTurn.replayThroughSeq,
                      options.messages,
                      codexTurn.cwd,
                      options.model,
                      codexTurn.accountBinding,
                    )
                  } catch {
                    /* session sharing is best effort; the turn itself still works */
                  }
                }
                send({ id: 3, method: 'turn/start', params: { threadId: codexThreadId, input: codexInput, ...selection } })
              }
            }
          } else if (packet?.error) { cliError = packet.error.message ?? 'Codex app-server request failed'; killProcessTree(child) }
          else if (packet?.id === 1) {
            send({ method: 'initialized' })
            codexResumeId = !options._codexRetry && typeof codexTurn?.resumeId === 'string' && codexTurn.resumeId.length > 0
              ? codexTurn.resumeId
              : undefined
            if (codexResumeId) {
              send({
                id: 2,
                method: 'thread/resume',
                params: { threadId: codexResumeId, cwd: codexTurn.resumeCwd ?? cwd },
              })
            } else {
              // A DSH session gets a durable thread (`ephemeral: false`, the
              // probe's shape) so the TUI and the command bridge can resume it.
              // A subagent task or a turn without a DSH session id stays
              // throwaway.
              send({
                id: 2,
                method: 'thread/start',
                params: {
                  model: options.model,
                  cwd,
                  sandbox: route.sandbox ?? 'read-only',
                  approvalPolicy: 'never',
                  ephemeral: !codexTurn,
                },
              })
            }
          } else if (packet?.id === 3) {
            codexTurnId = packet.result?.turn?.id
            codexTurnStarted = !!codexTurnId
          } else if (packet?.method === 'turn/started') {
            codexTurnId = packet.params?.turn?.id
            codexTurnStarted = !!codexTurnId
          } else if (packet?.method === 'error' && packet.params?.willRetry === false
            && packet.params.threadId === codexThreadId && codexTurnStarted && packet.params.turnId === codexTurnId) {
            cliError = packet.params.error?.message ?? 'Codex reported a terminal turn error'
            killProcessTree(child)
          } else if (packet?.method === 'turn/completed') {
            const turn = packet.params?.turn
            if (turn?.status === 'completed' && codexTurnStarted && turn.id === codexTurnId) codexCompleted = true
            else cliError = turn?.error?.message ?? 'Codex turn did not complete successfully'
            killProcessTree(child)
          } else if (packet?.method && packet.id !== undefined) {
            send({ id: packet.id, error: { code: -32601, message: 'Client request not supported; approvals are disabled' } })
          }
          codexParsed = parseCodexServerPacket(packet)
          codexWorkStarted = packet?.method === 'item/started' && [
            'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch',
          ].includes(packet.params?.item?.type)
          if (packet?.method === 'item/agentMessage/delta') {
            const id = packet.params?.itemId
            codexTextItems.set(id, (codexTextItems.get(id) ?? '') + (packet.params?.delta ?? ''))
          }
          if (packet?.method === 'item/completed' && packet.params?.item?.type === 'agentMessage') {
            const item = packet.params.item
            const streamed = codexTextItems.get(item.id) ?? ''
            const full = typeof item.text === 'string' ? item.text : ''
            if (full.length === 0) {
              /* an empty completed item adds nothing */
            } else if (streamed.length === 0) {
              codexTextItems.set(item.id, full)
              codexParsed = { text: full }
            } else if (full.length > streamed.length && full.startsWith(streamed)) {
              // The terminal item is authoritative; emit only the missing suffix.
              codexTextItems.set(item.id, full)
              codexParsed = { text: full.slice(streamed.length) }
            } else if (full !== streamed) {
              // A disagreeing replay cannot be appended safely; keep the full
              // text for the final reconciliation instead of truncating silently.
              finalTextFromMessage = full
              codexParsed = null
            } else {
              codexParsed = null
            }
          }
        }
        if (acpPrompt) {
          let packet
          try { packet = JSON.parse(trimmed) } catch { /* parser below handles non-JSON */ }
          if (packet?.error) { cliError = packet.error.message ?? 'Grok ACP request failed'; killProcessTree(child) }
          else if (packet?.id === 1 && packet.result) send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } })
          else if (packet?.id === 2 && packet.result) {
            if (!packet.result.sessionId) { cliError = 'Grok ACP returned no session id'; killProcessTree(child) }
            else send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: packet.result.sessionId, prompt: acpPrompt } })
          } else if (packet?.id === 3 && packet.result) {
            acpStopReason = packet.result.stopReason
            if (acpStopReason === 'cancelled') cliError = 'Grok ACP turn was cancelled'
            else acpCompleted = true
            killProcessTree(child)
          }
          else if (packet?.method && packet.id !== undefined) {
            send(packet.method === 'session/request_permission'
              ? { jsonrpc: '2.0', id: packet.id, result: { outcome: { outcome: 'cancelled' } } }
              : { jsonrpc: '2.0', id: packet.id, error: { code: -32601, message: 'Client method not supported' } })
          }
        }
        const parsed = codexInput ? codexParsed : parseLine ? parseLine(trimmed) : null
        if (parsed?.sessionId) {
          const requested = ompTurn?.resumeId
          if (requested && parsed.sessionId !== requested && !options._ompRetry) {
            // OMP started a different session instead of appending to the one
            // we asked for. Its new history is incomplete, so discard the
            // mapping and retry once with a full replay and no --resume.
            retryWithoutResume = true
            if (ompTurn?.sessionId) {
              try {
                this.ompSessions.taint(ompTurn.sessionId)
              } catch {
                /* the retry still creates a fresh session */
              }
            }
            killProcessTree(child)
            break
          }
          cliSessionId = parsed.sessionId
          if (ompTurn?.sessionId) {
            try {
              this.ompSessions.recordSession(ompTurn.sessionId, parsed.sessionId, ompTurn.replayThroughSeq, options.messages)
            } catch {
              /* session sharing is best effort; the turn itself still works */
            }
          }
        }
        if (firstResponseTimer && (parsed?.text || parsed?.reasoning || parsed?.usage || codexWorkStarted)) {
          clearTimeout(firstResponseTimer)
          firstResponseTimer = undefined
        }
        if (parsed?.terminal) sawTerminalResult = true
        if (parsed?.stopReason) cliStopReason = parsed.stopReason
        if (typeof parsed?.finalText === 'string' && parsed.finalText.length > 0) finalTextFromMessage = parsed.finalText
        if (parsed?.diagnostic) cliWarnings.push(String(parsed.diagnostic).slice(0, 300))
        if (parsed?.error) {
          cliError = String(parsed.error).slice(0, 400)
          retryAt = Number.isSafeInteger(parsed.retryAfterMs) && parsed.retryAfterMs > 0
            && parsed.retryAfterMs <= 8.64e15 - Date.now() ? Date.now() + parsed.retryAfterMs : undefined
        } else if (parsed?.recovered) {
          cliError = ''
          retryAt = undefined
        }
        if (parsed?.usage) {
          // A route that reports usage per agent step accumulates it. A route
          // that reports one total for the turn replaces it, so nothing is
          // counted twice.
          usage = parsed.usageDelta ? addUsage(usage ?? {}, parsed.usage) : parsed.usage
        }
        if (parsed?.cost !== undefined) {
          cost = parsed.usageDelta ? (cost ?? 0) + parsed.cost : parsed.cost
        }
        if (parsed?.reasoning) {
          if (reasoningIndex < 0) {
            reasoningIndex = nextIndex
            nextIndex += 1
            yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
          }
          reasoningText += parsed.reasoning
          yield { type: 'reasoning-delta', index: reasoningIndex, text: parsed.reasoning }
        }
        if (parsed?.text) {
          text += parsed.text
          if (bridgeEnabled && (TOOL_BRIDGE_PREFIX.startsWith(text) || text.startsWith(TOOL_BRIDGE_PREFIX))) continue
          const delta = started ? parsed.text : text
          if (textIndex < 0) {
            textIndex = nextIndex
            nextIndex += 1
            started = true
            yield { type: 'block-start', index: textIndex, blockType: 'text' }
          }
          firstTextMs ??= Math.round(performance.now() - timingStart)
          yield { type: 'text-delta', index: textIndex, text: delta }
        }
      }

      const exit = await closed
      if (retryWithoutResume) {
        // The mismatch was detected before any text; run the turn again as a
        // new session/thread. The mapping was reset above, so plan() will
        // replay the full DSH transcript into a fresh CLI session or thread.
        finishCleanup()
        await releaseAccount()
        yield* this.streamUnlocked({
          ...options,
          ...(provider === 'codex' ? { _codexRetry: true } : { _ompRetry: true }),
        })
        return
      }
      if (codexCompleted && !cliError) exit.code = 0
      if (codexInput && !codexCompleted && !cliError && !aborted && !timedOut) cliError = 'Codex app-server exited before completing the turn'
      if (acpCompleted && !cliError) exit.code = 0
      if (acpPrompt && !acpCompleted && !cliError && !aborted && !timedOut) cliError = 'Grok ACP exited before completing the prompt'

      if (aborted) {
        this.recordFailure(provider, options.model, turnStartedAt, 'the request was aborted')
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'the request was aborted', code: 'ABORTED' } } }
        return
      }

      if (exit?.error) {
        const message = `llm-cli: "${route.displayName}" failed to start: ${exit.error.message}. Check the CLI install and configured binary, then send the message again.`
        this.recordFailure(provider, options.model, turnStartedAt, message)
        throw new Error(message)
      }

      // A killed CLI used to hand back whatever it had streamed as a finished
      // answer, so a timeout read as a short reply instead of a failure.
      if (firstResponseTimedOut) {
        const message = `llm-cli: "${route.displayName}" received no response after ${firstResponseTimeoutMs} ms, so the turn was stopped. Check the configured provider or gateway, then send the message again.`
        this.recordFailure(provider, options.model, turnStartedAt, message)
        throw new Error(message)
      }
      if (timedOut) {
        const message = `llm-cli: "${route.displayName}" timed out after ${timeoutMs} ms; the partial answer was discarded. Try again, shorten the request, or raise the route timeout on the Harness host.`
        this.recordFailure(provider, options.model, turnStartedAt, message)
        throw new Error(message)
      }

      if (route.terminalEvent && !sawTerminalResult && !cliError && !aborted && !timedOut) {
        cliError = 'the CLI exited without its terminal result'
      }

      if (cliError || (text.length > 0 && exit?.code !== 0)) {
        const reported = stderrDetail(provider, stderr)
        // A generic terminal-exit error must not hide the CLI's own reason.
        const detail = cliError && reported && !cliError.includes(reported)
          ? `${cliError}: ${reported}`
          : cliError || reported || 'the CLI did not complete'
        const failure = classifyFailure(detail)
        const hint = failure === 'configuration'
          ? `Fix providers.${provider} arguments or its configured binary; sending the same request again will not help.`
          : FAILURE_HINTS[failure]
        const attribution = this.failureAttribution(provider, failure)
        const message = `llm-cli: "${route.displayName}" failed (exit ${exit?.code ?? 'null'}): ${detail}`
        this.recordFailure(provider, options.model, turnStartedAt, message, retryAt)
        throw new Error([message, retryAt ? `Retry after ${new Date(retryAt).toISOString()}.` : hint, attribution].filter(Boolean).join(' '))
      }

      if (text.length === 0 && finalTextFromMessage.length > 0 && exit?.code === 0) text = finalTextFromMessage
      // A replay gap stops deltas early but the terminal record still carries
      // the whole reply. Append only the missing suffix, and only when the
      // streamed prefix agrees, so a completed turn is not silently truncated.
      if (
        text.length > 0 &&
        finalTextFromMessage.length > text.length &&
        finalTextFromMessage.startsWith(text) &&
        exit?.code === 0
      ) {
        const suffix = finalTextFromMessage.slice(text.length)
        text += suffix
        if (textIndex >= 0) yield { type: 'text-delta', index: textIndex, text: suffix }
      }
      if (text.length === 0 && exit?.code === 0 && route.plainTextFallback !== false) {
        const answer = plainTextAnswer(stdoutWindow.value, stderr, exit?.code)
        if (answer.length > 0) text = answer
      }

      if (text.length === 0) {
        const reported = cliWarnings.length > 0 ? ` The CLI reported: ${cliWarnings.join(' ')}` : ''
        const message = cliError
          ? `llm-cli: "${route.displayName}" returned an error instead of an answer: ${cliError}${reported}`
          : `${await this.describeEmptyTurn(route, provider, exit, stderr, options.signal)}${reported}`
        this.recordFailure(provider, options.model, turnStartedAt, message)
        throw new Error(message)
      }

      // The turn succeeded, so the CLI owns everything it was sent. Advance the
      // watermark; a later compaction resets it to -1 for a full replay.
      if (provider === 'omp' && ompTurn?.sessionId && cliSessionId) {
        try {
          this.ompSessions.commit(ompTurn.sessionId, cliSessionId, options.messages?.length ?? 0, options.messages)
          committed = true
        } catch {
          /* session sharing is best effort; the answer is still valid */
        }
      }
      if (provider === 'codex' && codexTurn?.sessionId && codexThreadId) {
        try {
          await this.codexSessions.commit(
            codexTurn.sessionId,
            codexThreadId,
            options.messages?.length ?? 0,
            options.messages,
            codexTurn.cwd,
            options.model,
            codexTurn.accountBinding,
          )
          committed = true
        } catch {
          /* session sharing is best effort; the answer is still valid */
        }
      }

      let calls = []
      try { if (bridgeEnabled) calls = bridgeCalls(text, offeredTools) } catch (error) {
        const message = `llm-cli: invalid DSH tool request: ${error.message}`
        this.recordFailure(provider, options.model, turnStartedAt, message)
        throw new Error(message)
      }
      // Close blocks in index order. A reasoning block that started before the
      // answer must not stay open while the text or tool blocks end.
      let reasoningClosed = false
      if (reasoningIndex >= 0 && (textIndex < 0 || reasoningIndex < textIndex)) {
        reasoningClosed = true
        yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
      }
      if (calls.length) {
        for (const call of calls) {
          const index = nextIndex++
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: call.id, name: call.name, argumentsDelta: call.arguments }
          yield { type: 'block-end', index, block: call }
        }
      } else {
        if (!started) {
          textIndex = nextIndex++
          yield { type: 'block-start', index: textIndex, blockType: 'text' }
          firstTextMs ??= Math.round(performance.now() - timingStart)
          yield { type: 'text-delta', index: textIndex, text }
        }
        yield { type: 'block-end', index: textIndex, block: { type: 'text', text } }
      }
      if (reasoningIndex >= 0 && !reasoningClosed) {
        yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
      }
      if (usage) yield { type: 'usage', usage }
      this.ledger?.record({
        at: turnStartedAt,
        ms: Math.round(performance.now() - timingStart),
        firstTextMs,
        provider,
        model: options.model,
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        cacheReadTokens: usage?.cacheReadTokens,
        costUsd: cost,
        ok: true,
      })
      // `max_tokens` keeps its own finish kind; other non-standard stop
      // reasons ride along verbatim so a filtered or refused turn is visible.
      yield { type: 'finish', reason: calls.length ? { kind: 'tool-calls' } : finishStopReason(cliStopReason ?? acpStopReason) }
    } finally {
      // OMP appends the user message even when the turn fails. Drop the
      // mapping so the retry replays into a new session instead of resuming
      // partial history and writing the same user turn twice.
      if (provider === 'omp' && ompTurn?.sessionId && cliSessionId && !committed) {
        try {
          this.ompSessions.taint(ompTurn.sessionId)
        } catch {
          /* the failed turn is already reported; cleanup is best effort */
        }
      }
      // Codex appends the user message to the durable thread even when the turn
      // fails. Drop the mapping so a retry replays into a new thread instead of
      // resuming partial history and writing the same user turn twice.
      if (provider === 'codex' && codexTurn?.sessionId && codexThreadId && !committed) {
        try {
          this.codexSessions.taint(codexTurn.sessionId, {
            cliSessionId: codexResumeId ?? codexThreadId,
            binding: codexTurn.accountBinding,
          })
        } catch {
          /* the failed turn is already reported; cleanup is best effort */
        }
      }
      finishCleanup()
      await releaseAccount()
    }
  }
}

/**
 * One enabled CLI route exposed as a Harness subagent provider. A run sends a
 * self-contained task through the route's normal turn pipeline (same binary,
 * authentication, sandbox and parsers) without the parent conversation or
 * Harness tool relay, then returns the CLI's final text.
 */
class CliSubagentProvider {
  constructor(adapter, provider) {
    this.adapter = adapter
    this.provider = provider
    this.name = provider
    this.capabilities = {
      outputSchema: false,
      depthLimit: false,
      toolFilter: false,
      persona: false,
    }
    this.inheritsParentContext = false
  }

  async start(request) {
    const route = this.adapter.config.providers[this.provider]
    if (!route) throw new Error(`llm-cli: unknown provider route "${this.provider}"`)
    const blocks = Array.isArray(request?.prompt) ? request.prompt : []
    if (blocks.length === 0 || blocks.some((block) => block?.type !== 'text' || typeof block.text !== 'string')) {
      throw new Error(`llm-cli: the ${this.provider} subagent accepts text tasks only`)
    }
    const task = blocks.map((block) => block.text).join('\n\n')
    if (task.trim().length === 0) throw new Error(`llm-cli: the ${this.provider} subagent task is empty`)
    if (request.signal?.aborted) throw new Error(`llm-cli: the ${this.provider} subagent was aborted before it started`)

    let model = typeof route.subagentModel === 'string' && route.subagentModel.length > 0
      ? route.subagentModel
      : route.defaultModel ?? modelEntries(route.models)[0]?.id
    if (!model) {
      // Routes whose only catalog is discovered at runtime (Hermes reads its
      // configured default) still need a model for a delegated child.
      model = (await this.adapter.listModels(this.provider))[0]?.id
    }
    if (!model) throw new Error(`llm-cli: the ${this.provider} route names no subagent model`)

    const parentCwd = request.parent?.session?.header?.cwd
    const cwd = typeof parentCwd === 'string' && parentCwd.length > 0 ? parentCwd : this.adapter.config.cwd
    const controller = new AbortController()
    const parentSignal = request.signal
    const onAbort = () => controller.abort(parentSignal?.reason)
    parentSignal?.addEventListener('abort', onAbort, { once: true })
    if (parentSignal?.aborted) onAbort()
    const detach = () => parentSignal?.removeEventListener('abort', onAbort)

    const iterator = this.adapter.stream({
      provider: this.provider,
      model,
      taskPrompt: task,
      taskCwd: cwd,
      signal: controller.signal,
    })[Symbol.asyncIterator]()

    let first
    try {
      first = await iterator.next()
    } catch (error) {
      detach()
      controller.abort(error)
      try { await iterator.return?.() } catch { /* the stream already failed */ }
      throw error
    }
    if (controller.signal.aborted) {
      detach()
      try { await iterator.return?.() } catch { /* cleanup is best effort here */ }
      throw new Error(`llm-cli: the ${this.provider} subagent was aborted before it started`)
    }

    const result = this.collect(iterator, first, detach)
    let disposed = false
    return {
      id: randomUUID(),
      localAgent: undefined,
      result,
      async dispose() {
        if (disposed) return
        disposed = true
        detach()
        if (!controller.signal.aborted) controller.abort(new Error('llm-cli: subagent run disposed'))
        try { await result } catch { /* disposal reports only its own failure */ }
      },
    }
  }

  /** Drain the route stream into the subagent result contract. */
  async collect(iterator, first, detach) {
    let next = first
    let text = ''
    let finish
    try {
      while (!next.done) {
        const chunk = next.value
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
        else if (chunk?.type === 'finish') finish = chunk.reason
        next = await iterator.next()
      }
    } finally {
      detach()
    }
    const output = text.length > 0 ? [{ type: 'text', text }] : []
    return { output, stopReason: subagentStopReason(finish) }
  }
}

/** Map a route finish reason onto the shared subagent stop-reason vocabulary. */
function subagentStopReason(reason) {
  switch (reason?.kind) {
    case 'stop': return 'completed'
    case 'max-tokens': return 'max-tokens'
    case 'aborted': return 'aborted'
    default: return 'error'
  }
}

/**
 * One model-facing delegation tool over the CLI subagent providers. A single
 * tool keeps the schema cost fixed while the provider argument selects the CLI.
 */
function buildSubagentTool(subagents, routeNames) {
  const render = (_args, value) => [{ type: 'text', text: String(value) }]
  return {
    name: 'cli_subagent',
    description:
      'Delegate one self-contained task to a CLI agent on this host. The child runs in the current workspace with its own agent loop, model and tools, and does not see this conversation. Use it to isolate work on OpenCode, Grok, Codex, OMP or Hermes and return only the final answer.',
    parameters: {
      type: 'object',
      properties: {
        provider: {
          type: 'string',
          description: `Which CLI agent runs the task: ${routeNames.map((name) => `"${name}"`).join(', ')}.`,
        },
        task: {
          type: 'string',
          description: 'The complete, standalone task. The child has none of this conversation.',
        },
        label: {
          type: 'string',
          description: 'Optional short label for the child session in Harness listings.',
        },
      },
      required: ['provider', 'task'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render },
    async execute(args, exec) {
      const name = String(args?.provider ?? '').trim().toLowerCase()
      const task = typeof args?.task === 'string' ? args.task : ''
      if (task.trim().length === 0) throw new Error('cli_subagent: task is required')
      if (!exec?.agent) throw new Error('cli_subagent: delegation requires a calling Harness agent')
      if (!subagents.getProvider(name)) {
        const available = subagents.list()
        throw new Error(
          `cli_subagent: no CLI subagent provider "${name}". Available: ${available.length > 0 ? available.join(', ') : 'none'}.`,
        )
      }
      const run = await subagents.start(name, {
        prompt: [{ type: 'text', text: task }],
        parent: exec.agent,
        signal: exec.signal,
        ...(typeof args.label === 'string' && args.label.length > 0 ? { label: args.label } : {}),
      })
      try {
        const result = await run.result
        const text = (result.output ?? [])
          .filter((block) => block?.type === 'text')
          .map((block) => block.text)
          .join('')
        if (result.stopReason !== 'completed') {
          throw new Error(`cli_subagent: the ${name} child ended with ${result.stopReason}${text ? `: ${text}` : ''}`)
        }
        return text
      } finally {
        await run.dispose()
      }
    },
  }
}

/**
 * The provider a route's sign-in command targets, so sign-out removes the same
 * credential instead of guessing from an unrelated default.
 */
function loginProviderFromArgs(args, suffix = '') {
  if (!Array.isArray(args)) return undefined
  if (suffix) {
    const match = args.find((arg) => typeof arg === 'string' && arg.endsWith(suffix))
    if (match) return match.slice(0, -suffix.length)
  }
  const index = args[0] === 'auth' && args[1] === 'add' ? 2 : 1
  return typeof args[index] === 'string' && !args[index].startsWith('-') ? args[index].replace(/-device$/, '') : undefined
}

/**
 * Parse the pooled credential ids from `hermes auth list [provider]`. Rows are
 * `<provider> (<N> credentials):` followed by `#<n> ... id=<id> ...`; labels
 * may contain spaces, so the id is anchored on `id=` rather than a column.
 */
function hermesPooledRows(out) {
  const rows = []
  let provider
  for (const raw of stripAnsi(out).split(/\r?\n/)) {
    const header = /^([A-Za-z0-9_.-]+)\s+\(\d+\s+credentials?\):/i.exec(raw.trim())
    if (header) {
      provider = header[1]
      continue
    }
    if (!provider) continue
    const row = /^\s*#\d+\s+.*\bid=([A-Za-z0-9._:-]+)\b/.exec(raw)
    if (row) rows.push({ provider, id: row[1] })
  }
  return rows
}

/** Read one provider's own `auth status` line, never another provider's. */
function hermesProviderSignedIn(provider) {
  const wanted = String(provider ?? '').toLowerCase()
  return (out) => {
    for (const line of stripAnsi(out).split(/\r?\n/)) {
      const match = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line)
      if (!match || match[1].toLowerCase() !== wanted) continue
      return /^logged in\b/i.test(match[2].trim())
    }
    return false
  }
}

async function hermesLogout(route, io, link) {
  const linkProvider = typeof link?.provider === 'string' && link.provider.trim().length > 0
    ? link.provider.trim()
    : undefined
  if (linkProvider) {
    // Remove the pooled rows for this provider only, then clear its provider
    // state. `auth remove` is the per-row path; `auth logout` would otherwise
    // clear the whole set without touching the pool.
    const removedIds = []
    const listed = await io.runCapture(['auth', 'list', linkProvider]).catch(() => undefined)
    if (listed && listed.code === 0) {
      for (const row of hermesPooledRows(listed.stdout)) {
        if (row.provider.toLowerCase() !== linkProvider.toLowerCase()) continue
        const removed = await io.runCapture(['auth', 'remove', row.provider, row.id])
        if (removed.code === 0) removedIds.push(row.id)
      }
    }
    const cleared = await io.runCapture(['auth', 'logout', linkProvider])
    const text = stripAnsi(`${cleared.stdout}\n${cleared.stderr}`)
    const stateCleared = cleared.code === 0
      && !/no auth state|not (?:logged in|signed in)|no credentials|not configured/i.test(text)
    // A pooled row already is the credential; the logout only clears state.
    const removed = removedIds.length > 0 ? removedIds.length : stateCleared ? 1 : 0
    return {
      removed,
      output: removed > 0
        ? `Signed out Hermes provider ${linkProvider}.`
        : `No matching Hermes credential was found for ${linkProvider}; another provider may still be signed in.`,
    }
  }
  const loginProvider = loginProviderFromArgs(
    Array.isArray(route?.loginArgs) ? route.loginArgs : ['auth', 'add', 'openai-codex', '--type', 'oauth', '--no-browser'],
  )
  const configured = readHermesConfig(route)?.modelProvider
  const providers = [...new Set([loginProvider, configured]
    .filter((value) => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim()))]
  if (providers.length === 0) providers.push('openai-codex')
  const signedOut = []
  for (const provider of providers) {
    const result = await io.runCapture(['auth', 'logout', provider])
    const text = stripAnsi(`${result.stdout}\n${result.stderr}`)
    if (result.code === 0 && !/no auth state|not (?:logged in|signed in)|no credentials|not configured/i.test(text)) {
      signedOut.push(provider)
    }
  }
  return {
    removed: signedOut.length,
    output: signedOut.length > 0
      ? `Signed out Hermes provider${signedOut.length === 1 ? '' : 's'} ${signedOut.join(', ')}.`
      : 'No matching Hermes credential was found; another provider may still be signed in.',
  }
}

/**
 * Read the credentials `opencode auth list` reports. Sign-out has to name each
 * account explicitly; the CLI's account picker is interactive.
 */
function opencodeStoredCredentials(out) {
  const rows = []
  for (const raw of stripAnsi(out).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || /^integration\b/i.test(line) || /^target\b/i.test(line)) continue
    const columns = line.split(/\s{2,}/)
    if (columns.length >= 3 && /\bstored\b/i.test(columns[columns.length - 1])) {
      rows.push({ target: columns[0], credential: columns[1] })
    }
  }
  return rows
}

/**
 * `auth list` prints the integration's display name, while a link names its
 * provider id. Normalizing both to lowercase alphanumerics lets "OpenCode Go"
 * match "opencode-go" without matching "opencode".
 */
function normalizeProviderTarget(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/** A link is signed in when its own target has a stored OpenCode credential. */
function opencodeProviderSignedIn(provider) {
  const wanted = normalizeProviderTarget(provider)
  return (out) => opencodeStoredCredentials(out)
    .some((row) => normalizeProviderTarget(row.target) === wanted)
}

async function opencodeLogout(route, io, link) {
  const listed = await io.runCapture(['auth', 'list'])
  if (listed.code !== 0) throw new Error(`llm-cli: opencode auth list failed (exit ${listed.code ?? 'unknown'})`)
  const stored = opencodeStoredCredentials(listed.stdout)
  const wanted = typeof link?.provider === 'string' ? normalizeProviderTarget(link.provider) : ''
  const rows = wanted.length > 0
    ? stored.filter((row) => normalizeProviderTarget(row.target) === wanted)
    : stored
  if (rows.length === 0) return {
    removed: 0,
    output: wanted.length > 0
      ? `No stored OpenCode credential for ${link?.label ?? link?.provider ?? 'this link'}.`
      : 'No stored OpenCode credentials.',
  }
  for (const row of rows) {
    const result = await io.runCapture(['auth', 'logout', row.target, row.credential])
    if (result.code !== 0) {
      const detail = stripAnsi(`${result.stdout}\n${result.stderr}`).trim().slice(-400)
      throw new Error(`llm-cli: OpenCode could not sign out "${row.target}" (${row.credential})${detail ? `: ${detail}` : ''}`)
    }
  }
  return {
    removed: rows.length,
    output: `Signed out ${rows.length} OpenCode credential${rows.length === 1 ? '' : 's'}${wanted.length > 0 ? ` for ${link?.label ?? link?.provider}` : ''}.`,
  }
}

/**
 * Drive omp's JSON-lines RPC mode. omp has no CLI logout verb; its own
 * `/logout` flow is exposed as the get_logout_accounts/logout RPC pair.
 */
function ompRpcSession(route, cwd, run, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnCommand(route, ['--mode', 'rpc', '--no-session'], {
        cwd, windowsHide: true, env: process.env, stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }
    let buffer = ''
    let nextId = 0
    let settled = false
    const pending = new Map()
    let readyResolve
    let readyReject
    const ready = new Promise((res, rej) => { readyResolve = res; readyReject = rej })
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { if (child.exitCode === null) killProcessTree(child) } catch { /* already gone */ }
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error('llm-cli: omp sign-out timed out')), timeoutMs)
    child.on('error', (error) => { readyReject(error); finish(error) })
    child.on('close', (code) => {
      if (settled) return
      const error = new Error(`llm-cli: omp exited during sign-out (exit ${code ?? 'unknown'})`)
      readyReject(error)
      finish(error)
    })
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', () => {})
    child.stdout?.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message?.type === 'ready') { readyResolve(); continue }
        if (message?.type === 'response' && pending.has(message.id)) {
          const entry = pending.get(message.id)
          pending.delete(message.id)
          if (message.success === false) entry.reject(new Error(message.error?.message ?? String(message.error ?? 'omp request failed')))
          else entry.resolve(message.data)
        }
      }
    })
    const send = (command) => new Promise((res, rej) => {
      const id = `req_${++nextId}`
      pending.set(id, { resolve: res, reject: rej })
      try {
        child.stdin.write(`${JSON.stringify({ ...command, id })}\n`)
      } catch (error) {
        pending.delete(id)
        rej(error)
      }
    })
    ready.then(() => run(send)).then((value) => finish(null, value), (error) => finish(error))
  })
}

/**
 * OMP's catalog is provider-prefixed (`openai-codex/gpt-...`), so one catalog
 * probe can answer every link. Entries without provider metadata are counted
 * but attributed to no link.
 */
function ompCatalogProviders(out) {
  const providers = new Set()
  let attributed = false
  let count = 0
  try {
    const start = out.indexOf('{')
    const payload = JSON.parse(start >= 0 ? out.slice(start) : out)
    const models = Array.isArray(payload?.models) ? payload.models : []
    count = models.length
    for (const entry of models) {
      const selector = typeof entry?.selector === 'string' ? entry.selector : ''
      const provider = typeof entry?.provider === 'string' && entry.provider.length > 0
        ? entry.provider
        : selector.includes('/')
          ? selector.slice(0, selector.indexOf('/'))
          : ''
      if (provider.length > 0) {
        attributed = true
        providers.add(provider.toLowerCase())
      }
    }
  } catch {
    /* an unreadable catalog answers no link */
  }
  return { providers, attributed, count }
}

function ompProviderSignedIn(providers, { fallback = false } = {}) {
  const wanted = new Set((Array.isArray(providers) ? providers : [providers])
    .filter((provider) => typeof provider === 'string' && provider.length > 0)
    .map((provider) => provider.toLowerCase()))
  return (out) => {
    const catalog = ompCatalogProviders(out)
    for (const provider of catalog.providers) {
      if (wanted.has(provider)) return true
    }
    return fallback && !catalog.attributed && catalog.count > 0
  }
}

async function ompLogout(route, io, link) {
  const linkProvider = typeof link?.provider === 'string' && link.provider.trim().length > 0
    ? link.provider.trim()
    : undefined
  const provider = linkProvider || (() => {
    const model = readOmpDefaultModel(route)
    const loginProvider = loginProviderFromArgs(
      Array.isArray(route?.loginArgs) ? route.loginArgs : ['login', 'openai-codex-device'],
      '-device',
    )
    return loginProvider
      || (typeof model === 'string' && model.includes('/') ? model.slice(0, model.indexOf('/')) : '')
      || route.provider
      || 'openai-codex'
  })()
  return ompRpcSession(route, io.cwd, async (send) => {
    const data = await send({ type: 'get_logout_accounts', providerId: provider })
    const accounts = Array.isArray(data?.accounts) ? data.accounts : []
    if (accounts.length === 0) return { removed: 0, output: `No stored ${provider} credentials.` }
    let removed = 0
    const warnings = []
    for (const account of accounts) {
      if (!Number.isInteger(account?.credentialId)) continue
      try {
        const result = await send({ type: 'logout', providerId: provider, credentialId: account.credentialId })
        if (result?.signOutError) warnings.push(result.signOutError)
        removed += 1
      } catch (error) {
        warnings.push(String(error?.message ?? error))
      }
    }
    if (removed === 0) throw new Error(`llm-cli: omp could not sign out ${provider}${warnings.length ? `: ${warnings.join(' ')}` : ''}`)
    return { removed, output: `Signed out ${removed} ${provider} credential${removed === 1 ? '' : 's'}.${warnings.length ? ` ${warnings.join(' ')}` : ''}` }
  }, 90000)
}

/**
 * Per-route CLI sign-in commands and signed-in detection. The CLI owns the
 * credential (it writes its own config), so the plugin only drives the login
 * and reports what the human must do.
 */
const LOGIN = {
  opencode: {
    loginArgs: ['auth', 'login', 'opencode', '--method', 'device', '--standalone'],
    logout: opencodeLogout,
    statusArgs: ['auth', 'list'],
    signedIn: (out) => /\bstored\b|\boauth\b|\bapi[- ]key\b|\benv\b/i.test(out) && !/no (?:authenticated )?integrations|0 credentials|not authenticated/i.test(out),
    note: 'OpenCode free models need no sign-in; this is only for a paid OpenCode account.',
    optional: true,
    links: [
      {
        id: 'opencode-console',
        label: 'OpenCode account',
        provider: 'opencode',
        kind: 'oauth',
        loginArgs: ['auth', 'login', 'opencode', '--method', 'device', '--standalone'],
        logout: opencodeLogout,
        statusArgs: ['auth', 'list'],
        signedInStdout: true,
        signedIn: opencodeProviderSignedIn('opencode'),
        note: 'OpenCode Console (formerly Zen) is the pay-as-you-go account; free models need no sign-in.',
        quota: 'opencode',
        default: true,
      },
      {
        id: 'opencode-go',
        label: 'OpenCode Go / Go Plus',
        // Go is billed on the same OpenCode account; `opencode-go` is the
        // key/env quota id, not a separate OAuth integration. There is no
        // separate credential to unlink, so this link is read-only: removing it
        // must never sign the Console account out.
        provider: 'opencode',
        kind: 'oauth',
        loginArgs: ['auth', 'login', 'opencode', '--method', 'device', '--standalone'],
        logout: opencodeLogout,
        statusArgs: ['auth', 'list'],
        signedInStdout: true,
        signedIn: opencodeProviderSignedIn('opencode'),
        readOnly: true,
        manageNote: 'Uses the OpenCode Console credential; manage it from OpenCode.',
        note: 'Go, Go Plus and Go Teams are plans on the same OpenCode account. Live Go quota needs a separate opencode-go API key; the device login alone cannot report it.',
        quota: 'opencode-go',
      },
      {
        id: 'codex-plan',
        label: 'Codex plan',
        provider: 'openai',
        kind: 'oauth',
        // The headless variant prints a device code, so the host can show it.
        loginArgs: ['auth', 'login', 'openai', '--method', 'chatgpt-headless', '--standalone'],
        logout: opencodeLogout,
        statusArgs: ['auth', 'list'],
        signedInStdout: true,
        signedIn: opencodeProviderSignedIn('openai'),
        note: 'Signs in with your ChatGPT account inside OpenCode; this credential is independent of the Codex CLI.',
        quota: 'codex',
      },
      {
        id: 'claude-api',
        label: 'Claude (Anthropic API key)',
        provider: 'anthropic',
        kind: 'api-key',
        loginArgs: ['auth', 'login', 'anthropic', '--standalone'],
        logout: opencodeLogout,
        statusArgs: ['auth', 'list'],
        signedInStdout: true,
        signedIn: opencodeProviderSignedIn('anthropic'),
        note: 'OpenCode stores an Anthropic API key only; it does not offer a Claude subscription OAuth login.',
        quota: 'anthropic',
      },
    ],
  },
  grok: {
    loginArgs: ['login', '--device-auth'],
    logoutArgs: ['logout'],
    statusArgs: ['models'],
    // `grok models` prints its list to stdout while CLI warnings land on
    // stderr, so a signed-out-sounding stderr line must not veto the anchor.
    signedInStdout: true,
    // A reachable model list is the strongest signal; banner wording alone can
    // read "authenticated" inside a signed-out notice.
    signedIn: (out) => {
      const text = stripAnsi(out)
      const modelList = /available models:\s*\*?\s*[^\s*][^\n]*/i.test(text)
      const authWord = /logged in|signed in|using .*api[_ -]?key|deployment key/i.test(text)
      const negative = /not (?:logged in|signed in|authenticated)|no credentials|not authenticated/i.test(text)
      return !negative && (modelList || authWord)
    },
    note: 'Signs in with your Grok / X Premium account using a device code.',
  },
  codex: {
    loginArgs: ['login', '--device-auth'],
    logoutArgs: ['logout'],
    statusArgs: ['login', 'status'],
    signedIn: (out) => /logged in|signed in|authenticated/i.test(out) && !/not logged in|not signed in|no credentials/i.test(out),
    note: 'Signs in with your ChatGPT account using a device code (uses your Codex subscription).',
  },
  omp: {
    // omp aggregates many providers; openai-codex is the default sign-in here.
    // A profile can override loginArgs to use `anthropic`, `xai-oauth`, etc.
    loginArgs: ['login', 'openai-codex-device'],
    logout: ompLogout,
    statusArgs: ['models', '--json'],
    // omp can write config/extension warnings to stderr after printing the
    // catalog; the JSON probe must read stdout alone.
    signedInStdout: true,
    signedIn: (out) => {
      try {
        const start = out.indexOf('{')
        const payload = JSON.parse(start >= 0 ? out.slice(start) : out)
        return Array.isArray(payload?.models) && payload.models.length > 0
      } catch {
        return false
      }
    },
    // OMP can run from its configured/free model set without a linked provider
    // account, so a missing credential must not read as a broken route.
    optional: true,
    note: 'Opens browser sign-in for omp’s openai-codex provider. Set providers.omp.loginArgs to choose another provider.',
    links: [
      {
        id: 'codex-plan',
        label: 'Codex plan',
        provider: 'openai-codex',
        kind: 'oauth',
        // The device variant is the headless login for the same provider.
        loginArgs: ['login', 'openai-codex-device'],
        logout: ompLogout,
        statusArgs: ['models', '--json'],
        signedInStdout: true,
        signedIn: ompProviderSignedIn('openai-codex', { fallback: true }),
        note: 'Signs in to omp’s ChatGPT/Codex subscription provider with `omp login openai-codex-device`.',
        quota: 'codex',
        default: true,
      },
      {
        id: 'claude-plan',
        label: 'Claude plan',
        provider: 'anthropic',
        kind: 'oauth',
        loginArgs: ['login', 'anthropic'],
        logout: ompLogout,
        statusArgs: ['models', '--json'],
        signedInStdout: true,
        signedIn: ompProviderSignedIn('anthropic'),
        note: 'Signs in to omp’s Anthropic (Claude Pro/Max) provider with `omp login anthropic`.',
        quota: 'anthropic',
      },
      {
        id: 'grok-plan',
        label: 'Grok plan',
        // SuperGrok is the OAuth subscription; `xai` is the API-key product and
        // has no subscription quota.
        provider: 'xai-oauth',
        kind: 'oauth',
        loginArgs: ['login', 'xai-oauth'],
        logout: ompLogout,
        statusArgs: ['models', '--json'],
        signedInStdout: true,
        signedIn: ompProviderSignedIn(['xai-oauth', 'xai']),
        note: 'Signs in to omp’s xAI / SuperGrok subscription provider with `omp login xai-oauth`.',
        quota: 'grok',
      },
      {
        id: 'opencode-go',
        label: 'OpenCode Go',
        provider: 'opencode-go',
        kind: 'api-key',
        loginArgs: ['login', 'opencode-go'],
        logout: ompLogout,
        statusArgs: ['models', '--json'],
        signedInStdout: true,
        signedIn: ompProviderSignedIn('opencode-go'),
        note: 'Signs in to omp’s OpenCode Go provider; the key is stored by omp, not by the OpenCode CLI.',
        quota: 'opencode-go',
      },
    ],
  },
  hermes: {
    // Hermes aggregates many providers. The default signs in to the Codex
    // device flow; a profile can override loginArgs for another provider.
    loginArgs: ['auth', 'add', 'openai-codex', '--type', 'oauth', '--no-browser'],
    // Sign-out tries the provider this route signs in with, then Hermes'
    // configured model provider when they differ.
    logout: hermesLogout,
    // The default `status` prints a one-screen summary whose provider list has
    // no ✓ rows; --full prints the per-provider rows this predicate reads.
    statusArgs: ['status', '--full'],
    // `hermes status` can write config warnings to stderr; read stdout only.
    signedInStdout: true,
    signedIn: (out) => {
      const text = stripAnsi(out)
      // OAuth rows say `logged in`/`configured`; API-key rows print a redacted
      // key after the check mark. Both are usable, while a `✗` row is not.
      const providers = 'OpenAI Codex|Qwen OAuth|MiniMax OAuth|xAI OAuth|Nous Portal|OpenRouter|OpenAI|Google \\/ Gemini|DeepSeek|xAI \\/ Grok|NVIDIA NIM|Z\\.AI|Kimi|StepFun|MiniMax|DeepInfra|Anthropic'
      return new RegExp(`(?:${providers})[^\\n]*✓\\s+(?!(?:not|no|missing|off|disabled|expired|invalid|failed|error|revoked)\\b)(?!\\()\\S`, 'i').test(text)
    },
    note: 'Starts Hermes device sign-in for its openai-codex provider. Set providers.hermes.loginArgs to choose another provider.',
    // Hermes is usable from a configured/free provider without a linked
    // account; a missing credential must not read as a broken route.
    optional: true,
    links: [
      {
        id: 'codex-plan',
        label: 'Codex plan',
        provider: 'openai-codex',
        kind: 'oauth',
        loginArgs: ['auth', 'add', 'openai-codex', '--type', 'oauth', '--no-browser'],
        logout: hermesLogout,
        statusArgs: ['auth', 'status', 'openai-codex'],
        signedInStdout: true,
        signedIn: hermesProviderSignedIn('openai-codex'),
        note: 'Signs in to Hermes’ OpenAI Codex provider with the device flow.',
        quota: 'codex',
        default: true,
      },
      {
        id: 'claude-plan',
        label: 'Claude plan',
        provider: 'anthropic',
        kind: 'oauth',
        loginArgs: ['auth', 'add', 'anthropic', '--type', 'oauth', '--no-browser'],
        logout: hermesLogout,
        statusArgs: ['auth', 'status', 'anthropic'],
        signedInStdout: true,
        signedIn: hermesProviderSignedIn('anthropic'),
        note: 'Signs in to Hermes’ Anthropic provider; Hermes OAuth needs a Claude Max plan plus credits.',
        quota: 'anthropic',
      },
      {
        id: 'nous-portal',
        label: 'Nous Portal',
        provider: 'nous',
        kind: 'oauth',
        loginArgs: ['auth', 'add', 'nous', '--type', 'oauth', '--no-browser'],
        logout: hermesLogout,
        statusArgs: ['auth', 'status', 'nous'],
        signedInStdout: true,
        signedIn: hermesProviderSignedIn('nous'),
        note: 'Links the Nous Portal account; Hermes exposes no Nous usage endpoint, so live quota stays unavailable.',
        quota: 'nous',
      },
      {
        id: 'openrouter',
        label: 'OpenRouter',
        provider: 'openrouter',
        kind: 'api-key',
        loginArgs: ['auth', 'add', 'openrouter', '--type', 'api-key'],
        logout: hermesLogout,
        statusArgs: ['auth', 'status', 'openrouter'],
        signedInStdout: true,
        signedIn: hermesProviderSignedIn('openrouter'),
        note: 'Stores an OpenRouter API key in Hermes’ own credential pool.',
        quota: 'openrouter',
      },
      {
        id: 'opencode-go',
        label: 'OpenCode Go',
        provider: 'opencode-go',
        kind: 'api-key',
        loginArgs: ['auth', 'add', 'opencode-go', '--type', 'api-key'],
        logout: hermesLogout,
        statusArgs: ['auth', 'status', 'opencode-go'],
        signedInStdout: true,
        signedIn: hermesProviderSignedIn('opencode-go'),
        note: 'Stores an OpenCode Go API key in Hermes’ own credential pool (Go Plus is the same provider).',
        quota: 'opencode-go',
      },
    ],
  },
}

/**
 * One command per CLI answers every link:
 *   opencode  `auth list` lists every stored integration target.
 *   omp       `models --json` is provider-prefixed and reflects usable providers.
 *   hermes    `auth list` groups pooled rows by provider id.
 * Codex and Grok have a single credential, so their link probe is the route's
 * own status command.
 */
const PROVIDER_STATUS_PROBES = {
  opencode: {
    args: ['auth', 'list'],
    signedProviders(out) {
      return new Set(opencodeStoredCredentials(out).map((row) => normalizeProviderTarget(row.target)))
    },
  },
  omp: {
    args: ['models', '--json'],
    signedProviders(out) {
      return new Set([...ompCatalogProviders(out).providers].map(normalizeProviderTarget))
    },
  },
  hermes: {
    args: ['auth', 'list'],
    signedProviders(out) {
      return new Set(hermesPooledRows(out).map((row) => normalizeProviderTarget(row.provider)))
    },
  },
}

/**
 * The native account surface each CLI ships with. A route with no explicit
 * `links` list gets this one default link so the dashboard and tools have the
 * same shape for every CLI. Later bases add curated provider links on top.
 */
const NATIVE_LINKS = {
  codex: { id: 'codex-plan', label: 'Codex plan', provider: 'openai' },
  grok: { id: 'grok-plan', label: 'Grok plan', provider: 'xai' },
  opencode: { id: 'opencode-console', label: 'OpenCode account', provider: 'opencode' },
  omp: { id: 'omp-default', label: 'OMP account', provider: 'openai-codex' },
  hermes: { id: 'hermes-default', label: 'Hermes account', provider: 'openai-codex' },
}

for (const [id, login] of Object.entries(LOGIN)) {
  if (Array.isArray(login.links) && login.links.length > 0) continue
  const native = NATIVE_LINKS[id] ?? { id: `${id}-default`, label: `${id} account`, provider: id }
  login.links = [{
    id: native.id,
    label: native.label,
    provider: native.provider,
    kind: 'oauth',
    loginArgs: login.loginArgs,
    logout: login.logout,
    logoutArgs: login.logoutArgs,
    statusArgs: login.statusArgs,
    signedIn: login.signedIn,
    signedInStdout: login.signedInStdout,
    note: login.note,
    quota: id,
    default: true,
  }]
}

/** The link list a route exposes: a route override wins over the built-in list. */
function routeLinks(provider, route) {
  if (Array.isArray(route?.links) && route.links.length > 0) return route.links
  const login = LOGIN[provider]
  return Array.isArray(login?.links) ? login.links : []
}

/** The public, non-secret link specs for one CLI. */
function providerLinks(provider, route) {
  const login = LOGIN[provider]
  if (!login) return []
  return routeLinks(provider, route).map((link) => ({
    id: link.id,
    label: link.label,
    provider: link.provider,
    kind: link.kind ?? 'oauth',
    optional: login.optional === true,
    default: link.default === true,
    note: link.note,
    quota: link.quota,
    readOnly: link.readOnly === true,
    manageNote: link.manageNote,
    // The argv is public: it names a provider/method, never a secret. Tests and
    // the setup view use it to prove which CLI flow a link runs. Route facts
    // deliberately allowlist the fields above instead of spreading this spec.
    loginArgs: Array.isArray(link.loginArgs) ? [...link.loginArgs] : undefined,
    statusArgs: Array.isArray(link.statusArgs) ? [...link.statusArgs] : undefined,
  }))
}

/** Resolve a link id (or the CLI's default link when none is named). */
function linkFor(provider, linkId, route) {
  const links = routeLinks(provider, route)
  if (links.length === 0) return undefined
  if (linkId === undefined || linkId === null || linkId === '') {
    return links.find((link) => link.default === true) ?? links[0]
  }
  return links.find((link) => link.id === linkId)
}

/** Two argv arrays describe the same CLI probe. */
function sameArgv(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

/** Refuse to mutate a link whose credential belongs to another link. */
function assertLinkWritable(provider, link) {
  if (link?.readOnly !== true) return
  throw new Error(
    `llm-cli: "${provider}" link "${link.id}" is read-only. `
    + (link.manageNote ?? 'Manage that credential from the CLI instead.'),
  )
}

/**
 * Pending sign-ins are keyed by the default link's provider id for backward
 * compatibility, and by `provider:link` for any additional link.
 */
function signInKey(provider, linkId, route) {
  const link = linkFor(provider, linkId, route)
  return !linkId || link?.default ? provider : `${provider}:${link?.id ?? linkId}`
}

/** Pull the page and short code out of a CLI device-code prompt. */
function parseDeviceInfo(text) {
  text = String(text).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  const url = /https?:\/\/[^\s'"]+/.exec(text)?.[0]
  const fromUrl = url ? /user_code=([A-Za-z0-9._-]+)/.exec(url)?.[1] : undefined
  const code = fromUrl ?? /\b([A-Z0-9]{4}-[A-Z0-9]{4,8})\b/.exec(text)?.[1]
  return { url, code }
}

/** Resolve executables without a shell, including a VM's own PATH. */
function executablePath(bin) {
  if (typeof bin !== 'string' || !bin) return null
  if (isAbsolute(bin) || /[/\\]/.test(bin)) return existsSync(bin) ? bin : null
  if (process.platform === 'win32') return findOnPath(bin)
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const file = join(dir, bin)
    try { if (statSync(file).isFile()) return file } catch { /* next PATH entry */ }
  }
  return null
}

/**
 * Download and verify the Hermes installer before anything executes it.
 *
 * An unverified installer script is arbitrary remote code running with the
 * harness's privileges, so a configured SHA-256 is mandatory for every path
 * that downloads and runs it automatically. Refusing loudly is better than
 * silently trusting TLS, and the operator can always run the published
 * installer by hand. Redirect and size checks are intentionally unchanged.
 */
async function downloadHermesInstaller(route, { fetchImpl = globalThis.fetch, signal } = {}) {
  const expectedHash = typeof route?.installSha256 === 'string' ? route.installSha256.trim().toLowerCase() : ''
  if (!expectedHash) {
    throw new Error(
      'llm-cli: refusing the automatic Hermes install because providers.hermes.installSha256 is not set. '
      + 'Set the published 64-character SHA-256 digest, or run the installer manually from '
      + 'https://hermes-agent.nousresearch.com/install.ps1 (PowerShell) or install.sh (POSIX).',
    )
  }
  if (!/^[0-9a-f]{64}$/.test(expectedHash)) {
    throw new Error('llm-cli: providers.hermes.installSha256 must be a 64-character SHA-256 hex digest')
  }
  const windows = process.platform === 'win32'
  const url = typeof route?.installUrl === 'string' && route.installUrl.length > 0
    ? route.installUrl
    : `https://hermes-agent.nousresearch.com/install.${windows ? 'ps1' : 'sh'}`
  const timeout = AbortSignal.timeout(30000)
  const response = await fetchImpl(url, {
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) throw new Error(`llm-cli: Hermes installer download failed (HTTP ${response.status})`)
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > 1024 * 1024) throw new Error('llm-cli: invalid Hermes installer download')
  const script = await readBodyTextLimited(response, 1024 * 1024)
  if (!script.length) throw new Error('llm-cli: invalid Hermes installer download')
  const actualHash = createHash('sha256').update(script, 'utf8').digest('hex')
  if (actualHash !== expectedHash) throw new Error('llm-cli: Hermes installer checksum does not match providers.hermes.installSha256')
  return { script, expectedHash, url }
}

/** Installs only on the machine running this plugin, never through prompt text. */
class CliSetupManager {
  constructor(config) {
    this.config = config
    this.pending = new Map()
    this.errors = new Map()
    this.controller = new AbortController()
  }

  route(provider) {
    if (typeof provider !== 'string' || !Object.hasOwn(this.config.providers, provider) || !Object.hasOwn(LOGIN, provider)) throw new Error('llm-cli: unknown or disabled provider')
    const route = this.config.providers[provider]
    if (!route || !LOGIN[provider]) throw new Error(`llm-cli: unknown or disabled provider "${provider}"`)
    return route
  }

  target(provider) {
    const root = join(this.config.cliInstallDir, provider)
    const windows = process.platform === 'win32'
    if (provider === 'grok' || provider === 'omp') return join(root, provider + (windows ? '.exe' : ''))
    if (provider === 'hermes') {
      // Hermes publishes its launcher into its own home, not a directory this
      // plugin controls. Prefer whatever the installer actually wrote.
      const candidates = windows
        ? [hermesHomePath('bin', 'hermes.exe'), hermesHomePath('bin', 'hermes.cmd'), localAppDataPath('hermes', 'bin', 'hermes.exe'), localAppDataPath('hermes', 'bin', 'hermes.cmd')]
        : [hermesHomePath('bin', 'hermes'), profilePath('.local', 'bin', 'hermes'), profilePath('.hermes', 'bin', 'hermes')]
      return candidates.filter(Boolean).find((file) => existsSync(file)) ?? candidates.filter(Boolean)[0] ?? 'hermes'
    }
    return join(root, 'node_modules', '.bin', provider + (windows ? '.cmd' : ''))
  }

  adopt(provider, file, prefix) {
    const route = this.route(provider)
    const launch = prefix ? { bin: file, prefix } : resolveWindowsShim(file)
    if (!launch || !executablePath(launch.bin) || launch.prefix.some(arg => /\.(?:m?js|cjs)$/.test(arg) && isAbsolute(arg) && !existsSync(arg))) return false
    route.bin = launch.bin
    route.binArgs = launch.prefix
    delete route.launchError
    return true
  }

  status(provider) {
    const route = this.route(provider)
    if (!executablePath(route.bin) && !route.binExplicit) this.adopt(provider, this.target(provider))
    return { installed: !route.launchError && !!executablePath(route.bin), installing: this.pending.has(provider), error: this.errors.get(provider) ?? '' }
  }

  async ensure(provider, { manual = false } = {}) {
    const route = this.route(provider)
    if (this.status(provider).installed) return this.status(provider)
    if (route.launchError && !route.installCommand) throw new Error(`llm-cli: ${route.launchError}`)
    if (!manual && this.config.autoInstall === false) throw new Error(`llm-cli: ${provider} is not installed; autoInstall is disabled`)
    if (route.binExplicit && !route.installCommand) throw new Error(`llm-cli: configured ${provider} binary is missing; fix providers.${provider}.bin or provide installCommand`)
    if (this.pending.has(provider)) return this.pending.get(provider)
    const job = this.install(provider).catch(error => { this.errors.set(provider, error.message); throw error }).finally(() => this.pending.delete(provider))
    this.pending.set(provider, job)
    return job
  }

  async install(provider) {
    const route = this.route(provider), root = join(this.config.cliInstallDir, provider)
    mkdirSync(root, { recursive: true })
    this.errors.delete(provider)
    let command = route.installCommand
    let scriptDir
    const defaultTarget = this.target(provider)
    try {
      if (!command && provider !== 'grok' && provider !== 'omp' && provider !== 'hermes') {
        const npm = executablePath('npm') ?? join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm')
        command = { bin: npm, args: ['install', '--prefix', root, '--no-audit', '--no-fund', '--package-lock=false', provider === 'codex' ? '@openai/codex' : '@opencode/cli'], binPath: defaultTarget }
      } else if (!command && provider === 'hermes') {
        const windows = process.platform === 'win32'
        const { script } = await downloadHermesInstaller(route, { signal: this.controller.signal })
        scriptDir = mkdtempSync(join(tmpdir(), 'dsh-cli-install-'))
        const file = join(scriptDir, windows ? 'install.ps1' : 'install.sh')
        writeFileSync(file, script, { mode: 0o600 })
        // The script is hash-verified above before -ExecutionPolicy Bypass or
        // bash is allowed to run it.
        command = {
          bin: windows ? 'powershell.exe' : 'bash',
          args: windows
            ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-NonInteractive']
            : [file, '--non-interactive'],
          binPath: defaultTarget,
        }
      } else if (!command) {
        const windows = process.platform === 'win32'
        const url = provider === 'omp'
          ? `https://omp.sh/${windows ? 'install.ps1' : 'install'}`
          : `https://x.ai/cli/install.${windows ? 'ps1' : 'sh'}`
        const response = await fetch(url, { signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(30000)]) })
        if (!response.ok) throw new Error(`llm-cli: ${provider} installer download failed (HTTP ${response.status})`)
        const script = await response.text()
        if (!script.length || script.length > 1024 * 1024) throw new Error(`llm-cli: invalid ${provider} installer download`)
        scriptDir = mkdtempSync(join(tmpdir(), 'dsh-cli-install-'))
        const file = join(scriptDir, windows ? 'install.ps1' : 'install.sh')
        writeFileSync(file, script, { mode: 0o600 })
        const installEnv = provider === 'omp'
          ? { ...process.env, PI_INSTALL_DIR: root }
          : { ...process.env, GROK_BIN_DIR: root }
        command = { bin: windows ? 'powershell.exe' : 'bash', args: windows ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file] : [file], env: installEnv, binPath: defaultTarget }
      }
      if (typeof command.bin !== 'string' || !Array.isArray(command.args) || !command.args.every(arg => typeof arg === 'string') || typeof command.binPath !== 'string') throw new Error('llm-cli: invalid installCommand configuration')
      const executable = executablePath(command.bin) ?? command.bin
      const launch = resolveWindowsShim(executable)
      if (!launch) throw new Error('llm-cli: cannot resolve installer executable')
      const installTimeout = provider === 'hermes'
        ? Math.max(this.config.installTimeoutMs, 15 * 60 * 1000)
        : this.config.installTimeoutMs
      const result = await runCapture({ bin: launch.bin, binArgs: launch.prefix }, command.args, { cwd: root, env: command.env ?? process.env, signal: this.controller.signal, timeoutMs: installTimeout })
      if (result.code !== 0) throw new Error(`llm-cli: ${provider} installation failed (exit ${result.code ?? 'timeout'}); check network and file permissions`)
      const previous = { bin: route.bin, binArgs: route.binArgs, launchError: route.launchError }
      if (command.binPath === defaultTarget) command.binPath = this.target(provider)
      if (!this.adopt(provider, command.binPath, command.binArgs)) throw new Error(`llm-cli: ${provider} installer completed but its executable is missing`)
      try {
        const version = await runCapture(route, ['--version'], { cwd: root, timeoutMs: 30000, signal: this.controller.signal })
        if (version.code !== 0 || !version.stdout.trim()) throw new Error(`llm-cli: installed ${provider} failed its version check`)
      } catch (error) { Object.assign(route, previous); throw error }
      return { ...this.status(provider), installing: false }
    } finally {
      // A just-executed script can stay locked by Windows AV/indexing; cleanup
      // must not turn a successful install into a failure.
      if (scriptDir) {
        try { rmSync(scriptDir, { recursive: true, force: true }) } catch { /* best effort */ }
      }
    }
  }

  dispose() { this.controller.abort() }
}

/** Drives one CLI's sign-in at a time and remembers what is waiting. */
class SignInManager {
  constructor(config, setup) {
    this.config = config
    this.setup = setup
    this.pending = new Map()
    this.failures = new Map()
    // One probe answers every link on a CLI; the snapshot is shared briefly.
    this.statusSnapshots = new Map()
    this.statusPending = new Map()
    // The CLI-level (no-link) probe is separate when it differs from the
    // per-link probe, as it does for Hermes (`status --full` vs `auth list`).
    this.legacySnapshots = new Map()
    this.legacyPending = new Map()
    // A credential change bumps the epoch so a probe that started before the
    // change cannot write its stale account back into the cache.
    this.statusEpoch = 0
    // Set by apply() to drop dashboard caches after a tool-driven credential
    // change. The quota layer may replace this with a broader invalidation.
    this.onCredentialsChanged = undefined
    // WP31 optional trusted account context. Legacy overloads never redirect
    // to the selected managed account; only an explicit account id (or a turn
    // launch) may change the store a probe reads.
    this.accounts = undefined
    this.ttlMs = Number.isFinite(config?.signInTtlMs) && config.signInTtlMs > 0 ? config.signInTtlMs : DEFAULT_SIGN_IN_TTL_MS
  }

  /**
   * Apply a trusted sign-in/status launch. With no explicit account this is a
   * byte-identical legacy context (never the selected managed row), matching
   * the freeze's "old overloads unchanged" rule.
   */
  applyAccountProbe(provider, route, args, options, accountId) {
    if (!this.accounts || typeof this.accounts.getLaunch !== 'function') {
      return { route, args, options }
    }
    const launch = this.accounts.getLaunch()
    const baseEnv = options?.env && typeof options.env === 'object' ? options.env : process.env
    const prepared = typeof accountId === 'string' && accountId !== ''
      ? launch.resolveAccount({ provider, accountId, route, baseEnv })
      : launch.resolveLegacy({ provider, route, baseEnv })
    return applyAccountLaunch(route, args, options, prepared.context)
  }

  routeFor(provider, linkId) {
    const route = this.config.providers[provider]
    const login = LOGIN[provider]
    if (!route || !login) throw new Error(`llm-cli: no sign-in is known for provider "${provider}"`)
    const link = linkFor(provider, linkId, route)
    if (linkId && !link) throw new Error(`llm-cli: "${provider}" has no provider link "${linkId}"`)
    // A route may override the default link's commands (used by tests and by a
    // CLI whose login verb differs from the built-in one). A named non-default
    // link always uses its own command.
    const useRouteOverride = !linkId || link?.default === true
    const pick = (routeValue, linkValue, loginValue) =>
      (useRouteOverride ? routeValue : undefined) ?? linkValue ?? loginValue
    return {
      route,
      login,
      link,
      loginArgs: pick(route.loginArgs, link?.loginArgs, login.loginArgs),
      logout: useRouteOverride ? (route.logout ?? link?.logout ?? login.logout) : link?.logout,
      logoutArgs: useRouteOverride ? (route.logoutArgs ?? link?.logoutArgs ?? login.logoutArgs) : link?.logoutArgs,
      // With no link named, the CLI-level probe and predicate stay in charge;
      // a named link uses its own per-provider command.
      statusArgs: linkId === undefined
        ? (route.statusArgs ?? login.statusArgs)
        : pick(route.statusArgs, link?.statusArgs, login.statusArgs),
      signedIn: linkId === undefined
        ? (route.signedIn ?? login.signedIn)
        : pick(route.signedIn, link?.signedIn, login.signedIn),
      signedInStdout: (linkId === undefined
        ? (route.signedInStdout ?? login.signedInStdout)
        : pick(route.signedInStdout, link?.signedInStdout, login.signedInStdout)) === true,
      note: (useRouteOverride ? route.signInNote : undefined) ?? link?.note ?? login.note,
    }
  }

  /** The key a pending sign-in uses for one provider link. */
  keyFor(provider, linkId) {
    return signInKey(provider, linkId, this.config.providers[provider])
  }

  /** Drop a CLI's cached status snapshot after a sign-in or sign-out. */
  invalidateStatuses(provider) {
    // A probe already in flight belongs to the previous credential store. The
    // epoch bump makes it discard its result instead of repopulating the cache.
    this.statusEpoch += 1
    if (provider === undefined) {
      this.statusSnapshots.clear()
      this.statusPending.clear()
      this.legacySnapshots.clear()
      this.legacyPending.clear()
    } else {
      this.statusSnapshots.delete(provider)
      this.statusPending.delete(provider)
      this.legacySnapshots.delete(provider)
      this.legacyPending.delete(provider)
    }
  }

  /** Tell the host that a credential changed (tool-driven sign-in or sign-out). */
  notifyCredentialsChanged(provider) {
    try {
      this.onCredentialsChanged?.(provider)
    } catch {
      /* cache invalidation must never turn a completed credential change into an error */
    }
  }

  /** The command the shared per-link snapshot runs. */
  statusProbeArgs(provider) {
    const route = this.config.providers[provider]
    const login = LOGIN[provider]
    const probe = PROVIDER_STATUS_PROBES[provider]
    const links = routeLinks(provider, route)
    return Array.isArray(route?.statusArgs)
      ? route.statusArgs
      : probe?.args ?? links[0]?.statusArgs ?? login?.statusArgs
  }

  /** The command and predicate main used for the CLI-level (no-link) answer. */
  legacyProbeArgs(provider) {
    const route = this.config.providers[provider]
    const login = LOGIN[provider]
    return Array.isArray(route?.statusArgs) ? route.statusArgs : login?.statusArgs
  }

  /** One status probe per CLI, coalesced and cached for a few seconds. */
  async statusSnapshot(provider) {
    const cached = this.statusSnapshots.get(provider)
    if (cached && Date.now() - cached.at < LINK_STATUS_TTL_MS) return cached
    const pending = this.statusPending.get(provider)
    if (pending) return pending
    const epoch = this.statusEpoch
    const run = this.readStatusSnapshot(provider, epoch)
    this.statusPending.set(provider, run)
    try {
      return await run
    } finally {
      if (this.statusPending.get(provider) === run) this.statusPending.delete(provider)
    }
  }

  /** The CLI-level snapshot when it needs a command the per-link probe does not run. */
  async legacySnapshot(provider) {
    const cached = this.legacySnapshots.get(provider)
    if (cached && Date.now() - cached.at < LINK_STATUS_TTL_MS) return cached
    const pending = this.legacyPending.get(provider)
    if (pending) return pending
    const epoch = this.statusEpoch
    const run = this.readLegacySnapshot(provider, epoch)
    this.legacyPending.set(provider, run)
    try {
      return await run
    } finally {
      if (this.legacyPending.get(provider) === run) this.legacyPending.delete(provider)
    }
  }

  async readLegacySnapshot(provider, epoch) {
    const route = this.config.providers[provider]
    const login = LOGIN[provider]
    const args = this.legacyProbeArgs(provider)
    const applied = this.applyAccountProbe(
      provider,
      route,
      args,
      { cwd: this.config.cwd, timeoutMs: 30000, env: probeEnv() },
      route?.accountId,
    )
    const { code, stdout, stderr } = await runCapture(applied.route, applied.args, applied.options)
      .catch(() => ({ code: null, stdout: '', stderr: '' }))
    const text = `${stdout}\n${stderr}`
    const predicate = route?.signedIn ?? login?.signedIn
    const stdoutOnly = (route?.signedInStdout ?? login?.signedInStdout) === true
    const signedIn = code === 0
      && typeof predicate === 'function'
      && predicate(stdoutOnly ? stdout : text)
    const snapshot = { at: Date.now(), code, stdout, text, signedIn: !!signedIn }
    if (epoch === this.statusEpoch) this.legacySnapshots.set(provider, snapshot)
    return snapshot
  }

  async readStatusSnapshot(provider, epoch) {
    const route = this.config.providers[provider]
    const login = LOGIN[provider]
    const links = routeLinks(provider, route)
    const notInstalled = !!(this.setup && !this.setup.status(provider).installed)
    if (notInstalled) {
      return {
        at: Date.now(),
        code: null,
        stdout: '',
        text: 'CLI not installed',
        legacySignedIn: false,
        statuses: new Map(links.map((link) => [link.id, {
          signedIn: false,
          text: 'CLI not installed',
          error: this.failures.get(signInKey(provider, link.id, route)) ?? '',
        }])),
      }
    }
    const probe = PROVIDER_STATUS_PROBES[provider]
    // A route override (or a CLI with no shared probe) still runs exactly one
    // command; every link is then read from that same answer.
    const routeOverride = Array.isArray(route?.statusArgs)
      || typeof route?.signedIn === 'function'
      || route?.signedInStdout !== undefined
    const args = this.statusProbeArgs(provider)
    const applied = this.applyAccountProbe(
      provider,
      route,
      args,
      { cwd: this.config.cwd, timeoutMs: 30000, env: probeEnv() },
      route?.accountId,
    )
    const { code, stdout, stderr } = await runCapture(applied.route, applied.args, applied.options)
      .catch(() => ({ code: null, stdout: '', stderr: '' }))
    const text = `${stdout}\n${stderr}`
    const direct = !routeOverride && probe ? probe.signedProviders(stdout) : undefined
    const statuses = new Map()
    for (const link of links) {
      const linkRoute = this.routeFor(provider, link.id)
      let signedIn = false
      if (direct) {
        signedIn = code === 0 && direct.has(normalizeProviderTarget(link.provider))
        // A link may accept an alias provider id (for example xai/xai-oauth).
        if (!signedIn && code === 0 && typeof linkRoute.signedIn === 'function') {
          signedIn = linkRoute.signedIn(linkRoute.signedInStdout ? stdout : text)
        }
      } else if (code === 0 && typeof linkRoute.signedIn === 'function') {
        signedIn = linkRoute.signedIn(linkRoute.signedInStdout ? stdout : text)
      }
      statuses.set(link.id, {
        signedIn: !!signedIn,
        text: text.trim(),
        error: this.failures.get(signInKey(provider, link.id, route)) ?? '',
      })
    }
    // The CLI-level answer stays separate: no link named means "signed in if
    // any link is", with the route's own predicate as a fallback for output the
    // per-link readers cannot parse.
    const legacyPredicate = route?.signedIn ?? login?.signedIn
    const legacyStdout = (route?.signedInStdout ?? login?.signedInStdout) === true
    const legacySignedIn = code === 0 && (
      [...statuses.values()].some((entry) => entry.signedIn === true)
      || (typeof legacyPredicate === 'function' && legacyPredicate(legacyStdout ? stdout : text))
    )
    const snapshot = { at: Date.now(), code, stdout, text, legacySignedIn, statuses }
    // Only a probe that ran against the current credential store may cache.
    if (epoch === this.statusEpoch) this.statusSnapshots.set(provider, snapshot)
    return snapshot
  }

  /** Report every link from one CLI snapshot. */
  async statuses(provider) {
    const route = this.config.providers[provider]
    const links = routeLinks(provider, route)
    if (links.length === 0) return []
    const snapshot = await this.statusSnapshot(provider)
    return links.map((link) => ({
      ...(snapshot.statuses.get(link.id) ?? { signedIn: false, text: snapshot.text.trim(), error: '' }),
      link: link.id,
    }))
  }

  /** Ask the CLI itself whether it is already signed in. */
  async status(provider, linkId) {
    const { route, link } = this.routeFor(provider, linkId)
    if (this.setup && !this.setup.status(provider).installed) {
      return { signedIn: false, text: 'CLI not installed', link: link?.id, error: '' }
    }
    if (linkId === undefined) {
      // Preserve main's CLI-level answer. Most CLIs can reuse the per-link
      // snapshot, but Hermes' no-link answer is `status --full` with the
      // display-name predicate, which also sees credentials for providers that
      // have no curated link.
      const shared = sameArgv(this.statusProbeArgs(provider), this.legacyProbeArgs(provider))
      const snapshot = shared
        ? await this.statusSnapshot(provider)
        : await this.legacySnapshot(provider)
      return {
        signedIn: shared ? snapshot.legacySignedIn : snapshot.signedIn,
        text: snapshot.text.trim(),
        error: this.failures.get(signInKey(provider, linkId, route)) ?? '',
        link: link?.id,
      }
    }
    const snapshot = await this.statusSnapshot(provider)
    const entry = snapshot.statuses.get(link?.id)
      ?? { signedIn: false, text: snapshot.text.trim(), error: '' }
    return { signedIn: entry.signedIn, text: entry.text, error: entry.error, link: link?.id }
  }

  /**
   * Remove the credentials this route's CLI stored on the host. This is the
   * user-facing counterpart to start(): the CLI still owns the credential, and
   * the caller only sees the device instruction or the result.
   */
  async signOut(provider, linkId) {
    const { route, logout, logoutArgs, link } = this.routeFor(provider, linkId)
    assertLinkWritable(provider, link)
    if (typeof logout !== 'function' && !logoutArgs) {
      throw new Error(`llm-cli: no sign-out is known for provider "${provider}"${linkId ? ` link "${linkId}"` : ''}`)
    }
    const io = {
      cwd: this.config.cwd,
      runCapture: (args, options = {}) => runCapture(route, args, {
        cwd: this.config.cwd,
        timeoutMs: 30000,
        env: process.env,
        ...options,
      }),
    }
    // Sign-out is a legacy overload: it must target the CLI's own store, not
    // an implicitly selected managed account. An explicit account id may be
    // supplied later through `link.accountId`.
    const appliedIo = this.applyAccountProbe(
      provider,
      route,
      [],
      { cwd: this.config.cwd, timeoutMs: 30000, env: process.env },
      link?.accountId,
    )
    const accountIo = {
      cwd: appliedIo.options?.cwd ?? io.cwd,
      runCapture: (args, options = {}) => runCapture(appliedIo.route, args, {
        cwd: appliedIo.options?.cwd ?? this.config.cwd,
        timeoutMs: 30000,
        env: appliedIo.options?.env ?? process.env,
        ...options,
      }),
    }
    let result
    if (typeof logout === 'function') {
      // No link name means the legacy route sign-out: let the adapter clear the
      // CLI's whole credential set. A named link (even the default one) limits
      // the removal to that link's provider.
      result = await logout(route, accountIo, linkId === undefined ? undefined : link)
    } else {
      const args = typeof logoutArgs === 'function' ? logoutArgs(route, link) : logoutArgs
      if (!Array.isArray(args) || args.length === 0 || args.some((arg) => typeof arg !== 'string')) {
        throw new Error(`llm-cli: "${provider}" sign-out has no valid command`)
      }
      const completed = await accountIo.runCapture(args)
      if (completed.code !== 0) {
        const detail = stripAnsi(`${completed.stdout}\n${completed.stderr}`).trim().slice(-500)
        throw new Error(`llm-cli: "${provider}" sign-out failed (exit ${completed.code ?? 'unknown'})${detail ? `: ${detail}` : ''}`)
      }
      result = { removed: 1, output: stripAnsi(`${completed.stdout}\n${completed.stderr}`).trim().slice(-600) }
    }
    this.failures.delete(signInKey(provider, linkId, route))
    this.invalidateStatuses(provider)
    this.notifyCredentialsChanged(provider)
    const status = await this.status(provider, linkId)
    return { ...result, signedIn: status.signedIn, link: link?.id ?? linkId }
  }

  /**
   * Start a sign-in and return the device instruction as soon as the CLI
   * prints it, leaving the process waiting for the human to approve.
   */
  async start(provider, linkId, signal) {
    if (linkId && typeof linkId === 'object' && !Array.isArray(linkId)) {
      signal = linkId
      linkId = undefined
    }
    if (signal?.aborted) throw new Error('llm-cli: sign-in was aborted')
    const { route, loginArgs, note, link } = this.routeFor(provider, linkId)
    // A read-only link has no credential of its own. Refuse before ensure() so
    // a local attempt cannot install a CLI just to fail on the shared account.
    assertLinkWritable(provider, link)
    await this.setup?.ensure(provider)
    if (signal?.aborted) throw new Error('llm-cli: sign-in was aborted')
    const key = signInKey(provider, linkId, route)
    const existing = this.pending.get(key)
    if (existing) {
      const instructions = await existing.instructions
      if (signal?.aborted) throw new Error('llm-cli: sign-in was aborted')
      return { ...instructions, resumed: true }
    }
    this.failures.delete(key)
    const applied = this.applyAccountProbe(
      provider,
      route,
      loginArgs,
      { cwd: this.config.cwd, windowsHide: true, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
      link?.accountId,
    )
    const child = spawnCommand(applied.route, applied.args, applied.options)
    let text = ''
    let entry
    const collect = (chunk) => {
      text += chunk
      if (entry) {
        const info = parseDeviceInfo(text)
        entry.url = info.url
        entry.code = info.code
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)

    const done = new Promise((resolve) => {
      child.on('close', (code) => resolve({ code, text }))
      child.on('error', (error) => resolve({ code: null, text: `${text}\n${error.message}` }))
    })

    entry = { child, done, url: undefined, code: undefined, timer: undefined, key, link: link?.id, provider }
    this.pending.set(key, entry)
    const onAbort = () => this.cancel(provider, linkId)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    done.then((result) => {
      entry.result = result
      if (!entry.cancelled && result.code !== 0) this.failures.set(key, `The ${provider} sign-in failed (exit ${result.code ?? 'unknown'})`)
      clearTimeout(entry.timer)
      signal?.removeEventListener('abort', onAbort)
      if (this.pending.get(key) === entry) this.pending.delete(key)
    })
    entry.instructions = this.waitForInstructions(provider, entry, signal, note, key)
    return entry.instructions
  }

  async waitForInstructions(provider, entry, signal, note, key) {
    // Poll for the prompt rather than reading one line: the CLI may print the
    // URL and the code on separate writes.
    const deadline = Date.now() + 15000
    let partialAt = 0
    while (Date.now() < deadline && !entry.result && !entry.cancelled && !signal?.aborted) {
      if (entry.url && entry.code) break
      if (entry.url || entry.code) {
        partialAt ||= Date.now()
        if (Date.now() - partialAt >= 1000) break
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }

    if (signal?.aborted) throw new Error('llm-cli: sign-in was aborted')
    if (entry.cancelled) throw new Error('llm-cli: sign-in was canceled')
    const { url, code, result, link } = entry
    const label = link ? `${provider} ${link}` : provider
    if (result) {
      if (result.code !== 0) throw new Error(`llm-cli: "${label}" sign-in failed (exit ${result.code ?? 'unknown'})`)
      if (!url && !code) throw new Error(`llm-cli: "${label}" sign-in exited before printing a code`)
    } else {
      entry.timer = setTimeout(() => this.cancelKey(key), this.ttlMs)
      entry.timer.unref?.()
    }

    return { url, code, note, link }
  }

  /** Close one pending sign-in by its internal key. */
  cancelKey(key) {
    const entry = this.pending.get(key)
    if (!entry) return false
    entry.cancelled = true
    this.pending.delete(key)
    clearTimeout(entry.timer)
    if (entry.child.exitCode === null) killProcessTree(entry.child)
    return true
  }

  /** Close a waiting login when its caller or plugin goes away. */
  cancel(provider, linkId) {
    return this.cancelKey(signInKey(provider, linkId, this.config.providers[provider]))
  }

  /** Report whether a started sign-in finished, within a short bound. */
  async settle(provider, waitMs, linkId) {
    const route = this.config.providers[provider]
    const key = signInKey(provider, linkId, route)
    const entry = this.pending.get(key)
    if (!entry) return { pending: false, link: linkFor(provider, linkId, route)?.id }
    const result = await Promise.race([
      entry.done,
      new Promise((resolve) => setTimeout(() => resolve(undefined), waitMs)),
    ])
    if (result === undefined) return { pending: true, url: entry.url, code: entry.code, link: entry.link }
    this.pending.delete(key)
    clearTimeout(entry.timer)
    if (entry.child.exitCode === null) killProcessTree(entry.child)
    this.invalidateStatuses(provider)
    this.notifyCredentialsChanged(provider)
    const status = await this.status(provider, linkId)
    return { pending: false, signedIn: status.signedIn, output: result.text.trim().slice(0, 600), code: result.code, link: entry.link }
  }
}

/** One accumulator row, in the shape the dashboard has always consumed. */
function blankRow(key) {
  return {
    key,
    turns: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
    // Turns that reported a cost at all. A route whose CLI never reports one
    // (Codex) would otherwise show a confident $0.00.
    costTurns: 0,
    ms: 0,
    lastAt: 0,
  }
}

/** Fold one turn into a row in place. */
function bumpRow(row, entry) {
  row.turns += 1
  if (!entry.ok) row.errors += 1
  for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'ms']) {
    if (Number.isFinite(entry[field])) row[field] += entry[field]
  }
  if (Number.isFinite(entry.costUsd)) {
    row.costUsd += entry.costUsd
    row.costTurns += 1
  }
  row.lastAt = Math.max(row.lastAt, Number.isFinite(entry.at) ? entry.at : 0)
  return row
}

/**
 * Lifetime totals live beside the retained turns, not inside them. Deriving
 * them from the capped `entries` array makes every figure plateau at the
 * retention limit, so a long-lived install would under-report forever.
 */
function emptyTotals() {
  return { turns: 0, providers: {}, models: {} }
}

function addToTotals(totals, entry) {
  totals.turns += 1
  const providerKey = String(entry.provider ?? '')
  const modelKey = `${providerKey}/${entry.model}`
  totals.providers[providerKey] = bumpRow(totals.providers[providerKey] ?? blankRow(providerKey), entry)
  totals.models[modelKey] = bumpRow(totals.models[modelKey] ?? blankRow(modelKey), entry)
  return totals
}

function totalsFrom(entries) {
  const totals = emptyTotals()
  for (const entry of entries ?? []) addToTotals(totals, entry)
  return totals
}

/** Keep a persisted totals block only when it still has the expected shape. */
function readTotals(candidate) {
  if (!candidate || typeof candidate !== 'object') return null
  const providers = candidate.providers && typeof candidate.providers === 'object' ? candidate.providers : null
  const models = candidate.models && typeof candidate.models === 'object' ? candidate.models : null
  if (!providers || !models || !Number.isFinite(candidate.turns)) return null
  // Totals written before costTurns existed are ambiguous when the cost is
  // zero, which is exactly the case a dash exists for. A positive total proves
  // some turn reported a cost, so it keeps the figure it showed.
  for (const row of [...Object.values(providers), ...Object.values(models)]) {
    if (row && !Number.isFinite(row.costTurns)) row.costTurns = row.costUsd > 0 ? row.turns ?? 0 : 0
  }
  return { turns: candidate.turns, providers, models }
}

/** How long a writer waits for the lock before leaving its turn pending. */
const LOCK_WAIT_MS = 250
/** A lock older than this belonged to a process that died holding it. */
const LOCK_STALE_MS = 10000

/** Block this thread briefly. Only used to wait out another writer. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Take an exclusive lock file; returns a release function, or null on timeout. */
function acquireLedgerLock(file) {
  const lockFile = `${file}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      closeSync(openSync(lockFile, 'wx'))
      return () => {
        try {
          unlinkSync(lockFile)
        } catch {
          /* already released */
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') return null
      try {
        if (Date.now() - statSync(lockFile).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockFile)
          continue
        }
      } catch {
        /* raced with the holder, try again */
      }
      if (Date.now() >= deadline) return null
      sleepSync(10)
    }
  }
}

/** Read the ledger file, or null when it is missing or unusable. */
function readLedgerFile(file) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : []
  const totals = readTotals(parsed?.totals) ?? totalsFrom(entries)
  return { entries, totals }
}

/** Replace the ledger in one step, so a reader never sees half a write. */
function writeLedgerFile(file, payload) {
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(payload), 'utf8')
  renameSync(temporary, file)
}

/**
 * Per-route usage ledger: one record per finished CLI turn, persisted so the
 * dashboard survives a harness restart. Records carry counts and cost only,
 * never prompt or reply text.
 */
class UsageLedger {
  constructor(file, limit) {
    this.file = file
    this.limit = limit ?? 1000
    this.entries = []
    this.totals = emptyTotals()
    this.pending = []
    this.load()
  }

  load() {
    if (!this.file) return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8'))
    } catch {
      /* first run, or an unreadable ledger: start empty */
      return
    }
    if (Array.isArray(parsed?.entries)) this.entries = parsed.entries.slice(-this.limit)
    // A version 1 file has no totals block, so recover them from the turns it
    // does carry. That is the best available answer, not a lifetime figure.
    this.totals = readTotals(parsed?.totals) ?? totalsFrom(parsed?.entries)
    if (this.totals.turns < this.entries.length) this.totals.turns = this.entries.length
  }

  record(entry) {
    const stored = entry?.id ? entry : { ...entry, id: randomUUID() }
    this.entries.push(stored)
    if (this.entries.length > this.limit) this.entries = this.entries.slice(-this.limit)
    addToTotals(this.totals, stored)
    this.pending.push(stored)
    // A write that never succeeds must not grow this list without bound.
    if (this.pending.length > this.limit) this.pending = this.pending.slice(-this.limit)
    this.flush()
  }

  /**
   * Merge this process's turns into the file under a lock. Two profiles can
   * point at one usageFile, so the write never replaces the file with this
   * process's view alone. A write that cannot take the lock leaves its turn
   * pending and retries on the next one.
   */
  flush() {
    if (!this.file || this.pending.length === 0) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
    } catch {
      return
    }
    const release = acquireLedgerLock(this.file)
    if (!release) return
    try {
      const onDisk = readLedgerFile(this.file)
      const totals = onDisk?.totals ?? emptyTotals()
      const entries = [...(onDisk?.entries ?? [])]
      for (const entry of this.pending) {
        addToTotals(totals, entry)
        entries.push(entry)
      }
      const trimmed = entries.slice(-this.limit)
      writeLedgerFile(this.file, { version: 2, totals, entries: trimmed })
      this.totals = totals
      this.entries = trimmed
      this.pending = []
    } catch {
      /* keep the turn pending: the next record tries again */
    } finally {
      release()
    }
  }

  /** Lifetime totals per route and per model, plus the newest turns first. */
  summary() {
    const sortByTurns = (left, right) => right.turns - left.turns
    return {
      providers: Object.values(this.totals.providers).sort(sortByTurns),
      models: Object.values(this.totals.models).sort(sortByTurns),
      turns: this.totals.turns,
      recent: this.entries.slice(-60).reverse(),
      ledgerFile: this.file,
    }
  }
}

/** Format a token count compactly. */
function compact(value) {
  const count = Number(value) || 0
  if (count >= 1e6) return `${(count / 1e6).toFixed(2)}M`
  if (count >= 1e3) return `${(count / 1e3).toFixed(1)}K`
  return String(count)
}

/** Escape a value for HTML text and attribute positions. */
function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  )
}

/** A local-time stamp, or a dash when there is no timestamp yet. */
function stamp(at) {
  if (!at) return '—'
  return new Date(at).toLocaleString('en-GB', { hour12: false })
}

/**
 * Compare two dotted versions. Returns 1 when `a` is newer, -1 when older, and
 * 0 when they match. A pre-release suffix is ignored, so 1.2.3 and 1.2.3-beta
 * compare equal and an update is not offered for a suffix change.
 */
function compareVersions(a, b) {
  const parse = (value) =>
    String(value ?? '')
      .trim()
      .replace(/^[v=]+/i, '')
      .split('-')[0]
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0)
  const left = parse(a)
  const right = parse(b)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference > 0 ? 1 : -1
  }
  return 0
}

/** The version this copy of the plugin reports. */
let cachedVersion
function currentVersion() {
  if (cachedVersion !== undefined) return cachedVersion
  const manifest = readJsonFile(join(pluginDir(), 'package.json'))
  cachedVersion = typeof manifest?.version === 'string' ? manifest.version : '0.0.0'
  return cachedVersion
}

/** The directory this module was loaded from. */
function pluginDir() {
  return dirname(fileURLToPath(import.meta.url))
}

function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** The nearest ancestor directory that is a DSH profile. */
function findProfileDir(startDir) {
  let dir = startDir
  for (let depth = 0; depth < 10; depth += 1) {
    const manifest = readJsonFile(join(dir, 'package.json'))
    if (manifest?.dsh?.profile) return { dir, manifest }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * How this copy was installed, which decides how it can be updated. An npm
 * dependency is refreshed with the spec the profile already declares, so a fork
 * or a private mirror keeps working. A checkout, or a junction to one, is
 * refreshed with a fast-forward pull.
 */
function detectInstall(startDir = pluginDir(), cwd = process.cwd()) {
  const profile = findProfileDir(startDir) ?? findProfileDir(cwd)
  if (profile) {
    const spec = profile.manifest?.dependencies?.['dsh-llm-cli']
    if (typeof spec === 'string' && spec.length > 0) {
      return { method: 'npm', dir: profile.dir, spec, profile: profile.dir }
    }
    const linked = join(profile.dir, 'node_modules', 'dsh-llm-cli')
    let target = null
    try {
      if (lstatSync(linked).isSymbolicLink()) target = realpathSync(linked)
    } catch {
      target = null
    }
    if (target && existsSync(join(target, '.git'))) {
      return { method: 'git', dir: target, profile: profile.dir }
    }
    if (profile.dir) return { method: 'unknown', dir: profile.dir, profile: profile.dir }
  }
  if (existsSync(join(startDir, '.git'))) return { method: 'git', dir: startDir }
  return { method: 'unknown', dir: startDir }
}

/** The command that refreshes this install, or null when there is none. */
function updateCommand(install) {
  if (install?.method === 'npm' && install.spec) {
    return { bin: 'npm', args: ['install', install.spec], cwd: install.dir }
  }
  if (install?.method === 'git' && install.dir) {
    return { bin: 'git', args: ['-C', install.dir, 'pull', '--ff-only'], cwd: install.dir }
  }
  return null
}

/**
 * Pull the owner, repository and ref out of any GitHub spec a profile might
 * declare: the shorthand, a `git+https` URL, or a plain URL.
 */
function githubRepo(spec) {
  const value = String(spec ?? '').trim()
  const patterns = [
    /^(?:github:)?([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:#(.+))?$/,
    /^git\+(?:https|ssh):\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:#(.+))?$/,
    /^https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:#(.+))?$/,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(value)
    if (match) return { owner: match[1], repo: match[2], ref: match[3] }
  }
  return null
}

/**
 * npm resolves a `github:owner/repo` shorthand over SSH, which fails on a host
 * with no key even when the repository is public. npm 11 also rewrites an
 * explicit `git+https` GitHub URL to ssh, so a git URL is not a reliable second
 * attempt either. The tarball endpoint needs no git and no credentials at all.
 */
function httpsFallbackSpec(spec) {
  const found = githubRepo(spec)
  return found ? `git+https://github.com/${found.owner}/${found.repo}.git${found.ref ? `#${found.ref}` : ''}` : null
}

function tarballFallbackUrl(spec) {
  const found = githubRepo(spec)
  if (!found) return null
  return `https://github.com/${found.owner}/${found.repo}/tarball/${found.ref ?? 'HEAD'}`
}

/**
 * The install commands to try in order for a dependency install. The declared
 * spec comes first, because a fork or a private mirror must keep working.
 */
function updateAttempts(install) {
  if (install?.method !== 'npm') return [updateCommand(install)].filter(Boolean)
  const specs = [install.spec, httpsFallbackSpec(install.spec), tarballFallbackUrl(install.spec)]
  const seen = new Set()
  const attempts = []
  for (const spec of specs) {
    if (!spec || seen.has(spec)) continue
    seen.add(spec)
    attempts.push({ bin: 'npm', args: ['install', spec], cwd: install.dir })
  }
  return attempts
}

/** Run an update command to completion, keeping the tail of its output. */
function runUpdateCommand(command) {
  return new Promise((resolve) => {
    let child
    try {
      const launch = resolveWindowsShim(findOnPath(command.bin) ?? command.bin) ?? { bin: command.bin, prefix: [] }
      child = spawnCommand({ bin: launch.bin, binArgs: launch.prefix }, command.args, {
        cwd: command.cwd,
        windowsHide: true,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ ok: false, code: null, output: String(error?.message ?? error) })
      return
    }
    let output = ''
    const collect = (chunk) => {
      output = (output + chunk).slice(-MAX_DIAGNOSTIC_BYTES)
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    const timer = setTimeout(() => killProcessTree(child), UPDATE_TIMEOUT_MS)
    let settled = false
    const finish = (code, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        ok: code === 0 && !error,
        code,
        output: `${error ? `${error.message}\n` : ''}${output}`.trim().slice(-4000),
      })
    }
    waitForClose(child).then((result) => finish(result.code, result.error))
  })
}

/**
 * Checks for a newer published version and, when asked, installs it. Reading
 * the version is one GET; installing runs npm or git in the profile, which is
 * why the endpoint that does it is loopback-only and needs an action token.
 */
class UpdateManager {
  constructor(config = {}, options = {}) {
    this.config = config
    // A direct construction should not have to know the default source.
    this.source = options.source ?? config?.updateSource ?? UPDATE_SOURCE
    this.install = options.install ?? detectInstall()
    this.logger = options.logger
    this.actionToken = randomUUID()
    this.latest = null
    this.lastError = ''
    this.checkedAt = 0
    this.applying = false
    this.restartRequired = false
    this.lastResult = null
    this.pending = null
  }

  /** Ask the source for the published version, reusing a recent answer. */
  async check({ force = false } = {}) {
    if (!force && this.checkedAt > 0 && Date.now() - this.checkedAt < UPDATE_TTL_MS) return this.status()
    if (this.pending) return this.pending
    this.pending = (async () => {
      try {
        const response = await fetch(this.source, {
          signal: AbortSignal.timeout(10000),
          headers: { accept: 'application/json' },
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const manifest = await response.json()
        this.latest = typeof manifest?.version === 'string' ? manifest.version : null
        this.lastError = this.latest ? '' : 'the update source has no version field'
      } catch (error) {
        this.lastError = String(error?.message ?? error)
      } finally {
        this.checkedAt = Date.now()
        this.pending = null
      }
      return this.status()
    })()
    return this.pending
  }

  status() {
    const current = currentVersion()
    const command = updateCommand(this.install)
    const updateAvailable = Boolean(this.latest) && compareVersions(this.latest, current) > 0
    const method = this.install?.method ?? 'unknown'
    return {
      current,
      latest: this.latest,
      updateAvailable,
      checkedAt: this.checkedAt,
      source: this.source,
      error: this.lastError,
      install: {
        method,
        dir: this.install?.dir,
        detail:
          method === 'npm'
            ? `npm dependency "${this.install.spec}" in ${this.install.dir}`
            : method === 'git'
              ? `git checkout at ${this.install.dir}`
              : 'no known install path',
      },
      canApply: Boolean(command) && !this.applying,
      autoUpdate: this.config.autoUpdate,
      applying: this.applying,
      restartRequired: this.restartRequired,
      actionToken: this.actionToken,
      lastResult: this.lastResult,
      note: command
        ? `Update runs ${command.bin} ${command.args.join(' ')} in ${command.cwd}, then restart the profile to load it.`
        : method === 'unknown'
          ? 'This copy was not installed as a profile dependency or a git checkout, so update it by hand.'
          : 'No update path is available.',
    }
  }

  /** Install the newest version. Returns the command result. */
  async apply() {
    if (this.applying) return { ok: false, output: 'an update is already running' }
    const command = updateCommand(this.install)
    if (!command) {
      const output = 'this install has no known update path, so update it by hand'
      this.lastResult = { at: Date.now(), ok: false, command: '', output }
      return this.lastResult
    }
    this.applying = true
    try {
      const attempts = updateAttempts(this.install)
      let result = { ok: false, code: null, output: 'no update command is available' }
      const tried = []
      for (const attempt of attempts) {
        tried.push(`${attempt.bin} ${attempt.args.join(' ')}`)
        result = await runUpdateCommand(attempt)
        if (result.ok) break
      }
      this.restartRequired = result.ok
      // The published version may now be what is installed, so drop the cache.
      this.latest = null
      this.checkedAt = 0
      this.lastResult = {
        at: Date.now(),
        ok: result.ok,
        command: tried.join(' ; '),
        output: result.output || `exit ${result.code}`,
      }
      return this.lastResult
    } finally {
      this.applying = false
    }
  }
}

/** True when the request came from this machine. */
function isLoopbackRequest(request) {
  // A local reverse proxy is not a local user. Never grant host privileges
  // through a tunnel, even when its upstream socket is loopback.
  const headers = Object.fromEntries(Object.entries(request?.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
  if (['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'cf-connecting-ip', 'true-client-ip', 'x-real-ip'].some(key => headers[key] !== undefined)) return false
  if (headers.host !== undefined) {
    try {
      const hostname = new URL(`http://${headers.host}`).hostname.toLowerCase()
      if (hostname !== 'localhost' && hostname !== '[::1]' && !/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return false
    } catch { return false }
  }
  const raw = String(request?.socket?.remoteAddress ?? '')
  const address = raw.startsWith('::ffff:') ? raw.slice(7) : raw
  return address === '::1' || address === 'localhost' || address.startsWith('127.')
}

/** Every credential candidate a request carries, in preference order. */
function tokenCandidates(request) {
  const values = []
  const header = request?.headers?.['x-llm-cli-token']
  if (typeof header === 'string' && header.length > 0) values.push(header)
  try {
    const query = new URL(request?.url ?? '', 'http://localhost').searchParams.get('token')
    if (query) values.push(query)
  } catch {
    /* an unparseable URL carries no query credential */
  }
  for (const part of String(request?.headers?.cookie ?? '').split(';')) {
    const trimmed = part.trim()
    if (!trimmed.startsWith('llm_cli_token=')) continue
    try {
      const value = decodeURIComponent(trimmed.slice('llm_cli_token='.length))
      if (value.length > 0) values.push(value)
    } catch {
      /* a malformed cookie is skipped rather than shadowing a valid one */
    }
  }
  return values
}

/**
 * The dashboard carries cost, model names and sign-in state. This machine is
 * always allowed to read it. Anything else needs `dashboardToken`, and only a
 * token long enough to not be guessed counts as configured.
 */
function authorizeDashboard(request, token) {
  if (isLoopbackRequest(request)) return { ok: true }
  if (typeof token !== 'string' || token.length < MIN_DASHBOARD_TOKEN) {
    return {
      ok: false,
      code: 'dashboard-token-unconfigured',
      reason: `remote dashboard access needs a dashboardToken of ${MIN_DASHBOARD_TOKEN}+ characters in the plugin config`,
    }
  }
  const expected = Buffer.from(token)
  const matches = tokenCandidates(request).some((candidate) => {
    const given = Buffer.from(candidate)
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
  if (!matches) {
    return { ok: false, code: 'dashboard-token-required', reason: 'a valid dashboard token is required, as ?token=, an x-llm-cli-token header, or the llm_cli_token cookie' }
  }
  let fromQuery = false
  try {
    fromQuery = new URL(request?.url ?? '', 'http://localhost').searchParams.has('token')
  } catch {
    fromQuery = false
  }
  const header = request?.headers?.['x-llm-cli-token']
  const remember = typeof header === 'string' && header.length > 0 && request.headers['x-llm-cli-remember'] === '1'
  return {
    ok: true,
    // Keep legacy URL bootstrap working; an explicit remember survives the
    // browser session, and both forms are HTTPS-only.
    setCookie: fromQuery || remember
      ? `llm_cli_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/llm-cli${remember ? '; Max-Age=2592000; Secure' : ''}`
      : undefined,
  }
}

/** Read a small request body, from a stream or from a test's plain object. */
function readRequestBody(request, limit = 4096) {
  return new Promise((resolve) => {
    if (typeof request?.body === 'string') {
      resolve(request.body.slice(0, limit))
      return
    }
    if (typeof request?.on !== 'function') {
      resolve('')
      return
    }
    let data = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    request.on('data', (chunk) => {
      data += chunk
      // A destroyed stream may emit only `close`; resolve there as well so an
      // oversized setup/update body cannot leave the HTTP handler pending.
      if (data.length > limit) request.destroy?.()
    })
    request.on('end', () => finish(data.slice(0, limit)))
    request.on('close', () => finish(data.slice(0, limit)))
    request.on('error', () => finish(''))
  })
}

/** Parse `?refresh=off`, so an operator can stop the page reloading itself. */
function autoRefreshFromUrl(url) {
  try {
    const value = new URL(url ?? '', 'http://localhost').searchParams.get('refresh')
    return !(value !== null && /^(0|off|false|no|paused)$/i.test(value))
  } catch {
    return true
  }
}

/** Parse the dashboard's trailing-window query parameter (`?days=7`, `?hours=5`). */
function windowDaysFromUrl(url) {
  try {
    const params = new URL(url ?? '', 'http://localhost').searchParams
    const hours = params.get('hours')
    if (hours !== null && hours !== '') {
      const value = Number(hours)
      if (Number.isFinite(value) && value > 0) return value / 24
    }
    const value = params.get('days')
    if (value === null || value === '') return 7
    if (/^(all|0|off|lifetime)$/i.test(value)) return 0
    const days = Number(value)
    return Number.isFinite(days) && days > 0 ? Math.min(days, 3650) : 7
  } catch {
    return 7
  }
}

function forceUsageFromUrl(url) {
  try { return new URL(url ?? '', 'http://localhost').searchParams.get('force') === '1' } catch { return false }
}

/** A short human label for a trailing window measured in (possibly fractional) days. */
function windowLabelFor(days) {
  if (!(days > 0)) return 'lifetime'
  if (days < 1) return `last ${Math.round(days * 24)}h`
  return `last ${days} day${days === 1 ? '' : 's'}`
}

/**
 * Remove host-only detail before a non-loopback reader sees the payload: the
 * ledger path and each route's binary path are deployment internals.
 */
function withoutHostPaths(payload, local) {
  if (local) return payload
  const { ledgerFile, ...rest } = payload
  const cliUsage = payload.cliUsage && typeof payload.cliUsage === 'object'
    ? Object.fromEntries(Object.entries(payload.cliUsage).map(([key, value]) => [
      key,
      value && typeof value === 'object' ? (({ dir, ...detail }) => detail)(value) : value,
    ]))
    : payload.cliUsage
  return {
    ...rest,
    cliUsage,
    routes: (payload.routes ?? []).map(({ bin, ...route }) => route),
  }
}

/**
 * The dashboard payload: recorded usage plus, per route, the identity, the
 * sign-in state and the per-model limits the CLI itself publishes.
 */
async function describeRoutes(adapter, ledger, days = 0, { force = false } = {}) {
  if (force) adapter.invalidateCaches()
  const summary = ledger.summary()
  // Route facts (sign-in/models) and CLI usage (quota/stats) are independent.
  // Running them together keeps first paint behind the slower group, not the
  // sum of both. A CLI-usage failure still leaves the ledger view renderable.
  const usagePromise = adapter.cliUsage(days).catch(() => null)
  const [routes, probedUsage] = await Promise.all([
    // The Grok link's derived weekly budget comes from `cliUsage`; pass the
    // in-flight probe so route facts can wait for it before caching "unknown".
    adapter.routeFacts({ plansReady: usagePromise }),
    usagePromise,
  ])
  const cliUsage = probedUsage ?? { grok: null, opencode: null, codex: null, omp: null, hermes: null, plans: {}, windowDays: 0 }
  return {
    ...summary,
    // The CLI snapshot is cached for up to a minute. Reuse its timestamp so
    // the same underlying data serializes to the same bytes (and ETag) until
    // that snapshot is actually rebuilt.
    generatedAt: cliUsage.generatedAt ?? Date.now(),
    totalCostUsd: summary.providers.reduce((sum, row) => sum + row.costUsd, 0),
    cliUsage,
    plans: cliUsage.plans ?? {},
    windowDays: cliUsage.windowDays ?? 0,
    windowLabel: cliUsage.windowLabel ?? '',
    routes,
    limitsNotice:
      'A CLI-backed route reports only what its CLI publishes. The Grok CLI persists per-session token and cost accounting locally (read here for its own totals) and caches per-model context limits, but it exposes no subscription quota, no remaining-request count and no reset time, so any "plan" gauge is your own configured budget. The OpenCode CLI publishes usage through `opencode stats` and model limits through `opencode api GET /api/model`; unavailable model limits use the labelled harness default. The omp CLI publishes its chat catalog, per-request session accounting and provider usage windows, which are shown as reported quotas. The Hermes CLI reports token and estimated-cost totals through `hermes insights` over trailing whole-day windows (a 5-hour dashboard reads a trailing 1\u00d724h window, so the card labels the real scope) and account windows through `hermes usage --json`; per-day and per-request history is unavailable. Token counts and cost under "this harness" are measured from this harness\u2019s own turns.',
  }
}

/** A tiny server-rendered vertical bar chart (SVG) for the standalone page. */
function barChartSvg(points, { color = '#6fb3ff', width = 720, height = 150, format = (value) => String(value) } = {}) {
  if (!Array.isArray(points) || points.length === 0) return ''
  const padX = 6
  const padTop = 10
  const padBottom = 22
  const max = Math.max(1, ...points.map((point) => point.value || 0))
  const gap = 4
  const barWidth = Math.max(2, (width - padX * 2 - gap * (points.length - 1)) / points.length)
  const plotHeight = height - padTop - padBottom
  const bars = points
    .map((point, index) => {
      const value = point.value || 0
      const barHeight = Math.round(plotHeight * (value / max))
      const x = padX + index * (barWidth + gap)
      const y = padTop + (plotHeight - barHeight)
      return `<rect x="${x.toFixed(1)}" y="${y}" width="${barWidth.toFixed(1)}" height="${barHeight}" rx="2" fill="${color}"><title>${escapeHtml(point.label)}: ${escapeHtml(format(value))}</title></rect>`
    })
    .join('')
  const every = Math.max(1, Math.ceil(points.length / 14))
  const labels = points
    .map((point, index) =>
      index % every === 0
        ? `<text x="${(padX + index * (barWidth + gap) + barWidth / 2).toFixed(1)}" y="${height - 6}" text-anchor="middle" font-size="9" fill="#7d8694">${escapeHtml(point.short ?? point.label)}</text>`
        : '',
    )
    .join('')
  return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" preserveAspectRatio="none" role="img">${bars}${labels}</svg>`
}

/** A horizontal used/budget bar with a colour that reacts to pressure. */
function gaugeHtml(percent, label) {
  const clamped = Math.max(0, Math.min(1, Number(percent) || 0))
  const tone = clamped >= 0.9 ? '#ff8a8a' : clamped >= 0.7 ? '#ffcf6b' : '#7ee0a0'
  return `<div class="gauge"><div class="gauge-fill" style="width:${(clamped * 100).toFixed(1)}%;background:${tone}"></div></div><div class="gauge-label">${escapeHtml(label)}</div>`
}

let dashboardAssets
function contentHash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/**
 * The dashboard bundle and stylesheet as content-addressed static assets. The
 * hashed names make a year-long immutable cache safe: a new build gets a new
 * URL, so a browser can never pair new HTML with an old script.
 */
function readDashboardAssets() {
  if (!dashboardAssets) {
    const css = readFileSync(new URL('./dist/dashboard.css', import.meta.url), 'utf8')
    const script = readFileSync(new URL('./dist/standalone.js', import.meta.url), 'utf8')
    const cssHash = contentHash(css)
    const scriptHash = contentHash(script)
    dashboardAssets = {
      css: {
        path: `/llm-cli/assets/dashboard-${cssHash}.css`,
        body: css,
        type: 'text/css; charset=utf-8',
        etag: `"${cssHash}"`,
      },
      script: {
        path: `/llm-cli/assets/standalone-${scriptHash}.js`,
        body: script,
        type: 'text/javascript; charset=utf-8',
        etag: `"${scriptHash}"`,
      },
    }
  }
  return dashboardAssets
}

const ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable'

/** An If-None-Match check using the weak comparison RFC 9110 requires here. */
function ifNoneMatchMatches(header, etag) {
  if (typeof header !== 'string' || header.length === 0) return false
  const bare = String(etag).replace(/^W\//, '')
  return header.split(',').some((part) => {
    const candidate = part.trim()
    return candidate === '*' || candidate.replace(/^W\//, '') === bare
  })
}

function serveDashboardAsset(request, response, asset) {
  const headers = { etag: asset.etag, 'cache-control': ASSET_CACHE_CONTROL }
  if (ifNoneMatchMatches(request?.headers?.['if-none-match'], asset.etag)) {
    response.writeHead(304, headers)
    response.end()
    return
  }
  response.writeHead(200, {
    ...headers,
    'content-type': asset.type,
    'content-length': Buffer.byteLength(asset.body),
  })
  response.end(String(request?.method ?? 'GET').toUpperCase() === 'HEAD' ? undefined : asset.body)
}

/** The self-contained usage dashboard page, with a shared React view and HTML fallback. */
function renderUsageHtml(summary, generatedAt, routes, notice, cliUsage, plans, options = {}) {
  const assets = readDashboardAssets()
  const dashboardPayload = JSON.stringify({ ...summary, generatedAt, routes, limitsNotice: notice, cliUsage, plans, windowDays: cliUsage?.windowDays ?? 0 })
    .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  const row = (cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`
  const autoRefresh = options.autoRefresh !== false
  const providerRows = summary.providers
    .map((item) =>
      row([
        `<strong>${escapeHtml(item.key)}</strong>`,
        item.turns,
        compact(item.inputTokens),
        compact(item.outputTokens),
        compact(item.cacheReadTokens),
        `$${item.costUsd.toFixed(4)}`,
        `${(item.ms / item.turns / 1000).toFixed(1)}s`,
        item.errors || '',
        stamp(item.lastAt),
      ]),
    )
    .join('')
  const modelRows = summary.models
    .map((item) =>
      row([
        escapeHtml(item.key),
        item.turns,
        compact(item.inputTokens),
        compact(item.outputTokens),
        `$${item.costUsd.toFixed(4)}`,
        `${(item.ms / item.turns / 1000).toFixed(1)}s`,
      ]),
    )
    .join('')
  const recentRows = summary.recent
    .map((entry) =>
      row([
        stamp(entry.at),
        escapeHtml(entry.provider),
        escapeHtml(entry.model),
        Number.isFinite(entry.inputTokens) ? compact(entry.inputTokens) : '—',
        Number.isFinite(entry.outputTokens) ? compact(entry.outputTokens) : '—',
        Number.isFinite(entry.costUsd) ? `$${entry.costUsd.toFixed(4)}` : '—',
        Number.isFinite(entry.firstTextMs) ? `${(entry.firstTextMs / 1000).toFixed(2)}s` : '—',
        `${((entry.ms ?? 0) / 1000).toFixed(2)}s`,
        entry.ok ? '<span class="ok">ok</span>' : `<span class="bad">${escapeHtml(entry.error ?? 'failed')}</span>`,
      ]),
    )
  const limitRows = (routes ?? [])
    .flatMap((route) =>
      route.models.map((model) =>
        row([
          `<strong>${escapeHtml(route.displayName)}</strong>`,
          escapeHtml(model.id),
          model.contextWindow ? compact(model.contextWindow) : '\u2014',
          model.providerContextWindow ? compact(model.providerContextWindow) : '\u2014',
          model.maxOutputTokens ? compact(model.maxOutputTokens) : '\u2014',
          escapeHtml(model.source ?? ''),
        ]),
      ),
    )
    .join('')
  const routeCards = (routes ?? [])
    .map(
      (route) =>
        `<div class="card"><div class="k">${escapeHtml(route.displayName)}</div><div class="v">${route.usage.turns} turns</div><div class="k">${route.usage.costTurns === 0 ? '\u2014' : `$${route.usage.costUsd.toFixed(4)}`} \u00b7 ${compact(route.usage.inputTokens)} in / ${compact(route.usage.outputTokens)} out<br>${
          route.signedIn === null ? 'sign-in unknown' : route.signedIn ? 'signed in' : 'not signed in'
        }</div></div>`,
    )
    .join('')
  const grokCli = cliUsage?.grok
  const opencodeCli = cliUsage?.opencode
  const codexCli = cliUsage?.codex
  const ompCli = cliUsage?.omp
  const hermesCli = cliUsage?.hermes
  const cliCards = []
  // A CLI that could not answer, or that never reports a figure, gets a dash.
  // Printing 0 claims a measurement the CLI never made.
  const dash = '\u2014'
  if (grokCli?.available !== undefined) {
    const grokCostKnown = grokCli.capabilities?.cost === true
    cliCards.push(
      `<div class="card"><div class="k">Grok CLI tokens</div><div class="v">${grokCli.available ? compact(grokCli.totalTokens) : dash}</div><div class="k">${
        grokCli.available
          ? `${grokCli.sessionCount} sessions \u00b7 ${compact(grokCli.inputTokens)} in / ${compact(grokCli.outputTokens)} out`
          : escapeHtml(grokCli.note ?? 'unavailable')
      }</div></div>` +
        `<div class="card"><div class="k">Grok CLI cost</div><div class="v">${grokCli.available && grokCostKnown ? `$${(grokCli.costUsd ?? 0).toFixed(2)}` : dash}</div><div class="k">${
          grokCli.available && grokCostKnown
            ? 'from grok session usage'
            : escapeHtml(grokCli.capabilities?.costReason ?? grokCli.note ?? 'unavailable')
        }</div></div>`,
    )
  }
  if (codexCli?.available !== undefined) {
    cliCards.push(
      `<div class="card"><div class="k">Codex CLI tokens</div><div class="v">${codexCli.available ? compact(codexCli.totalTokens) : dash}</div><div class="k">${
        codexCli.available
          ? `${codexCli.sessionCount} sessions \u00b7 ${compact(codexCli.inputTokens)} in / ${compact(codexCli.outputTokens)} out`
          : escapeHtml(codexCli.note ?? 'unavailable')
      }</div></div>` +
        `<div class="card"><div class="k">Codex cost</div><div class="v">${dash}</div><div class="k">${escapeHtml(
          codexCli.capabilities?.costReason ?? 'the Codex CLI reports no cost',
        )}</div></div>`,
    )
  }
  if (ompCli?.available !== undefined) {
    const ompCostKnown = ompCli.capabilities?.cost === true
    cliCards.push(
      `<div class="card"><div class="k">OMP CLI tokens</div><div class="v">${ompCli.available ? compact(ompCli.totalTokens) : dash}</div><div class="k">${
        ompCli.available
          ? `${ompCli.sessionCount} sessions \u00b7 ${compact(ompCli.inputTokens)} in / ${compact(ompCli.outputTokens)} out`
          : escapeHtml(ompCli.note ?? 'unavailable')
      }</div></div>` +
        `<div class="card"><div class="k">OMP CLI cost</div><div class="v">${ompCli.available && ompCostKnown ? `$${(ompCli.costUsd ?? 0).toFixed(2)}` : dash}</div><div class="k">${
          ompCli.available && ompCostKnown
            ? 'from omp session usage'
            : escapeHtml(ompCli.capabilities?.costReason ?? ompCli.note ?? 'unavailable')
        }</div></div>`,
    )
  }
  if (hermesCli?.available !== undefined) {
    const costKnown = hermesCli.capabilities?.cost === true
    // A bounded estimate renders as a bound, an unmeasured cost as a dash,
    // and an estimate over unpriced sessions as the lower bound it is.
    const hermesCost = (() => {
      if (!hermesCli.available || !costKnown) return dash
      const unpriced = hermesCli.costUnknownSessions > 0 ? ` \u00b7 ${hermesCli.costUnknownSessions} unpriced` : ''
      if (hermesCli.costUpperBoundUsd !== undefined) {
        return `${hermesCli.costUpperBoundUsd < 0.01 ? '< $0.01' : `< $${hermesCli.costUpperBoundUsd.toFixed(2)}`}${unpriced}`
      }
      const amount = `$${(hermesCli.costUsd ?? 0).toFixed(2)}`
      if (hermesCli.costPartial) return `\u2265 ${amount}${unpriced}`
      return (hermesCli.costUsd ?? 0) > 0 && (hermesCli.costUsd ?? 0) < 0.01 ? '< $0.01' : amount
    })()
    cliCards.push(
      `<div class="card"><div class="k">Hermes CLI tokens</div><div class="v">${hermesCli.available ? compact(hermesCli.totalTokens) : dash}</div><div class="k">${
        hermesCli.available
          ? `${hermesCli.sessionCount} sessions \u00b7 ${compact(hermesCli.inputTokens)} in / ${compact(hermesCli.outputTokens)} out \u00b7 ${escapeHtml(hermesCli.scopeLabel ?? 'trailing window')}`
          : escapeHtml(hermesCli.note ?? 'unavailable')
      }</div></div>` +
        `<div class="card"><div class="k">Hermes estimated cost</div><div class="v">${hermesCost}</div><div class="k">${
          hermesCli.available && costKnown
            ? 'from hermes insights'
            : escapeHtml(hermesCli.capabilities?.costReason ?? hermesCli.note ?? 'unavailable')
        }</div></div>`,
    )
  }
  if (opencodeCli?.available !== undefined) {
    cliCards.push(
      `<div class="card"><div class="k">OpenCode CLI tokens</div><div class="v">${opencodeCli.available ? compact(opencodeCli.totalTokens) : dash}</div><div class="k">${
        opencodeCli.available
          ? `${opencodeCli.sessions ?? 0} sessions \u00b7 ${compact(opencodeCli.prompts ?? 0)} prompts`
          : escapeHtml(opencodeCli.note ?? 'unavailable')
      }</div></div>` +
        `<div class="card"><div class="k">OpenCode CLI cost</div><div class="v">${opencodeCli.available ? `$${(opencodeCli.costUsd ?? 0).toFixed(2)}` : dash}</div><div class="k">${
          opencodeCli.available ? `${opencodeCli.steps ?? 0} steps` : escapeHtml(opencodeCli.note ?? 'unavailable')
        }</div></div>`,
    )
  }
  const planCards = []
  if (plans?.grok) {
    planCards.push(
      `<div class="card"><div class="k">Grok plan (cost)</div><div class="v">$${plans.grok.usedUsd.toFixed(2)} / $${plans.grok.budgetUsd.toFixed(2)}</div>${gaugeHtml(plans.grok.percent, `${(plans.grok.percent * 100).toFixed(1)}% used · resets day ${plans.grok.resetDay}`)}</div>`,
    )
  }
  if (plans?.grokWeekly) {
    planCards.push(
      `<div class="card"><div class="k">Grok weekly premium limit</div><div class="v">${(plans.grokWeekly.usedPercent ?? 0).toFixed(0)}% used</div>${gaugeHtml((plans.grokWeekly.usedPercent ?? 0) / 100, `resets ${stamp(plans.grokWeekly.resetsAt)}`)}</div>`,
    )
  }
  const codexLimits = codexCli?.limits ?? {}
  for (const [title, minutes, limit, key] of [
    ['Codex 5-hour limit', codexLimits.primary?.windowMinutes ?? 300, codexLimits.primary, 'primary'],
    ['Codex weekly limit', codexLimits.secondary?.windowMinutes ?? 10080, codexLimits.secondary, 'secondary'],
  ]) {
    if (limit) {
      planCards.push(
        `<div class="card"><div class="k">${title} (reported by the CLI)</div><div class="v">${(limit.usedPercent ?? 0).toFixed(0)}% ${codexCli?.limitsSource === 'live' ? 'used' : 'recorded'}</div>${gaugeHtml((limit.usedPercent ?? 0) / 100, `${minutes >= 1440 ? `${Math.round(minutes / 1440)}d` : `${Math.round(minutes / 60)}h`} window · resets ${stamp(limit.resetsAt)}`)}<div class="k">${codexCli?.limitsSource === 'live' ? 'Live quota checked:' : 'Recorded snapshot:'} ${escapeHtml(stamp(codexCli?.limitsObservedAt?.[key]))}${codexCli?.limitsStale?.[key] ? ' (stale)' : ''}. ${codexCli?.limitsSource === 'live' ? 'Refresh queries Codex account quota.' : 'Live quota unavailable; showing the recorded CLI snapshot.'}</div></div>`,
      )
    }
  }
  if (plans?.opencode) {
    const tokenPlan = plans.opencode.metric === 'tokens'
    const used = tokenPlan ? compact(plans.opencode.usedTokens) : `$${plans.opencode.usedUsd.toFixed(2)}`
    const budget = tokenPlan ? compact(plans.opencode.budgetTokens) : `$${plans.opencode.budgetUsd.toFixed(2)}`
    planCards.push(
      `<div class="card"><div class="k">OpenCode plan (${plans.opencode.metric})</div><div class="v">${used} / ${budget}</div>${gaugeHtml(plans.opencode.percent, `${(plans.opencode.percent * 100).toFixed(1)}% used \u00b7 last ${plans.opencode.periodDays}d`)}</div>`,
    )
  }
  if (plans?.omp) {
    const tokenPlan = plans.omp.metric === 'tokens'
    const used = tokenPlan ? compact(plans.omp.usedTokens) : `$${plans.omp.usedUsd.toFixed(2)}`
    const budget = tokenPlan ? compact(plans.omp.budgetTokens) : `$${plans.omp.budgetUsd.toFixed(2)}`
    planCards.push(
      `<div class="card"><div class="k">OMP plan (${plans.omp.metric})</div><div class="v">${used} / ${budget}</div>${gaugeHtml(plans.omp.percent, `${(plans.omp.percent * 100).toFixed(1)}% used \u00b7 resets day ${plans.omp.resetDay}`)}</div>`,
    )
  }
  for (const report of ompCli?.quotas ?? []) {
    for (const limit of report.limits ?? []) {
      const known = Number.isFinite(limit.usedPercent)
      planCards.push(
        `<div class="card"><div class="k">${escapeHtml(report.provider)} \u00b7 ${escapeHtml(limit.label)} (reported by omp)</div><div class="v">${known ? `${Math.round(limit.usedPercent)}% used` : 'Usage not reported'}</div>${
          known
            ? gaugeHtml(limit.usedPercent / 100, `resets ${stamp(limit.resetsAt)}${report.plan ? ` \u00b7 ${escapeHtml(report.plan)}` : ''} \u00b7 account ${escapeHtml(report.account)}`)
            : `<div class="k">The provider reported no usage percentage. ${escapeHtml(report.plan ? `${report.plan} \u00b7 ` : '')}account ${escapeHtml(report.account)}</div>`
        }</div>`,
      )
    }
  }
  for (const report of hermesCli?.quotas ?? []) {
    if ((report.limits ?? []).length === 0 && report.unavailableReason) {
      // The account has limits but the CLI could not read them; a silent
      // nothing would read as "no limits".
      planCards.push(
        `<div class="card"><div class="k">${escapeHtml(report.provider)} \u00b7 account limits (reported by Hermes)</div><div class="v">${dash}</div><div class="k">The provider reported no usage windows. ${escapeHtml(report.unavailableReason)}${report.plan ? ` Plan: ${escapeHtml(report.plan)}.` : ''}</div></div>`,
      )
    }
    for (const limit of report.limits ?? []) {
      const known = Number.isFinite(limit.usedPercent)
      planCards.push(
        `<div class="card"><div class="k">${escapeHtml(report.provider)} \u00b7 ${escapeHtml(limit.label)} (reported by Hermes)</div><div class="v">${known ? `${Math.round(limit.usedPercent)}% used` : 'Usage not reported'}</div>${
          known
            ? gaugeHtml(limit.usedPercent / 100, `resets ${stamp(limit.resetsAt)}${report.plan ? ` \u00b7 ${escapeHtml(report.plan)}` : ''}${report.account ? ` \u00b7 account ${escapeHtml(report.account)}` : ''}`)
            : `<div class="k">The provider reported no usage percentage.${report.plan ? ` ${escapeHtml(report.plan)}.` : ''}${report.account ? ` Account ${escapeHtml(report.account)}.` : ''}</div>`
        }</div>`,
      )
    }
  }
  const grokDaily = (grokCli?.daily ?? []).slice(-30)
  const grokChart = grokDaily.length
    ? `<h2>Grok daily tokens (CLI)</h2><div class="chart">${barChartSvg(
        grokDaily.map((day) => ({ label: day.date, short: day.date.slice(5), value: day.totalTokens })),
        { format: compact },
      )}</div>`
    : ''
  const opencodeDaily = (opencodeCli?.daily ?? []).slice(-30)
  const opencodeChart = opencodeDaily.length
    ? `<h2>OpenCode daily steps (CLI)</h2><div class="chart">${barChartSvg(
        opencodeDaily.map((day) => ({ label: day.date, short: day.date.slice(5), value: day.steps })),
        { color: '#7ee0a0' },
      )}</div>`
    : ''
  const codexDaily = (codexCli?.daily ?? []).slice(-30)
  const codexChart = codexDaily.length
    ? `<h2>Codex daily tokens (CLI)</h2><div class="chart">${barChartSvg(
        codexDaily.map((day) => ({ label: day.date, short: day.date.slice(5), value: day.totalTokens })),
        { format: compact },
      )}</div>`
    : ''
  const ompDaily = (ompCli?.daily ?? []).slice(-30)
  const ompChart = ompDaily.length
    ? `<h2>OMP daily tokens (CLI)</h2><div class="chart">${barChartSvg(
        ompDaily.map((day) => ({ label: day.date, short: day.date.slice(5), value: day.totalTokens })),
        { color: '#c7a0ff', format: compact },
      )}</div>`
    : ''
  const grokModelRows = (grokCli?.models ?? [])
    .map((model) =>
      row([
        escapeHtml(model.id),
        model.turns || model.modelCalls || '',
        compact(model.inputTokens),
        compact(model.outputTokens),
        compact(model.cacheReadTokens),
        compact(model.totalTokens),
        // The same cost-known rule as the Grok cost card: a cost the CLI did
        // not report is a dash, never a confident $0.0000.
        grokCli?.capabilities?.cost === true && Number.isFinite(model.costUsd) ? `$${model.costUsd.toFixed(4)}` : dash,
      ]),
    )
    .join('')
  const opencodeModelRows = (opencodeCli?.models ?? [])
    .map((model) =>
      row([
        escapeHtml(model.id),
        model.steps || '',
        compact(model.inputTokens),
        compact(model.outputTokens),
        compact(model.cacheReadTokens),
        compact(model.totalTokens),
        `$${(model.costUsd ?? 0).toFixed(4)}`,
      ]),
    )
    .join('')
  const codexModelRows = (codexCli?.models ?? [])
    .map((model) =>
      row([
        escapeHtml(model.id),
        model.turns || '',
        compact(model.inputTokens),
        compact(model.outputTokens),
        compact(model.cacheReadTokens),
        compact(model.totalTokens),
        codexCli?.capabilities?.cost === false ? dash : `$${(model.costUsd ?? 0).toFixed(4)}`,
      ]),
    )
    .join('')
  const ompModelRows = (ompCli?.models ?? [])
    .map((model) =>
      row([
        escapeHtml(model.id),
        model.turns || '',
        compact(model.inputTokens),
        compact(model.outputTokens),
        compact(model.cacheReadTokens),
        compact(model.totalTokens),
        ompCli?.capabilities?.cost === true ? `$${(model.costUsd ?? 0).toFixed(4)}` : dash,
      ]),
    )
    .join('')
  // Hermes only reports per-model session counts and token totals, so the
  // unsplitted columns stay dashes instead of fabricated zeros.
  const hermesModelRows = (hermesCli?.models ?? [])
    .map((model) =>
      row([
        escapeHtml(model.id),
        model.sessions ?? '',
        dash,
        dash,
        dash,
        compact(model.totalTokens),
        dash,
      ]),
    )
    .join('')
  // The unit column is "Steps" only for OpenCode; Grok and Codex count turns.
  const cliModelTable = (heading, rowsHtml, emptyNote, unit = 'Steps') =>
    `<h2>${heading}</h2><div class="wrap"><table><thead><tr><th>Model</th><th>${unit}</th><th>In</th><th>Out</th><th>Cache read</th><th>Total</th><th>Cost</th></tr></thead><tbody>${rowsHtml || `<tr><td colspan="7">${emptyNote}</td></tr>`}</tbody></table></div>`
  const cliSections =
    (cliCards.length || planCards.length) > 0
      ? `<h2>CLI-recorded usage</h2><div class="cards">${cliCards.join('')}</div>${
          planCards.length ? `<h2>Usage plans and subscription limits</h2><div class="cards">${planCards.join('')}</div>` : ''
        }${grokChart}${codexChart}${ompChart}${opencodeChart}${
          grokModelRows || opencodeModelRows || codexModelRows || ompModelRows || hermesModelRows
            ? `<div class="cli-models">${
                grokModelRows ? cliModelTable('Grok usage by model', grokModelRows, 'No grok model usage recorded.', 'Turns') : ''
              }${
                codexModelRows ? cliModelTable('Codex usage by model', codexModelRows, 'No codex model usage recorded.', 'Turns') : ''
              }${
                ompModelRows ? cliModelTable('OMP usage by model', ompModelRows, 'No OMP model usage recorded.', 'Turns') : ''
              }${
                hermesModelRows ? cliModelTable('Hermes usage by model', hermesModelRows, 'No Hermes model usage recorded.', 'Sessions') : ''
              }${
                opencodeModelRows
                  ? cliModelTable('OpenCode usage by model', opencodeModelRows, 'No OpenCode model usage recorded.')
                  : ''
              }</div>`
            : ''
        }`
      : ''
  const update = options.update
  const updateSection = update
    ? `<h2>Updates</h2>
<div class="card" style="max-width:900px">
  <div class="k">This copy is <strong>${escapeHtml(update.current)}</strong>${
    update.latest ? ` · newest published is <strong>${escapeHtml(update.latest)}</strong>` : ''
  } · ${update.checkedAt ? `checked ${escapeHtml(stamp(update.checkedAt))}` : 'not checked yet'}</div>
  <div class="k" style="margin-top:6px">${escapeHtml(update.error ? `check failed: ${update.error}` : update.note)}</div>
  <div class="k" style="margin-top:6px">installed as ${escapeHtml(update.install?.detail ?? 'unknown')} · auto-update: ${escapeHtml(
    update.autoUpdate || 'off',
  )}</div>
  <div style="margin-top:10px;display:flex;gap:12px;align-items:center;flex-wrap:wrap">
    <a href="/llm-cli/usage?check=1" style="color:#6fb3ff">check for updates</a>
    ${
      update.actionToken && update.canApply && update.updateAvailable
        ? `<form method="post" action="/llm-cli/update" style="display:inline"><input type="hidden" name="token" value="${escapeHtml(
            update.actionToken,
          )}"><button type="submit" class="btn">Update now</button></form>`
        : ''
    }
  </div>
  ${update.restartRequired ? '<div class="k" style="margin-top:6px">Restart the profile to load the new version.</div>' : ''}
  ${
    update.lastResult
      ? `<div class="k" style="margin-top:6px">last run ${escapeHtml(stamp(update.lastResult.at))}: ${
          update.lastResult.ok ? 'ok' : 'failed'
        } · <code>${escapeHtml(update.lastResult.command || 'no command')}</code></div><pre class="log">${escapeHtml(
          update.lastResult.output,
        )}</pre>`
      : ''
  }
</div>`
    : ''
  const windowDaysShown = cliUsage?.windowDays ?? 0
  const windowLabel = cliUsage?.windowLabel ?? windowLabelFor(windowDaysShown)
  const windowLink = (query, text) =>
    `<a href="/llm-cli/usage?${query}" style="color:#6fb3ff">${text}</a>`
  // The page used to reload every 20 seconds from a meta tag, which threw the
  // reader back to the top. The script below keeps the scroll position, and
  // this link turns the reload off entirely.
  const refreshLink = autoRefresh
    ? windowLink(`days=${windowDaysShown || 'all'}&refresh=off`, 'pause auto-refresh')
    : windowLink(`days=${windowDaysShown || 'all'}&refresh=on`, 'resume auto-refresh')
  const windowLinks = [
    windowLink('hours=5', '5h'),
    windowLink('hours=7', '7h'),
    windowLink('hours=24', '24h'),
    windowLink('days=7', '7d'),
    windowLink('days=30', '30d'),
    windowLink('days=90', '90d'),
    windowLink('days=all', 'all'),
  ].join(' \u00b7 ')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CLI provider usage</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: #0f1115; color: #e6e8eb;
    font: 14px/1.5 ui-sans-serif, system-ui, "Segoe UI", sans-serif; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 28px 0 8px; color: #9aa4b2; font-weight: 600; }
  .sub { color: #7d8694; font-size: 12px; margin-bottom: 18px; }
  .cards { display: flex; flex-wrap: wrap; gap: 12px; }
  .card { background: #171a21; border: 1px solid #232833; border-radius: 10px; padding: 12px 16px; min-width: 150px; }
  .card .k { color: #7d8694; font-size: 12px; }
  .card .v { font-size: 22px; font-weight: 650; margin-top: 2px; }
  table { width: 100%; border-collapse: collapse; background: #171a21; border: 1px solid #232833; border-radius: 10px; overflow: hidden; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #232833; white-space: nowrap; }
  th { color: #8b95a3; font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
  tr:last-child td { border-bottom: none; }
  .bad { color: #ff8a8a; }
  .ok { color: #7ee0a0; }
  .wrap { overflow-x: auto; }
  footer { color: #5c6570; font-size: 12px; margin-top: 24px; }
  .note { color: #8b95a3; font-size: 12px; max-width: 900px; margin: 10px 0 0; }
  .gauge { height: 8px; border-radius: 999px; background: #232833; overflow: hidden; margin-top: 8px; }
  .gauge-fill { height: 100%; border-radius: 999px; }
  .gauge-label { color: #7d8694; font-size: 11px; margin-top: 4px; }
  .chart { background: #171a21; border: 1px solid #232833; border-radius: 10px; padding: 8px 6px 2px; }
  .cli-models h2 { margin-top: 20px; }
  code { background: #171a21; border: 1px solid #232833; border-radius: 6px; padding: 1px 5px; }
  .btn { font: inherit; font-size: 12px; padding: 4px 12px; border-radius: 7px; border: 1px solid #2a3140; background: #1b202a; color: inherit; cursor: pointer; }
  .log { background: #12151c; border: 1px solid #232833; border-radius: 8px; padding: 8px; font-size: 11px; max-height: 200px; overflow: auto; white-space: pre-wrap; }
</style>
<link rel="stylesheet" href="${assets.css.path}">
<style>
  :root { color-scheme: light dark; }
  body { background: light-dark(#fafafa,#111); color: light-dark(#202124,#ededed); max-width: 1328px; margin: auto; padding: 28px 32px; }
  .du-static-management { margin-top: 24px; border-top: 1px solid light-dark(#e5e5e8,#323234); padding-top: 16px; }
  .du-static-management > summary { cursor: pointer; font-size: 13px; color: light-dark(#686b73,#a0a0a6); }
  .du-static-management :is(.card,.chart,table,code,.log) { background: light-dark(#fff,#171717); border-color: light-dark(#e5e5e8,#323234); color: inherit; box-shadow: none; }
  .du-static-management :is(h2,.k,.sub,.note,footer,th,.gauge-label) { color: light-dark(#686b73,#a0a0a6); }
  .du-static-management th { text-transform: none; letter-spacing: normal; }
  .du-static-management h2 { font-size: 14px; }
  @media(max-width:600px) { body { padding: 16px; } }
</style>
</head>
<body>
<div id="du-root" class="dsh-dashboard"></div>
<details class="du-static-management" open><summary>Host management &amp; retained records</summary>
<h1>CLI provider usage</h1>
<div class="sub">OpenCode, Grok, Codex, OMP and Hermes CLI usage · ${windowLabel}${opencodeCli?.available && opencodeCli.scopeDays > 0 && opencodeCli.scopeDays > windowDaysShown ? ` (opencode covers ${opencodeCli.scopeDays}d, whole days only)` : ''}${hermesCli?.available && windowDaysShown > 0 && hermesCli.scopeDays > windowDaysShown ? ` (hermes covers ${hermesCli.scopeDays}d trailing from now, whole days only)` : ''} · window ${windowLinks} · ${autoRefresh ? `refreshes every ${DASHBOARD_REFRESH_SECONDS}s and keeps your place` : 'auto-refresh is off'} · ${refreshLink} · <a href="/llm-cli/usage.json?days=${windowDaysShown || 'all'}" style="color:#6fb3ff">JSON</a></div>
<p class="note">The date filter applies only to CLI-recorded usage.</p>
<h2>This Harness · All time</h2>
<div class="cards">
  <div class="card"><div class="k">Turns recorded</div><div class="v">${summary.turns}</div></div>
  <div class="card"><div class="k">Total spend</div><div class="v">$${summary.providers.reduce((sum, item) => sum + item.costUsd, 0).toFixed(4)}</div></div>
  <div class="card"><div class="k">Input tokens</div><div class="v">${compact(summary.providers.reduce((sum, item) => sum + item.inputTokens, 0))}</div></div>
  <div class="card"><div class="k">Output tokens</div><div class="v">${compact(summary.providers.reduce((sum, item) => sum + item.outputTokens, 0))}</div></div>
</div>
${cliSections}
${routeCards ? `<h2>Routes</h2>
<div class="cards">${routeCards}</div>` : ''}
${limitRows ? `<h2>Model limits</h2>
<div class="wrap"><table>
<thead><tr><th>Route</th><th>Model</th><th>Harness context</th><th>Provider context</th><th>Max output</th><th>Source</th></tr></thead>
<tbody>${limitRows}</tbody>
</table></div>` : ''}
${updateSection}
${notice ? `<p class="note">${escapeHtml(notice)}</p>` : ''}
<h2>Harness by provider · All time</h2>
<div class="wrap"><table>
<thead><tr><th>Provider</th><th>Turns</th><th>In</th><th>Out</th><th>Cache read</th><th>Cost</th><th>Avg</th><th>Errors</th><th>Last used</th></tr></thead>
<tbody>${providerRows || '<tr><td colspan="9">No turns recorded yet.</td></tr>'}</tbody>
</table></div>
<h2>Harness by model · All time</h2>
<div class="wrap"><table>
<thead><tr><th>Model</th><th>Turns</th><th>In</th><th>Out</th><th>Cost</th><th>Avg</th></tr></thead>
<tbody>${modelRows || '<tr><td colspan="6">No turns recorded yet.</td></tr>'}</tbody>
</table></div>
<h2>Recent turns</h2>
<div class="wrap"><table>
<thead><tr><th>When</th><th>Provider</th><th>Model</th><th>In</th><th>Out</th><th>Cost</th><th>First text</th><th>Total time</th><th>Result</th></tr></thead>
<tbody>${recentRows || '<tr><td colspan="9">No turns recorded yet.</td></tr>'}</tbody>
</table></div>
<footer>Ledger: <code>${escapeHtml(summary.ledgerFile ?? 'in memory only')}</code> · rendered ${escapeHtml(stamp(generatedAt))}</footer>
</details>
${
  autoRefresh
    ? `<script>
  (() => {
    // A one-shot ?check=1 must not stay in the reload URL, or every fallback
    // refresh would force another network version check. Failure here must not
    // stop the fallback refresh below.
    try {
      if (typeof URL === 'function' && typeof history !== 'undefined' && location.href) {
        const here = new URL(location.href)
        if (here.searchParams.has('check')) {
          here.searchParams.delete('check')
          history.replaceState(null, '', here)
        }
      }
    } catch { /* keep the fallback refresh working */ }
    const key = 'llm-cli:scroll'
    const saved = sessionStorage.getItem(key)
    if (saved !== null) {
      window.scrollTo(0, Number(saved) || 0)
      sessionStorage.removeItem(key)
    }
    window.__duFallbackTimer = setTimeout(() => {
      if (document.documentElement.classList.contains('du-enhanced')) return
      sessionStorage.setItem(key, String(window.scrollY))
      location.reload()
    }, ${DASHBOARD_REFRESH_MS})
  })()
</script>`
    : ''
}
<script id="du-payload" type="application/json">${dashboardPayload}</script>
<script src="${assets.script.path}" defer></script>
</body>
</html>
`
}

/** Labels and deadline for the agent-callable sign-out approval. */
const SIGNOUT_APPROVE = 'Sign out'
const SIGNOUT_REJECT = 'Cancel'
const SIGNOUT_CONFIRM_TIMEOUT_MS = 120 * 1000
const SIGNOUT_TIMED_OUT = Symbol('provider-signout-timeout')

/**
 * Build the host-approval seam for the agent-callable sign-out tool.
 *
 * A model may request sign-out, but only a human may approve removing stored
 * credentials. Every failure mode refuses: a missing user-question service, no
 * calling agent, a subagent caller, a failed/timed-out request, or any answer
 * that does not select the approve label.
 */
function createProviderSignoutConfirm(userQuestions, timeoutMs = SIGNOUT_CONFIRM_TIMEOUT_MS) {
  return async (agent, message, signal) => {
    if (typeof userQuestions?.ask !== 'function') return false
    if (agent === null || typeof agent !== 'object') return false
    if (agent.session?.header?.origin === 'subagent') return false
    const id = 'provider-signout-confirmation'
    let timer
    try {
      const request = Promise.resolve().then(() => userQuestions.ask({
        agent,
        ...(signal === undefined ? {} : { signal }),
        questions: [{
          id,
          question: message,
          detail: 'The model wants to remove stored credentials for one provider link. Other linked accounts stay signed in.',
          header: 'Sign-out approval',
          options: [{ label: SIGNOUT_APPROVE }, { label: SIGNOUT_REJECT }],
          intent: { kind: 'approval', approve: SIGNOUT_APPROVE, reject: SIGNOUT_REJECT },
        }],
      }))
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(SIGNOUT_TIMED_OUT), timeoutMs)
        timer.unref?.()
      })
      const answer = await Promise.race([request, timeout])
      if (answer === SIGNOUT_TIMED_OUT) return false
      const item = Array.isArray(answer?.answers)
        ? answer.answers.find((entry) => entry?.id === id)
        : undefined
      return Array.isArray(item?.selected) && item.selected.includes(SIGNOUT_APPROVE)
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }
}

/** JSON Schema for the sign-in tools' shared `provider` argument. */
const SIGNIN_PARAMS = {
  type: 'object',
  properties: {
    provider: {
      type: 'string',
      description: 'Which CLI: "grok", "codex", "opencode", "omp", or "hermes".',
    },
    link: {
      type: 'string',
      description: 'Optional provider link id from the route facts (for example "codex-plan", "claude-plan", "nous-portal", "opencode-go"). Omit for the CLI default.',
    },
  },
  required: ['provider'],
  additionalProperties: false,
}

/** The registry-ready tool definitions this plugin contributes. */
function buildTools(manager, confirm) {
  const render = (_args, value) => [{ type: 'text', text: String(value) }]
  const linkOf = (args) => (typeof args?.link === 'string' && args.link.length > 0 ? args.link : undefined)
  const linkLabel = (provider, link) => (link ? `${provider} (${link})` : provider)
  const approveSignout = typeof confirm === 'function' ? confirm : async () => false
  return [
    {
      name: 'provider_signin',
      description:
        'Install a missing provider CLI when automatic installation is enabled, then start account sign-in for one provider link. Returns a real URL and device code for browser approval. Supports Grok, Codex, OpenCode, OMP and Hermes; omit "link" for the CLI default.',
      parameters: SIGNIN_PARAMS,
      output: { schema: { type: 'string' }, render },
      async execute(args, exec) {
        const provider = String(args?.provider ?? '').toLowerCase()
        const link = linkOf(args)
        const before = await manager.status(provider, link)
        if (before.signedIn) return `Already signed in to "${linkLabel(provider, link)}".`
        const started = await manager.start(provider, link, exec?.signal)
        const lines = [`Sign-in started for "${linkLabel(provider, link)}".`]
        if (started.note) lines.push(started.note)
        if (started.resumed) lines.push('A sign-in for this provider is already waiting.')
        if (started.url) lines.push(`Open: ${started.url}`)
        if (started.code) lines.push(`Confirm this code: ${started.code}`)
        if (!started.url && !started.code) lines.push('The CLI did not print a code yet; check the host terminal.')
        lines.push('After confirming in the browser, call provider_signin_status to verify.')
        return lines.join('\n')
      },
    },
    {
      name: 'provider_signin_status',
      description:
        'Check whether a provider CLI sign-in finished. Call it after the user confirms the device code, to verify the CLI is authenticated.',
      parameters: SIGNIN_PARAMS,
      output: { schema: { type: 'string' }, render },
      async execute(args) {
        const provider = String(args?.provider ?? '').toLowerCase()
        const link = linkOf(args)
        const settled = await manager.settle(provider, 20000, link)
        if (settled.pending) {
          return `Still waiting for the "${linkLabel(provider, link)}" sign-in to be approved. Code: ${settled.code ?? '(none printed)'}`
        }
        const status = await manager.status(provider, link)
        return status.signedIn
          ? `"${linkLabel(provider, link)}" is now signed in.`
          : `"${linkLabel(provider, link)}" is still not signed in.${settled.output ? `\n${settled.output}` : ''}`
      },
    },
    {
      name: 'provider_signout',
      description:
        'Remove the credential a CLI stored for one provider link (or the CLI default). Only that link is removed; other linked accounts stay signed in.',
      parameters: SIGNIN_PARAMS,
      output: { schema: { type: 'string' }, render },
      async execute(args, exec) {
        const provider = String(args?.provider ?? '').toLowerCase()
        const link = linkOf(args)
        const label = linkLabel(provider, link)
        let approved = false
        try {
          approved = await approveSignout(
            exec?.agent,
            `Remove the stored credential for "${label}"?`,
            exec?.signal,
          )
        } catch {
          approved = false
        }
        if (!approved) {
          return `Sign-out cancelled. The credential for "${label}" was not removed. Ask the user to approve the sign-out, then call provider_signout again.`
        }
        const result = await manager.signOut(provider, link)
        return result.output || `Signed out "${label}".`
      },
    },
  ]
}

/**
 * Normalize a route's configured `models` list.
 *
 * A `models` entry is either a bare id (the original shape) or an object that
 * also states that model's limits. The object form exists for routes whose CLI
 * publishes ids but no limits — OpenCode is the one shipped today — so a
 * profile can state a real context window instead of accepting the harness
 * default for every model on the route.
 *
 * @param {unknown} models - the raw `providers.<id>.models` value.
 * @returns {{id: string, name?: string, contextWindow?: number, maxOutputTokens?: number}[]}
 */
function modelEntries(models) {
  if (!Array.isArray(models)) return []
  const entries = []
  for (const entry of models) {
    if (typeof entry === 'string') {
      if (entry.length > 0) entries.push({ id: entry })
      continue
    }
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || entry.id.length === 0) continue
    entries.push({
      id: entry.id,
      ...(typeof entry.name === 'string' && entry.name.length > 0 ? { name: entry.name } : {}),
      ...(Number.isFinite(entry.contextWindow) && entry.contextWindow > 0 ? { contextWindow: entry.contextWindow } : {}),
      ...(Number.isFinite(entry.maxOutputTokens) && entry.maxOutputTokens > 0
        ? { maxOutputTokens: entry.maxOutputTokens }
        : {}),
    })
  }
  return entries
}

/** Profile root used by the non-secret account registry and trusted roots. */
function accountsProfileRoot() {
  return process.env.USERPROFILE ?? process.env.HOME ?? homedir()
}

function accountPathApi(platform) {
  return platform === 'win32' ? win32 : posix
}

/** Drop a trailing separator while preserving a filesystem root. */
function stripAccountTrailingSeparator(api, value) {
  const root = api.parse(value).root
  let text = value
  while (text.length > root.length && (text.endsWith('/') || text.endsWith('\\'))) {
    text = text.slice(0, -1)
  }
  return text
}

/**
 * Comparison spelling for a path. The original case is kept in the returned
 * config; this form is only used for equality and containment checks, so a
 * Win32 spelling cannot dodge the profile boundary by changing case.
 */
function canonicalAccountSpelling(api, platform, value) {
  const text = stripAccountTrailingSeparator(api, api.normalize(api.resolve(value)))
  return platform === 'win32' ? text.toLowerCase() : text
}

function sameAccountPath(api, platform, left, right) {
  return canonicalAccountSpelling(api, platform, left) === canonicalAccountSpelling(api, platform, right)
}

function withinAccountPath(api, platform, child, root) {
  const foldedChild = canonicalAccountSpelling(api, platform, child)
  const foldedRoot = canonicalAccountSpelling(api, platform, root)
  if (foldedChild === foldedRoot) return false
  const rel = api.relative(foldedRoot, foldedChild)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel)
}

function accountsConfigError(message) {
  return new Error(`llm-cli: ${message}`)
}

/**
 * Reject Win32 alias spellings that `normalize` leaves in place but the OS
 * resolves differently: alternate data streams and a segment ending in a dot
 * or space. A trusted root must name exactly one directory.
 */
function rejectWin32AliasSpelling(api, platform, value, label) {
  if (platform !== 'win32') return
  const parsedRoot = api.parse(value).root
  const tail = api.isAbsolute(value) ? value.slice(parsedRoot.length) : value
  if (tail.includes(':')) {
    throw accountsConfigError(`${label} must not use a drive-relative or alternate-stream spelling`)
  }
  for (const segment of tail.split(/[\\/]+/).filter((entry) => entry !== '')) {
    if (/[. ]$/.test(segment)) {
      throw accountsConfigError(`${label} must not use a segment ending in a dot or space`)
    }
  }
}

/**
 * Validate one trusted root. Roots are allowed to be outside the profile only
 * when they are the explicit allowlist itself; a provider root and the registry
 * file must be inside the profile or inside that allowlist.
 */
function normalizeTrustedAccountRoot(value, {
  api,
  platform,
  profileRoot,
  allowlist,
  label,
}) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw accountsConfigError(`${label} must be a non-empty absolute path`)
  }
  const text = value.trim()
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw accountsConfigError(`${label} contains a control character`)
  }
  if (!api.isAbsolute(text)) {
    throw accountsConfigError(`${label} must be an absolute path`)
  }
  rejectWin32AliasSpelling(api, platform, text, label)
  if (text.split(/[\\/]+/).includes('..')) {
    throw accountsConfigError(`${label} must not contain ".."`)
  }
  const display = stripAccountTrailingSeparator(api, api.normalize(text))
  if (display.split(/[\\/]+/).includes('..')) {
    throw accountsConfigError(`${label} must not contain ".."`)
  }
  // A filesystem root (drive root, POSIX `/`, UNC share root) has no parent.
  if (api.dirname(display) === display) {
    throw accountsConfigError(`${label} must not be a filesystem root`)
  }
  // The profile is already an implicit root; configuring it again is a
  // redundant root and would weaken the "root itself" check in the registry.
  if (sameAccountPath(api, platform, display, profileRoot)) {
    throw accountsConfigError(`${label} must not be the profile root itself`)
  }
  if (allowlist !== undefined) {
    const inside =
      withinAccountPath(api, platform, display, profileRoot) ||
      allowlist.some((root) =>
        sameAccountPath(api, platform, display, root) ||
        withinAccountPath(api, platform, display, root))
    if (!inside) {
      throw accountsConfigError(`${label} must be inside the profile or an explicit accounts root`)
    }
  }
  return display
}

/** Normalize `accountsFile`, `accountsRoot(s)` and `providers.<id>.accountsRoot`. */
function normalizeAccountsConfig(config, options = {}) {
  const raw = config && typeof config === 'object' ? config : {}
  const platform = options.platform ?? process.platform
  const api = accountPathApi(platform)
  const profileRoot = stripAccountTrailingSeparator(
    api,
    api.resolve(options.profileRoot ?? accountsProfileRoot()),
  )
  const providerIds = Array.isArray(options.providerIds) ? options.providerIds : []

  const roots = []
  const rootKeys = new Set()
  const addRoot = (root) => {
    const key = canonicalAccountSpelling(api, platform, root)
    if (rootKeys.has(key)) return
    rootKeys.add(key)
    roots.push(root)
  }

  const globalValues = []
  for (const name of ['accountsRoot', 'accountsRoots']) {
    if (!Object.hasOwn(raw, name)) continue
    const value = raw[name]
    if (Array.isArray(value)) globalValues.push(...value)
    else globalValues.push(value)
  }
  for (const value of globalValues) {
    addRoot(normalizeTrustedAccountRoot(value, {
      api,
      platform,
      profileRoot,
      label: 'accountsRoot',
    }))
  }

  const rootsByProvider = {}
  const configuredProviders = raw.providers && typeof raw.providers === 'object' ? raw.providers : {}
  for (const id of providerIds) {
    const override = configuredProviders[id]
    if (!override || typeof override !== 'object' || override.accountsRoot === undefined) continue
    const label = `${id}.accountsRoot`
    const root = normalizeTrustedAccountRoot(override.accountsRoot, {
      api,
      platform,
      profileRoot,
      allowlist: roots,
      label,
    })
    rootsByProvider[id] = root
    addRoot(root)
  }

  const fileValue = Object.hasOwn(raw, 'accountsFile') ? raw.accountsFile : undefined
  let accountsFile
  if (fileValue === undefined) {
    accountsFile = stripAccountTrailingSeparator(api, api.join(profileRoot, '.dsh', 'llm-cli-accounts.json'))
  } else {
    if (typeof fileValue !== 'string' || fileValue.trim() === '') {
      throw accountsConfigError('accountsFile must be a non-empty path')
    }
    const text = fileValue.trim()
    if (/[\u0000-\u001f\u007f]/.test(text)) {
      throw accountsConfigError('accountsFile contains a control character')
    }
    if (text.split(/[\\/]+/).includes('..')) {
      throw accountsConfigError('accountsFile must not contain ".."')
    }
    rejectWin32AliasSpelling(api, platform, text, 'accountsFile')
    const resolved = api.isAbsolute(text) ? api.resolve(text) : api.resolve(profileRoot, text)
    accountsFile = stripAccountTrailingSeparator(api, api.normalize(resolved))
    if (api.dirname(accountsFile) === accountsFile) {
      throw accountsConfigError('accountsFile must not be a filesystem root')
    }
    if (sameAccountPath(api, platform, accountsFile, profileRoot)) {
      throw accountsConfigError('accountsFile must not be the profile root itself')
    }
    const inside =
      withinAccountPath(api, platform, accountsFile, profileRoot) ||
      roots.some((root) => withinAccountPath(api, platform, accountsFile, root))
    if (!inside) {
      throw accountsConfigError('accountsFile must be inside the profile or an explicit accounts root')
    }
  }

  return {
    accountsFile,
    accountsRoots: roots,
    accountsRootsByProvider: rootsByProvider,
    // Kept internal for registry construction; never public account data.
    accountsProfileRoot: profileRoot,
  }
}

/** Merge configured routes over the built-in defaults. */
function normalizeConfig(raw) {
  const defaults = defaultRoutes()
  const config = raw && typeof raw === 'object' ? raw : {}
  const providers = {}
  const configured = config.providers && typeof config.providers === 'object' ? config.providers : {}
  const codexModelsCache =
    typeof config.codexModelsCache === 'string' && config.codexModelsCache.length > 0
      ? config.codexModelsCache
      : profilePath('.codex', 'models_cache.json')
  for (const [id, base] of Object.entries(defaults)) {
    const override = configured[id]
    if (override === false || override?.enabled === false) continue
    const merged = { ...base, ...(override && typeof override === 'object' ? override : {}) }
    merged.binExplicit = override?.bin !== undefined
    const resolvedBin = resolveBin(override?.bin ?? base.bin)
    const launch = resolveWindowsShim(resolvedBin)
    // A shim that cannot be read stays in place and is explained when a turn
    // tries to start it, so one broken route does not fail the whole plugin.
    merged.bin = launch?.bin ?? resolvedBin
    merged.binArgs = launch?.prefix ?? []
    if (!launch) {
      merged.launchError = `cannot launch the Windows shim "${resolvedBin}". Set providers.bin to the real executable, or install a build that ships one.`
    }
    // A profile may set the `opencode stats` invocation once, globally.
    if (id === 'opencode' && Array.isArray(config.opencodeStats?.args) && merged.statsArgs === undefined) {
      merged.statsArgs = config.opencodeStats.args
    }
    // Codex's model catalog lives in its own cache file, not in a CLI command.
    if (id === 'codex' && typeof override?.readModels !== 'function') {
      merged.readModels = () => readCodexModelList(merged.modelsCacheFile ?? codexModelsCache)
    }
    if (id === 'codex') {
      merged.appServer = override?.appServer ?? (typeof override?.buildArgs !== 'function')
      merged.liveQuota = override?.liveQuota ?? merged.appServer
    }
    if (id === 'codex' && merged.sandbox !== undefined && !['read-only', 'workspace-write'].includes(merged.sandbox)) {
      throw new Error('llm-cli: providers.codex.sandbox must be read-only or workspace-write')
    }
    if (id === 'omp') {
      // OMP has its own configured default route; offer it instead of whichever
      // provider happens to sort first in the catalog.
      if (!merged.defaultModel) merged.defaultModel = readOmpDefaultModel(merged)
    }
    if (id === 'hermes') {
      // The gateway chat path rejects --image, so Hermes accepts no images here.
      merged.imageLimit = 0
      // Hermes keeps its picker catalog on disk; read it instead of assuming
      // the configured default is the only model.
      const hermesConfig = readHermesConfig(merged)
      if (!merged.provider && hermesConfig?.modelProvider) merged.provider = hermesConfig.modelProvider
      if (!merged.defaultModel && hermesConfig?.modelDefault) merged.defaultModel = hermesConfig.modelDefault
      if (typeof override?.readModels !== 'function') merged.readModels = () => readHermesModelList(merged)
    }
    providers[id] = merged
  }
  const accounts = normalizeAccountsConfig(config, {
    providerIds: Object.keys(providers),
    platform: process.platform,
  })
  // A trusted provider root is also the route's managed-home allocation root;
  // leave the field absent when the profile simply uses the default location.
  for (const [id, root] of Object.entries(accounts.accountsRootsByProvider)) {
    if (providers[id]) providers[id].accountsRoot = root
  }
  return {
    cwd: typeof config.cwd === 'string' && config.cwd.length > 0 ? config.cwd : process.cwd(),
    autoInstall: config.autoInstall !== false,
    cliInstallDir: typeof config.cliInstallDir === 'string' && isAbsolute(config.cliInstallDir) ? config.cliInstallDir : profilePath('.dsh', 'clis'),
    installTimeoutMs: Number.isFinite(config.installTimeoutMs) && config.installTimeoutMs > 0 ? config.installTimeoutMs : 300000,
    timeoutMs: Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS,
    usageFile:
      typeof config.usageFile === 'string' && config.usageFile.length > 0
        ? config.usageFile
        : profilePath('.dsh', 'llm-cli-usage.json'),
    includeSystemPrompt: config.includeSystemPrompt !== false,
    subagents: config.subagents !== false,
    // The slash-command bridge is opt-out: it is inert until an agent selects
    // one of the registered CLI routes, so the default does no host work.
    commandBridge: config.commandBridge !== false,
    resolveCwd: typeof config.resolveCwd === 'function' ? config.resolveCwd : undefined,
    toolBridge: config.toolBridge === false ? false : 'json',
    plan: config.plan && typeof config.plan === 'object' ? config.plan : {},
    grokUsageDir:
      typeof config.grokUsageDir === 'string' && config.grokUsageDir.length > 0
        ? config.grokUsageDir
        : profilePath('.grok', 'sessions'),
    codexUsageDir:
      typeof config.codexUsageDir === 'string' && config.codexUsageDir.length > 0
        ? config.codexUsageDir
        : profilePath('.codex', 'sessions'),
    ompUsageDir:
      typeof config.ompUsageDir === 'string' && config.ompUsageDir.length > 0
        ? config.ompUsageDir
        : profilePath('.omp', 'agent', 'sessions'),
    // OMP turns and commands share one CLI session per DSH session; the
    // directory holds the CLI transcripts and the map remembers the id.
    sessionDir:
      typeof config.sessionDir === 'string' && config.sessionDir.length > 0
        ? config.sessionDir
        : defaultOmpSessionRoot(),
    sessionMapFile:
      typeof config.sessionMapFile === 'string' && config.sessionMapFile.length > 0
        ? config.sessionMapFile
        : defaultSessionMapFile(),
    // The host may create a durable Codex thread for a command that arrives
    // before any turn. X3's ensureThread seam calls this when no thread is mapped.
    codexStartThread: typeof config.codexStartThread === 'function' ? config.codexStartThread : undefined,
    // Optional TUI-aware command runner and the DSH terminal backend it needs.
    // Without them the commands that need a TUI still register a menu and fail
    // per command with a clear error; the bridge itself stays installed.
    commandPty:
      config.commandPty && typeof config.commandPty === 'object' && typeof config.commandPty.run === 'function'
        ? config.commandPty
        : undefined,
    commandTerminalType:
      typeof config.commandTerminalType === 'string' && config.commandTerminalType.trim() !== ''
        ? config.commandTerminalType.trim()
        : undefined,
    // An OpenCode private server handle (`baseUrl`, optional token/password) or
    // a factory that resolves one is injected by the host; otherwise the bridge
    // may start and own a private server lazily for a catalog/command.
    opencodeServer:
      typeof config.opencodeServer === 'function'
        ? config.opencodeServer
        : config.opencodeServer && typeof config.opencodeServer === 'object'
          ? config.opencodeServer
          : undefined,
    opencodeServerAutoStart: config.opencodeServerAutoStart !== false,
    opencodeServerOwned: config.opencodeServerOwned === true,
    opencodeServerManagerFactory:
      typeof config.opencodeServerManagerFactory === 'function'
        ? config.opencodeServerManagerFactory
        : undefined,
    opencodeVersion:
      typeof config.opencodeVersion === 'string' && config.opencodeVersion.length > 0
        ? config.opencodeVersion
        : undefined,
    // Empty means remote reads are refused; loopback never needs it.
    dashboardToken: typeof config.dashboardToken === 'string' ? config.dashboardToken.trim() : '',
    signInTtlMs:
      Number.isFinite(config.signInTtlMs) && config.signInTtlMs > 0
        ? config.signInTtlMs
        : DEFAULT_SIGN_IN_TTL_MS,
    updateSource:
      typeof config.updateSource === 'string' && config.updateSource.length > 0 ? config.updateSource : UPDATE_SOURCE,
    // false (default) never touches the network. 'check' looks for a version,
    // 'apply' installs it. `true` is accepted as 'apply'.
    autoUpdate:
      config.autoUpdate === true || config.autoUpdate === 'apply'
        ? 'apply'
        : config.autoUpdate === 'check'
          ? 'check'
          : false,
    updateIntervalMs:
      Number.isFinite(config.updateIntervalMs) && config.updateIntervalMs >= 60000
        ? config.updateIntervalMs
        : DEFAULT_UPDATE_INTERVAL_MS,
    // An operator whose install detection gets wrong can say how to update.
    updateInstall:
      config.updateInstall && typeof config.updateInstall === 'object' && (config.updateInstall.method === 'npm' || config.updateInstall.method === 'git')
        ? {
            method: config.updateInstall.method,
            dir: typeof config.updateInstall.dir === 'string' ? config.updateInstall.dir : undefined,
            spec: typeof config.updateInstall.spec === 'string' ? config.updateInstall.spec : undefined,
          }
        : null,
    ...accounts,
    providers,
  }
}

/**
 * Identity used to isolate private OpenCode servers. The route supplies the
 * binary/prefix; these environment variables identify the profile's config
 * store. A different profile or cwd must never share a server.
 */
function opencodeServerProfileKey(route) {
  return JSON.stringify([
    process.env.OPENCODE_CONFIG ?? '',
    process.env.OPENCODE_CONFIG_DIR ?? '',
    process.env.XDG_CONFIG_HOME ?? '',
    process.env.HOME ?? process.env.USERPROFILE ?? '',
    route?.profile ?? '',
  ])
}

/** Keep one failure line, with no server output or credentials. */
function sanitizeServerReason(error) {
  const text = String(error?.message ?? error ?? 'unknown error')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\bserver password\s+\S+/gi, 'server password <redacted>')
    .replace(/\bauthorization\s*[:=]\s*\S+/gi, 'authorization <redacted>')
    .replace(/\b(?:basic|bearer)\s+[A-Za-z0-9+/=._~-]+/gi, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 0 ? text.slice(0, 300) : 'unknown error'
}

/** Frame protection is applied at the accounts host mount, not in the frozen read module. */
const ACCOUNTS_FRAME_HEADERS = Object.freeze({
  'content-security-policy': "frame-ancestors 'none'",
  'x-frame-options': 'DENY',
})

const ACCOUNTS_UNAVAILABLE_HEADERS = Object.freeze({
  'cache-control': 'no-store, private',
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
  vary: 'Cookie, Origin',
})

/**
 * Force the frame-ancestors headers onto every response a delegated handler
 * emits. The WP21/WP23 header sets are frozen, so the host mount is the right
 * layer for this defense-in-depth. A delegate cannot override the values.
 */
function withAccountsFrameHeaders(response) {
  if (!response || typeof response.writeHead !== 'function') return response
  return new Proxy(response, {
    get(target, property) {
      if (property === 'writeHead') {
        return (status, headers) =>
          target.writeHead(status, { ...(headers ?? {}), ...ACCOUNTS_FRAME_HEADERS })
      }
      const value = target[property]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** A sanitized 503 when the lazy API cannot serve the request at all. */
function sendAccountsUnavailable(response) {
  try {
    if (response?.headersSent || response?.writableEnded) {
      response.end?.()
      return
    }
    const framed = withAccountsFrameHeaders(response)
    framed.writeHead(503, ACCOUNTS_UNAVAILABLE_HEADERS)
    framed.end(JSON.stringify({
      ok: false,
      status: 'error',
      code: 'UNAVAILABLE',
      error: { code: 'UNAVAILABLE', message: 'accounts read endpoint is unavailable' },
    }))
  } catch {
    // The socket is already gone; nothing else can be reported.
  }
}

/**
 * Mount the read-only accounts endpoint on the existing webServer seam.
 *
 * `resolveApi` is the WP05 lazy accessor (`() => wiring.getApi()`). It is not
 * called until the first request, so applying the plugin still constructs no
 * registry, manager, adapter, pending operation or API. The WP21 gate inside
 * the resolved API owns local/owner authentication, Origin/CSRF, the action
 * token and `no-store`; this mount only adds frame protection.
 *
 * @param {{register?: Function}} webServer
 * @param {() => object|Promise<object>} resolveApi
 * @returns {{dispose: () => void}}
 */
export function mountAccountsRead(webServer, resolveApi) {
  if (!webServer || typeof webServer.register !== 'function') {
    throw new TypeError('accounts read mount needs a webServer with register()')
  }
  let disposed = false
  let apiPromise
  const loadApi = () => {
    if (disposed) return Promise.resolve(undefined)
    if (apiPromise === undefined) {
      apiPromise = Promise.resolve()
        .then(() => (typeof resolveApi === 'function' ? resolveApi() : undefined))
        .then((value) => {
          const candidate =
            value && typeof value === 'object' && value.api && typeof value.api.handle === 'function'
              ? value.api
              : value
          return candidate && typeof candidate.handle === 'function' ? candidate : undefined
        })
        .catch(() => undefined)
    }
    return apiPromise
  }
  const disposeRoute = webServer.register({
    kind: 'exact',
    path: '/llm-cli/accounts.json',
    auth: 'required',
    handler: async (request, response, peer) => {
      const api = await loadApi()
      if (disposed || !api) {
        sendAccountsUnavailable(response)
        return
      }
      try {
        return await api.handle(request, withAccountsFrameHeaders(response), peer, 'json')
      } catch {
        sendAccountsUnavailable(response)
      }
    },
  })
  return {
    dispose() {
      if (disposed) return
      disposed = true
      try {
        if (typeof disposeRoute === 'function') disposeRoute()
      } catch {
        // A host route disposer that is already gone is already released.
      }
    },
  }
}

/** Register one adapter for every enabled route, the sign-in tools and the dashboard. */
export function apply(ctx, config) {
  const normalized = normalizeConfig(config)
  const routeNames = Object.keys(normalized.providers)
  if (routeNames.length === 0) {
    ctx.logger?.warn?.('llm-cli: no provider routes enabled')
    return
  }
  const setup = new CliSetupManager(normalized)
  const manager = new SignInManager(normalized, setup)
  ctx.effect?.(() => () => setup.dispose())
  ctx.effect?.(() => () => {
    for (const provider of manager.pending.keys()) manager.cancel(provider)
  })
  const ledger = new UsageLedger(normalized.usageFile)
  const updates = new UpdateManager(normalized, {
    logger: ctx.logger,
    install: normalized.updateInstall ?? undefined,
  })

  // An auto-updating install checks on its own. Nothing here runs unless the
  // profile asked for it; no scheduled update traffic is enabled by default.
  if (normalized.autoUpdate) {
    const tick = async () => {
      try {
        const status = await updates.check({ force: true })
        if (status.updateAvailable && status.canApply && normalized.autoUpdate === 'apply') {
          const result = await updates.apply()
          ctx.logger?.[result.ok ? 'info' : 'warn']?.(
            `llm-cli: auto-update ${result.ok ? 'installed' : 'failed'}`,
          )
        } else if (status.updateAvailable) {
          ctx.logger?.info?.(`llm-cli: version ${status.latest} is available (this copy is ${status.current})`)
        }
      } catch {
        /* the next tick tries again */
      }
    }
    const first = setTimeout(tick, 5000)
    const repeater = setInterval(tick, normalized.updateIntervalMs)
    first.unref?.()
    repeater.unref?.()
    ctx.effect?.(() => () => {
      clearTimeout(first)
      clearInterval(repeater)
    })
  }
  const adapter = new CliAdapter(ctx, normalized, manager, ledger)
  // The accounts slice is composed here but stays inert: no registry read,
  // adapter, probe or transport work happens until an owner request or a turn
  // actually asks the seam for a component. WP31a mounts the read route; the
  // one pending manager is created lazily and shared by the manager snapshot
  // and the read delegate.
  let accountsPending
  const pendingForAccounts = () => {
    accountsPending ??= createPendingManager({ logger: ctx.logger })
    return accountsPending
  }
  ctx.effect?.(() => () => accountsPending?.dispose())
  // One session-map facade over the provider's real C3 store. Codex/OMP keep
  // their own wrapper over the same file; the others share cliSessions. The
  // facade is lazy, so composing accounts still reads no session file.
  const accountsSessionMap = {
    get: (dshSessionId, provider) => adapter.sessionMapFor(provider).get(dshSessionId, provider),
    set: (ref) => adapter.sessionMapFor(ref.provider).set(ref),
    commit: (ref, options) => {
      const map = adapter.sessionMapFor(ref.provider)
      return typeof map.commit === 'function' ? map.commit(ref, options) : map.set(ref)
    },
    remove: (dshSessionId, provider) => adapter.sessionMapFor(provider).remove(dshSessionId, provider),
    removeForSession: (dshSessionId) => {
      for (const provider of routeNames) {
        try { adapter.sessionMapFor(provider).removeForSession(dshSessionId) } catch { /* best effort */ }
      }
    },
  }
  const accountsWiring = wireAccounts({
    normalized,
    setup,
    signIn: manager,
    adapter,
    sessionMap: accountsSessionMap,
    transport: { runCapture: accountsTransportCapture },
    spawn: spawnCommand,
    killTree: killProcessTree,
    logger: ctx.logger,
    factories: {
      manager: (input) => createAccountsManager({ ...input, pending: pendingForAccounts() }),
      api: (input) => createAccountsApi({
        manager: input.manager,
        read: createAccountsRead({
          manager: input.manager,
          pending: pendingForAccounts(),
        }),
      }),
    },
  })
  ctx.effect?.(() => () => accountsWiring.dispose())
  // The turn adapter and the sign-in manager resolve their audited spawn sites
  // through this seam. Assignment is in-memory and starts no probe.
  adapter.accounts = accountsWiring
  manager.accounts = accountsWiring
  // A tool-driven sign-out or settled sign-in changes the credential store
  // outside the setup endpoint. Drop the cached dashboard answers, including
  // any in-flight quota probe, so the next paint reports the new credential.
  manager.onCredentialsChanged = () => adapter.invalidateCaches()
  const unregister = ctx.llm.registerAdapter(routeNames, adapter)
  if (typeof unregister === 'function') ctx.effect?.(() => unregister)
  ctx.inject(['sessions'], (child) => {
    const sessions = child.sessions
    adapter.sessions = sessions
    child.effect?.(() => () => { if (adapter.sessions === sessions) adapter.sessions = undefined })
  })
  ctx.inject(['attachments'], (child) => {
    const attachments = child.attachments
    adapter.attachments = attachments
    child.effect?.(() => () => { if (adapter.attachments === attachments) adapter.attachments = undefined })
  })

  // `tools` is optional: the route still works where the harness exposes no
  // tool surface, only the sign-in tools are unavailable there.
  ctx.inject(['tools'], (child) => {
    // Sign-out mutates stored credentials, so the agent tool asks the host's
    // user-question seam before it removes anything. The service is resolved
    // lazily: if it is absent, the tool still registers but refuses every call.
    const confirm = (agent, message, signal) => {
      const userQuestions = typeof ctx.get === 'function'
        ? ctx.get('userQuestions')
        : ctx.userQuestions
      return createProviderSignoutConfirm(userQuestions)(agent, message, signal)
    }
    const tools = buildTools(manager, confirm)
    for (const tool of tools) child.tools.register(tool)
    ctx.logger?.info?.(`llm-cli: registered sign-in tools ${tools.map((tool) => tool.name).join(', ')}`)
  })

  // Each enabled route doubles as a one-shot subagent provider, so a Harness
  // agent can delegate to a CLI without routing the child through this chat.
  // A host-provided provider with the same name (Codex from dsh-base) wins.
  if (normalized.subagents) {
    ctx.inject(['subagents'], (child) => {
      if (!child.subagents) return
      const added = []
      for (const provider of routeNames) {
        // The Harness base bundle owns the `codex` provider (native app-server).
        // Registering a same-named provider here could race it and fail the host
        // registration, so Codex delegates through the host provider instead.
        if (provider === 'codex') continue
        if (child.subagents.getProvider(provider)) continue
        child.subagents.registerProvider(new CliSubagentProvider(adapter, provider))
        added.push(provider)
      }
      if (added.length > 0) ctx.logger?.info?.(`llm-cli: registered subagent providers ${added.join(', ')}`)
    })
    ctx.inject(['tools', 'subagents'], (child) => {
      if (!child.subagents) return
      child.tools.register(buildSubagentTool(child.subagents, routeNames))
    })
  }

  // The dashboard rides the harness web server, so it answers on whatever
  // address the GUI already serves — no extra port or firewall rule.
  ctx.inject(['webServer'], (child) => {
    // Newer web servers supply an authenticated peer. Older servers omit it
    // and continue to use the plugin's loopback/token access rules.
    const failView = (response, error, json) => {
      try {
        if (response.headersSent) { response.end(); return }
        response.writeHead(500, {
          'content-type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(json
          ? JSON.stringify({ error: String(error?.message ?? error) })
          : `llm-cli: could not build the usage view: ${String(error?.message ?? error)}`)
      } catch {
        /* the socket is already gone; nothing else can be reported */
      }
    }
    const guard = (handler) => async (request, response, peer) => {
      // A cross-site page can load these URLs, but `check`/`force` make the host
      // fetch or spawn work. Only same-origin or direct navigation may ask.
      if (request?.headers?.['sec-fetch-site'] === 'cross-site') {
        let sideEffect = false
        try {
          const params = new URL(request?.url ?? '', 'http://localhost').searchParams
          sideEffect = params.has('check') || params.get('force') === '1'
        } catch {
          sideEffect = false
        }
        if (sideEffect) {
          response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-llm-cli-dashboard-error': 'cross-site-refused' })
          response.end('llm-cli: cross-site refreshes are refused\n')
          return
        }
      }
      if (peer?.principal?.kind === 'owner' && peer.signal?.aborted === false) {
        return handler(request, response)
      }
      const auth = authorizeDashboard(request, normalized.dashboardToken)
      if (!auth.ok) {
        response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-llm-cli-dashboard-error': auth.code })
        response.end(`llm-cli: ${auth.reason}\n`)
        return
      }
      if (auth.setCookie) response.setHeader?.('set-cookie', auth.setCookie)
      return handler(request, response)
    }
    const dashboardAssetsForRoutes = readDashboardAssets()
    // The read-only accounts endpoint is mounted here, but its API, manager,
    // registry and pending manager stay lazy until the first authorized read.
    const accountsMount = mountAccountsRead(child.webServer, () => accountsWiring.getApi())
    const disposers = [
      accountsMount.dispose,
      ...[dashboardAssetsForRoutes.css, dashboardAssetsForRoutes.script].map((asset) =>
        child.webServer.register({
          kind: 'exact',
          path: asset.path,
          handler: (request, response) => serveDashboardAsset(request, response, asset),
        }),
      ),
      child.webServer.register({
        kind: 'exact', path: '/llm-cli/setup.json',
        handler: async (request, response, peer) => {
          // The host always may manage its CLIs. A signed-in Harness owner (or
          // a remote holder of the dashboard token) may sign in, sign out,
          // check status and cancel; installation stays on the host.
          const local = isLoopbackRequest(request)
          const owner = peer?.principal?.kind === 'owner' && peer.signal?.aborted === false
          const auth = local || owner ? { ok: true } : authorizeDashboard(request, normalized.dashboardToken)
          const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
          if (auth.setCookie) headers['set-cookie'] = auth.setCookie
          response.writeHead(auth.ok ? 200 : 403, headers)
          if (!auth.ok) {
            response.end(JSON.stringify({ error: auth.code === 'dashboard-token-required' ? 'Dashboard token required for remote sign-in' : 'CLI setup is available on the host only' }))
            return
          }
          response.end(JSON.stringify({ actionToken: updates.actionToken, autoInstall: normalized.autoInstall, remote: !local,
            providers: Object.keys(normalized.providers).map(id => ({
              id,
              ...setup.status(id),
              // The setup view has no live quota. Hand the UI a null quota (and
              // the source string separately) so its fallback path does not
              // render "Quota unavailable" for every link.
              links: providerLinks(id, normalized.providers[id]).map((link) => ({
                ...link,
                quotaSource: link.quota,
                quota: null,
              })),
            })) }))
        },
      }),
      child.webServer.register({
        kind: 'exact', path: '/llm-cli/setup',
        handler: async (request, response, peer) => {
          const reply = (code, value) => { response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); response.end(JSON.stringify(value)) }
          const local = isLoopbackRequest(request)
          const owner = peer?.principal?.kind === 'owner' && peer.signal?.aborted === false
          const dashboard = local || owner ? { ok: true } : authorizeDashboard(request, normalized.dashboardToken)
          const token = request?.headers?.['x-llm-cli-setup']
          if (!dashboard.ok || typeof token !== 'string' || token !== updates.actionToken) { reply(403, { error: 'Host setup action token required' }); return }
          if (request.method !== 'POST') { reply(405, { error: 'Use POST' }); return }
          try {
            const body = JSON.parse(await readRequestBody(request))
            const provider = body.provider
            const link = typeof body.link === 'string' && body.link.length > 0 ? body.link : undefined
            setup.route(provider)
            // Credential actions are safe for a remote owner holding the
            // dashboard token; installing a binary stays on the host.
            if (!local && !['signin', 'signout', 'link', 'unlink', 'status', 'cancel'].includes(body.action)) { reply(403, { error: 'Install actions run on the host only' }); return }
            // `link`/`signin` call ensure(), which installs by default. A remote
            // request must never turn that into a host-side install.
            if (!local && (body.action === 'signin' || body.action === 'link')
              && normalized.autoInstall !== false
              && !setup.status(provider).installed) {
              reply(409, { error: `Install the ${provider} CLI on the host first; remote link/sign-in cannot install it` })
              return
            }
            let result
            if (body.action === 'install') result = await setup.ensure(provider, { manual: true })
            else if (body.action === 'cancel') result = { cancelled: manager.cancel(provider, link) }
            else if (body.action === 'signout' || body.action === 'unlink') result = await manager.signOut(provider, link)
            else if (body.action === 'signin' || body.action === 'link') {
              const before = await manager.status(provider, link)
              result = before.signedIn ? { signedIn: true, link } : { signedIn: false, pending: true, link, ...await manager.start(provider, link) }
            } else if (body.action === 'status') {
              const status = await manager.status(provider, link)
              const pending = manager.pending.get(manager.keyFor(provider, link))
              result = { signedIn: status.signedIn, pending: !!pending, url: pending?.url, code: pending?.code, error: status.signedIn ? '' : status.error, link }
              if (status.signedIn && pending) manager.cancel(provider, link)
            } else throw new Error('Unknown setup action')
            adapter.invalidateCaches()
            reply(200, { ...result, ...setup.status(provider) })
          } catch (error) { reply(400, { error: String(error?.message ?? error) }) }
        },
      }),
      child.webServer.register({
        kind: 'exact',
        path: '/llm-cli/usage',
        auth: 'required',
        handler: guard(async (request, response) => {
          try {
            let url
            try {
              url = new URL(request?.url ?? '', 'http://localhost')
            } catch {
              url = new URL('http://localhost/llm-cli/usage')
            }
            if (url.searchParams.has('check')) await updates.check({ force: true })
            const local = isLoopbackRequest(request)
            const payload = withoutHostPaths(await describeRoutes(adapter, ledger, windowDaysFromUrl(request?.url), { force: forceUsageFromUrl(request?.url) }), local)
            // Another machine may read the numbers with a token, but host paths,
            // install details and the update action token stay on this host.
            const updateView = updates.status()
            if (!local) {
              updateView.actionToken = ''
              delete updateView.install
              delete updateView.lastResult
            }
            response.writeHead(200, {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
            })
            response.end(
              renderUsageHtml(payload, Date.now(), payload.routes, payload.limitsNotice, payload.cliUsage, payload.plans, {
                autoRefresh: autoRefreshFromUrl(request?.url),
                update: updateView,
              }),
            )
          } catch (error) {
            failView(response, error, false)
          }
        }),
      }),
      child.webServer.register({
        kind: 'exact',
        path: '/llm-cli/usage.json',
        auth: 'required',
        handler: guard(async (request, response) => {
          try {
            const payload = withoutHostPaths(
              await describeRoutes(adapter, ledger, windowDaysFromUrl(request?.url), { force: forceUsageFromUrl(request?.url) }),
              isLoopbackRequest(request),
            )
            const body = JSON.stringify(payload)
            // A strong validator over the exact bytes returned. `no-cache`
            // keeps the payload private and forces reauthorization and a
            // revalidation on every reuse, without forbidding the 304.
            const etag = `"${createHash('sha256').update(body).digest('base64url')}"`
            const headers = { 'cache-control': 'private, no-cache', etag }
            if (ifNoneMatchMatches(request?.headers?.['if-none-match'], etag)) {
              response.writeHead(304, headers)
              response.end()
              return
            }
            response.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              ...headers,
            })
            response.end(body)
          } catch (error) {
            failView(response, error, true)
          }
        }),
      }),
      child.webServer.register({
        kind: 'exact',
        path: '/llm-cli/update.json',
        auth: 'required',
        handler: async (request, response, peer) => {
          const local = isLoopbackRequest(request)
          if (!local && !(peer?.principal?.kind === 'owner' && peer.signal?.aborted === false)) {
            response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
            response.end('llm-cli: the update endpoint answers this machine only\n')
            return
          }
          let force = false
          try {
            force = new URL(request?.url ?? '', 'http://localhost').searchParams.has('force')
          } catch {
            force = false
          }
          const status = await updates.check({ force })
          response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          response.end(JSON.stringify(local ? status : {
            current: status.current,
            latest: status.latest,
            updateAvailable: status.updateAvailable,
            checkedAt: status.checkedAt,
            canApply: false,
            error: status.error ? 'Could not check for updates. Try again or check on the Harness host.' : undefined,
          }))
        },
      }),
      child.webServer.register({
        kind: 'exact',
        path: '/llm-cli/update',
        handler: async (request, response) => {
          const wantsJson = String(request?.headers?.accept ?? '').includes('application/json')
          const reply = (code, payload) => {
            if (wantsJson) {
              response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              response.end(JSON.stringify(payload))
              return
            }
            const body = `<pre>${escapeHtml(payload.output ?? '')}</pre>`
            response.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
            response.end(
              `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>llm-cli update</title></head><body style="font:14px/1.5 ui-sans-serif,system-ui;background:#0f1115;color:#e6e8eb;padding:24px"><p>${payload.ok ? 'Update finished.' : 'Update did not finish.'}</p>${body}${
                payload.restartRequired ? '<p>Restart the profile to load the new version.</p>' : ''
              }<p><a href="/llm-cli/usage" style="color:#6fb3ff">back to the dashboard</a></p></body></html>`,
            )
          }
          if (!isLoopbackRequest(request)) {
            reply(403, { ok: false, output: 'the update endpoint answers this machine only' })
            return
          }
          if (String(request?.method ?? '').toUpperCase() !== 'POST') {
            reply(405, { ok: false, output: 'POST to this path to update' })
            return
          }
          // A cross-site form can post, but it cannot read the token, and a
          // cross-site fetch cannot set the header without a preflight.
          let token = String(request?.headers?.['x-llm-cli-update'] ?? '')
          if (!token) {
            const body = await readRequestBody(request)
            token = new URLSearchParams(body).get('token') ?? ''
          }
          const given = Buffer.from(token)
          const expected = Buffer.from(updates.actionToken)
          if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
            reply(403, { ok: false, output: 'a valid action token is required' })
            return
          }
          const result = await updates.apply()
          reply(200, { ...result, restartRequired: updates.restartRequired, status: updates.status() })
        },
      }),
    ]
    child.effect(() => () => {
      for (const dispose of disposers) dispose()
    })
    ctx.logger?.info?.('llm-cli: usage dashboard at /llm-cli/usage')
  })

  // The slash-command bridge is deliberately last: a missing host service
  // disables only the bridge and must never take the routes down with it.
  if (normalized.commandBridge) {
    let commandBridge
    try {
      commandBridge = createCommandBridge({
        ctx,
        logger: ctx.logger,
        // One store-use lease per catalog/session/command dispatch. The host
        // resolves the sticky binding and the bridge releases in `finally`.
        resolveLaunch: (request) => adapter.resolveBridgeLaunch(request),
      })

      // A provider bridge is optional at runtime. A construction failure is
      // logged and skipped; it must never disable the other providers or the
      // bridge itself.
      const registerSafely = (id, factory) => {
        try {
          commandBridge.registerProvider(id, factory())
        } catch (error) {
          ctx.logger?.warn?.(
            `llm-cli: command bridge provider "${id}" is unavailable: ${String(error?.message ?? error)}`,
          )
        }
      }

      // A lazily-created C3 map: only a command that actually runs touches the
      // host's session file.
      const lazySessions = (accessor) => ({
        get: (dshSessionId, provider) => accessor().get(dshSessionId, provider),
        set: (ref) => accessor().set(ref),
        remove: (dshSessionId, provider) => accessor().remove(dshSessionId, provider),
        resetWatermark: (dshSessionId, provider) => accessor().resetWatermark(dshSessionId, provider),
        load: () => accessor().load(),
        // The leased commit surface (addendum B6). A reduced/fake map without it
        // still gets the legacy set path so provider tests stay simple.
        commit: (ref, options) => {
          const map = accessor()
          return typeof map.commit === 'function' ? map.commit(ref, options) : map.set(ref)
        },
        taint: (dshSessionId, provider, options) => {
          const map = accessor()
          return typeof map.taint === 'function'
            ? map.taint(dshSessionId, provider, options)
            : undefined
        },
      })

      const ompRoute = normalized.providers.omp
      if (ompRoute) {
        registerSafely('omp', () => {
          // The provider bridge and the menu share the route's binary, shim
          // prefix, and cwd. The same spawn path keeps a Windows `.cmd` shim
          // launchable from both sides.
          const ompSpawn = (_bin, args, options) => spawnCommand(ompRoute, args, options)
          const loadCatalog = createOmpCatalogLoader({
            bin: ompRoute.bin,
            spawn: ompSpawn,
            cwd: normalized.cwd,
          })
          // Lazy on purpose: this is the same C3 map instance the OMP turn
          // adapter writes, but touching it would read the host's session file
          // on a mount that never selects OMP.
          const ompSessionMap = {
            get: (dshSessionId, provider) => adapter.ompSessions.map.get(dshSessionId, provider),
            set: (ref) => adapter.ompSessions.map.set(ref),
            remove: (dshSessionId, provider) => adapter.ompSessions.map.remove(dshSessionId, provider),
            resetWatermark: (dshSessionId, provider) => adapter.ompSessions.map.resetWatermark(dshSessionId, provider),
            load: () => adapter.ompSessions.map.load(),
          }
          return createOmpBridge({
            loadCatalog,
            spawn: ompSpawn,
            catalogCache: commandBridge.catalogCache,
            sessionMap: ompSessionMap,
            sessionDir: normalized.sessionDir,
            bin: ompRoute.bin,
          })
        })
      }

      const sharedSessions = lazySessions(() => adapter.cliSessions)
      const tuiOptions = normalized.commandPty !== undefined && normalized.commandTerminalType !== undefined
        ? { pty: normalized.commandPty, terminalType: normalized.commandTerminalType }
        : {}

      const grokRoute = normalized.providers.grok
      if (grokRoute) {
        registerSafely('grok', () => {
          const grokSpawn = (_bin, args, options) => spawnCommand(grokRoute, args, options)
          return createGrokBridge({
            sessions: sharedSessions,
            // The named facade owns every PTY this provider spawns and routes
            // its close through the bridge lifecycle instead of raw terminals.
            terminals: commandBridge.terminalServiceFor('grok'),
            spawnProcess: grokSpawn,
            bin: grokRoute.bin,
            binArgs: grokRoute.binArgs,
            // Per-operation account resolution (WP55): never a mount-time env.
            resolveLaunch: (request) => adapter.resolveCommandLaunch('grok', grokRoute, request),
            ...tuiOptions,
          })
        })
      }

      const opencodeRoute = normalized.providers.opencode
      if (opencodeRoute) {
        registerSafely('opencode', () => {
          const version = normalized.opencodeVersion ?? OPENCODE_PROBE_VERSION
          const server = normalized.opencodeServer
          const managerOptions = {
            spawnProcess: spawnCommand,
            killTree: killProcessTree,
            route: opencodeRoute,
            env: process.env,
            // Leave headroom under the command bridge's 10s catalog bound so a
            // hung startup can still settle into the shipped menu before the
            // host aborts the catalog load. Cleanup is bounded by the same
            // deadline inside the manager.
            startupTimeoutMs: 8000,
          }
          let manager
          try {
            manager = typeof normalized.opencodeServerManagerFactory === 'function'
              ? normalized.opencodeServerManagerFactory(managerOptions)
              : createOpencodeServerManager(managerOptions)
          } catch (error) {
            // A broken injection seam must not drop OpenCode from the bridge;
            // the managed wrapper will serve the static menu instead.
            ctx.logger?.warn?.(
              `llm-cli: OpenCode server manager unavailable: ${sanitizeServerReason(error)}`,
            )
          }
          const options = {
            manager,
            server,
            serverOwned: normalized.opencodeServerOwned,
            autoStart: normalized.opencodeServerAutoStart,
            profileKey: opencodeServerProfileKey(opencodeRoute),
            sessions: sharedSessions,
            cwd: normalized.cwd,
            bin: opencodeRoute.bin,
            binArgs: opencodeRoute.binArgs,
            version,
            logger: ctx.logger,
            // Per-operation resolution. Managed OpenCode command transport is
            // not wired yet (WP44), so the bridge fails closed instead of
            // silently running a slash command in the ambient store.
            resolveLaunch: (request) => adapter.resolveCommandLaunch('opencode', opencodeRoute, request),
          }
          if (tuiOptions.pty !== undefined) {
            options.pty = tuiOptions.pty
            options.terminalType = tuiOptions.terminalType
          }
          // The managed wrapper loads the live server catalog lazily and falls
          // back to the shipped menu if startup or the catalog fails. Nothing
          // here starts a process during plugin apply.
          return createManagedOpencodeBridge(options)
        })
      }

      const hermesRoute = normalized.providers.hermes
      if (hermesRoute) {
        registerSafely('hermes', () => {
          // `spawnCommand` supplies the route's shim prefix. The provider adds
          // the profile flag itself, so the spawn route deliberately omits it.
          // The Hermes headless runner already prepends `binArgs`; strip that
          // copy so `spawnCommand` applies the shim prefix exactly once.
          const hermesPrefix = hermesRoute.binArgs ?? []
          const hermesSpawnRoute = { bin: hermesRoute.bin, binArgs: hermesPrefix }
          const hermesSpawn = (_bin, args, options) => {
            const alreadyPrefixed = hermesPrefix.length > 0
              && hermesPrefix.every((arg, index) => args[index] === arg)
            return spawnCommand(
              hermesSpawnRoute,
              alreadyPrefixed ? args.slice(hermesPrefix.length) : args,
              options,
            )
          }
          return createHermesBridge({
            sessions: sharedSessions,
            bin: hermesRoute.bin,
            binArgs: hermesRoute.binArgs,
            spawn: hermesSpawn,
            cwd: normalized.cwd,
            profile: hermesRoute.profile,
            // Per-operation account resolution; never captured at mount.
            resolveLaunch: (request) => adapter.resolveCommandLaunch('hermes', hermesRoute, request),
            ...tuiOptions,
          })
        })
      }

      const codexRoute = normalized.providers.codex
      if (codexRoute) {
        registerSafely('codex', () => {
          const codexSpawn = (_bin, args, options) => spawnCommand(
            codexRoute,
            codexRoute.appServerArgs ?? args,
            options,
          )
          // The same C3 map and thread seam the Codex turn adapter uses, so a
          // command resumes the thread a turn created.
          const codexSessions = {
            get: (dshSessionId, provider) => adapter.codexSessions.map.get(dshSessionId, provider),
            set: (ref) => adapter.codexSessions.map.set(ref),
            commit: (ref, options) => {
              const map = adapter.codexSessions.map
              return typeof map.commit === 'function' ? map.commit(ref, options) : map.set(ref)
            },
            remove: (dshSessionId, provider) => adapter.codexSessions.map.remove(dshSessionId, provider),
            resetWatermark: (dshSessionId, provider) => adapter.codexSessions.map.resetWatermark(dshSessionId, provider),
            load: () => adapter.codexSessions.map.load(),
          }
          return createCodexBridge({
            sessions: codexSessions,
            ensureThread: (input) => adapter.codexSessions.ensureThread(input),
            bin: codexRoute.bin,
            binArgs: codexRoute.binArgs,
            spawn: codexSpawn,
            cwd: normalized.cwd,
            resolveLaunch: (request) => adapter.resolveCommandLaunch('codex', codexRoute, request),
            ...tuiOptions,
          })
        })
      }

      setCommandBridge(ctx, commandBridge)
      if (typeof ctx.effect !== 'function') {
        throw new Error('command bridge: the plugin context does not expose effect()')
      }
      // A bridge without this effect could never be torn down. If registering
      // the effect throws, the catch disposes the bridge and clears its map
      // entry instead of leaking listeners and registrations.
      ctx.effect(() => () => commandBridge.dispose())
      ctx.logger?.info?.(
        `llm-cli: command bridge ready (${Object.keys(commandBridge.providers).length} provider bridges)`,
      )
    } catch (error) {
      if (commandBridge !== undefined) {
        void commandBridge.dispose().catch(() => {})
      }
      setCommandBridge(ctx, undefined)
      ctx.logger?.warn?.(
        `llm-cli: command bridge disabled: ${String(error?.message ?? error)}`,
      )
    }
  }

  ctx.logger?.info?.(
    `llm-cli: registered routes ${routeNames.join(', ')}`,
  )
}

/** Parse-cache counters used by the efficiency suite to prove bounded work. */
function usageCacheStats() {
  return {
    summarizeCalls: summarizeCodexEventsCalls,
    sourceReads: usageParseReads,
    grok: grokSessionCache.stats(),
    codex: rolloutCache.stats(),
    omp: ompSessionCache.stats(),
  }
}

export {
  buildTools,
  CliAdapter,
  codexBinCandidates,
  compareVersions,
  computePlans,
  createProviderSignoutConfirm,
  createTurnStdoutWindow,
  currentVersion,
  describeRoutes,
  detectInstall,
  downloadHermesInstaller,
  normalizeConfig,
  parseDeviceInfo,
  parseHermesConfigYaml,
  probeEnv,
  periodWindow,
  providerLinks,
  parseGrokLine,
  readGrokCliUsage,
  readGrokModelLimits,
  readCodexCliUsage,
  readLiveCodexLimits,
  readOmpCliUsage,
  readHermesCliUsage,
  readHermesQuotas,
  parseHermesInsights,
  resolveWindowsShim,
  summarizeCodexEvents,
  updateCommand,
  UpdateManager,
  readCodexModelList,
  renderUsageHtml,
  SignInManager,
  toOpencodeCliUsage,
  usageCacheStats,
  usageSourceKey,
  UsageLedger,
  windowCliUsage,
  windowGrokUsage,
}
