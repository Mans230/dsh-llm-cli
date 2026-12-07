/**
 * Focused proof for the test-runner watchdog: a hanging suite must fail with a
 * bounded, clear result and its child tree must be gone afterwards.
 *
 * This suite does not hang: it gives the inner runner a 1s budget and its own
 * 20s wall-clock guard, then verifies the grandchild process is dead.
 */
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { assert, assertMatch } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const runner = join(here, 'run.mjs')
const fixtureDir = join(here, 'fixtures', 'runner', 'hanging-suite')
const outerGuardMs = 20_000
const innerTimeoutMs = 1_000

/** True when the OS still reports a live (non-zombie) process for `pid`. */
function isAlive(pid) {
  if (process.platform === 'linux') {
    try {
      // A killed grandchild can linger as a zombie until PID 1 reaps it;
      // kill(pid, 0) would still succeed, so inspect the process state.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return !/^\d+ \(.*\) Z/.test(stat)
    } catch {
      return false
    }
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but this user cannot signal it.
    return error?.code === 'EPERM'
  }
}

function killPid(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'dsh-runner-watchdog-'))
const pidFile = join(scratch, 'grandchild.pid')
try {
  const startedAt = Date.now()
  const child = spawn(process.execPath, [runner, '--dir', fixtureDir], {
    env: {
      ...process.env,
      DSH_TEST_SUITE_TIMEOUT_MS: String(innerTimeoutMs),
      DSH_WATCHDOG_PID_FILE: pidFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stdout = ''
  let stderr = ''
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr?.on('data', (chunk) => {
    stderr += chunk
  })

  const outcome = await new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(guard)
      resolve(value)
    }
    const guard = setTimeout(() => {
      killPid(child.pid)
      finish({ code: null, signal: 'outer-timeout' })
    }, outerGuardMs)
    child.once('error', (error) => finish({ code: null, signal: 'spawn-error', error }))
    child.once('close', (code, signal) => finish({ code, signal }))
  })

  const elapsedMs = Date.now() - startedAt
  const combined = `${stdout}\n${stderr}`
  assert(outcome.signal !== 'outer-timeout', 'the runner itself must not hang')
  assert(outcome.code !== 0, 'a hanging suite makes the runner exit non-zero')
  assert(Math.abs(outcome.code ?? 1) < 128, 'the runner exits with an ordinary failure code')
  assertMatch(combined, /did not finish within 1000ms; killed its process tree/, 'the timeout message is clear')
  assertMatch(combined, /0\/1 suites passed/, 'the hanging suite is reported as failed')
  assertMatch(combined, /timed out after 1000ms/, 'the summary names the timed-out suite')
  assert(elapsedMs < outerGuardMs, `the watchdog is bounded (took ${elapsedMs}ms)`)

  assert(existsSync(pidFile), 'the fixture recorded its grandchild pid')
  const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())
  assert(Number.isSafeInteger(grandchildPid) && grandchildPid > 0, 'the grandchild pid is valid')

  // Give the OS a moment to reap the killed tree, then require it to be dead.
  let alive = isAlive(grandchildPid)
  for (let attempt = 0; alive && attempt < 30; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    alive = isAlive(grandchildPid)
  }
  if (alive) killPid(grandchildPid)
  assert(!alive, 'the watchdog killed the hanging suite process tree')

  process.stdout.write('ok  accounts-runner-watchdog.test\n')
} finally {
  // Best-effort cleanup; never mask the assertion above.
  try {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      if (Number.isSafeInteger(pid) && pid > 0 && isAlive(pid)) killPid(pid)
    }
  } catch {
    // Ignore cleanup failures.
  }
  rmSync(scratch, { recursive: true, force: true })
}
