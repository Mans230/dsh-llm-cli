/**
 * Fake CLI surfaces for provider-quota tests. The state file and call log are
 * named on argv so the probe's filtered environment cannot hide them.
 *
 *   node quota-stub.mjs <state.json> <calls.jsonl> usage --json [--provider p]
 *   node quota-stub.mjs <state.json> <calls.jsonl> auth list --format json
 *   node quota-stub.mjs <state.json> <calls.jsonl> auth export <target>
 *   node quota-stub.mjs <state.json> <calls.jsonl> app-server ...
 *
 * The state shape is intentionally small:
 *   { ompUsage, hermesUsage: { [provider]: payload }, openCodeList,
 *     openCodeExport: { [target]: rows }, failUsage, codexRateLimits,
 *     codexError }
 * The log records argv only; an exported secret must never reach it.
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const stateFile = process.argv[2]
const logFile = process.argv[3]
const args = process.argv.slice(4)

function readState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch {
    return {}
  }
}

function record(entry) {
  appendFileSync(logFile, `${JSON.stringify(entry)}\n`)
}

const cmd = args[0]

if (cmd === 'app-server') {
  const input = createInterface({ input: process.stdin })
  input.on('line', (line) => {
    let packet
    try {
      packet = JSON.parse(line)
    } catch {
      return
    }
    const state = readState()
    if (packet.id === 1) {
      process.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`)
    } else if (packet.id === 2) {
      if (state.codexError) {
        process.stdout.write(`${JSON.stringify({ id: 2, error: state.codexError })}\n`)
      } else {
        process.stdout.write(`${JSON.stringify({ id: 2, result: { rateLimits: state.codexRateLimits ?? {} } })}\n`)
      }
    }
  })
} else {
  record({ argv: args })
  if (cmd === 'usage') {
    const state = readState()
    if (state.failUsage) {
      process.stderr.write('usage failed\n')
      process.exit(1)
    }
    const providerIndex = args.indexOf('--provider')
    const provider = providerIndex >= 0 ? args[providerIndex + 1] : undefined
    const payload = provider
      ? state.hermesUsage?.[provider]
      : state.ompUsage
    if (payload === undefined) {
      process.stderr.write('no usage\n')
      process.exit(1)
    }
    process.stdout.write(`${JSON.stringify(payload)}\n`)
    process.exit(0)
  }
  if (cmd === 'auth' && args[1] === 'list') {
    process.stdout.write(`${JSON.stringify(readState().openCodeList ?? [])}\n`)
    process.exit(0)
  }
  if (cmd === 'auth' && args[1] === 'export') {
    const target = args[2]
    const exports = readState().openCodeExport ?? {}
    process.stdout.write(`${JSON.stringify(exports[target] ?? [])}\n`)
    process.exit(0)
  }
  process.stderr.write(`quota-stub: unknown command ${args.join(' ')}\n`)
  process.exit(2)
}
