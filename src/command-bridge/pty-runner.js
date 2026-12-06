/**
 * PTY command runner over the Harness terminal service.
 *
 * One run owns exactly one PTY session: spawn, one foreground send, then an
 * awaited close. The send result supplies the viewport text; the runner never
 * exposes a session it did not close, including on timeout, cancellation, or a
 * send failure.
 */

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

/**
 * Build a runner bound to one terminal service.
 * @param {{ terminals: object, timeoutMs?: number }} [options]
 * @returns {{ run(agent: unknown, spec: object): Promise<{ text: string, needsInput: boolean, status?: string }> }}
 */
export function createPtyRunner({ terminals, timeoutMs = 120000 } = {}) {
  if (terminals === undefined || terminals === null) {
    throw new TypeError('createPtyRunner requires a terminals service')
  }

  return {
    /**
     * Run one command in a fresh PTY session.
     * @param {unknown} agent exact terminal owner
     * @param {{ type: string, cwd?: string, text: string, submit?: boolean, signal?: AbortSignal, timeoutMs?: number,
     *   ownTerminalSession?: (id: string) => (() => void), closeTerminalSession?: (id: string, reason: string) => Promise<boolean> }} spec
     * @returns {Promise<{ text: string, needsInput: boolean, status?: 'completed' | 'cancelled' | 'timeout' }>}
     */
    async run(agent, spec) {
      const { type, cwd, text, submit = true, signal } = spec
      const deadlineMs = spec.timeoutMs ?? timeoutMs
      // Additive ownership hooks for injected runners. The bridge facade owns
      // by default; a caller that supplied these hooks is responsible for
      // recording the session and closing it through the same path.
      const own = typeof spec.ownTerminalSession === 'function' ? spec.ownTerminalSession : undefined
      const close = typeof spec.closeTerminalSession === 'function' ? spec.closeTerminalSession : undefined

      // A spawn failure has no session to clean up: the terminal service owns
      // rollback of unpublished setup, so the error propagates unchanged.
      const { sessionId } = await terminals.spawn(agent, { type, cwd }, signal)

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
