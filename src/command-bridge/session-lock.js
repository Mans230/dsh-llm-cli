/**
 * One writer per DSH session.
 *
 * OMP appends every turn and every slash command to a single JSONL transcript.
 * Two processes or two overlapping turns would interleave those appends, so
 * the turn adapter and the command writer share this promise chain keyed by
 * the DSH session id. The chain serializes callers in arrival order; a failed
 * holder still releases the next one.
 */

const tails = new Map()

/**
 * Run `fn` after every earlier `withSessionLock` call for the same session has
 * settled. The returned promise rejects with `fn`'s error, but the queue moves
 * on regardless.
 */
export function withSessionLock(dshSessionId, fn) {
  const key = String(dshSessionId ?? '')
  if (key.length === 0) return Promise.resolve().then(fn)
  const previous = tails.get(key) ?? Promise.resolve()
  const run = previous.then(() => fn())
  const tail = run.then(() => undefined, () => undefined)
  tails.set(key, tail)
  return run.finally(() => {
    if (tails.get(key) === tail) tails.delete(key)
  })
}

/**
 * Acquire the same lock for a long-lived async generator. Callers must invoke
 * the returned release exactly once; `withSessionLock` is the safer choice
 * when the work can be expressed as one promise.
 */
export function acquireSessionLock(dshSessionId) {
  const key = String(dshSessionId ?? '')
  if (key.length === 0) return Promise.resolve(() => {})
  const previous = tails.get(key) ?? Promise.resolve()
  let release
  const held = new Promise((resolve) => { release = resolve })
  const tail = previous.then(() => held)
  tails.set(key, tail)
  return previous.then(() => () => {
    release()
    if (tails.get(key) === tail) tails.delete(key)
  })
}
