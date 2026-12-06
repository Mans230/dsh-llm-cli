/**
 * Per-session write lock: callers for one DSH session run strictly one after
 * another, different sessions stay independent, and a rejected holder still
 * releases the queue.
 */
import { assert, assertEqual } from './_assert.mjs'
import { acquireSessionLock, withSessionLock } from '../src/command-bridge/session-lock.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const events = []
const order = []
const first = withSessionLock('dsh-a', async () => {
  order.push('a1-start')
  await delay(40)
  order.push('a1-end')
})
const second = withSessionLock('dsh-a', async () => {
  order.push('a2-start')
  await delay(10)
  order.push('a2-end')
})
const other = withSessionLock('dsh-b', async () => {
  order.push('b-start')
  assert(order.includes('a1-start'), 'another session can start while the first is held')
  assert(!order.includes('a2-start'), 'a queued session waits for its predecessor')
  order.push('b-end')
})
await Promise.all([first, second, other])
assertEqual(
  order.filter((entry) => entry.startsWith('a')),
  ['a1-start', 'a1-end', 'a2-start', 'a2-end'],
  'one session serializes in arrival order',
)

// A thrown holder must not deadlock the next caller.
let failed = false
try {
  await withSessionLock('dsh-error', async () => {
    throw new Error('holder failed')
  })
} catch {
  failed = true
}
assert(failed, 'the holder error reaches its caller')
let ranAfterFailure = false
await withSessionLock('dsh-error', async () => {
  ranAfterFailure = true
})
assert(ranAfterFailure, 'the next caller runs after a rejected holder')

// The generator acquire/release variant shares the same queue.
const releaseA = await acquireSessionLock('dsh-gen')
events.push('gen-held')
const queued = withSessionLock('dsh-gen', async () => {
  events.push('gen-queued')
})
await delay(10)
assertEqual(events, ['gen-held'], 'a held generator lock blocks withSessionLock')
releaseA()
await queued
assertEqual(events, ['gen-held', 'gen-queued'], 'releasing the generator lock admits the queued caller')

console.log('command-bridge session lock PASS')
