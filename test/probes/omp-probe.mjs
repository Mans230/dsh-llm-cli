/**
 * Regenerate the OMP slash-command catalog fixture.
 *
 * OMP exposes its command catalog over RPC mode: start `omp --mode rpc
 * --no-session` and request `get_available_commands`. This script does that,
 * redacts absolute paths and user-specific entries, and writes a stable JSON
 * fixture used by the command-bridge tests.
 *
 * Usage:
 *   node test/probes/omp-probe.mjs              # write fixtures/omp-commands.json
 *   node test/probes/omp-probe.mjs --print      # print the sanitized catalog
 *   node test/probes/omp-probe.mjs --all        # keep non-builtin commands too
 *   node test/probes/omp-probe.mjs --out FILE   # write somewhere else
 *
 * The probe is read-only: it uses --no-session, never writes config, and signs
 * nothing in or out.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

const outPath = resolve(value('--out') || join(here, 'fixtures', 'omp-commands.json'))
const keepAll = flag('--all')
const printOnly = flag('--print')

function ompBinary() {
  if (process.env.OMP_BIN) return process.env.OMP_BIN
  if (process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, 'omp', 'omp.exe')
  return 'omp'
}

function ompVersion() {
  try {
    const result = spawnSync(ompBinary(), ['--version'], { encoding: 'utf8', windowsHide: true })
    const match = String(result.stdout || result.stderr || '').match(/v?(\d+\.\d+\.\d+)/)
    return match ? match[1] : null
  } catch {
    return null
  }
}

function requestCatalog(timeoutMs = 60000) {
  const child = spawn(ompBinary(), ['--mode', 'rpc', '--no-session'], {
    cwd: process.env.TEMP || process.cwd(),
    env: process.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')

  return new Promise((resolvePromise, reject) => {
    let buffer = ''
    let stderr = ''
    let done = false
    const finish = (error, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { if (child.exitCode === null) child.kill() } catch { /* already gone */ }
      if (error) reject(error)
      else resolvePromise(value)
    }
    const timer = setTimeout(() => finish(new Error('omp RPC catalog request timed out')), timeoutMs)

    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      if (!done) finish(new Error(`omp exited before answering (exit ${code ?? 'unknown'})${stderr ? `: ${stderr.trim().slice(-300)}` : ''}`))
    })
    child.stderr.on('data', (chunk) => { stderr += chunk })

    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.type === 'ready') {
          child.stdin.write(`${JSON.stringify({ type: 'get_available_commands', id: 'catalog' })}\n`)
          continue
        }
        if (message.type === 'response' && message.id === 'catalog') {
          if (message.success === false) {
            finish(new Error(`get_available_commands failed: ${message.error ?? 'unknown error'}`))
            return
          }
          const commands = message.data?.commands
          if (!Array.isArray(commands) || commands.length === 0) {
            finish(new Error('get_available_commands returned no commands'))
            return
          }
          finish(null, commands)
        }
      }
    })
  })
}

/** Absolute paths are the only thing in this catalog that can leak a machine. */
function redact(text) {
  if (typeof text !== 'string') return text
  return text
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '<path>')
    .replace(/\/(?:Users|home|root)\/[^\s"'<>|]+/g, '<path>')
}

function sanitize(command, index) {
  const copy = {}
  for (const key of ['name', 'description', 'aliases', 'input', 'subcommands', 'source']) {
    if (command[key] === undefined) continue
    if (key === 'subcommands') {
      copy.subcommands = command.subcommands.map((sub) => ({
        name: sub.name,
        ...(sub.description ? { description: redact(sub.description) } : {}),
        ...(sub.usage ? { usage: redact(sub.usage) } : {}),
      }))
      continue
    }
    if (key === 'input') {
      copy.input = { ...command.input, ...(command.input?.hint ? { hint: redact(command.input.hint) } : {}) }
      continue
    }
    copy[key] = key === 'name' || key === 'source' || key === 'aliases'
      ? command[key]
      : redact(command[key])
  }
  if (!/^[a-z0-9][a-z0-9:._-]*$/i.test(copy.name || '')) {
    throw new Error(`unexpected command name at index ${index}: ${JSON.stringify(copy.name)}`)
  }
  return copy
}

const raw = await requestCatalog()
const commands = raw.map(sanitize)
const sources = {}
for (const command of commands) sources[command.source] = (sources[command.source] || 0) + 1

// Skills, custom commands and project files are the user's, not OMP's. They
// vary per machine, so the fixture keeps the builtin catalog plus counts.
const kept = keepAll ? commands : commands.filter((command) => command.source === 'builtin')
const excluded = {}
for (const command of commands) {
  if (kept.includes(command)) continue
  excluded[command.source] = (excluded[command.source] || 0) + 1
}

const fixture = {
  schemaVersion: 1,
  probe: 'omp --mode rpc --no-session; get_available_commands',
  ompVersion: ompVersion(),
  capturedAt: new Date().toISOString(),
  sanitization: keepAll
    ? 'Absolute paths replaced with <path>; non-builtin commands retained because --all was passed.'
    : 'Absolute paths replaced with <path>; non-builtin commands (skill/extension/custom/file) omitted as user-specific and counted under excludedSources.',
  commandCount: kept.length,
  sources,
  excludedSources: excluded,
  commands: kept,
}

const json = `${JSON.stringify(fixture, null, 2)}\n`
if (printOnly) {
  process.stdout.write(json)
} else {
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, json, 'utf8')
  process.stdout.write(`wrote ${outPath} (${kept.length} commands, sources: ${JSON.stringify(sources)})\n`)
}
