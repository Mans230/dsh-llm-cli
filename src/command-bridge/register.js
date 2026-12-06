/**
 * Per-agent registration of one CLI's slash commands.
 *
 * A command bridge registers the selected provider's catalog on the exact
 * agent that selected it, so a session's `/` directory lists only that CLI's
 * commands. DSH-native names (`model`, `goal`, `compact`) are provider
 * prefixed by the shared reserved-name helper; aliases become extra
 * definitions that share their primary command's handler.
 *
 * Everything is owned by one `agent.ctx.effect(...)`: the returned disposer
 * (or the agent's own disposal) unregisters every definition.
 */

import { reservedCommandName } from './names.js'

/**
 * Apply reservation and deduplicate a catalog into registrable entries.
 *
 * Primary command names are claimed first; a repeated primary is a broken
 * catalog and throws. Aliases fill the remaining names in catalog order and
 * are skipped when the name is already claimed, so an alias can never shadow
 * a real command or another alias.
 *
 * @param catalog - provider catalog with `commands`.
 * @param provider - selected provider, used for reserved-name prefixing.
 * @returns unique `{ name, command, alias }` entries in registration order.
 */
function plan(catalog, provider) {
  if (catalog === null || typeof catalog !== 'object' || !Array.isArray(catalog.commands)) {
    throw new TypeError('command bridge: catalog.commands must be an array')
  }
  const claimed = new Set()
  const entries = []

  for (const command of catalog.commands) {
    if (command === null || typeof command !== 'object' || typeof command.name !== 'string') {
      throw new TypeError('command bridge: every catalog command must have a string name')
    }
    const name = reservedCommandName(command.name, provider)
    if (claimed.has(name)) {
      throw new Error(
        `command bridge: duplicate command name "${name}" in the ${provider} catalog`,
      )
    }
    claimed.add(name)
    entries.push({ name, command, alias: false })
  }

  for (const command of catalog.commands) {
    if (!Array.isArray(command.aliases)) continue
    for (const alias of command.aliases) {
      if (typeof alias !== 'string') continue
      const name = reservedCommandName(alias, provider)
      if (claimed.has(name)) continue
      claimed.add(name)
      entries.push({ name, command, alias: true })
    }
  }

  return entries
}

/**
 * List the command names a catalog contributes to one agent.
 *
 * Reserved DSH names are provider-prefixed and aliases that collide with an
 * already-claimed name are omitted.
 *
 * @param catalog - provider catalog with `commands`.
 * @param provider - selected provider, used for reserved-name prefixing.
 * @returns unique command names in registration order.
 */
export function registeredNames(catalog, provider) {
  return plan(catalog, provider).map((entry) => entry.name)
}

/**
 * Build one handler per catalog command so an alias and its primary name
 * share a single function.
 *
 * @param command - catalog command the handler serves.
 * @param provider - selected provider.
 * @param runCommand - bridge command runner taking a C1 run input.
 * @returns DSH command handler delegating to `runCommand`.
 */
function handlerFor(command, provider, runCommand) {
  return (invocation) =>
    runCommand({
      provider,
      command,
      rawInput: invocation.rawInput,
      agent: invocation.agent,
      signal: invocation.signal,
    })
}

/**
 * Register one provider catalog on an agent's command registry.
 *
 * Validation and duplicate detection run before any registration, so a broken
 * catalog never leaves partial definitions behind. The definitions live
 * inside a single agent effect; calling the returned disposer unregisters them
 * all and is idempotent.
 *
 * @param agent - exact agent receiving the commands; its `ctx` owns them.
 * @param options - `{ provider, catalog, runCommand }`.
 * @returns idempotent disposer that unregisters every definition.
 */
export function registerForAgent(agent, { provider, catalog, runCommand } = {}) {
  if (agent === null || typeof agent !== 'object' || agent.ctx === null || typeof agent.ctx !== 'object') {
    throw new TypeError('command bridge: agent.ctx is required')
  }
  if (agent.ctx.commands === undefined || typeof agent.ctx.commands.register !== 'function') {
    throw new TypeError('command bridge: agent.ctx.commands.register is required')
  }
  if (typeof agent.ctx.effect !== 'function') {
    throw new TypeError('command bridge: agent.ctx.effect is required')
  }
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError('command bridge: provider must be a non-empty string')
  }
  if (typeof runCommand !== 'function') {
    throw new TypeError('command bridge: runCommand must be a function')
  }

  // Resolve and validate the whole name set up front: a duplicate catalog
  // name must fail before a single definition can reach the registry.
  const entries = plan(catalog, provider)
  const handlers = new Map()
  const handlerForCommand = (command) => {
    let handler = handlers.get(command)
    if (handler === undefined) {
      handler = handlerFor(command, provider, runCommand)
      handlers.set(command, handler)
    }
    return handler
  }

  const definitions = entries.map(({ name, command }) => {
    const definition = {
      name,
      description: command.description,
      handler: handlerForCommand(command),
    }
    if (typeof command.inputHint === 'string' && command.inputHint.trim() !== '') {
      definition.input = { hint: command.inputHint }
    }
    return definition
  })

  const disposeEffect = agent.ctx.effect(() => {
    const disposers = []
    try {
      for (const definition of definitions) {
        disposers.push(agent.ctx.commands.register(definition))
      }
    } catch (error) {
      // A registry that rejects a definition (for example because another
      // plugin already owns the name) must not leave earlier ones behind.
      for (const disposer of disposers.splice(0).reverse()) disposer()
      throw error
    }
    return () => {
      for (const disposer of disposers.splice(0).reverse()) disposer()
    }
  }, 'commands.registerForAgent()')

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    void disposeEffect()
  }
}
