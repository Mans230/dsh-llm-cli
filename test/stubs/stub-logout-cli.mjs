/**
 * Fake logout surfaces for the sign-out tests. The credential store is a JSON
 * file named by STUB_STORE, so both the status probe and the RPC/logout paths
 * observe the same state.
 *
 *   node stub-logout-cli.mjs auth list
 *   node stub-logout-cli.mjs auth logout <target> <credential>
 *   node stub-logout-cli.mjs models --json
 *   node stub-logout-cli.mjs --mode rpc --no-session
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const store = process.env.STUB_STORE ?? args.find((arg) => typeof arg === 'string' && arg.endsWith('.json'))

function readStore() {
  try {
    return JSON.parse(readFileSync(store, 'utf8'))
  } catch {
    return []
  }
}

function writeStore(rows) {
  writeFileSync(store, JSON.stringify(rows))
}

function printList() {
  const rows = readStore()
  if (rows.length === 0) {
    process.stdout.write('No integrations\n')
    return
  }
  for (const row of rows) {
    process.stdout.write(`${row.target}      ${row.credential}      stored\n`)
  }
}

if (args.includes('--mode') && args.includes('rpc')) {
  const rows = readStore()
  const input = createInterface({ input: process.stdin })
  process.stdout.write(`${JSON.stringify({ type: 'ready', protocolVersion: 1 })}\n`)
  input.on('line', (line) => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message.type === 'get_logout_accounts') {
      const accounts = rows.map((row) => ({ credentialId: row.id, provider: row.target, label: row.credential }))
      process.stdout.write(`${JSON.stringify({ id: message.id, type: 'response', command: message.type, success: true, data: { accounts } })}\n`)
    } else if (message.type === 'logout') {
      const next = rows.filter((row) => row.id !== message.credentialId)
      rows.length = 0
      rows.push(...next)
      writeStore(rows)
      process.stdout.write(`${JSON.stringify({ id: message.id, type: 'response', command: message.type, success: true, data: {} })}\n`)
    }
  })
} else if (args[0] === 'auth' && args[1] === 'list') {
  printList()
} else if (args[0] === 'auth' && args[1] === 'logout') {
  const rows = readStore().filter((row) => !(row.target === args[2] && (args[3] === undefined || row.credential === args[3])))
  writeStore(rows)
  process.stdout.write(`Logged out of ${args[2]}\n`)
} else if (args[0] === 'models') {
  if (readStore().length === 0) {
    process.stdout.write('not logged in\n')
    process.exit(1)
  }
  process.stdout.write(`${JSON.stringify({ models: [{ id: 'stub-model' }] })}\n`)
} else {
  process.stderr.write(`stub-logout-cli: unknown command ${args.join(' ')}\n`)
  process.exit(2)
}
