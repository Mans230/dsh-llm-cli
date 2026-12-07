/**
 * Registry transaction concurrency.
 *
 * Real two-process tests for the WP14 write lease: a loser must not reload
 * under another process's rename or clobber its row. The suite also covers
 * concurrent remove/upsert/select, unique per-writer temp names, rename-failure
 * cleanup and rollback, corrupt/future bytes retained, degraded write refusal,
 * and a no-op removal that does not touch the file.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createAccountRegistry } from '../src/accounts/registry.js'
import { createStoreLocks } from '../src/accounts/locks.js'
import { assert, assertEqual } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = join(here, 'fixtures', 'accounts-registry', 'child.mjs')
const base = mkdtempSync(join(tmpdir(), 'dsh-accounts-registry-concurrency-'))
const profileRoot = join(base, 'profile')
mkdirSync(profileRoot, { recursive: true })
const lockRoot = join(base, 'locks')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const liveChildren = new Set()

const fileFor = (name) => join(base, `${name}.json`)

function codexAccount(id, overrides = {}) {
  const slug = id.slice(id.indexOf(':') + 1)
  return {
    id,
    provider: 'codex',
    label: slug,
    binding: { kind: 'codexHome', codexHome: join(profileRoot, `.${slug}`) },
    authType: 'oauth',
    source: 'manual',
    ...overrides,
  }
}

function killPid(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
}

function startChild(config) {
  const child = spawn(process.execPath, [fixture, JSON.stringify(config)], {
    stdio: 'ignore',
    windowsHide: true,
    detached: process.platform !== 'win32',
  })
  liveChildren.add(child)
  const done = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      liveChildren.delete(child)
      resolve({ code, signal, pid: child.pid })
    })
  })
  done.catch(() => {})
  return { child, done }
}

async function waitForFile(file, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        return {}
      }
    }
    await delay(20)
  }
  throw new Error(`timed out waiting for ${file}`)
}

function marker(prefix, suffix) {
  return `${prefix}.${suffix}`
}

function tempSiblings(file) {
  const prefix = `${basename(file)}.`
  return readdirSync(dirname(file)).filter((name) => name.startsWith(prefix) && name.endsWith('.tmp'))
}

async function expectCode(code, fn, label) {
  try {
    await fn()
  } catch (error) {
    assertEqual(error?.code, code, label)
    return error
  }
  throw new Error(`assertion failed: ${label} (did not throw)`)
}

async function scenario(name, fn) {
  try {
    await fn()
  } catch (error) {
    throw new Error(`${name}: ${error?.stack ?? error}`)
  }
  process.stdout.write(`ok ${name}\n`)
}

try {
  await scenario('two-process barrier prevents a lost update', async () => {
    const file = fileFor('lost-update')
    const releasePath = join(base, 'lost-update-release')
    const holderPrefix = join(base, 'lost-update-holder')
    const contenderPrefix = join(base, 'lost-update-contender')

    const holder = startChild({
      file,
      profileRoot,
      lockRoot,
      action: 'upsert',
      id: 'codex:holder',
      prefix: holderPrefix,
      holdBeforeRename: true,
      releasePath,
    })
    const held = await waitForFile(marker(holderPrefix, 'renaming'))
    assert(/\.tmp$/.test(held.temp), 'the holder pauses with a unique temp file before rename')
    assert(!existsSync(file), 'the holder has not replaced the target before its rename')

    // While the holder owns the file lease, a second process with a short
    // budget must refuse. If the lease were missing it would enter its own
    // rename, and the holder's later rename would erase that row.
    const contender = startChild({
      file,
      profileRoot,
      lockRoot,
      action: 'upsert',
      id: 'codex:contender',
      prefix: contenderPrefix,
      timeoutMs: 500,
    })
    const contended = await contender.done
    assertEqual(contended.code, 2, 'the contender is refused while the holder owns the file lease')
    const refused = await waitForFile(marker(contenderPrefix, 'error'))
    assertEqual(refused.code, 'CONFLICT', 'the refused contender reports CONFLICT')
    assert(!existsSync(marker(contenderPrefix, 'done')), 'the refused contender never committed')

    writeFileSync(releasePath, 'go')
    assertEqual((await holder.done).code, 0, 'the holder releases and commits cleanly')

    // The same operation now succeeds after admission and must reload the
    // holder's committed row before adding its own.
    const retryPrefix = join(base, 'lost-update-retry')
    const retry = startChild({
      file,
      profileRoot,
      lockRoot,
      action: 'upsert',
      id: 'codex:contender',
      prefix: retryPrefix,
    })
    assertEqual((await retry.done).code, 0, 'the contender commits after the holder releases')

    const ids = JSON.parse(readFileSync(file, 'utf8')).accounts.map((row) => row.id).sort()
    assertEqual(ids, ['codex:contender', 'codex:holder'], 'both process writes survive the transaction')
    assertEqual(tempSiblings(file), [], 'neither process leaves a temp file behind')
  })

  await scenario('concurrent remove, upsert and select all survive', async () => {
    const file = fileFor('mixed')
    const locks = createStoreLocks({ lockRoot })
    const registry = createAccountRegistry({ file, profileRoot, locks, now: () => 1000 })
    await registry.upsert(codexAccount('codex:keep-me'))
    await registry.upsert(codexAccount('codex:remove-me'))
    await registry.upsert(codexAccount('codex:select-me'))
    await registry.select('codex', 'codex:remove-me')
    await locks.dispose()

    const startPath = join(base, 'mixed-start')
    const runs = [
      {
        prefix: join(base, 'mixed-upsert'),
        child: startChild({
          file,
          profileRoot,
          lockRoot,
          action: 'upsert',
          id: 'codex:added',
          prefix: join(base, 'mixed-upsert'),
          startPath,
        }),
      },
      {
        prefix: join(base, 'mixed-remove'),
        child: startChild({
          file,
          profileRoot,
          lockRoot,
          action: 'remove',
          id: 'codex:remove-me',
          prefix: join(base, 'mixed-remove'),
          startPath,
        }),
      },
      {
        prefix: join(base, 'mixed-select'),
        child: startChild({
          file,
          profileRoot,
          lockRoot,
          action: 'select',
          selectId: 'codex:keep-me',
          prefix: join(base, 'mixed-select'),
          startPath,
        }),
      },
    ]
    for (const run of runs) await waitForFile(marker(run.prefix, 'ready'))
    writeFileSync(startPath, 'go')
    for (const run of runs) {
      const exited = await run.child.done
      assertEqual(exited.code, 0, 'each concurrent registry mutation exits cleanly')
    }

    const stored = JSON.parse(readFileSync(file, 'utf8'))
    assertEqual(
      stored.accounts.map((row) => row.id).sort(),
      ['codex:added', 'codex:keep-me', 'codex:select-me'],
      'the upsert and removal both apply without erasing each other',
    )
    assertEqual(stored.selection, { codex: 'codex:keep-me' }, 'the select is committed over the removed row')
    assertEqual(tempSiblings(file), [], 'no temp file survives the three transactions')
  })

  await scenario('every writer uses a distinct temp name and cleans it up', async () => {
    const file = fileFor('unique-temp')
    const locks = createStoreLocks({ lockRoot })
    const seen = []
    const registry = createAccountRegistry({
      file,
      profileRoot,
      locks,
      now: () => 1000,
      __test: { beforeRename: (temp) => seen.push(temp) },
    })
    await Promise.all(
      Array.from({ length: 8 }, (_, index) => registry.upsert(codexAccount(`codex:temp${index}`))),
    )
    assertEqual(seen.length, 8, 'one temp path is observed per committed write')
    assertEqual(new Set(seen).size, 8, 'every write gets a unique temp name')
    const pattern = new RegExp(
      `^${escapeRegExp(basename(file))}\\.${process.pid}\\.[0-9a-f]{12}\\.tmp$`,
    )
    for (const temp of seen) {
      assert(pattern.test(basename(temp)), 'the temp name is per-process, random and beside the target')
      assert(!existsSync(temp), 'each temp is consumed by its rename')
    }
    assertEqual(tempSiblings(file), [], 'no temp file remains')
    await locks.dispose()
  })

  await scenario('rename failure cleans the temp, keeps bytes and rolls back memory', async () => {
    const file = fileFor('rename-failure')
    const locks = createStoreLocks({ lockRoot })
    let fail = false
    const seen = []
    const registry = createAccountRegistry({
      file,
      profileRoot,
      locks,
      now: () => 1000,
      __test: {
        beforeRename: (temp) => seen.push(temp),
        renameFile: (temp, target) => {
          if (fail) {
            const error = new Error('simulated rename failure')
            error.code = 'EIO'
            throw error
          }
          renameSync(temp, target)
        },
      },
    })
    await registry.upsert(codexAccount('codex:stable'))
    const before = readFileSync(file, 'utf8')

    fail = true
    await expectCode(
      'EIO',
      () => registry.upsert(codexAccount('codex:uncommitted')),
      'a failed rename rejects the mutation',
    )
    assertEqual(readFileSync(file, 'utf8'), before, 'the target bytes are unchanged after the failed rename')
    assertEqual(
      registry.list().map((row) => row.id),
      ['codex:stable'],
      'the in-memory view is rolled back to the bytes still on disk',
    )
    assertEqual(tempSiblings(file), [], 'the failed rename removes its temp file')
    const failedTemp = seen[seen.length - 1]
    assert(!existsSync(failedTemp), 'the failed temp is gone')

    fail = false
    await registry.upsert(codexAccount('codex:recovered'))
    assertEqual(
      registry.list().map((row) => row.id).sort(),
      ['codex:recovered', 'codex:stable'],
      'a later write succeeds and observes the earlier committed row',
    )
    assertEqual(tempSiblings(file), [], 'no temp file remains after recovery')
    await locks.dispose()
  })

  await scenario('corrupt and future bytes are retained and writes are refused', async () => {
    const corruptFile = fileFor('corrupt')
    const corruptBytes = '{"accounts": [ this is not json'
    writeFileSync(corruptFile, corruptBytes)
    const corruptLocks = createStoreLocks({ lockRoot })
    const corrupt = createAccountRegistry({
      file: corruptFile,
      profileRoot,
      locks: corruptLocks,
      now: () => 1000,
    })
    assertEqual(corrupt.degraded, true, 'a corrupt registry starts degraded')
    await expectCode(
      'REGISTRY_DEGRADED',
      () => corrupt.upsert(codexAccount('codex:blocked')),
      'upsert refuses a corrupt registry under the write lease',
    )
    await expectCode(
      'REGISTRY_DEGRADED',
      () => corrupt.remove('codex:absent'),
      'a no-op removal also refuses a corrupt registry',
    )
    assertEqual(readFileSync(corruptFile, 'utf8'), corruptBytes, 'the exact corrupt bytes are retained')
    await corruptLocks.dispose()

    const futureFile = fileFor('future')
    const futureBytes = JSON.stringify({
      version: 99,
      accounts: [codexAccount('codex:future')],
      selection: { codex: 'codex:future' },
    })
    writeFileSync(futureFile, futureBytes)
    const futureLocks = createStoreLocks({ lockRoot })
    const future = createAccountRegistry({ file: futureFile, profileRoot, locks: futureLocks, now: () => 1000 })
    assertEqual(future.degradedReason, 'version', 'a future schema is degraded, not downgraded')
    await expectCode(
      'REGISTRY_DEGRADED',
      () => future.select('codex', 'codex:future'),
      'select refuses a future-version registry',
    )
    assertEqual(readFileSync(futureFile, 'utf8'), futureBytes, 'the exact future-version bytes are retained')
    await futureLocks.dispose()

    // A healthy instance must also refuse when a foreign writer corrupts the
    // file after construction: the reload happens inside the lease.
    const lateFile = fileFor('late-corrupt')
    const lateLocks = createStoreLocks({ lockRoot })
    const late = createAccountRegistry({ file: lateFile, profileRoot, locks: lateLocks, now: () => 1000 })
    await late.upsert(codexAccount('codex:healthy'))
    const lateBytes = 'not json after the healthy write'
    writeFileSync(lateFile, lateBytes)
    await expectCode(
      'REGISTRY_DEGRADED',
      () => late.upsert(codexAccount('codex:after-corruption')),
      'a mutation reloads under the lease and notices external corruption',
    )
    assertEqual(readFileSync(lateFile, 'utf8'), lateBytes, 'the externally corrupted bytes are retained')
    await lateLocks.dispose()
  })

  await scenario('a no-op removal does not write the registry file', async () => {
    const file = fileFor('noop')
    const locks = createStoreLocks({ lockRoot })
    const registry = createAccountRegistry({ file, profileRoot, locks, now: () => 1000 })
    await registry.upsert(codexAccount('codex:stable'))
    const beforeBytes = readFileSync(file, 'utf8')
    const beforeStat = statSync(file)

    assertEqual(await registry.remove('codex:missing'), false, 'removing an absent row reports false')
    const afterRemoveBytes = readFileSync(file, 'utf8')
    const afterRemoveStat = statSync(file)
    assertEqual(afterRemoveBytes, beforeBytes, 'the no-op removal leaves the bytes unchanged')
    assertEqual(afterRemoveStat.mtimeMs, beforeStat.mtimeMs, 'the no-op removal does not replace the file')

    assertEqual(await registry.select('codex', null), null, 'clearing an absent selection is a no-op')
    assertEqual(readFileSync(file, 'utf8'), beforeBytes, 'the no-op select leaves the bytes unchanged')
    assertEqual(statSync(file).mtimeMs, beforeStat.mtimeMs, 'the no-op select does not replace the file')
    assertEqual(tempSiblings(file), [], 'no-op transactions leave no temp file')
    await locks.dispose()
  })

  process.stdout.write('accounts registry concurrency PASS\n')
} finally {
  for (const child of liveChildren) killPid(child.pid)
  await delay(50)
  rmSync(base, { recursive: true, force: true })
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
