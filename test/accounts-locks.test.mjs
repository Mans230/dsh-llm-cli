/**
 * Cross-process physical-store locks.
 *
 * These are real two-process tests: a child fixture imports the same module and
 * holds or attempts leases while the parent observes the barrier. They cover
 * reader/writer exclusion, crash recovery by proven process death, PID reuse,
 * unknown owners, reverse-order acquisition, age-based stealing refusal and
 * idempotent/ownership-checked release.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createStoreLocks, __test } from '../src/accounts/locks.js'
import { AccountError, ERROR_CODES } from '../src/accounts/types.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = join(here, 'fixtures', 'accounts-locks', 'child.mjs')
const base = mkdtempSync(join(tmpdir(), 'dsh-accounts-locks-'))
const lockRoot = join(base, 'locks')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const liveChildren = new Set()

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

async function expectCode(promise, code, label) {
  try {
    await promise
  } catch (error) {
    assert(error instanceof AccountError, `${label}: expected AccountError, got ${error}`)
    assertEqual(error.code, code, `${label}: error code`)
    return error
  }
  throw new Error(`${label}: expected ${code}, but it resolved`)
}

/** A committed writer record for crash/PID-reuse simulations. */
function writeRawWriter(scope, record) {
  const key = __test.storeKey(scope)
  const writer = __test.writerDirFor(lockRoot, key)
  mkdirSync(writer, { recursive: true })
  writeFileSync(join(writer, 'owner.json'), `${JSON.stringify(record)}\n`, { mode: 0o600 })
  return { key, writer }
}

function readWriterToken(scope) {
  const key = __test.storeKey(scope)
  return JSON.parse(readFileSync(join(__test.writerDirFor(lockRoot, key), 'owner.json'), 'utf8'))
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
  await scenario('use leases coexist across two real processes', async () => {
    const scope = 'store-use-barrier'
    const barrier = join(base, 'release-use-barrier')
    const one = marker(join(base, 'use-one'), 'acquired')
    const two = marker(join(base, 'use-two'), 'acquired')
    const a = startChild({ lockRoot, kind: 'store', scope, mode: 'use', prefix: join(base, 'use-one'), waitPath: barrier })
    const b = startChild({ lockRoot, kind: 'store', scope, mode: 'use', prefix: join(base, 'use-two'), waitPath: barrier })
    const [heldA, heldB] = await Promise.all([waitForFile(one), waitForFile(two)])
    assert(heldA.pid !== heldB.pid, 'the two leases come from different OS processes')
    assert(heldA.owner.pid === heldA.pid && heldB.owner.pid === heldB.pid, 'owner tokens name the holder process')
    assert(
      typeof heldA.owner.processStart === 'string' &&
        heldA.owner.processStart !== '' &&
        typeof heldA.owner.nonce === 'string' &&
        heldA.owner.nonce !== '',
      'owner tokens carry process-start identity and a random nonce, not a bare PID',
    )
    assertMatch(heldA.key, /^store:store-use-barrier$/, 'store key is exactly store:<scope>')
    assertEqual(heldA.mode, 'use', 'use mode is recorded')
    writeFileSync(barrier, 'go')
    const [exitedA, exitedB] = await Promise.all([a.done, b.done])
    assertEqual([exitedA.code, exitedB.code], [0, 0], 'both readers release and exit cleanly')
    assert(existsSync(marker(join(base, 'use-one'), 'released')), 'first reader released')
    assert(existsSync(marker(join(base, 'use-two'), 'released')), 'second reader released')
  })

  await scenario('active writer excludes use and mutation in another process', async () => {
    const scope = 'store-active-writer'
    const locks = createStoreLocks({ lockRoot })
    const lease = await locks.acquire(scope, { mode: 'mutation' })
    try {
      const usePrefix = join(base, 'active-use')
      const use = startChild({ lockRoot, kind: 'store', scope, mode: 'use', prefix: usePrefix, timeoutMs: 700 })
      const useExit = await use.done
      assertEqual(useExit.code, 2, 'use is refused while a writer is active')
      assertEqual((await waitForFile(marker(usePrefix, 'error'))).code, ERROR_CODES.CONFLICT, 'use conflict is CONFLICT')

      const mutationPrefix = join(base, 'active-mutation')
      const mutation = startChild({
        lockRoot,
        kind: 'store',
        scope,
        mode: 'mutation',
        prefix: mutationPrefix,
        timeoutMs: 700,
      })
      const mutationExit = await mutation.done
      assertEqual(mutationExit.code, 2, 'a second writer is refused')
      assertEqual(
        (await waitForFile(marker(mutationPrefix, 'error'))).code,
        ERROR_CODES.CONFLICT,
        'writer conflict is CONFLICT',
      )
    } finally {
      await lease.release()
      await locks.dispose()
    }

    const afterPrefix = join(base, 'active-after')
    const after = startChild({ lockRoot, kind: 'store', scope, mode: 'use', prefix: afterPrefix })
    assertEqual((await after.done).code, 0, 'use is admitted after the writer releases')
  })

  await scenario('crash recovery reclaims only a proven-dead owner and release is idempotent', async () => {
    const scope = 'store-crash'
    const prefix = join(base, 'crash-holder')
    const holder = startChild({
      lockRoot,
      kind: 'store',
      scope,
      mode: 'mutation',
      prefix,
      waitPath: join(base, 'never-crash-release'),
    })
    const held = await waitForFile(marker(prefix, 'acquired'))
    assert(held.pid === holder.child.pid, 'child owns the crashed lease')
    killPid(holder.child.pid)
    const crashed = await holder.done
    assert(crashed.code !== 0, 'the crash holder died abnormally')

    const locks = createStoreLocks({ lockRoot, timeoutMs: 5000 })
    const crashedLease = { id: held.id, key: held.key, mode: held.mode, owner: held.owner }
    let reclaimed = false
    await locks.withStoreMutation(scope, async (lease) => {
      // A dead holder's stale lease object must not delete the new owner.
      await locks.release(crashedLease)
      assertEqual(readWriterToken(scope).id, lease.id, 'crashed lease cannot remove the new owner')
      reclaimed = true
    })
    assert(reclaimed, 'a dead owner is reclaimed without age-based stealing')

    // Releasing the recovered lease twice is harmless and removes the record.
    const lease = await locks.acquire(scope, { mode: 'mutation' })
    await lease.release()
    await lease.release()
    await locks.release(lease)
    let after = false
    await locks.withStoreMutation(scope, async () => {
      after = true
    })
    assert(after, 'the recovered lock is clean after release')
    await locks.dispose()
  })

  await scenario('PID reuse is reclaimed but a live same-PID token is not', async () => {
    const scope = 'store-pid-reuse'
    const locks = createStoreLocks({ lockRoot, timeoutMs: 5000 })
    const seed = await locks.acquire(scope, { mode: 'mutation' })
    const owner = seed.owner
    const seedRecord = { id: seed.id, key: seed.key, mode: seed.mode, owner, acquiredAt: Date.now() }
    await seed.release()
    await locks.dispose()

    // Same live PID and process-start, different lease identity: an active token.
    writeRawWriter(scope, { ...seedRecord, id: 'other-live-lease', owner: { ...owner, nonce: 'other-live-nonce' } })
    const contender = createStoreLocks({ lockRoot, timeoutMs: 400 })
    let ran = false
    await expectCode(
      contender.withStoreMutation(scope, async () => {
        ran = true
      }),
      ERROR_CODES.CONFLICT,
      'live same-PID token',
    )
    assert(!ran, 'the callback never runs behind a live token')
    await contender.dispose()

    // Same PID, different process-start: the original process is gone (PID reused).
    writeRawWriter(scope, {
      ...seedRecord,
      id: 'reused-pid-lease',
      owner: { ...owner, processStart: `definitely-not-${owner.processStart}`, nonce: 'reused-pid-nonce' },
    })
    const reuser = createStoreLocks({ lockRoot, timeoutMs: 5000 })
    let reused = false
    await reuser.withStoreMutation(scope, async () => {
      reused = true
    })
    assert(reused, 'a mismatched process-start proves PID reuse and reclaims')
    await reuser.dispose()
  })

  await scenario('unknown ownership fails closed without running the callback', async () => {
    const scope = 'store-unknown-owner'
    const key = __test.storeKey(scope)
    const writer = __test.writerDirFor(lockRoot, key)
    mkdirSync(writer, { recursive: true })
    writeFileSync(join(writer, 'owner.json'), '{"not":"a token"}\n', { mode: 0o600 })

    const locks = createStoreLocks({ lockRoot, timeoutMs: 400 })
    let ran = false
    await expectCode(
      locks.withStoreMutation(scope, async () => {
        ran = true
      }),
      ERROR_CODES.CONFLICT,
      'unknown owner',
    )
    assert(!ran, 'unknown ownership never executes the callback')
    await locks.dispose()
    rmSync(writer, { recursive: true, force: true })
  })

  await scenario('lease age never steals a live lock', async () => {
    const scope = 'store-no-ttl-stealing'
    const locks = createStoreLocks({ lockRoot, timeoutMs: 5000 })
    const seed = await locks.acquire(scope, { mode: 'mutation' })
    const record = { id: seed.id, key: seed.key, mode: seed.mode, owner: seed.owner, acquiredAt: 0 }
    await seed.release()
    await locks.dispose()

    writeRawWriter(scope, record)
    const contender = createStoreLocks({ lockRoot, timeoutMs: 400 })
    let ran = false
    await expectCode(
      contender.withStoreMutation(scope, async () => {
        ran = true
      }),
      ERROR_CODES.CONFLICT,
      'ancient acquiredAt',
    )
    assert(!ran, 'elapsed time alone never admits or steals')
    await contender.dispose()
  })

  await scenario('reversed acquisition is prevented in both directions', async () => {
    const scope = 'store-reversed'
    const locks = createStoreLocks({ lockRoot, timeoutMs: 4000 })

    const useLease = await locks.acquire(scope, { mode: 'use' })
    const writerPrefix = join(base, 'reverse-writer')
    const writer = startChild({
      lockRoot,
      kind: 'store',
      scope,
      mode: 'mutation',
      prefix: writerPrefix,
      timeoutMs: 700,
    })
    assertEqual((await writer.done).code, 2, 'writer cannot start while a reader holds')
    assertEqual((await waitForFile(marker(writerPrefix, 'error'))).code, ERROR_CODES.CONFLICT, 'writer blocked')
    await useLease.release()

    const writerLease = await locks.acquire(scope, { mode: 'mutation' })
    const readerPrefix = join(base, 'reverse-reader')
    const reader = startChild({
      lockRoot,
      kind: 'store',
      scope,
      mode: 'use',
      prefix: readerPrefix,
      timeoutMs: 700,
    })
    assertEqual((await reader.done).code, 2, 'reader cannot start while a writer holds')
    assertEqual((await waitForFile(marker(readerPrefix, 'error'))).code, ERROR_CODES.CONFLICT, 'reader blocked')
    await writerLease.release()

    const afterPrefix = join(base, 'reverse-after')
    const after = startChild({ lockRoot, kind: 'store', scope, mode: 'use', prefix: afterPrefix })
    assertEqual((await after.done).code, 0, 'reader is admitted after the writer releases')
    await locks.dispose()
  })

  await scenario('withRegistryWrite canonicalizes the file key and rejects nesting without deadlock', async () => {
    const file = join(base, 'registry-file.json')
    const locks = createStoreLocks({ lockRoot })
    let nestedError
    let nestedRan = false

    await locks.withRegistryWrite(file, async (lease) => {
      assertEqual(lease.mode, 'write', 'registry writes use write mode')
      assertMatch(lease.key, /^file:[0-9a-f]{64}$/, 'file key is sha256 lowercase hex in its own namespace')
      const expected = __test.fileKey(file, process.platform)
      assertEqual(lease.key, expected, 'file key is canonical for the platform')

      try {
        await locks.withRegistryWrite(file, async () => {
          nestedRan = true
        })
      } catch (error) {
        nestedError = error
      }
      assert(!nestedRan, 'nested acquisition never runs the inner callback')
      assert(nestedError instanceof AccountError, 'nested acquisition rejects with AccountError')
      assertEqual(nestedError.code, ERROR_CODES.CONFLICT, 'nested acquisition is CONFLICT, not a deadlock')

      if (process.platform === 'win32') {
        let caseError
        try {
          await locks.withRegistryWrite(file.toUpperCase(), async () => {
            nestedRan = true
          })
        } catch (error) {
          caseError = error
        }
        assertEqual(caseError?.code, ERROR_CODES.CONFLICT, 'Windows path case folds to one file key')
      }
    })

    let after = false
    await locks.withRegistryWrite(file, async () => {
      after = true
    })
    assert(after, 'the file lease is reusable after release')
    await locks.dispose()
  })

  await scenario('withRegistryWrite excludes another process and retries within its budget', async () => {
    const file = join(base, 'registry-cross-process.json')
    const barrier = join(base, 'release-registry-barrier')
    const prefix = join(base, 'registry-child')
    const holder = startChild({
      lockRoot,
      kind: 'file',
      file,
      prefix,
      waitPath: barrier,
    })
    const held = await waitForFile(marker(prefix, 'acquired'))
    assertEqual(held.mode, 'write', 'the child holds a write lease')

    const locks = createStoreLocks({ lockRoot })
    let ran = false
    await expectCode(
      locks.withRegistryWrite(
        file,
        async () => {
          ran = true
        },
        { timeoutMs: 400 },
      ),
      ERROR_CODES.CONFLICT,
      'cross-process file contention',
    )
    assert(!ran, 'the callback never runs while another process holds the file')

    writeFileSync(barrier, 'go')
    assertEqual((await holder.done).code, 0, 'the holding process releases cleanly')
    let after = false
    await locks.withRegistryWrite(file, async () => {
      after = true
    })
    assert(after, 'the file lease is admitted after the other process releases')
    await locks.dispose()
  })

  await scenario('abort, invalid input and the 5s cap are enforced', async () => {
    const locks = createStoreLocks({ lockRoot })
    const preAborted = new AbortController()
    preAborted.abort()
    await expectCode(
      locks.acquire('store-abort', { mode: 'mutation', signal: preAborted.signal }),
      ERROR_CODES.CANCELLED,
      'pre-aborted signal',
    )
    await expectCode(locks.acquire('', { mode: 'use' }), ERROR_CODES.INVALID_INPUT, 'empty scope')
    await expectCode(
      locks.withRegistryWrite('relative/registry.json', async () => {}),
      ERROR_CODES.INVALID_INPUT,
      'relative file',
    )
    assertEqual(__test.boundTimeout(10_000, 5000), 5000, 'timeouts are capped at five seconds')
    assertEqual(__test.boundTimeout(25, 5000), 25, 'callers may lower the bound')

    const scope = 'store-abort-during-wait'
    const held = await locks.acquire(scope, { mode: 'mutation' })
    const waiter = createStoreLocks({ lockRoot })
    const controller = new AbortController()
    const waiting = waiter.acquire(scope, { mode: 'use', signal: controller.signal }).then(
      () => null,
      (error) => error,
    )
    await delay(60)
    controller.abort()
    const cancelled = await waiting
    assert(cancelled instanceof AccountError, 'waiting acquisition rejects after abort')
    assertEqual(cancelled.code, ERROR_CODES.CANCELLED, 'aborted wait is CANCELLED')
    await held.release()
    await waiter.dispose()
    await locks.dispose()
  })

  await scenario('independent scopes and coalescing readers stay available', async () => {
    const locks = createStoreLocks({ lockRoot })
    const first = await locks.acquire('scope-a', { mode: 'use' })
    const second = await locks.acquire('scope-a', { mode: 'use' })
    const other = await locks.acquire('scope-b', { mode: 'mutation' })
    assert(first.id !== second.id, 'distinct reader leases have distinct ids')
    await first.release()
    await second.release()
    await other.release()
    await locks.dispose()
  })

  process.stdout.write('accounts store locks PASS\n')
} finally {
  for (const child of liveChildren) killPid(child.pid)
  await delay(50)
  rmSync(base, { recursive: true, force: true })
}
