/**
 * OpenCode command-catalog loader.
 *
 * The committed fixture was captured by the P1 probe
 * (test/probes/opencode-probe.mjs). These tests parse that snapshot and drive
 * the pure state/loader helpers; none of them launches the real CLI or server.
 */
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  OPENCODE_BUILTIN_NAMES,
  OPENCODE_TUI_SNAPSHOT,
  catalogKey,
  catalogScope,
  classifyExecution,
  createCatalogState,
  loadCatalog,
  parseAdvertised,
  parseCatalog,
  parseTuiMenu,
  redactPaths,
} from '../src/command-bridge/providers/opencode.js'

const fixture = JSON.parse(
  readFileSync(new URL('./probes/fixtures/opencode-commands.json', import.meta.url), 'utf8'),
)

test('the shipped TUI fixture matches the probe snapshot', () => {
  const probeTui = parseTuiMenu(fixture).map((command) => ({
    name: command.name,
    description: command.description,
    aliases: command.aliases ?? [],
  }))
  const shipped = OPENCODE_TUI_SNAPSHOT.map((command) => ({
    name: command.name,
    description: command.description,
    aliases: command.aliases ?? [],
  }))
  assert.deepEqual(shipped, probeTui, 'the shipped TUI fixture and the probe agree')
})

function names(commands) {
  return commands.map((command) => command.name)
}

test('the catalog is session-scoped and keyed by OpenCode session id', () => {
  assert.equal(catalogScope, 'session')
  assert.equal(catalogKey('opencode', { sessionId: 'abc' }), 'opencode:abc')
  assert.equal(catalogKey('opencode', { sessionId: 'abc', cwd: 'C:\\work' }), 'opencode:abc')
  assert.throws(() => catalogKey('opencode', {}), /sessionId/)
  assert.throws(() => catalogKey('opencode'), /sessionId/)
})

test('the committed fixture advertises five builtins plus the custom Markdown command', () => {
  const commands = parseAdvertised(fixture)

  assert.equal(commands.length, 6)
  assert.equal(commands.filter((command) => command.source === 'builtin').length, 5)
  assert.deepEqual(
    commands.filter((command) => command.source === 'builtin').map((command) => command.name),
    ['init', 'review', 'goal', 'automation', 'compact'],
  )
  assert.deepEqual([...OPENCODE_BUILTIN_NAMES], ['init', 'review', 'goal', 'automation', 'compact'])

  const custom = commands.find((command) => command.name === 'opencode-probe-custom')
  assert.ok(custom, 'the custom Markdown command is advertised')
  assert.equal(custom.source, 'custom')
  assert.equal(custom.execution, 'protocol')

  assert.ok(
    commands.every((command) => command.execution === 'protocol'),
    'everything ACP/HTTP advertises is executed through the protocol route',
  )
  assert.ok(commands.every((command) => !command.name.startsWith('/')))
})

test('preserves descriptions, aliases and input hints', () => {
  const commands = parseAdvertised(fixture)

  const review = commands.find((command) => command.name === 'review')
  assert.equal(review.description, 'review changes [commit|branch|pr], defaults to uncommitted')
  assert.equal(review.inputHint, 'commit|branch|pr (optional; defaults to uncommitted)')

  const goal = commands.find((command) => command.name === 'goal')
  assert.equal(goal.inputHint, 'pause|resume|clear (optional)')

  const automation = commands.find((command) => command.name === 'automation')
  assert.equal(automation.inputHint, 'create|list|pause|resume|delete (optional)')

  const tui = parseTuiMenu(fixture)
  const exit = tui.find((command) => command.name === 'exit')
  assert.deepEqual(exit.aliases, ['q', 'quit'])
  assert.ok(!names(tui).includes('q'), 'alias entries collapse into the canonical command')
  assert.ok(!names(tui).includes('quit'), 'alias entries collapse into the canonical command')
})

test('an unmarked advertised command is treated as a custom Markdown command', () => {
  const deploy = parseAdvertised({
    availableCommands: [{ name: '/deploy', description: 'Deploy the app' }],
  }).find((command) => command.name === 'deploy')
  assert.ok(deploy, 'the custom command is kept')
  assert.equal(deploy.name, 'deploy')
  assert.equal(deploy.source, 'custom')
  assert.equal(deploy.execution, 'protocol')
})

test('maps file, markdown and project provenance to the file source', () => {
  const commands = parseAdvertised({
    availableCommands: [
      { name: 'from-file', description: 'A file command', source: 'file' },
      { name: 'from-markdown', description: 'A Markdown command', source: 'markdown' },
      { name: 'from-project', description: 'A project command', source: 'project' },
      { name: 'from-path', description: 'A command with a path', file: '.opencode/command/from-path.md' },
    ],
  })

  for (const name of ['from-file', 'from-markdown', 'from-project', 'from-path']) {
    assert.equal(commands.find((command) => command.name === name).source, 'file', name)
  }
  assert.equal(
    parseAdvertised(fixture).find((command) => command.name === 'opencode-probe-custom').source,
    'custom',
    'the fixture custom source is unchanged',
  )
})

test('classifies protocol, pty and interactive execution surfaces', () => {
  assert.equal(classifyExecution({ name: 'review' }), 'protocol')
  assert.equal(classifyExecution({ name: 'goal' }), 'protocol')
  assert.equal(classifyExecution({ name: 'help' }), 'pty')
  assert.equal(classifyExecution({ name: 'btw' }), 'pty')
  assert.equal(classifyExecution({ name: 'models' }), 'interactive')
  assert.equal(classifyExecution({ name: 'sessions' }), 'interactive')
  assert.equal(classifyExecution({ name: 'mystery' }, { advertised: true }), 'protocol')
  assert.equal(classifyExecution({ name: 'mystery' }), 'pty')

  const all = parseCatalog(fixture)
  assert.equal(all.find((command) => command.name === 'review').execution, 'protocol')
  assert.equal(all.find((command) => command.name === 'exit').execution, 'pty')
  assert.equal(all.find((command) => command.name === 'models').execution, 'interactive')
  assert.equal(all.length, new Set(names(all)).size, 'merged catalog has no duplicate names')

  const snapshot = createCatalogState({
    advertised: [{ name: 'init', description: 'guided AGENTS.md setup' }],
  })
  assert.equal(snapshot.resolve('models').execution, 'interactive')
  assert.equal(snapshot.resolve('help').execution, 'pty')
  assert.equal(snapshot.resolve('models').source, 'builtin', 'TUI menu entries are CLI builtins')
  assert.ok(snapshot.isKnown('models'), 'the menu still knows /models')
  assert.ok(snapshot.allowsAnywhere('models'), 'the menu knows it by either name')
  assert.ok(!snapshot.allowsProtocol('models'), '/models is never a protocol command')
  assert.throws(() => snapshot.requireProtocol('models'), /not in the advertised protocol set/)
})

test('refreshFromUpdate replaces the advertised set and gates removed names', () => {
  const state = createCatalogState({
    advertised: parseAdvertised(fixture),
    tui: [],
    now: () => 100,
  })

  assert.ok(state.isKnown('opencode-probe-custom'))
  assert.ok(state.allowsProtocol('opencode-probe-custom'))
  assert.ok(state.isKnown('compact'), 'the known builtins stay available')
  assert.ok(state.allowsProtocol('compact'))
  assert.ok(!state.isKnown('not-a-real-command'))
  assert.ok(!state.allowsProtocol('models'), 'TUI-only commands never go to the protocol route')
  assert.equal(state.allows, undefined, 'there is no fail-open allows() helper')
  assert.equal(state.catalog.allows, undefined, 'the returned catalog has no fail-open allows() helper')
  assert.equal(typeof state.isKnown, 'function')
  assert.equal(typeof state.allowsAnywhere, 'function')

  const refreshed = state.refreshFromUpdate({
    sessionUpdate: 'available_commands_update',
    availableCommands: [
      { name: 'init', description: 'guided AGENTS.md setup' },
      { name: 'review', description: 'review changes' },
      { name: 'goal', description: 'keep working' },
      { name: 'automation', description: 'automations' },
      { name: 'compact', description: 'Compact the session' },
      { name: 'fresh', description: 'A new custom command' },
    ],
  })

  assert.equal(refreshed.provider, 'opencode')
  assert.ok(state.isKnown('fresh'))
  assert.ok(state.allowsProtocol('fresh'))
  assert.equal(state.requireProtocol('fresh').name, 'fresh')
  assert.throws(
    () => state.requireProtocol('opencode-probe-custom'),
    /not in the advertised protocol set/,
    'the fail-closed gate rejects a removed name',
  )
  assert.throws(() => state.requireProtocol('models'), /not in the advertised protocol set/)
  assert.ok(!state.isKnown('opencode-probe-custom'), 'a removed custom command is no longer allowed')
  assert.ok(!state.allowsProtocol('opencode-probe-custom'))
  assert.ok(!state.isKnown('compact-removed-alias'))
  assert.deepEqual(names(state.catalog.commands).sort(), [
    'automation',
    'compact',
    'fresh',
    'goal',
    'init',
    'review',
  ])
})

test('an empty or malformed update never silently empties the live set', () => {
  const state = createCatalogState({
    advertised: parseAdvertised(fixture),
    tui: [],
  })
  const before = names(state.catalog.commands)

  assert.throws(
    () => state.refreshFromUpdate({ sessionUpdate: 'available_commands_update', availableCommands: [] }),
    /empty or malformed/i,
  )
  assert.throws(
    () => state.refreshFromUpdate({ sessionUpdate: 'available_commands_update', availableCommands: [{ description: 'no name' }] }),
    /empty or malformed|no usable/i,
  )
  assert.throws(() => state.refreshFromUpdate(null), /empty or malformed|no usable/i)
  assert.throws(() => state.refreshFromUpdate({ data: null }), /empty or malformed|no usable/i)

  assert.deepEqual(names(state.catalog.commands), before, 'the previous catalog is untouched')
  assert.ok(state.isKnown('opencode-probe-custom'))
})

test('an update from another session cannot replace the catalog', () => {
  const state = createCatalogState({
    sessionId: 'ses_A',
    advertised: parseAdvertised(fixture),
    tui: [],
  })
  const before = names(state.catalog.commands)

  const foreign = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'ses_B',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'foreign-command', description: 'From session B' }],
      },
    },
  }

  assert.throws(() => state.refreshFromUpdate(foreign), /ses_B.*cannot replace.*ses_A/i)
  assert.deepEqual(names(state.catalog.commands), before, 'session A is untouched')
  assert.ok(!state.isKnown('foreign-command'), 'session B commands never enter session A')

  const own = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'ses_A',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'own-command', description: 'From session A' }],
      },
    },
  }
  state.refreshFromUpdate(own)
  assert.ok(state.isKnown('own-command'))
  assert.ok(!state.isKnown('opencode-probe-custom'))
})

test('redacts absolute paths from descriptions and hints', () => {
  const leaky = parseAdvertised({
    availableCommands: [{
      name: 'leaky',
      description: String.raw`Wrote C:\Users\Alice\secret.txt and /home/alice/private and /var/log/app.log`,
      inputHint: String.raw`see D:\work\notes.md`,
    }],
  }).find((command) => command.name === 'leaky')

  assert.match(leaky.description, /<path>/)
  assert.doesNotMatch(leaky.description, /C:\\Users|Alice|secret\.txt/)
  assert.doesNotMatch(leaky.description, /\/home\/alice|\/var\/log/)
  assert.equal(leaky.inputHint, 'see <path>')
  assert.equal(redactPaths(String.raw`see D:\work\notes.md`), 'see <path>')
  assert.equal(
    redactPaths('see https://example.com/docs/page'),
    'see https://example.com/docs/page',
    'URLs are not mistaken for absolute paths',
  )
})

test('loadCatalog accepts a live ACP update, a server payload or a discovery hook', async () => {
  const update = {
    sessionUpdate: 'available_commands_update',
    availableCommands: [
      { name: 'init', description: 'guided AGENTS.md setup' },
      { name: 'deploy', description: 'Deploy the app' },
    ],
  }

  const fromUpdate = await loadCatalog('opencode', undefined, {
    sessionId: 'dsh_live',
    cliSessionId: 'ses_live',
    update,
    tui: [],
    now: () => 42,
  })
  assert.equal(fromUpdate.provider, 'opencode')
  assert.equal(fromUpdate.sessionId, 'ses_live')
  assert.equal(fromUpdate.fetchedAt, 42)
  assert.ok(names(fromUpdate.commands).includes('deploy'))
  assert.equal(fromUpdate.commands.filter((command) => command.source === 'builtin').length, 5)
  assert.ok(fromUpdate.isKnown('deploy'))
  assert.ok(!fromUpdate.isKnown('removed-later'))

  const fromServer = await loadCatalog('opencode', undefined, {
    sessionId: 'ses_server',
    catalog: {
      location: { directory: 'C:\\work' },
      data: [{ name: 'init', description: 'guided AGENTS.md setup' }],
    },
    tui: [],
  })
  assert.ok(names(fromServer.commands).includes('compact'), 'the server fallback re-adds compact')

  const discovered = await loadCatalog('opencode', undefined, {
    sessionId: 'ses_hook',
    tui: [],
    discover: async (signal, context) => {
      assert.ok(signal === undefined || signal instanceof AbortSignal)
      assert.equal(context.sessionId, 'ses_hook')
      return { availableCommands: [{ name: 'from-hook', description: 'From a hook' }] }
    },
  })
  assert.ok(names(discovered.commands).includes('from-hook'))
})

test('the catalog returned by loadCatalog stays live after refreshFromUpdate', async () => {
  let clock = 100
  const catalog = await loadCatalog('opencode', undefined, {
    sessionId: 'dsh_live',
    cliSessionId: 'ses_live',
    tui: [],
    now: () => clock,
    update: {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'first', description: 'First command' }],
    },
  })

  assert.ok(catalog.isKnown('first'))
  assert.equal(catalog.fetchedAt, 100)

  clock = 200
  const replacement = catalog.refreshFromUpdate({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'ses_live',
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'second', description: 'Second command' }],
      },
    },
  })

  assert.equal(replacement, catalog, 'refresh updates the same catalog object')
  assert.ok(catalog.isKnown('second'), 'the returned catalog sees the new command set')
  assert.ok(!catalog.isKnown('first'), 'the returned catalog drops the removed command')
  assert.equal(catalog.fetchedAt, 200, 'fetchedAt is live too')
})

test('loadCatalog fails closed when no advertised set can be obtained', async () => {
  await assert.rejects(
    () => loadCatalog('opencode', undefined, { sessionId: 'ses_none' }),
    /catalog unavailable|no advertised|provide/i,
  )
  await assert.rejects(
    () => loadCatalog('opencode', undefined, {
      sessionId: 'ses_empty',
      update: { sessionUpdate: 'available_commands_update', availableCommands: [] },
    }),
    /empty|advertised|no usable/i,
  )
  await assert.rejects(
    () => loadCatalog('opencode', undefined, {
      sessionId: 'ses_malformed',
      update: { sessionUpdate: 'available_commands_update' },
    }),
    /empty|malformed|advertised|no usable/i,
  )
})

test('an aborted load rejects with the abort reason', async () => {
  const controller = new AbortController()
  controller.abort(new Error('stop the catalog load'))

  await assert.rejects(
    () => loadCatalog('opencode', controller.signal, {
      sessionId: 'ses_abort',
      discover: async () => ({ availableCommands: [{ name: 'never', description: 'never' }] }),
    }),
    /stop the catalog load/,
  )
})

test('aliases resolve for gating but are not separate catalog entries', () => {
  const state = createCatalogState({
    advertised: [
      { name: 'init', description: 'guided AGENTS.md setup' },
      { name: 'exit-test', description: 'Exit', aliases: ['bye'] },
    ],
    tui: [],
  })

  assert.ok(state.isKnown('bye'))
  assert.ok(state.allowsProtocol('bye'))
  assert.equal(state.resolve('bye').name, 'exit-test')
  assert.ok(!names(state.catalog.commands).includes('bye'))
})
