/**
 * Fake per-provider surfaces for the provider-link adapter tests. The credential
 * store and the call log are JSON files named on argv, because the status probe
 * spawns with a filtered environment.
 *
 *   node adapter-stub.mjs <state.json> <calls.jsonl> auth list [provider]
 *   node adapter-stub.mjs <state.json> <calls.jsonl> auth logout <target> <credential>
 *   node adapter-stub.mjs <state.json> <calls.jsonl> auth remove <provider> <id>
 *   node adapter-stub.mjs <state.json> <calls.jsonl> auth status <provider>
 *   node adapter-stub.mjs <state.json> <calls.jsonl> models --json
 *   node adapter-stub.mjs <state.json> <calls.jsonl> --mode rpc --no-session
 *
 * The store shape is per CLI:
 *   opencode: { opencode: { rows: [{ target, credential }] } }
 *   hermes:   { hermes: { rows: [{ provider, id, label, type }], statuses: {} } }
 *   omp:      { omp: { accounts: { [provider]: [{ credentialId, ... }] } },
 *               ompModels: { [provider]: [modelId] } }
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const stateFile = process.argv[2]
const logFile = process.argv[3]
const args = process.argv.slice(4)
const cmd = args[0]

function readState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch {
    return {}
  }
}

function writeState(state) {
  writeFileSync(stateFile, JSON.stringify(state, null, 2))
}

function record(entry) {
  appendFileSync(logFile, `${JSON.stringify(entry)}\n`)
}

function opencodeRows(state) {
  return state?.opencode?.rows ?? []
}

function hermesRows(state) {
  return state?.hermes?.rows ?? []
}

function printOpencodeList(state) {
  const rows = opencodeRows(state)
  if (rows.length === 0) {
    process.stdout.write('No integrations\n')
    return
  }
  for (const row of rows) {
    process.stdout.write(`${String(row.target).padEnd(18)}  ${String(row.credential).padEnd(28)} stored\n`)
  }
}

function printHermesList(state, provider) {
  const providers = provider ? [provider] : [...new Set(hermesRows(state).map((row) => row.provider))]
  for (const id of providers) {
    const pool = hermesRows(state).filter((row) => row.provider === id)
    process.stdout.write(`${id} (${pool.length} credentials):\n`)
    pool.forEach((row, index) => {
      process.stdout.write(
        `  #${index + 1}  ${String(row.label ?? 'account').padEnd(22)} ${String(row.type ?? 'oauth').padEnd(7)} id=${row.id} priority=${index} manual\n`,
      )
    })
  }
}

const HERMES_DISPLAY = {
  'openai-codex': 'OpenAI Codex',
  anthropic: 'Anthropic',
  nous: 'Nous Portal',
  openrouter: 'OpenRouter',
  'opencode-go': 'OpenCode Go',
  qwen: 'Qwen OAuth',
  minimax: 'MiniMax OAuth',
  deepseek: 'DeepSeek',
  xai: 'xAI / Grok',
}

/** `hermes status --full`: one ✓/✗ row per provider, including uncurated ones. */
function printHermesStatus(state) {
  if (typeof state?.hermes?.fullStatus === 'string') {
    process.stdout.write(state.hermes.fullStatus)
    return
  }
  for (const row of hermesRows(state)) {
    const label = HERMES_DISPLAY[row.provider] ?? row.provider
    const text = state.hermes.statuses?.[row.provider] ?? 'logged in'
    const mark = /expired|logged out|invalid|error|revoked/i.test(text) ? '✗' : '✓'
    process.stdout.write(`  ${label}  ${mark} ${mark === '✓' ? text : `not ${text}`}\n`)
  }
}

function ompModels(state) {
  const models = []
  for (const [provider, ids] of Object.entries(state?.ompModels ?? {})) {
    for (const id of ids) {
      models.push({ selector: `${provider}/${id}`, provider, id, kind: 'chat', name: id })
    }
  }
  return models
}

if (cmd === '--mode' && args[1] === 'rpc') {
  const input = createInterface({ input: process.stdin })
  process.stdout.write(`${JSON.stringify({ type: 'ready' })}\n`)
  input.on('line', (line) => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    record({ rpc: message })
    const state = readState()
    if (message.type === 'get_logout_accounts') {
      const accounts = (state?.omp?.accounts?.[message.providerId] ?? []).map((account) => ({ ...account }))
      process.stdout.write(`${JSON.stringify({ id: message.id, type: 'response', command: message.type, success: true, data: { accounts } })}\n`)
    } else if (message.type === 'logout') {
      const accounts = state?.omp?.accounts ?? {}
      accounts[message.providerId] = (accounts[message.providerId] ?? [])
        .filter((account) => account.credentialId !== message.credentialId)
      if (accounts[message.providerId].length === 0) {
        delete accounts[message.providerId]
        const models = state?.ompModels ?? {}
        delete models[message.providerId]
      }
      writeState(state)
      process.stdout.write(`${JSON.stringify({ id: message.id, type: 'response', command: message.type, success: true, data: {} })}\n`)
    }
  })
} else {
  record({ argv: args })
  if (cmd === 'status' && (args[1] === '--full' || args.length === 1)) {
    printHermesStatus(readState())
    process.exit(0)
  }
  if (cmd === 'auth' && args[1] === 'list') {
    const state = readState()
    if (state.hermes) printHermesList(state, args[2])
    else printOpencodeList(state)
    process.exit(0)
  }
  if (cmd === 'auth' && args[1] === 'logout') {
    const state = readState()
    if (Array.isArray(state?.hermes?.rows)) {
      state.hermes.rows = hermesRows(state).filter((row) => row.provider !== args[2])
      state.hermes.statuses = { ...(state.hermes.statuses ?? {}), [args[2]]: 'logged out' }
    } else if (Array.isArray(state?.opencode?.rows)) {
      state.opencode.rows = opencodeRows(state).filter(
        (row) => !(row.target === args[2] && (args[3] === undefined || row.credential === args[3])),
      )
    }
    writeState(state)
    process.stdout.write(`Logged out ${args[2]}.\n`)
    process.exit(0)
  }
  if (cmd === 'auth' && args[1] === 'remove') {
    const state = readState()
    state.hermes.rows = hermesRows(state).filter((row) => !(row.provider === args[2] && row.id === args[3]))
    state.hermes.statuses = { ...(state.hermes.statuses ?? {}), [args[2]]: 'logged out' }
    writeState(state)
    process.stdout.write(`Removed ${args[2]} credential ${args[3]}.\n`)
    process.exit(0)
  }
  if (cmd === 'auth' && args[1] === 'status') {
    const statuses = readState()?.hermes?.statuses ?? {}
    process.stdout.write(`${args[2]}: ${statuses[args[2]] ?? 'logged out'}\n`)
    process.exit(0)
  }
  if (cmd === 'models') {
    process.stdout.write(`${JSON.stringify({ models: ompModels(readState()) })}\n`)
    process.exit(0)
  }
  if (cmd === 'login' || (cmd === 'auth' && args[1] === 'add')) {
    process.stdout.write('ok\n')
    process.exit(0)
  }
  process.stderr.write(`adapter-stub: unknown command ${args.join(' ')}\n`)
  process.exit(2)
}
