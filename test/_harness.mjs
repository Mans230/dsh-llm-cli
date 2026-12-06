/**
 * Shared mount for suites that drive the adapter. Every mount gets its own
 * scratch directory and its own ledger, so a test run can never write into the
 * ledger a live harness is using.
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

export function subagentRegistry() {
  const providers = new Map()
  return {
    registerProvider(provider) {
      if (providers.has(provider.name)) throw new Error(`duplicate subagent provider ${provider.name}`)
      providers.set(provider.name, provider)
      return () => providers.delete(provider.name)
    },
    getProvider(name) { return providers.get(name) },
    list() { return [...providers.keys()] },
    async start(name, request) {
      const provider = providers.get(name)
      if (!provider) throw new Error(`missing subagent provider ${name}`)
      return provider.start(request)
    },
  }
}

export function mount(config = {}, services = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-llm-cli-test-'))
  const usageFile = join(root, 'ledger.json')
  // Legacy suites opt out of the omp route so they never read the host's real
  // omp sessions or spawn the installed binary; omp tests configure it.
  const providers = { ...(config.providers ?? {}) }
  if (providers.omp === undefined) providers.omp = false
  // Legacy suites opt out of the hermes route so they never read the host's
  // real Hermes config or spawn the installed binary; hermes tests configure it.
  if (providers.hermes === undefined) providers.hermes = false
  if (providers.hermes && typeof providers.hermes === 'object' && providers.hermes.configPath === undefined) {
    // Keep the picker's config-file probe inside this scratch directory so a
    // developer's real %LOCALAPPDATA%\hermes\config.yaml cannot leak in.
    providers.hermes = { ...providers.hermes, configPath: join(root, 'hermes-config.yaml') }
  }
  let adapter
  let routes
  const webRoutes = []
  const logs = []
  const tools = []
  const subagents = services.subagents ?? subagentRegistry()
  apply(
    {
      ...services,
      logger: { info(message) { logs.push(message) }, warn(message) { logs.push(message) } },
      llm: { registerAdapter: (names, value) => { routes = names; adapter = value } },
      inject: (_deps, cb) =>
        cb({
          tools: { register(tool) { tools.push(tool) } },
          subagents,
          webServer: {
            register: (route) => {
              webRoutes.push(route)
              return () => {}
            },
          },
          effect() {},
        }),
      effect() {},
    },
    { cwd: root, usageFile, ...config, providers },
  )
  return { adapter, routes, root, usageFile, webRoutes, logs, tools, subagents }
}

/** Write a throwaway CLI and return its path. */
export function writeCli(root, name, source) {
  const file = join(root, name)
  writeFileSync(file, source, 'utf8')
  return file
}

/** Run one turn, collecting chunks and the thrown message if the turn failed. */
export async function drain(adapter, options) {
  const chunks = []
  try {
    for await (const chunk of adapter.stream(options)) chunks.push(chunk)
    return { chunks, error: null }
  } catch (error) {
    return { chunks, error: error.message }
  }
}

/** The text a turn produced. */
export function textOf(result) {
  return result.chunks
    .filter((chunk) => chunk.type === 'text-delta')
    .map((chunk) => chunk.text)
    .join('')
}

/** A one-message turn, the shape the harness sends. */
export function turn(provider, model, content = 'hello') {
  return { provider, model, messages: [{ role: 'user', content }] }
}
