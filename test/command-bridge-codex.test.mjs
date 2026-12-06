/**
 * Codex command-catalog loader.
 *
 * Codex 0.172.0 exposes no machine-readable slash-command catalog. The shipped
 * fixture is a sanitized capture of the 60-entry TUI `/` popup (see
 * test/probes/codex-commands.json and docs/superpowers/specs/codex-session-probe.md).
 * These tests parse that snapshot and drive the pure state helpers; none of them
 * launches the real CLI or spends a model turn.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CODEX_PROVIDER,
  DEFAULT_FIXTURE_PATH,
  catalogKey,
  catalogScope,
  createCodexCatalogState,
  loadCatalog,
  parseCatalog,
  redactPaths,
} from '../src/command-bridge/providers/codex.js'

const fixture = JSON.parse(
  readFileSync(new URL('../src/command-bridge/fixtures/codex-commands-0.172.0.json', import.meta.url), 'utf8'),
)

function byName(commands, name) {
  return commands.find((command) => command.name === name)
}

function withoutCommand(name) {
  return {
    ...fixture,
    commands: fixture.commands.filter((command) => command.name !== name),
  }
}

test('parses the shipped 60-command fixture', () => {
  const catalog = parseCatalog(fixture)

  assert.equal(CODEX_PROVIDER, 'codex')
  assert.equal(catalog.provider, 'codex')
  assert.equal(catalog.version, '0.172.0')
  assert.equal(catalog.commands.length, 60)
  assert.equal(new Set(catalog.commands.map((command) => command.name)).size, 60)
  assert.ok(catalog.commands.every((command) => !command.name.startsWith('/')))
  assert.ok(catalog.commands.every((command) => command.source === 'builtin'))
  assert.equal(DEFAULT_FIXTURE_PATH.endsWith('codex-commands-0.172.0.json'), true)
})

test('the shipped fixture matches the verified probe capture', () => {
  const probe = JSON.parse(
    readFileSync(new URL('./probes/fixtures/codex-commands.json', import.meta.url), 'utf8'),
  )
  assert.deepEqual(
    fixture.commands.map((command) => command.name),
    probe.commands.map((command) => command.name),
    'the shipped src fixture must stay in sync with the probe capture',
  )
})

test('classifies rename and usage as protocol, compact as PTY, and nine interactive', () => {
  const commands = parseCatalog(fixture).commands

  const protocol = commands.filter((command) => command.execution === 'protocol')
  assert.equal(protocol.length, 2)
  assert.deepEqual(protocol.map((command) => command.name).sort(), ['rename', 'usage'])

  const rename = byName(commands, 'rename')
  assert.equal(rename.execution, 'protocol')
  assert.notEqual(rename.readOnly, true)

  const usage = byName(commands, 'usage')
  assert.equal(usage.execution, 'protocol')
  assert.equal(usage.readOnly, true, '/usage is the read-only protocol command')

  const compact = byName(commands, 'compact')
  assert.equal(compact.execution, 'pty', '/compact was proven through the TUI, not thread/compact/start')
  assert.equal(compact.spendsTokens, true, '/compact spends one model turn')

  const interactive = commands.filter((command) => command.execution === 'interactive')
  assert.equal(interactive.length, 9)
  assert.deepEqual(
    interactive.map((command) => command.name).sort(),
    ['model', 'permissions', 'pets', 'resume', 'statusline', 'theme', 'title', 'tui', 'voice'],
  )

  const pty = commands.filter((command) => command.execution === 'pty')
  assert.equal(pty.length, 49)
  assert.ok(!pty.some((command) => command.name === 'rename' || command.name === 'usage'))
})

test('preserves descriptions, aliases, input hints, and source', () => {
  const commands = parseCatalog(fixture).commands

  assert.equal(
    byName(commands, 'mcp').inputHint,
    '[verbose | login <name> [--environment <id>]]',
  )
  assert.equal(byName(commands, 'resume').inputHint, '[session-id]')
  assert.equal(byName(commands, 'voice').inputHint, '[settings]')
  assert.equal(
    byName(commands, 'compact').description,
    'summarize conversation to prevent hitting the context limit',
  )
  assert.equal(byName(commands, 'compact').source, 'builtin')

  const parsed = parseCatalog({
    codexVersion: '0.172.0',
    commands: [
      {
        name: '/review',
        description: 'review my current changes and find issues',
        source: 'builtin',
        execution: 'pty',
        aliases: ['/r', 'diff-review'],
        inputHint: '<target>',
      },
    ],
  })
  const review = parsed.commands[0]
  assert.equal(review.name, 'review')
  assert.deepEqual(review.aliases, ['r', 'diff-review'])
  assert.equal(review.inputHint, '<target>')
  assert.equal(review.source, 'builtin')

  const state = createCodexCatalogState(
    { commands: parsed.commands },
    { version: '0.172.0', binaryMtime: 42 },
  )
  assert.equal(state.assertKnown('r').name, 'review', 'an alias resolves to its canonical command')
  assert.equal(state.assertKnown('review').name, 'review')
})

test('a removed command disappears and fails closed', () => {
  const state = createCodexCatalogState(fixture, { version: '0.172.0', binaryMtime: 42 })
  assert.equal(state.assertKnown('rename').name, 'rename')
  assert.equal(state.commands.length, 60)

  const next = state.refreshFromUpdate(withoutCommand('rename'))
  assert.equal(next.commands.length, 59)
  assert.equal(state.commands.length, 59)
  assert.throws(() => state.assertKnown('rename'), /not available/i)
  assert.throws(() => state.assertExecutable('rename'), /not available/i)
  assert.equal(state.assertKnown('usage').name, 'usage')

  // A malformed refresh must leave the previous catalog intact.
  assert.throws(() => state.refreshFromUpdate({ commands: [] }), /empty|no commands/i)
  assert.equal(state.commands.length, 59)
  assert.throws(() => state.assertKnown('made-up-command'), /not available/i)
  assert.throws(() => state.assertKnown('Rename'), /not available/i, 'matching is case-sensitive')
})

test('catalogKey is session-scoped and can carry the binary fingerprint', () => {
  assert.equal(catalogScope, 'session')
  assert.equal(catalogKey('codex', { sessionId: 'abc' }), 'codex:abc')
  assert.equal(catalogKey('codex', { sessionId: 'abc', cwd: 'C:\\work' }), 'codex:abc')
  assert.equal(
    catalogKey('codex', { sessionId: 'abc', version: '0.172.0', binaryMtime: 42 }),
    'codex:abc:0.172.0:42',
  )
  assert.throws(() => catalogKey('codex', {}), /sessionId/i)
  assert.throws(() => catalogKey('codex'), /sessionId/i)
})

test('redacts absolute paths in description and input hints', () => {
  const parsed = parseCatalog({
    commands: [
      {
        name: 'inspect',
        description: 'reads C:\\Users\\alice\\secret.txt and /home/alice/.codex/config.toml',
        inputHint: 'file <C:\\Users\\alice\\notes.md>',
        aliases: ['inspect'],
      },
    ],
  })
  const inspect = parsed.commands[0]

  assert.ok(!inspect.description.includes('C:\\Users\\alice'), 'the Windows path is gone')
  assert.ok(!inspect.description.includes('/home/alice'), 'the POSIX path is gone')
  assert.match(inspect.description, /<path>/)
  assert.equal(inspect.inputHint, 'file <<path>>')
  assert.equal(redactPaths('see \\\\server\\share\\file.txt'), 'see <path>')
  assert.equal(redactPaths('nothing to redact'), 'nothing to redact')
})

test('an unavailable or empty fixture is a hard error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-catalog-'))
  try {
    const missing = join(dir, 'missing.json')
    await assert.rejects(
      loadCatalog('codex', undefined, { fixturePath: missing, detectVersion: false }),
      /unavailable|missing|not found/i,
    )

    const empty = join(dir, 'empty.json')
    writeFileSync(empty, JSON.stringify({ codexVersion: '0.172.0', commands: [] }))
    await assert.rejects(
      loadCatalog('codex', undefined, { fixturePath: empty, detectVersion: false }),
      /empty|no commands/i,
    )

    const malformed = join(dir, 'malformed.json')
    writeFileSync(malformed, '{ not json')
    await assert.rejects(
      loadCatalog('codex', undefined, { fixturePath: malformed, detectVersion: false }),
      /fixture|json/i,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadCatalog records the version and binary mtime fingerprint', async () => {
  const catalog = await loadCatalog('codex', undefined, {
    fixture,
    version: '0.172.0',
    binaryMtime: 1_234_567,
  })

  assert.equal(catalog.provider, 'codex')
  assert.equal(catalog.commands.length, 60)
  assert.equal(catalog.version, '0.172.0')
  assert.equal(catalog.fixtureVersion, '0.172.0')
  assert.equal(catalog.binaryMtime, 1_234_567)
  assert.equal(catalog.degraded, false)
  assert.match(catalog.fingerprint, /^0\.172\.0:0\.172\.0:1234567$/)
  assert.equal(catalog.assertExecutable('compact').spendsTokens, true)

  const refreshed = catalog.refreshFromUpdate(withoutCommand('usage'))
  assert.equal(refreshed.commands.length, 59)
  assert.throws(() => catalog.assertKnown('usage'), /not available/i)
})

test('a mismatched or unknown Codex version degrades explicitly', async () => {
  const mismatched = await loadCatalog('codex', undefined, {
    fixture,
    version: '0.173.0',
    binaryMtime: 7,
  })
  assert.equal(mismatched.degraded, true)
  assert.match(mismatched.degradedReason, /0\.172\.0/)
  assert.match(mismatched.degradedReason, /0\.173\.0/)
  // The menu still parses so it can be shown, but nothing executable is exposed.
  assert.equal(mismatched.commands.length, 60)
  assert.throws(() => mismatched.assertExecutable('rename'), /degraded/i)

  const unknown = await loadCatalog('codex', undefined, {
    fixture,
    readVersion: () => undefined,
    binaryMtime: 7,
  })
  assert.equal(unknown.degraded, true)
  assert.match(unknown.degradedReason, /version.*unknown/i)
  assert.throws(() => unknown.assertExecutable('compact'), /degraded/i)

  const noMtime = await loadCatalog('codex', undefined, {
    fixture,
    version: '0.172.0',
    readBinaryMtime: () => undefined,
  })
  assert.equal(noMtime.degraded, true)
  assert.match(noMtime.degradedReason, /mtime/i)
})

console.log('command-bridge codex catalog PASS')
