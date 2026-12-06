/**
 * PTY runner contract: one fake `terminals` service drives every branch so the
 * suite never spawns a real PTY. The runner must return the viewport, report
 * prompts that wait on stdin, map timeout/cancellation, bound its text, and
 * always close the session it opened.
 */
import { assert, assertEqual } from './_assert.mjs'
import { createPtyRunner } from '../src/command-bridge/pty-runner.js'

const agent = { id: 'agent-1' }
const spawnRequest = { type: 'bash', cwd: 'C:\\work' }

async function assertRejects(fn, expectedMessage) {
  let error
  try {
    await fn()
  } catch (caught) {
    error = caught
  }
  assert(error !== undefined, 'call rejects')
  if (expectedMessage !== undefined) {
    assert(error.message.includes(expectedMessage), `rejection mentions "${expectedMessage}"`)
  }
  return error
}

/**
 * Fake terminal service. `abortOnStart` resolves the send only when its signal
 * aborts; `doneNever` models a send that outlives the runner's timeout.
 */
function fakeTerminals(options = {}) {
  const {
    viewport = 'final screen',
    waitReason = 'session_exit',
    spawnError,
    abortOnStart = false,
    abortController,
    doneNever = false,
    doneRejects,
  } = options
  const calls = []
  let nextSession = 0

  const terminals = {
    async spawn(receivedAgent, request, signal) {
      calls.push({ op: 'spawn', agent: receivedAgent, request, signal })
      if (spawnError !== undefined) throw spawnError
      nextSession += 1
      return { sessionId: `pty-${nextSession}`, motd: '' }
    },
    startSend(receivedAgent, sessionId, request) {
      calls.push({ op: 'startSend', agent: receivedAgent, sessionId, request })
      const result = {
        viewport,
        waitReason,
        sessionStatus: { kind: 'exited', exitCode: 0, signal: null },
        truncated: false,
      }
      let done
      if (doneRejects !== undefined) {
        done = Promise.reject(doneRejects)
      } else if (abortOnStart) {
        done = doneNever
          ? new Promise(() => {})
          : new Promise((resolve) => {
              request.signal?.addEventListener('abort', () => resolve(result), { once: true })
            })
        queueMicrotask(() => abortController.abort())
      } else if (doneNever) {
        done = new Promise(() => {})
      } else {
        done = Promise.resolve(result)
      }
      return {
        done,
        readOutput: () => ({ delta: '', truncated: false }),
        cancel: () => {
          calls.push({ op: 'cancel', sessionId })
          return true
        },
      }
    },
    async kill(receivedAgent, sessionId, reason) {
      calls.push({ op: 'kill', agent: receivedAgent, sessionId, reason })
      return true
    },
  }

  return { terminals, calls }
}

function ops(calls) {
  return calls.map((call) => call.op)
}

// A successful send returns the viewport and closes the session it spawned.
{
  const { terminals, calls } = fakeTerminals({ viewport: 'done: 3 files' })
  const runner = createPtyRunner({ terminals })
  const result = await runner.run(agent, { ...spawnRequest, text: '/status', submit: true })

  assertEqual(result, { text: 'done: 3 files', needsInput: false, status: 'completed' }, 'successful run returns viewport and completed status')
  assertEqual(ops(calls), ['spawn', 'startSend', 'kill'], 'successful run spawns, sends, then kills')
  assertEqual(calls[0].request, spawnRequest, 'spawn receives type and cwd')
  assertEqual(calls[1].request, { text: '/status', submit: true, signal: undefined }, 'send receives text, submit, and signal')
  assertEqual(calls[2].reason, 'command done', 'normal completion kills with command done')
  assertEqual(calls[2].sessionId, 'pty-1', 'kill targets the spawned session')
}

// stdin_read is a structured needs-input result, not a completed command.
{
  const { terminals, calls } = fakeTerminals({ viewport: 'Password:', waitReason: 'stdin_read' })
  const runner = createPtyRunner({ terminals })
  const result = await runner.run(agent, { ...spawnRequest, text: '/login' })

  assertEqual(result.text, 'Password:', 'needs-input run returns the viewport')
  assertEqual(result.needsInput, true, 'stdin_read sets needsInput')
  assertEqual(result.status, undefined, 'needs-input run has no terminal status')
  assertEqual(ops(calls), ['spawn', 'startSend', 'kill'], 'needs-input run still closes the session')
  assertEqual(calls[1].request.submit, true, 'submit defaults to true')
}

// A send that outlives the runner deadline cancels, kills, and reports timeout.
{
  const { terminals, calls } = fakeTerminals({ doneNever: true })
  const runner = createPtyRunner({ terminals, timeoutMs: 10 })
  const result = await runner.run(agent, { ...spawnRequest, text: '/review' })

  assertEqual(result, { text: '', needsInput: false, status: 'timeout' }, 'timed-out run reports timeout')
  assertEqual(ops(calls), ['spawn', 'startSend', 'cancel', 'kill'], 'timeout cancels before killing')
  assertEqual(calls[3].reason, 'command timeout', 'timeout kills with command timeout')
  assertEqual(calls[3].sessionId, 'pty-1', 'timeout kill targets the spawned session')
}

// A backend-reported timeout also maps to timeout and closes as a timeout.
{
  const { terminals, calls } = fakeTerminals({ viewport: 'partial', waitReason: 'timeout' })
  const runner = createPtyRunner({ terminals })
  const result = await runner.run(agent, { ...spawnRequest, text: '/loop' })

  assertEqual(result, { text: 'partial', needsInput: false, status: 'timeout' }, 'backend timeout reports timeout')
  assertEqual(calls.at(-1).reason, 'command timeout', 'backend timeout kills with command timeout')
}

// Cancellation kills the session and reports cancelled even when the exit
// surfaces as session_exit after the interrupt.
{
  const controller = new AbortController()
  const { terminals, calls } = fakeTerminals({ viewport: 'interrupted', abortOnStart: true, abortController: controller })
  const runner = createPtyRunner({ terminals })
  const result = await runner.run(agent, { ...spawnRequest, text: '/goal', signal: controller.signal })

  assertEqual(result, { text: 'interrupted', needsInput: false, status: 'cancelled' }, 'aborted run reports cancelled')
  assertEqual(ops(calls), ['spawn', 'startSend', 'kill'], 'aborted run kills the session')
  assertEqual(calls.at(-1).sessionId, 'pty-1', 'abort kill targets the spawned session')
}

// Cancellation is prompt even when the underlying send never settles.
{
  const controller = new AbortController()
  const { terminals, calls } = fakeTerminals({ abortOnStart: true, abortController: controller, doneNever: true })
  const runner = createPtyRunner({ terminals })
  const result = await runner.run(agent, { ...spawnRequest, text: '/ratchet', signal: controller.signal })

  assertEqual(result, { text: '', needsInput: false, status: 'cancelled' }, 'hung send is cancelled instead of waiting')
  assertEqual(ops(calls), ['spawn', 'startSend', 'kill'], 'cancellation stops waiting and closes the session')
  assertEqual(calls.at(-1).reason, 'command done', 'cancellation closes with command done')
}

// Spawn failure propagates without trying to kill a session that never existed.
{
  const failure = new Error('no PTY backend registered')
  const { terminals, calls } = fakeTerminals({ spawnError: failure })
  const runner = createPtyRunner({ terminals })
  const error = await assertRejects(() => runner.run(agent, { ...spawnRequest, text: '/help' }), 'no PTY backend')

  assertEqual(error, failure, 'spawn failure is rethrown as-is')
  assertEqual(ops(calls), ['spawn'], 'spawn failure never sends or kills')
}

// A send failure still closes the session before the error reaches the caller.
{
  const failure = new Error('send exploded')
  const { terminals, calls } = fakeTerminals({ doneRejects: failure })
  const runner = createPtyRunner({ terminals })
  const error = await assertRejects(() => runner.run(agent, { ...spawnRequest, text: '/save' }), 'send exploded')

  assertEqual(error, failure, 'send failure is rethrown as-is')
  assertEqual(ops(calls), ['spawn', 'startSend', 'kill'], 'send failure still closes the session')
  assertEqual(calls.at(-1).reason, 'command done', 'send failure closes with command done')
}

// Returned text keeps the newest 12000 characters of the viewport.
{
  const viewport = `HEAD${'x'.repeat(13000)}TAIL`
  const { terminals } = fakeTerminals({ viewport })
  const runner = createPtyRunner({ terminals })
  const result = await runner.run(agent, { ...spawnRequest, text: '/history' })

  assertEqual(result.text.length, 12000, 'viewport text is bounded to 12000 characters')
  assert(result.text.endsWith('TAIL'), 'bounded text keeps the newest output')
  assert(!result.text.includes('HEAD'), 'bounded text drops the oldest output')
}

// Additive ownership hooks let an injected runner publish and close through
// the bridge path, releasing only after the awaited close succeeds.
{
  const { terminals, calls } = fakeTerminals()
  const runner = createPtyRunner({ terminals })
  const order = []
  const result = await runner.run(agent, {
    ...spawnRequest,
    text: '/status',
    ownTerminalSession(id) {
      order.push(['own', id])
      return () => order.push(['release', id])
    },
    async closeTerminalSession(id, reason) {
      order.push(['close', id, reason])
      return true
    },
  })

  assertEqual(result.status, 'completed', 'the hooked run still returns its result')
  assertEqual(ops(calls), ['spawn', 'startSend'], 'the close hook replaces the raw kill')
  assertEqual(order, [
    ['own', 'pty-1'],
    ['close', 'pty-1', 'command done'],
    ['release', 'pty-1'],
  ], 'ownership is published first and released after the awaited close')
}

// A failing close hook propagates and leaves ownership published for retry.
{
  const { terminals, calls } = fakeTerminals()
  const runner = createPtyRunner({ terminals })
  const failure = new Error('close hook failed')
  let released = 0
  const error = await assertRejects(() => runner.run(agent, {
    ...spawnRequest,
    text: '/save',
    ownTerminalSession() { return () => { released += 1 } },
    async closeTerminalSession() { throw failure },
  }), 'close hook failed')

  assertEqual(error, failure, 'the close failure is the surfaced error')
  assertEqual(ops(calls), ['spawn', 'startSend'], 'no second raw close is attempted')
  assertEqual(released, 0, 'ownership is not released after a failed close')
}

console.log('command-bridge pty runner PASS')
