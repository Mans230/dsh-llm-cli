/**
 * Session-ref persistence (WP10).
 *
 * Covers the additive `accountBinding` allowlist on durable refs, byte-stable
 * legacy refs, recursive restart/reload, the D.4 refusal of an old conversation
 * under a managed selection, commit/taint semantics, and the addendum B6
 * cross-process transaction (external write lease, fresh reload inside the
 * lease, unique per-writer temp names).
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createSessionMap } from '../src/command-bridge/session-map.js'
import { createStoreLocks } from '../src/accounts/locks.js'
import { bindingKeyOf, resolveLaunchContext } from '../src/accounts/launch.js'
import { createSessionBindings } from '../src/accounts/session-bindings.js'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixture = join(here, 'fixtures', 'accounts-session-ref', 'child.mjs')
const base = mkdtempSync(join(tmpdir(), 'dsh-accounts-session-ref-'))
const lockRoot = join(base, 'locks')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const liveChildren = new Set()

const fileFor = (name) => join(base, `${name}.json`)
const binding = (overrides = {}) => ({
  accountId: 'codex:alpha',
  bindingKey: 'sha256-alpha',
  generation: 3,
  proof: 'home',
  ...overrides,
})
const ref = (overrides = {}) => ({
  dshSessionId: 'dsh-1',
  provider: 'codex',
  cliSessionId: 'cli-1',
  replayThroughSeq: 0,
  updatedAt: 0,
  ...overrides,
})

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

const marker = (prefix, suffix) => `${prefix}.${suffix}`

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
  await scenario('accountBinding is projected through the four-field allowlist', async () => {
    const file = fileFor('allowlist')
    const map = createSessionMap({
      file,
      locks: createStoreLocks({ lockRoot }),
      async: true,
      now: () => 1000,
    })
    await map.commit(ref(), {
      accountBinding: {
        ...binding(),
        home: '/home/private',
        env: { CODEX_HOME: '/home/private' },
        token: 'secret-token',
        label: 'Alpha',
        nested: { apiKey: 'nope' },
      },
    })

    const got = map.get('dsh-1', 'codex')
    assertEqual(
      Object.keys(got.accountBinding).sort(),
      ['accountId', 'bindingKey', 'generation', 'proof'],
      'only the four approved binding fields are returned',
    )
    assertEqual(got.accountBinding, binding(), 'binding identity survives projection')
    const raw = readFileSync(file, 'utf8')
    assert(!raw.includes('/home/private'), 'no home path is persisted')
    assert(!raw.includes('CODEX_HOME'), 'no environment variable is persisted')
    assert(!raw.includes('secret-token'), 'no secret is persisted')
    assert(!raw.includes('Alpha'), 'no label is persisted')

    // The legacy synchronous writer must never be able to introduce an
    // identity outside the leased commit transaction.
    const sync = createSessionMap({ file: fileFor('allowlist-sync') })
    let syncError
    try {
      sync.set(ref({ accountBinding: binding() }))
    } catch (error) {
      syncError = error
    }
    assert(syncError instanceof TypeError, 'a synchronous set refuses an account binding')

    // A hand-edited file with extra binding fields is projected on load too.
    const manual = fileFor('allowlist-manual')
    writeFileSync(manual, `${JSON.stringify({
      version: 1,
      sessions: [{
        ...ref({ dshSessionId: 'manual' }),
        accountBinding: { ...binding(), grokHome: '/private', proof: 'home' },
      }],
    }, null, 2)}\n`)
    const loaded = createSessionMap({ file: manual }).get('manual', 'codex')
    assertEqual(
      Object.keys(loaded.accountBinding).sort(),
      ['accountId', 'bindingKey', 'generation', 'proof'],
      'a hand-edited binding is allowlisted on load',
    )

    // An invalid binding never becomes a trusted association.
    const invalid = fileFor('allowlist-invalid')
    writeFileSync(invalid, `${JSON.stringify({
      version: 1,
      sessions: [{ ...ref({ dshSessionId: 'invalid' }), accountBinding: { accountId: 'codex:a' } }],
    }, null, 2)}\n`)
    const broken = createSessionMap({ file: invalid }).get('invalid', 'codex')
    assert(broken, 'the legacy part of the ref still loads')
    assertEqual(broken.accountBinding, undefined, 'a malformed binding is dropped, not trusted')
  })

  await scenario('legacy refs stay byte-compatible', async () => {
    const file = fileFor('legacy-bytes')
    const legacy = {
      version: 1,
      sessions: [
        {
          dshSessionId: 'legacy-1',
          provider: 'codex',
          cliSessionId: 'cli-legacy',
          replayThroughSeq: 4,
          replayDigest: 'abc123',
          cwd: 'C:\\work',
          model: 'gpt-5',
          updatedAt: 123,
        },
        {
          dshSessionId: 'legacy-2',
          provider: 'hermes',
          cliSessionId: 'cli-hermes',
          replayThroughSeq: -1,
          updatedAt: 7,
        },
      ],
    }
    const original = `${JSON.stringify(legacy, null, 2)}\n`
    writeFileSync(file, original)

    const map = createSessionMap({ file })
    assertEqual(map.get('legacy-1', 'codex'), legacy.sessions[0], 'legacy ref loads unchanged')
    map.save()
    assertEqual(readFileSync(file, 'utf8'), original, 'load/save is byte-identical for legacy refs')

    const fresh = fileFor('legacy-write')
    const clock = createSessionMap({ file: fresh, now: () => 55 })
    clock.set({
      dshSessionId: 'dsh-2',
      provider: 'omp',
      cliSessionId: 'cli-2',
      replayThroughSeq: 0,
    })
    const expected = {
      version: 1,
      sessions: [{
        dshSessionId: 'dsh-2',
        provider: 'omp',
        cliSessionId: 'cli-2',
        replayThroughSeq: 0,
        updatedAt: 55,
      }],
    }
    assertEqual(
      readFileSync(fresh, 'utf8'),
      `${JSON.stringify(expected, null, 2)}\n`,
      'a legacy write has exactly the previous bytes and no accountBinding key',
    )
  })

  await scenario('commit persists identity and taint removes only its target', async () => {
    const file = fileFor('commit-taint')
    const locks = createStoreLocks({ lockRoot })
    const map = createSessionMap({ file, locks, async: true, now: () => 1000 })

    const committed = await map.commit(
      ref({ dshSessionId: 's1', provider: 'codex', cliSessionId: 'cli-s1', replayThroughSeq: -1 }),
      { accountBinding: binding() },
    )
    assertEqual(committed.accountBinding, binding(), 'commit returns the persisted binding')
    assertEqual(map.get('s1', 'codex').accountBinding, binding(), 'commit writes the binding')
    assertEqual(map.get('s1', 'codex').cliSessionId, 'cli-s1', 'commit writes the session id at the same point')
    assertEqual(map.get('s1', 'codex').updatedAt, 1000, 'commit stamps updatedAt')

    // A later watermark commit that omits the binding preserves it.
    await map.commit(
      ref({ dshSessionId: 's1', provider: 'codex', cliSessionId: 'cli-s1', replayThroughSeq: 9 }),
      { accountBinding: binding() },
    )
    assertEqual(map.get('s1', 'codex').accountBinding, binding(), 'a normal ref update preserves the binding')

    await map.commit(ref({ dshSessionId: 's2', provider: 'codex', cliSessionId: 'cli-s2' }), {
      accountBinding: binding({ accountId: 'codex:beta', bindingKey: 'sha256-beta' }),
    })
    await map.commit(ref({ dshSessionId: 's1', provider: 'omp', cliSessionId: 'cli-omp' }), {
      accountBinding: binding({ accountId: 'omp:one', bindingKey: 'omp-key', proof: 'provider-managed' }),
    })

    const before = readFileSync(file, 'utf8')
    await expectCode(
      'CONFLICT',
      () => map.commit(ref({ dshSessionId: 's1', provider: 'codex' }), {
        accountBinding: binding({ accountId: 'codex:gamma', bindingKey: 'sha256-gamma' }),
      }),
      'a different binding without replace is refused',
    )
    assertEqual(readFileSync(file, 'utf8'), before, 'a refused commit leaves the map bytes untouched')

    await map.commit(ref({ dshSessionId: 's1', provider: 'codex', cliSessionId: 'cli-s1' }), {
      accountBinding: binding({ accountId: 'codex:gamma', bindingKey: 'sha256-gamma' }),
      replace: true,
    })
    assertEqual(
      map.get('s1', 'codex').accountBinding.accountId,
      'codex:gamma',
      'an explicitly authorized replace is persisted',
    )

    assertEqual(
      await map.taint('s1', 'codex', { cliSessionId: 'another-cli' }),
      false,
      'taint refuses to remove a ref whose CLI session id differs',
    )
    assert(map.get('s1', 'codex'), 'the mismatched ref survives taint')

    assertEqual(
      await map.taint('s1', 'codex', { cliSessionId: 'cli-s1' }),
      true,
      'taint removes the exact new ref',
    )
    assertEqual(map.get('s1', 'codex'), undefined, 'tainted codex ref is gone')
    assert(map.get('s2', 'codex'), 'taint never touches another session')
    assert(map.get('s1', 'omp'), 'taint never touches another provider')
  })

  await scenario('an old conversation refuses a managed binding and stays unchanged', async () => {
    const file = fileFor('old-ref')
    const legacy = ref({
      dshSessionId: 'old',
      provider: 'codex',
      cliSessionId: 'cli-old-conversation',
      replayThroughSeq: 12,
    })
    const seed = createSessionMap({ file, now: () => 5 })
    seed.set(legacy)
    const storedLegacy = seed.get('old', 'codex')
    const original = readFileSync(file, 'utf8')

    const map = createSessionMap({
      file,
      locks: createStoreLocks({ lockRoot }),
      async: true,
    })
    const error = await expectCode(
      'CONFLICT',
      () => map.commit(
        { dshSessionId: 'old', provider: 'codex' },
        { accountBinding: binding() },
      ),
      'an old ref with a managed selection refuses instead of attaching another store',
    )
    assertMatch(error.message, /start a new conversation/i, 'the refusal tells the user what to do')
    assertEqual(map.get('old', 'codex'), storedLegacy, 'the old no-feature ref is unchanged')
    assertEqual(readFileSync(file, 'utf8'), original, 'the refused commit leaves legacy bytes untouched')

    // Reopening as a legacy map still resumes the old conversation unchanged.
    assertEqual(
      createSessionMap({ file }).get('old', 'codex'),
      storedLegacy,
      'an old no-feature ref resumes byte-identically',
    )
  })

  await scenario('binding survives reload and a process restart', async () => {
    const file = fileFor('restart')
    const locks = createStoreLocks({ lockRoot })
    const map = createSessionMap({ file, locks, async: true, now: () => 1 })
    await map.commit(
      ref({ dshSessionId: 'resume', provider: 'codex', cliSessionId: 'cli-resume', replayThroughSeq: 2 }),
      { accountBinding: binding() },
    )

    const reopened = createSessionMap({ file }).get('resume', 'codex')
    assertEqual(reopened.accountBinding, binding(), 'a fresh in-process instance sees the binding')
    assertEqual(reopened.cliSessionId, 'cli-resume', 'the resumable ref survives reload')

    const prefix = join(base, 'restart-read')
    const child = startChild({
      file,
      lockRoot,
      action: 'read',
      ref: { dshSessionId: 'resume', provider: 'codex' },
      prefix,
    })
    assertEqual((await child.done).code, 0, 'a separate process can read the map')
    const read = await waitForFile(marker(prefix, 'done'))
    assertEqual(read.value.accountBinding, binding(), 'a process restart sees the same binding fingerprint')
    assertEqual(read.value.cliSessionId, 'cli-resume', 'a process restart sees the same CLI session id')
  })

  await scenario('sticky bindings use the leased commit path end to end', async () => {
    const file = fileFor('bindings-commit')
    const locks = createStoreLocks({ lockRoot })
    const map = createSessionMap({ file, locks, async: true, now: () => 1000 })
    const row = {
      id: 'codex:real',
      provider: 'codex',
      label: 'Real',
      authType: 'oauth',
      binding: { kind: 'codexHome', codexHome: '/home/me/.codex-real' },
      createdAt: 1,
      updatedAt: 1,
      lastUsedAt: null,
      source: 'manual',
    }
    const registry = {
      get: (id) => (id === row.id ? { ...row } : undefined),
      selection: (provider) => (provider === undefined ? { codex: row.id } : provider === 'codex' ? row.id : undefined),
      degraded: false,
    }
    const stores = {
      async acquire() {
        const controller = new AbortController()
        return { signal: controller.signal, release: async () => controller.abort() }
      },
      async release(lease) {
        await lease.release()
      },
    }
    const bindings = createSessionBindings({
      sessionMap: map,
      registry,
      launch: { resolveLaunchContext, bindingKeyOf },
      stores,
      generationOf: () => 0,
      now: () => 1000,
      env: { HOME: '/home/me' },
      platform: 'linux',
    })

    const resolved = bindings.resolve({ dshSessionId: 'fresh', provider: 'codex' })
    assertEqual(resolved.kind, 'selection', 'a fresh session resolves the managed selection')
    // D.4: commit the binding before the CLI session id becomes resumable.
    await bindings.commit({
      dshSessionId: 'fresh',
      provider: 'codex',
      resolved,
      ref: { dshSessionId: 'fresh', provider: 'codex' },
    })
    const bound = map.get('fresh', 'codex')
    assertEqual(bound.accountBinding.accountId, row.id, 'the sticky binding reaches the leased map write')
    assert(!JSON.stringify(bound).includes('/home/me/.codex-real'), 'the binding identity is not a home path')

    // The later CLI-id/watermark write keeps the already committed binding.
    await map.set({ dshSessionId: 'fresh', provider: 'codex', cliSessionId: 'cli-fresh', replayThroughSeq: -1 })
    const persisted = map.get('fresh', 'codex')
    assertEqual(persisted.accountBinding.accountId, row.id, 'a later ref update preserves the binding')
    assertEqual(persisted.cliSessionId, 'cli-fresh', 'the CLI session id commits at the same point')

    const legacy = ref({ dshSessionId: 'old-2', provider: 'codex', cliSessionId: 'cli-old-2', replayThroughSeq: 3 })
    await map.set(legacy)
    const oldBytes = readFileSync(file, 'utf8')
    const oldResolved = bindings.resolve({ dshSessionId: 'old-2', provider: 'codex' })
    assertEqual(oldResolved.kind, 'conflict', 'an old ref under a managed selection is a conflict')
    await expectCode(
      'CONFLICT',
      () => bindings.commit({
        dshSessionId: 'old-2',
        provider: 'codex',
        resolved: oldResolved,
        ref: legacy,
      }),
      'the sticky commit refuses to attach a managed binding to the old conversation',
    )
    assertEqual(readFileSync(file, 'utf8'), oldBytes, 'the refused sticky commit leaves the old bytes untouched')
  })

  await scenario('two-process barrier prevents a lost binding update', async () => {
    const file = fileFor('barrier')
    const releasePath = join(base, 'barrier-release')
    const holderPrefix = join(base, 'barrier-holder')
    const contenderPrefix = join(base, 'barrier-contender')

    const holder = startChild({
      file,
      lockRoot,
      action: 'commit',
      ref: ref({ dshSessionId: 'barrier-a', provider: 'codex', cliSessionId: 'cli-a' }),
      binding: binding({ accountId: 'codex:holder' }),
      prefix: holderPrefix,
      holdBeforeRename: true,
      releasePath,
    })
    const held = await waitForFile(marker(holderPrefix, 'renaming'))
    assert(/\.tmp$/.test(held.temp), 'the holder pauses with a unique temp file before rename')
    assert(!existsSync(file), 'the holder has not replaced the target before its rename')

    const contender = startChild({
      file,
      lockRoot,
      action: 'commit',
      ref: ref({ dshSessionId: 'barrier-b', provider: 'codex', cliSessionId: 'cli-b' }),
      binding: binding({ accountId: 'codex:contender' }),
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

    const retryPrefix = join(base, 'barrier-retry')
    const retry = startChild({
      file,
      lockRoot,
      action: 'commit',
      ref: ref({ dshSessionId: 'barrier-b', provider: 'codex', cliSessionId: 'cli-b' }),
      binding: binding({ accountId: 'codex:contender' }),
      prefix: retryPrefix,
    })
    assertEqual((await retry.done).code, 0, 'the contender succeeds after admission')

    const final = createSessionMap({ file })
    assertEqual(
      final.get('barrier-a', 'codex').accountBinding.accountId,
      'codex:holder',
      'the holder binding was not clobbered',
    )
    assertEqual(
      final.get('barrier-b', 'codex').accountBinding.accountId,
      'codex:contender',
      'the contender reloaded the holder before writing its own ref',
    )
  })

  await scenario('every writer uses a unique temp file', async () => {
    const file = fileFor('unique-temp')
    const temps = new Set()
    const locks = createStoreLocks({ lockRoot })
    const map = createSessionMap({
      file,
      locks,
      async: true,
      now: () => 1,
      __test: {
        beforeRename: (temp) => {
          temps.add(basename(temp))
        },
      },
    })
    await Promise.all(
      Array.from({ length: 8 }, (_, index) => map.commit(
        ref({ dshSessionId: `temp-${index}`, provider: 'codex', cliSessionId: `cli-${index}` }),
        { accountBinding: binding({ accountId: `codex:${index}` }) },
      )),
    )
    assertEqual(temps.size, 8, 'eight writes use eight distinct temp names')
    assertEqual(tempSiblings(file).length, 0, 'no temp file is left behind')
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    assertEqual(stored.sessions.length, 8, 'all eight refs persisted')
  })
} finally {
  for (const child of liveChildren) {
    try {
      killPid(child.pid)
    } catch {
      // Best effort.
    }
  }
  rmSync(base, { recursive: true, force: true })
}

console.log('accounts-session-ref: ok')
