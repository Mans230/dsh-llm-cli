/**
 * Lock-holder fixture for the cross-process lock suite.
 *
 * Config (argv[2] JSON):
 *   {lockRoot, kind: 'store'|'file', scope?, file?, mode?, prefix, waitPath?,
 *    timeoutMs?}
 *
 * Writes `<prefix>.acquired`, optionally waits for `waitPath`, releases, then
 * writes `<prefix>.released`. Failures write `<prefix>.error` and exit 2 so the
 * parent can distinguish refusal from "never started".
 */
import { existsSync, writeFileSync } from 'node:fs'
import { createStoreLocks } from '../../../src/accounts/locks.js'

const config = JSON.parse(process.argv[2] ?? '{}')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(file) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (existsSync(file)) return
    await delay(20)
  }
  throw new Error('child barrier timed out')
}

function marker(suffix) {
  return `${config.prefix}.${suffix}`
}

function record(lease) {
  return {
    pid: process.pid,
    id: lease.id,
    key: lease.key,
    mode: lease.mode,
    owner: lease.owner,
  }
}

const locks = createStoreLocks({
  lockRoot: config.lockRoot,
  timeoutMs: config.timeoutMs ?? Number(process.env.DSH_LOCK_TIMEOUT_MS ?? '5000'),
})

try {
  if (config.kind === 'file') {
    await locks.withRegistryWrite(
      config.file,
      async (lease) => {
        writeFileSync(marker('acquired'), JSON.stringify(record(lease)))
        if (config.waitPath) await waitFor(config.waitPath)
      },
      { timeoutMs: config.timeoutMs },
    )
  } else {
    const lease = await locks.acquire(config.scope, { mode: config.mode })
    writeFileSync(marker('acquired'), JSON.stringify(record(lease)))
    if (config.waitPath) await waitFor(config.waitPath)
    await lease.release()
  }
  writeFileSync(marker('released'), '1')
  await locks.dispose()
  process.exit(0)
} catch (error) {
  writeFileSync(
    marker('error'),
    JSON.stringify({ name: error?.name, code: error?.code, message: error?.message }),
  )
  process.exit(2)
}
