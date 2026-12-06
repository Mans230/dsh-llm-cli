/**
 * Default Codex protocol client (X3 fix).
 *
 * No real Codex process is launched. A fake child verifies the newline-delimited
 * JSON-RPC handshake, that the target request follows `initialize` +
 * `initialized`, that a silent server times out, and that the process tree is
 * killed on both paths.
 */
import { EventEmitter } from 'node:events'
import { assertEqual, assertMatch } from './_assert.mjs'
import { createCodexProtocolClient } from '../src/command-bridge/providers/codex.js'

function fakeChild({ onWrite } = {}) {
  const stdout = new EventEmitter()
  stdout.setEncoding = () => {}
  const stderr = new EventEmitter()
  stderr.setEncoding = () => {}
  const child = new EventEmitter()
  child.pid = 4242
  child.exitCode = null
  child.stdout = stdout
  child.stderr = stderr
  child.stdin = {
    writes: [],
    errorHandler: undefined,
    on(event, handler) {
      if (event === 'error') this.errorHandler = handler
    },
    write(line) {
      this.writes.push(line)
      if (typeof onWrite !== 'function') return
      let packet
      try { packet = JSON.parse(line) } catch { return }
      onWrite(packet, (response) => {
        stdout.emit('data', `${JSON.stringify(response)}\n`)
      })
    },
  }
  child.kill = () => { child.killed = true }
  return child
}

async function rejects(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('assertion failed: expected the promise to reject')
}

async function testHandshakeAndKillTree() {
  const spawnCalls = []
  const killCalls = []
  const requests = []
  const child = fakeChild({
    onWrite(packet, respond) {
      requests.push(packet)
      if (packet.id !== undefined) {
        respond({ id: packet.id, result: { method: packet.method } })
      }
    },
  })
  const client = createCodexProtocolClient({
    spawn: (bin, args, options) => {
      spawnCalls.push({ bin, args, options })
      return child
    },
    killTree: async (value) => { killCalls.push(value) },
    bin: 'codex',
    timeoutMs: 1_000,
    clientInfo: { name: 'x3-test', version: '1.0.0' },
  })

  const result = await client.request({
    method: 'thread/name/set',
    params: { threadId: 'thread-1', name: 'renamed' },
  })

  assertEqual(result.method, 'thread/name/set', 'the target response is returned')
  assertEqual(spawnCalls.length, 1, 'one app-server process was spawned')
  assertEqual(
    spawnCalls[0].args,
    ['app-server', '--listen', 'stdio://'],
    'the app-server stdio transport is used',
  )
  assertEqual(spawnCalls[0].bin, 'codex', 'the injected binary is used')

  assertEqual(requests[0].method, 'initialize', 'initialize is first')
  assertEqual(
    requests[0].params.capabilities.experimentalApi,
    true,
    'experimentalApi is negotiated',
  )
  assertMatch(requests[0].params.clientInfo.name, /x3-test/, 'the client name is sent')
  assertEqual(requests[1].method, 'initialized', 'initialized follows initialize')
  assertEqual(requests[1].id, undefined, 'initialized is a notification')
  assertEqual(requests[2].method, 'thread/name/set', 'the target request is last')
  assertEqual(requests[2].params.name, 'renamed', 'the target params are preserved')

  assertEqual(killCalls.length, 1, 'the process tree is killed on success')
  assertEqual(killCalls[0], child, 'the killed child is the spawned one')
}

async function testSilentServerTimesOutAndIsKilled() {
  const killCalls = []
  const requests = []
  const child = fakeChild({
    onWrite(packet, respond) {
      requests.push(packet)
      // Initialize succeeds; the target request is deliberately never answered.
      if (packet.method === 'initialize') respond({ id: packet.id, result: {} })
    },
  })
  const client = createCodexProtocolClient({
    spawn: () => child,
    killTree: async (value) => { killCalls.push(value) },
    bin: 'codex',
    timeoutMs: 25,
  })

  const error = await rejects(client.request({ method: 'thread/read', params: { threadId: 't' } }))

  assertMatch(error.message, /timed out/, 'a silent server times out')
  assertEqual(requests.at(-1).method, 'thread/read', 'the timed-out request was sent')
  assertEqual(killCalls.length, 1, 'the process tree is killed on timeout')
  assertEqual(killCalls[0], child, 'the killed child is the spawned one')
}

async function testSpawnFailureIsReported() {
  const killCalls = []
  const client = createCodexProtocolClient({
    spawn: () => {
      throw new Error('spawn failed:ENOENT')
    },
    killTree: async (value) => { killCalls.push(value) },
    bin: 'missing-codex',
    timeoutMs: 50,
  })

  const error = await rejects(client.request({ method: 'account/usage/read' }))

  assertMatch(error.message, /spawn failed:ENOENT/, 'a spawn failure is surfaced')
  assertEqual(killCalls.length, 0, 'there is no child to kill')
}

const tests = [
  ['protocol handshake, request, and kill', testHandshakeAndKillTree],
  ['a silent server times out and is killed', testSilentServerTimesOutAndIsKilled],
  ['a spawn failure is reported', testSpawnFailureIsReported],
]

let failed = 0
for (const [name, run] of tests) {
  try {
    await run()
    console.log(`ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`not ok  ${name}`)
    console.error(`  ${error?.stack || error}`)
  }
}

if (failed > 0) {
  console.error(`\n${failed}/${tests.length} Codex protocol client tests failed`)
  process.exit(1)
}
console.log('\ncommand-bridge codex protocol PASS')
