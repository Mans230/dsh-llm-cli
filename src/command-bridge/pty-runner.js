/**
 * PTY command runner over the Harness terminal service.
 *
 * One run owns exactly one PTY session: spawn, one foreground send, then an
 * awaited close. The send result supplies the viewport text; the runner never
 * exposes a session it did not close, including on timeout, cancellation, or a
 * send failure.
 *
 * Account launches are capability-gated. The shipping terminal contract only
 * accepts `{type,cwd}`, so a managed account (which needs an env/argv delta)
 * must never spawn through it. A host integration that really applies those
 * fields declares `accountSpawnCapabilities` (or the runner is constructed with
 * an approved `accountTransport`); only then is the applied context forwarded.
 */
import { applyAccountLaunch } from '../accounts/launch.js'
import { AccountError, ERROR_CODES } from '../accounts/types.js'

/** Maximum number of viewport characters returned to the caller. */
const MAX_TEXT = 12000

/** Sentinel for a send that outlived the runner deadline. */
const TIMEOUT = Symbol('pty-runner timeout')

/** Sentinel for a caller cancellation that settled before the send did. */
const ABORTED = Symbol('pty-runner aborted')

/** Keep the newest output, which is where a command's answer usually lives. */
function boundText(text) {
  if (typeof text !== 'string') return ''
  return text.length > MAX_TEXT ? text.slice(text.length - MAX_TEXT) : text
}

/**
 * Map a settled send to a command status.
 * @param {object} result settled terminal send result
 * @param {AbortSignal | undefined} signal caller cancellation
 * @returns {'completed' | 'timeout' | 'cancelled' | undefined}
 */
function statusOf(result, signal) {
  if (signal?.aborted === true) return 'cancelled'
  if (result.waitReason === 'session_exit') return 'completed'
  if (result.waitReason === 'timeout') return 'timeout'
  return undefined
}

const NOT_SUPPORTED_PTY = 'managed account PTY requires a verified terminal env/argv transport'

/**
 * Normalize an explicit capability proof. Anything less than a non-empty
 * `proof` plus at least one supported seam is the unproven shipping contract,
 * not a partial opt-in.
 */
function accountTransportOf(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (typeof value.proof !== 'string' || value.proof.trim() === '') return undefined
  const env = value.env === true
  const argv = value.argv === true
  if (!env && !argv) return undefined
  return Object.freeze({ env, argv, proof: value.proof })
}

/**
 * Materialize the spawn request for one run.
 *
 * Legacy/no launch returns the exact `{type,cwd}` request. A managed launch is
 * applied once through WP07's applier, but only when the host proved every seam
 * the launch actually needs. The caller's env is copied; `process.env` and the
 * shared base object are never mutated.
 */
function spawnRequestFor(spec, transport) {
  const request = { type: spec.type, cwd: spec.cwd }
  const launch = spec.launch
  if (launch === undefined || launch === null) return request
  if (typeof launch !== 'object' || Array.isArray(launch)) {
    throw new AccountError(ERROR_CODES.INVALID_INPUT, 'invalid account launch context')
  }
  if (launch.mode === 'legacy') return request
  if (launch.mode !== 'managed') {
    throw new AccountError(ERROR_CODES.INVALID_INPUT, 'invalid account launch mode')
  }
  const envDelta = launch.envDelta
  if (!envDelta || typeof envDelta !== 'object' || Array.isArray(envDelta)) {
    throw new AccountError(ERROR_CODES.INVALID_INPUT, 'invalid account launch environment')
  }
  const needsEnv = Object.keys(envDelta.env ?? {}).length > 0
    || (Array.isArray(envDelta.clear) && envDelta.clear.length > 0)
  const needsArgv = Array.isArray(launch.argsPrefix) && launch.argsPrefix.length > 0
  // A managed context with no env/argv delta has no per-process account seam
  // (for example a profile-global activation); it must not run as a PTY.
  if (!needsEnv && !needsArgv) {
    throw new AccountError(ERROR_CODES.NOT_SUPPORTED, NOT_SUPPORTED_PTY)
  }
  if (transport === undefined || (needsEnv && !transport.env) || (needsArgv && !transport.argv)) {
    throw new AccountError(ERROR_CODES.NOT_SUPPORTED, NOT_SUPPORTED_PTY)
  }

  const baseOptions = spec.baseEnv === undefined ? {} : { env: spec.baseEnv }
  const applied = applyAccountLaunch(null, [], baseOptions, launch)
  if (needsEnv) request.env = applied.options.env
  if (needsArgv) request.args = applied.args
  return request
}

/**
 * Build a runner bound to one terminal service.
 * @param {{ terminals: object, timeoutMs?: number, accountTransport?: object }} [options]
 * @returns {{ run(agent: unknown, spec: object): Promise<{ text: string, needsInput: boolean, status?: string }> }}
 */
export function createPtyRunner({ terminals, timeoutMs = 120000, accountTransport } = {}) {
  if (terminals === undefined || terminals === null) {
    throw new TypeError('createPtyRunner requires a terminals service')
  }
  const transport = accountTransportOf(accountTransport)
    ?? accountTransportOf(terminals.accountSpawnCapabilities)

  return {
    /**
     * Run one command in a fresh PTY session.
     * @param {unknown} agent exact terminal owner
     * @param {{ type: string, cwd?: string, text: string, submit?: boolean, signal?: AbortSignal, timeoutMs?: number,
     *   launch?: object, baseEnv?: object,
     *   ownTerminalSession?: (id: string) => (() => void), closeTerminalSession?: (id: string, reason: string) => Promise<boolean> }} spec
     * @returns {Promise<{ text: string, needsInput: boolean, status?: 'completed' | 'cancelled' | 'timeout' }>}
     */
    async run(agent, spec) {
      const { type, cwd, text, submit = true, signal } = spec
      const deadlineMs = spec.timeoutMs ?? timeoutMs
      // Negotiate and materialize the spawn request before creating a session:
      // an unprovable managed PTY must fail closed with no host side effect.
      const request = spawnRequestFor(spec, transport)
      // Additive ownership hooks for injected runners. The bridge facade owns
      // by default; a caller that supplied these hooks is responsible for
      // recording the session and closing it through the same path.
      const own = typeof spec.ownTerminalSession === 'function' ? spec.ownTerminalSession : undefined
      const close = typeof spec.closeTerminalSession === 'function' ? spec.closeTerminalSession : undefined

      // A spawn failure has no session to clean up: the terminal service owns
      // rollback of unpublished setup, so the error propagates unchanged.
      const { sessionId } = await terminals.spawn(agent, request, signal)

      let release
      if (own !== undefined) {
        try {
          release = own(sessionId)
        } catch (error) {
          // Never leak an unowned session because publication failed.
          try {
            await terminals.kill(agent, sessionId, 'command aborted')
          } catch {
            // The publication failure is the error the caller must see.
          }
          throw error
        }
      }

      let timer
      let timedOut = false
      let killReason = 'command done'
      let onAbort
      let outcome
      let failure
      let killFailure

      try {
        // A teardown can win the race with a slow spawn. In that case the
        // session exists but must never receive the foreground send.
        if (signal?.aborted === true) {
          killReason = 'command aborted'
          outcome = { text: '', needsInput: false, status: 'cancelled' }
        } else {
          const operation = terminals.startSend(agent, sessionId, { text, submit, signal })
          const deadline = new Promise((resolve) => {
            timer = setTimeout(() => {
              timedOut = true
              killReason = 'command timeout'
              try {
                operation.cancel()
              } catch {
                // The send may have settled as the timer fired; the close below
                // is still the authoritative cleanup.
              }
              resolve(TIMEOUT)
            }, deadlineMs)
          })
          const cancelled = new Promise((resolve) => {
            if (signal === undefined) return
            if (signal.aborted) {
              resolve(ABORTED)
              return
            }
            onAbort = () => {
              // The terminal service's send already receives this signal and
              // interrupts its foreground command; the runner only needs to stop
              // waiting and let the close below reclaim the session.
              resolve(ABORTED)
            }
            signal.addEventListener('abort', onAbort, { once: true })
          })

          const settled = await Promise.race([operation.done, deadline, cancelled])

          if (settled === TIMEOUT || timedOut) {
            // The viewport is unavailable until the process tree is closed, and
            // the caller asked for a bounded answer rather than a hang.
            outcome = { text: '', needsInput: false, status: 'timeout' }
          } else if (settled === ABORTED) {
            outcome = { text: '', needsInput: false, status: 'cancelled' }
          } else {
            if (settled.waitReason === 'timeout') killReason = 'command timeout'
            outcome = {
              text: boundText(settled.viewport),
              needsInput: settled.waitReason === 'stdin_read',
              status: statusOf(settled, signal),
            }
          }
        }
      } catch (error) {
        // A cancellation that lands before the write can make startSend throw
        // AbortError; that is still a cancelled command, not a runner failure.
        if (signal?.aborted === true) {
          outcome = { text: '', needsInput: false, status: 'cancelled' }
        } else {
          failure = error
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        if (signal !== undefined && onAbort !== undefined) {
          signal.removeEventListener('abort', onAbort)
        }
        try {
          if (close !== undefined) await close(sessionId, killReason)
          else await terminals.kill(agent, sessionId, killReason)
          // Ownership is released only after the awaited close succeeded; a
          // failed close stays tracked so disposal can retry and report it.
          if (typeof release === 'function') release()
        } catch (error) {
          killFailure = error
        }
      }

      if (failure !== undefined) throw failure
      if (killFailure !== undefined) throw killFailure
      return outcome
    },
  }
}
