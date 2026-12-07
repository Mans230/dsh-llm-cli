/**
 * Test runner: runs every `test/*.test.mjs` in its own process (so module-level
 * state such as model caches cannot leak between suites) and reports a summary.
 *
 * Each suite has a wall-clock watchdog. A suite that exceeds the budget is
 * reported as a failure and its process tree is killed, so one hang cannot
 * freeze the whole run. Suites still run sequentially, one at a time.
 *
 * Usage:
 *   npm test
 *   node test/run.mjs                    # all suites under test/
 *   node test/run.mjs --dir <dir>        # run suites from another directory
 *
 * Environment:
 *   DSH_TEST_SUITE_TIMEOUT_MS  per-suite budget in ms (default 120000).
 *                              Set to 0 to disable the watchdog.
 *   DSH_TEST_SUITE_DIR         alternative suite directory (same as --dir).
 */
import { readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SUITE_TIMEOUT_MS = 120_000

/** Parse `--dir <path>` / `--dir=<path>` from argv. */
function suiteDirFromArgs(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dir') return argv[index + 1]
    if (arg.startsWith('--dir=')) return arg.slice('--dir='.length)
  }
  return undefined
}

/** A finite, non-negative integer from an env/CLI string, or the fallback. */
function integerOption(value, fallback) {
  if (value === undefined || value === '') return fallback
  const numeric = Number(value)
  if (!Number.isSafeInteger(numeric) || numeric < 0) return fallback
  return numeric
}

const requestedDir = suiteDirFromArgs(process.argv.slice(2)) ?? process.env.DSH_TEST_SUITE_DIR
// An explicit directory is resolved against the caller's cwd, like a normal CLI
// argument; the default remains this runner's own directory.
const suiteDir = requestedDir ? resolve(process.cwd(), requestedDir) : here
const configuredTimeout = integerOption(
  process.env.DSH_TEST_SUITE_TIMEOUT_MS,
  DEFAULT_SUITE_TIMEOUT_MS,
)
const timeoutMs = configuredTimeout === 0 ? Infinity : configuredTimeout

let files
try {
  files = readdirSync(suiteDir)
    .filter((file) => file.endsWith('.test.mjs'))
    .sort()
} catch (error) {
  process.stderr.write(`cannot read suite directory ${suiteDir}: ${String(error?.message ?? error)}\n`)
  process.exit(1)
}

if (files.length === 0) {
  process.stderr.write(`no *.test.mjs suites found in ${suiteDir}\n`)
  process.exit(1)
}

/**
 * Kill the child and every process it spawned.
 *
 * Windows has no process-group signal: `taskkill /T` walks the recorded child
 * tree. POSIX starts each suite in its own process group (`detached`) so a
 * single negative-PID signal reaches grandchildren as well. The direct kill is
 * only a fallback; it cannot reach orphaned grandchildren, which is why the
 * group/tree path is attempted first.
 */
function killProcessTree(child) {
  if (!child || typeof child.pid !== 'number') return
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    if (result.error || result.status !== 0) {
      try {
        child.kill('SIGKILL')
      } catch {
        // The process may have exited between the timeout and the kill.
      }
    }
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // The process group may already be gone.
    }
  }
}

/**
 * Run one suite to completion, a failure, or the watchdog deadline.
 *
 * @returns {Promise<{file: string, ok: boolean, timedOut: boolean, code?: number|null, signal?: string|null, error?: Error}>}
 */
function runSuite(file) {
  return new Promise((resolveRun) => {
    let child
    let settled = false
    let timedOut = false
    let timer
    let forceSettleTimer

    const finish = (outcome) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (forceSettleTimer !== undefined) clearTimeout(forceSettleTimer)
      resolveRun({
        file,
        ok: outcome.ok === true,
        timedOut,
        code: outcome.code,
        signal: outcome.signal,
        error: outcome.error,
      })
    }

    try {
      child = spawn(process.execPath, [join(suiteDir, file)], {
        stdio: 'inherit',
        // POSIX needs a new process group so the tree kill reaches grandchildren.
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      finish({ ok: false, error })
      return
    }

    if (Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        timedOut = true
        process.stdout.write(
          `\n!!! ${file} did not finish within ${timeoutMs}ms; killed its process tree\n`,
        )
        killProcessTree(child)
        // A killed child normally emits `close`. If the handle is wedged, do
        // not let the runner wait forever for that event.
        forceSettleTimer = setTimeout(() => finish({ ok: false }), 5_000)
        forceSettleTimer.unref?.()
      }, timeoutMs)
    }

    child.once('error', (error) => finish({ ok: false, error }))
    child.once('close', (code, signal) => {
      finish({ ok: !timedOut && code === 0, code, signal })
    })
  })
}

const failures = []
const timedOut = []
for (const file of files) {
  process.stdout.write(`\n--- ${file}\n`)
  const result = await runSuite(file)
  if (!result.ok) {
    failures.push(file)
    if (result.timedOut) timedOut.push(file)
    if (result.error) {
      process.stdout.write(`!!! ${file} could not start: ${String(result.error?.message ?? result.error)}\n`)
    }
  }
}

process.stdout.write(`\n${files.length - failures.length}/${files.length} suites passed\n`)
if (failures.length > 0) {
  process.stdout.write(`failed: ${failures.join(', ')}\n`)
  if (timedOut.length > 0) {
    process.stdout.write(`timed out after ${timeoutMs}ms: ${timedOut.join(', ')}\n`)
  }
  process.exit(1)
}
