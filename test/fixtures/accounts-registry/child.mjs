/**
 * Registry transaction fixture for the cross-process concurrency suite.
 *
 * Config (argv[2] JSON):
 *   {file, profileRoot, lockRoot, action: 'upsert'|'remove'|'select',
 *    id?, selectId?, label?, prefix, startPath?, holdBeforeRename?,
 *    releasePath?, timeoutMs?, now?}
 *
 * The fixture opens a real registry with an injected lock domain, writes a
 * `<prefix>.ready` marker, optionally waits on a two-process start barrier,
 * performs one mutation and writes `<prefix>.done` on success or
 * `<prefix>.error` plus exit 2 on failure.
 *
 * `holdBeforeRename` blocks synchronously inside the registry's unique-temp
 * write while the file lease is held. That is the deterministic lost-update
 * barrier: a second process must not reach its own rename until this holder
 * releases the lease.
 */
import { existsSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createAccountRegistry } from '../../../src/accounts/registry.js'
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

// The registry's save path is synchronous; block it without yielding so the
// writer lease stays held while the parent observes the barrier.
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

function codexAccount(id, label) {
  const slug = id.slice(id.indexOf(':') + 1)
  return {
    id,
    provider: 'codex',
    label: label ?? slug,
    binding: { kind: 'codexHome', codexHome: join(config.profileRoot, `.${slug}`) },
    authType: 'oauth',
    source: 'manual',
  }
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

const registry = createAccountRegistry({
  file: config.file,
  profileRoot: config.profileRoot,
  locks,
  now: () => config.now ?? 1000,
  ...(Object.keys(hooks).length > 0 ? { __test: hooks } : {}),
})

try {
  writeFileSync(marker('ready'), '1')
  if (config.startPath) await waitFor(config.startPath)

  let value
  if (config.action === 'upsert') value = await registry.upsert(codexAccount(config.id, config.label))
  else if (config.action === 'remove') value = await registry.remove(config.id)
  else if (config.action === 'select') value = await registry.select('codex', config.selectId)
  else throw new Error(`unknown action ${config.action}`)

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
    // The reported mutation failure is the outcome that matters.
  }
  process.exit(2)
}
