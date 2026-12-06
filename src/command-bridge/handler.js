/**
 * CLI command handler for DSH slash invocations.
 *
 * One `run(input)` owns the whole command path: sanitize the composer text,
 * reject an unknown provider, ask for approval of a destructive command, make
 * sure the provider bridge has a shared CLI session, then delegate the actual
 * execution. Providers own registration, PTYs, and their own result shape; this
 * module only maps `CommandRunResult` to a DSH `CommandResult` and guarantees
 * that nothing throws back into the host.
 */

import { confirmDestructive, sanitizeCommandInput } from './safety.js'
import { withSessionLock } from './session-lock.js'

/** Maximum number of characters returned in a command result. */
const MAX_TEXT = 12000

/** Appended to a result whose CLI stopped at an input prompt. */
const NEEDS_INPUT_NOTICE = 'This command needs input. Open the CLI to continue.'

/** Control characters are display hazards in a conversation transcript. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g

/** Keep the newest output, which is where a command's answer usually lives. */
function boundText(text) {
  const value = typeof text === 'string' ? text : ''
  return value.length > MAX_TEXT ? value.slice(value.length - MAX_TEXT) : value
}

/** Read the bare command name from a descriptor or a plain string. */
function nameOf(command) {
  if (typeof command === 'string') return command
  if (command !== null && typeof command === 'object' && typeof command.name === 'string') {
    return command.name
  }
  return ''
}

/** Display label for an error message; never includes command arguments. */
function labelOf(command) {
  const name = nameOf(command).replace(/^\/+/, '').trim()
  return name === '' ? 'The command' : `Command "/${name}"`
}

/** Quote a provider id for an error message, bounded and control-free. */
function providerLabel(provider) {
  const text = String(provider ?? '')
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
  return text === '' ? '' : ` "${text}"`
}

/** A provider message is one bounded line: no ANSI or injected newlines. */
function describeError(cause) {
  const raw = cause instanceof Error ? cause.message : String(cause ?? '')
  const clean = raw
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500)
  return clean === '' ? 'unknown error' : clean
}

function errorResult(text) {
  return { kind: 'error', text: boundText(text) }
}

/** Read the text from a provider result, tolerating a plain string. */
function resultText(result) {
  if (typeof result === 'string') return result
  if (result !== null && typeof result === 'object' && typeof result.text === 'string') {
    return result.text
  }
  return ''
}

/**
 * The DSH session id a command writes for. This mirrors `dshSessionIdOf` in
 * `providers/omp.js` (agent session id first, then the agent id) so the command
 * takes the same `withSessionLock` slot as the OMP turn adapter, which locks on
 * the DSH `options.sessionId`. Keep the candidate order in sync.
 */
function dshSessionIdOf(agent) {
  const candidates = [
    agent?.session?.id,
    agent?.session?.header?.id,
    agent?.session?.sessionId,
    agent?.sessionId,
    agent?.id,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return ''
}

/** Resolve a usable provider bridge, or `undefined` when the provider is unknown. */
function resolveProvider(providers, provider) {
  if (providers === null || typeof providers !== 'object') return undefined
  if (typeof provider !== 'string' || provider.trim() === '') return undefined
  if (!Object.prototype.hasOwnProperty.call(providers, provider)) return undefined
  const bridge = providers[provider]
  if (bridge === null || typeof bridge !== 'object') return undefined
  if (typeof bridge.ensureSession !== 'function' || typeof bridge.runCommand !== 'function') {
    return undefined
  }
  return bridge
}

/** A bounded notice when a command spent model tokens; never a host-command label. */
function modelNotice(result) {
  if (result === null || typeof result !== 'object') return ''
  const tokens = Number.isFinite(result.totalTokens) ? ` (${result.totalTokens} tokens)` : ''
  if (result.modelTurn === true) {
    return `This command ran a model turn${tokens}; it is not CLI command output.`
  }
  if (result.spendsTokens === true) {
    return `This command used a model summarization call${tokens}.`
  }
  return ''
}

/** Map one settled provider run to a DSH result. */
function mapRunResult(result, command) {
  const status = result !== null && typeof result === 'object' ? result.status : undefined

  if (status === 'timeout') {
    return errorResult(`${labelOf(command)} timed out.`)
  }
  if (status === 'cancelled') {
    return errorResult(`${labelOf(command)} was cancelled.`)
  }

  let text = resultText(result)
  if (result !== null && typeof result === 'object' && result.needsInput === true) {
    text = text.trim() === '' ? NEEDS_INPUT_NOTICE : `${text}\n\n${NEEDS_INPUT_NOTICE}`
  }
  // A model reply must never look like CLI command output. C7 owns the only
  // CommandResult shape (text), so the signal is a bounded trailing notice.
  const notice = modelNotice(result)
  if (notice !== '') {
    text = text.trim() === '' ? notice : `${text}\n\n${notice}`
  }
  return { kind: 'success', text: boundText(text) }
}

/**
 * Build a handler for DSH slash commands.
 *
 * @param {{ providers?: object, sessions?: object, confirm?: Function }} [options]
 *   `providers` maps a provider id to its bridge. `sessions` is accepted for
 *   host wiring; provider bridges call `ensureSession` for the shared mapping.
 *   `confirm` approves destructive commands and must resolve exactly `true`.
 * @returns {{ run(input: object): Promise<{ kind: 'success'|'error', text: string }> }}
 */
export function createCommandHandler({ providers, sessions, confirm = async () => true } = {}) {
  // Reserved for the host wiring task; this handler never touches storage.
  void sessions

  return {
    /**
     * @param {{ provider?: string, command?: object, rawInput?: unknown, agent?: unknown, signal?: AbortSignal }} [input]
     * @returns {Promise<{ kind: 'success'|'error', text: string }>}
     */
    async run(input = {}) {
      const provider = input?.provider
      const command = input?.command
      const agent = input?.agent
      const signal = input?.signal

      try {
        // Sanitize first: raw composer text never reaches a PTY or a prompt.
        const rawInput = sanitizeCommandInput(input?.rawInput)

        const bridge = resolveProvider(providers, provider)
        if (bridge === undefined) {
          return errorResult(`Unknown provider${providerLabel(provider)}.`)
        }

        // A destructive command is approved before the session is touched.
        // Confirmation may wait on a human, so it stays outside the write
        // lock; only the CLI writer below can interleave with a turn.
        if (!(await confirmDestructive(confirm, nameOf(command)))) {
          return errorResult('Command cancelled.')
        }

        // One writer per DSH session. The OMP turn adapter holds the same
        // `withSessionLock` slot for the whole turn, so a command and a turn
        // never append to one CLI transcript at the same time.
        const sessionId = dshSessionIdOf(agent)
        return await withSessionLock(sessionId, async () => {
          const commandInput = { provider, command, rawInput, agent, signal }
          // A provider may validate catalog eligibility and runner capability
          // before the shared CLI session is created or refreshed. Running it
          // here (after approval, inside the write lock) keeps a refused TUI
          // command free of session/bootstrap side effects, consistently across
          // providers. Providers without preflight keep the original order.
          if (typeof bridge.preflightCommand === 'function') {
            await bridge.preflightCommand(commandInput)
          }
          await bridge.ensureSession({ provider, agent, signal })
          const result = await bridge.runCommand(commandInput)
          return mapRunResult(result, command)
        })
      } catch (cause) {
        // The handler is the boundary: provider, PTY, and confirmation errors
        // all become an error result instead of escaping into the host.
        return errorResult(`${labelOf(command)} failed: ${describeError(cause)}`)
      }
    },
  }
}
