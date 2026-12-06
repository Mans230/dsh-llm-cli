/**
 * Per-agent command registration: every command in the selected CLI's catalog
 * becomes a DSH command on that agent's context, reserved names are
 * provider-prefixed, aliases share their primary command's handler, and a
 * duplicate catalog name fails before anything is registered.
 *
 * The module under test imports `reservedCommandName` from the C1 TypeScript
 * contract, so it is bundled with esbuild (the same loader the plugin build
 * uses) and imported from a data URL. That keeps this suite runnable on every
 * Node version the package supports, including those without native type
 * stripping.
 */
import { buildSync } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { assert, assertEqual, assertMatch } from './_assert.mjs'

const entry = fileURLToPath(new URL('../src/command-bridge/register.js', import.meta.url))
const built = buildSync({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  logLevel: 'silent',
})
const source = built.outputFiles[0].text
const { registerForAgent, registeredNames } = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
)

/**
 * Minimal stand-in for `agent`: a per-agent command registry that records
 * definitions, refuses same-scope duplicates like the real registry, and an
 * effect owner whose disposal runs the effect body's disposer.
 */
function createFakeAgent(label) {
  const definitions = new Map()
  const state = { effectLabels: [], disposed: 0 }

  const agent = {
    label,
    ctx: {
      commands: {
        register(definition) {
          if (definitions.has(definition.name)) {
            throw new Error(`command "${definition.name}" is already registered in this scope`)
          }
          definitions.set(definition.name, definition)
          return () => {
            if (definitions.get(definition.name) === definition) definitions.delete(definition.name)
          }
        },
        find(name) {
          return definitions.get(name)
        },
        list() {
          return [...definitions.values()]
        },
      },
      effect(execute, effectLabel) {
        state.effectLabels.push(effectLabel)
        const disposer = execute()
        let active = true
        return () => {
          if (!active) return
          active = false
          state.disposed += 1
          return disposer()
        }
      },
    },
  }
  return { agent, definitions, state }
}

function command(name, extra = {}) {
  return {
    name,
    description: `${name} command`,
    source: 'builtin',
    execution: 'protocol',
    ...extra,
  }
}

function catalog(provider, commands) {
  return { provider, commands, fetchedAt: 1765000000000 }
}

// --- The selected provider's catalog only ---------------------------------

{
  const { agent, definitions } = createFakeAgent('omp-agent')
  const ompCatalog = catalog('omp', [
    command('session', { description: 'Inspect the working session', aliases: ['s'] }),
    command('review', { source: 'plugin' }),
  ])

  const dispose = registerForAgent(agent, {
    provider: 'omp',
    catalog: ompCatalog,
    runCommand: async () => ({ kind: 'success', text: 'ok' }),
  })

  assertEqual([...definitions.keys()], ['session', 'review', 's'], 'only the omp catalog is registered')
  assertEqual(definitions.get('review').description, 'review command', 'catalog description is used verbatim')
  assertEqual(definitions.get('review').name, 'review', 'non-reserved names are unchanged')
  assertEqual(typeof dispose, 'function', 'registration returns a disposer')
  dispose()
}

// A second agent on a different provider gets its own registry, untouched by
// the first registration.
{
  const omp = createFakeAgent('omp-agent')
  const hermes = createFakeAgent('hermes-agent')
  registerForAgent(omp.agent, {
    provider: 'omp',
    catalog: catalog('omp', [command('review')]),
    runCommand: async () => ({ kind: 'success', text: 'omp' }),
  })
  registerForAgent(hermes.agent, {
    provider: 'hermes',
    catalog: catalog('hermes', [command('profile'), command('model')]),
    runCommand: async () => ({ kind: 'success', text: 'hermes' }),
  })

  assertEqual([...omp.definitions.keys()], ['review'], 'omp agent keeps only omp commands')
  assertEqual([...hermes.definitions.keys()], ['profile', 'hermes:model'], 'hermes agent keeps only hermes commands')
}

// --- Reserved DSH names are provider-prefixed ------------------------------

{
  const { agent, definitions } = createFakeAgent('omp-agent')
  registerForAgent(agent, {
    provider: 'omp',
    catalog: catalog('omp', [command('model', { aliases: ['m'] }), command('goal'), command('compact')]),
    runCommand: async () => ({ kind: 'success', text: 'ok' }),
  })

  assertEqual(
    [...definitions.keys()],
    ['omp:model', 'omp:goal', 'omp:compact', 'm'],
    'model, goal, and compact are namespaced under the provider',
  )
  assertEqual(definitions.has('model'), false, 'the plain reserved name is never registered')
}

// --- Aliases register as extra names sharing the primary handler -----------

{
  const { agent, definitions } = createFakeAgent('omp-agent')
  const session = command('session', { aliases: ['s', 'sess'] })
  const review = command('review')
  registerForAgent(agent, {
    provider: 'omp',
    catalog: catalog('omp', [session, review]),
    runCommand: async () => ({ kind: 'success', text: 'ok' }),
  })

  assertEqual([...definitions.keys()], ['session', 'review', 's', 'sess'], 'aliases register after the primaries')
  assert(
    definitions.get('s').handler === definitions.get('session').handler,
    'an alias shares its primary command handler',
  )
  assert(
    definitions.get('sess').handler === definitions.get('session').handler,
    'every alias of one command shares one handler',
  )
  assert(
    definitions.get('s').handler !== definitions.get('review').handler,
    'different commands get different handlers',
  )
  assertEqual(definitions.get('s').description, session.description, 'an alias keeps the catalog description')
}

// An alias whose name is already taken is skipped rather than throwing.
{
  const { agent, definitions } = createFakeAgent('omp-agent')
  registerForAgent(agent, {
    provider: 'omp',
    catalog: catalog('omp', [
      command('help', { aliases: ['review'] }),
      command('review'),
      command('status', { aliases: ['status'] }),
    ]),
    runCommand: async () => ({ kind: 'success', text: 'ok' }),
  })

  assertEqual([...definitions.keys()], ['help', 'review', 'status'], 'colliding aliases are skipped')
}

// --- Input hints are advertised only when present --------------------------

{
  const { agent, definitions } = createFakeAgent('omp-agent')
  registerForAgent(agent, {
    provider: 'omp',
    catalog: catalog('omp', [
      command('session', { inputHint: 'info | list' }),
      command('review'),
    ]),
    runCommand: async () => ({ kind: 'success', text: 'ok' }),
  })

  assertEqual(definitions.get('session').input, { hint: 'info | list' }, 'the catalog hint becomes the DSH input descriptor')
  assert('input' in definitions.get('review') === false, 'a command without a hint advertises no input descriptor')
}

// --- A duplicate name throws before any registration ----------------------

{
  const { agent, definitions, state } = createFakeAgent('omp-agent')
  const duplicated = catalog('omp', [command('help'), command('dup'), command('dup')])

  let thrown
  try {
    registerForAgent(agent, {
      provider: 'omp',
      catalog: duplicated,
      runCommand: async () => ({ kind: 'success', text: 'ok' }),
    })
  } catch (error) {
    thrown = error
  }

  assert(thrown instanceof Error, 'a duplicate catalog name throws')
  assertMatch(thrown.message, /duplicate/i, 'the error names the duplicate problem')
  assertMatch(thrown.message, /dup/, 'the error names the duplicated command')
  assertEqual(definitions.size, 0, 'nothing was registered before the duplicate was detected')
  assertEqual(state.effectLabels.length, 0, 'validation happens before the effect that would register')
}

// --- Disposing unregisters every definition -------------------------------

{
  const { agent, definitions, state } = createFakeAgent('omp-agent')
  const dispose = registerForAgent(agent, {
    provider: 'omp',
    catalog: catalog('omp', [command('session', { aliases: ['s'] }), command('model')]),
    runCommand: async () => ({ kind: 'success', text: 'ok' }),
  })

  assertEqual([...definitions.keys()], ['session', 'omp:model', 's'], 'definitions exist before disposal')
  assertEqual(state.effectLabels.length, 1, 'registration is owned by one agent effect')

  dispose()
  assertEqual(definitions.size, 0, 'disposal removes every definition, including aliases')
  assertEqual(state.disposed, 1, 'the agent effect is disposed once')

  dispose()
  assertEqual(state.disposed, 1, 'the returned disposer is idempotent')
}

// An empty catalog registers nothing but still yields a working disposer.
{
  const { agent, definitions } = createFakeAgent('omp-agent')
  const dispose = registerForAgent(agent, {
    provider: 'omp',
    catalog: catalog('omp', []),
    runCommand: async () => ({ kind: 'success', text: 'ok' }),
  })
  assertEqual(definitions.size, 0, 'an empty catalog registers no commands')
  dispose()
  assertEqual(definitions.size, 0, 'an empty registration disposes cleanly')
}

// --- The handler forwards the invocation to runCommand --------------------

{
  const { agent, definitions } = createFakeAgent('omp-agent')
  const review = command('review', { aliases: ['r'] })
  const calls = []
  const runCommand = async (input) => {
    calls.push(input)
    return { kind: 'success', text: `ran ${input.command.name}` }
  }
  registerForAgent(agent, {
    provider: 'omp',
    catalog: catalog('omp', [review]),
    runCommand,
  })

  const invocationAgent = { label: 'invocation-agent' }
  const controller = new AbortController()
  const invocation = {
    commandId: 'cmd-test-1',
    agent: invocationAgent,
    rawInput: '  --staged --json',
    attachments: [],
    signal: controller.signal,
  }

  const aliased = await definitions.get('r').handler(invocation)
  assertEqual(calls.length, 1, 'the handler calls runCommand once')
  assertEqual(calls[0].provider, 'omp', 'the handler forwards the selected provider')
  assertEqual(calls[0].command, review, 'the handler forwards the exact catalog command')
  assertEqual(calls[0].rawInput, '  --staged --json', 'the raw input is forwarded unchanged')
  assertEqual(calls[0].agent, invocationAgent, 'the invocation agent is forwarded')
  assertEqual(calls[0].signal, controller.signal, 'the cancellation signal is forwarded')
  assertEqual(aliased, { kind: 'success', text: 'ran review' }, 'the DSH CommandResult is returned unchanged')

  await definitions.get('review').handler(invocation)
  assertEqual(calls.length, 2, 'the primary name routes to the same runCommand')
}

// --- registeredNames reports the effective, deduplicated name list --------

{
  const names = registeredNames(
    catalog('omp', [
      command('session', { aliases: ['s', 'help'] }),
      command('help'),
      command('model', { aliases: ['m'] }),
      command('status', { aliases: ['m', 'status'] }),
    ]),
    'omp',
  )
  assertEqual(
    names,
    ['session', 'help', 'omp:model', 'status', 's', 'm'],
    'registeredNames applies reservation and skips colliding aliases',
  )
}

console.log('command-bridge register PASS')
