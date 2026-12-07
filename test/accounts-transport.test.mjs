/**
 * Transport boundary: bounded process capture, bounded JSON-lines RPC and
 * bounded HTTP fetches. These are the real seams WP15-19 consume, so the suite
 * exercises actual child processes and a real local HTTP server rather than a
 * mock that could hide an unbounded read.
 *
 * Every await is wrapped in an outer guard: a regression here must fail, never
 * hang the suite.
 */
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { assert, assertEqual } from './_assert.mjs'
import {
  createBoundedFetch,
  createRpc,
  encodePathSegment,
  runCapture,
  TRANSPORT_LIMITS,
} from '../src/accounts/transport.js'

const here = dirname(fileURLToPath(import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'dsh-accounts-transport-'))
const node = process.execPath
const GUARD_MS = 10_000

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Fail rather than hang if a transport regresses. */
function withGuard(promise, label, ms = GUARD_MS) {
  promise.catch(() => {})
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`guard: ${label} exceeded ${ms}ms`)), ms)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

async function assertCode(code, fn, message) {
  try {
    await fn()
  } catch (error) {
    assertEqual(error?.code, code, message)
    return error
  }
  throw new Error(`assertion failed: ${message} (did not throw)`)
}

function isAlive(pid) {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return !/^\d+ \(.*\) Z/.test(stat)
    } catch {
      return false
    }
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function killPid(pid) {
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {
      // Ignore cleanup failures.
    }
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

async function waitForDead(pid, ms = 5_000) {
  let alive = isAlive(pid)
  for (let attempt = 0; alive && attempt < ms / 50; attempt += 1) {
    await delay(50)
    alive = isAlive(pid)
  }
  if (alive) killPid(pid)
  return !alive
}

async function waitForFile(file, ms = 5_000) {
  for (let attempt = 0; attempt < ms / 25; attempt += 1) {
    if (existsSync(file)) return true
    await delay(25)
  }
  return false
}

/** A process that ignores ordinary termination signals and spawns a child. */
function stubbornTreeSource(pidFile) {
  return `
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
process.on('SIGTERM', () => {})
process.on('SIGINT', () => {})
process.on('SIGHUP', () => {})
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n' + child.pid)
setInterval(() => {}, 1000)
`
}

/** A JSON-lines RPC peer: answers `ping`, rejects `fail`, ignores everything else. */
function rpcEchoSource(marker, pidFile) {
  return `
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(marker)}, 'spawned')
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
const rl = require('node:readline').createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.method === 'ping') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { pong: true } }) + '\\n')
  } else if (message.method === 'fail') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { message: 'sk-live-REMOTE-SECRET' } }) + '\\n')
  }
})
setInterval(() => {}, 1000)
`
}

/** A peer that starts but never answers, to exercise the RPC deadline. */
function silentRpcSource(marker, pidFile) {
  return `
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(marker)}, 'spawned')
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
process.stdin.resume()
setInterval(() => {}, 1000)
`
}

let server
const sockets = new Set()
const seen = []
const secretHttp = 'sk-live-HTTP-SECRET-abcdef'

function jsonResponse(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

try {
  // --- 1. Capture: success and non-zero exit are ordinary results. ---------
  {
    const ok = await withGuard(runCapture(node, ['-e', 'process.stdout.write("hello")']), 'capture success')
    assertEqual(ok.code, 0, 'a successful capture reports exit code 0')
    assertEqual(ok.stdout, 'hello', 'stdout is captured')

    const failed = await withGuard(
      runCapture(node, ['-e', 'process.stdout.write("out");process.stderr.write("err");process.exit(3)']),
      'capture non-zero',
    )
    assertEqual(failed.code, 3, 'a non-zero exit resolves with its code, not a hang')
    assertEqual(failed.stdout, 'out', 'stdout survives a non-zero exit')
    assertEqual(failed.stderr, 'err', 'stderr survives a non-zero exit')
  }

  // --- 2. Capture: pre-abort spawns nothing. ------------------------------
  {
    const marker = join(scratch, 'pre-abort.txt')
    const controller = new AbortController()
    controller.abort()
    await assertCode(
      'CANCELLED',
      () => withGuard(runCapture(node, ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`], {
        signal: controller.signal,
      }), 'capture pre-abort'),
      'an already-aborted signal cancels the capture',
    )
    await delay(150)
    assert(!existsSync(marker), 'a pre-aborted capture never spawns the CLI')
  }

  // --- 3. Capture: timeout kills an ignored-signal process tree, bounded. --
  {
    const pidFile = join(scratch, 'timeout-pids.txt')
    const startedAt = Date.now()
    const error = await assertCode(
      'TIMEOUT',
      () => withGuard(runCapture(node, ['-e', stubbornTreeSource(pidFile)], { timeoutMs: 1000 }), 'capture timeout'),
      'a capture past its budget reports TIMEOUT',
    )
    const elapsed = Date.now() - startedAt
    assert(elapsed < 5_000, `the timeout watchdog is bounded (took ${elapsed}ms)`)
    assert(!String(error.message).includes('SIGTERM'), 'the timeout message is value-free')
    assert(await waitForFile(pidFile), 'the fixture recorded its process tree')
    const pids = readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number)
    for (const pid of pids) {
      assert(Number.isSafeInteger(pid) && pid > 0, 'the fixture recorded valid pids')
      assert(await waitForDead(pid), `the transport killed process ${pid} despite ignored signals`)
    }
  }

  // --- 4. Capture: abort during a run kills the tree and wins the report. --
  {
    const pidFile = join(scratch, 'abort-pids.txt')
    const controller = new AbortController()
    const pending = runCapture(node, ['-e', stubbornTreeSource(pidFile)], {
      timeoutMs: 30_000,
      signal: controller.signal,
    })
    assert(await waitForFile(pidFile), 'the abort fixture started')
    controller.abort()
    await assertCode('CANCELLED', () => withGuard(pending, 'capture abort'), 'a mid-run abort reports CANCELLED')
    const pids = readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number)
    for (const pid of pids) assert(await waitForDead(pid), `the abort killed process ${pid}`)

    // An abort that fires on the same nominal deadline wins over the timeout.
    const sameTick = new AbortController()
    const abortTimer = setTimeout(() => sameTick.abort(), 150)
    const pendingAbort = runCapture(node, ['-e', 'setInterval(() => {}, 1000)'], {
      timeoutMs: 150,
      signal: sameTick.signal,
    })
    await assertCode(
      'CANCELLED',
      () => withGuard(pendingAbort, 'capture deadline race'),
      'cancellation wins when it lands on the timeout deadline',
    )
    clearTimeout(abortTimer)
  }

  // --- 5. Capture: stdout cap is enforced without echoing content. ---------
  {
    const error = await assertCode(
      'PAYLOAD_TOO_LARGE',
      () => withGuard(
        runCapture(node, ['-e', 'process.stdout.write("x".repeat(8192))'], { maxBytes: 1024 }),
        'capture byte cap',
      ),
      'a capture past its byte cap is rejected',
    )
    assert(!String(error.message).includes('xxxx'), 'the cap message never echoes captured output')
    assert(TRANSPORT_LIMITS.captureBytes >= 1024 * 1024, 'the default capture cap is finite but generous')
  }

  // --- 6. Capture: a timeout message never echoes stderr secrets. ----------
  {
    const secret = 'sk-live-STDERR-SECRET'
    const error = await assertCode(
      'TIMEOUT',
      () => withGuard(runCapture(node, ['-e', `process.stderr.write(${JSON.stringify(secret)});setInterval(()=>{},1000)`], {
        timeoutMs: 200,
      }), 'capture secret echo'),
      'the stderr fixture times out',
    )
    assert(!String(error.message).includes(secret), 'the transport error never echoes stderr material')
    assert(!String(error.stack).includes(secret), 'the transport stack never echoes stderr material')
  }

  // --- 7. HTTP: fixed routes, encoded segments, no arbitrary URL/method. ---
  server = createServer((req, res) => {
    sockets.add(req.socket)
    req.socket.on('close', () => sockets.delete(req.socket))
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, headers: req.headers, body })
      if (req.url.startsWith('/api/credential/')) {
        jsonResponse(res, 200, { ok: true, url: req.url })
        return
      }
      if (req.url === '/api/credential' && req.method === 'POST') {
        jsonResponse(res, 200, { created: true })
        return
      }
      if (req.url === '/stall') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.write('{"a":')
        return
      }
      if (req.url === '/huge') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('x'.repeat(4096))
        return
      }
      if (req.url === '/denied') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ token: secretHttp }))
        return
      }
      jsonResponse(res, 404, {})
    })
  })
  await withGuard(new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  }), 'http listen')
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const client = createBoundedFetch({
    baseUrl,
    timeoutMs: 5_000,
    maxBytes: 1024,
    routes: {
      credential: { method: 'GET', path: ['api', 'credential', ':id'] },
      create: { method: 'POST', path: ['api', 'credential'] },
      stall: { method: 'GET', path: ['stall'] },
      huge: { method: 'GET', path: ['huge'] },
      denied: { method: 'GET', path: ['denied'] },
    },
  })

  {
    assertEqual(encodePathSegment('a/b?c#d'), 'a%2Fb%3Fc%23d', 'a path segment is fully percent-encoded')
    const result = await withGuard(client.fetch('credential', { params: { id: 'a/b?c#d' } }), 'http encoded id')
    assertEqual(result.status, 200, 'the fixed credential route succeeds')
    assertEqual(result.body.ok, true, 'the route body is parsed')
    assertEqual(seen.at(-1).url, '/api/credential/a%2Fb%3Fc%23d', 'a hostile id stays one encoded path segment')

    const before = seen.length
    await assertCode('INVALID_INPUT', () => client.fetch('credential', { params: { id: '..' } }), 'a dot-dot id cannot traverse')
    assertEqual(seen.length, before, 'a rejected traversal never reaches the server')

    await assertCode('INVALID_INPUT', () => client.fetch('https://evil.example/steal'), 'an absolute URL is not a route')
    assertEqual(seen.length, before, 'an arbitrary URL never reaches a server')

    await assertCode('INVALID_INPUT', () => client.fetch('credential', { method: 'DELETE' }), 'the caller cannot choose a method')
    assertEqual(seen.length, before, 'an arbitrary method never reaches the server')

    let configError
    try {
      createBoundedFetch({ baseUrl, routes: { bad: { method: 'CONNECT', path: ['bad'] } } })
    } catch (error) {
      configError = error
    }
    assertEqual(configError?.code, 'INVALID_INPUT', 'an arbitrary configured method is rejected')

    const created = await withGuard(client.fetch('create', { body: { label: 'x' } }), 'http post')
    assertEqual(created.body.created, true, 'a declared POST route works')
    assertEqual(seen.at(-1).method, 'POST', 'the configured method is used')
    assertEqual(seen.at(-1).headers['content-type'], 'application/json', 'a JSON body sets its content type')
  }

  // --- 8. HTTP: stalled body, byte cap, abort and secret-free errors. ------
  {
    const startedAt = Date.now()
    await assertCode('TIMEOUT', () => withGuard(client.fetch('stall', { timeoutMs: 150 }), 'http stalled body'), 'a stalled body times out')
    assert(Date.now() - startedAt < 5_000, 'the stalled-body deadline is bounded')

    await assertCode('PAYLOAD_TOO_LARGE', () => withGuard(client.fetch('huge'), 'http byte cap'), 'an oversized body is rejected')

    const controller = new AbortController()
    const pending = client.fetch('stall', { timeoutMs: 4_000, signal: controller.signal })
    setTimeout(() => controller.abort(), 100)
    await assertCode('CANCELLED', () => withGuard(pending, 'http abort during body'), 'an abort during a body read reports CANCELLED')

    const aborted = new AbortController()
    aborted.abort()
    const before = seen.length
    await assertCode('CANCELLED', () => client.fetch('credential', { params: { id: 'x' }, signal: aborted.signal }), 'a pre-abort cancels')
    assertEqual(seen.length, before, 'a pre-aborted fetch never leaves the process')

    const error = await assertCode('AUTH_FAILED', () => withGuard(client.fetch('denied'), 'http auth failure'), '401 maps to AUTH_FAILED')
    assert(!String(error.message).includes(secretHttp), 'an HTTP error never echoes the response body')
  }

  // --- 9. RPC: method allowlist is enforced before any spawn. --------------
  {
    const marker = join(scratch, 'rpc-disallowed-marker.txt')
    const pidFile = join(scratch, 'rpc-disallowed-pid.txt')
    const session = createRpc({
      route: node,
      args: ['-e', rpcEchoSource(marker, pidFile)],
      methods: ['ping'],
      timeoutMs: 2_000,
    })
    try {
      await assertCode('INVALID_INPUT', () => session.rpc('shell', {}), 'a method outside the allowlist is refused')
      await delay(150)
      assert(!existsSync(marker), 'a refused RPC method never spawns the CLI')
    } finally {
      await session.close()
    }
  }

  // --- 10. RPC: id correlation, remote errors and bounded timeout. ---------
  {
    const marker = join(scratch, 'rpc-ok-marker.txt')
    const pidFile = join(scratch, 'rpc-ok-pid.txt')
    const session = createRpc({
      route: node,
      args: ['-e', rpcEchoSource(marker, pidFile)],
      methods: ['ping', 'fail'],
      timeoutMs: 2_000,
    })
    try {
      const result = await withGuard(session.rpc('ping', {}), 'rpc ping')
      assertEqual(result.pong, true, 'an allowlisted method resolves its matching id')
      const error = await assertCode('SPAWN_FAILED', () => withGuard(session.rpc('fail', {}), 'rpc remote error'), 'a remote error frame rejects')
      assert(!String(error.message).includes('sk-live-REMOTE-SECRET'), 'an RPC error never echoes remote text')
      assert(Number.isSafeInteger(Number(readFileSync(pidFile, 'utf8'))), 'the RPC peer recorded its pid')
    } finally {
      await session.close()
    }
    assert(await waitForDead(Number(readFileSync(pidFile, 'utf8'))), 'closing the RPC session kills its process')

    const marker2 = join(scratch, 'rpc-silent-marker.txt')
    const pidFile2 = join(scratch, 'rpc-silent-pid.txt')
    const silent = createRpc({
      route: node,
      args: ['-e', silentRpcSource(marker2, pidFile2)],
      methods: ['ping'],
      timeoutMs: 2_000,
    })
    try {
      const error = await assertCode(
        'TIMEOUT',
        () => withGuard(silent.rpc('ping', {}, { timeoutMs: 1000 }), 'rpc timeout'),
        'an unanswered RPC call times out',
      )
      assert(!String(error.message).includes('ping'), 'the timeout message does not echo the payload')
    } finally {
      await silent.close()
    }
    assert(await waitForDead(Number(readFileSync(pidFile2, 'utf8'))), 'the RPC timeout kills the peer')
  }

  // --- 11. RPC: pre-abort and mid-call abort never outlive the budget. ----
  {
    const marker = join(scratch, 'rpc-preabort-marker.txt')
    const pidFile = join(scratch, 'rpc-preabort-pid.txt')
    const session = createRpc({
      route: node,
      args: ['-e', silentRpcSource(marker, pidFile)],
      methods: ['ping'],
      timeoutMs: 5_000,
    })
    try {
      const controller = new AbortController()
      controller.abort()
      await assertCode('CANCELLED', () => session.rpc('ping', {}, { signal: controller.signal, timeoutMs: 1 }), 'a pre-aborted RPC call is CANCELLED')
      await delay(150)
      assert(!existsSync(marker), 'a pre-aborted RPC call never spawns the peer')

      const during = new AbortController()
      const pending = session.rpc('ping', {}, { signal: during.signal, timeoutMs: 5_000 })
      assert(await waitForFile(marker), 'the mid-call abort fixture started')
      during.abort()
      await assertCode('CANCELLED', () => withGuard(pending, 'rpc mid-call abort'), 'a mid-call abort reports CANCELLED')
      const pid = Number(readFileSync(pidFile, 'utf8'))
      assert(await waitForDead(pid), 'a mid-call abort kills the RPC peer')
    } finally {
      await session.close()
    }
  }

  process.stdout.write('ok  accounts-transport.test\n')
} finally {
  try {
    if (server) {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
      for (const socket of sockets) socket.destroy()
    }
  } catch {
    // Ignore server cleanup failures.
  }
  for (const file of ['timeout-pids.txt', 'abort-pids.txt', 'rpc-ok-pid.txt', 'rpc-silent-pid.txt', 'rpc-preabort-pid.txt']) {
    try {
      const pidFile = join(scratch, file)
      if (!existsSync(pidFile)) continue
      for (const pid of readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number)) {
        if (Number.isSafeInteger(pid) && pid > 0 && isAlive(pid)) killPid(pid)
      }
    } catch {
      // Ignore cleanup failures.
    }
  }
  rmSync(scratch, { recursive: true, force: true })
}
