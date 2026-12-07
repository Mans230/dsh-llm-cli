/**
 * WP31 host spawn binding.
 *
 * A real echo-env subprocess proves the selected account reaches a turn:
 * the managed `CODEX_HOME`, the OMP/Hermes profile argv prefix, and the store
 * lease. With no selection (or `<provider>:default`) the legacy launch stays
 * byte-identical and takes no lease. A second selection never retargets an
 * existing logical session, and a build/spawn failure or abort releases the
 * lease. Every fixture is a scratch directory; no user state is touched.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mount, drain, turn, textOf } from './_harness.mjs'
import { assert, assertEqual, assertMatch } from './_assert.mjs'
import { createAccountRegistry } from '../src/accounts/registry.js'
import { createOmpNativeRpc } from '../src/accounts/wiring.js'

const root = mkdtempSync(join(tmpdir(), 'dsh-wp31-host-'))
const accountsFile = join(root, 'accounts.json')
const lockRoot = join(root, '.llm-cli-locks')
const homeA = join(root, 'codex-a')
const homeB = join(root, 'codex-b')
mkdirSync(homeA)
mkdirSync(homeB)

const cli = join(root, 'echo-env.mjs')
const wrapper = join(root, 'echo-bin.mjs')
const wrapperCmd = join(root, 'echo-bin.cmd')
writeFileSync(wrapperCmd, `@echo off\r\n"${process.execPath}" "${wrapper}" %*`, 'utf8')
writeFileSync(wrapper, `
import { spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
const rest = []
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--profile' || args[index] === '-p') { index += 1; continue }
  rest.push(args[index])
}
const result = spawnSync(process.execPath, rest, {
  env: { ...process.env, WP31_ARGV: JSON.stringify(args) },
  encoding: 'utf8',
})
process.stdout.write(result.stdout ?? '')
process.stderr.write(result.stderr ?? '')
process.exit(result.status ?? 1)
`, 'utf8')
writeFileSync(cli, `
import { readdirSync } from 'node:fs'
const lockDir = process.argv[2]
let names = []
try {
  names = readdirSync(lockDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /^use-.*\\.json$/.test(entry.name))
    .map((entry) => entry.name)
} catch {}
const locks = names.length
const env = {
  CODEX_HOME: process.env.CODEX_HOME ?? null,
  GROK_HOME: process.env.GROK_HOME ?? null,
  OMP_PROFILE: process.env.OMP_PROFILE ?? null,
  HERMES_PROFILE: process.env.HERMES_PROFILE ?? null,
  HERMES_HOME: process.env.HERMES_HOME ?? null,
}
let rawArgv = []
try { rawArgv = JSON.parse(process.env.WP31_ARGV ?? '[]') } catch {}
console.log(JSON.stringify({ text: JSON.stringify({ env, argv: process.argv.slice(3), rawArgv, locks }) }))
console.log('RESULT')
`, 'utf8')

const codexRow = {
  id: 'codex:work',
  provider: 'codex',
  label: 'Codex work',
  authType: 'oauth',
  binding: { kind: 'codexHome', codexHome: homeA },
}
const codexOther = {
  id: 'codex:personal',
  provider: 'codex',
  label: 'Codex personal',
  authType: 'oauth',
  binding: { kind: 'codexHome', codexHome: homeB },
}
const ompRow = {
  id: 'omp:work',
  provider: 'omp',
  label: 'OMP work',
  authType: 'oauth',
  binding: { kind: 'ompCredential', providerId: 'openai-codex', credentialId: 1, profile: 'work' },
}
const hermesRow = {
  id: 'hermes:work',
  provider: 'hermes',
  label: 'Hermes work',
  authType: 'oauth',
  binding: { kind: 'hermesCredential', providerId: 'anthropic', entryId: 'abcdef', profile: 'team' },
}

const registry = createAccountRegistry({
  file: accountsFile,
  profileRoot: root,
  accountsRoots: [root],
})
await registry.upsert(codexRow)
await registry.upsert(codexOther)
await registry.upsert(ompRow)
await registry.upsert(hermesRow)

const parseEcho = (line) => {
  let event
  try { event = JSON.parse(line) } catch { return null }
  return typeof event?.text === 'string' && event.text.length > 0 ? { text: event.text } : null
}
const parseHermesEcho = (line) => {
  if (line.trim() === 'RESULT') return { terminal: true }
  return parseEcho(line)
}

/** One echo-env route per provider; the marker records the home/profile state. */
function providers(extra = {}) {
  return {
    grok: false,
    codex: {
      bin: wrapperCmd,
      buildArgs: () => [cli, lockRoot],
      parseLine: parseEcho,
      ...(extra.codex ?? {}),
    },
    omp: {
      bin: wrapperCmd,
      buildArgs: () => [cli, lockRoot],
      promptStdin: false,
      parseLine: parseEcho,
      ...(extra.omp ?? {}),
    },
    hermes: {
      bin: wrapperCmd,
      buildArgs: () => [cli, lockRoot],
      parseLine: parseHermesEcho,
      ...(extra.hermes ?? {}),
    },
  }
}

function readTrace(result) {
  assertEqual(result.error, null, `the turn completes: ${result.error}`)
  return JSON.parse(textOf(result))
}

function lockFiles() {
  try {
    return readdirSync(lockRoot, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /^use-.*\.json$/.test(entry.name))
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

const config = {
  accountsFile,
  accountsRoots: [root],
  sessionMapFile: join(root, 'sessions.json'),
  sessionDir: join(root, 'omp-sessions'),
  providers: providers(),
}

const sessions = { get: () => ({ header: { cwd: root } }) }
const mountEcho = (overrides = {}) => mount({ ...config, ...overrides }, { sessions })

// --- 1. Legacy no-selection launch is unchanged ----------------------------
{

  const mounted = mountEcho()
  const before = readTrace(await drain(mounted.adapter, {
    ...turn('codex', 'gpt-5'),
    sessionId: 'legacy-session',
  }))
  assertEqual(before.env.CODEX_HOME, process.env.CODEX_HOME ?? null, 'no selection inherits the ambient home')
  assertEqual(before.argv, [], 'no selection adds no argv prefix')
  assertEqual(before.locks, 0, 'unmanaged legacy launches take no store lease')
  assertEqual(lockFiles().length, 0, 'the legacy turn leaves no lock behind')
}

// --- 2. Selecting the display default is still legacy ---------------------
{
  await registry.select('codex', 'codex:default')
  const mounted = mountEcho()
  const trace = readTrace(await drain(mounted.adapter, {
    ...turn('codex', 'gpt-5'),
    sessionId: 'default-session',
  }))
  assertEqual(trace.env.CODEX_HOME, process.env.CODEX_HOME ?? null, 'codex:default restores legacy execution')
  assertEqual(trace.argv, [], 'codex:default adds no argv prefix')
  assertEqual(trace.locks, 0, 'codex:default takes no lease')
}

// --- 3. A fresh managed selection sets the home and holds the lease -------
{
  await registry.select('codex', 'codex:work')
  const mounted = mountEcho()
  const trace = readTrace(await drain(mounted.adapter, {
    ...turn('codex', 'gpt-5'),
    sessionId: 'work-session',
  }))
  assertEqual(trace.env.CODEX_HOME, homeA, 'the managed home reaches the child environment')
  assertEqual(trace.argv, [], 'a Codex home adds no profile argv')
  assert(trace.locks >= 1, 'the turn holds a store-use lease while the child is running')
  assertEqual(lockFiles().length, 0, 'the turn releases its lease in the end')
}

// --- 4. No mid-session switch: A sticks after B is selected ---------------
{
  await registry.select('codex', 'codex:personal')
  const mounted = mountEcho()
  const trace = readTrace(await drain(mounted.adapter, {
    ...turn('codex', 'gpt-5'),
    sessionId: 'work-session',
  }))
  assertEqual(trace.env.CODEX_HOME, homeA, 'the resumed session keeps its original managed home')
  const fresh = readTrace(await drain(mounted.adapter, {
    ...turn('codex', 'gpt-5'),
    sessionId: 'fresh-after-switch',
  }))
  assertEqual(fresh.env.CODEX_HOME, homeB, 'a fresh session uses the new selection')
}

// --- 5. OMP and Hermes profiles are applied once before the verb ----------
{
  await registry.select('omp', 'omp:work')
  await registry.select('hermes', 'hermes:work')
  const mounted = mountEcho()
  const omp = readTrace(await drain(mounted.adapter, {
    ...turn('omp', 'openai-codex/gpt-5'),
    sessionId: 'omp-session',
  }))
  assertEqual(omp.rawArgv.slice(0, 2), ['--profile', 'work'], 'the OMP profile precedes the CLI verb exactly once')
  assertEqual(omp.env.OMP_PROFILE, null, 'the managed OMP profile clears the ambient selector')
  const hermes = readTrace(await drain(mounted.adapter, {
    ...turn('hermes', 'claude-sonnet'),
    sessionId: 'hermes-session',
  }))
  assertEqual(hermes.rawArgv.slice(0, 2), ['-p', 'team'], 'the Hermes profile precedes the CLI verb exactly once')
  assertEqual(hermes.env.HERMES_PROFILE, null, 'the managed Hermes profile clears the ambient selector')
  assertEqual(hermes.env.HERMES_HOME, null, 'the managed Hermes profile clears the ambient home selector')
}

// --- 6. A failed planning/spawn path still releases the lease -------------
{
  await registry.select('codex', 'codex:work')
  const mounted = mountEcho({
    ...config,
    providers: providers({
      codex: { buildArgs: () => [123] },
    }),
  })
  const failed = await drain(mounted.adapter, {
    ...turn('codex', 'gpt-5'),
    sessionId: 'throw-session',
  })
  assertMatch(failed.error ?? '', /invalid CLI argument list/, 'the invalid argument list fails before spawn')
  assertEqual(lockFiles().length, 0, 'a planning/spawn throw releases the lease')
}

// --- 7. A mid-turn abort releases the lease -------------------------------
{
  const marker = join(root, 'started.txt')
  const slow = join(root, 'slow.mjs')
  writeFileSync(slow, `
import { writeFileSync } from 'node:fs'
writeFileSync(process.argv[2], 'started')
setTimeout(() => process.exit(0), 30000)
`, 'utf8')
  await registry.select('codex', 'codex:work')
  const mounted = mountEcho({
    ...config,
    providers: providers({
      codex: { buildArgs: () => [slow, marker] },
    }),
  })
  const controller = new AbortController()
  const run = drain(mounted.adapter, {
    ...turn('codex', 'gpt-5'),
    sessionId: 'abort-session',
    signal: controller.signal,
  })
  const deadline = Date.now() + 10_000
  while (!existsSync(marker) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert(existsSync(marker), 'the child started before the abort')
  controller.abort()
  const aborted = await run
  const abortedFinish = aborted.chunks.find((chunk) => chunk.type === 'finish')
  assertMatch(JSON.stringify(abortedFinish?.reason ?? aborted.error ?? ''), /abort/i, 'the aborted turn reports the abort')
  assertEqual(lockFiles().length, 0, 'a mid-turn abort releases the lease')
}

// --- 8. A complete turn leaves no lock file in the registry directory ----
{
  const mounted = mountEcho()
  await drain(mounted.adapter, turn('codex', 'gpt-5'))
  assert(!existsSync(join(root, 'accounts.json.lock')), 'no lock file is left in the registry directory')
}

// --- 9. OMP-native RPC framing, ready gating and session serialization -----
{
  const calls = []
  let nextChild = 0
  const spawn = (_route, args) => {
    const child = new EventEmitter()
    const stdin = new EventEmitter()
    const stdout = new EventEmitter()
    const childIndex = nextChild
    nextChild += 1
    stdout.setEncoding = () => {}
    stdin.write = (line) => {
      const frame = JSON.parse(line)
      calls.push({ args, frame })
      if (childIndex === 0) {
        // Answer only after ready; the fake never answers before it is sent.
        setImmediate(() => stdout.emit('data', `${JSON.stringify({ type: 'response', id: frame.id, success: true, data: { sessionId: 's1', args } })}\n`))
      }
    }
    child.stdin = stdin
    child.stdout = stdout
    child.stderr = new EventEmitter()
    child.stderr.resume = () => {}
    child.exitCode = null
    child.kill = () => { child.exitCode = 0 }
    setImmediate(() => stdout.emit('data', `${JSON.stringify({ type: 'ready' })}\n`))
    return child
  }
  const rpc = createOmpNativeRpc({ spawn, route: { bin: 'omp', binArgs: [] }, cwd: root, env: {} })
  const result = await rpc.rpc('get_session_stats', {}, {
    profile: 'work',
    sessionDir: join(root, 'sessions'),
    resume: 's1',
  })
  assertEqual(result.sessionId, 's1', 'the OMP response data resolves')
  assertEqual(
    calls[0].args,
    ['--profile', 'work', '--mode', 'rpc', '--session-dir', join(root, 'sessions'), '--resume', 's1'],
    'the native RPC emits the profile once and resumes the requested session',
  )
  assertEqual(calls[0].frame.type, 'get_session_stats', 'the OMP frame carries the method as type')
  assertEqual(typeof calls[0].frame.id, 'string', 'the OMP correlation id is a string')
  let refused = false
  try { await rpc.rpc('arbitrary_method', {}) } catch { refused = true }
  assert(refused, 'the OMP native RPC refuses methods outside its allowlist')
}

console.log('accounts-spawn-host: ok')
