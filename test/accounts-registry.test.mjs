/**
 * Non-secret account registry: schema projection, atomic private writes,
 * sibling visibility, corrupt-file degrade, binding path safety, cap and
 * route-level selection. Uses a real temp directory so the on-disk format is
 * exercised, not just the in-memory map.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, parse, sep } from 'node:path'
import { assert, assertEqual } from './_assert.mjs'
import { createAccountRegistry, normalizeRegistry, validateBindingPath } from '../src/accounts/registry.js'

const dir = mkdtempSync(join(tmpdir(), 'dsh-accounts-registry-'))
const profileRoot = join(dir, 'profile')
mkdirSync(profileRoot, { recursive: true })

const fileFor = (name) => join(dir, `${name}.json`)
const homeFor = (slug) => join(profileRoot, `.${slug}`)

function codexAccount(id, overrides = {}) {
  const slug = id.slice(id.indexOf(':') + 1)
  return {
    id,
    provider: 'codex',
    label: slug,
    binding: { kind: 'codexHome', codexHome: homeFor(slug) },
    authType: 'oauth',
    source: 'manual',
    ...overrides,
  }
}

function makeRegistry(name, options = {}) {
  const file = fileFor(name)
  const warnings = []
  const registry = createAccountRegistry({
    file,
    profileRoot,
    now: () => 1000,
    logger: { warn: (message) => warnings.push(message) },
    ...options,
  })
  return { registry, file, warnings }
}

async function assertCode(code, fn, message) {
  try {
    await fn()
  } catch (error) {
    assertEqual(error?.code, code, message)
    return error
  }
  throw new Error(`assertion failed: ${message} (did not throw)`)
}

try {
  // Round-trip, timestamps, atomic temp+rename, and a fresh instance reload.
  {
    const { registry, file } = makeRegistry('round-trip')
    const saved = await registry.upsert(codexAccount('codex:work'))
    assertEqual(saved.id, 'codex:work', 'upsert returns the normalized row')
    assertEqual(saved.createdAt, 1000, 'createdAt defaults from now()')
    assertEqual(saved.updatedAt, 1000, 'updatedAt defaults from now()')
    assertEqual(saved.lastUsedAt, null, 'a new row has no lastUsedAt')
    assert(existsSync(file), 'upsert writes the registry file')
    assert(!existsSync(`${file}.tmp`), 'atomic rename leaves no temp file behind')

    const stored = JSON.parse(readFileSync(file, 'utf8'))
    assertEqual(stored.version, 1, 'file carries schema version 1')
    assertEqual(stored.accounts.length, 1, 'file stores one row')
    assertEqual(stored.selection, {}, 'file stores an empty selection')

    const reopened = createAccountRegistry({ file, profileRoot })
    assertEqual(reopened.get('codex:work').label, 'work', 'a new instance loads the persisted row')
    assertEqual(reopened.get('codex:missing'), undefined, 'unknown id is undefined')
  }

  // Private modes: directory 0700 and file 0600 on POSIX (best effort on Windows).
  {
    const file = join(dir, 'mode-dir', 'accounts.json')
    const registry = createAccountRegistry({ file, profileRoot, now: () => 1 })
    await registry.upsert(codexAccount('codex:mode'))
    if (process.platform !== 'win32') {
      assertEqual(statSync(file).mode & 0o777, 0o600, 'registry file is 0600')
      assertEqual(statSync(dirname(file)).mode & 0o777, 0o700, 'registry directory is 0700')
    } else {
      assert(existsSync(file), 'registry file exists on Windows')
    }
  }

  // Sibling instances over one file observe each other before reading/writing.
  {
    const file = fileFor('siblings')
    const first = createAccountRegistry({ file, profileRoot, now: () => 10 })
    const second = createAccountRegistry({ file, profileRoot, now: () => 20 })
    await first.upsert(codexAccount('codex:first'))
    assertEqual(second.list().length, 1, 'a sibling sees the first write')
    await second.upsert(codexAccount('codex:second'))
    assertEqual(first.list().length, 2, 'the first instance reloads the sibling write')
    assertEqual(
      first.list().map((row) => row.id),
      ['codex:first', 'codex:second'],
      'both rows survive the load-before-write merge',
    )
  }

  // B2: the real merge case — two instances constructed before the file exists,
  // with no intervening read between the first write and the second mutation.
  // Dropping the load-before-write in mutate() must fail this.
  {
    const file = fileFor('siblings-no-read')
    const first = createAccountRegistry({ file, profileRoot, now: () => 10 })
    const second = createAccountRegistry({ file, profileRoot, now: () => 20 })
    await first.upsert(codexAccount('codex:no-read-first'))
    await second.upsert(codexAccount('codex:no-read-second'))
    assertEqual(
      first.list().map((row) => row.id),
      ['codex:no-read-first', 'codex:no-read-second'],
      'a mutation reloads before writing, so neither sibling clobbers the other',
    )
  }

  // Concurrent mutations in one process are serialized, not lost.
  {
    const { registry } = makeRegistry('mutex')
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        registry.upsert(codexAccount(`codex:parallel${index}`, {
          binding: { kind: 'codexHome', codexHome: homeFor(`parallel${index}`) },
        })),
      ),
    )
    assertEqual(registry.list().length, 8, 'every concurrent upsert survives')
  }

  // B1: a corrupt registry is read-only. Reads are empty + degraded, mutations
  // refuse, and the original bytes are untouched until reset() quarantines it.
  {
    const file = fileFor('corrupt')
    const original = '{"accounts": [ this is not json'
    writeFileSync(file, original)
    const warnings = []
    const registry = createAccountRegistry({ file, profileRoot, logger: { warn: (message) => warnings.push(message) } })
    assertEqual(registry.degraded, true, 'corrupt parse sets degraded')
    assertEqual(registry.degradedReason, 'corrupt', 'the corrupt reason is reported')
    assertEqual(registry.list(), [], 'corrupt parse serves an empty registry')
    assert(warnings.some((message) => message.includes('corrupt')), 'corrupt parse warns without values')
    await assertCode(
      'REGISTRY_DEGRADED',
      () => registry.upsert(codexAccount('codex:blocked')),
      'upsert refuses a degraded registry',
    )
    await assertCode(
      'REGISTRY_DEGRADED',
      () => registry.remove('codex:absent'),
      'remove refuses a degraded registry',
    )
    assertEqual(readFileSync(file, 'utf8'), original, 'a refused mutation leaves the corrupt bytes unchanged')

    const result = await registry.reset()
    assertEqual(result.quarantined, true, 'reset quarantines the corrupt file')
    assertEqual(registry.degraded, false, 'reset clears degraded')
    assertEqual(registry.list(), [], 'reset starts from an empty registry')
    const quarantines = readdirSync(dir).filter((name) => name.startsWith(`${basename(file)}.corrupt-`))
    assertEqual(quarantines.length, 1, 'exactly one quarantine sibling exists')
    assertEqual(readFileSync(join(dir, quarantines[0]), 'utf8'), original, 'the quarantine keeps the original bytes')
    await registry.upsert(codexAccount('codex:after-reset'))
    assertEqual(JSON.parse(readFileSync(file, 'utf8')).accounts.length, 1, 'a post-reset write is valid v1')
  }

  // A future-version file is refused on write, not silently downgraded.
  {
    const file = fileFor('future')
    const original = JSON.stringify({ version: 2, accounts: [], selection: {} })
    writeFileSync(file, original)
    const registry = createAccountRegistry({ file, profileRoot })
    assertEqual(registry.degraded, true, 'unknown schema version sets degraded')
    assertEqual(registry.degradedReason, 'version', 'the version reason is reported')
    assertEqual(registry.list(), [], 'unknown schema version serves empty')
    await assertCode(
      'REGISTRY_DEGRADED',
      () => registry.upsert(codexAccount('codex:blocked')),
      'a future-version registry refuses writes',
    )
    await assertCode(
      'REGISTRY_DEGRADED',
      () => registry.remove('codex:absent'),
      'a future-version registry refuses a no-op removal too',
    )
    assertEqual(readFileSync(file, 'utf8'), original, 'the future-version bytes are untouched')
    const result = await registry.reset()
    assertEqual(result.quarantined, true, 'reset can quarantine a future-version file')
    assertEqual(JSON.parse(readFileSync(file, 'utf8')).version, 1, 'reset writes a fresh v1')
  }

  // Unreadable is not missing: a directory at the registry path degrades and is
  // never overwritten by a later write.
  {
    const file = fileFor('unreadable')
    mkdirSync(file)
    const registry = createAccountRegistry({ file, profileRoot })
    assertEqual(registry.degraded, true, 'an unreadable path sets degraded')
    assertEqual(registry.degradedReason, 'unreadable', 'the unreadable reason is reported')
    assertEqual(registry.list(), [], 'an unreadable path serves an empty registry')
    await assertCode(
      'REGISTRY_DEGRADED',
      () => registry.remove('codex:absent'),
      'an unreadable registry refuses mutations',
    )
    assert(statSync(file).isDirectory(), 'the unreadable path is not replaced by a file')
  }

  // External corruption after a valid load is observed through reads.
  {
    const { registry, file } = makeRegistry('external-corrupt')
    await registry.upsert(codexAccount('codex:valid'))
    assertEqual(registry.list().length, 1, 'valid file reads before corruption')
    writeFileSync(file, 'not json at all')
    assertEqual(registry.list(), [], 'a sibling corruption degrades the read')
    assertEqual(registry.degraded, true, 'external corruption sets degraded')
  }

  // External deletion is observed and is not resurrected by a read.
  {
    const { registry, file } = makeRegistry('external-delete')
    await registry.upsert(codexAccount('codex:deleted'))
    await registry.select('codex', 'codex:deleted')
    rmSync(file)
    assertEqual(registry.list(), [], 'a sibling deletion is observed by list')
    assertEqual(registry.get('codex:deleted'), undefined, 'a sibling deletion is observed by get')
    assertEqual(registry.selection('codex'), undefined, 'a sibling deletion is observed by selection')
    assert(!existsSync(file), 'a read does not recreate a deleted registry')
  }

  // The constructor does not create a missing registry file.
  {
    const file = fileFor('no-create')
    const registry = createAccountRegistry({ file, profileRoot })
    assertEqual(registry.list(), [], 'a missing registry is empty')
    assert(!existsSync(file), 'constructing a registry does not write')
  }

  // Binding paths: traversal, relative, roots, profile root, default homes and
  // non-normalized spellings are all refused on write.
  {
    const { registry } = makeRegistry('paths')
    const outside = join(dir, 'outside-home')
    const traversal = `${profileRoot}${sep}..${sep}escape`
    const mixed = process.platform === 'win32' ? `${profileRoot}/.codex-mixed` : `${profileRoot}//.codex-mixed`
    const badBindings = [
      { kind: 'codexHome', codexHome: 'relative/home' },
      { kind: 'codexHome', codexHome: traversal },
      { kind: 'codexHome', codexHome: profileRoot },
      { kind: 'codexHome', codexHome: parse(profileRoot).root },
      { kind: 'codexHome', codexHome: outside },
      { kind: 'codexHome', codexHome: join(profileRoot, '.codex') },
      { kind: 'codexHome', codexHome: join(profileRoot, '.codex', 'work') },
      { kind: 'codexHome', codexHome: join(profileRoot, '.codex', 'sessions', '2026') },
      { kind: 'codexHome', codexHome: mixed },
      { kind: 'grokHome', grokHome: homeFor('provider-mismatch') },
    ]
    let index = 0
    for (const binding of badBindings) {
      index += 1
      await assertCode(
        'INVALID_INPUT',
        () => registry.upsert(codexAccount(`codex:bad${index}`, { binding })),
        `binding path ${index} is rejected`,
      )
    }
    await assertCode(
      'INVALID_INPUT',
      () =>
        registry.upsert({
          ...codexAccount('codex:grok-default'),
          provider: 'grok',
          id: 'grok:grok-default',
          binding: { kind: 'grokHome', grokHome: join(profileRoot, '.grok') },
        }),
      'the host default grok home is only representable as kind default',
    )

    // A normalized absolute path inside the profile is accepted.
    await registry.upsert(codexAccount('codex:good'))
    assertEqual(registry.get('codex:good').binding.kind, 'codexHome', 'a profile-inside home is accepted')

    // Provider/id prefix and provider/binding-kind mismatches are refused.
    await assertCode(
      'INVALID_INPUT',
      () => registry.upsert({ ...codexAccount('codex:wrong'), id: 'grok:wrong' }),
      'an id from another provider is refused',
    )
    await assertCode(
      'INVALID_INPUT',
      () => registry.upsert({ ...codexAccount('codex:wrong-kind'), binding: { kind: 'grokHome', grokHome: homeFor('wrong-kind') } }),
      'a binding kind from another provider is refused',
    )

    // An explicit accountsRoot allowlist accepts an outside-profile home.
    const allowedRoot = join(dir, 'allowed-root')
    mkdirSync(allowedRoot, { recursive: true })
    const allowed = createAccountRegistry({
      file: fileFor('allowlist'),
      profileRoot,
      accountsRoot: allowedRoot,
    })
    await allowed.upsert(codexAccount('codex:allowed', {
      binding: { kind: 'codexHome', codexHome: join(allowedRoot, 'home-one') },
    }))
    assertEqual(allowed.list().length, 1, 'accountsRoot allowlist accepts its own subtree')
    await assertCode(
      'INVALID_INPUT',
      () => allowed.upsert(codexAccount('codex:not-allowed', {
        binding: { kind: 'codexHome', codexHome: join(allowedRoot, '..', 'elsewhere') },
      })),
      'the accountsRoot parent is not accepted',
    )
  }

  // validateBindingPath is directly testable and returns the canonical path.
  {
    const good = join(profileRoot, 'homes', 'codex-work')
    assertEqual(validateBindingPath(good, { profileRoot }), good, 'validator returns the canonical path')
    assertEqual(validateBindingPath('nope', { profileRoot }), undefined, 'validator rejects relative paths')
    assertEqual(validateBindingPath(parse(profileRoot).root, { profileRoot }), undefined, 'validator rejects a filesystem root')
    assertEqual(
      validateBindingPath(join(profileRoot, '.codex', 'work'), { profileRoot }),
      undefined,
      'validator rejects a binding under the host default home',
    )
    assertEqual(
      validateBindingPath(join(profileRoot, '.grok', 'sessions'), { profileRoot }),
      undefined,
      'validator rejects a binding under the grok default home',
    )
  }

  // Win32 alias spellings that Win32 itself resolves to a host default home are
  // refused. Pinned to the win32 path flavour so the assertions do not depend on
  // the host, and a legitimate sibling home must still be accepted.
  {
    const winProfile = 'C:\\Users\\me'
    const winOptions = { platform: 'win32', profileRoot: winProfile }
    const aliases = [
      ['trailing dot', 'C:\\Users\\me\\.codex.'],
      ['trailing space segment', 'C:\\Users\\me .\\.codex'],
      ['alternate data stream', 'C:\\Users\\me\\.codex:hidden'],
      ['8.3 short name', 'C:\\Users\\me\\.CODEX~1'],
      ['grok trailing dot', 'C:\\Users\\me\\.grok.'],
      ['grok short name', 'C:\\Users\\me\\.GROK~1'],
    ]
    for (const [label, alias] of aliases) {
      assertEqual(validateBindingPath(alias, winOptions), undefined, `the ${label} alias is refused`)
    }
    const sibling = 'C:\\Users\\me\\.codex-work'
    assertEqual(validateBindingPath(sibling, winOptions), sibling, 'a legitimate sibling home is accepted')
    assertEqual(
      validateBindingPath('C:\\Users\\me\\homes\\.codex-2', winOptions),
      'C:\\Users\\me\\homes\\.codex-2',
      'a sibling home in a subdirectory is accepted',
    )
    assertEqual(
      validateBindingPath('C:\\Users\\me\\homes~1\\.codex-work', winOptions),
      'C:\\Users\\me\\homes~1\\.codex-work',
      'an intermediate ~<digit> segment is not treated as a final short name',
    )
    assertEqual(
      validateBindingPath('C:\\Users\\me\\.codex-work~1', winOptions),
      undefined,
      'a final ~<digit> short-name segment is refused',
    )
  }

  // A Win32 reparse point that resolves to an existing default home is refused.
  // Junctions normally need no elevation; skip only if this host forbids them.
  if (process.platform === 'win32') {
    const realProfile = join(dir, 'win-profile')
    const realDefault = join(realProfile, '.codex')
    mkdirSync(realDefault, { recursive: true })
    const junction = join(realProfile, '.codex-junction')
    let created = false
    try {
      symlinkSync(realDefault, junction, 'junction')
      created = true
    } catch {
      // The lexical alias checks above are still pinned on such a host.
    }
    if (created) {
      assertEqual(
        validateBindingPath(junction, { platform: 'win32', profileRoot: realProfile }),
        undefined,
        'a reparse point that resolves to a default home is refused',
      )
    }
  }

  // Unknown binding kinds and unknown fields are dropped by the allowlist;
  // warnings never contain a field value.
  {
    const file = fileFor('unknown-binding')
    const valid = {
      ...codexAccount('codex:ok'),
      token: 'sk-live-should-not-survive',
      binding: { kind: 'codexHome', codexHome: homeFor('ok'), credentialId: 'cred_should_not_survive' },
    }
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        accounts: [
          valid,
          {
            id: 'codex:bad',
            provider: 'codex',
            label: 'Bad',
            binding: { kind: 'mystery', codexHome: homeFor('bad') },
            authType: 'oauth',
            createdAt: 1,
            updatedAt: 1,
            source: 'manual',
          },
        ],
        selection: {},
      }),
    )
    const warnings = []
    const registry = createAccountRegistry({ file, profileRoot, logger: { warn: (message) => warnings.push(message) } })
    assertEqual(registry.list().map((row) => row.id), ['codex:ok'], 'the unknown binding row is dropped')
    assert(
      warnings.some((message) => message.includes('unknown binding kind')),
      'the drop is reported with the documented message',
    )
    assert(!warnings.join(' ').includes('mystery'), 'the warning does not contain the binding value')
    assert(!warnings.join(' ').includes('codex:bad'), 'the warning does not contain a row id')
    assertEqual(registry.get('codex:ok').token, undefined, 'unknown row fields are dropped')
    assertEqual(registry.get('codex:ok').binding.credentialId, undefined, 'unknown binding fields are dropped')

    await registry.upsert(codexAccount('codex:ok2'))
    const persisted = readFileSync(file, 'utf8')
    assert(!persisted.includes('sk-live-should-not-survive'), 'secrets never reach the file')
    assert(!persisted.includes('cred_should_not_survive'), 'credential ids never reach a home binding')
    assert(!persisted.includes('mystery'), 'the dropped row is not written back')
  }

  // Provider cap: 64 rows, then an explicit refusal.
  {
    const { registry } = makeRegistry('cap')
    for (let index = 0; index < 64; index += 1) {
      await registry.upsert(codexAccount(`codex:cap${index}`, {
        binding: { kind: 'codexHome', codexHome: homeFor(`cap${index}`) },
      }))
    }
    assertEqual(registry.list('codex').length, 64, '64 rows are allowed')
    await assertCode(
      'INVALID_INPUT',
      () => registry.upsert(codexAccount('codex:cap64')),
      'the 65th new row is refused',
    )
    // Replacing an existing row is still allowed at the cap.
    await registry.upsert(codexAccount('codex:cap0', { label: 'renamed' }))
    assertEqual(registry.get('codex:cap0').label, 'renamed', 'an existing row can be updated at the cap')
  }

  // Selection: set, read, validate, clear, and auto-clear on removal.
  {
    const { registry } = makeRegistry('selection')
    await registry.upsert(codexAccount('codex:one'))
    await registry.upsert(codexAccount('codex:two'))
    await registry.select('codex', 'codex:one')
    assertEqual(registry.selection(), { codex: 'codex:one' }, 'selection round-trips')
    assertEqual(registry.selection('codex'), 'codex:one', 'per-provider selection reads back')
    await assertCode('INVALID_INPUT', () => registry.select('codex', 'codex:nope'), 'unknown account selection is refused')
    await assertCode('INVALID_INPUT', () => registry.select('grok', 'codex:one'), 'a foreign id is refused')
    await assertCode('INVALID_INPUT', () => registry.select('nope', 'nope:one'), 'an unknown provider is refused')

    // The synthesized default row is selectable without being persisted.
    await registry.select('codex', 'codex:default')
    assertEqual(registry.selection('codex'), 'codex:default', 'synthesized default is selectable')
    assertEqual(JSON.parse(readFileSync(registry.file, 'utf8')).accounts.length, 2, 'selection does not persist a default row')

    await registry.select('codex', null)
    assertEqual(registry.selection('codex'), undefined, 'null clears the selection')

    await registry.select('codex', 'codex:one')
    await registry.remove('codex:one')
    assertEqual(registry.selection('codex'), undefined, 'removing the selected row clears selection')
    assertEqual(await registry.remove('codex:missing'), false, 'removing an unknown id returns false')
  }

  // M4: a no-op removal does not rewrite the file; updatedAt never goes back.
  {
    const { registry, file } = makeRegistry('no-op-remove')
    await registry.upsert(codexAccount('codex:keep'))
    const before = readFileSync(file, 'utf8')
    assertEqual(await registry.remove('codex:absent'), false, 'an unknown removal returns false')
    assertEqual(readFileSync(file, 'utf8'), before, 'a no-op removal leaves the bytes untouched')

    const first = registry.get('codex:keep')
    const updated = await registry.upsert({ ...codexAccount('codex:keep'), updatedAt: 5 })
    assertEqual(updated.updatedAt, first.updatedAt, 'a stale caller updatedAt cannot move the clock backwards')
    assert(updated.updatedAt >= 1000, 'updatedAt stays at the later value')
  }

  // The reserved `:default` id cannot be persisted, so list + synthesis cannot
  // produce duplicate default rows.
  {
    const { registry } = makeRegistry('reserved-default')
    await assertCode(
      'INVALID_INPUT',
      () => registry.upsert(codexAccount('codex:default')),
      'a persisted reserved default id is refused',
    )
    assertEqual(registry.list(), [], 'the reserved id was not added')
    const defaults = registry.synthesizeDefaults(['codex'])
    assertEqual(defaults.map((row) => row.id), ['codex:default'], 'only synthesis may emit the default id')
  }

  // A fixed `.tmp` sentinel is unrelated to the unique per-writer temp name.
  {
    const { registry, file } = makeRegistry('unique-temp')
    const sentinel = `${file}.tmp`
    writeFileSync(sentinel, 'sentinel')
    await registry.upsert(codexAccount('codex:temp'))
    assertEqual(readFileSync(sentinel, 'utf8'), 'sentinel', 'a pre-existing fixed-name temp is not touched')
    const temps = readdirSync(dir).filter((name) => name.startsWith(`${basename(file)}.`) && name.endsWith('.tmp'))
    assertEqual(temps, [`${basename(file)}.tmp`], 'the writer leaves only the planted sentinel')
    assertEqual(JSON.parse(readFileSync(file, 'utf8')).accounts.length, 1, 'the target file is valid')
  }

  // A hand-edited selection that names no persisted row is dropped on load;
  // the synthesized default route stays selectable without a row.
  {
    const file = fileFor('dangling-selection')
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        accounts: [codexAccount('codex:kept')],
        selection: { codex: 'codex:removed', grok: 'grok:default', omp: 'omp:nope' },
      }),
    )
    const registry = createAccountRegistry({ file, profileRoot })
    assertEqual(registry.selection('codex'), undefined, 'a dangling selection is cleared on load')
    assertEqual(registry.selection('grok'), 'grok:default', 'a synthesized default selection survives')
    assertEqual(registry.selection('omp'), undefined, 'a dangling selection without a default is cleared')
  }

  // M8: a selection naming a row dropped by the cap or an invalid binding is
  // reconciled away on load, never left as a ghost id.
  {
    const file = fileFor('selection-cap')
    const rows = []
    for (let index = 0; index < 65; index += 1) {
      rows.push(codexAccount(`codex:selcap${index}`, {
        binding: { kind: 'codexHome', codexHome: homeFor(`selcap${index}`) },
      }))
    }
    writeFileSync(file, JSON.stringify({ version: 1, accounts: rows, selection: { codex: 'codex:selcap64' } }))
    const registry = createAccountRegistry({ file, profileRoot })
    assertEqual(registry.list('codex').length, 64, 'the cap keeps the first 64 rows')
    assertEqual(registry.selection('codex'), undefined, 'a selection of a cap-dropped row is cleared')
  }
  {
    const file = fileFor('selection-invalid')
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: 'codex:invalid',
            provider: 'codex',
            label: 'Invalid',
            binding: { kind: 'mystery' },
            authType: 'oauth',
            createdAt: 1,
            updatedAt: 1,
            source: 'manual',
          },
        ],
        selection: { codex: 'codex:invalid' },
      }),
    )
    const registry = createAccountRegistry({ file, profileRoot })
    assertEqual(registry.list(), [], 'the invalid binding row is dropped')
    assertEqual(registry.selection('codex'), undefined, 'a selection of an invalid-binding row is cleared')
  }

  // `apiKey: true` is a documented marker honored by bindingEnv, so it must
  // survive normalize, upsert and a reload instead of being stripped.
  {
    const { registry, file } = makeRegistry('api-key')
    const saved = await registry.upsert({
      id: 'grok:key',
      provider: 'grok',
      label: 'API key',
      binding: { kind: 'grokHome', grokHome: homeFor('grok-key'), apiKey: true },
      authType: 'api_key',
      source: 'manual',
    })
    assertEqual(saved.binding.apiKey, true, 'upsert keeps the apiKey marker')
    assertEqual(JSON.parse(readFileSync(file, 'utf8')).accounts[0].binding.apiKey, true, 'the apiKey marker reaches disk')
    const reopened = createAccountRegistry({ file, profileRoot })
    assertEqual(reopened.get('grok:key').binding.apiKey, true, 'the apiKey marker reloads')
    await registry.upsert({ ...saved, binding: { kind: 'grokHome', grokHome: homeFor('grok-key') } })
    assertEqual(registry.get('grok:key').binding.apiKey, undefined, 'an omitted marker is not invented')
  }

  // Default synthesis is in-memory only and accepts ids or a route map.
  {
    const { registry, file } = makeRegistry('synth')
    const defaults = registry.synthesizeDefaults(['codex', 'grok', 'nope'])
    assertEqual(defaults.map((row) => row.id), ['codex:default', 'grok:default'], 'one synthesized row per known route')
    assert(defaults.every((row) => row.binding.kind === 'default'), 'synthesized rows use the default binding')
    assert(defaults.every((row) => row.source === 'discovered'), 'synthesized rows are marked discovered')
    assertEqual(defaults[0].label, 'Host default', 'synthesized rows have a stable label')
    assertEqual(registry.list(), [], 'synthesis does not add persisted rows')
    assert(!existsSync(file), 'synthesis never writes the file')

    const viaMap = registry.synthesizeDefaults({ codex: {}, grok: false, omp: {} })
    assertEqual(viaMap.map((row) => row.id), ['codex:default', 'omp:default'], 'a route map excludes disabled routes')

    // Providers that already have an explicit row get no synthesized default;
    // null/false/disabled routes and null array entries are disabled.
    await registry.upsert(codexAccount('codex:explicit'))
    assertEqual(
      registry.synthesizeDefaults(['codex', 'grok']).map((row) => row.id),
      ['grok:default'],
      'a provider with explicit rows does not also synthesize a default',
    )
    assertEqual(
      registry.synthesizeDefaults({ codex: {}, grok: null, omp: false, hermes: { enabled: false } }).map((row) => row.id),
      [],
      'null/false/disabled routes are excluded',
    )
    assertEqual(
      registry.synthesizeDefaults(['grok', null, false]).map((row) => row.id),
      ['grok:default'],
      'null/false array entries are disabled',
    )
    const merged = [...registry.list('codex'), ...registry.synthesizeDefaults(['codex'])]
    assertEqual(
      merged.filter((row) => row.id === 'codex:default').length,
      0,
      'list plus synthesis never duplicates a default for a provider with rows',
    )
  }

  // Version-absent files migrate to the v1 envelope idempotently.
  {
    const file = fileFor('legacy')
    writeFileSync(
      file,
      JSON.stringify({ accounts: [codexAccount('codex:legacy')], selection: { codex: 'codex:legacy' } }),
    )
    const registry = createAccountRegistry({ file, profileRoot, now: () => 5 })
    assertEqual(registry.list().length, 1, 'legacy rows load')
    assertEqual(registry.selection('codex'), 'codex:legacy', 'legacy selection loads')
    const migrated = JSON.parse(readFileSync(file, 'utf8'))
    assertEqual(migrated.version, 1, 'migration writes version 1')
    assertEqual(migrated.accounts.length, 1, 'migration keeps rows')
    const reopened = createAccountRegistry({ file, profileRoot })
    assertEqual(reopened.list().length, 1, 'second load is a no-op')
    assertEqual(JSON.parse(readFileSync(file, 'utf8')).version, 1, 'migration is idempotent')
  }

  // Upsert merges identity: createdAt and authType survive a rename.
  {
    const { registry } = makeRegistry('merge')
    const first = await registry.upsert(codexAccount('codex:merge'))
    await registry.upsert({ ...codexAccount('codex:merge'), label: 'Renamed', authType: undefined })
    const merged = registry.get('codex:merge')
    assertEqual(merged.label, 'Renamed', 'rename updates the label')
    assertEqual(merged.authType, 'oauth', 'omitted authType keeps the existing value')
    assertEqual(merged.createdAt, first.createdAt, 'createdAt is preserved across updates')
    assertEqual(merged.source, 'manual', 'source is preserved across updates')
  }

  // Labels are bounded, and the projection is exact.
  {
    const { registry } = makeRegistry('labels')
    await assertCode(
      'INVALID_INPUT',
      () => registry.upsert(codexAccount('codex:long', { label: 'x'.repeat(201) })),
      'a label over 200 characters is refused',
    )
    const normalized = normalizeRegistry(
      {
        version: 1,
        extra: 'drop me',
        accounts: [codexAccount('codex:ok')],
        selection: { codex: 'codex:ok', bogus: 'nope:x' },
      },
      { profileRoot },
    )
    assertEqual(Object.keys(normalized).sort(), ['accounts', 'selection', 'version'], 'normalizeRegistry returns only schema keys')
    assertEqual(normalized.extra, undefined, 'unknown top-level fields are dropped')
    assertEqual(normalized.selection, { codex: 'codex:ok' }, 'unknown providers are dropped from selection')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('accounts registry PASS')
