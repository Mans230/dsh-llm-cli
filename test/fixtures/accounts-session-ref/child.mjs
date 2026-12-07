/**
 * Session-ref fixture for the cross-process suite.
 *
 * Config (argv[2] JSON):
 *   {file, lockRoot, action: 'commit'|'read', ref?, binding?, prefix,
 *    holdBeforeRename?, releasePath?, timeoutMs?}
 *
 * The fixture opens a real session map in leased async mode with an injected
 * lock domain, writes `<prefix>.ready`, optionally pauses synchronously inside
 * the unique-temp write while holding the file lease, performs one operation
 * and writes `<prefix>.done` on success or `<prefix>.error` plus exit 2.
 */
import { existsSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { createSessionMap } from '../../../src/command-bridge/session-map.js'
import { createStoreLocks } from '../../../src/accounts/locks.js'

const config = JSON.parse(process.argv[2] ?? '{}')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function marker(suffix) {
  return `${config.prefix}.${suffix}`
}

async function waitFor(file) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (existsSync(file)) return
    await delay(20)
  }
  throw new Error('child barrier timed out')
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function waitForSync(file) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (existsSync(file)) return
    sleepSync(10)
  }
  throw new Error('child rename barrier timed out')
}

const locks = createStoreLocks({
  lockRoot: config.lockRoot,
  timeoutMs: config.timeoutMs ?? 5000,
})

const hooks = {}
if (config.holdBeforeRename) {
  hooks.beforeRename = (temp) => {
    writeFileSync(marker('renaming'), JSON.stringify({ temp: basename(temp) }))
    waitForSync(config.releasePath)
  }
}

const map = createSessionMap({
  file: config.file,
  locks,
  lockRoot: config.lockRoot,
  async: true,
  now: () => config.now ?? 1000,
  ...(Object.keys(hooks).length > 0 ? { __test: hooks } : {}),
})

try {
  writeFileSync(marker('ready'), '1')

  let value
  if (config.action === 'commit') {
    value = await map.commit(config.ref, {
      accountBinding: config.binding,
      timeoutMs: config.timeoutMs,
    })
  } else if (config.action === 'read') {
    value = map.get(config.ref.dshSessionId, config.ref.provider)
  } else {
    throw new Error(`unknown action ${config.action}`)
  }

  writeFileSync(marker('done'), JSON.stringify({ ok: true, value }))
  await locks.dispose()
  process.exit(0)
} catch (error) {
  writeFileSync(
    marker('error'),
    JSON.stringify({ name: error?.name, code: error?.code, message: error?.message }),
  )
  try {
    await locks.dispose()
  } catch {
    // The reported operation failure is the outcome that matters.
  }
  process.exit(2)
}
